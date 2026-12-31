import Observation
import SwiftUI

/// 上锁回调直接清理编辑稿，不依赖后台的 SwiftUI 页面是否还能重绘。
@MainActor
@Observable
final class InspectorDraft {
    var draft: ItemDraft?
    var discardedBilling = false
    var concealCount = 0

    func conceal(in snapshot: WorkspaceSnapshot?, current: FolioItem?) {
        guard let draft else { return }
        if let snapshot {
            let hidden = snapshot.hiddenSlugs
            guard draft.isSealed(in: hidden) || current?.isSealed(in: hidden) == true else { return }
        }
        concealCount += 1
        if draft.touched.contains(.billing) { discardedBilling = true }
        self.draft?.withholdBilling()
    }

    /// 避免请求在路上遇到退后台/上锁脱敏时，把锁屏清空的账单误判成用户主动删除。
    func settleSave(sent: ItemDraft, saved: FolioItem, concealBefore: Int) {
        var sent = sent
        if concealCount != concealBefore, draft?.touched.contains(.billing) != true {
            sent.withholdBilling()
        }
        draft?.settle(sent: sent, saved: saved)
    }
}

struct ItemInspector: View {
    let itemId: String
    @Environment(AppModel.self) private var model
    @Environment(BiometricGate.self) private var gate
    @Environment(\.dismiss) private var dismiss
    @State private var editor = InspectorDraft()
    private var draft: ItemDraft? {
        get { editor.draft }
        nonmutating set { editor.draft = newValue }
    }
    @State private var conflicts: [ItemDraft.Field] = []
    @State private var problem: String?
    @State private var isSaving = false
    @State private var isAddingStep = false
    @State private var isLeaving = false
    @State private var isRenewing = false
    @State private var newStep = ""
    @State private var newTag = ""
    @State private var unsavedToken = UUID()

