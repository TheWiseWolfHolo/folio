import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Pause, Play, RotateCcw, X } from 'lucide-react';
import { formatAuditFieldValue, formatAuditReason, formatRelativeTime } from '../lib/format';
import type { AgentRunSummary, AuditEvent, ChangeProposal, FolioItem, ListBucket } from '../lib/types';

interface AgentViewProps {
  proposals: ChangeProposal[];
  runs: AgentRunSummary[];
  items?: FolioItem[];
  lists?: ListBucket[];
  agentWritesEnabled: boolean;
  onApproveProposal: (id: string) => Promise<void>;
  onRejectProposal: (id: string) => Promise<void>;
  onRollbackRun: (runId: string) => Promise<void>;
  onToggleKillSwitch: (enabled: boolean) => Promise<void>;
  onJumpToSecurity: () => void;
}

const FIELD_ZH: Record<string, string> = {
  title: '标题',
  bodyMd: '备注',
  firstStep: '第一步',
  horizon: '时间',
  listSlug: '清单',
  groupId: '所在分组',
  billing: '续费账单',
  billingChanged: '续费账单有改动',
  schedule: '周期安排',
  recurrenceRule: '重复',
  slug: '标识',
  name: '名称',
  icon: '图标',
  tone: '色调',
  description: '说明',
  pinned: '置顶',
  archivedAt: '隐藏时间',
  status: '状态',
  triageState: '整理状态',
  kind: '类型',
  hardDeadlineAt: '截止日期',
  remindAt: '提醒时间',
  waitingOn: '等待对象',
  energyLevel: '精力',
  effortMin: '耗时',
  tags: '标签',
  aiTags: '标签',
  aiSummary: '摘要',
  visibility: '可见性',
  wontDoReason: '原因',
  isDone: '完成状态',
  acceptanceState: '采纳状态',
  operationCount: '变更项数',
  appliedCount: '已应用',
  revertedCount: '已恢复',
  skippedConflictCount: '跳过冲突',
};

const SKIPPED_AUDIT_KEYS = new Set([
  'serverDiffSummary',
  'runId',
  'sourceCaptureId',
  'recurrenceSeriesId',
  'recurrenceSeq',
  'remindOrigin',
]);

const OP_ZH: Record<string, string> = {
  'item.create': '新增条目',
  'item.update': '更新条目',
  'item.complete': '完成条目',
  'item.annotate': '补充备注',
  'capture.append': '写入收件箱',
  'capture.triage_state': '标记收件箱状态',
  'proposal.create': '提交修改建议',
  'proposal.approve': '确认修改',
  'proposal.reject': '拒绝修改',
  'run.revert': '撤销批次',
  'step.create': '添加步骤',
  'step.update': '更新步骤',
  'list.create': '新建清单',
  'list.update': '更新清单',
  'group.create': '新建分组',
  'group.update': '更新分组',
  'group.delete': '解散分组',
  'group.reorder': '调整清单顺序',
  'settings.update': '更新设置',
};

function summarizeRunHuman(run: AgentRunSummary): string {
  const parts: string[] = [];
  if (run.addedCount > 0) parts.push(`新增 ${run.addedCount} 项`);
  if (run.modifiedCount > 0) parts.push(`更新 ${run.modifiedCount} 项`);
  if (run.archivedCount > 0) parts.push(`归档 ${run.archivedCount} 项`);
  if (parts.length === 0) return `执行了 ${run.eventCount} 项操作`;
  return parts.join('，');
}

function summarizeEventFields(ev: AuditEvent, listMap?: Map<string, ListBucket>): string[] {
  const before = ev.before ?? {};
  const after = ev.after ?? {};
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  const lines: string[] = [];
  for (const k of keys) {
    if (SKIPPED_AUDIT_KEYS.has(k)) continue;
    const bv = before[k];
    const av = after[k];
    if (JSON.stringify(bv) === JSON.stringify(av)) continue;
    const label = FIELD_ZH[k] ?? k;
    const afterText = formatAuditFieldValue(k, av, listMap);
    if (bv === undefined || bv === null || bv === '') {
      lines.push(`${label}：${afterText}`);
    } else {
      lines.push(`${label}：${formatAuditFieldValue(k, bv, listMap)} → ${afterText}`);
    }
  }
  return lines.slice(0, 6);
}

