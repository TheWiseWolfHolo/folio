import SwiftUI

/// 「安全与同步」里的应用更新。下好并校验过的安装包交给系统分享面板，由签名工具安装。
struct UpdateSection: View {
    @Environment(AppModel.self) private var model

    private var updates: UpdateCenter { model.updates }

    var body: some View {
        Section {
            LabeledContent("当前版本") {
                VStack(alignment: .trailing, spacing: 3) {
                    Text(InstalledRelease.current?.label ?? "读不出来")
                    if let commit = InstalledRelease.current?.commit { digest(commit.prefix(7)) }
                }
            }
            if let release = updates.available { details(release) }
            Button { check() } label: {
                HStack {
                    Text(updates.isChecking ? "正在检查" : "检查更新")
                    Spacer()
                    if updates.isChecking { ProgressView() }
                }
            }
            .disabled(updates.isChecking || updates.isDownloading || model.credential == nil)
            if let status { Text(status.text).font(.footnote).foregroundStyle(status.color) }
        } header: { Text("应用更新") } footer: {
            Text("安装包来自你自己的服务器，没有签名，下载后交给签名工具覆盖安装。")
        }
    }

    private var status: (text: String, color: Color)? {
        switch updates.outcome {
        case .upToDate: ("已是最新版本", Palette.sage)
        case .notPublished: ("暂未发布云端包", Palette.muted)
        case .failed(let message): (message, Palette.signalText)
        case nil: nil
        }
    }

    // MARK: 新版本

    @ViewBuilder
    private func details(_ release: FolioReleaseManifest) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("发现新版本 \(release.label)").font(.body.weight(.medium)).foregroundStyle(Palette.ink)
            if !release.notes.isEmpty { Text(release.notes).font(.subheadline).foregroundStyle(Palette.ink2) }
        }
        .accessibilityElement(children: .combine)
        LabeledContent("大小", value: Int64(release.sizeBytes).formatted(.byteCount(style: .file)))
        LabeledContent("提交") { digest(release.commit.prefix(7)) }
        LabeledContent("SHA-256") { digest(release.sha256.prefix(12)) }
        packageRows
    }

    @ViewBuilder
    private var packageRows: some View {
        switch updates.download {
        case .idle:
            Button("下载未签名 IPA", systemImage: "arrow.down.circle") { download() }
        case .running(let progress):
            HStack(spacing: 14) {
                progressRow(progress)
                Button("取消") { updates.cancelDownload() }.buttonStyle(.borderless).frame(minWidth: 44, minHeight: 44)
            }
            .accessibilityElement(children: .contain)
        case .ready(let file):
            ShareLink(item: file) { Label("已校验 · 导出或交给签名工具", systemImage: "square.and.arrow.up") }
            Button("清理安装包", systemImage: "trash", role: .destructive) { updates.discardPackage() }
        case .failed(let message):
            Text(message).font(.footnote).foregroundStyle(Palette.signalText)
            Button("重新下载", systemImage: "arrow.clockwise") { download() }
        }
    }

    private func progressRow(_ progress: DownloadProgress) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if progress.isVerifying || progress.receivedBytes == 0 {
                HStack(spacing: 10) {
                    ProgressView()
                    Text(Self.caption(progress))
                }
            } else {
                ProgressView(value: progress.fraction).tint(Palette.signal).animation(.linear(duration: 0.1), value: progress.fraction)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        Text(Self.caption(progress))
                        Spacer(minLength: 0)
                        percent(progress)
                    }
                    .lineLimit(1)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(Self.caption(progress))
                        percent(progress)
                    }
                }
            }
        }
        .font(.footnote.monospacedDigit())
        .foregroundStyle(Palette.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func percent(_ progress: DownloadProgress) -> some View {
        Text(progress.fraction, format: .percent.precision(.fractionLength(0)))
    }

    /// 例如「1.8 / 4.4 MB · 3.2 MB/s」。
    static func caption(_ progress: DownloadProgress) -> String {
        if progress.isVerifying { return "正在校验 SHA-256…" }
        if progress.receivedBytes == 0 { return "正在准备下载…" }
        func megabytes(_ bytes: Double) -> String { String(format: "%.1f", bytes / 1_000_000) }
        let size = "\(megabytes(Double(progress.receivedBytes))) / \(megabytes(Double(progress.totalBytes))) MB"
        return progress.bytesPerSecond > 0 ? size + " · \(megabytes(progress.bytesPerSecond)) MB/s" : size
    }

    private func digest(_ text: Substring) -> some View {
        Text(String(text)).font(.footnote.monospaced()).foregroundStyle(Palette.muted)
    }

    private func check() {
        guard let api = model.api else { return }
        Task { await updates.check(api) }
    }

    private func download() {
        guard let api = model.api else { return }
        updates.startDownload(api)
    }
}
