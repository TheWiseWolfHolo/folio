import AVFoundation
import Foundation
import Observation

/// 录一段 M4A。录完交出内容，临时文件马上删掉。
@MainActor
@Observable
final class VoiceRecorder {
    /// 64 kbps 单声道录半小时约 14 MB，刚好在单个附件的上限以内。
    private static let longest: TimeInterval = 30 * 60

    private(set) var isRecording = false
    private(set) var elapsed: TimeInterval = 0
    private(set) var level: Float = 0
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
        isRecording = true
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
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
        level = max(0, min(1, (recorder.averagePower(forChannel: 0) + 50) / 50))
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
        level = 0
        deactivate()
    }

    private func deactivate() { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
}

/// 播放一个音频附件。
@MainActor
@Observable
final class ClipPlayer {
    private(set) var isPlaying = false
    private(set) var position: TimeInterval = 0
    private(set) var duration: TimeInterval = 0

    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var ticker: Task<Void, Never>?

    var isLoaded: Bool { player != nil }

    func load(_ file: URL) throws {
        // 整段读进内存，缓存文件被清掉后也不会读到一半。
        let player = try AVAudioPlayer(data: Data(contentsOf: file))
        self.player = player
        duration = player.duration
        position = 0
    }

    func toggle() throws {
        guard let player else { return }
        if player.isPlaying {
            player.pause()
            settle()
            return
        }
        try AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try AVAudioSession.sharedInstance().setActive(true)
        guard player.play() else { throw CocoaError(.fileReadCorruptFile) }
        isPlaying = true
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard !Task.isCancelled, let self, let player = self.player else { return }
                self.position = player.currentTime
                if !player.isPlaying { return self.settle() }
            }
        }
    }

    func seek(to time: TimeInterval) {
        player?.currentTime = max(0, min(time, duration))
        position = player?.currentTime ?? 0
    }

    /// 停下并放掉内容。
    func unload() {
        player?.stop()
        player = nil
        settle()
        position = 0
    }

    private func settle() {
        ticker?.cancel()
        ticker = nil
        guard isPlaying else { return }
        isPlaying = false
        position = player?.currentTime ?? 0
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}