export function AgentView({
  proposals,
  runs,
  items = [],
  lists = [],
  agentWritesEnabled,
  onApproveProposal,
  onRejectProposal,
  onRollbackRun,
  onToggleKillSwitch,
  onJumpToSecurity,
}: AgentViewProps) {
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [expandedProposals, setExpandedProposals] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<{ id: string; kind: 'approve' | 'reject' | 'rollback' } | null>(null);

  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const itemTitleById = useMemo(() => new Map(items.map((it) => [it.id, it.title])), [items]);
  const listMap = useMemo(() => new Map(lists.map((l) => [l.slug, l])), [lists]);

  function toggleRun(runId: string) {
    setExpandedRuns((prev) => ({ ...prev, [runId]: !prev[runId] }));
  }

  function resolveOpTitle(op: ChangeProposal['operations'][number]): string {
    const live = itemTitleById.get(op.itemId);
    if (live) return live;
    const beforeTitle = op.beforeSnapshot?.title;
    if (typeof beforeTitle === 'string' && beforeTitle.trim()) {
      return beforeTitle === '[private]' ? '私密条目' : beforeTitle;
    }
    return '相关事项';
  }

  return (
    <div>
      {/* Clean Hairline Status Strip */}
      <div className="room-toolbar">
        <div className="room-meta">
          {pendingProposals.length} 项待确认，{runs.length} 条记录
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <button
            type="button"
            className="status-toggle-pill"
            data-paused={!agentWritesEnabled ? 'true' : undefined}
            onClick={() => void onToggleKillSwitch(!agentWritesEnabled)}
          >
            <span className="status-dot" data-state={agentWritesEnabled ? 'live' : 'paused'} />
            <span>{agentWritesEnabled ? '允许写入' : '已暂停写入'}</span>
            {agentWritesEnabled ? <Pause size={12} strokeWidth={1.8} /> : <Play size={12} strokeWidth={1.8} />}
          </button>
          <button type="button" className="bare-link" onClick={onJumpToSecurity}>
            管理令牌
          </button>
        </div>
      </div>

      {/* Pending Change Proposals (Amie-inspired Structured Hairline Approval Blocks) */}
      <section className="ledger-section">
        <div className="section-header">
          <span className="section-title">待确认修改</span>
          {pendingProposals.length > 0 && <span className="section-note">{pendingProposals.length} 项</span>}
        </div>

        {pendingProposals.length === 0 ? (
          <div className="quiet-inline-empty">暂无待确认的修改</div>
        ) : (
          pendingProposals.map((p) => {
            const isBusy = busyAction?.id === p.id;
            const showAll = Boolean(expandedProposals[p.id]);
            const visibleOps = showAll ? p.operations : p.operations.slice(0, 6);
            const hiddenCount = Math.max(0, p.operations.length - visibleOps.length);
            const headerLabel =
              p.operations.length === 1
                ? `修改建议 · ${resolveOpTitle(p.operations[0]!)}`
                : `修改建议 · 共 ${p.operations.length} 项`;
            return (
            <div key={p.id} className="proposal-row">
              <div className="run-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontWeight: 520, color: 'var(--ink)' }}>{headerLabel}</span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                    {formatRelativeTime(p.createdAt)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-ink btn-xs"
                    disabled={isBusy}
                    onClick={async () => {
                      setBusyAction({ id: p.id, kind: 'approve' });
                      try {
                        await onApproveProposal(p.id);
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  >
                    <Check size={12} strokeWidth={2} />
                    <span>{isBusy && busyAction.kind === 'approve' ? '应用中…' : '确认应用'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    disabled={isBusy}
                    onClick={async () => {
                      setBusyAction({ id: p.id, kind: 'reject' });
                      try {
                        await onRejectProposal(p.id);
                      } finally {
                        setBusyAction(null);
                      }
                    }}
                  >
                    <X size={12} strokeWidth={1.8} />
                    <span>{isBusy && busyAction.kind === 'reject' ? '处理中…' : '拒绝'}</span>
                  </button>
                </div>
              </div>

              {formatAuditReason(p.agentReason) && (
                <div className="proposal-reason">说明：{formatAuditReason(p.agentReason)}</div>
              )}

              <div className="proposal-diff-list">
                {visibleOps.map((op, i) => {
                  const entries = Object.entries(op.patch).filter(
                    ([k, v]) => v !== undefined && !SKIPPED_AUDIT_KEYS.has(k)
                  );
                  const before = op.beforeSnapshot ?? {};
                  return (
                    <div key={`${op.itemId}-${i}`} className="proposal-op-block">
                      {p.operations.length > 1 && (
                        <div className="proposal-op-title">{resolveOpTitle(op)}</div>
                      )}
                      {entries.map(([k, v]) => (
                        <div key={k} className="diff-visual-row">
                          <span className="diff-field-name">{FIELD_ZH[k] ?? k}</span>
                          {before[k] !== undefined && before[k] !== null && before[k] !== '' && (
                            <span className="diff-old">{formatAuditFieldValue(k, before[k], listMap)}</span>
                          )}
                          <span className="diff-arrow">→</span>
                          <span className="diff-new">{formatAuditFieldValue(k, v, listMap)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
                {hiddenCount > 0 && (
                  <button
                    type="button"
                    className="bare-link"
                    style={{ alignSelf: 'flex-start', fontSize: 12 }}
                    onClick={() => setExpandedProposals((prev) => ({ ...prev, [p.id]: true }))}
                  >
                    展开其余 {hiddenCount} 项
                  </button>
                )}
              </div>
            </div>
            );
          })
        )}
      </section>

      {/* Run History (Clean Hairline Rows) */}
      <section className="ledger-section">
        <div className="section-header">
          <span className="section-title">操作记录</span>
          <span className="section-note">可按批次撤销，保留你的手动修改</span>
        </div>

        {runs.length === 0 ? (
          <div className="editorial-empty">
            <div className="editorial-empty-title">暂无操作记录</div>
            <div className="editorial-empty-sub">在「安全」页创建令牌并接入 Agent 后，每次整理都会记录在这里</div>
            <div className="editorial-empty-actions">
              <button type="button" className="bare-link" onClick={onJumpToSecurity}>
                创建访问令牌
              </button>
            </div>
          </div>
        ) : (
          runs.map((run) => {
            const isOpen = Boolean(expandedRuns[run.runId]);
            return (
              <div key={run.runId} className="run-row">
                <div className="run-header">
                  <button
                    type="button"
                    className="run-expand-btn"
                    aria-expanded={isOpen}
                    onClick={() => toggleRun(run.runId)}
                  >
                    {isOpen ? <ChevronDown size={13.5} strokeWidth={1.75} /> : <ChevronRight size={13.5} strokeWidth={1.75} />}
                    <span className="run-actor" data-reverted={run.reverted ? 'true' : undefined}>
                      {run.actorName === 'Owner' ? '本人' : run.actorName}
                    </span>
                    <span className="run-summary">{summarizeRunHuman(run)}</span>
                    <span className="run-time">{formatRelativeTime(run.createdAt)}</span>
                    {run.reverted && <span className="state-chip">已撤销</span>}
                  </button>

                  {!run.reverted && (
                    <button
                      type="button"
                      className="ghost-btn"
                      disabled={busyAction?.id === run.runId}
                      onClick={async () => {
                        setBusyAction({ id: run.runId, kind: 'rollback' });
                        try {
                          await onRollbackRun(run.runId);
                        } finally {
                          setBusyAction(null);
                        }
                      }}
                    >
                      <RotateCcw size={12} strokeWidth={1.75} />
                      <span>{busyAction?.id === run.runId ? '撤销中…' : '撤销'}</span>
                    </button>
                  )}
                </div>

                <div className="run-diff-drawer" data-open={isOpen ? 'true' : 'false'}>
                  <div className="run-diff-inner">
                    {run.events.map((ev) => {
                      const opKind = ev.op.includes('create') ? 'add' : ev.op.includes('revert') ? 'del' : 'mod';
                      const fieldLines = summarizeEventFields(ev, listMap);
                      const formattedReason = formatAuditReason(ev.reason);
                      return (
                        <div key={ev.eventId} className="diff-line" data-op={opKind}>
                          <div style={{ fontWeight: 500 }}>
                            {OP_ZH[ev.op] ?? ev.op}
                            {formattedReason ? ` · ${formattedReason}` : ''}
                          </div>
                          {fieldLines.length > 0 && (
                            <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 2 }}>
                              {fieldLines.join(' · ')}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <details className="tech-details">
                      <summary>技术明细</summary>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--muted)', marginTop: 6 }}>
                        批次：{run.runId}
                        {run.tokenPrefix ? ` · 令牌：${run.tokenPrefix}` : ''}
                      </div>
                    </details>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
