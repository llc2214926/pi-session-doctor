import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import {
  decodeKittyPrintable,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type OverlayHandle,
  type TuiMouseEvent,
} from '@earendil-works/pi-tui';
import { excerpt, label, stamp, summary, type Evidence } from './evidence.ts';
import { targetName } from './history.ts';
import { messageOf, type Watch } from './watch.ts';

export type PanelTab = 'overview' | 'timeline' | 'diagnosis' | 'repair';
export interface PanelController {
  setTab(tab: PanelTab): void;
  setHidden(hidden: boolean): void;
  isHidden(): boolean;
  focus(): void;
  unfocus(): void;
  isFocused(): boolean;
  close(): void;
}
type ThemeLike = { fg(color: any, text: string): string };
type Hitbox = { row: number; start: number; end: number; action: () => void };
type Segment = { text: string; action?: () => void };

function keyChar(data: string) {
  return (decodeKittyPrintable(data) ?? data).toLowerCase();
}
function boxPainter(theme: ThemeLike, width: number, focused: boolean, hitboxes: Hitbox[], out: string[]) {
  const borderColor = focused ? 'accent' : 'border';
  const b = (s: string) => theme.fg(borderColor, s);
  const innerW = Math.max(1, width - 2);
  let row = 0;
  const pushHitboxes = (segments: Segment[], startCol: number, maxCol: number) => {
    let col = startCol;
    for (const seg of segments) {
      const w = visibleWidth(seg.text);
      if (seg.action && col < maxCol && w > 0) {
        hitboxes.push({ row, start: col, end: Math.min(maxCol, col + w), action: seg.action });
      }
      col += w;
    }
  };
  return {
    innerW,
    top(title: string, right: Segment[] = []) {
      if (width < 6) {
        out.push(truncateToWidth(title, width));
        row++;
        return;
      }
      const rightText = right.map(s => s.text).join('');
      const rightW = visibleWidth(rightText);
      const titleW = Math.max(0, innerW - rightW - (rightW ? 1 : 0));
      const left = truncateToWidth(title, titleW, '…');
      const leftW = visibleWidth(left);
      const fill = Math.max(0, innerW - leftW - rightW);
      pushHitboxes(right, 1 + leftW + fill, 1 + innerW);
      out.push(truncateToWidth(b('╭') + left + b('─'.repeat(fill)) + rightText + b('╮'), width));
      row++;
    },
    sep() {
      out.push(width < 6 ? b('─'.repeat(width)) : b(`├${'─'.repeat(innerW)}┤`));
      row++;
    },
    bottom() {
      out.push(width < 6 ? b('─'.repeat(width)) : b(`╰${'─'.repeat(innerW)}╯`));
      row++;
    },
    line(segments: Segment[], rowAction?: () => void) {
      if (width < 6) {
        out.push(truncateToWidth(segments.map(s => s.text).join(''), width));
        if (rowAction) hitboxes.push({ row, start: 0, end: width, action: rowAction });
        row++;
        return;
      }
      pushHitboxes(segments, 1, 1 + innerW);
      if (rowAction) hitboxes.push({ row, start: 1, end: 1 + innerW, action: rowAction });
      out.push(truncateToWidth(b('│') + truncateToWidth(segments.map(s => s.text).join(''), innerW, '…', true) + b('│'), width));
      row++;
    },
  };
}
function hit(hitboxes: Hitbox[], event: TuiMouseEvent) {
  if (event.type !== 'click' || event.button !== 'left') return undefined;
  for (let i = hitboxes.length - 1; i >= 0; i--) {
    const h = hitboxes[i];
    if (h.row === event.y && event.x >= h.start && event.x < h.end) {
      h.action();
      return { handled: true as const };
    }
  }
  return undefined;
}

