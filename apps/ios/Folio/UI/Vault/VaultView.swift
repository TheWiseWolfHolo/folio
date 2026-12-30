import SwiftUI

struct VaultView: View {
    private enum Filter: CaseIterable {
        case all, ideas, references, personal, closed

        var label: String {
            switch self {
            case .all: "全部"
            case .ideas: "灵感"
            case .references: "资料"
            case .personal: "私密"
            case .closed: "已归档"
            }
        }
    }

    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var filter = Filter.all
    @State private var tag: String?

    private var scoped: [FolioItem] {
        model.items.filter { item in
            if filter == .closed { return item.status.isClosed }
            guard !item.status.isClosed else { return false }
            switch filter {
            case .personal: return item.isPrivate
            case .ideas: return !item.isPrivate && (item.kind == .idea || item.horizon == .someday)
            case .references: return !item.isPrivate && item.kind == .reference
            default: return item.isPrivate || [.vault, .someday, .soon].contains(item.horizon)
            }
        }
    }

    private var visible: [FolioItem] {
        guard let tag else { return scoped }
        // 上锁时按标签筛出私密条目，等于透露了它的标签。
        return scoped.filter { !model.isMasked($0) && $0.allTags.contains(tag) }
    }

    private var tags: [String] {
        var counts: [String: Int] = [:]
        for item in scoped where !model.isMasked(item) { for tag in item.allTags { counts[tag, default: 0] += 1 } }
        return counts.sorted { ($1.value, $0.key) < ($0.value, $1.key) }.prefix(16).map(\.key)
    }

    private var groups: [(slug: String, items: [FolioItem])] {
        let bySlug = Dictionary(grouping: visible, by: \.listSlug)
        let order = model.lists.map(\.slug)
        return bySlug.map { (slug: $0.key, items: $0.value) }.sorted {
            (order.firstIndex(of: $0.slug) ?? .max, $0.slug) < (order.firstIndex(of: $1.slug) ?? .max, $1.slug)
        }
    }

    var body: some View {
        List {
            ScrollView(.horizontal) {
                GlassPills(options: Filter.allCases, selection: filter, label: \.label) {
                    filter = $0
                    tag = nil
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 6)
            }
            .scrollIndicators(.hidden)
            .listRowInsets(EdgeInsets())
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            if !tags.isEmpty { tagRow }
            SyncNotice().paperRow().listRowSeparator(.hidden)
            if filter == .personal, !gate.isOpen { lockNote } else { listing }
        }
        .paperList()
        .refreshable { await model.refresh() }
        .navigationTitle("资料库")
        .toolbarTitleDisplayMode(.large)
        .folioToolbar()
        .toolbar {
            if gate.isEnabled {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { Task { if gate.isOpen { gate.lock() } else { await gate.unlock() } } } label: {
                        Image(systemName: gate.isOpen ? "lock.open" : "lock")
                            .contentTransition(.symbolEffect(.replace))
                    }
                    .accessibilityLabel(gate.isOpen ? "锁上私密条目" : "验证并显示私密条目")
                }
            }
        }
    }

    private var tagRow: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 18) {
                ForEach(tags, id: \.self) { name in
                    Button { tag = tag == name ? nil : name } label: {
                        Text("#" + name)
                            .font(.subheadline.weight(tag == name ? .semibold : .regular))
                            .foregroundStyle(tag == name ? Palette.signalText : Palette.muted)
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(tag == name ? .isSelected : [])
                }
            }
            .padding(.horizontal, 20)
        }
        .scrollIndicators(.hidden)
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
    }

    private var lockNote: some View {
        QuietNote(title: "私密条目锁着", detail: gate.problem ?? "切到别的 App 就会重新锁上。", actionLabel: "验证后查看") {
            Task { await gate.unlock() }
        }
        .paperRow().listRowSeparator(.hidden)
    }

    @ViewBuilder
    private var listing: some View {
        ForEach(groups, id: \.slug) { group in
            Section {
                ForEach(group.items) { item in
                    ItemRow(item: item, showsHorizon: true).paperRow().listRowSeparatorTint(Palette.line)
                }
            } header: {
                SectionTitle(text: Labels.list(group.slug, in: model.lists), count: group.items.count)
            }
        }
        if groups.isEmpty, model.snapshot != nil {
            QuietNote(title: "这里还是空的", detail: "从收件箱把想留的放进资料库。").paperRow().listRowSeparator(.hidden)
        }
    }
}
