import SwiftUI

/// 续费账页。锁开着才取数，内容只在内存里；上锁或退到后台会清空，回来重新取。
struct LedgerView: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @State private var days = 30
    @State private var showsSilent = false

    private struct Moment: Hashable {
        let days: Int
        let revision: String
        let wipes: Int
        let isReadable: Bool
    }

    var body: some View {
        List {
            if !gate.isOpen {
                LockNote(title: "账页锁着").paperRow().listRowSeparator(.hidden)
            } else {
                GlassPills(options: [30, 90], selection: days, label: { "\($0) 天" }) { days = $0 }
                    .paperRow(top: 6, bottom: 12).listRowSeparator(.hidden)
                if let problem = model.billingProblem {
                    QuietNote(title: model.billing == nil ? "账页没取到" : "没能刷新，下面是上一次的", detail: problem, actionLabel: "再试一次") {
                        Task { await model.loadBilling(days: days) }
                    }
                    .paperRow().listRowSeparator(.hidden)
                }
                if let summary = model.billing {
                    page(summary)
                } else if model.billingProblem == nil {
                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 40).paperRow().listRowSeparator(.hidden)
                }
            }
        }
        .paperList()
        .refreshable {
            await model.refresh()
            await model.loadBilling(days: days)
        }
        .navigationTitle("续费账页")
        .toolbarTitleDisplayMode(.inline)
        .toolbar { if gate.isEnabled { ToolbarItem(placement: .topBarTrailing) { LockButton() } } }
        .task(id: Moment(days: days, revision: model.dataRevision, wipes: model.billingWipes, isReadable: gate.isOpen && model.isActive)) {
            await model.loadBilling(days: days)
        }
    }

    @ViewBuilder
    private func page(_ summary: BillingSummaryResponse) -> some View {
        if summary.byCard.isEmpty {
            QuietNote(title: "这 \(summary.windowDays) 天没有要扣的款", detail: "在条目里填上「续费账单」和截止日期，就会记到这里。")
                .paperRow().listRowSeparator(.hidden)
        }
        ForEach(summary.byCard) { card in
            Section {
                ForEach(card.items) { row($0) }
                Totals(lines: MoneyLine.lines(card.items)).paperRow(top: 10, bottom: 18).listRowSeparator(.hidden)
            } header: { SectionTitle(text: card.paymentAlias, count: card.items.count) }
        }
        if summary.byCard.count > 1 {
            Section {
                Totals(lines: MoneyLine.lines(summary.byCard.flatMap(\.items))).paperRow(top: 10, bottom: 18).listRowSeparator(.hidden)
            } header: { SectionTitle(text: "全部加起来") }
        }
        if summary.unscheduledCount > 0 {
            Text("另有 \(summary.unscheduledCount) 笔没写日子，没算进来。补上截止日期就会入账。").font(.footnote).foregroundStyle(Palette.muted)
                .paperRow(top: 10, bottom: 10).listRowSeparator(.hidden)
        }
        if !summary.silentReferences.isEmpty {
            Section {
                if showsSilent { ForEach(summary.silentReferences) { silent($0) } }
            } header: {
                FoldHeader(isOpen: showsSilent) { showsSilent.toggle() } content: { SectionTitle(text: "只记账、不提醒的", count: summary.silentReferences.count) }
            }
        }
    }

    private func row(_ entry: BillingForecastEntry) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Button { model.present(.item(entry.itemId)) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(entry.title).foregroundStyle(entry.projected ? Palette.muted : Palette.ink).lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        Text(Money.text(entry.amount, entry.currency)).font(.subheadline.monospacedDigit())
                            .foregroundStyle(entry.projected ? Palette.muted : Palette.ink).lineLimit(1)
                    }
                    FlowLayout(spacing: 8) {
                        Chip(text: dayText(entry.chargeDate), symbol: "calendar")
                        Chip(text: entry.settle.label)
                        if entry.mode == .forecastOnly { Chip(text: "不提醒") }
                        if entry.projected { Chip(text: "预告", symbol: "arrow.turn.down.right") }
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(entry.projected ? "按重复规则推算的，打开原条目" : "查看详情")
            // 推算出来的后几期还没到，不能提前续。
            if !entry.projected { renewButton(entry.itemId, title: entry.title) }
        }
        .padding(.vertical, 8)
        .paperRow().listRowSeparatorTint(Palette.line)
    }

    private func silent(_ reference: SilentReference) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Button { model.present(.item(reference.itemId)) } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(reference.title).foregroundStyle(Palette.ink).lineLimit(2).multilineTextAlignment(.leading)
                    FlowLayout(spacing: 8) {
                        Chip(text: Money.text(reference.amount, reference.currency), symbol: "creditcard")
                        Chip(text: reference.paymentAlias)
                        if let rule = RecurrenceRule(reference.recurrenceRule) { Chip(text: rule.compactLabel, symbol: "repeat") }
                        if let day = CalendarDay.of(reference.hardDeadlineAt, in: model.zone) { Chip(text: dayText(day), symbol: "calendar") }
                        if let monthly = reference.monthlyCost { Chip(text: "每月合 " + Money.text(monthly, reference.currency)) }
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            renewButton(reference.itemId, title: reference.title)
        }
        .padding(.vertical, 8)
        .paperRow().listRowSeparatorTint(Palette.line)
    }

    private func renewButton(_ itemId: String, title: String) -> some View {
        Button("已续费") { model.present(.renew(itemId)) }
            .buttonStyle(.glass)
            .font(.footnote)
            .lineLimit(1)
            .fixedSize()
            .disabled(model.busy.contains(itemId))
            .accessibilityLabel("「\(title)」已续费")
    }

    private func dayText(_ day: String) -> String { WireDate.parse(day).map { Labels.day($0) } ?? day }
}

/// 每个币种一行，自动和手动分开。币种之间不相加。
private struct Totals: View {
    let lines: [MoneyLine]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(lines) { line in
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text("合计").font(.footnote).foregroundStyle(Palette.ink2)
                        Spacer(minLength: 8)
                        Text(Money.text(line.total, line.currency)).font(.system(.title3, design: .serif).monospacedDigit()).foregroundStyle(Palette.ink)
                    }
                    FlowLayout(spacing: 12) {
                        Chip(text: "自动扣 " + Money.text(line.auto, line.currency))
                        Chip(text: "手动续 " + Money.text(line.manual, line.currency))
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}