// A centered modal reader is used for complete diff approval and excerpt confirmation.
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
    let hitboxes: Hitbox[] = [];
    const redraw = () => tui.requestRender();
    const offRedraw = w.onRedraw(redraw);
    const abort = () => finish();
    const finish = (key?: string) => { signal.removeEventListener('abort', abort); offRedraw(); done(key); };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) queueMicrotask(abort);
    return {
      invalidate() {},
      render(width) {
        hitboxes = [];
        const out: string[] = [];
        const box = boxPainter(theme, width, true, hitboxes, out);
        const wrap = (s: string) => s.split('\n').flatMap(line => wrapTextWithAnsi(line || ' ', box.innerW));
        const body = lines().flatMap(wrap);
        height = Math.max(1, Math.min(24, tui.terminal.rows - 8));
        max = Math.max(0, body.length - height);
        offset = Math.min(max, offset);
        rendered = true;
        box.top(` ${theme.fg('accent', title)} `);
        for (let i = 0; i < height; i++) {
          const line = body[offset + i] ?? '';
          box.line([{ text: line }]);
        }
        if (max > 0) {
          box.line([{ text: theme.fg('dim', `↑↓ / PgUp PgDn / 滚轮　${offset + 1}–${Math.min(body.length, offset + height)} / ${body.length}`) }]);
        }
        box.sep();
        const buttons: Segment[] = [];
        items.forEach(([k, v], i) => {
          if (i > 0) buttons.push({ text: ' ' });
          const blocked = k === 'a' && (!rendered || offset !== max);
          buttons.push({
            text: theme.fg(blocked ? 'dim' : k === 'a' ? 'success' : k === 's' ? 'error' : 'accent', `[${k.toUpperCase()}${v}]`),
            action: () => { if (!blocked) finish(k); },
          });
        });
        buttons.push({ text: ' ' }, { text: theme.fg('dim', '[Esc返回]'), action: () => finish() });
        box.line(buttons);
        box.bottom();
        return out.map(s => truncateToWidth(s, width));
      },
      handleMouse(event) {
        if (event.type === 'wheel') {
          offset = Math.max(0, Math.min(max, offset + (event.wheelDelta ?? 0)));
          redraw();
          return { handled: true };
        }
        return hit(hitboxes, event);
      },
      handleInput(data) {
        const k = keyChar(data);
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
  }, { overlay: true, overlayOptions: { anchor: 'center', width: '78%', minWidth: 36, maxHeight: '84%', margin: 1 } });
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
async function sendExcerptDiagnosis(ctx: ExtensionContext, w: Watch, snippet: string) {
  const model = ctx.model, leaf = w.leaf, epoch = w.snap?.epoch;
  if (w.job || !model || w.signal.aborted) { w.note = w.job ? '诊断已在进行' : '监控端未选择模型'; w.refresh(); return; }
  const destination = `${label(model.provider)}/${label(model.id)}`;
  const confirm = await screen(ctx, w, `发送片段给 ${destination}？`, () => [snippet], { a: '随摘要发送', n: '不发送' });
  if (confirm !== 'a' || w.signal.aborted) return;
  if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id || w.snap?.epoch !== epoch || w.leaf !== leaf) {
    w.note = '分支或模型已变；未发送，请重新选择。'; w.refresh(); return;
  }
  void w.runDiagnosis(ctx, '', true, snippet).catch(() => {});
}
export function quickDiagnosis(ctx: ExtensionContext, w: Watch) {
  if (w.job || !ctx.model || w.signal.aborted) { w.note = w.job ? '诊断已在进行' : '监控端未选择模型'; w.refresh(); return; }
  if (w.choices.length) { w.note = '请先选择历史分支（按 B）'; w.refresh(); return; }
  void w.runDiagnosis(ctx, '', true).catch(() => {});
}
async function manualDiagnosis(ctx: ExtensionContext, w: Watch, mode: 'menu' | 'excerpt' = 'menu') {
  const model = ctx.model, leaf = w.leaf, epoch = w.snap?.epoch;
  if (w.job || !model || w.signal.aborted) { w.note = w.job ? '诊断已在进行' : '监控端未选择模型'; w.refresh(); return; }
  const destination = `${label(model.provider)}/${label(model.id)}`;
  const options = mode === 'excerpt'
    ? ['选择历史摘录后预览', '输入补充片段后预览', '仅发送结构化摘要']
    : ['仅发送结构化摘要', '选择历史摘录后预览', '输入补充片段后预览'];
  const choice = await ctx.ui.select(`诊断模型：${destination}`, options, { signal: w.signal });
  if (!choice || w.signal.aborted) return;
  let snippet: string | undefined;
  if (choice === '选择历史摘录后预览') {
    const e = await chooseEvidence(ctx, w, true); if (!e?.detail) return;
    snippet = `[E${e.n}] ${excerpt(e.detail, 3000)}`;
  } else if (choice === '输入补充片段后预览') {
    snippet = excerpt(await ctx.ui.input('输入要补充的短片段（含必要文件名；下一步预览）', '', { signal: w.signal }), 3000); if (!snippet) return;
  }
  if (snippet) { await sendExcerptDiagnosis(ctx, w, snippet); return; }
  if (w.signal.aborted) return;
  if (ctx.model?.provider !== model.provider || ctx.model.id !== model.id || w.snap?.epoch !== epoch || w.leaf !== leaf) {
    w.note = '分支或模型已变；未发送，请重新选择。'; w.refresh(); return;
  }
  void w.runDiagnosis(ctx, '', true).catch(() => {});
}
export async function panel(
  ctx: ExtensionContext,
  w: Watch,
  stop: () => void,
  opts?: { initialTab?: PanelTab; onController?: (ctrl: PanelController) => void },
) {
  if (!ctx.hasUI || w.signal.aborted) return;
  if (ctx.mode !== 'tui') {
    while (!w.signal.aborted) {
      const key = await screen(ctx, w, `会话医生 / ${targetName(w.target)}　${label(w.target.id.slice(0, 8))}`, () => w.view(), { h: '历史', d: '诊断', r: '预览修复', s: '停止' });
      if (!key || w.signal.aborted) return;
      if (key === 's') { stop(); return; }
      if (key === 'h') await historyView(ctx, w, stop);
      if (key === 'r') await review(ctx, w, stop);
      if (key === 'd') { if (!w.choices.length || await pickBranch(ctx, w)) await manualDiagnosis(ctx, w); }
    }
    return;
  }
  const tabs: PanelTab[] = ['overview', 'timeline', 'diagnosis', 'repair'];
  let handle: OverlayHandle | undefined;
  let closed = false;
  return ctx.ui.custom<void>((tui, theme, kb, done) => {
    let tab: PanelTab = opts?.initialTab ?? 'overview';
    let scroll = 0, maxScroll = 0, bodyHeight = 1;
    let historyIndex = 0, occIndex = 0, detailKey: string | undefined;
    let modalBusy = false;
    let hitboxes: Hitbox[] = [];
    const redraw = () => { if (!closed) tui.requestRender(); };
    const offRedraw = w.onRedraw(redraw);
    const finish = () => {
      if (closed) return;
      closed = true;
      w.signal.removeEventListener('abort', abort);
      offRedraw();
      done();
    };
    const abort = () => finish();
    w.signal.addEventListener('abort', abort, { once: true });
    if (w.signal.aborted) queueMicrotask(abort);

    const setTab = (next: PanelTab, resetDetail = true) => {
      tab = next;
      scroll = 0;
      if (resetDetail) { detailKey = undefined; occIndex = 0; }
      redraw();
    };
    const withModal = async (fn: () => Promise<void>) => {
      if (modalBusy || closed || w.signal.aborted) return;
      modalBusy = true;
      const wasHidden = handle?.isHidden() ?? false;
      if (!wasHidden) handle?.setHidden(true);
      try { await fn(); }
      finally {
        modalBusy = false;
        if (!closed && !w.signal.aborted && !wasHidden) handle?.setHidden(false);
        redraw();
      }
    };
    const openGroupDetail = (group: Evidence[], groupIdx?: number) => {
      tab = 'timeline';
      if (groupIdx !== undefined) historyIndex = groupIdx;
      detailKey = `E${group.at(-1)!.n}`;
      occIndex = group.length - 1;
      scroll = 0;
      redraw();
    };
    const runQuickDiag = () => {
      if (w.choices.length) {
        void withModal(async () => { if (await pickBranch(ctx, w)) { setTab('diagnosis'); quickDiagnosis(ctx, w); } });
        return;
      }
      setTab('diagnosis');
      quickDiagnosis(ctx, w);
    };
    const runExcerptDiag = (e?: Evidence) => {
      if (e?.detail) {
        const snippet = `[E${e.n}] ${excerpt(e.detail, 3000)}`;
        void withModal(() => sendExcerptDiagnosis(ctx, w, snippet));
        return;
      }
      void withModal(async () => {
        if (!w.choices.length || await pickBranch(ctx, w)) {
          setTab('diagnosis');
          await manualDiagnosis(ctx, w, 'excerpt');
        }
      });
    };
    const runRepair = () => { void withModal(() => review(ctx, w, stop)); };
    const runBranch = () => {
      const tips = w.choices.length ? w.choices : [...w.history.tips];
      void withModal(async () => { await pickBranch(ctx, w, tips); });
    };
    const hideOrClose = () => { if (handle) handle.setHidden(true); else finish(); };
    const toggleFocus = () => {
      if (!handle) return;
      if (handle.isFocused()) handle.unfocus();
      else { handle.setHidden(false); handle.focus(); }
      redraw();
    };
    opts?.onController?.({
      setTab(next) { setTab(next); },
      setHidden(hidden) { handle?.setHidden(hidden); redraw(); },
      isHidden() { return handle?.isHidden() ?? false; },
      focus() { if (handle) { handle.setHidden(false); handle.focus(); redraw(); } },
      unfocus() { handle?.unfocus(); redraw(); },
      isFocused() { return handle?.isFocused() ?? false; },
      close() { finish(); },
    });

    return {
      invalidate() {},
      render(width) {
        hitboxes = [];
        const out: string[] = [];
        const focused = handle?.isFocused() ?? false;
        const box = boxPainter(theme, width, focused, hitboxes, out);
        const wrap = (s: string) => s.split('\n').flatMap(line => wrapTextWithAnsi(line || ' ', box.innerW));
        const rows = w.rows(), groups = w.timeline().toReversed();
        historyIndex = groups.length ? Math.max(0, Math.min(groups.length - 1, historyIndex)) : 0;

        // Top border with title & focus/hide controls
        const connColor = w.snap ? 'success' : w.target.instance ? 'warning' : 'dim';
        const statusDot = theme.fg(connColor, w.snap ? '● 实时' : w.target.instance ? '○ 失联' : '○ 历史');
        const focusChip: Segment = handle
          ? { text: theme.fg(focused ? 'accent' : 'dim', focused ? '[输入←]' : '[聚焦]'), action: toggleFocus }
          : { text: '' };
        const hideChip: Segment = { text: theme.fg('dim', '[×]'), action: hideOrClose };
        box.top(` ${theme.fg('accent', '医生')}·${label(targetName(w.target), 14)} ${statusDot} `, handle ? [focusChip, { text: ' ' }, hideChip] : [hideChip]);

        // Tab bar
        const diagTag = w.job ? '…' : w.planState ? '★' : '';
        const tabChip = (id: PanelTab, num: string, name: string): Segment => ({
          text: tab === id ? theme.fg('accent', `[${num}${name}]`) : theme.fg('dim', ` ${num}${name} `),
          action: () => setTab(id),
        });
        box.line([
          tabChip('overview', '1', '概览'), { text: ' ' },
          tabChip('timeline', '2', `时间线(${groups.length})`), { text: ' ' },
          tabChip('diagnosis', '3', `诊断${diagTag}`), { text: ' ' },
          tabChip('repair', '4', `修复${w.planState ? '!' : ''}`),
        ]);
        box.sep();

        // Build body rows (line text + optional click action)
        type ColorToken = 'accent' | 'dim' | 'warning' | 'error' | 'success';
        type BodyRow = { segments: Segment[]; action?: () => void };
        const bodyRows: BodyRow[] = [];
        const pushWrapped = (text: string, color?: ColorToken, action?: () => void) => {
          for (const line of wrap(text)) {
            bodyRows.push({ segments: [{ text: color ? theme.fg(color, line) : line }], action });
          }
        };

        if (tab === 'overview') {
          const fault = rows.findLast(e => e.fault), d = w.diagnosis;
          pushWrapped(`状态：${w.phase} · 分支：${label(w.leaf, 18) || '未知'}${w.historyOnlyBranch ? ' (只读)' : ''}`);
          if (w.target.file && !w.history.available) pushWrapped('磁盘历史暂不可读。', 'warning');
          if (w.choices.length) pushWrapped('分支不明确 · 点击此处或按 B 选择分支', 'warning', runBranch);
          pushWrapped('');
          const recent = w.timeline().slice(-5);
          if (!recent.length) pushWrapped('暂无事件记录。', 'dim');
          else for (const g of recent) {
            const e = g.at(-1)!;
            const gIdx = groups.indexOf(g);
            pushWrapped(
              `${stamp(e.at)} [E${e.n}·${e.source}] ${summary(e)}${g.length > 1 ? ` ×${g.length}` : ''}`,
              e.fault ? 'error' : undefined,
              () => openGroupDetail(g, gIdx >= 0 ? gIdx : undefined),
            );
          }
          pushWrapped('');
          pushWrapped(`事实：${fault ? `E${fault.n} ${summary(fault)}` : '暂未捕获错误。'}`, fault ? 'warning' : 'dim');
          pushWrapped(`推测：${d?.basis ?? (fault ? '仅凭错误记录不能确定根因。' : '证据不足。')}`);
          if (d) {
            pushWrapped(`建议：${d.suggestion}`, 'accent');
            pushWrapped(`待验证：${d.verification}`);
          }
          if (w.job) pushWrapped(`诊断中：${w.modelName}`, 'accent');
          if (w.note) pushWrapped(`说明：${excerpt(w.note, 200)}`, w.planState ? 'success' : 'warning');
        } else if (tab === 'timeline') {
          const activeGroup = detailKey ? groups.find(g => `E${g.at(-1)!.n}` === detailKey) : undefined;
          if (activeGroup) {
            occIndex = Math.max(0, Math.min(activeGroup.length - 1, occIndex));
            const e = activeGroup[occIndex];
            const nav: Segment[] = [
              { text: theme.fg('accent', '[← 列表]'), action: () => { detailKey = undefined; scroll = 0; redraw(); } },
            ];
            if (activeGroup.length > 1) {
              nav.push(
                { text: ' ' },
                { text: theme.fg('dim', '[‹]'), action: () => { occIndex = (occIndex - 1 + activeGroup.length) % activeGroup.length; scroll = 0; redraw(); } },
                { text: ` ${occIndex + 1}/${activeGroup.length} ` },
                { text: theme.fg('dim', '[›]'), action: () => { occIndex = (occIndex + 1) % activeGroup.length; scroll = 0; redraw(); } },
              );
            }
            if (e.detail) {
              nav.push({ text: ' ' }, { text: theme.fg('accent', '[E用此摘录诊断]'), action: () => runExcerptDiag(e) });
            }
            bodyRows.push({ segments: nav });
            for (const line of detail(e)) pushWrapped(line);
          } else {
            if (w.history.tips.size > 1 || w.choices.length || w.historyOnlyBranch) {
              bodyRows.push({
                segments: [
                  { text: theme.fg('dim', `分支：${label(w.leaf, 20) || '未知'} `) },
                  { text: theme.fg('accent', '[B 切换分支]'), action: runBranch },
                ],
              });
            }
            if (!groups.length) pushWrapped('所选分支暂无可见历史。', 'dim');
            else groups.forEach((g, idx) => {
              const e = g.at(-1)!;
              const selected = idx === historyIndex;
              const prefix = selected ? '▸ ' : '  ';
              const text = `${prefix}[E${e.n}] ${stamp(e.at)} ${summary(e)}${g.length > 1 ? ` ×${g.length}` : ''} ${label(e.detail, 36)}`;
              pushWrapped(text, selected ? 'accent' : e.fault ? 'error' : undefined, () => openGroupDetail(g, idx));
            });
          }
        } else if (tab === 'diagnosis') {
          const modelLabel = ctx.model ? `${label(ctx.model.provider)}/${label(ctx.model.id)}` : '未选择模型';
          pushWrapped(`诊断模型：${modelLabel}`);
          const actionsRow: Segment[] = [
            { text: theme.fg('accent', '[D 快速诊断]'), action: runQuickDiag },
            { text: ' ' },
            { text: theme.fg('accent', '[E 摘录/补充]'), action: () => runExcerptDiag() },
          ];
          if (w.planState) {
            actionsRow.push({ text: ' ' }, { text: theme.fg('success', '[R 预览修复]'), action: runRepair });
          }
          bodyRows.push({ segments: actionsRow });
          pushWrapped('');
          if (w.job) pushWrapped(`正在向 ${w.modelName} 请求诊断…`, 'accent');
          else if (w.diagnosis) {
            pushWrapped(`依据：${w.diagnosis.basis}`);
            pushWrapped(`建议：${w.diagnosis.suggestion}`, 'accent');
            pushWrapped(`预期：${w.diagnosis.expected}`);
            pushWrapped(`验证：${w.diagnosis.verification}`);
            if (w.planState) pushWrapped('可执行方案已就绪：点击 [R 预览修复] 或执行 /s-doctor repair。', 'success');
          } else {
            pushWrapped('暂无诊断结果。点击 [D 快速诊断] 或直接输入 /s-doctor diag。', 'dim');
          }
          if (w.note) pushWrapped(`说明：${excerpt(w.note, 260)}`, w.planState ? 'success' : 'warning');
          if (w.payload) {
            pushWrapped('');
            pushWrapped('最近发送摘要：', 'dim');
            pushWrapped(w.payload, 'dim');
          }
        }

        const maxOverlayLines = Math.max(10, Math.floor(tui.terminal.rows * 0.62));
        bodyHeight = Math.max(1, Math.min(18, maxOverlayLines - 7));
        maxScroll = Math.max(0, bodyRows.length - bodyHeight);
        if (tab === 'timeline' && !detailKey && groups.length && focused) {
          // Keep selected history item in view during keyboard navigation
          const firstRow = bodyRows.findIndex(r => r.segments.some(s => s.text.startsWith('▸ ')));
          if (firstRow >= 0) {
            if (firstRow < scroll) scroll = firstRow;
            else if (firstRow >= scroll + bodyHeight) scroll = firstRow - bodyHeight + 1;
          }
        }
        scroll = Math.max(0, Math.min(maxScroll, scroll));

        for (let i = 0; i < bodyHeight; i++) {
          const item = bodyRows[scroll + i];
          if (!item) box.line([{ text: '' }]);
          else box.line(item.segments, item.action);
        }
        if (maxScroll > 0) {
          box.line([{ text: theme.fg('dim', `滚动 ${scroll + 1}–${Math.min(bodyRows.length, scroll + bodyHeight)}/${bodyRows.length}`) }]);
        }
        box.sep();

        // Bottom quick-action bar
        const bar: Segment[] = [
          { text: theme.fg('accent', '[D诊断]'), action: runQuickDiag },
        ];
        if (w.planState) bar.push({ text: ' ' }, { text: theme.fg('success', '[R修复]'), action: runRepair });
        bar.push({ text: ' ' }, { text: theme.fg('accent', '[H时间线]'), action: () => setTab('timeline') });
        if (w.choices.length || w.history.tips.size > 1) {
          bar.push({ text: ' ' }, { text: theme.fg('warning', '[B分支]'), action: runBranch });
        }
        bar.push({ text: ' ' }, { text: theme.fg('dim', '[隐藏]'), action: hideOrClose });
        bar.push({ text: ' ' }, { text: theme.fg('error', '[S停止]'), action: () => { stop(); finish(); } });
        box.line(bar);

        const hint = focused
          ? '1-3切页 ↑↓滚动 Enter详 D诊 E摘录 R修 Esc回输入 Q隐藏 S停'
          : '可继续输入 · 点击[聚焦]切入 · 滚轮/点击可操作';
        box.line([{ text: theme.fg('dim', hint) }]);
        box.bottom();
        return out.map(s => truncateToWidth(s, width));
      },
      handleMouse(event) {
        if (event.type === 'wheel') {
          scroll = Math.max(0, Math.min(maxScroll, scroll + (event.wheelDelta ?? 0)));
          redraw();
          return { handled: true };
        }
        return hit(hitboxes, event);
      },
      handleInput(data) {
        const groups = w.timeline().toReversed();
        historyIndex = groups.length ? Math.max(0, Math.min(groups.length - 1, historyIndex)) : 0;
        const k = keyChar(data);
        if (matchesKey(data, 'tab')) {
          if (handle) { handle.unfocus(); redraw(); }
          return;
        }
        if (kb.matches(data, 'tui.select.cancel')) {
          if (tab === 'timeline' && detailKey) { detailKey = undefined; scroll = 0; redraw(); return; }
          if (handle) { handle.unfocus(); redraw(); return; }
          finish();
          return;
        }
        if (k === 'q' || k === 'x') { hideOrClose(); return; }
        if (k === 's') { stop(); finish(); return; }
        if (k === '1') { setTab('overview'); return; }
        if (k === '2' || k === 'h') { setTab('timeline'); return; }
        if (k === '3') { setTab('diagnosis'); return; }
        if (k === '4') { setTab('repair'); return; }
        if (matchesKey(data, 'left')) { setTab(tabs[(tabs.indexOf(tab) + 2) % tabs.length]); return; }
        if (matchesKey(data, 'right')) { setTab(tabs[(tabs.indexOf(tab) + 1) % tabs.length]); return; }
        if (k === 'd') { runQuickDiag(); return; }
        if (k === 'e') {
          const activeGroup = tab === 'timeline' && detailKey ? groups.find(g => `E${g.at(-1)!.n}` === detailKey) : undefined;
          runExcerptDiag(activeGroup?.[occIndex]);
          return;
        }
        if (k === 'r') { runRepair(); return; }
        if (k === 'b') { runBranch(); return; }

        if (tab === 'timeline') {
          const activeGroup = detailKey ? groups.find(g => `E${g.at(-1)!.n}` === detailKey) : undefined;
          if (activeGroup) {
            if (k === '[') { occIndex = (occIndex - 1 + activeGroup.length) % activeGroup.length; scroll = 0; redraw(); return; }
            if (k === ']') { occIndex = (occIndex + 1) % activeGroup.length; scroll = 0; redraw(); return; }
            if (matchesKey(data, 'backspace')) { detailKey = undefined; scroll = 0; redraw(); return; }
          } else if (groups.length) {
            if (kb.matches(data, 'tui.select.up')) { historyIndex = Math.max(0, historyIndex - 1); redraw(); return; }
            if (kb.matches(data, 'tui.select.down')) { historyIndex = Math.min(groups.length - 1, historyIndex + 1); redraw(); return; }
            if (kb.matches(data, 'tui.select.confirm')) { openGroupDetail(groups[historyIndex], historyIndex); return; }
          }
        }
        if (kb.matches(data, 'tui.select.up')) scroll--;
        else if (kb.matches(data, 'tui.select.down')) scroll++;
        else if (matchesKey(data, 'pageUp')) scroll -= bodyHeight;
        else if (matchesKey(data, 'pageDown')) scroll += bodyHeight;
        else return;
        scroll = Math.max(0, Math.min(maxScroll, scroll));
        redraw();
      },
    };
  }, {
    overlay: true,
    overlayOptions: {
      anchor: 'top-right',
      width: '48%',
      minWidth: 42,
      maxHeight: '64%',
      margin: { top: 1, right: 1, bottom: 3, left: 1 },
      nonCapturing: true,
    },
    onHandle: h => { handle = h; },
  });
}
export function startFix(ctx: ExtensionContext, w: Watch, problem: string, stop: () => void, inPanel: () => boolean, onReady?: () => void) {
  void w.runDiagnosis(ctx, problem, false).then(async done => {
    if (!done || w.signal.aborted) return;
    if (inPanel()) {
      onReady?.();
      if (w.planState) ctx.ui.notify('修复方案已就绪：点击浮窗 [R修复] 或执行 /s-doctor repair 预览差异。', 'info');
      return;
    }
    if (w.planState) await review(ctx, w, stop);
    else if (w.diagnosis) ctx.ui.notify(`诊断：${w.diagnosis.basis}\n建议：${w.diagnosis.suggestion}\n待验证：${w.diagnosis.verification}`, 'info');
  }).catch(e => { if (!w.signal.aborted) { w.note = messageOf(e); w.refresh(); } });
}
