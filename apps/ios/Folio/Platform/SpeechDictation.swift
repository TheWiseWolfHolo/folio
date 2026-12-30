import AVFoundation
import Observation
import Speech

/// 中文听写。已经听到的内容随时在 `text` 里，识别中断或出错都不会清掉。
@MainActor
@Observable
final class SpeechDictation {
    enum Phase: Equatable { case idle, starting, listening, finishing }

    private(set) var phase = Phase.idle
    /// 话筒还占着，包括停下后等最后一小段识别完。
    var isRecording: Bool { phase == .listening || phase == .finishing }
    private(set) var level: Float = 0
    private(set) var problem: String?
    private var committed = ""
    private var partial = ""

    var text: String { committed + partial }

    @ObservationIgnored private let engine = AVAudioEngine()
    @ObservationIgnored private let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN"))
    @ObservationIgnored private let feed = RequestFeed()
    @ObservationIgnored private var task: SFSpeechRecognitionTask?
    @ObservationIgnored private var watchers: [Task<Void, Never>] = []
    @ObservationIgnored private var vocabulary: [String] = []
    @ObservationIgnored private var round = 0
    @ObservationIgnored private var emptyFailures = 0
    @ObservationIgnored private var utteranceEnded = false
    @ObservationIgnored private var isCancelled = false
    @ObservationIgnored private var ending: Task<Void, Never>?

    func start(vocabulary: [String]) async {
        guard phase == .idle else { return }
        phase = .starting
        isCancelled = false
        defer { if phase == .starting { phase = .idle } }
        committed = ""
        partial = ""
        problem = nil
        emptyFailures = 0
        self.vocabulary = vocabulary
        guard await Self.requestSpeechAccess(), await AVAudioApplication.requestRecordPermission() else {
            problem = "需要话筒和语音识别权限，去系统设置里打开。也可以先用键盘记"
            return
        }
        // 等权限弹窗的时候面板可能已经关了。
        guard !isCancelled else { return }
        guard let recognizer, recognizer.isAvailable else {
            problem = "语音识别现在用不了，先用键盘记"
            return
        }
        ClipPlayer.pauseCurrent()
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .measurement, options: .duckOthers)
            try audio.setActive(true, options: .notifyOthersOnDeactivation)
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                problem = "没有可用的话筒"
                deactivateAudio()
                return
            }
            input.removeTap(onBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: format, block: Self.tap(feed) { [weak self] level in
                Task { @MainActor in if self?.phase == .listening { self?.level = level } }
            })
            engine.prepare()
            try engine.start()
        } catch {
            engine.inputNode.removeTap(onBus: 0)
            deactivateAudio()
            problem = "话筒打不开，先用键盘记"
            return
        }
        phase = .listening
        listen()
        watch()
    }

    /// 停止收音，等最后一小段识别完再返回，最多等一秒。
    func stop() async {
        isCancelled = true
        if let ending { return await ending.value }
        guard isRecording else { return }
        let work = Task { await finish() }
        ending = work
        await work.value
        ending = nil
    }

    private func finish() async {
        phase = .finishing
        level = 0
        watchers.forEach { $0.cancel() }
        watchers = []
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        feed.end()
        for _ in 0..<20 where task != nil {
            try? await Task.sleep(for: .milliseconds(50))
        }
        commit()
        round += 1
        task?.cancel()
        task = nil
        deactivateAudio()
        phase = .idle
    }

    // MARK: 识别

    private func listen() {
        guard let recognizer else { return }
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.addsPunctuation = true
        request.contextualStrings = Array(vocabulary.prefix(100))
        // 能在本机识别就不把录音发给苹果。
        request.requiresOnDeviceRecognition = recognizer.supportsOnDeviceRecognition
        round += 1
        utteranceEnded = false
        feed.replace(with: request)
        let current = round
        task = recognizer.recognitionTask(with: request, resultHandler: Self.handler { [weak self] update in
            Task { @MainActor in self?.receive(update, round: current) }
        })
    }

    private func receive(_ update: Update, round: Int) {
        guard round == self.round else { return }
        if let text = update.text {
            // 本机识别在停顿后会从头给新的一句，之前那句要先收下。
            if utteranceEnded, text.count < partial.count || !text.hasPrefix(partial.prefix(2)) { commit() }
            utteranceEnded = update.endsUtterance
            if !text.isEmpty {
                partial = text
                emptyFailures = 0
            }
        }
        guard update.isFinal || update.hasFailed else { return }
        commit()
        task = nil
        guard isRecording, ending == nil else { return }
        if update.hasFailed { emptyFailures += 1 }
        if emptyFailures > 3 {
            problem = "听写断了，已经听到的都留着，可以接着打字"
            Task { await stop() }
        } else {
            listen()
        }
    }

    private func commit() {
        committed += partial
        partial = ""
    }

    private func watch() {
        let names: [Notification.Name] = [AVAudioSession.interruptionNotification, .AVAudioEngineConfigurationChange]
        watchers = names.map { name in
            Task { [weak self] in
                for await _ in NotificationCenter.default.notifications(named: name).map({ _ in () }) {
                    guard let self, self.isRecording, self.ending == nil else { return }
                    // 换音频设备但引擎还在收音时不用停。
                    if name == .AVAudioEngineConfigurationChange, self.engine.isRunning { continue }
                    self.problem = "听写被打断了，已经听到的都留着"
                    Task { await self.stop() }
                    return
                }
            }
        }
    }

    private func deactivateAudio() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    // 下面几个闭包由系统在后台线程调用，放在 nonisolated 里构造，避免带上主线程隔离后触发运行时检查。

    private struct Update: Sendable {
        let text: String?
        let isFinal: Bool
        let endsUtterance: Bool
        let hasFailed: Bool
    }

    private nonisolated static func requestSpeechAccess() async -> Bool {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0 == .authorized) }
        }
    }

    private nonisolated static func handler(_ send: @escaping @Sendable (Update) -> Void)
        -> (SFSpeechRecognitionResult?, Error?) -> Void {
        { result, error in
            send(Update(text: result?.bestTranscription.formattedString, isFinal: result?.isFinal ?? false,
                        endsUtterance: result?.speechRecognitionMetadata != nil, hasFailed: error != nil))
        }
    }

    private nonisolated static func tap(_ feed: RequestFeed, level: @escaping @Sendable (Float) -> Void) -> AVAudioNodeTapBlock {
        { buffer, _ in
            feed.append(buffer)
            guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
            var sum: Float = 0
            for index in 0..<Int(buffer.frameLength) { sum += samples[index] * samples[index] }
            level(min(1, (sum / Float(buffer.frameLength)).squareRoot() * 8))
        }
    }
}

/// 音频线程往当前请求里送数据，主线程随时换请求。
private final class RequestFeed: @unchecked Sendable {
    private let lock = NSLock()
    private var request: SFSpeechAudioBufferRecognitionRequest?

    func replace(with next: SFSpeechAudioBufferRecognitionRequest) {
        lock.withLock { request = next }
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock { request?.append(buffer) }
    }

    func end() {
        lock.withLock {
            request?.endAudio()
            request = nil
        }
    }
}