    private var hasPendingTag: Bool { !newTag.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasPendingStep: Bool { !newStep.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasUnsavedChanges: Bool { draft?.isDirty == true || hasPendingTag || hasPendingStep }

    /// 打开之后别处把它改成私密，或者本地仍有未解决的私密编辑草稿时，都要锁上。
    private var isLocked: Bool {
        !gate.isOpen && protectsBilling
    }

    private var protectsBilling: Bool {
        guard let snapshot = model.snapshot else { return true }
        let hidden = snapshot.hiddenSlugs
        return draft?.isSealed(in: hidden) == true || model.item(itemId)?.isSealed(in: hidden) == true
    }

    private var concealsBilling: Bool {
        (!gate.isOpen || !model.isActive) && protectsBilling
    }

    var body: some View {
        NavigationStack {
            Group {
                // 锁上时把表单整个撤下，旁白和外接键盘也碰不到。
                if isLocked {
                    lockCover
                } else if let current = draft {
                    form(Binding(get: { draft ?? current }, set: { draft = $0 }))
                } else if let problem {
                    QuietNote(title: problem, actionLabel: "再试一次") { Task { await load() } }.padding(20)
                } else {
                    ProgressView()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background { PaperBackground() }
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭", systemImage: "xmark") { Task { await close() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isSaving {
                        ProgressView().accessibilityLabel("正在存")
                    } else {
                        Button("存") { Task { await save() } }
                            .disabled(isLocked || isAddingStep || !conflicts.isEmpty || !hasUnsavedChanges || draft?.isValid != true)
                    }
                }
            }
        }
        .presentationDetents([.large])
        .interactiveDismissDisabled(hasUnsavedChanges)
        .onChange(of: hasUnsavedChanges, initial: true) { _, dirty in
            model.setSheetUnsaved(unsavedToken, dirty: dirty)
        }
        .onDisappear { model.setSheetUnsaved(unsavedToken, dirty: false) }
        .onChange(of: model.sheetClosePrompt) { _, _ in Task { await close() } }
        .task {
            model.editor = editor
            await load()
        }
        .onChange(of: concealsBilling) { _, concealed in
            if concealed {
                editor.conceal(in: model.snapshot, current: model.item(itemId))
                conflicts.removeAll { $0 == .billing }
            } else if gate.isOpen && model.isActive {
                Task { await load() }
            }
        }
        .sheet(isPresented: $isRenewing) { RenewSheet(itemId: itemId) { dismiss() }.folioOverlays() }
        .onChange(of: draft?.isTurningPrivate) { _, isTurning in if isTurning == true, conflicts.isEmpty { Task { await goPrivate() } } }
        .confirmationDialog("改动还没存", isPresented: $isLeaving, titleVisibility: .visible) {
            if conflicts.isEmpty, !isLocked { Button("存下再关") { Task { if await save() { dismiss() } } } }
            Button("放弃改动", role: .destructive) { dismiss() }
            Button("继续编辑", role: .cancel) {}
        }
    }

    private var lockCover: some View {
        QuietNote(title: "这一条是私密的", detail: gate.problem, actionLabel: "验证后查看") { Task { await gate.unlock() } }
            .padding(20)
    }

    // MARK: 表单

    private func form(_ draft: Binding<ItemDraft>) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                if !conflicts.isEmpty { conflictBanner }
                if let problem { Text(problem).font(.footnote).foregroundStyle(Palette.signalText) }
                VStack(alignment: .leading, spacing: 14) {
                    TextField("标题", text: draft.title, axis: .vertical)
                        .font(.system(.title2, design: .serif))
                        .foregroundStyle(Palette.ink)
                    labeled("第一步") {
                        TextField("两分钟内能动手的那一下", text: draft.firstStep, axis: .vertical).font(.body)
                    }
                }
                statusActions(draft.wrappedValue)
                schedule(draft)
                steps(draft.wrappedValue.base)
                labeled("备注") {
                    NotesField(text: draft.bodyMd) { Task { await save(only: [.bodyMd]) } }
                }
                // 每次加附件时现查编辑稿，刚打开私密、还没存下也按私密传。
                AttachmentSection(item: draft.wrappedValue.base) { self.draft?.isPrivate ?? true }
                agentNotes(draft.wrappedValue.base)
                tags(draft)
                provenance(draft.wrappedValue.base)
            }
            .padding(20)
        }
        .scrollDismissesKeyboard(.interactively)
        .scrollEdgeEffectStyle(.soft, for: .all)
    }

    private func labeled<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.caption).foregroundStyle(Palette.muted)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var conflictBanner: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("这一条刚在别处改过").font(.subheadline.weight(.semibold)).foregroundStyle(Palette.ink)
            Text("和你改的有冲突：" + conflicts.map { Labels.field($0.rawValue) }.joined(separator: "、") + "。你写的还在下面。")
                .font(.footnote).foregroundStyle(Palette.ink2)
            ActionRow {
                Button("用我的") {
                    conflicts = []
                    Task { await save() }
                }
                Button("用最新版本") {
                    draft?.acceptTheirs(conflicts)
                    conflicts = []
                }
            }
            .buttonStyle(.glass)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular.tint(Palette.signal.opacity(0.14)), in: RoundedRectangle(cornerRadius: 22))
    }

    private func statusActions(_ draft: ItemDraft) -> some View {
        let status = draft.base.status
        return ActionRow {
            if status.isClosed {
                action("重新打开", "arrow.uturn.backward") { await apply(.open) }
            } else {
                Button { Task { await apply(.done) } } label: { Label("完成", systemImage: "checkmark").frame(minHeight: 28) }
                    .buttonStyle(.glassProminent)
                action(status == .active ? "暂停" : "进行中", status == .active ? "pause" : "play") {
                    await apply(status == .active ? .open : .active)
                }
                let pinned = model.isPinned(draft.base)
                action(pinned ? "取消钉岛" : "钉上灵动岛", pinned ? "pin.slash" : "pin") {
                    if !pinned && hasUnsavedChanges { guard await save() else { return } }
                    model.togglePin(self.draft?.base ?? draft.base)
                }
                action("专注", "timer") {
                    if hasUnsavedChanges {
                        guard await save() else { return }
                        model.setSheetUnsaved(unsavedToken, dirty: hasUnsavedChanges)
                    }
                    model.startFocus(self.draft?.base ?? draft.base)
                }
                if draft.base.isRenewable {
                    action("已续费", "arrow.clockwise") {
                        // 改过的先存下，下一期才会照着新的来。
                        if hasUnsavedChanges { guard await save() else { return } }
                        isRenewing = true
                    }
                }
                Menu {
                    Button { Task { await apply(.wontDo) } } label: { Label("这件不做了", systemImage: "nosign") }
                    Button { Task { await apply(.archived) } } label: { Label("归档", systemImage: "archivebox") }
                } label: { Image(systemName: "ellipsis").frame(width: 28, height: 28) }
                    .buttonStyle(.glass)
                    .accessibilityLabel("不做或归档")
            }
        }
        .disabled(isSaving || isAddingStep || !conflicts.isEmpty || !draft.isValid)
    }

    private func action(_ label: String, _ symbol: String, _ work: @escaping () async -> Void) -> some View {
        Button { Task { await work() } } label: { Label(label, systemImage: symbol).frame(minHeight: 28) }
            .buttonStyle(.glass)
    }

    private func schedule(_ draft: Binding<ItemDraft>) -> some View {
        VStack(spacing: 0) {
            row("时段") {
                Picker("时段", selection: draft.horizon) {
                    ForEach(Horizon.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            }
            row("清单") {
                Picker("清单", selection: Binding(get: { draft.wrappedValue.listSlug }, set: { slug in
                    // 私密清单强制加密，选进去或移出来时可见性一起改。
                    if (slug == "private") != (draft.wrappedValue.listSlug == "private") {
                        draft.wrappedValue.setPrivate(slug == "private")
                    }
                    draft.wrappedValue.listSlug = slug
                })) {
                    ForEach(listSlugs(draft.wrappedValue.listSlug), id: \.self) { Text(Labels.list($0, in: model.lists)).tag($0) }
                }
            }
            row("精力") {
                Picker("精力", selection: draft.energyLevel) {
                    Text("不限").tag(EnergyLevel?.none)
                    ForEach(EnergyLevel.allCases, id: \.self) { Text($0.label).tag(EnergyLevel?.some($0)) }
                }
            }
            row("用时") {
                Picker("用时", selection: draft.effortMin) {
                    Text("未估").tag(Int?.none)
                    ForEach(effortOptions(draft.wrappedValue.effortMin), id: \.self) { Text("\($0) 分钟").tag(Int?.some($0)) }
                }
            }
            row("截止日期") { DeadlineControl(value: draft.hardDeadlineAt) }
            ReminderControl(value: draft.remindAt, tier: draft.remindTier, item: draft.wrappedValue.base, isPrivate: draft.wrappedValue.isPrivate)
            RecurrenceControl(value: draft.recurrenceRule, remindAt: draft.wrappedValue.remindAt, deadline: draft.wrappedValue.hardDeadlineAt,
                              zone: model.zone)
            if editor.discardedBilling {
                Text("上锁时已清除未保存的账单，请重新填写").font(.caption).foregroundStyle(Palette.signalText)
            }
            BillingForm(billing: draft.billing)
                .onChange(of: draft.wrappedValue.touched.contains(.billing)) { _, editing in
                    if editing { editor.discardedBilling = false }
                }
            row("私密") {
                Toggle("私密", isOn: Binding(get: { draft.wrappedValue.visibility == .restricted },
                                            set: { draft.wrappedValue.setPrivate($0) }))
                    .labelsHidden()
                    .tint(Palette.sage)
            }
        }
        .pickerStyle(.menu)
        .tint(Palette.ink)
    }

    private func row<Content: View>(_ label: String, @ViewBuilder content: () -> Content) -> some View {
        HStack {
            Text(label).font(.subheadline).foregroundStyle(Palette.muted)
            Spacer(minLength: 12)
            content()
        }
        .frame(minHeight: 48)
        .overlay(alignment: .bottom) { Palette.line.frame(height: 1) }
    }

    private func listSlugs(_ current: String) -> [String] {
        let slugs = model.activeLists.map(\.slug)
        return slugs.contains(current) ? slugs : slugs + [current]
    }

    private func effortOptions(_ current: Int?) -> [Int] {
        let common = [5, 10, 15, 25, 45, 60, 90, 120]
        guard let current, !common.contains(current) else { return common }
        return (common + [current]).sorted()
    }

    // MARK: 步骤

    private func steps(_ item: FolioItem) -> some View {
        labeled("步骤") {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(item.visibleSteps) { step in
                    if step.acceptanceState == .proposed { proposedStep(step) } else { acceptedStep(step) }
                }
                HStack {
                    TextField("加一步", text: $newStep).submitLabel(.done).disabled(isSaving || isAddingStep).onSubmit { addStep(item) }
                    if !newStep.isEmpty { Button("添加") { addStep(item) }.buttonStyle(.glass).disabled(isSaving || isAddingStep) }
                }
                .frame(minHeight: 48)
            }
        }
    }

    private func acceptedStep(_ step: MicroStep) -> some View {
        Button { Task { rebase(await model.setStep(step, isDone: !step.isDone)) } } label: {
            HStack(spacing: 10) {
                Image(systemName: step.isDone ? "checkmark.circle.fill" : "circle").foregroundStyle(step.isDone ? Palette.sage : Palette.muted)
                Text(step.title).strikethrough(step.isDone).foregroundStyle(step.isDone ? Palette.muted : Palette.ink)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.busy.contains(step.id))
        .accessibilityValue(step.isDone ? "已完成" : "未完成")
    }

    private func proposedStep(_ step: MicroStep) -> some View {
        GlassEffectContainer(spacing: 8) {
            HStack(spacing: 8) {
                Text(step.title).foregroundStyle(Palette.ink2)
                Spacer(minLength: 0)
                Button("采纳") { Task { rebase(await model.setStep(step, acceptance: .accepted)) } }.lineLimit(1).fixedSize()
                Button { Task { rebase(await model.setStep(step, acceptance: .dismissed)) } } label: { Image(systemName: "xmark") }
                    .accessibilityLabel("不要这一步")
            }
        }
        .buttonStyle(.glass)
        .padding(.leading, 12)
        .overlay(alignment: .leading) { Palette.signal.opacity(0.6).frame(width: 2) }
        .frame(minHeight: 48)
        .disabled(model.busy.contains(step.id))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Agent 建议的步骤")
    }

    private func addStep(_ item: FolioItem) {
        guard !isSaving, !isAddingStep else { return }
        let submitted = newStep
        let title = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return }
        isAddingStep = true
        Task {
            defer { isAddingStep = false }
            // 步骤也是内容，刚打开私密时先等私密存下。
            if draft?.isTurningPrivate == true, !(await savePrivacy()) { return }
            if let saved = await model.addStep(title, to: item.id, isStarter: false) {
                if newStep == submitted { newStep = "" }
                rebase(saved)
            }
        }
    }

    // MARK: 标签与来源

    private func tags(_ draft: Binding<ItemDraft>) -> some View {
        labeled("标签") {
            VStack(alignment: .leading, spacing: 8) {
                ActionRow {
                    ForEach(draft.wrappedValue.tags, id: \.self) { tag in
                        Button { draft.wrappedValue.tags.removeAll { $0 == tag } } label: {
                            Label("#" + tag, systemImage: "xmark").labelStyle(TagLabel())
                        }
                        .buttonStyle(.glass)
                        .accessibilityLabel("移除标签 \(tag)")
                    }
                    // Agent 打的标签只读，点一下收为自己的。
                    ForEach(draft.wrappedValue.base.aiTags.filter { !draft.wrappedValue.tags.contains($0) }, id: \.self) { tag in
                        Button { draft.wrappedValue.addTag(tag) } label: { Label("#" + tag, systemImage: "plus").labelStyle(TagLabel()) }
                            .buttonStyle(.plain)
                            .foregroundStyle(Palette.muted)
                            .frame(minHeight: 36)
                            .accessibilityLabel("采纳 Agent 标签 \(tag)")
                    }
                }
                HStack {
                    TextField("加标签", text: $newTag).submitLabel(.done).onSubmit { commitTag() }
                    if hasPendingTag { Button("添加") { commitTag() }.buttonStyle(.glass) }
                }
                .frame(minHeight: 48)
            }
        }
    }

    /// 加不进去时原样留在输入框里，返回假。
    @discardableResult
    private func commitTag() -> Bool {
        let name = newTag.trimmingCharacters(in: CharacterSet(charactersIn: "#").union(.whitespacesAndNewlines))
        draft?.addTag(newTag)
        guard name.isEmpty || draft?.tags.contains(name) == true else {
            problem = "标签最长 48 个字，一条最多 20 个，「\(name.prefix(20))」没有加上"
            Haptics.warning()
            return false
        }
        newTag = ""
        return true
    }

    @ViewBuilder
    private func agentNotes(_ item: FolioItem) -> some View {
        let notes = [item.aiSummary].compactMap { $0 }.filter { !$0.isEmpty }
            + (item.annotations ?? []).filter { $0.status != "dismissed" }.map(\.content)
        if !notes.isEmpty {
            labeled("Agent 补充") {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(notes.enumerated()), id: \.offset) { Text($1).font(.subheadline).foregroundStyle(Palette.ink2) }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Palette.signal.opacity(0.6).frame(width: 2) }
            }
        }
    }

    @ViewBuilder
    private func provenance(_ item: FolioItem) -> some View {
        let source = item.sourceCaptureId.flatMap { id in model.captures.first { $0.id == id } }
        VStack(alignment: .leading, spacing: 4) {
            // 条目公开不代表它的原文也公开，原文自己的可见性单独看。
            if let source, !model.isMasked(source) {
                Text("来自 \(source.receiptLabel)，\(Labels.channel(source.sourceChannel))")
                if source.rawText != item.title { Text(source.rawText).lineLimit(6).textSelection(.enabled) }
            }
            Text("创建于 \(Labels.relative(item.createdAt))，更新于 \(Labels.relative(item.updatedAt))")
        }
        .font(.caption)
        .foregroundStyle(Palette.muted)
    }

    // MARK: 读写

    private func load() async {
        problem = nil
        if draft == nil, let known = model.item(itemId) { draft = ItemDraft(known) }
        do {
            rebase(try await model.fetch(itemId))
        } catch is CancellationError {
        } catch {
            problem = draft == nil ? FolioAPIError.message(for: error) : "没取到最新版本，显示的是上次同步的内容"
        }
    }

    /// 换到新版本上，正在写的内容不动。
    private func rebase(_ latest: FolioItem?) {
        guard let latest else { return }
        guard draft != nil else { return draft = ItemDraft(latest) }
        let clashes = draft?.rebase(onto: latest) ?? []
        conflicts += clashes.filter { !conflicts.contains($0) }
    }

    private func apply(_ status: ItemStatus) async {
        if await save(status: status), status != .active, status != .open { dismiss() }
    }

    /// 一打开私密就先存这一项，不等点「存」。没存成时编辑稿仍是私密，之后存的备注和附件都会带上它。
    private func goPrivate() async {
        await model.makeAttachmentsPrivate(of: itemId)
        if await savePrivacy(), isLocked { await gate.unlock() }
    }

    private func savePrivacy() async -> Bool { await save(only: [.visibility, .listSlug]) }

    /// 只剩备注没存时顺手存掉再关，存不成就留在这里。
    private func close() async {
        guard !isLocked, conflicts.isEmpty, !hasPendingTag, !hasPendingStep, draft?.touched == [.bodyMd] else {
            if hasUnsavedChanges { isLeaving = true } else { dismiss() }
            return
        }
        if await save(only: [.bodyMd]) { dismiss() }
    }

    private func commitPendingStep() async -> Bool {
        guard !isAddingStep else { return false }
        let submitted = newStep
        let title = submitted.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { return true }
        isAddingStep = true
        defer { isAddingStep = false }
        guard let saved = await model.addStep(title, to: itemId, isStarter: false) else { return false }
        if newStep == submitted { newStep = "" }
        rebase(saved)
        return true
    }

    /// 存下改过的字段，`only` 指定时别的字段先不动。遇到 412 先把输入合到最新版本上，没有重叠就自动再存一次，有重叠就停下来问。
    @discardableResult
    private func save(status: ItemStatus? = nil, only fields: [ItemDraft.Field]? = nil) async -> Bool {
        func scoped(_ draft: ItemDraft) -> ItemDraft { fields.map { draft.keeping(only: $0) } ?? draft }
        // 备注或步骤正在保存的时候点了「存」，等它存完再继续，不把这一下丢掉也不会重复提交。
        while isSaving || (fields == nil && isAddingStep) { try? await Task.sleep(for: .milliseconds(50)) }
        // 标签写了没点「添加」就点存，一并算上。
        if fields == nil, conflicts.isEmpty, !commitTag() { return false }
        guard conflicts.isEmpty, var current = draft.map({ scoped($0) }), current.isValid else { return false }
        isSaving = true
        problem = nil
        defer { isSaving = false }
        var patchSaved = false
        for attempt in 0..<2 {
            var patch = current.patch
            if let status { patch[.status] = .string(status.rawValue) }
            if patch.isEmpty {
                patchSaved = true
                break
            }
            do {
                let concealBefore = editor.concealCount
                let reply = try await model.save(itemId, patch: patch, etag: current.base.etag)
                editor.settleSave(sent: current, saved: reply.item, concealBefore: concealBefore)
                conflicts = []
                if fields == nil { Haptics.success() }
                if let status {
                    let done = reply.nextOccurrenceItemId == nil ? "已完成" : "已完成 · 已生成下一期"
                    model.say(status == .done ? done : "已标为\(status.label)", .done)
                }
                if patch[.remindAt] != nil || patch[.remindTier] != nil, reply.item.remindAt != nil { await armReminder() }
                patchSaved = true
                break
            } catch let error as FolioAPIError where error.isConflict && attempt == 0 {
                guard let latest = try? await model.fetch(itemId) else {
                    problem = "这一条在别处改过，暂时取不到最新版本。你写的还在"
                    return false
                }
                let clashes = draft?.rebase(onto: latest) ?? []
                if let status, latest.status != current.base.status, latest.status != status {
                    conflicts = clashes
                    problem = "状态刚在别处改为「\(latest.status.label)」，没有覆盖。请核对后再操作"
                    return false
                }
                guard clashes.isEmpty, let rebased = draft.map({ scoped($0) }) else {
                    conflicts = clashes
                    Haptics.warning()
                    return false
                }
                current = rebased
            } catch {
                problem = FolioAPIError.message(for: error) + "。你写的还在"
                Haptics.warning()
                return false
            }
        }
        guard patchSaved else { return false }
        // 步骤输入框里有还没点「添加」的新步骤，在私密和字段保存完成后一并提交。
        if fields == nil, conflicts.isEmpty, hasPendingStep {
            guard await commitPendingStep() else { return false }
            Haptics.success()
        }
        return true
    }
}

private extension ItemInspector {
    /// 第一次设提醒时才问通知权限，随后马上排进系统。
    func armReminder() async {
        if model.reminders.permission != .allowed { await model.reminders.refreshPermission() }
        if model.reminders.permission == .notAsked { _ = await model.reminders.requestPermission() }
        Task { await model.syncReminders(force: true) }
    }
}

private struct TagLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 5) {
            configuration.title
            configuration.icon.imageScale(.small).opacity(0.6)
        }
        .font(.subheadline)
    }
}

private struct DeadlineControl: View {
    @Binding var value: String?

    var body: some View {
        if let raw = value {
            HStack(spacing: 4) {
                DatePicker("截止日期", selection: Binding(get: { WireDate.parse(raw) ?? Date() }, set: { value = WireDate.dayString(from: $0) }),
                           displayedComponents: .date)
                    .labelsHidden()
                    .fixedSize()
                Button { value = nil } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("去掉截止日期")
            }
        } else {
            Button("没有") { value = WireDate.dayString(from: Date()) }
                .foregroundStyle(Palette.ink)
                .frame(minHeight: 44)
                .accessibilityLabel("设置截止日期")
        }
    }
}
