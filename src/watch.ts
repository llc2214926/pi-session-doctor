import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { card, diagnose, type Diagnosis, noCodeAction } from './diagnosis.ts';
import { excerpt, faultText, groups, label, object, signature, stamp, summary, type Evidence, type Fact } from './evidence.ts';
import { History, targetName, type Target } from './history.ts';
import { Link, type Packet } from './ipc.ts';
import { snapshotOf, type Snapshot } from './probe.ts';

const statusKey = 'session-doctor';
const seconds = (t: number) => `${Math.max(0, Math.floor((Date.now() - t) / 1000))} 秒`;
const formatDuration = (ms: number) => {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), sec = s % 60;
  return `${m}m${sec}s`;
};
function factOf(v: unknown): v is Fact {
  return object(v) && typeof v.key === 'string' && typeof v.fact === 'string' && (v.at === null || Number.isFinite(v.at)) &&
    (v.detail === undefined || typeof v.detail === 'string') && (v.fault === undefined || (typeof v.fault === 'string' && Object.hasOwn(faultText, v.fault)));
}
export const messageOf = (e: unknown) => e instanceof Error ? label(e.message, 300) : '操作未能完成。';
export class Watch {
  readonly target: Target; readonly ctx: ExtensionContext;
  readonly lifetime = new AbortController(); readonly history = new History();
  leaf: string | null = null; choices: string[] = []; snap?: Snapshot; link?: Link;
  historyOnlyBranch = false;
  note = ''; payload = ''; modelName = ''; diagnosis?: Diagnosis; planState?: Snapshot;
  focus = ''; periodicMinutes = 0; private periodicTimer?: NodeJS.Timeout;
  redraw?: () => void; approval?: AbortController; job?: AbortController;
  private redrawListeners = new Set<() => void>();
  private live = new Map<string, { f: Fact; source: string }>(); private numbers = new Map<string, number>();
  private cache?: Evidence[]; private grouped?: Evidence[][]; private counter = 0; private seen = new Map<string, number>();
  private heartbeat = 0; private interval?: NodeJS.Timeout; private polling = false; private connecting = false;
  constructor(target: Target, ctx: ExtensionContext) { this.target = target; this.ctx = ctx; }
  get signal() { return this.lifetime.signal; }
  get connection() {
    if (this.snap) return '实时';
    if (this.connecting) return '连接中';
    return this.target.instance ? '实时失联 · 状态未知' : '仅历史 · 实时未知';
  }
  get stageDetail() {
    if (!this.snap) return '';
    const elapsed = formatDuration(Date.now() - this.snap.since);
    if (this.snap.phase === '运行中' && this.snap.tool) return `执行工具 · ${this.snap.tool} ${elapsed}`;
    return `${this.snap.phase}${this.snap.outcome ? ` · ${this.snap.outcome}` : ` · 已运行 ${elapsed}`}`;
  }
  get phase() { return this.snap ? (this.snap.tool ? '执行工具' : this.snap.phase) : this.connection; }
  setFocus(text: string) { this.focus = label(text, 500).trim(); this.refresh(); }
  clearFocus() { this.focus = ''; this.refresh(); }
  setPeriodic(minutes: number, onReport?: (cardText: string) => void) {
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.periodicMinutes = minutes;
    if (minutes > 0) {
      this.periodicTimer = setInterval(async () => {
        if (await this.runDiagnosis(this.ctx, '', false)) {
          if (onReport && this.diagnosis) onReport(this.diagnosisCard());
        }
      }, minutes * 60_000).unref();
    }
  }
  rows() {
    if (this.cache) return this.cache;
    const all = new Map<string, Evidence>();
    const add = (f: Fact, source: string) => {
      const old = all.get(f.key); let n = this.numbers.get(f.key);
      if (n === undefined) { n = ++this.counter; this.numbers.set(f.key, n); }
      all.set(f.key, { ...old, ...f, detail: f.detail || old?.detail, n, source: old ? `${old.source}／${source}` : source });
    };
    for (const id of this.history.path(this.leaf)) for (const f of this.history.nodes.get(id)!.facts) add(f, 'JSONL');
    if (!this.historyOnlyBranch) for (const { f, source } of this.live.values()) add(f, source);
    this.cache = [...all.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)); return this.cache;
  }
  timeline() { return this.grouped ??= groups(this.rows()); }
  private dirty() { this.cache = undefined; this.grouped = undefined; }
  onRedraw(fn: () => void) { this.redrawListeners.add(fn); return () => { this.redrawListeners.delete(fn); }; }
  private emitRedraw() { this.redraw?.(); for (const fn of this.redrawListeners) fn(); }
  refresh() {
    if (this.signal.aborted) return;
    const faultCount = this.timeline().filter(g => g.at(-1)?.fault).length;
    const diagState = this.job ? '诊断中' : this.planState ? '待批修复' : this.note ? label(this.note, 28) : this.diagnosis ? '已诊断' : '未诊断';
    this.ctx.ui.setStatus(statusKey, `医生 · ${targetName(this.target)} · ${this.phase} · 错误 ${faultCount} · ${diagState}`);
    this.emitRedraw();
  }
  statusCard() {
    const faultCount = this.timeline().filter(g => g.at(-1)?.fault).length;
    const recent = this.timeline().at(-1);
    const recentText = recent ? `[E${recent.at(-1)!.n}] ${summary(recent.at(-1)!)}` : '暂无事件';
    const diagText = this.diagnosis ? `已诊断` : '未诊断';
    return `┌ 医生 · ${targetName(this.target)} · ${label(this.target.id.slice(0, 8))} ● ${this.connection} ──┐
│ 阶段：${this.stageDetail}
│ 分支：${label(this.leaf)} · 事件 ${this.rows().length} 条 · 错误 ${faultCount} 组
│ 最近：${recentText}
│ 诊断：${diagText} · ${this.planState ? '待批准修复' : '无修复方案'}
│ 方向：${this.focus || '未设定'}
└──────────────────────────────────────────────┘`;
  }
  diagnosisCard() {
    const d = this.diagnosis;
    if (!d) return '暂无诊断信息。';
    const eIds = d.evidenceIds?.join(', ') || '无';
    return `┌ 诊断 · ${eIds} · ${this.modelName} ──────────────┐
│ 事实   ${d.fact || '无事实记录'}
│ 推测   ${d.basis}
│ 建议   ${d.suggestion}
│ 验证   ${d.verification}
${this.focus ? `│ focus 已注入：${this.focus}\n` : ''}│ 修复   ${this.planState ? '可执行方案已就绪（执行 /s-doctor repair 预览批准）' : '无修复方案'}
└──────────────────────────────────────────────┘`;
  }
  reportText() {
    const rows = this.rows();
    const timeline = rows.map(e => `[E${e.n}] ${stamp(e.at)} · ${e.source} · ${summary(e)}`).join('\n');
    return `报告 · ${targetName(this.target)}
连接：${this.connection}
阶段：${this.stageDetail}
方向：${this.focus || '未设定'}
${this.diagnosis ? `\n诊断:\n${this.diagnosisCard()}\n` : ''}
时间线:
${timeline}`;
  }
  private resetBranch(clearLive = true) {
    this.job?.abort(); this.job = undefined; this.approval?.abort(); this.diagnosis = undefined; this.planState = undefined;
    if (clearLive) this.live.clear();
    this.note = ''; this.payload = ''; this.dirty();
  }
  chooseLeaf(id: string | null) {
    this.resetBranch(!this.snap); this.leaf = id; this.historyOnlyBranch = Boolean(this.snap && id !== this.snap.leaf);
    this.choices = []; this.refresh();
  }
  private follow() {
    if (this.snap) { this.choices = []; return; }
    const tips = this.history.descendants(this.leaf);
    if (tips.length === 1) { this.leaf = tips[0]; this.choices = []; }
    else this.choices = tips.length ? tips : [...this.history.tips];
  }
  private async poll() {
    if (this.polling || this.signal.aborted || !this.target.file) return;
    this.polling = true;
    const v = this.history.version, g = this.history.generation;
    try {
      await this.history.poll(this.target.file, this.target.id, this.signal);
      if (this.signal.aborted) return;
      if (v !== this.history.version) {
        if (g && g !== this.history.generation && !this.snap) { this.resetBranch(); this.leaf = null; }
        this.follow(); this.dirty();
      }
    } finally { this.polling = false; }
  }
  async start(dir?: string) {
    let ready: Promise<void> | undefined;
    if (dir && this.target.instance) {
      this.connecting = true;
      ready = new Promise(resolve => {
        const timer = setTimeout(() => { if (!this.snap) this.link?.close(); resolve(); }, 3000);
        const done = () => { clearTimeout(timer); resolve(); };
        this.link = new Link(dir, this.target, p => {
          if (this.signal.aborted) return;
          if (p.t === 'state') {
            if (!snapshotOf(p.state) || p.state.id !== this.target.id || p.state.instance !== this.target.instance) { this.link?.close(); return; }
            const s = p.state, last = this.snap;
            if (last && s.epoch !== last.epoch) this.resetBranch();
            if (last && (s.rev !== last.rev || s.leaf !== last.leaf)) this.approval?.abort();
            if (!this.historyOnlyBranch) {
              if (this.leaf !== s.leaf) this.dirty();
              this.leaf = s.leaf;
            }
            this.snap = s; this.choices = []; this.heartbeat = Date.now(); this.connecting = false;
            if (this.target.file) done();
          } else if (!this.snap || p.epoch !== this.snap.epoch) return;
          if (p.t === 'replayed') done();
          if (factOf(p.fact)) {
            const prior = this.live.get(p.fact.key);
            if (p.t !== 'memory' || prior?.source !== '实时') this.live.set(p.fact.key, { f: p.fact, source: p.t === 'memory' ? '内存历史' : '实时' });
            this.dirty();
          }
          this.emitRedraw();
        }, () => {
          done(); if (this.signal.aborted) return;
          this.connecting = false; this.snap = undefined; this.approval?.abort(); this.planState = undefined; this.follow(); this.dirty(); this.refresh();
        });
      });
    }
    await Promise.all([ready, this.poll()]); this.signal.throwIfAborted(); this.refresh();
    this.interval = setInterval(() => {
      if (this.snap && Date.now() - this.heartbeat > 7500) this.link?.close();
      void this.poll().catch(() => {}).finally(() => this.refresh());
    }, 1000).unref();
  }
  async runDiagnosis(ctx: ExtensionContext, problem: string, manual: boolean, selected?: string) {
    if (this.signal.aborted || this.job || this.approval) return false;
    const model = ctx.model, rows = this.rows(), fault = rows.findLast(e => e.fault);
    const key = fault ? signature(fault) : `${this.leaf}:${label(problem)}`;
    const skip = (text: string) => { this.note = text; this.refresh(); return false; };
    if (this.choices.length) return skip('请先选择历史分支。');
    if (this.snap?.phase === '限流等待') return skip('目标仍在限流等待；只观察，不重试。');
    if (!model) return skip('监控端没有可用模型；继续本地监控。');
    const now = Date.now();
    if (!manual && this.seen.has(key) && (now - this.seen.get(key)! < 15 * 60_000)) return skip('同一故障 15 分钟冷却中；执行 /s-doctor diag 可立即重诊');
    this.seen.set(key, now);
    const job = new AbortController(), initial = this.snap; this.job = job;
    const timeout = setTimeout(() => job.abort(), 45_000);
    this.planState = undefined; this.diagnosis = undefined; this.note = '';
    this.modelName = `${label(model.provider)}/${label(model.id)}`;
    this.payload = card(this.target.id.slice(0, 8), this.leaf, this.historyOnlyBranch ? '历史分支 · 只读' : this.phase, rows, problem, selected, this.focus);
    try {
      ctx.ui.notify(`诊断模型：${this.modelName}\n本次发送：${this.payload}`, 'info'); this.refresh();
      const result = await diagnose(ctx, model, this.payload, job.signal);
      if (this.signal.aborted || job.signal.aborted) return false;
      if (noCodeAction(this.focus)) result.action = undefined;
      this.diagnosis = result;
      if (result.action && !this.historyOnlyBranch && initial?.phase === '空闲' && this.snap?.epoch === initial.epoch && this.snap.leaf === initial.leaf && this.snap.rev === initial.rev) this.planState = initial;
      this.note = this.planState ? '有修复方案 · R 预览' : '诊断完成 · 见面板；原任务待验证';
      return true;
    } catch (e) { if (!this.signal.aborted && this.job === job) this.note = job.signal.aborted ? '诊断取消或超时；继续本地监控' : `诊断不可用：${messageOf(e)}`; return false; }
    finally { clearTimeout(timeout); if (this.job === job) this.job = undefined; this.refresh(); }
  }
  async repair(confirm: (s: string, signal: AbortSignal) => Promise<boolean>) {
    const d = this.diagnosis, s = this.planState, link = this.link;
    if (!d?.action || !s || !link || !this.snap || this.snap.phase !== '空闲' || s.rev !== this.snap.rev || s.leaf !== this.snap.leaf || this.approval) {
      this.note = '没有可执行的当前空闲分支方案；离线只读。'; this.refresh(); return;
    }
    const flow = new AbortController(); this.approval = flow; this.planState = undefined;
    let delivered = false;
    try {
      const preview: Packet = await link.request('preview', { leaf: s.leaf, rev: s.rev, action: d.action });
      if (typeof preview.preview !== 'string' || typeof preview.token !== 'string') throw Error('目标未提供完整预览。');
      if (flow.signal.aborted || this.signal.aborted) return;
      const ok = await confirm(`目标：${targetName(this.target)} · ${label(this.target.id)}\n分支：${label(s.leaf) || '根'}\n建议：${d.suggestion}\n影响／预期：${d.expected}\n验证：${d.verification}\n\n${preview.preview}`, flow.signal);
      if (!ok || flow.signal.aborted || this.signal.aborted) { this.note = '未执行；旧批准已作废。'; return; }
      delivered = true; this.note = '动作已交付；等待目标复核，不会重发'; this.refresh();
      const reply = await link.request('apply', { token: preview.token }, d.action.kind === 'compact' ? 120_000 : 8000);
      if (!this.signal.aborted && this.snap?.epoch === s.epoch) this.note = label(reply.result, 400) || '结果未知，不会重发。';
    } catch (e) { if (!this.signal.aborted) this.note = messageOf(e); }
    finally { if (!delivered && !this.signal.aborted) void link.request('discard').catch(() => {}); if (this.approval === flow) this.approval = undefined; this.refresh(); }
  }
  stop() {
    if (this.signal.aborted) return;
    if (this.periodicTimer) clearInterval(this.periodicTimer);
    this.lifetime.abort(); this.job?.abort(); this.approval?.abort(); clearInterval(this.interval); this.link?.close();
    this.diagnosis = undefined; this.planState = undefined; this.redraw = undefined; this.redrawListeners.clear(); this.ctx.ui.setStatus(statusKey, undefined);
  }
  view() {
    const rows = this.rows(), fault = rows.findLast(e => e.fault), recent = rows.at(-1), d = this.diagnosis;
    return [`连接：${this.connection}　目标：${this.phase}`, `历史分支：${label(this.leaf) || '未知'}${this.historyOnlyBranch ? ' · 只读，不是目标当前分支' : ''}　最近事件：${recent?.at ? `${seconds(recent.at)}前` : '未知'}`,
      ...(this.target.file && !this.history.available ? ['磁盘历史暂不可读。'] : []), ...(this.choices.length ? ['分支不明确，按 H 选择。'] : []), '',
      ...this.timeline().slice(-5).map(g => { const e = g.at(-1)!; return `${stamp(e.at)}  [E${e.n} · ${e.source}] ${summary(e)}${g.length > 1 ? ` ×${g.length}` : ''}`; }), '',
      `事实：${fault ? `E${fault.n} ${summary(fault)}` : '所选记录中暂未捕获错误。'}`,
      `推测：${d?.basis ?? (fault ? '仅凭错误记录不能确定根因。' : '证据不足。')}`, ...(d ? [`建议：${d.suggestion}`, `预期：${d.expected}`] : []),
      `待验证：${d?.verification ?? '没有复核原任务，不推断已恢复。'}`, ...(this.job ? [`诊断中：${this.modelName}`] : []), ...(this.note ? [excerpt(this.note)] : [])];
  }
}
