import { basename } from 'node:path';
import { getAgentDir, VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import { label, stamp, summary as summaryOf } from './evidence.ts';
import { discover, matches, roots, targetLabel, targetName, type Target } from './history.ts';
import { privateDir, registrations } from './ipc.ts';
import { startProbe } from './probe.ts';
import { historyView, panel, pickBranch, quickDiagnosis, review, startFix, type PanelController, type PanelTab } from './ui.ts';
import { Watch, messageOf } from './watch.ts';

type Mode = 'watch' | 'status' | 'report' | 'focus' | 'diag' | 'repair' | 'branch' | 'stop' | 'fix' | 'hide' | 'show' | 'panel' | 'history';
const toolSchema = Type.Object({ action: Type.Enum(['watch', 'status', 'report', 'focus', 'diag', 'repair', 'branch', 'stop', 'fix'] as const),
  target: Type.Optional(Type.String({ description: '会话名、ID、唯一 ID 前缀或目录。' })),
  focus: Type.Optional(Type.String({ description: '诊断转向提示 (focus 动作) 或 "clear"' })),
  intervalMinutes: Type.Optional(Type.Number({ description: '每 N 分钟执行周期诊断 (diag 动作, 0 禁用, 1-120 有效)' })),
  problem: Type.Optional(Type.String({ description: '用户描述的问题摘要；不要粘贴聊天、源码或凭据。', maxLength: 240 })) });
type ToolParams = Static<typeof toolSchema>;
const usage = '用法：/s-doctor [watch [会话] | status | report | focus [提示|clear] | diag [N分钟|off] | repair | branch [ID] | stop]';
const subcommands = [
  { value: 'watch', label: 'watch', description: '观察本机会话并打开浮窗' },
  { value: 'status', label: 'status', description: '获取机器友好状态' },
  { value: 'report', label: 'report', description: '获取完整证据报告' },
  { value: 'focus', label: 'focus', description: '设定诊断方向转向' },
  { value: 'diag', label: 'diag', description: '立即或周期执行诊断' },
  { value: 'repair', label: 'repair', description: '预览并批准修复方案' },
  { value: 'branch', label: 'branch', description: '切换历史分支' },
  { value: 'stop', label: 'stop', description: '停止监控' },
];
const aliases: Record<string, Mode> = { s: 'status', rpt: 'report', d: 'diag', r: 'repair', b: 'branch', h: 'history', p: 'panel' };
const same = (a: Target, b: Target) => a.id === b.id && a.instance === b.instance && a.file === b.file;
export default function (pi: ExtensionAPI) {
  const version = /^([1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(VERSION);
  if (!version || version[0] !== VERSION || (version[1] === '1' && Number(version[2]) < 8)) {
    throw new Error('pi-session-doctor requires Pi >=1.8.0 (stable)');
  }

  let dir: string | undefined, closeProbe: (() => void) | undefined, current: Watch | undefined;
  let selection: AbortController | undefined, openPanel: Watch | undefined, panelCtrl: PanelController | undefined;
  function closeFloating() { panelCtrl?.close(); panelCtrl = undefined; openPanel = undefined; }
  function stop() { selection?.abort(); selection = undefined; closeFloating(); current?.stop(); current = undefined; }
  function openFloating(ctx: ExtensionContext, w: Watch, tab: PanelTab = 'overview', focus = false) {
    if (!ctx.hasUI || ctx.mode !== 'tui' || w.signal.aborted) return;
    if (openPanel === w && panelCtrl) {
      panelCtrl.setTab(tab);
      panelCtrl.setHidden(false);
      if (focus) panelCtrl.focus();
      return;
    }
    if (openPanel && openPanel !== w) closeFloating();
    openPanel = w;
    const stopThis = () => { if (current === w) stop(); };
    void panel(ctx, w, stopThis, {
      initialTab: tab,
      onController: ctrl => {
        if (current === w && openPanel === w) {
          panelCtrl = ctrl;
          if (focus) ctrl.focus();
        } else ctrl.close();
      },
    }).finally(() => { if (openPanel === w) { openPanel = undefined; panelCtrl = undefined; } });
  }
  async function withHiddenFloating<T>(w: Watch, fn: () => Promise<T>) {
    const ctrl = openPanel === w ? panelCtrl : undefined;
    const wasHidden = ctrl?.isHidden() ?? true;
    if (ctrl && !wasHidden) ctrl.setHidden(true);
    try { return await fn(); }
    finally { if (ctrl && !wasHidden && current === w) ctrl.setHidden(false); }
  }
  pi.on('session_start', async (_, ctx) => {
    closeProbe?.(); closeProbe = undefined;
    try { dir = privateDir(getAgentDir()); closeProbe = await startProbe(pi, ctx, dir); }
    catch { if (ctx.hasUI) ctx.ui.notify('会话医生的本机探针未启动；仍可浏览磁盘历史。', 'warning'); }
  });
  pi.on('session_shutdown', () => { stop(); closeProbe?.(); closeProbe = undefined; dir = undefined; });

  async function route(ctx: ExtensionContext, mode: Mode, query = '', problem = '', forcePicker = false, caller?: AbortSignal, toolParams?: ToolParams) {
    if (mode === 'stop') { stop(); return '监控已停止；目标会话未中断。'; }
    if (mode === 'hide') {
      if (!panelCtrl) return '诊断浮窗当前未打开。';
      panelCtrl.setHidden(true);
      return '诊断浮窗已收起；状态栏继续观察（执行 /s-doctor show 重新打开）。';
    }
    // New commands
    if (mode === 'status') {
        if (!current) return '当前未监控任何会话。可执行 /s-doctor [目标] 开始观察。';
        return current.statusCard();
    }
    if (mode === 'report') {
        if (!current) return '当前未监控任何会话。';
        return current.reportText();
    }
    if (mode === 'focus') {
        if (!current) return '当前未监控任何会话。';
        const focusQuery = toolParams?.focus ?? query;
        if (!focusQuery || focusQuery.toLowerCase() === 'clear') { current.clearFocus(); return '✓ 诊断方向已清除'; }
        current.setFocus(focusQuery);
        return `✓ 诊断方向已设定（sticky · 影响后续每次诊断）：${current.focus}`;
    }
    if (mode === 'diag') {
        if (!current) return '当前未监控任何会话。';
        const interval = toolParams?.intervalMinutes ?? 0;
        if (interval > 0) {
            current.setPeriodic(interval, cardText => pi.sendMessage({ customType: 'session-doctor', content: cardText, display: true }, { triggerTurn: false }));
            return `✓ 周期诊断已开启（每 ${interval} 分钟）· 同故障冷却 15 分钟 · 结果将主动汇报`;
        }
        if (query.match(/(?:off|stop|clear|关闭)/i)) {
            current.setPeriodic(0);
            return '✓ 周期诊断已关闭';
        }
        const success = await current.runDiagnosis(ctx, problem, true);
        return success ? current.diagnosisCard() : (current.note || '诊断失败。');
    }
    selection?.abort(); const flow = new AbortController(); selection = flow;
    const signal = caller ? AbortSignal.any([caller, flow.signal]) : flow.signal;
    try {
      const q = query.trim();
      if (q || forcePicker || !current) {
        if (!q && !forcePicker && !current && (mode === 'repair' || mode === 'branch')) {
          return '当前没有监控中的会话；请先执行 /s-doctor watch。';
        }
        const ownId = ctx.sessionManager.getSessionId();
        const probes = (dir ? registrations(dir) : []).filter(t => t.id !== ownId).sort((a, b) => b.activity - a.activity);
        let found: Target[], exact = false;
        if (q) {
          const allowed = roots(getAgentDir(), ctx.sessionManager.getSessionDir());
          found = matches(await discover(allowed, probes, ownId, signal), q);
          if (!found.length) return '没找到匹配的其他会话。';
          exact = found.length === 1 && (found[0].id.toLowerCase().startsWith(q.toLowerCase()) ||
            [found[0].name, found[0].cwd, basename(found[0].cwd)].some(v => v.toLowerCase() === q.toLowerCase()));
        } else {
          // 无查询词时只列本机正在运行的 Pi 实例，避免把磁盘历史全塞进列表。
          found = probes;
          if (!found.length) return '当前没有其他正在运行的 Pi 会话。';
        }
        let t = found[0];
        if (!exact) {
          const options = found.map((c, i) => `${i + 1}. ${targetLabel(c, found)}`);
          if (!ctx.hasUI) return `请选择会话（用完整 ID 再试）：\n${options.slice(0, 100).join('\n')}`;
          const answer = await ctx.ui.select((mode as string) === 'fix' || (mode as string) === 'diag' ? '选择要诊断的会话' : '选择要观察的会话', options, { signal });
          signal.throwIfAborted();
          const i = options.indexOf(answer ?? ''); if (i < 0) return '已取消选择。'; t = found[i];
        }
        signal.throwIfAborted();
        const prior = current;
        const reconnect = prior && same(prior.target, t) && t.instance && !prior.snap;
        if (!prior || !same(prior.target, t) || reconnect) {
          if (prior && !same(prior.target, t)) {
            const ok = ctx.hasUI && await ctx.ui.confirm('更换监控目标？', `先停止观察 ${targetName(prior.target)}，再连接 ${targetName(t)}。不会中断任何目标任务。`, { signal });
            signal.throwIfAborted(); if (!ok) return '仍在观察原会话。';
          }
          signal.throwIfAborted(); closeFloating(); prior?.stop();
          const w = new Watch(t, ctx); current = w;
          try { await w.start(dir); } catch (e) { if (current === w) { w.stop(); current = undefined; } throw e; }
        }
      }
      signal.throwIfAborted(); const w = current!;
      if (mode === 'branch') {
        if (!ctx.hasUI) return '请在交互终端选择历史分支。';
        const tips = w.choices.length ? w.choices : [...w.history.tips];
        await withHiddenFloating(w, () => pickBranch(ctx, w, tips));
        return `医生 · ${targetName(w.target)} · ${w.phase}`;
      }
      if (w.choices.length && (!ctx.hasUI || !await withHiddenFloating(w, () => pickBranch(ctx, w)))) return '分支未选定；可在浮窗按 B 选择。';
      signal.throwIfAborted(); w.signal.throwIfAborted();
      const stopThis = () => { if (current === w) stop(); };
      if (mode === 'repair') {
        if (!ctx.hasUI) return '请在可预览摘要与修复的交互终端使用 repair。';
        await withHiddenFloating(w, () => review(ctx, w, stopThis));
        if (current !== w) return '监控已停止。';
        return `医生 · ${targetName(w.target)} · ${w.phase}${w.note ? ` · ${w.note}` : ''}`;
      }
      if ((mode as string) === 'diag') {
        if (!ctx.hasUI) return '请在交互终端查看诊断。';
        if (ctx.mode === 'tui') openFloating(ctx, w, 'diagnosis', false);
        quickDiagnosis(ctx, w);
      } else if (mode === 'fix') {
        if (!ctx.hasUI) return '请在可预览摘要与修复的交互终端使用 fix。';
        if (ctx.mode === 'tui') openFloating(ctx, w, 'diagnosis', false);
        startFix(
          ctx,
          w,
          problem,
          stopThis,
          () => openPanel === w || (selection !== undefined && selection !== flow),
          () => { if (openPanel === w && panelCtrl) { panelCtrl.setTab('diagnosis'); panelCtrl.setHidden(false); } },
        );
      } else if (ctx.mode === 'tui') {
        const tab: PanelTab = mode === 'history' ? 'timeline' : 'overview';
        const alreadyVisible = openPanel === w && panelCtrl && !panelCtrl.isHidden();
        const shouldFocus = (mode as string) === 'focus' || (mode === 'panel' && !caller && alreadyVisible && !panelCtrl!.isFocused());
        openFloating(ctx, w, tab, Boolean(shouldFocus));
      } else if (mode === 'history' || mode === 'panel') {
        if (!ctx.hasUI) return '历史与面板需要交互终端。';
        if (openPanel) return '医生面板已打开。';
        openPanel = w;
        try { if (mode === 'history') await historyView(ctx, w, stopThis); else await panel(ctx, w, stopThis); }
        finally { if (openPanel === w) openPanel = undefined; }
      }
      if (current !== w) return '监控已停止。';
      const diagnosisStatus = w.job ? '正在诊断' : w.note;
      const summary = `医生 · ${targetName(w.target)} · ${w.phase}${['fix', 'diag'].includes(mode) ? ` · ${diagnosisStatus}` : ''}`;
      if (!caller) return summary;
      const recent = w.timeline().slice(-5).map(g => {
        const e = g.at(-1)!;
        const body = e.detail ? `\n  ${label(e.detail, 240)}` : '';
        return `${stamp(e.at)} [E${e.n} · ${e.source}] ${summaryOf(e)}${g.length > 1 ? ` ×${g.length}` : ''}${body}`;
      });
      return recent.length ? `${summary}\n${recent.join('\n')}` : summary;
    } catch (e) { return signal.aborted ? '操作已取消。' : messageOf(e); }
    finally { if (selection === flow) selection = undefined; }
  }
  pi.registerCommand('s-doctor', {
    description: '在此终端以非阻塞浮窗观察、诊断另一个本机会话。' + usage,
    getArgumentCompletions(prefix) {
      const trimmed = prefix.trimStart();
      if (trimmed.includes(' ')) return null;
      const matchesList = subcommands.filter(item => item.value.startsWith(trimmed.toLowerCase()));
      return matchesList.length ? matchesList : null;
    },
    handler: async (args, ctx) => {
      const parsed = args.trim().match(/^([a-z]+)(?:\s+([\s\S]*))?$/i);
      const rawCmd = parsed?.[1]?.toLowerCase() ?? '';
      const resolved = aliases[rawCmd] ?? rawCmd;
      const validModes = new Set<string>(['watch', 'fix', 'stop', 'panel', 'history', 'diag', 'repair', 'show', 'hide', 'focus', 'branch']);
      const noArgModes = new Set<string>(['stop', 'diag', 'history', 'repair', 'show', 'hide', 'focus', 'branch']);
      if (args.trim() && (!parsed || !validModes.has(resolved) || (noArgModes.has(resolved) && parsed[2]))) {
        ctx.ui.notify(usage, 'warning');
        return;
      }
      const mode = (args.trim() ? resolved : 'panel') as Mode, query = parsed?.[2]?.trim() ?? '';
      const result = await route(ctx, mode, query, '', !query && (mode === 'watch' || mode === 'fix'));
      if (!result.startsWith('医生 ·') && !['监控已停止。', '操作已取消。'].includes(result)) ctx.ui.notify(result, 'info');
    },
  });
  pi.registerTool({
    name: 'session_doctor', label: '会话医生', exposure: 'model-only',
    description: '在当前终端观察另一个本机 Pi 会话、浏览历史、请求诊断或停止观察。不会中断目标；无权代用户批准修复。',
    promptSnippet: 'Observe, diagnose, or show the visible history of one other local Pi session',
    promptGuidelines: ['用户要求盯着、诊断、修复另一个 Pi 会话、查看其历史或停止监控时用 session_doctor；不要自行搜索聊天文件或重放任务。'],
    parameters: toolSchema,
    async execute(_id, p: ToolParams, signal, _update, ctx) {
      const text = await route(ctx, p.action, p.target, p.problem, false, signal, p);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
}
