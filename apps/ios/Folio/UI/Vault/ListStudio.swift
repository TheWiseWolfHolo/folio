import SwiftUI

/// 整理清单：拖动或上移下移调顺序，新建、改名、归并、隐藏，把清单移进移出分组。
struct ListStudio: View {
    private enum Editing: Identifiable {
        case new, list(ListBucket)

        var id: String {
            switch self {
            case .new: "new"
            case .list(let list): list.slug
            }
        }
        var list: ListBucket? { if case .list(let list) = self { list } else { nil } }
    }

    private struct Merge: Identifiable {
        let source: ListBucket
        let target: ListBucket
        var id: String { source.slug + ">" + target.slug }
    }

    @Environment(AppModel.self) private var model
    @State private var editing: Editing?
    @State private var merging: Merge?
    @State private var dissolving: ListGroup?
    @State private var isNaming = false
    /// 正在改名的分组，为空表示新建。
    @State private var renaming: ListGroup?
    @State private var groupName = ""
    @State private var showsHidden = false

    var body: some View {
        let directory = model.directory
        List {
            Section {
                button("新建清单", "plus") { editing = .new }
                button("新建分组", "rectangle.stack.badge.plus") { name(nil) }
            }
            ForEach(directory.shelves) { shelf in
                Section { rows(shelf.lists) } header: { header(shelf.group, among: directory.shelves.map(\.group)) }
            }
            Section { rows(directory.loose) } header: { SectionTitle(text: "没归组的", count: directory.loose.count) }
            hidden
        }
        .paperList()
        .environment(\.editMode, .constant(.active))
        .refreshable { await model.refresh() }
        .sheet(item: $editing) { ListEditor(list: $0.list).folioOverlays() }
        .alert(renaming == nil ? "新建分组" : "分组改名", isPresented: $isNaming) {
            TextField("分组名称", text: $groupName)
            Button("取消", role: .cancel) {}
            Button(renaming == nil ? "建好" : "存下") { saveName() }
        } message: { Text("分组只有一层，里面放清单。") }
        .confirmationDialog("归并清单", isPresented: Binding(get: { merging != nil }, set: { if !$0 { merging = nil } }),
                            titleVisibility: .visible, presenting: merging) { merge in
            Button("归并") { Task { _ = await model.mergeList(merge.source, into: merge.target) } }
            Button("取消", role: .cancel) {}
        } message: { merge in
            Text("「\(name(of: merge.source))」里的条目全部移到「\(name(of: merge.target))」，原清单随后隐藏。")
        }
        .confirmationDialog("解散分组", isPresented: Binding(get: { dissolving != nil }, set: { if !$0 { dissolving = nil } }),
                            titleVisibility: .visible, presenting: dissolving) { group in
            Button("解散") { Task { await model.dissolve(group) } }
            Button("取消", role: .cancel) {}
        } message: { group in
            Text("「\(group.name)」这一层会去掉，里面的清单和条目都留着。")
        }
    }

    private func name(of list: ListBucket) -> String { Labels.list(list.slug, in: model.lists) }

    private func button(_ label: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(label, systemImage: symbol).foregroundStyle(Palette.signalText)
                .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .paperRow().listRowSeparatorTint(Palette.line)
    }

    // MARK: 分组

    private func name(_ group: ListGroup?) {
        renaming = group
        groupName = group?.name ?? ""
        isNaming = true
    }

    private func saveName() {
        let name = groupName.trimmingCharacters(in: .whitespacesAndNewlines), group = renaming
        guard !name.isEmpty, name.utf16.count <= 80 else { return model.say("分组名称写 1 到 80 个字", .problem) }
        Task {
            if let group { _ = await model.rename(group, to: name) } else { _ = await model.createGroup(name) }
        }
    }

