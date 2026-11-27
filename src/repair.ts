import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as F, fchmodSync, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { getAgentDir, withFileMutationQueue } from '@earendil-works/pi-coding-agent';
import type { Action } from './diagnosis.ts';
import { secret } from './evidence.ts';

type Replace = Extract<Action, { kind: 'replace' }>;
const ext = /^\.(?:json|txt|md|csv|tsv|ya?ml|toml|xml|css|html|[cm]?[jt]sx?|vue|py|rs|go|java|c|cpp|h)$/i;
const sensitive = /(?:secret|credential|password|passwd|token|private[-_]?key|api[-_]?key|keychain|wallet|auth(?:entication)?\.json)|^(?:\.env.*|\.\S*|node_modules|id_(?:rsa|ed25519)|package(?:-lock)?\.json|settings\.json|tsconfig\.json|.*lock\.ya?ml|authorized_keys|ssh_config)$/i;
const unprintable = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|\r(?!\n)/;
function fileState(project: string, rel: string) {
  const root = realpathSync(project), file = resolve(root, rel);
  if (!rel || isAbsolute(rel) || unprintable.test(rel) || /[\\\x00-\x1f]/.test(rel) || rel.split('/').some(s => !s || s.startsWith('.') || sensitive.test(s)) ||
    !ext.test(extname(rel)) || root === '/' || root === homedir() || root.split('/').some(part => part.startsWith('.')) || [root, file].some(p => p === getAgentDir() || p.startsWith(getAgentDir() + '/')) ||
    !file.startsWith(root + '/') || realpathSync(file) !== file) throw Error('仅允许项目内非敏感、非链接的现有文本文件。');
  const fd = openSync(file, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.nlink !== 1n || st.size > 512n * 1024n || (st.mode & 0o7111n) !== 0n || !(st.mode & 0o200n)) throw new Error('只接受本人可写的普通文本文件（非链接、不可执行、最多 512 KiB）。');
    const bytes = readFileSync(fd), text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (unprintable.test(text) || secret.test(text)) throw Error('文件含敏感数据、控制字符或不是可预览文本。');
    return { file, text, mode: Number(st.mode & 0o777n), version: `${st.dev}:${st.ino}:${st.ctimeNs}:${createHash('sha256').update(bytes).digest('hex')}` };
  } finally { closeSync(fd); }
}
const jsonOK = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };
export function prepareFile(project: string, a: Replace) {
  const v = fileState(project, a.path);
  const start = v.text.indexOf(a.oldText);
  if (!a.oldText || start < 0 || v.text.indexOf(a.oldText, start + 1) !== -1) throw Error('原文不存在或不唯一，未写入。');
  const end = start + a.oldText.length;
  const after = v.text.slice(0, start) + a.newText + v.text.slice(end);
  if (after === v.text || Buffer.byteLength(after) > 512 * 1024 || unprintable.test(after) || secret.test(after) || Buffer.from(after).toString() !== after) throw Error('替换无效、敏感或无法安全显示。');
  const rowStart = start === 0 ? 0 : v.text.lastIndexOf('\n', start - 1) + 1, newline = v.text.indexOf('\n', end), rowEnd = newline < 0 ? v.text.length : newline;
  const lines = (prefix: string, s: string) => s.split('\n').map(l => prefix + l.replaceAll('\r', '␍').replaceAll('\t', '⇥')).join('\n');
  const diff = `--- ${a.path}\n+++ ${a.path}\n@@ 第 ${v.text.slice(0, start).split('\n').length} 行 @@\n${lines('- ', v.text.slice(rowStart, rowEnd))}\n${lines('+ ', v.text.slice(rowStart, start) + a.newText + v.text.slice(end, rowEnd))}`;
  if (diff.length > 16_000) throw Error('完整差异过大，不能安全预览，请手工修改。');
  return { ...v, after, diff };
}
export async function applyFile(project: string, a: Replace, version: string, guard: () => void) {
  return withFileMutationQueue(resolve(project, a.path), async () => {
    guard();
    const v = prepareFile(project, a);
    if (v.version !== version) throw Error('文件版本已变，旧批准失效；未写入。');
    const tmp = join(dirname(v.file), `.s-doctor-${randomUUID()}`);
    const fd = openSync(tmp, 'wx', 0o600);
    let moved = false;
    try {
      writeFileSync(fd, v.after); fchmodSync(fd, v.mode); fsyncSync(fd);
      if (fileState(project, a.path).version !== version) throw Error('文件已改变；未写入。');
      guard(); renameSync(tmp, v.file); moved = true;
    } finally { closeSync(fd); if (!moved) unlinkSync(tmp); }
    try {
      const readBack = fileState(project, a.path).text;
      if (readBack !== v.after) return '动作已应用；回读不一致，结果未知。原任务待验证。';
      if (extname(a.path).toLowerCase() === '.json') return `动作已应用 · ${basename(a.path)}：JSON ${jsonOK(v.text) ? '原先可解析' : '原先解析失败'} → ${jsonOK(readBack) ? '解析通过' : '解析仍失败'}。原任务待验证。`;
      return '动作已应用 · 同一文件回读与预览一致。原任务待验证。';
    } catch { return '动作已应用；无法复核同一文件。原任务待验证。'; }
  });
}
