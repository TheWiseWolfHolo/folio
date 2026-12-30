import AVFoundation
import Foundation
import Observation

/// 录一段 M4A。录完交出内容，临时文件马上删掉。
@MainActor
@Observable
final class VoiceRecorder {
    /// 64 kbps 单声道录半小时约 14 MB，刚好在单个附件的上限以内。
    private static let longest: TimeInterval = 30 * 60
    /// 波形条数。每 65 毫秒采一次，约两秒走完一屏。
    static let waveLength = 28

    private(set) var isRecording = false
    private(set) var elapsed: TimeInterval = 0
    /// 最近几次的音量，新的在最后。
    private(set) var levels = [Float](repeating: 0, count: VoiceRecorder.waveLength)
    private(set) var problem: String?

    @ObservationIgnored private var recorder: AVAudioRecorder?
    @ObservationIgnored private var ticker: Task<Void, Never>?
    @ObservationIgnored private var onFinish: (@MainActor (AttachmentDraft) -> Void)?
    @ObservationIgnored private var isStarting = false
    @ObservationIgnored private var isCancelled = false

    func start(onFinish: @escaping @MainActor (AttachmentDraft) -> Void) async {
        guard !isRecording, !isStarting else { return }
        isStarting = true
        isCancelled = false
        defer { isStarting = false }
        problem = nil
        elapsed = 0
        guard await AVAudioApplication.requestRecordPermission() else {
            problem = "需要话筒权限，去系统设置里打开"
            return
        }
        // 等权限弹窗的时候面板可能已经关了。
        guard !isCancelled else { return }
        ClipPlayer.pauseCurrent()
        // 话筒一开系统就不让震动了，先震再录。
        Haptics.tap()
        let file = FileManager.default.temporaryDirectory.appending(path: "voice-\(UUID().uuidString).m4a", directoryHint: .notDirectory)
        do {
            let audio = AVAudioSession.sharedInstance()
            try audio.setCategory(.record, mode: .default)
            try audio.setActive(true)
            let recorder = try AVAudioRecorder(url: file, settings: [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC), AVSampleRateKey: 44_100, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 64_000
            ])
            recorder.isMeteringEnabled = true
            guard recorder.record(forDuration: Self.longest) else { throw CocoaError(.fileWriteUnknown) }
            self.recorder = recorder
        } catch {
            deactivate()
            problem = "话筒打不开，稍后再试"
            return
        }
        self.onFinish = onFinish
        levels = Array(repeating: 0, count: Self.waveLength)
        isRecording = true
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(65))
                guard !Task.isCancelled else { return }
                self?.tick()
            }
        }
    }

    /// 录到时限，或者来电话被系统打断时，录音器会自己停，已经录到的照样收下。
    private func tick() {
        guard isRecording, let recorder else { return }
        guard recorder.isRecording else { return stop() }
        elapsed = recorder.currentTime
        recorder.updateMeters()
        levels.removeFirst()
        levels.append(max(0, min(1, (recorder.averagePower(forChannel: 0) + 50) / 50)))
    }

    func stop() {
        isCancelled = true
        guard isRecording, let recorder else { return }
        if recorder.isRecording { elapsed = recorder.currentTime }
        close()
        let file = recorder.url
        defer { try? FileManager.default.removeItem(at: file) }
        guard elapsed >= 0.5, let data = try? Data(contentsOf: file), !data.isEmpty else {
            problem = "太短了，没录到声音"
            onFinish = nil
            return
        }
        let parts = Calendar.current.dateComponents([.month, .day, .hour, .minute], from: Date())
        let name = String(format: "录音 %02d-%02d %02d%02d.m4a", parts.month ?? 1, parts.day ?? 1, parts.hour ?? 0, parts.minute ?? 0)
        let draft = AttachmentDraft(filename: name, mimeType: "audio/mp4", data: data, durationMs: Int(elapsed * 1000))
        let finish = onFinish
        onFinish = nil
        finish?(draft)
    }

    func cancel() {
        isCancelled = true
        guard isRecording, let recorder else { return }
        close()
        onFinish = nil
        try? FileManager.default.removeItem(at: recorder.url)
    }

    private func close() {
        ticker?.cancel()
        ticker = nil
        recorder?.stop()
        recorder = nil
        isRecording = false
        deactivate()
        Haptics.tap()
    }

    private func deactivate() { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
}

/// 播放一个音频附件。全 App 同时只响一个，开始新的就暂停原来的。
@MainActor
@Observable
final class ClipPlayer {
    private static weak var current: ClipPlayer?

    private(set) var isPlaying = false
    private(set) var position: TimeInterval = 0
    private(set) var duration: TimeInterval = 0
    private(set) var isLoaded = false

    /// 手指按着进度条时，播放进度先不往上写，免得滑块弹回去。
    @ObservationIgnored private var isScrubbing = false
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var ticker: Task<Void, Never>?
    /// 每放掉一次加一，读盘晚回来的不再装进来。
    @ObservationIgnored private var generation = 0

    static func pauseCurrent() { current?.pause() }

    /// 整段读进内存，缓存文件被清掉后也不会读到一半。
    func load(_ file: URL) async throws {
        let started = generation
        let data = try await Task.detached(priority: .userInitiated) { try Data(contentsOf: file) }.value
        guard started == generation else { throw CancellationError() }
        try load(data)
    }

    func load(_ data: Data) throws {
        let player = try AVAudioPlayer(data: data)
        self.player = player
        duration = player.duration
        position = 0
        isLoaded = true
    }

    func toggle() throws {
        guard let player else { return }
        guard !player.isPlaying else { return pause() }
        if Self.current !== self { Self.current?.pause() }
        Self.current = self
        try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try AVAudioSession.sharedInstance().setActive(true)
        guard player.play() else { throw CocoaError(.fileReadCorruptFile) }
        isPlaying = true
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled, let self, let player = self.player else { return }
                if !self.isScrubbing { self.position = player.currentTime }
                if !player.isPlaying { return self.settle() }
            }
        }
    }

    func pause() {
        player?.pause()
        settle()
    }

    /// 拖动时只挪滑块，松手才真的跳过去。旁白调节没有按下和松手，直接跳。
    func scrub(to time: TimeInterval) {
        position = max(0, min(time, duration))
        if !isScrubbing { player?.currentTime = position }
    }

    func setScrubbing(_ scrubbing: Bool) {
        isScrubbing = scrubbing
        if !scrubbing { player?.currentTime = position }
    }

    /// 停下并放掉内容。
    func unload() {
        generation += 1
        player?.stop()
        player = nil
        isLoaded = false
        isScrubbing = false
        settle()
        position = 0
    }

    private func settle() {
        ticker?.cancel()
        ticker = nil
        guard isPlaying else { return }
        isPlaying = false
        if !isScrubbing { position = player?.currentTime ?? 0 }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