    private func header(_ group: ListGroup, among groups: [ListGroup]) -> some View {
        let index = groups.firstIndex(of: group) ?? 0
        return HStack {
            SectionTitle(text: group.name)
            Menu {
                Button { name(group) } label: { Label("改名", systemImage: "pencil") }
                Button { move(group, by: -1, in: groups) } label: { Label("上移", systemImage: "arrow.up") }.disabled(index == 0)
                Button { move(group, by: 1, in: groups) } label: { Label("下移", systemImage: "arrow.down") }.disabled(index == groups.count - 1)
                Button { dissolving = group } label: { Label("解散", systemImage: "rectangle.stack.badge.minus") }
            } label: { more }
                .accessibilityLabel("管理分组「\(group.name)」")
        }
        .textCase(nil)
        .disabled(model.busy.contains(group.id) || model.busy.contains("reorder"))
    }

    private func move(_ group: ListGroup, by step: Int, in groups: [ListGroup]) {
        guard let index = groups.firstIndex(of: group), groups.indices.contains(index + step) else { return }
        var ids = groups.map(\.id)
        ids.swapAt(index, index + step)
        Task { await model.reorder(ListReorder(groupIds: ids)) }
    }

    // MARK: 清单

    private func rows(_ lists: [ListBucket]) -> some View {
        ForEach(lists) { list in
            row(list, among: lists).paperRow().listRowSeparatorTint(Palette.line).moveDisabled(list.isAnchor || model.busy.contains("reorder"))
        }
        .onMove { source, target in
            var next = lists
            next.move(fromOffsets: source, toOffset: target)
            Task { await model.reorder(ListReorder(next, from: lists)) }
        }
    }

    private func move(_ list: ListBucket, by step: Int, in lists: [ListBucket]) {
        guard let index = lists.firstIndex(where: { $0.slug == list.slug }), lists.indices.contains(index + step) else { return }
        var next = lists
        next.swapAt(index, index + step)
        Task { await model.reorder(ListReorder(next, from: lists)) }
    }

    /// 挪过去还会被弹回来的不给点：固定清单不动，置顶的和对 Agent 隐藏的各自成段。
    private func canMove(_ list: ListBucket, by step: Int, in lists: [ListBucket]) -> Bool {
        guard !list.isAnchor, let index = lists.firstIndex(where: { $0.slug == list.slug }), lists.indices.contains(index + step) else { return false }
        let other = lists[index + step]
        return !other.isAnchor && other.pinned == list.pinned && other.aiHidden == list.aiHidden
    }

    private var more: some View {
        Image(systemName: "ellipsis").foregroundStyle(Palette.ink2).frame(width: 44, height: 44).contentShape(Rectangle())
    }

