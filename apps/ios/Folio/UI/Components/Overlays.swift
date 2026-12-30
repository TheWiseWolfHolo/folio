import Accessibility
import SwiftUI

extension View {
    /// 回执胶囊和切换 App 时的遮挡。弹出层各自是独立的一层，都要加。
    func folioOverlays() -> some View { modifier(FolioOverlays()) }

    func paperList() -> some View {
        listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background { PaperBackground() }
            .scrollEdgeEffectStyle(.soft, for: .all)
            .scrollDismissesKeyboard(.interactively)
    }

    func paperRow(top: CGFloat = 0, bottom: CGFloat = 0) -> some View {
        listRowBackground(Color.clear)
            .listRowInsets(EdgeInsets(top: top, leading: 20, bottom: bottom, trailing: 20))
    }

    /// 四个主页面共用的导航栏。
    func folioToolbar() -> some View { modifier(FolioToolbar()) }
}

/// 页面和弹出层按出现的先后叠着，回执只在最上面那层显示。
@MainActor
@Observable
private final class LayerStack {
    static let shared = LayerStack()

    private var layers: [UUID] = []
    /// 念过的回执，换到另一层显示时不再念一遍。
    @ObservationIgnored var announced: UUID?

    var top: UUID? { layers.last }

    func push(_ id: UUID) { if !layers.contains(id) { layers.append(id) } }
    func pop(_ id: UUID) { layers.removeAll { $0 == id } }
}

private struct FolioOverlays: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @Environment(\.scenePhase) private var phase
    @State private var layer = UUID()

    func body(content: Content) -> some View {
        content
            .onAppear { LayerStack.shared.push(layer) }
            .onDisappear { LayerStack.shared.pop(layer) }
            .overlay(alignment: .top) {
                if let receipt = model.receipt, LayerStack.shared.top == layer {
                    ReceiptCapsule(receipt: receipt)
                        // 让开导航栏上的按钮。
                        .padding(.top, 54)
                        .transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.snappy(duration: 0.25), value: model.receipt?.id)
            .overlay {
                // 多任务界面的截图里不能留下内容，包括正在写的私密草稿。
                if gate.coversContent(in: phase) {
                    ZStack {
                        PaperBackground()
                        FolioMark(size: 44)
                    }
                }
            }
    }
}

private struct ReceiptCapsule: View {
    @Environment(AppModel.self) private var model
    let receipt: Receipt

    private var symbol: String {
        switch receipt.tone {
        case .done: "checkmark"
        case .waiting: "clock.arrow.circlepath"
        case .problem: "exclamationmark"
        }
    }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: symbol)
                .font(.footnote.weight(.bold))
                .foregroundStyle(receipt.tone == .done ? Palette.sage : Palette.signalText)
            Text(receipt.text)
                .font(.footnote.weight(.medium))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let undo = receipt.undo {
                Button("撤销") {
                    model.receipt = nil
                    Task { await undo() }
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.signalText)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
        }
        .padding(.leading, 16)
        .padding(.trailing, receipt.undo == nil ? 16 : 6)
        .frame(minHeight: 44)
        .glassEffect(.regular.interactive(), in: Capsule())
        .padding(.horizontal, 20)
        .onTapGesture { model.receipt = nil }
        .accessibilityElement(children: .contain)
        .onAppear {
            guard LayerStack.shared.announced != receipt.id else { return }
            LayerStack.shared.announced = receipt.id
            AccessibilityNotification.Announcement(receipt.text).post()
        }
    }
}

private struct FolioToolbar: ViewModifier {
    @Environment(AppModel.self) private var model

    func body(content: Content) -> some View {
        content.toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { model.present(.security) } label: {
                    Image(systemName: model.settings?.agentWritesEnabled == false ? "shield.slash" : "shield")
                        .overlay(alignment: .topTrailing) {
                            if model.availableUpdate != nil {
                                Circle().fill(Palette.signal).frame(width: 7, height: 7).offset(x: 3, y: -2)
                            }
                        }
                }
                .accessibilityLabel(model.availableUpdate == nil ? "安全与同步" : "安全与同步，有新版本可用")
            }
        }
    }
}
