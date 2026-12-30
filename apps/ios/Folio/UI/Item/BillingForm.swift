import SwiftUI

/// 续费账单，平时收着。只记金额和付款方式的称呼，卡号不收。
struct BillingForm: View {
    @Binding var billing: ItemBilling?
    @State private var isOpen = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            FoldHeader(isOpen: isOpen) { isOpen.toggle() } content: {
                Text("续费账单").font(.subheadline).foregroundStyle(Palette.muted)
                Text(summary).font(.subheadline).foregroundStyle(billing == nil ? Palette.muted : Palette.ink).lineLimit(1)
            }
            if isOpen {
                if let current = billing {
                    fields(Binding(get: { billing ?? current }, set: { billing = $0 }))
                } else {
                    Button("记一笔") { billing = ItemBilling() }.buttonStyle(.glass).padding(.bottom, 12)
                }
            } else if let problem = billing?.problem {
                Text(problem).font(.caption).foregroundStyle(Palette.signalText).padding(.bottom, 10)
            }
        }
        .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
    }

    private var summary: String {
        guard let billing else { return "没有" }
        return billing.problem == nil ? billing.amountText : "还没填完"
    }

    private func fields(_ billing: Binding<ItemBilling>) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                TextField("金额", text: billing.amount).keyboardType(.decimalPad).font(.title3.monospacedDigit())
                    .accessibilityLabel("金额")
                TextField("币种", text: billing.currency)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
                    .multilineTextAlignment(.trailing)
                    .frame(width: 64)
                    .accessibilityLabel("币种，三个字母")
                Menu {
                    ForEach(ItemBilling.currencies, id: \.self) { code in Button(code) { billing.wrappedValue.currency = code } }
                } label: { Image(systemName: "chevron.up.chevron.down").foregroundStyle(Palette.ink2).frame(width: 44, height: 44) }
                    .accessibilityLabel("常用币种")
            }
            TextField("付款方式，比如「主用信用卡」", text: billing.paymentAlias).frame(minHeight: 44)
            Picker("结算", selection: billing.settle) {
                ForEach(BillingSettle.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            Picker("提醒方式", selection: billing.mode) {
                ForEach(BillingMode.allCases, id: \.self) { Text($0.label).tag($0) }
            }
            .pickerStyle(.segmented)
            if billing.wrappedValue.mode == .forecastOnly {
                Text("存下后去掉提醒，也不进今日，只在账页里看得到。").font(.caption).foregroundStyle(Palette.muted)
            }
            if let problem = billing.wrappedValue.problem {
                // 刚点开还没动手时只算提示，填了又不对才提醒。
                Text(problem).font(.caption).foregroundStyle(billing.wrappedValue.amount.isEmpty ? Palette.muted : Palette.signalText)
            }
            Button("去掉账单") { self.billing = nil }.buttonStyle(.plain).foregroundStyle(Palette.signalText).font(.footnote)
                .frame(minHeight: 44)
        }
        .font(.subheadline)
        .padding(.bottom, 8)
    }
}