    private func row(_ list: ListBucket, among lists: [ListBucket]) -> some View {
        HStack(spacing: 10) {
            Image(systemName: list.icon.symbol).foregroundStyle(Palette.tone(list.tone)).frame(width: 24)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(name(of: list)).foregroundStyle(Palette.ink)
                    if list.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Palette.muted).accessibilityLabel("已置顶") }
                    if list.authoredBy == .agent { Chip(text: "Agent 建的") }
                }
                Text(detail(list)).font(.caption).foregroundStyle(Palette.muted).lineLimit(1)
            }
            Spacer(minLength: 0)
            Menu {
                Button { editing = .list(list) } label: { Label("编辑", systemImage: "pencil") }
                Button {
                    Task { _ = await model.updateList(list, patch: ["pinned": .bool(!list.pinned)], done: list.pinned ? "已取消置顶" : "已置顶") }
                } label: { Label(list.pinned ? "取消置顶" : "置顶", systemImage: list.pinned ? "pin.slash" : "pin") }
                if !list.isAnchor {
                    Button { move(list, by: -1, in: lists) } label: { Label("上移", systemImage: "arrow.up") }
                        .disabled(!canMove(list, by: -1, in: lists))
                    Button { move(list, by: 1, in: lists) } label: { Label("下移", systemImage: "arrow.down") }
                        .disabled(!canMove(list, by: 1, in: lists))
                    if !model.listGroups.isEmpty { shelfMenu(list) }
                    Menu {
                        // 并进私密或隐藏清单会改变条目的可见性，不在这里提供。
                        ForEach(model.activeLists.filter { $0.slug != list.slug && $0.slug != "private" && !$0.aiHidden }) { target in
                            Button(name(of: target)) { merging = Merge(source: list, target: target) }
                        }
                    } label: { Label("归并到", systemImage: "arrow.triangle.merge") }
                    Button { Task { await model.setHidden(list, true) } } label: { Label("隐藏", systemImage: "eye.slash") }
                }
            } label: { more }
                .accessibilityLabel("管理「\(name(of: list))」")
        }
        .font(.subheadline)
        .frame(minHeight: 52)
        .disabled(model.busy.contains(list.id) || model.busy.contains("reorder"))
    }

    private func shelfMenu(_ list: ListBucket) -> some View {
        Menu {
            ForEach(model.listGroups.filter { $0.id != list.groupId }) { group in
                Button(group.name) { Task { await model.reorder(ListReorder(moves: [.init(slug: list.slug, groupId: group.id)])) } }
            }
            if list.groupId != nil {
                Button("移出分组") { Task { await model.reorder(ListReorder(moves: [.init(slug: list.slug, groupId: nil)])) } }
            }
        } label: { Label("移到分组", systemImage: "rectangle.stack") }
    }

    private func detail(_ list: ListBucket) -> String {
        [list.isAnchor ? ListKind.system.label : list.kind.label, list.itemCount.map { "\($0) 条" }, list.description.isEmpty ? nil : list.description]
            .compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder
    private var hidden: some View {
        let lists = model.lists.filter(\.isArchived)
        if !lists.isEmpty {
            Section {
                if showsHidden {
                    ForEach(lists) { list in
                        HStack(spacing: 10) {
                            Image(systemName: list.icon.symbol).foregroundStyle(Palette.muted).frame(width: 24)
                            Text(name(of: list)).foregroundStyle(Palette.muted)
                            Spacer(minLength: 0)
                            Button("恢复") { Task { await model.setHidden(list, false) } }
                                .buttonStyle(.plain)
                                .foregroundStyle(Palette.signalText)
                                .frame(minWidth: 44, minHeight: 44)
                                .accessibilityLabel("恢复「\(name(of: list))」")
                        }
                        .font(.subheadline)
                        .disabled(model.busy.contains(list.id))
                        .paperRow().listRowSeparatorTint(Palette.line)
                    }
                }
            } header: {
                FoldHeader(isOpen: showsHidden) { showsHidden.toggle() } content: { SectionTitle(text: "已隐藏", count: lists.count) }
            }
        }
    }
}

private struct ListEditor: View {
    let list: ListBucket?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var draft: ListDraft
    @State private var isSaving = false
    @FocusState private var isNaming: Bool

    init(list: ListBucket?) {
        self.list = list
        _draft = State(initialValue: list.map { ListDraft($0) } ?? ListDraft())
    }

    /// 当前用着的图标不在可选范围里时也列出来，不然看不出选的是哪个。
    private var icons: [ListIcon] {
        ListIcon.choices.contains(draft.icon) ? ListIcon.choices : [draft.icon] + ListIcon.choices
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    // 固定清单的名称服务端不让改。
                    TextField("清单名称", text: $draft.name)
                        .font(.system(.title3, design: .serif)).foregroundStyle(Palette.ink)
                        .focused($isNaming)
                        .submitLabel(.done)
                        .disabled(list?.isAnchor == true)
                    TextField("一句话说明，可以不写", text: $draft.description).foregroundStyle(Palette.ink2)
                    swatches
                    symbols
                    if list?.isAnchor != true { kinds }
                    Toggle("置顶", isOn: $draft.pinned).tint(Palette.sage)
                }
                .font(.subheadline)
                .buttonStyle(.plain)
                .padding(20)
            }
            .scrollDismissesKeyboard(.interactively)
            .background { PaperBackground() }
            .navigationTitle(list == nil ? "新建清单" : "编辑清单")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        ProgressView().accessibilityLabel("正在存")
                    } else {
                        Button(list == nil ? "建好" : "存") { Task { await save() } }.disabled(!draft.isValid)
                    }
                }
            }
        }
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
            await model.updateList(list, patch: draft.changes(from: list), done: "清单已更新")
        } else {
            await model.createList(draft)
        }
        if isSaved { dismiss() }
    }
}
