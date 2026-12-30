import SwiftUI

/// 分组工坊。直接在资料库里展开，新建、改名、换图标和色调、归并、隐藏都在这里。
struct GroupStudio: View {
    @Environment(AppModel.self) private var model
    /// 正在编辑哪个分组，空字符串表示新建。
    @State private var editing: String?
    @State private var showsHidden = false
    @State private var merging: Merge?

    private struct Merge: Identifiable {
        let source: ListBucket
        let target: ListBucket
        var id: String { source.slug + ">" + target.slug }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if editing == "" {
                GroupEditor(list: nil) { editing = nil }
            } else {
                Button { withAnimation(.snappy) { editing = "" } } label: {
                    Label("新建分组", systemImage: "plus").foregroundStyle(Palette.signalText)
                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                        .contentShape(Rectangle())
                }
            }
            ForEach(model.activeLists) { list in
                Palette.line.frame(height: 1)
                if editing == list.slug { GroupEditor(list: list) { editing = nil } } else { row(list) }
            }
            hiddenLists
        }
        .font(.subheadline)
        .buttonStyle(.plain)
        .confirmationDialog("归并分组", isPresented: Binding(get: { merging != nil }, set: { if !$0 { merging = nil } }),
                            titleVisibility: .visible, presenting: merging) { merge in
            Button("归并") { Task { _ = await model.mergeList(merge.source, into: merge.target) } }
            Button("取消", role: .cancel) {}
        } message: { merge in
            Text("「\(name(merge.source))」里的条目全部移到「\(name(merge.target))」，原分组随后隐藏。")
        }
    }

    private func name(_ list: ListBucket) -> String { Labels.list(list.slug, in: model.lists) }

    private func row(_ list: ListBucket) -> some View {
        HStack(spacing: 10) {
            Image(systemName: list.icon.symbol).foregroundStyle(Palette.tone(list.tone)).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name(list)).foregroundStyle(Palette.ink)
                    if list.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Palette.muted).accessibilityLabel("已置顶") }
                    if list.authoredBy == .agent { Chip(text: "Agent 建的") }
                }
                Text(detail(list)).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
            }
            Spacer(minLength: 0)
            Menu {
                Button { withAnimation(.snappy) { editing = list.slug } } label: { Label("编辑", systemImage: "pencil") }
                Button {
                    Task { _ = await model.updateList(list, patch: ["pinned": .bool(!list.pinned)], done: list.pinned ? "已取消置顶" : "已置顶") }
                } label: { Label(list.pinned ? "取消置顶" : "置顶", systemImage: list.pinned ? "pin.slash" : "pin") }
                if !list.isAnchor {
                    Menu {
                        // 并进私密会改变条目的可见性，不在这里提供。
                        ForEach(model.activeLists.filter { $0.slug != list.slug && $0.slug != "private" }) { target in
                            Button(name(target)) { merging = Merge(source: list, target: target) }
                        }
                    } label: { Label("归并到", systemImage: "arrow.triangle.merge") }
                    Button { Task { await model.setHidden(list, true) } } label: { Label("隐藏", systemImage: "eye.slash") }
                }
            } label: {
                Image(systemName: "ellipsis").foregroundStyle(Palette.ink2).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("管理「\(name(list))」")
        }
        .frame(minHeight: 52)
        .disabled(model.busy.contains(list.id))
    }

    private func detail(_ list: ListBucket) -> String {
        [list.isAnchor ? ListKind.system.label : list.kind.label, list.itemCount.map { "\($0) 条" }, list.description.isEmpty ? nil : list.description]
            .compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder
    private var hiddenLists: some View {
        let lists = model.lists.filter(\.isArchived)
        if !lists.isEmpty {
            Palette.line.frame(height: 1)
            Button { withAnimation(.snappy) { showsHidden.toggle() } } label: {
                HStack {
                    SectionTitle(text: "已隐藏", count: lists.count)
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(Palette.muted)
                        .rotationEffect(.degrees(showsHidden ? 90 : 0))
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .accessibilityValue(showsHidden ? "已展开" : "已收起")
            if showsHidden {
                ForEach(lists) { list in
                    HStack(spacing: 10) {
                        Image(systemName: list.icon.symbol).foregroundStyle(Palette.muted).frame(width: 24)
                        Text(name(list)).foregroundStyle(Palette.muted)
                        Spacer(minLength: 0)
                        Button("恢复") { Task { await model.setHidden(list, false) } }
                            .foregroundStyle(Palette.signalText)
                            .frame(minWidth: 44, minHeight: 44)
                            .accessibilityLabel("恢复「\(name(list))」")
                    }
                    .disabled(model.busy.contains(list.id))
                }
            }
        }
    }
}

private struct GroupEditor: View {
    let list: ListBucket?
    let close: () -> Void
    @Environment(AppModel.self) private var model
    @State private var draft: ListDraft
    @State private var isSaving = false
    @FocusState private var isNaming: Bool

    init(list: ListBucket?, close: @escaping () -> Void) {
        self.list = list
        self.close = close
        _draft = State(initialValue: list.map { ListDraft($0) } ?? ListDraft())
    }

    /// 当前用着的图标不在可选范围里时也列出来，不然看不出选的是哪个。
    private var icons: [ListIcon] {
        ListIcon.choices.contains(draft.icon) ? ListIcon.choices : [draft.icon] + ListIcon.choices
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            TextField("分组名称", text: $draft.name)
                .font(.system(.title3, design: .serif)).foregroundStyle(Palette.ink)
                .focused($isNaming)
                .submitLabel(.done)
            TextField("一句话说明，可以不写", text: $draft.description).foregroundStyle(Palette.ink2)
            swatches
            symbols
            if list?.isAnchor != true { kinds }
            Toggle("置顶", isOn: $draft.pinned).tint(Palette.sage)
            GlassEffectContainer(spacing: 10) {
                HStack(spacing: 10) {
                    Button { Task { await save() } } label: { Text(list == nil ? "建好" : "存下").frame(minHeight: 28) }
                        .buttonStyle(.glassProminent)
                        .disabled(!draft.isValid || isSaving)
                    Button { withAnimation(.snappy) { close() } } label: { Text("取消").frame(minHeight: 28) }
                        .buttonStyle(.glass)
                }
            }
        }
        .padding(.vertical, 14)
        .onAppear { if list == nil { isNaming = true } }
    }

    private var swatches: some View {
        HStack(spacing: 6) {
            ForEach(ListTone.allCases, id: \.self) { tone in
                let isOn = draft.tone == tone
                Button { draft.tone = tone } label: {
                    Circle().fill(Palette.tone(tone)).frame(width: 22, height: 22)
                        .overlay { Circle().stroke(isOn ? Palette.ink : .clear, lineWidth: 1.5).padding(-4) }
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(tone.label)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(.leading, -11)
    }

    private var symbols: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 4)], spacing: 4) {
            ForEach(icons, id: \.self) { icon in
                let isOn = draft.icon == icon
                Button { draft.icon = icon } label: {
                    Image(systemName: icon.symbol)
                        .foregroundStyle(isOn ? Palette.tone(draft.tone) : Palette.muted)
                        .frame(width: 44, height: 44)
                        .background { if isOn { RoundedRectangle(cornerRadius: 12).fill(Palette.well) } }
                        .contentShape(Rectangle())
                }
                .accessibilityLabel(icon.label)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
    }

    private var kinds: some View {
        VStack(alignment: .leading, spacing: 6) {
            Picker("类型", selection: $draft.kind) {
                ForEach(ListKind.choices, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            Text(draft.kind.hint).font(.caption).foregroundStyle(Palette.muted)
        }
    }

    private func save() async {
        guard draft.isValid, !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        let isSaved = if let list {
            await model.updateList(list, patch: draft.changes(from: list), done: "分组已更新")
        } else {
            await model.createList(draft)
        }
        if isSaved { withAnimation(.snappy) { close() } }
    }
}
