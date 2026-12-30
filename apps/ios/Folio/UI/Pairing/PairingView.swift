import AVFoundation
import SwiftUI

struct PairingView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var phase
    @State private var isManual = false
    @State private var camera = AVCaptureDevice.authorizationStatus(for: .video)
    @State private var server = "https://folio.example.com"
    @State private var token = ""
    @State private var problem: String?
    @State private var isPairing = false
    @FocusState private var isTokenFocused: Bool

    var body: some View {
        ZStack {
            PaperBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    header
                    if let request = model.pairRequest { confirmation(request) } else if isManual { manual } else { scanner }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.circle")
                            .font(.subheadline).foregroundStyle(Palette.signalText)
                    }
                    if model.pairRequest == nil {
                        Button(isManual ? "改用扫码" : "手动填写") {
                            problem = nil
                            withAnimation(.snappy) { isManual.toggle() }
                        }
                        .buttonStyle(.glass)
                    }
                    if !model.foreignCaptures.isEmpty {
                        let count = model.foreignCaptures.values.reduce(0, +)
                        Text("另有 \(count) 条属于之前的工作区，连回 \(model.foreignCaptures.keys.sorted().joined(separator: "、")) 才会上传。")
                            .font(.footnote).foregroundStyle(Palette.muted)
                    }
                    if !model.pendingCaptures.isEmpty {
                        Text("手机里有 \(model.pendingCaptures.count) 条记录等着上传，配对后自动补传。")
                            .font(.footnote).foregroundStyle(Palette.muted)
                    }
                }
                .frame(maxWidth: 460, alignment: .leading)
                .padding(.horizontal, 28)
                .padding(.vertical, 36)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .disabled(isPairing)
        .overlay { if isPairing { ProgressView("正在验证").padding(24).glassEffect(.regular, in: RoundedRectangle(cornerRadius: 24)) } }
        .onChange(of: phase) { _, next in
            if next == .active { camera = AVCaptureDevice.authorizationStatus(for: .video) }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 14) {
            FolioMark(size: 44)
            Text("连接你的工作区").font(.system(.largeTitle, design: .serif)).foregroundStyle(Palette.ink)
            Text("在网页的「安全」里新建「个人设备」令牌，扫它的二维码。")
                .font(.body).foregroundStyle(Palette.ink2)
        }
    }

    // MARK: 扫码

    @ViewBuilder
    private var scanner: some View {
        switch camera {
        case .authorized:
            QRScanner { code in scanned(code) }
                .aspectRatio(1, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: 32))
                .overlay { RoundedRectangle(cornerRadius: 32).strokeBorder(Palette.line) }
                .accessibilityLabel("二维码取景框")
        case .notDetermined:
            Button { Task { await askForCamera() } } label: { Label("打开相机扫码", systemImage: "qrcode.viewfinder").frame(minHeight: 36) }
                .buttonStyle(.glassProminent)
        default:
            VStack(alignment: .leading, spacing: 12) {
                Text("相机权限关着，可以去系统设置打开，也可以手动填写。").font(.subheadline).foregroundStyle(Palette.ink2)
                Button("去系统设置") { if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) } }
                    .buttonStyle(.glass)
            }
        }
    }

    private func askForCamera() async {
        _ = await AVCaptureDevice.requestAccess(for: .video)
        camera = AVCaptureDevice.authorizationStatus(for: .video)
    }

    private func scanned(_ code: String) {
        guard !isPairing, model.pairRequest == nil else { return }
        do {
            let link = try PairingLink(link: code)
            Haptics.success()
            problem = nil
            model.pairRequest = link
        } catch {
            problem = PairingFailure.message(for: error)
        }
    }

    // MARK: 确认

    private func confirmation(_ link: PairingLink) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                Text("将连接到").font(.caption).foregroundStyle(Palette.muted)
                Text(link.server.absoluteString)
                    .font(.system(.title2, design: .serif)).foregroundStyle(Palette.ink)
                    .textSelection(.enabled)
            }
            Text("之后记下的内容都会发到这里，先确认地址是你自己的。").font(.subheadline).foregroundStyle(Palette.ink2)
            HStack(spacing: 10) {
                Button { Task { await pair(link) } } label: { Text("连接").frame(minWidth: 64, minHeight: 32) }
                    .buttonStyle(.glassProminent)
                Button { model.pairRequest = nil } label: { Text("不是我的").frame(minHeight: 32) }
                    .buttonStyle(.glass)
            }
        }
    }

    // MARK: 手动

    private var manual: some View {
        VStack(alignment: .leading, spacing: 18) {
            field("服务器地址") {
                TextField("https://", text: $server)
                    .keyboardType(.URL)
                    .textContentType(.URL)
                    .submitLabel(.next)
                    .onSubmit { isTokenFocused = true }
            }
            field("个人设备令牌") {
                SecureField("td_pat_live_", text: $token)
                    .focused($isTokenFocused)
                    .submitLabel(.go)
                    .onSubmit { submit() }
            }
            HStack(spacing: 10) {
                Button(action: submit) { Text("连接").frame(minWidth: 64, minHeight: 32) }
                    .buttonStyle(.glassProminent)
                    .disabled(token.isEmpty || server.isEmpty)
                PasteButton(payloadType: String.self) { values in
                    guard let text = values.first else { return }
                    Task { @MainActor in paste(text) }
                }
                .buttonBorderShape(.capsule)
                .tint(Palette.ink2)
            }
        }
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
    }

    private func field<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.caption).foregroundStyle(Palette.muted)
            content()
                .frame(minHeight: 44)
                .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
        }
    }

    /// 整条配对链接和单独的令牌都能粘贴。
    private func paste(_ text: String) {
        if let link = try? PairingLink(link: text) {
            server = link.server.absoluteString
            token = link.token
        } else {
            token = text.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private func submit() {
        do {
            let link = try PairingLink(server: server, token: token)
            Task { await pair(link) }
        } catch {
            problem = PairingFailure.message(for: error)
        }
    }

    private func pair(_ link: PairingLink) async {
        guard !isPairing else { return }
        isPairing = true
        defer { isPairing = false }
        problem = nil
        do {
            try await model.pair(link)
            model.pairRequest = nil
            token = ""
            Haptics.success()
        } catch {
            model.pairRequest = nil
            problem = PairingFailure.message(for: error)
            Haptics.warning()
        }
    }
}
