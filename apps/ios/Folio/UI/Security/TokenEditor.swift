import SwiftUI

/// Agent 能拿到的全部权限，与 packages/core 的 `AGENT_SCOPES` 同名同序。
enum AgentScope: String, CaseIterable, Sendable {
    case captureAppend = "capture:append"
    case captureRead = "capture:read"
    case inboxRead = "inbox:read"
    case tasksRead = "tasks:read"
    case vaultRead = "vault:read"
    case tasksCreate = "tasks:create"
    case tasksAnnotate = "tasks:annotate"
    case tasksOrganize = "tasks:organize"
    case tasksComplete = "tasks:complete"
    case tasksArchive = "tasks:archive"
    case listsManage = "lists:manage"
    case billingRead = "billing:read"
    case billingWrite = "billing:write"
    case proposalsCreate = "proposals:create"
    case proposalsRead = "proposals:read"
    case runsRollback = "runs:rollback"

    var label: String {
        switch self {
        case .captureAppend: "写入收件箱"
        case .captureRead: "读原文"
        case .inboxRead: "读收件箱"
        case .tasksRead: "读待办"
        case .vaultRead: "读资料库"
        case .tasksCreate: "新建待办"
        case .tasksAnnotate: "补充批注"
        case .tasksOrganize: "整理待办"
        case .tasksComplete: "完成待办"
        case .tasksArchive: "归档待办"
        case .listsManage: "管理清单和分组"
        case .billingRead: "看续费账单"
        case .billingWrite: "改续费账单"
        case .proposalsCreate: "提交修改建议"
        case .proposalsRead: "读修改建议"
        case .runsRollback: "撤销自己的批次"
        }
    }

    /// 金额和付款方式要单独打开，任何预设都不带。
    static let billing: Set<AgentScope> = [.billingRead, .billingWrite]

    var isReadOnly: Bool { rawValue.hasSuffix(":read") }
}

/// 与网页端创建令牌时的预设一致。
struct TokenPreset: Identifiable, Sendable {
    let id: String
    let name: String
    let note: String
    let writeMode: WriteMode
    let scopes: Set<AgentScope>
    let dailyLimit: Int

    static let all: [TokenPreset] = [
        TokenPreset(id: "steward", name: "直接整理", note: "可管理清单、分类和批注，部分修改需要确认。",
                    writeMode: .directSafe, scopes: Set(AgentScope.allCases).subtracting(AgentScope.billing), dailyLimit: 1000),
        TokenPreset(id: "full", name: "全权直写", note: "在授权范围内直接修改、完成或归档条目，无需逐条确认。",
                    writeMode: .directFull, scopes: Set(AgentScope.allCases).subtracting(AgentScope.billing), dailyLimit: 1000),
        TokenPreset(id: "assistant", name: "云端助手", note: "能记录、新建和批注，改动已有条目要先提建议。", writeMode: .directSafe,
                    scopes: [.captureAppend, .captureRead, .inboxRead, .tasksRead, .tasksCreate, .tasksAnnotate, .proposalsCreate, .proposalsRead, .runsRollback],
                    dailyLimit: 300),
        TokenPreset(id: "proposer", name: "仅提建议", note: "所有修改都要你确认后才生效。", writeMode: .proposeOnly,
                    scopes: [.captureRead, .tasksRead, .tasksOrganize, .proposalsCreate, .proposalsRead], dailyLimit: 150)
    ]
}

struct TokenDraft: Equatable, Sendable {
    enum Expiry: Hashable, Sendable { case keep, days(Int), never }

    var name: String
    var writeMode: WriteMode
    var scopes: Set<String>
    var dailyLimit: Int
    var expiry = Expiry.keep

    init(_ token: CapabilityTokenRecord) {
        name = token.name
        writeMode = token.writeMode
        scopes = Set(token.scopes)
        dailyLimit = token.dailyWriteLimit
    }

    var trimmedName: String { name.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isValid: Bool { !trimmedName.isEmpty && trimmedName.utf16.count <= 80 && !scopes.isEmpty && (1...20_000).contains(dailyLimit) }

    mutating func adopt(_ preset: TokenPreset) {
        writeMode = preset.writeMode
        scopes = Set(preset.scopes.map(\.rawValue))
        dailyLimit = preset.dailyLimit
    }

    func matches(_ preset: TokenPreset) -> Bool { writeMode == preset.writeMode && scopes == Set(preset.scopes.map(\.rawValue)) }

    /// 只带改过的。个人设备和快捷指令的权限由服务端固定，不带上去。
    func changes(from token: CapabilityTokenRecord) -> [String: JSONValue] {
        var patch: [String: JSONValue] = [:]
        if trimmedName != token.name { patch["name"] = .string(trimmedName) }
        if dailyLimit != token.dailyWriteLimit { patch["dailyWriteLimit"] = .number(Double(dailyLimit)) }
        if token.kind == .agt, writeMode != token.writeMode { patch["writeMode"] = .string(writeMode.rawValue) }
        if token.kind == .agt || token.kind == .ro, scopes != Set(token.scopes) {
            patch["scopes"] = .array(scopes.sorted().map(JSONValue.string))
        }
        switch expiry {
        case .keep: break
        case .days(let days): patch["ttlDays"] = .number(Double(days))
        case .never: patch["ttlDays"] = .null
        }
        return patch
    }
}

/// 原地改一枚生效中的令牌，密钥不变，用它的设备和 Agent 不用重新配置。
struct TokenEditor: View {
    let token: CapabilityTokenRecord
    let onSaved: () async -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var draft: TokenDraft
    @State private var isSaving = false
    @State private var problem: String?
    @FocusState private var isLimitFocused: Bool

