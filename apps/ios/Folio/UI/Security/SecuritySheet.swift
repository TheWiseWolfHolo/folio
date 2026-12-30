import SwiftUI

struct SecuritySheet: View {
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @Environment(\.dismiss) private var dismiss
    @State private var tokens: [CapabilityTokenRecord]?
    @State private var backups: BackupList?
    @State private var tokenProblem: String?
    @State private var backupProblem: String?
    @State private var revokeTarget: CapabilityTokenRecord?
    @State private var editTarget: CapabilityTokenRecord?
    @State private var revokingId: String?
    @State private var isBackingUp = false
    @State private var isLoadingBackups = false
    @State private var isUnpairing = false
    @State private var isLeaving = false
    @State private var unpairProblem: String?

    var body: some View {
        NavigationStack {
            Form {
                Group {
                    syncSection
                    agentSection
                    capacitySection
                    privacySection
                    PushSection()
                    tokenSection
                    backupSection
                    UpdateSection()
                    unpairSection
                }
                .listRowBackground(Palette.surface.opacity(0.7))
            }
            .scrollContentBackground(.hidden)
            .background { PaperBackground() }
            .navigationTitle("安全与同步")
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成", systemImage: "checkmark") { dismiss() } }
            }
        }
        .task { await loadTokens() }
        .task { await loadBackups() }
        .sheet(item: $editTarget) { token in
            TokenEditor(token: token) { await loadTokens() }.folioOverlays()
        }
        .confirmationDialog("停用「\(revokeTarget?.name ?? "")」？",
                            isPresented: Binding(get: { revokeTarget != nil }, set: { if !$0 { revokeTarget = nil } }),
                            titleVisibility: .visible, presenting: revokeTarget) { token in
            Button("停用令牌", role: .destructive) { Task { await revoke(token) } }
            Button("取消", role: .cancel) {}
        } message: { _ in
            Text("用它的设备或 Agent 马上连不上，停用后不能恢复。")
        }
        .confirmationDialog("解除这台手机的配对？", isPresented: $isUnpairing, titleVisibility: .visible) {
            Button("解除并停用本机令牌", role: .destructive) { Task { await unpair(revoking: true) } }
            Button("只清除这台手机", role: .destructive) { Task { await unpair(revoking: false) } }
            Button("取消", role: .cancel) {}
        } message: {
            Text(waiting == "没有" ? "工作区里的内容不受影响。" : "还有 \(waiting)没上传，会留在手机里，重新连回这个工作区后补传。")
        }
        .alert("没有解除成功", isPresented: $unpairProblem.isPresent) {
            Button("知道了", role: .cancel) {}
        } message: { Text(unpairProblem ?? "") }
    }

    // MARK: 同步

    private var syncSection: some View {
        Section("同步") {
            LabeledContent("工作区", value: model.credential?.workspace ?? "")
            LabeledContent("实时连接") {
                HStack(spacing: 6) {
                    Circle().fill(model.realtime == .live || model.realtime == .polling ? Palette.sage : Palette.muted).frame(width: 7, height: 7)
                    Text(connection)
                }
            }
            if let synced = model.syncedAt { LabeledContent("上次同步", value: Labels.moment(synced)) }
            LabeledContent("等待上传", value: waiting)
            if !model.rejectedCaptures.isEmpty { LabeledContent("未送达", value: "\(model.rejectedCaptures.count) 条") }
            if !model.rejectedAttachments.isEmpty { LabeledContent("没传上去的附件", value: "\(model.rejectedAttachments.count) 个") }
            ForEach(model.foreignCaptures.sorted { $0.key < $1.key }, id: \.key) { workspace, count in
                VStack(alignment: .leading, spacing: 3) {
                    Text("\(count) 条属于另一个工作区").foregroundStyle(Palette.ink)
                    Text("\(workspace)，连回去才会上传").font(.caption).foregroundStyle(Palette.muted)
                }
            }
            if model.damagedCaptures > 0 {
                Text("\(model.damagedCaptures) 个记录文件损坏，解不开。文件还留在手机里，没有删。").font(.footnote).foregroundStyle(Palette.signalText)
            }
            if waiting != "没有" {
                Button { Task { await model.flush() } } label: {
                    HStack {
                        Text(model.isFlushing ? "正在上传" : "现在上传")
                        Spacer()
                        if model.isFlushing { ProgressView() }
                    }
                }
                .disabled(model.isFlushing)
            }
            if !FolioGroup.isShared {
                Text("安装包没带共享容器权限，分享和小组件暂时读不到工作区。重新签名时要保留 App Group。")
                    .font(.footnote).foregroundStyle(Palette.signalText)
            }
        }
    }

    private var waiting: String {
        let parts = [model.pendingCaptures.isEmpty ? nil : "\(model.pendingCaptures.count) 条记录",
                     model.pendingAttachments.isEmpty ? nil : "\(model.pendingAttachments.count) 个附件"].compactMap { $0 }
        return parts.isEmpty ? "没有" : parts.joined(separator: "，")
    }

    private var connection: String {
        switch model.realtime {
        case .live: "已连接"
        case .connecting: "正在连接"
        case .waiting: "断开了，稍后重连"
        case .polling: "每 30 秒同步一次"
        case .off: "未连接"
        }
    }

    // MARK: Agent 与今日

    private var agentSection: some View {
        Section {
            Toggle("允许 Agent 写入", isOn: Binding(get: { model.settings?.agentWritesEnabled ?? false },
                                               set: { enabled in Task { await model.setAgentWrites(enabled) } }))
                .tint(Palette.sage)
                .disabled(model.settings == nil)
        } header: { Text("Agent") } footer: { Text("关掉后，所有 Agent 令牌立即变成只读。你自己的操作不受影响。") }
    }

    private var capacitySection: some View {
        Section {
            Picker("今日上限", selection: Binding(get: { model.settings?.todayCapacityLimit ?? 5 },
                                              set: { limit in Task { await model.setCapacity(limit) } })) {
                ForEach(capacities, id: \.self) { Text("\($0) 件").tag($0) }
            }
            .pickerStyle(.segmented)
            .disabled(model.settings == nil)
        } header: { Text("今日上限") } footer: { Text("超过这个数，今日页会提醒你先收几件。") }
    }

    /// 网页端能设成别的数，照实显示，不擅自改掉。
    private var capacities: [Int] {
        let current = model.settings?.todayCapacityLimit ?? 5
        return [3, 5, 7].contains(current) ? [3, 5, 7] : ([3, 5, 7] + [current]).sorted()
    }

    private var privacySection: some View {
        Section {
            Toggle("私密条目要验证本人", isOn: Binding(get: { gate.isEnabled }, set: { enabled in Task { await gate.setEnabled(enabled) } }))
                .tint(Palette.sage)
        } header: { Text("私密") } footer: {
            Text(gate.problem ?? "用面容、触控或锁屏密码打开，离开 App 就重新锁上。")
        }
    }

    // MARK: 令牌

    private var activeTokens: [CapabilityTokenRecord] {
        (tokens ?? []).filter { token in
            token.revokedAt == nil && (WireDate.parse(token.expiresAt).map { $0 > Date() } ?? true)
        }
    }

    private var tokenSection: some View {
        Section {
            if let tokenProblem {
                Button { Task { await loadTokens() } } label: { Label(tokenProblem, systemImage: "arrow.clockwise") }
            } else if tokens == nil {
                ProgressView()
            }
            ForEach(activeTokens) { token in
                let isMine = token.keyId == model.credential?.keyId
                HStack {
                    Button { editTarget = token } label: {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(token.name).foregroundStyle(Palette.ink)
                            Text(tokenDetail(token)).font(.caption).foregroundStyle(Palette.muted)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint("编辑名称、权限、上限和有效期")
                    if isMine {
                        Text("这台手机").font(.caption).foregroundStyle(Palette.sage).lineLimit(1).fixedSize()
                    } else if revokingId == token.id {
                        ProgressView().frame(minWidth: 44, minHeight: 44).accessibilityLabel("正在停用")
                    } else {
                        Button("停用", role: .destructive) { revokeTarget = token }
                            .buttonStyle(.borderless)
                            .foregroundStyle(Palette.danger)
                            .frame(minWidth: 44, minHeight: 44)
                            .disabled(revokingId != nil)
                    }
                }
            }
        } header: { Text("有效令牌") } footer: { Text("点一枚令牌可以原地改名、改权限和上限，密钥不变。") }
    }

    private func tokenDetail(_ token: CapabilityTokenRecord) -> String {
        var parts = [token.kind.label, token.writeMode.label]
        parts.append("今日 \(token.writesToday)/\(token.dailyWriteLimit)")
        parts.append(token.lastUsedAt.map { Labels.relative($0) + "用过" } ?? "还没用过")
        if let expiry = WireDate.parse(token.expiresAt) {
            parts.append(expiry.formatted(.dateTime.year().month().day().locale(Locale(identifier: "zh_CN"))) + " 到期")
        }
        return parts.joined(separator: " · ")
    }

    private func loadTokens() async {
        guard let api = model.api else { return }
        tokenProblem = nil
        do { tokens = try await api.tokens() }
        catch is CancellationError {}
        catch { tokenProblem = FolioAPIError.message(for: error) }
    }

    private func revoke(_ token: CapabilityTokenRecord) async {
        guard let api = model.api, revokingId == nil else { return }
        revokingId = token.id
        defer { revokingId = nil }
        do {
            try await api.revokeToken(token.id)
            Haptics.success()
            model.say("已停用「\(token.name)」", .done)
            await loadTokens()
        } catch { model.fail(error) }
    }

    // MARK: 备份

    private var backupSection: some View {
        Section {
            Button { Task { await backUp() } } label: {
                HStack {
                    Text(isBackingUp ? "正在备份" : "现在备份")
                    Spacer()
                    if isBackingUp { ProgressView() }
                }
            }
            .disabled(isBackingUp || model.credential == nil)
            if isLoadingBackups, backups == nil {
                HStack(spacing: 10) {
                    ProgressView()
                    Text("正在读取备份列表…").foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
            } else if let backupProblem {
                Button { Task { await loadBackups() } } label: { Label(backupProblem, systemImage: "arrow.clockwise") }
                    .disabled(isLoadingBackups)
                    .accessibilityHint("轻点重试")
            }
            ForEach(recentBackups, id: \.self) { backup in
                LabeledContent(backup.uploadedAt.map { Labels.relative($0) } ?? backup.key,
                               value: Int64(backup.size).formatted(.byteCount(style: .file)))
            }
        } header: { Text("加密备份") } footer: {
            if let backups { Text(backups.archives.isEmpty ? "还没有备份。" : "存放在 \(backups.backend)，共 \(backups.archives.count) 份。") }
        }
    }

    private var recentBackups: [BackupList.Object] {
        Array((backups?.archives ?? []).prefix(5))
    }

    private func loadBackups() async {
        guard let api = model.api, !isLoadingBackups else { return }
        isLoadingBackups = true
        defer { isLoadingBackups = false }
        do {
            backups = try await api.backups()
            backupProblem = nil
        } catch is CancellationError {
        } catch { backupProblem = FolioAPIError.message(for: error) }
    }

    private func backUp() async {
        guard let api = model.api, !isBackingUp else { return }
        isBackingUp = true
        defer { isBackingUp = false }
        do {
            let receipt = try await api.exportBackup()
            model.say(receipt.archiveKey == nil ? "服务端没有配置备份存储，这份没有存下来" : "备份好了",
                      receipt.archiveKey == nil ? .problem : .done)
            await loadBackups()
        } catch { model.fail(error) }
    }

    // MARK: 解除配对

    private var unpairSection: some View {
        Section {
            Button(role: .destructive) { isUnpairing = true } label: {
                HStack {
                    Text(isLeaving ? "正在解除" : "解除配对")
                    Spacer()
                    if isLeaving { ProgressView() }
                }
            }
            .disabled(isLeaving)
        }
    }

    private func unpair(revoking: Bool) async {
        guard !isLeaving else { return }
        isLeaving = true
        defer { isLeaving = false }
        do { try await model.unpair(revoking: revoking) }
        catch let failure as PairingFailure { unpairProblem = failure.message + "，重启手机后再试一次" }
        catch { unpairProblem = FolioAPIError.message(for: error) + "。令牌还没停用，可以稍后再试，或先只清除这台手机" }
    }
}
