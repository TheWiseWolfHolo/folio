import Foundation

/// 工作区变更推送。断线后按 1 到 30 秒退避重连，令牌失效时停下。
@MainActor
final class RealtimeClient {
    /// polling 表示服务端不提供 WebSocket，由上层定时取快照。
    enum State: Equatable { case off, connecting, live, waiting, polling }

    private enum Ending: Sendable { case dropped, unauthorized, unsupported }

    /// 连接要一直开着，总时长不能受共用会话的上限管，所以单独一个会话。
    private static let session = FolioAPI.makeSession(delegate: RedirectRefuser.shared, limit: RequestLimit(idle: 60, total: 7 * 24 * 60 * 60))
    /// 发出心跳后等多久回音，再歇多久发下一次。断了的连接最迟约 34 秒就能发现。
    private static let replyWindow = Duration.seconds(12)
    private static let rest = Duration.seconds(10)

    private var loop: Task<Void, Never>?

    func start(_ request: URLRequest, onState: @escaping @MainActor (State) -> Void,
               onSync: @escaping @MainActor (RealtimeSyncPayload) -> Void) {
        guard loop == nil else { return }
        loop = Task {
            var delay = 1.0
            while !Task.isCancelled {
                onState(.connecting)
                let began = Date()
                let ending = await Self.run(request, onLive: { onState(.live) }, onSync: onSync)
                guard !Task.isCancelled else { return }
                if ending != .dropped {
                    onState(ending == .unauthorized ? .off : .polling)
                    return
                }
                onState(.waiting)
                if Date().timeIntervalSince(began) > 60 { delay = 1 }
                try? await Task.sleep(for: .seconds(delay + Double.random(in: 0...(delay / 2))))
                delay = min(30, delay * 2)
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    private static func run(_ request: URLRequest, onLive: @escaping @MainActor () -> Void,
                            onSync: @escaping @MainActor (RealtimeSyncPayload) -> Void) async -> Ending {
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = 256 * 1024
        socket.resume()
        let pulse = Pulse()
        let heartbeat = Task {
            while !Task.isCancelled {
                let asked = Date()
                // 握手没完成时也会先排着，所以连不上同样算没有回音。
                socket.send(.string("ping")) { _ in }
                try? await Task.sleep(for: replyWindow)
                guard !Task.isCancelled, pulse.last >= asked else { break }
                try? await Task.sleep(for: rest)
            }
            socket.cancel(with: .goingAway, reason: nil)
        }
        defer {
            heartbeat.cancel()
            socket.cancel(with: .goingAway, reason: nil)
        }
        return await withTaskCancellationHandler { @MainActor in
            var isLive = false
            while !Task.isCancelled {
                do {
                    let message = try await socket.receive()
                    pulse.last = Date()
                    if !isLive {
                        isLive = true
                        onLive()
                    }
                    let data: Data
                    switch message {
                    case .string(let text): data = Data(text.utf8)
                    case .data(let bytes): data = bytes
                    @unknown default: continue
                    }
                    if let payload = try? JSONDecoder().decode(RealtimeSyncPayload.self, from: data), payload.type == "sync" {
                        onSync(payload)
                    }
                } catch {
                    switch (socket.response as? HTTPURLResponse)?.statusCode {
                    case 401, 403: return .unauthorized
                    case 404, 426, 501: return .unsupported
                    default: return .dropped
                    }
                }
            }
            return .dropped
        } onCancel: {
            socket.cancel(with: .goingAway, reason: nil)
        }
    }
}

@MainActor
private final class Pulse {
    var last = Date.distantPast
}