    init(token: CapabilityTokenRecord, onSaved: @escaping () async -> Void) {
        self.token = token
        self.onSaved = onSaved
        _draft = State(initialValue: TokenDraft(token))
    }

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    Section("名称") { TextField("名称", text: $draft.name) }
                    if token.kind == .agt { presets }
                    if token.kind == .agt || token.kind == .ro { permissions } else { fixedNote }
                    limits
                    if let problem { Text(problem).font(.footnote).foregroundStyle(Palette.signalText) }
                }
                .listRowBackground(Palette.surface.opacity(0.7))
            }
            .scrollContentBackground(.hidden)
            .scrollDismissesKeyboard(.interactively)
            .background { PaperBackground() }
            .navigationTitle("编辑令牌")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", systemImage: "xmark") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        ProgressView().accessibilityLabel("正在存")
                    } else {
                        Button("存") { Task { await save() } }
                            .disabled(!draft.isValid || draft.changes(from: token).isEmpty)
                    }
                }
                // 数字键盘没有收起键。
                ToolbarItemGroup(placement: .keyboard) {
                    if isLimitFocused {
                        Spacer()
                        Button("完成") { isLimitFocused = false }
                    }
                }
            }
        }
    }

    private var presets: some View {
        Section("预设") {
            ForEach(TokenPreset.all) { preset in
                let isOn = draft.matches(preset)
                Button { draft.adopt(preset) } label: {
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(preset.name).foregroundStyle(Palette.ink)
                            Text(preset.note).font(.caption).foregroundStyle(Palette.muted)
                        }
                        Spacer(minLength: 8)
                        if isOn { Image(systemName: "checkmark").foregroundStyle(Palette.signalText) }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
    }

    private var permissions: some View {
        Section {
            if token.kind == .agt {
                Picker("写入方式", selection: $draft.writeMode) {
                    ForEach(WriteMode.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            }
            ForEach(AgentScope.allCases.filter { token.kind == .agt || $0.isReadOnly }, id: \.self) { scope in
                Toggle(scope.label, isOn: Binding(get: { draft.scopes.contains(scope.rawValue) }, set: { isOn in
                    if isOn { draft.scopes.insert(scope.rawValue) } else { draft.scopes.remove(scope.rawValue) }
                }))
                .tint(Palette.sage)
            }
        } header: { Text("权限") } footer: { Text("Agent 无法查看私密条目。账单权限需单独开启。") }
    }

    private var fixedNote: some View {
        Section {} footer: {
            Text(token.kind == .pat ? "个人设备始终有本人权限，这里只能改名称、上限和有效期。" : "快捷指令只能往收件箱里写，权限固定。")
        }
    }

    private var limits: some View {
        Section("上限与有效期") {
            LabeledContent("每日写入上限") {
                TextField("次数", value: $draft.dailyLimit, format: .number.grouping(.never))
                    .keyboardType(.numberPad)
                    .focused($isLimitFocused)
                    .multilineTextAlignment(.trailing)
            }
            Picker("有效期", selection: $draft.expiry) {
                Text(currentExpiry).tag(TokenDraft.Expiry.keep)
                ForEach([30, 90, 365], id: \.self) { Text("从今天起 \($0) 天").tag(TokenDraft.Expiry.days($0)) }
                Text("永久").tag(TokenDraft.Expiry.never)
            }
        }
    }

    private var currentExpiry: String {
        guard let date = WireDate.parse(token.expiresAt) else { return "不变，永久" }
        return "不变，" + date.formatted(.dateTime.year().month().day().locale(Locale(identifier: "zh_CN"))) + " 到期"
    }

    private func save() async {
        guard let api = model.api, !isSaving else { return }
        isLimitFocused = false
        isSaving = true
        problem = nil
        defer { isSaving = false }
        do {
            _ = try await api.updateToken(token.id, patch: draft.changes(from: token))
            Haptics.success()
            model.say("令牌已更新，密钥不变", .done)
            await onSaved()
            dismiss()
        } catch is CancellationError {
        } catch {
            problem = FolioAPIError.message(for: error)
            Haptics.warning()
        }
    }
}
