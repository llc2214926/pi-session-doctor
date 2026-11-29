import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { actionOf, type Action } from './diagnosis.ts';
import { classify, errorFact, excerpt, label, object, projectEntry, toolEnd, toolStart, type Fact } from './evidence.ts';
import { announce, privateSocket, receive, send, socketPath, type Packet } from './ipc.ts';
import { applyFile, prepareFile } from './repair.ts';

export type Phase = '空闲' | '运行中' | '等待用户确认' | '限流等待' | '压缩中';
export interface Snapshot { id: string; instance: string; leaf: string | null; epoch: number; rev: number; phase: Phase; since: number; outcome: string; tool?: string; toolSince?: number }
export function snapshotOf(v: unknown): v is Snapshot {
  return object(v) && typeof v.id === 'string' && typeof v.instance === 'string' && (v.leaf === null || typeof v.leaf === 'string') &&
    Number.isSafeInteger(v.epoch) && Number.isSafeInteger(v.rev) && Number.isFinite(v.since) && typeof v.outcome === 'string' &&
    (v.tool === undefined || typeof v.tool === 'string') && (v.toolSince === undefined || Number.isFinite(v.toolSince)) &&
    ['空闲', '运行中', '等待用户确认', '限流等待', '压缩中'].includes(String(v.phase));
}
const runtimeError = (e: unknown) => e instanceof Error && !('code' in e) ? label(e.message, 250) : '文件或运行环境不可用；未能完成操作。';
export async function startProbe(pi: ExtensionAPI, ctx: ExtensionContext, dir: string) {
  const sm = ctx.sessionManager, id = sm.getSessionId(), instance = randomBytes(12).toString('hex'), path = socketPath(dir, instance);
  const clients = new Set<Socket>(), subs = new Map<Socket, () => void>(), off: (() => void)[] = [];
  const activeTools = new Map<string, { name: string; since: number }>();
  let active = true, running = !ctx.isIdle(), waiting = false, compacting = false, rate = false, overflow = false;
  let outcome = '', since = Date.now(), epoch = 0, rev = 0, serial = 0;
  const state = (): Snapshot => {
    let phase: Phase = '空闲';
    if (waiting) phase = '等待用户确认';
    else if (compacting) phase = '压缩中';
    else if (rate) phase = '限流等待';
    else if (running || activeTools.size > 0 || !ctx.isIdle() || ctx.hasPendingMessages()) phase = '运行中';
    let currentTool: { name: string; since: number } | undefined;
    for (const item of activeTools.values()) currentTool = item;
    const snap: Snapshot = { id, instance, leaf: sm.getLeafId(), epoch, rev, outcome, since, phase };
    if (phase === '运行中' && currentTool) { snap.tool = currentTool.name; snap.toolSince = currentTool.since; }
    return snap;
  };
  const push = (fact?: Fact) => { if (subs.size) { const snap = state(); for (const s of subs.keys()) send(s, { t: 'state', state: snap, fact }); } };
  const event = (fact: string): Fact => ({ fact, at: Date.now(), key: `live:${instance}:${++serial}` });
  const changed = (fact: string) => { rev++; since = Date.now(); push(event(fact)); };
  const register = () => {
    const file = sm.getSessionFile(); let canonical = file;
    if (file) { try { canonical = realpathSync(file); } catch { /* Pi may not have saved the first entry yet. */ } }
    announce(dir, { id, instance, cwd: ctx.cwd, file: canonical, name: label(sm.getSessionName()), activity: Date.now() });
  };
  const overflowOnBranch = () => {
    if (overflow) return true;
    const last = sm.getBranch().findLast(e => e.type === 'compaction' || (e.type === 'message' && e.message.role === 'assistant'));
    return last?.type === 'message' && last.message.role === 'assistant' && last.message.stopReason === 'error' && classify(last.message.errorMessage ?? '') === 'context';
  };
  const server = createServer(socket => {
    clients.add(socket); socket.setTimeout(5000, () => socket.destroy());
    let pending: { token: string; action: Action; version?: string; rev: number; leaf: string | null; expires: number } | undefined;
    let timer: NodeJS.Timeout | undefined, replay: NodeJS.Immediate | undefined, lastLeaf: string | null | undefined, replayEpoch = -1;
    let memory = false;
    // Replay only the selected branch when the observer has no local file. Never persist a copy.
    function syncMemory() {
      if (!memory || replay || (lastLeaf === sm.getLeafId() && replayEpoch === epoch)) return;
      const entries = sm.getBranch(), last = replayEpoch === epoch ? entries.findLastIndex(e => e.id === lastLeaf) : -1;
      const branch = epoch; lastLeaf = sm.getLeafId(); replayEpoch = epoch; let i = last + 1;
      function batch() {
        replay = undefined; if (!active || socket.destroyed || branch !== epoch) return;
        for (const end = Math.min(i + 20, entries.length); i < end; i++) {
          for (const fact of projectEntry({ ...entries[i] })) send(socket, { t: 'memory', epoch: branch, fact });
        }
        if (i < entries.length) replay = setImmediate(batch); else send(socket, { t: 'replayed', epoch: branch });
      }
      batch();
    }
    const guard = (leaf: unknown, revision: unknown) => {
      if (!active || socket.destroyed || !subs.has(socket) || sm.getSessionId() !== id || sm.getLeafId() !== leaf || rev !== revision || state().phase !== '空闲') throw Error('实例、分支或空闲状态已变，批准失效。');
    };
    async function handle(p: Packet) {
      if (!subs.has(socket)) {
        if (p.t !== 'subscribe' || p.id !== id || p.instance !== instance) return socket.destroy();
        memory = !sm.getSessionFile() || p.memory === true;
        socket.setTimeout(0); subs.set(socket, syncMemory); send(socket, { t: 'state', state: state() }); syncMemory();
        timer = setInterval(() => { send(socket, { t: 'state', state: state() }); syncMemory(); }, 2000).unref(); return;
      }
      if (typeof p.req !== 'string' || p.req.length > 80) return socket.destroy();
      const reply = (fields: Packet) => send(socket, { t: 'reply', req: p.req, ...fields });
      try {
        if (p.t === 'discard') { pending = undefined; return reply({}); }
        if (p.t === 'preview') {
          pending = undefined; guard(p.leaf, p.rev);
          const a = actionOf(p.action); if (!a) throw Error('不支持此动作。');
          if (a.kind === 'compact' && !overflowOnBranch()) throw Error('当前分支没有可核对的上下文超限证据。');
          const f = a.kind === 'replace' ? prepareFile(ctx.cwd, a) : undefined;
          pending = { token: randomUUID(), action: a, version: f?.version, rev, leaf: sm.getLeafId(), expires: Date.now() + 120_000 };
          return reply({ token: pending.token, preview: f?.diff ?? '压缩当前分支一次：使用目标端的原生压缩；不重放任务。' });
        }
        if (p.t !== 'apply') throw Error('未知操作。');
        const ticket = pending; pending = undefined;
        if (!ticket || ticket.token !== p.token || Date.now() > ticket.expires) throw Error('批准已失效。');
        const check = () => guard(ticket.leaf, ticket.rev);
        check();
        if (ticket.action.kind === 'replace') return reply({ result: await applyFile(ctx.cwd, ticket.action, ticket.version!, check) });
        if (!overflowOnBranch()) throw Error('上下文超限证据已过时。');
        compacting = true; changed('已交付原生压缩');
        try {
          ctx.compact({ onComplete: () => { compacting = false; reply({ result: '动作已应用 · 目标报告压缩完成。原任务待验证。' }); },
            onError: e => { compacting = false; reply({ result: `目标报告压缩失败：${excerpt(e.message, 200)}。原任务待验证。` }); } });
        } catch (e) { compacting = false; throw e; }
      } catch (e) { reply({ error: runtimeError(e) }); }
    }
    receive(socket, p => { void handle(p).catch(() => socket.destroy()); });
    socket.once('close', () => { clearInterval(timer); clearImmediate(replay); pending = undefined; subs.delete(socket); clients.delete(socket); });
  });
  const close = () => {
    if (!active) return; active = false;
    for (const f of off) f(); for (const s of clients) s.destroy(); subs.clear(); server.close();
    try { unlinkSync(join(dir, `${instance}.json`)); } catch { /* already gone */ }
  };
  try {
    await new Promise<void>((ok, fail) => { server.once('error', fail); server.listen(path, () => { server.off('error', fail); ok(); }); });
    server.on('error', close); server.unref(); privateSocket(path); register();
  } catch (e) { close(); throw e; }
  off.push(
    pi.on('session_info_changed', () => register()),
    pi.on('agent_start', () => { activeTools.clear(); running = true; rate = false; outcome = ''; changed('运行开始'); }),
    pi.on('agent_settled', e => { activeTools.clear(); running = false; rate = false; if (e.aborted) outcome = '已取消'; changed(`最终空闲${outcome ? ` · ${outcome}` : ''}`); register(); }),
    pi.on('ui_prompt_start', () => { waiting = true; changed('等待用户确认'); }),
    pi.on('ui_prompt_end', () => { waiting = false; changed('确认等待结束'); }),
    pi.on('tool_execution_start', e => {
      const now = Date.now();
      activeTools.set(e.toolCallId, { name: label(e.toolName, 40) || '未知', since: now });
      if (subs.size) push(toolStart(e.toolCallId, now, e.toolName, e.args));
    }),
    pi.on('tool_execution_end', e => {
      const now = Date.now();
      activeTools.delete(e.toolCallId);
      if (subs.size) push(toolEnd(e.toolCallId, now, e.toolName, e.result, e.isError, e.durationMs));
    }),
    pi.on('turn_end', e => {
      if (e.outcome === 'error') outcome = '上一轮失败';
      else if (e.outcome === 'aborted') outcome = '已取消';
      else outcome = '';
      overflow = e.message.role === 'assistant' && e.message.stopReason === 'error' && classify(e.message.errorMessage ?? '') === 'context';
      if (subs.size) { for (const f of projectEntry({ type: 'message', id: e.messageEntryId, timestamp: new Date().toISOString(), message: e.message })) push(f); for (const sync of subs.values()) sync(); }
    }),
    pi.on('session_before_compact', () => { compacting = true; changed('开始压缩'); }),
    pi.on('session_compact', e => { compacting = false; overflow = false; rev++; since = Date.now(); push({ ...event('已记录压缩完成'), key: `entry:${e.compactionEntry.id}` }); }),
    pi.on('session_compact_failed', e => { compacting = false; overflow = !e.aborted && (e.reason === 'overflow' || overflow); rev++; since = Date.now(); const f = event(e.aborted ? '压缩已取消' : '压缩失败'); push(e.aborted ? f : errorFact(f.key, f.at, f.fact, excerpt(e.errorMessage), e.reason === 'overflow' ? 'context' : 'unknown')); }),
    pi.on('session_tree', () => { epoch++; overflow = false; outcome = ''; changed('切换分支'); for (const sync of subs.values()) sync(); }),
    pi.on('model_select', e => { const leaf = sm.getLeafEntry(); if (subs.size) push({ ...event(`切换模型 ${label(e.model.provider)}/${label(e.model.id)}`), ...(leaf?.type === 'model_change' ? { key: `entry:${leaf.id}` } : {}) }); }),
    pi.on('after_provider_response', e => {
      if (e.status < 400 && !rate) return;
      rate = e.status === 429; rev++; since = Date.now();
      if (!subs.size) return;
      const raw = e.headers['retry-after'];
      let delay = NaN;
      if (raw) delay = /^\d+(\.\d+)?$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
      let fault: Fact['fault'];
      if (rate) fault = 'rate';
      else if (e.status === 401 || e.status === 403) fault = 'auth';
      else if (e.status >= 400) fault = 'unknown';
      push({ ...event('传输响应'), http: e.status, retryMs: Number.isFinite(delay) ? Math.max(0, Math.round(delay)) : undefined, fault });
    }),
  );
  return close;
}
