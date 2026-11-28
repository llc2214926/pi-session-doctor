import { stripVTControlCharacters } from 'node:util';

export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
export const secret = /-----BEGIN [^-\n]*PRIVATE KEY|\b(?:bearer|basic)\s+[\w+/.=-]+|\b(?:sk-[\w-]{10,}|gh[pousr]_[\w]{12,}|github_pat_[\w]+|xox[baprs]-[\w-]+|AKIA[A-Z\d]{16}|eyJ[\w-]+\.eyJ[\w.-]+)|(?:api[-_ ]?key|access[-_ ]?key|password|passwd|secret|token|authorization|cookie)[\w-]*["']?\s*[:=]|:\/\/[^\s/]+:[^\s/]+@/i;
const envelope = /(?:\b(?:request|response|raw|http)[-_ ]?(?:body|headers?|payload)|\b(?:set-cookie|authorization|content-type|user-agent|x-api-key)\s*:|["'](?:messages|headers|systemPrompt|thinkingSignature|thinking|requestBody)["']\s*:|<(?:system(?:_prompt)?|thinking|think)>|-----BEGIN [^-\n]+-----)/i;
const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;
export function excerpt(value: unknown, limit = 1800): string {
  if (typeof value !== 'string') return '';
  const s = stripVTControlCharacters(value).replace(/\r\n/g, '\n').replace(controls, '');
  if (envelope.test(s) || secret.test(s)) return '〔敏感内容已隐藏〕';
  return s.length > limit ? `${s.slice(0, limit)}…〔摘录〕` : s;
}
export const label = (s: unknown, n = 100) => excerpt(s, n).replace(/\s+/g, ' ').trim();
export const identifier = (s: unknown) => typeof s === 'string' && /^[\w./:@|-]{1,256}$/.test(s);
const toolName = (s: unknown) => identifier(s) ? label(s, 80) : '未知';
export type Fault = 'context' | 'rate' | 'auth' | 'json' | 'tool' | 'unknown';
export function classify(s: string): Fault {
  if (/context.{0,24}(?:overflow|exceed|too (?:long|large)|length limit)|prompt.{0,12}too long|maximum context|上下文.{0,6}(?:超限|溢出|过长)/i.test(s)) return 'context';
  if (/\b429\b|rate.?limit|too many requests|限流/i.test(s)) return 'rate';
  if (/\b(?:401|403)\b|unauthori[sz]ed|authentication|登录|鉴权/i.test(s)) return 'auth';
  if (/json.{0,80}(?:pars|invalid|unexpected|syntax|解析|语法)|(?:pars|invalid|unexpected|syntax).{0,80}json/i.test(s)) return 'json';
  return 'unknown';
}
export const faultText: Record<Fault, string> = {
  context: '上下文超限', rate: '服务限流', auth: '认证或权限失败', json: 'JSON 解析失败', tool: '工具失败', unknown: '原因未知',
};
export type Fact = {
  key: string; at: number | null; fact: string; detail?: string; fault?: Fault;
  exit?: number; ms?: number; http?: number; retryMs?: number; line?: number;
};
export type Evidence = Fact & { n: number; source: string };
function formatArgs(args: unknown): string {
  if (!object(args)) return '';
  const parts = Object.entries(args).map(([k, v]) => {
    const raw = typeof v === 'string' ? v : JSON.stringify(v);
    return `${k}=${label(raw, 80)}`;
  }).filter(Boolean);
  return label(parts.join(', '), 200);
}
export function toolStart(id: string, at: number | null, name: unknown, args?: unknown): Fact {
  const detail = formatArgs(args);
  return { key: `call:${id}`, at, fact: `请求工具 ${toolName(name)}`, ...(detail ? { detail } : {}) };
}
export function visible(content: unknown) {
  if (typeof content === 'string') return excerpt(content);
  if (!Array.isArray(content)) return '';
  return excerpt(content.filter(v => object(v) && v.type === 'text' && typeof v.text === 'string').map(v => v.text).join('\n'));
}
export function errorFact(key: string, at: number | null, title: string, detail: string, fallback: Fault = 'unknown'): Fact {
  const fault = classify(detail), line = detail.match(/(?:\bline\s+|第\s*)(\d{1,8})(?:\b|\s*行)/i);
  return { key, at, fact: title, fault: fault === 'unknown' ? fallback : fault, detail, line: line ? Number(line[1]) : undefined };
}
export function toolEnd(id: string, at: number | null, name: unknown, result: unknown, failed: boolean, duration?: number): Fact {
  const r = object(result) ? result : {}, detail = visible(r.content), code = object(r.details) ? r.details.exitCode : undefined;
  const cancelled = /^(?:tool (?:execution )?)?(?:aborted|cancelled|canceled)(?:[.!\s]|$)/i.test(detail);
  const key = `end:${id}`, title = `工具 ${toolName(name)} ${cancelled ? '已取消' : failed ? '失败' : '结束'}`;
  const item: Fact = failed && !cancelled ? errorFact(key, at, title, detail, 'tool') : { key, at, fact: title, detail };
  const printed = detail.match(/(?:command exited with code|exit code[:=]?)\s+(-?\d+)\s*$/i);
  item.exit = typeof code === 'number' && Number.isSafeInteger(code) ? code : printed ? Number(printed[1]) : undefined;
  if (duration !== undefined && Number.isFinite(duration)) item.ms = Math.round(duration);
  return item;
}
export function projectEntry(e: Record<string, unknown>): Fact[] {
  const at = typeof e.timestamp === 'string' && Number.isFinite(Date.parse(e.timestamp)) ? Date.parse(e.timestamp) : null;
  const key = `entry:${e.id}`, m = e.message;
  if (e.type === 'model_change') return [{ key, at, fact: `切换模型 ${toolName(e.provider)}/${toolName(e.modelId)}` }];
  if (e.type === 'compaction') return [{ key, at, fact: '已记录压缩完成' }];
  if (e.type === 'custom_message' && e.display === true) return [{ key, at, fact: '扩展消息', detail: visible(e.content) }];
  if (e.type !== 'message' || !object(m)) return [];
  if (m.role === 'custom' && m.display === true) return [{ key, at, fact: '扩展消息', detail: visible(m.content) }];
  if (m.role === 'user') return [{ key, at, fact: '用户消息', detail: visible(m.content) }];
  if (m.role === 'assistant') {
    const detail = visible(m.content), items: Fact[] = detail ? [{ key: `${key}:text`, at, fact: '助手消息', detail }] : [];
    if (Array.isArray(m.content)) for (const b of m.content) {
      if (object(b) && b.type === 'toolCall' && typeof b.id === 'string') items.push(toolStart(b.id, at, b.name, b.arguments));
    }
    if (m.stopReason === 'error') items.push(errorFact(key, at, '助手请求失败', excerpt(m.errorMessage)));
    if (m.stopReason === 'aborted') items.push({ key, at, fact: '助手请求已取消' });
    return items;
  }
  if (m.role === 'toolResult' && typeof m.isError === 'boolean') return [toolEnd(typeof m.toolCallId === 'string' ? m.toolCallId : key, at, m.toolName, m, m.isError)];
  if (m.role === 'bashExecution') {
    const exit = typeof m.exitCode === 'number' ? m.exitCode : undefined, detail = excerpt(m.output);
    const item: Fact = !m.cancelled && exit !== undefined && exit !== 0 ? errorFact(key, at, '命令失败', detail, 'tool') : { key, at, fact: m.cancelled ? '命令已取消' : '命令结果', detail };
    return [{ ...item, exit }];
  }
  return [];
}
export function summary(e: Fact) {
  return [e.fact, e.fault && faultText[e.fault], e.line !== undefined && `第 ${e.line} 行`, e.exit !== undefined && `退出码 ${e.exit}`, e.ms !== undefined && `${e.ms} ms`, e.http !== undefined && `HTTP ${e.http}`, e.retryMs !== undefined && `Retry-After ${e.retryMs} ms`].filter(Boolean).join(' · ');
}
export function stamp(at: number | null) { return at === null ? '时间未知' : new Date(at).toLocaleTimeString('zh-CN', { hour12: false }); }
export function signature(e: Fact) { return JSON.stringify([e.fact, e.fault, e.exit, e.http, e.line, e.detail]); }
export function groups(rows: Evidence[]) {
  const result: Evidence[][] = [], errors = new Map<string, Evidence[]>();
  for (const e of rows) {
    const group = e.fault && errors.get(signature(e));
    if (group) group.push(e);
    else { const g = [e]; result.push(g); if (e.fault) errors.set(signature(e), g); }
  }
  return result.sort((a, b) => (a.at(-1)!.at ?? 0) - (b.at(-1)!.at ?? 0));
}
