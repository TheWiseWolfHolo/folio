import SwiftUI

enum VaultRoute: Hashable {
    case upcoming, ledger, list(String), ideas, references, closed
}

/// 资料库首页就是一份竖排目录：上面两条固定的，下面是分组和清单。
struct VaultView: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var folds = FoldMemory("vault")
    @State private var isArranging = false

    var body: some View {
        Group {
            if isArranging { ListStudio() } else { directory }
        }
        .navigationTitle(isArranging ? "整理清单" : "资料库")
        .toolbarTitleDisplayMode(.large)
        .folioToolbar()
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                Button(isArranging ? "完成" : "整理") { withAnimation(.snappy) { isArranging.toggle() } }
                    .disabled(model.snapshot == nil)
            }
            if gate.isEnabled { ToolbarItem(placement: .topBarTrailing) { LockButton() } }
        }
        .navigationDestination(for: VaultRoute.self) { route in
            switch route {
            case .upcoming: UpcomingView()
            case .ledger: LedgerView()
            case .list, .ideas, .references, .closed: ListPage(route: route)
            }
        }
        .task(id: model.agendaReloadKey) { await model.loadAgenda() }
    }

    private var directory: some View {
        List {
            SyncNotice().paperRow().listRowSeparator(.hidden)
            link(.upcoming, "calendar", "接下来", tone: .amber, note: upcomingNote)
            link(.ledger, "creditcard", "续费账页", tone: .sage, note: gate.isOpen ? "按卡和币种算，近 30 天或 90 天" : "验证后查看")
            let directory = model.directory
            ForEach(directory.shelves) { shelf in
                let isOpen = !folds.isFolded(shelf.id)
                Section {
                    if isOpen {
                        ForEach(shelf.lists) { listLink($0) }
                        if shelf.lists.isEmpty {
                            Text("还没有清单，点「整理」把清单移进来").font(.footnote).foregroundStyle(Palette.muted)
                                .paperRow(top: 10, bottom: 10).listRowSeparator(.hidden)
                        }
                    }
                } header: {
                    FoldHeader(isOpen: isOpen) { folds.toggle(shelf.id) } content: { SectionTitle(text: shelf.group.name, count: shelf.lists.count) }
                }
            }
            if !directory.loose.isEmpty {
                Section { ForEach(directory.loose) { listLink($0) } } header: { SectionTitle(text: directory.shelves.isEmpty ? "清单" : "没归组的") }
            }
            if model.snapshot != nil {
                Section {
                    link(.ideas, "lightbulb", "灵感")
                    link(.references, "bookmark", "资料")
                    link(.closed, "archivebox", "已归档")
                } header: { SectionTitle(text: "按类别看") }
            }
        }
        .paperList()
        .refreshable {
            await model.refresh()
            await model.loadAgenda()
        }
    }

    private var upcomingNote: String {
        let upcoming = Upcoming(agenda: model.agenda, items: model.items, today: model.today, zone: model.zone)
        if let week = upcoming.stretches.first(where: { $0.reach == .week }) { return "7 天内有 \(week.count) 项" }
        guard let next = upcoming.entries.first, let date = WireDate.parse(next.date) else { return "近期没有写着日子的事" }
        return "最近的一项在 " + Labels.day(date)
    }

    private func link(_ route: VaultRoute, _ symbol: String, _ title: String, tone: ListTone = .ink, note: String? = nil) -> some View {
        NavigationLink(value: route) {
            HStack(spacing: 12) {
                Image(systemName: symbol).foregroundStyle(Palette.tone(tone)).frame(width: 26)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(Palette.ink)
                    if let note { Text(note).font(.caption).foregroundStyle(Palette.muted) }
                }
            }
            .frame(minHeight: 48)
        }
        .paperRow().listRowSeparatorTint(Palette.line)
    }

    private func listLink(_ list: ListBucket) -> some View {
        NavigationLink(value: VaultRoute.list(list.slug)) {
            HStack(spacing: 12) {
                Image(systemName: list.icon.symbol).foregroundStyle(Palette.tone(list.tone)).frame(width: 26)
                Text(Labels.list(list.slug, in: model.lists)).foregroundStyle(Palette.ink).lineLimit(1)
                if list.pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Palette.muted).accessibilityLabel("已置顶") }
                Spacer(minLength: 8)
                if let count = list.itemCount, count > 0 {
                    Text("\(count)").font(.footnote.monospacedDigit()).foregroundStyle(Palette.muted).accessibilityLabel("\(count) 条")
                }
            }
            .frame(minHeight: 48)
        }
        .paperRow().listRowSeparatorTint(Palette.line)
    }
}

