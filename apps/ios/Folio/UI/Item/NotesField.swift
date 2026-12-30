import SwiftUI

/// 备注。平时是排好版的只读内容，链接能点、文字能选；点「编辑」才能改，离开时自动存。
struct NotesField: View {
    @Binding var text: String
    let commit: () -> Void
    @State private var isEditing = false
    @FocusState private var isFocused: Bool

    var body: some View {
        if isEditing || text.isEmpty {
            TextField("补充说明，支持 Markdown", text: $text, axis: .vertical)
                .lineLimit(3...)
                .focused($isFocused)
                .onAppear { if isEditing { isFocused = true } }
                .onChange(of: isFocused) { _, focused in
                    isEditing = focused
                    if !focused { commit() }
                }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(SafeMarkdown.blocks(text).enumerated()), id: \.offset) { block($1) }
                }
                .textSelection(.enabled)
                Button("编辑", systemImage: "pencil") { isEditing = true }
                    .font(.subheadline)
                    .buttonStyle(.plain)
                    .foregroundStyle(Palette.signalText)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    .accessibilityLabel("编辑备注")
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .tint(Palette.signalText)
            .environment(\.openURL, OpenURLAction { url in
                SafeMarkdown.link(url.absoluteString) == nil ? .discarded : .systemAction
            })
        }
    }

    @ViewBuilder
    private func block(_ block: SafeMarkdown.Block) -> some View {
        switch block {
        case .heading(let level, let line):
            Text(line).font(.system(level == 1 ? .title3 : .headline, design: .serif)).foregroundStyle(Palette.ink)
        case .paragraph(let line):
            Text(line).foregroundStyle(Palette.ink)
        case .bullet(let line):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("·").foregroundStyle(Palette.muted).accessibilityHidden(true)
                Text(line).foregroundStyle(Palette.ink)
            }
        case .code(let code):
            Text(code)
                .font(.system(.footnote, design: .monospaced))
                .foregroundStyle(Palette.ink2)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background { RoundedRectangle(cornerRadius: 10).fill(Palette.well) }
        }
    }
}
