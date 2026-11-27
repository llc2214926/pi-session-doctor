import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from '@earendil-works/pi-tui';
import { excerpt, label, stamp, summary, type Evidence } from './evidence.ts';
import { targetName } from './history.ts';
import { messageOf, type Watch } from './watch.ts';

// A single scrollable reader is used for the panel, history details and the complete approval preview.
async function screen(ctx: ExtensionContext, w: Watch, title: string, lines: () => string[], keys: Record<string, string>, signal = w.signal) {
  if (!ctx.hasUI || signal.aborted) return;
  const items = Object.entries(keys);
  if (ctx.mode !== 'tui') {
    const choices = items.map(([k, v]) => `[${k.toUpperCase()}] ${v}`);
    const answer = await ctx.ui.select(`${title}\n${lines().join('\n')}`, choices, { signal });
    return items[choices.indexOf(answer ?? '')]?.[0];
  }
  return ctx.ui.custom<string | undefined>((tui, theme, kb, done) => {
    let offset = 0, max = 0, height = 1, rendered = false;
    const abort = () => finish();
    const redraw = () => tui.requestRender();
    const finish = (key?: string) => { signal.removeEventListener('abort', abort); if (w.redraw === redraw) w.redraw = undefined; done(key); };
    w.redraw = redraw; signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);
    return {
      invalidate() {},
      render(width) {
        const wrap = (s: string) => s.split('\n').flatMap(line => wrapTextWithAnsi(line || ' ', Math.max(1, width)));
        const body = lines().flatMap(wrap), footer = wrap(items.map(([k, v]) => `[${k.toUpperCase()}]${v}`).concat('[Esc]返回').join(' '));
        height = Math.max(1, Math.min(23, tui.terminal.rows - footer.length - 5)); max = Math.max(0, body.length - height); offset = Math.min(max, offset); rendered = true;
        return [theme.fg('accent', title), ...body.slice(offset, offset + height), ...(max ? [`↑↓ / PgUp PgDn　${offset + 1}–${Math.min(body.length, offset + height)} / ${body.length}`] : []), ...footer].map(s => truncateToWidth(s, width));
      },
      handleInput(data) {
        const k = data.toLowerCase();
        if (kb.matches(data, 'tui.select.cancel')) return finish();
        if (Object.hasOwn(keys, k) && (k !== 'a' || (rendered && offset === max))) return finish(k);
        if (kb.matches(data, 'tui.select.up')) offset--;
        else if (kb.matches(data, 'tui.select.down')) offset++;
        else if (matchesKey(data, 'pageUp')) offset -= height;
        else if (matchesKey(data, 'pageDown')) offset += height;
        else return;
        offset = Math.max(0, Math.min(max, offset)); redraw();
      },
    };
  });
}
export async function pickBranch(ctx: ExtensionContext, w: Watch, tips = w.choices) {
  if (!tips.length && !w.snap) return true;
  const options = tips.map(id => `${label(id)} · ${w.history.nodes.get(id)?.at || '时间未知'}`);
  const current = '跟随目标当前分支（实时）';
  const selected = await ctx.ui.select('选择要回看的历史分支', w.snap ? [current, ...options] : options, { signal: w.signal });
  if (w.signal.aborted || !selected) return false;
  if (selected === current && w.snap) { w.chooseLeaf(w.snap.leaf); return true; }
  const id = tips[options.indexOf(selected)];
  if (!id) return false;
  w.chooseLeaf(id); return true;
}
const evidenceLabel = (e: Evidence) => `[E${e.n}] ${stamp(e.at)} · ${e.source} · ${summary(e)}`;
function detail(e: Evidence) {
  return [evidenceLabel(e), `退出码：${e.exit ?? '未知'}　耗时(ms)：${e.ms ?? '未知'}　HTTP：${e.http ?? '未知'}　退避(ms)：${e.retryMs ?? '未知'}`,
    '', e.detail || '未捕获可见文本。'];
}
async function chooseEvidence(ctx: ExtensionContext, w: Watch, forSending: boolean): Promise<Evidence | undefined> {
  if (w.choices.length && !await pickBranch(ctx, w)) return;
  const groups = w.timeline().toReversed();
  const options = groups.map(g => { const e = g.at(-1)!; return `${evidenceLabel(e)}${g.length > 1 ? ` ×${g.length}` : ''}　${label(e.detail, 55)}`; });
  const branch = !forSending && (w.history.tips.size > 1 || w.historyOnlyBranch || (w.snap && w.history.tips.size && !w.history.tips.has(w.snap.leaf ?? ''))) ? '切换历史分支…' : undefined;
  if (branch) options.push(branch);
  if (!options.length) { ctx.ui.notify('所选分支暂无可见历史。', 'info'); return; }
  const picked = await ctx.ui.select(forSending ? '选择一条证据，下一步预览实际发送内容' : '会话历史 · 选择证据查看脱敏正文', options, { signal: w.signal });
  if (branch && picked === branch) { await pickBranch(ctx, w, [...w.history.tips]); return; }
  const group = groups[options.indexOf(picked ?? '')]; if (!group) return;
  if (group.length === 1) return group[0];
  const occurrences = group.map(evidenceLabel);
  const selection = await ctx.ui.select(`重复错误 ×${group.length} · 选择一次记录`, occurrences, { signal: w.signal });
  return group[occurrences.indexOf(selection ?? '')];
}
export async function historyView(ctx: ExtensionContext, w: Watch, stop: () => void) {
  while (!w.signal.aborted) {
    const e = await chooseEvidence(ctx, w, false); if (!e || w.signal.aborted) return;
    if (await screen(ctx, w, `会话历史 / ${targetName(w.target)}`, () => detail(e), { h: '继续翻看', s: '停止监控' }) === 's') { stop(); return; }
  }
}
export async function review(ctx: ExtensionContext, w: Watch, stop: () => void) {
  await w.repair(async (text, signal) => {
    if (ctx.mode !== 'tui') return ctx.hasUI && ctx.ui.confirm('批准本次修复？（仅一次，拒绝则不写入）', text, { signal });
    const key = await screen(ctx, w, '修复预览 · 读完完整差异后才可批准', () => [text], { a: '仅批准这一次', n: '拒绝', s: '停止监控' }, signal);
    if (key === 's') stop(); return key === 'a';
  });
}
async function manualDiagnosis(ctx: ExtensionContext, w: Watch) {
  const model = ctx.model, leaf = w.leaf, epoch = w.snap?.epoch;
  if (w.job || !model || w.signal.aborted) { w.note = w.job ? '诊断已在进行' : '监控端未选择模型'; w.refresh(); return; }
  const destination = `${label(model.provider)}/${label(model.id)}`;
  const options = ['仅发送结构化摘要', '选择历史摘录后预览', '输入补充片段后预览'];
  const choice = await ctx.ui.select(`诊断模型：${destination}`, options, { signal: w.signal });
  if (!choice || w.signal.aborted) return;
  let snippet: string | undefined;
  if (choice === options[1]) {
    const e = await chooseEvidence(ctx, w, true); if (!e?.detail) return;
    snippet = `[E${e.n}] ${excerpt(e.detail, 3000)}`;
  } else if (choice === options[2]) {
    snippet = excerpt(await ctx.ui.input('输入要补充的短片段（含必要文件名；下一步预览）', '', { signal: w.signal }), 3000); if (!snippet) return;
  }
  if (snippet) {
    const preview = snippet;
    const confirm = await screen(ctx, w, `发送片段给 ${destination}？`, () => [preview], { a: '随摘要发送', n: '不发送' });
    if (confirm !== 'a') return;
  }
  if (w.signal.aborted) return;
  if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id || w.snap?.epoch !== epoch || w.leaf !== leaf) {
    w.note = '分支或模型已变；未发送，请重新选择。'; w.refresh(); return;
  }
  void w.runDiagnosis(ctx, '', true, snippet).catch(() => {});
}
export async function panel(ctx: ExtensionContext, w: Watch, stop: () => void) {
  while (!w.signal.aborted) {
    const key = await screen(ctx, w, `会话医生 / ${targetName(w.target)}　${label(w.target.id.slice(0, 8))}`, () => w.view(), { h: '历史', d: '诊断', r: '预览修复', s: '停止' });
    if (!key || w.signal.aborted) return;
    if (key === 's') { stop(); return; }
    if (key === 'h') await historyView(ctx, w, stop);
    if (key === 'r') await review(ctx, w, stop);
    if (key === 'd') { if (!w.choices.length || await pickBranch(ctx, w)) await manualDiagnosis(ctx, w); }
  }
}
export function startFix(ctx: ExtensionContext, w: Watch, problem: string, stop: () => void, inPanel: () => boolean) {
  void w.runDiagnosis(ctx, problem, false).then(async done => {
    if (!done || w.signal.aborted || inPanel()) return;
    if (w.planState) await review(ctx, w, stop);
    else if (w.diagnosis) ctx.ui.notify(`诊断：${w.diagnosis.basis}\n建议：${w.diagnosis.suggestion}\n待验证：${w.diagnosis.verification}`, 'info');
  }).catch(e => { if (!w.signal.aborted) { w.note = messageOf(e); w.refresh(); } });
}