/// 导航栏上的私密锁。
struct LockButton: View {
    @Environment(BiometricGate.self) private var gate

    var body: some View {
        Button { Task { if gate.isOpen { gate.lock() } else { await gate.unlock() } } } label: {
            Image(systemName: gate.isOpen ? "lock.open" : "lock").contentTransition(.symbolEffect(.replace))
        }
        .accessibilityLabel(gate.isOpen ? "锁上私密条目" : "验证并显示私密条目")
    }
}

/// 上锁时占住整页的说明。
struct LockNote: View {
    let title: String
    @Environment(BiometricGate.self) private var gate

    var body: some View {
        QuietNote(title: title, detail: gate.problem ?? "切到别的 App 就会重新锁上。", actionLabel: "验证后查看") {
            Task { await gate.unlock() }
        }
    }
}

/// 一张清单，或者按类别归拢的一页。
struct ListPage: View {
    let route: VaultRoute
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var showsLater = false

    private var list: ListBucket? {
        guard case .list(let slug) = route else { return nil }
        return model.lists.first { $0.slug == slug }
    }

    private var title: String {
        switch route {
        case .list(let slug): Labels.list(slug, in: model.lists)
        case .ideas: "灵感"
        case .references: "资料"
        case .closed: "已归档"
        case .upcoming: "接下来"
        case .ledger: "续费账页"
        }
    }

    /// 上锁时私密条目不露出原来在哪张清单。
    private var items: [FolioItem] {
        model.items.filter { item in
            if route == .closed { return item.status.isClosed }
            guard !item.status.isClosed else { return false }
            switch route {
            case .list("private"): return item.isPrivate
            case .list(let slug): return item.listSlug == slug && !model.isMasked(item)
            case .ideas: return !item.isPrivate && (item.kind == .idea || item.horizon == .someday)
            case .references: return !item.isPrivate && item.kind == .reference
            case .closed, .upcoming, .ledger: return false
            }
        }
    }

    /// 对 Agent 隐藏的清单里全是私密条目，锁着就整页遮住，不显示成空的。
    private var isLocked: Bool { !gate.isOpen && (route == .list("private") || list?.aiHidden == true) }

    var body: some View {
        let parted = Upcoming.part(items, today: model.today, zone: model.zone)
        List {
            SyncNotice().paperRow().listRowSeparator(.hidden)
            if isLocked {
                LockNote(title: "私密条目锁着").paperRow().listRowSeparator(.hidden)
            } else {
                if let note = list?.description, !note.isEmpty {
                    Text(note).font(.footnote).foregroundStyle(Palette.muted).paperRow(top: 4, bottom: 10).listRowSeparator(.hidden)
                }
                rows(parted.near)
                if !parted.later.isEmpty {
                    Section {
                        if showsLater { rows(parted.later) }
                    } header: {
                        FoldHeader(isOpen: showsLater) { showsLater.toggle() } content: {
                            Text("30 天后还有 \(parted.later.count) 项").font(.footnote).foregroundStyle(Palette.ink2)
                        }
                    }
                }
                if parted.near.isEmpty, parted.later.isEmpty, model.snapshot != nil {
                    QuietNote(title: "这里还是空的", detail: "从收件箱把想留的放进来。").paperRow().listRowSeparator(.hidden)
                }
            }
        }
        .paperList()
        .refreshable { await model.refresh() }
        .navigationTitle(title)
        .toolbarTitleDisplayMode(.inline)
        .toolbar { if gate.isEnabled { ToolbarItem(placement: .topBarTrailing) { LockButton() } } }
    }

    private func rows(_ items: [FolioItem]) -> some View {
        ForEach(items) { item in
            ItemRow(item: item, showsHorizon: true, showsList: list == nil).paperRow().listRowSeparatorTint(Palette.line)
        }
    }
}
