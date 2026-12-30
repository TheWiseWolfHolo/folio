import SwiftUI
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
    /// 扩展最多用 120 MB 内存。压缩后的静态图每张不到 1 MB，主要拦成堆的大动图。
    private static let imageBudget = 40 * 1024 * 1024

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareView(load: { [weak self] in
            await Self.read(self?.extensionContext?.inputItems ?? [])
        }, finish: { [weak self] in
            self?.extensionContext?.completeRequest(returningItems: nil)
        }, cancel: { [weak self] in
            self?.extensionContext?.cancelRequest(withError: CocoaError(.userCancelled))
        }))
        addChild(host)
        host.view.frame = view.bounds
        host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(host.view)
        host.didMove(toParent: self)
    }

    /// 网页给链接和标题，选中的文字单独给。两样都有就都留下。
    private static func read(_ inputs: [Any]) async -> SharedContent {
        var content = SharedContent()
        for item in inputs.compactMap({ $0 as? NSExtensionItem }) {
            if content.title == nil { content.title = item.attributedTitle?.string ?? item.attributedContentText?.string }
            for provider in item.attachments ?? [] {
                // 截图和相册给的是图片，有些 App 同时附带文件网址，图片要排在前面判断。
                if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                    content.imageCount += 1
                    guard content.images.count < AttachmentDraft.maxCount else { continue }
                    let fallback = "图片 \(content.imageCount)"
                    let used = content.images.reduce(0) { $0 + $1.data.count }
                    if let image = await loadImage(provider, fallback: fallback), used + image.data.count <= imageBudget {
                        content.images.append(image)
                    }
                } else if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
                    if content.url == nil, let url = await loadURL(provider), url.scheme == "https" || url.scheme == "http" {
                        content.url = url.absoluteString
                    }
                } else if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
                    if content.text == nil { content.text = await loadText(provider) }
                }
            }
        }
        return content
    }

    private nonisolated static func loadURL(_ provider: NSItemProvider) async -> URL? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: URL.self) { url, _ in continuation.resume(returning: url) }
        }
    }

    /// 一次只处理一张，压缩完就放掉原图，不超过扩展的内存上限。
    private nonisolated static func loadImage(_ provider: NSItemProvider, fallback: String) async -> AttachmentDraft? {
        let name = provider.suggestedName ?? fallback
        let fromFile: AttachmentDraft? = await withCheckedContinuation { continuation in
            _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { file, _ in
                // 临时文件在回调结束后就没了，要在这里缩完。直接从文件缩，原图不进内存。
                continuation.resume(returning: autoreleasepool { file.flatMap { AttachmentDraft.image(file: $0, name: name) } })
            }
        }
        if let fromFile { return fromFile }
        // 系统截图编辑界面只给内存里的图片，没有文件。
        return await withCheckedContinuation { continuation in
            guard provider.canLoadObject(ofClass: UIImage.self) else { return continuation.resume(returning: nil) }
            _ = provider.loadObject(ofClass: UIImage.self) { image, _ in
                continuation.resume(returning: autoreleasepool {
                    (image as? UIImage).flatMap(Self.shrunk).map { AttachmentDraft(filename: Self.jpegName(name), mimeType: "image/jpeg", data: $0) }
                })
            }
        }
    }

    private nonisolated static func jpegName(_ name: String) -> String {
        let stem = (name as NSString).deletingPathExtension
        return (stem.isEmpty ? "图片" : stem) + ".jpg"
    }

    /// 先画成小图，直接编成 JPEG，不经过 PNG 再压一遍。透明处垫白。
    private nonisolated static func shrunk(_ image: UIImage) -> Data? {
        let width = image.size.width * image.scale, height = image.size.height * image.scale
        guard width >= 1, height >= 1 else { return nil }
        let ratio = min(1, CGFloat(ImageShrinker.longestSide) / max(width, height))
        let size = CGSize(width: max(1, (width * ratio).rounded()), height: max(1, (height * ratio).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.82) { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            image.draw(in: CGRect(origin: .zero, size: size))
        }
    }

    private nonisolated static func loadText(_ provider: NSItemProvider) async -> String? {
        await withCheckedContinuation { continuation in
            _ = provider.loadObject(ofClass: String.self) { text, _ in continuation.resume(returning: text) }
        }
    }
}

struct SharedContent: Sendable {
    var title: String?
    var url: String?
    var text: String?
    var images: [AttachmentDraft] = []
    /// 分享过来的图片总数，和 `images` 的差就是没读出来的。
    var imageCount = 0

    var body: String {
        // 纯图片分享时（即使附带空白文本），系统常把图片文件名放进 attributedTitle，避免预填进正文绕过私密占位。
        let hasText = text?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasUrl = url?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let includeTitle = hasUrl || hasText || images.isEmpty
        var parts: [String] = []
        for part in [includeTitle ? title : nil, text, url] {
            guard let clean = part?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty,
                  !parts.contains(where: { $0.contains(clean) }) else { continue }
            // 有些 App 的标题就是正文的开头，留完整的那份。
            parts.removeAll { clean.contains($0) }
            parts.append(clean)
        }
        return parts.joined(separator: "\n")
    }

    /// 只有图片没有文字时，原文写这句。私密分享不把文件名放进记录正文。
    func imageCaption(isPrivate: Bool = false) -> String {
        if isPrivate {
            return images.count == 1 ? "私密图片" : "\(images.count) 张私密图片"
        }
        return images.count == 1 ? "分享的图片：\(images[0].filename)" : "分享的 \(images.count) 张图片"
    }

    var kind: CaptureKind {
        if !images.isEmpty { return .image }
        return textKind
    }

    private var textKind: CaptureKind { text == nil ? (url == nil ? .text : .link) : (url == nil ? .text : .clip) }
}
