import SwiftUI

struct AgentHubView: View {
    @Environment(AppModel.self) private var model
    @State private var rollbackTarget: AgentRunSummary?

    private var runs: [AgentRunSummary] { model.snapshot?.runs ?? [] }

    var body: some View {
        List {
            SyncNotice().paperRow().listRowSeparator(.hidden)
            if model.settings?.agentWritesEnabled == false {
                Label("Agent 写入已暂停，在右上角「安全与同步」里恢复", systemImage: "shield.slash")
                    .font(.footnote).foregroundStyle(Palette.signalText)
                    .paperRow(top: 10, bottom: 10).listRowSeparator(.hidden)
            }
            if !model.proposals.isEmpty {
                Section {
                    ForEach(model.proposals) { proposal in
                        ProposalRow(proposal: proposal).paperRow(top: 14, bottom: 18).listRowSeparatorTint(Palette.line)
                    }
                } header: { SectionTitle(text: "等你确认", count: model.proposals.count) }
            }
            if !runs.isEmpty {
                Section {
                    ForEach(runs) { run in
                        RunRow(run: run) { rollbackTarget = run }.paperRow(top: 14, bottom: 14).listRowSeparatorTint(Palette.line)
                    }
                } header: { SectionTitle(text: "最近的改动") }
            }
            if runs.isEmpty, model.proposals.isEmpty, model.snapshot != nil {
                QuietNote(title: "Agent 还没有动过东西", detail: "接入后，每一批改动都会列在这里，可以整批撤销。")
                    .paperRow().listRowSeparator(.hidden)
            }
        }
        .paperList()
        .refreshable { await model.refresh() }
        .navigationTitle("Agent")
        .toolbarTitleDisplayMode(.large)
        .folioToolbar()
        .confirmationDialog("撤销这批改动？", isPresented: Binding(get: { rollbackTarget != nil }, set: { if !$0 { rollbackTarget = nil } }),
                            titleVisibility: .visible, presenting: rollbackTarget) { run in
            Button("撤销 \(run.eventCount) 处改动", role: .destructive) { Task { await model.rollback(run) } }
            Button("取消", role: .cancel) {}
        } message: { _ in
            Text("之后又被你改过的内容会保持原样。")
        }
    }
}

private struct ProposalRow: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    let proposal: ChangeProposal

    var body: some View {
        if !gate.isOpen, Privacy.hidesProposal(proposal, items: model.items) { hidden } else { details }
    }

    /// 看不到内容就不能同意，只留验证入口。
    private var hidden: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("涉及私密条目的修改建议", systemImage: "lock").font(.body.weight(.medium)).foregroundStyle(Palette.ink)
            Text(Labels.relative(proposal.createdAt)).font(.caption).foregroundStyle(Palette.muted)
            Button("验证后查看") { Task { await gate.unlock() } }.buttonStyle(.glass)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(proposal.serverDiffSummary).font(.body.weight(.medium)).foregroundStyle(Palette.ink)
                Text(Labels.relative(proposal.createdAt)).font(.caption).foregroundStyle(Palette.muted)
            }
            if let reason = proposal.agentReason, !reason.isEmpty {
                // 理由由 Agent 自己填写，和服务端算出的差异分开显示。
                Text("Agent 的说明：" + reason).font(.subheadline).foregroundStyle(Palette.ink2)
            }
            ForEach(Array(proposal.operations.enumerated()), id: \.offset) { OperationDiff(operation: $1) }
            GlassEffectContainer(spacing: 10) {
                HStack(spacing: 10) {
                    Button { Task { await model.resolve(proposal, approve: true) } } label: {
                        Label("同意修改", systemImage: "checkmark").frame(minHeight: 28)
                    }
                    .buttonStyle(.glassProminent)
                    Button { Task { await model.resolve(proposal, approve: false) } } label: {
                        Label("拒绝", systemImage: "xmark").frame(minHeight: 28)
                    }
                    .buttonStyle(.glass)
                }
            }
            .disabled(model.busy.contains(proposal.id))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct OperationDiff: View {
    @Environment(AppModel.self) private var model
    let operation: ProposalOperation

    private func name(_ item: FolioItem?) -> String {
        if let item { return model.title(of: item) }
        return operation.beforeSnapshot?["title"]?.stringValue ?? "条目 \(operation.itemId)"
    }

    var body: some View {
        let item = model.item(operation.itemId)
        VStack(alignment: .leading, spacing: 6) {
            Text(name(item))
                .font(.subheadline.weight(.medium)).foregroundStyle(Palette.ink)
            ForEach(operation.patch.keys.sorted(), id: \.self) { key in
                VStack(alignment: .leading, spacing: 2) {
                    Text(Labels.field(key)).font(.caption).foregroundStyle(Palette.muted)
                    if let old = operation.beforeSnapshot?[key] {
                        Text(Labels.value(old, for: key)).strikethrough().foregroundStyle(Palette.muted)
                    }
                    Text(Labels.value(operation.patch[key], for: key)).foregroundStyle(Palette.ink)
                }
                .font(.subheadline)
            }
        }
        .padding(.leading, 12)
        .overlay(alignment: .leading) { Palette.signal.opacity(0.6).frame(width: 2) }
    }
}

private struct RunRow: View {
    @Environment(AppModel.self) private var model
    let run: AgentRunSummary
    let rollback: () -> Void
    @State private var isExpanded = false

    private var summary: String {
        let parts = [("新增", run.addedCount), ("修改", run.modifiedCount), ("归档", run.archivedCount)]
            .filter { $0.1 > 0 }.map { "\($0.0) \($0.1)" }
        return parts.isEmpty ? "\(run.eventCount) 处改动" : parts.joined(separator: "，")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top) {
                Button { withAnimation(.snappy) { isExpanded.toggle() } } label: {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(run.actorName).font(.body).foregroundStyle(run.reverted ? Palette.muted : Palette.ink)
                        Text("\(summary) · \(Labels.relative(run.createdAt))").font(.caption).foregroundStyle(Palette.muted)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(isExpanded ? "收起明细" : "展开明细")
                if run.reverted {
                    Chip(text: "已撤销")
                } else {
                    Button("撤销", action: rollback)
                        .buttonStyle(.glass)
                        .disabled(model.busy.contains(run.runId))
                }
            }
            if isExpanded {
                ForEach(run.events) { event in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(Labels.operation(event.op)).font(.caption).foregroundStyle(Palette.muted)
                        Text(subject(event)).font(.subheadline).foregroundStyle(Palette.ink2).lineLimit(2)
                    }
                }
            }
        }
    }

    private func subject(_ event: AuditEvent) -> String {
        if let item = model.item(event.entityId) { return model.title(of: item) }
        // 条目不在快照里就无从判断是否私密，上锁时只说有这么一条。
        guard model.gate.isOpen else { return "验证后显示" }
        if let title = event.after["title"] ?? event.before?["title"] { return Labels.value(title, for: "title") }
        return event.entityId
    }
}
