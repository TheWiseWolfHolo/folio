import SwiftUI

extension FolioItem {
    /// 本机搜索能搜到的字：内容、标签，还有日子、重复和清单名。日子的几种写法都算。
    func searchFields(in lists: [ListBucket], zone: TimeZone) -> [String] {
        let days = [CalendarDay.of(hardDeadlineAt, in: zone), CalendarDay.of(remindAt, in: zone)].compactMap { $0 }
        let spoken = days.compactMap { day -> String? in
            let parts = day.split(separator: "-").compactMap { Int($0) }
            return parts.count == 3 ? "\(parts[0])年\(parts[1])月\(parts[2])日" : nil
        }
        var fields = [title, bodyMd, firstStep ?? "", aiSummary ?? "", Labels.list(listSlug, in: lists)]
        fields += allTags
        fields += days
        fields += spoken
        if let rule = RecurrenceRule(recurrenceRule) { fields += [rule.label, rule.compactLabel] }
        return fields
    }
}

struct SearchView: View {
    private struct Request: Hashable {
        let term: String
        let activeOnly: Bool
    }

    @Environment(AppModel.self) private var model
    @State private var query = ""
    @State private var remote: SearchResult?
    @State private var problem: String?
    @State private var isSearching = false
    @State private var showsAllTags = false
    @AppStorage("searchActiveOnly") private var activeOnly = false

    private var term: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// 本机结果先出来，服务端结果到了再补上。上锁的私密内容不参与匹配。
    private var items: [FolioItem] {
        var seen = Set<String>()
        let local = model.items.filter { matches($0.searchFields(in: model.lists, zone: model.zone)) }
        // 服务端返回的可能比本机旧，同一条以本机为准。
        let found = (remote?.items ?? []).map { model.item($0.id) ?? $0 }
        return (local + found).filter { item in
            guard !model.isMasked(item), !(activeOnly && item.status.isClosed) else { return false }
            return seen.insert(item.id).inserted
        }
    }

    /// 只看未完成时，原文也只留还没整理的。
    private var captures: [RawCapture] {
        var seen = Set<String>()
        let local = model.captures.filter { matches([$0.rawText, $0.sourceContext ?? "", $0.receiptLabel]) }
        return (local + (remote?.captures ?? [])).filter { capture in
            let isSettled = capture.triageState == .triaged || capture.triageState == .parked
            guard !model.isMasked(capture), !(activeOnly && isSettled) else { return false }
            return seen.insert(capture.id).inserted
        }
    }

    var body: some View {
        List {
            Toggle("只看未完成", isOn: $activeOnly).font(.subheadline).foregroundStyle(Palette.ink2).tint(Palette.sage)
                .paperRow(top: 4, bottom: 8).listRowSeparator(.hidden)
            if term.isEmpty {
                suggestions
            } else {
                if let problem {
                    Text(problem + "，先显示手机里的结果").font(.footnote).foregroundStyle(Palette.signalText)
                        .paperRow(top: 8, bottom: 8).listRowSeparator(.hidden)
                }
                if isSearching {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("正在搜索…").font(.footnote).foregroundStyle(Palette.muted)
                    }
                    .accessibilityElement(children: .combine)
                    .paperRow(top: 8, bottom: 8).listRowSeparator(.hidden)
                }
                results(items, captures)
            }
        }
        .paperList()
        .navigationTitle("搜索")
        .toolbarTitleDisplayMode(.large)
        .searchable(text: $query, prompt: "条目、原文、标签、日子、清单")
        .task(id: Request(term: term, activeOnly: activeOnly)) { await search() }
    }

    @ViewBuilder
    private func results(_ items: [FolioItem], _ captures: [RawCapture]) -> some View {
        if !items.isEmpty {
            Section {
                ForEach(items) { ItemRow(item: $0, showsHorizon: true).paperRow().listRowSeparatorTint(Palette.line) }
            } header: { SectionTitle(text: "条目", count: items.count) }
        }
        if !captures.isEmpty {
            Section {
                ForEach(captures) { CaptureRow(capture: $0).paperRow(top: 14, bottom: 14).listRowSeparatorTint(Palette.line) }
            } header: { SectionTitle(text: "原文", count: captures.count) }
        }
        if items.isEmpty, captures.isEmpty, remote != nil || problem != nil {
            QuietNote(title: "没找到「\(term)」", detail: model.gate.isOpen ? nil : "私密条目锁着，没有搜它们。",
                      actionLabel: model.gate.isOpen ? nil : "验证后一起搜") { Task { await model.gate.unlock() } }
                .paperRow().listRowSeparator(.hidden)
        }
    }

    @ViewBuilder
    private var suggestions: some View {
        let all = model.visibleTags, tags = showsAllTags ? all : Array(all.prefix(18))
        if !tags.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                SectionTitle(text: "标签", count: all.count)
                ActionRow {
                    ForEach(tags, id: \.self) { tag in
                        Button("#" + tag) { query = tag }.buttonStyle(.glass)
                    }
                }
                if all.count > 18 {
                    Button(showsAllTags ? "收起" : "全部 \(all.count) 个") { withAnimation(.snappy) { showsAllTags.toggle() } }
                        .buttonStyle(.plain).font(.footnote).foregroundStyle(Palette.signalText).frame(minHeight: 44)
                }
            }
            .paperRow(top: 12, bottom: 12).listRowSeparator(.hidden)
        }
    }

    private func matches(_ fields: [String]) -> Bool {
        fields.contains { $0.localizedStandardContains(term) }
    }

    private func search() async {
        remote = nil
        problem = nil
        let text = String(term.prefix(200))
        guard !text.isEmpty, let api = model.api else { return isSearching = false }
        isSearching = true
        // 被新的关键词顶掉时，转圈交给接手的那次收。
        defer { if !Task.isCancelled { isSearching = false } }
        try? await Task.sleep(for: .milliseconds(280))
        guard !Task.isCancelled else { return }
        do {
            let result = try await api.search(text, activeOnly: activeOnly)
            guard !Task.isCancelled else { return }
            remote = result
        } catch is CancellationError {
        } catch {
            problem = FolioAPIError.message(for: error)
        }
    }
}
