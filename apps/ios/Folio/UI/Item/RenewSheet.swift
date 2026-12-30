import SwiftUI

/// 点了「已续费」以后问一句续到哪天。这一期记成完成，下一期按选的日子排好。
struct RenewSheet: View {
    private enum Choice: Hashable { case byRule, months(Int), custom, stop }

    let itemId: String
    /// 续好以后做什么，不给就只收起自己。
    var onRenewed: (() -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var picked: Choice?
    @State private var day = Date().addingTimeInterval(30 * 86_400)
    @State private var isSaving = false
    @State private var isLoading = false

    var body: some View {
        let item = model.item(itemId)
        NavigationStack {
            ScrollView {
                Group {
                    if let item, model.isMasked(item) {
                        LockNote(title: "这一条是私密的")
                    } else if let item, item.isRenewable {
                        options(item)
                    } else if isLoading {
                        ProgressView("正在核对这一期…")
                            .frame(maxWidth: .infinity, minHeight: 140)
                    } else {
                        QuietNote(title: item == nil ? "没找到这一条" : "这一期已经处理过了", detail: "关掉这里，看看同系列的下一期。")
                    }
                }
                .padding(20)
            }
            .background { PaperBackground() }
            .navigationTitle("续到哪天")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        ProgressView().accessibilityLabel("正在存")
                    } else if let item, item.isRenewable, !model.isMasked(item) {
                        Button("已续费") { Task { await save(item) } }
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(isSaving)
        .task(id: model.gate.isOpen) {
            // 账页可能包含快照上限以外的条目，解锁后的私密账单也需要补拉一次。
            guard model.item(itemId) == nil || (model.gate.isOpen && model.item(itemId)?.billing == nil) else { return }
            isLoading = true
            defer { isLoading = false }
            do { _ = try await model.fetch(itemId) }
            catch { model.fail(error) }
        }
    }

    /// 有重复规则就默认按它走，没有就先选下个月。
    private func choice(_ item: FolioItem) -> Choice { picked ?? (RecurrenceRule(item.recurrenceRule) == nil ? .months(1) : .byRule) }

    private func options(_ item: FolioItem) -> some View {
        let current = choice(item)
        return VStack(alignment: .leading, spacing: 0) {
            Text(item.title).font(.system(.title3, design: .serif)).foregroundStyle(Palette.ink)
            if let billing = item.billing {
                Text(billing.amountText + " · " + billing.paymentAlias).font(.subheadline).foregroundStyle(Palette.muted).padding(.top, 4)
            }
            VStack(spacing: 0) {
                if let rule = RecurrenceRule(item.recurrenceRule) { option(.byRule, "按原来的周期", rule.label, current) }
                option(.months(1), "下个月", preview(item, 1), current)
                option(.months(3), "下一季", preview(item, 3), current)
                option(.months(12), "再一年", preview(item, 12), current)
                option(.custom, "自选日期", current == .custom ? "" : "挑一天", current)
                if current == .custom {
                    DatePicker("续到", selection: $day, in: Date()..., displayedComponents: .date)
                        .datePickerStyle(.graphical)
                        .transition(.opacity)
                }
                option(.stop, "不再续", "完成这一期，以后不再出现", current)
            }
            .padding(.top, 16)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(isSaving)
    }

    private func option(_ choice: Choice, _ label: String, _ note: String, _ current: Choice) -> some View {
        let isOn = choice == current
        return Button {
            Haptics.tap()
            withAnimation(Animation.quiet(reduceMotion)) { picked = choice }
        } label: {
            HStack(spacing: 10) {
                Image(systemName: isOn ? "checkmark.circle.fill" : "circle").foregroundStyle(isOn ? Palette.sage : Palette.muted)
                Text(label).foregroundStyle(Palette.ink)
                Spacer(minLength: 8)
                Text(note).font(.subheadline).foregroundStyle(Palette.muted).multilineTextAlignment(.trailing)
            }
            .frame(minHeight: 50)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func preview(_ item: FolioItem, _ months: Int) -> String {
        let day = Renewal.preview(item, months: months, zone: model.zone)
        return WireDate.parse(day).map { Labels.day($0) } ?? day
    }

    private func save(_ item: FolioItem) async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        let renewal: Renewal = switch choice(item) {
        case .byRule: .byRule
        case .months(let count): .months(count)
        case .custom: .on(WireDate.dayString(from: day))
        case .stop: .stop
        }
        guard await model.renew(item, renewal) else { return }
        if let onRenewed { onRenewed() } else { dismiss() }
    }
}
