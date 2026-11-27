import { constants as F } from 'node:fs';
import { open, readdir, realpath, type FileHandle } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { label, object, projectEntry, type Fact } from './evidence.ts';

export interface Target { id: string; cwd: string; name: string; activity: number; file?: string; instance?: string }
export function roots(agentDir: string, current?: string, extra = process.env.PI_SESSION_DOCTOR_DIRS ?? '') {
  return [...new Set([join(agentDir, 'sessions'), current, process.env.PI_CODING_AGENT_SESSION_DIR, ...extra.split(delimiter)].filter((v): v is string => !!v)
    .map(v => v.replace(/^~(?=\/)/, homedir())).filter(isAbsolute).map(v => resolve(v)))];
}

// LF is the commit boundary. Keep split UTF-8 intact; discard oversized or broken records, not the following line.
class Lines {
  parts: Buffer[] = []; size = 0;
  push(chunk: Buffer, limit: number, line: (s: string) => void) {
    for (let start = 0; start < chunk.length;) {
      const end = chunk.indexOf(10, start), until = end < 0 ? chunk.length : end;
      this.size += until - start;
      if (this.size <= limit) this.parts.push(chunk.subarray(start, until)); else this.parts = [];
      if (end < 0) break;
      if (this.size <= limit) line(Buffer.concat(this.parts, this.size).toString('utf8'));
      this.parts = []; this.size = 0; start = end + 1;
    }
  }
}
const flags = F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK;
async function readRange(fd: FileHandle, start: number, size: number, lines: Lines, limit: number, signal: AbortSignal, line: (s: string) => void) {
  let offset = start;
  while (offset < size) {
    signal.throwIfAborted();
    const buf = Buffer.allocUnsafe(Math.min(128 * 1024, size - offset));
    const { bytesRead } = await fd.read(buf, 0, buf.length, offset);
    signal.throwIfAborted();
    if (!bytesRead) break;
    lines.push(buf.subarray(0, bytesRead), limit, line); offset += bytesRead;
  }
  return offset;
}
async function metadata(file: string, signal: AbortSignal): Promise<Target | undefined> {
  const fd = await open(file, flags);
  try {
    const st = await fd.stat();
    if (!st.isFile() || st.uid !== process.getuid!()) return;
    let target: Target | undefined, first = true;
    await readRange(fd, 0, st.size, new Lines(), 64 * 1024, signal, line => {
      const header = first; first = false;
      if (!header && !/^\s*\{\s*"type"\s*:\s*"session_info"/.test(line)) return;
      try {
        const e: unknown = JSON.parse(line); if (!object(e)) return;
        if (header && e.type === 'session' && typeof e.id === 'string' && typeof e.cwd === 'string') target = { id: e.id, cwd: e.cwd, name: '', activity: st.mtimeMs, file };
        else if (target && e.type === 'session_info') target.name = label(e.name);
      } catch { /* Skip incomplete or invalid metadata; do not use messages to guess the name. */ }
    });
    return target;
  } finally { await fd.close(); }
}
export async function discover(allowed: string[], probes: Target[], ownId: string, signal: AbortSignal) {
  const files = new Set<string>(), directories = new Set<string>(), disk: Target[] = [];
  async function list(dir: string, nested: boolean) {
    directories.add(dir);
    for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      signal.throwIfAborted();
      const path = join(dir, d.name);
      if (d.isFile() && d.name.endsWith('.jsonl')) files.add(path);
      else if (nested && d.isDirectory() && d.name.startsWith('--')) await list(path, false);
    }
  }
  for (const root of allowed) { const dir = await realpath(root).catch(() => undefined); if (dir) await list(dir, true); }
  const live = await Promise.all(probes.map(async p => {
    const parent = p.file && await realpath(dirname(p.file)).catch(() => undefined);
    const file = parent && p.file && directories.has(parent) ? join(parent, basename(p.file)) : undefined;
    return { ...p, file };
  }));
  const known = new Set(live.map(p => p.file));
  for (const file of files) {
    signal.throwIfAborted();
    if (known.has(file) || await realpath(file).catch(() => '') !== file) continue;
    const t = await metadata(file, signal).catch(() => undefined); if (t) disk.push(t);
  }
  signal.throwIfAborted();
  return [...live, ...disk].filter(t => t.id !== ownId).sort((a, b) => b.activity - a.activity);
}
export function matches(all: Target[], query: string) {
  const q = query.trim().toLowerCase(); if (!q) return all;
  const exact = all.filter(t => t.id.toLowerCase() === q); if (exact.length) return exact;
  const ids = all.filter(t => t.id.toLowerCase().startsWith(q)); if (ids.length) return ids;
  return all.filter(t => [t.name, t.cwd].some(v => v.toLowerCase().includes(q)));
}
export function targetLabel(t: Target, all: Target[]) {
  let n = 8;
  while (n < t.id.length && all.some(p => p.id !== t.id && p.id.startsWith(t.id.slice(0, n)))) n++;
  return `${label(t.id.slice(0, n))} · ${t.name || '未命名'} · ${label(t.cwd, 250)} · ${new Date(t.activity).toLocaleString('zh-CN')}`;
}

export class History {
  nodes = new Map<string, { parent: string | null; facts: Fact[]; at: string }>();
  tips = new Set<string>(); private parents = new Set<string>();
  private offset = 0; private identity = ''; private lines = new Lines(); private header = false; private first = true;
  generation = 0; version = 0; available = false;
  async poll(file: string, id: string, signal: AbortSignal) {
    let fd: FileHandle | undefined;
    try {
      if (await realpath(file) !== file) throw new Error();
      fd = await open(file, flags);
      const st = await fd.stat();
      if (!st.isFile() || st.uid !== process.getuid!()) throw new Error();
      const identity = `${st.dev}:${st.ino}`;
      if (identity !== this.identity || st.size < this.offset) {
        this.offset = 0; this.first = true; this.header = false; this.lines = new Lines(); this.identity = identity;
        this.nodes.clear(); this.tips.clear(); this.parents.clear(); this.generation++; this.version++;
      }
      this.offset = await readRange(fd, this.offset, st.size, this.lines, 16 * 1024 * 1024, signal, s => {
        const first = this.first; this.first = false;
        let e: unknown; try { e = JSON.parse(s); } catch { return; }
        if (!object(e)) return;
        if (first) { this.header = e.type === 'session' && e.id === id; return; }
        if (!this.header || e.type === 'session' || typeof e.id !== 'string' || !(typeof e.parentId === 'string' || e.parentId === null) || this.nodes.has(e.id)) return;
        this.nodes.set(e.id, { parent: e.parentId, facts: projectEntry(e), at: label(e.timestamp, 40) });
        if (!this.parents.has(e.id)) this.tips.add(e.id);
        if (e.parentId !== null) { this.parents.add(e.parentId); this.tips.delete(e.parentId); }
        this.version++;
      });
      this.available = this.header;
    } catch { this.available = false; signal.throwIfAborted(); }
    finally { await fd?.close(); }
  }
  path(from: string | null) {
    let leaf = from;
    const ids: string[] = [], seen = new Set<string>();
    while (leaf !== null && !seen.has(leaf)) {
      const node = this.nodes.get(leaf); if (!node) break;
      ids.push(leaf); seen.add(leaf); leaf = node.parent;
    }
    return ids.reverse();
  }
  descendants(leaf: string | null) {
    return [...this.tips].filter(id => leaf === null || id === leaf || this.path(id).includes(leaf));
  }
}
export const targetName = (t: Target) => t.name || label(basename(t.cwd)) || label(t.id.slice(0, 8));
