import SwiftUI
import UIKit
import UniformTypeIdentifiers

final class ShareViewController: UIViewController {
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
                if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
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

    var body: String {
        var parts: [String] = []
        for part in [title, text, url] {
            guard let clean = part?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty,
                  !parts.contains(where: { $0.contains(clean) }) else { continue }
            // 有些 App 的标题就是正文的开头，留完整的那份。
            parts.removeAll { clean.contains($0) }
            parts.append(clean)
        }
        return parts.joined(separator: "\n")
    }

    var kind: CaptureKind { text == nil ? (url == nil ? .text : .link) : (url == nil ? .text : .clip) }
}
