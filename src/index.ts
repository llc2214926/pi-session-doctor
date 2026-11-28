import { basename } from 'node:path';
import { getAgentDir, VERSION, type ExtensionAPI, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type, type Static } from 'typebox';
import { label, stamp, summary as summaryOf } from './evidence.ts';
import { discover, matches, roots, targetLabel, targetName, type Target } from './history.ts';
import { privateDir, registrations } from './ipc.ts';
import { startProbe } from './probe.ts';
import { historyView, panel, pickBranch, startFix } from './ui.ts';
import { Watch, messageOf } from './watch.ts';

type Mode = 'watch' | 'fix' | 'stop' | 'panel' | 'history';
const toolSchema = Type.Object({ action: Type.Enum(['watch', 'fix', 'history', 'panel', 'stop'] as const),
  target: Type.Optional(Type.String({ description: '会话名、ID、唯一 ID 前缀或目录。上下文中明确指当前监控目标可省略。' })),
  problem: Type.Optional(Type.String({ description: '用户描述的问题摘要；不要粘贴聊天、源码或凭据。', maxLength: 240 })) });
type ToolParams = Static<typeof toolSchema>;
const usage = '用法：/s-doctor [watch [会话] | fix [会话] | stop]';
const same = (a: Target, b: Target) => a.id === b.id && a.instance === b.instance && a.file === b.file;
export default function (pi: ExtensionAPI) {
  const version = /^([1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(VERSION);
  if (!version || version[0] !== VERSION || (version[1] === '1' && Number(version[2]) < 7)) {
    throw new Error('pi-session-doctor requires Pi >=1.7.0 (stable)');
  }

  let dir: string | undefined, closeProbe: (() => void) | undefined, current: Watch | undefined;
  let selection: AbortController | undefined, openPanel: Watch | undefined;
  function stop() { selection?.abort(); selection = undefined; current?.stop(); current = undefined; }
  pi.on('session_start', async (_, ctx) => {
    closeProbe?.(); closeProbe = undefined;
    try { dir = privateDir(getAgentDir()); closeProbe = await startProbe(pi, ctx, dir); }
    catch { if (ctx.hasUI) ctx.ui.notify('会话医生的本机探针未启动；仍可浏览磁盘历史。', 'warning'); }
  });
  pi.on('session_shutdown', () => { stop(); closeProbe?.(); closeProbe = undefined; dir = undefined; });

  async function route(ctx: ExtensionContext, mode: Mode, query = '', problem = '', forcePicker = false, caller?: AbortSignal) {
    if (mode === 'stop') { stop(); return '监控已停止；目标会话未中断。'; }
    selection?.abort(); const flow = new AbortController(); selection = flow;
    const signal = caller ? AbortSignal.any([caller, flow.signal]) : flow.signal;
    try {
      const q = query.trim();
      if (q || forcePicker || !current) {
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
          const answer = await ctx.ui.select(mode === 'fix' ? '选择要诊断的会话' : '选择要观察的会话', options, { signal });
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
          signal.throwIfAborted(); prior?.stop();
          const w = new Watch(t, ctx); current = w;
          try { await w.start(dir); } catch (e) { if (current === w) { w.stop(); current = undefined; } throw e; }
        }
      }
      signal.throwIfAborted(); const w = current!;
      if (w.choices.length && (!ctx.hasUI || !await pickBranch(ctx, w))) return '分支未选定；可在面板按 H 选择。';
      signal.throwIfAborted(); w.signal.throwIfAborted();
      const stopThis = () => { if (current === w) stop(); };
      if (mode === 'fix') {
        if (!ctx.hasUI) return '请在可预览摘要与修复的交互终端使用 fix。';
        startFix(ctx, w, problem, stopThis, () => openPanel === w || (selection !== undefined && selection !== flow));
      }
      if (mode === 'history' || mode === 'panel') {
        if (!ctx.hasUI) return '历史与面板需要交互终端。';
        if (openPanel) return '医生面板已打开。';
        openPanel = w;
        try { if (mode === 'history') await historyView(ctx, w, stopThis); else await panel(ctx, w, stopThis); }
        finally { if (openPanel === w) openPanel = undefined; }
      }
      if (current !== w) return '监控已停止。';
      const diagnosisStatus = w.job ? '正在诊断' : w.note;
      const summary = `医生 · ${targetName(w.target)} · ${w.phase}${mode === 'fix' ? ` · ${diagnosisStatus}` : ''}`;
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
    description: '在此终端观察、诊断另一个本机会话。' + usage,
    handler: async (args, ctx) => {
      const parsed = args.trim().match(/^(watch|fix|stop)(?:\s+([\s\S]*))?$/);
      if (args.trim() && (!parsed || (parsed[1] === 'stop' && parsed[2]))) { ctx.ui.notify(usage, 'warning'); return; }
      const mode = (parsed?.[1] ?? 'panel') as Mode, query = parsed?.[2]?.trim() ?? '';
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
      const text = await route(ctx, p.action, p.target, p.problem, false, signal);
      return { content: [{ type: 'text', text }], details: undefined };
    },
  });
}
