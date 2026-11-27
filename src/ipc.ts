import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { label, object } from './evidence.ts';
import type { Target } from './history.ts';

export function privateDir(agentDir: string) {
  const uid = process.getuid!(), tag = createHash('sha256').update(agentDir).digest('hex').slice(0, 12);
  const dir = `/tmp/pi-session-doctor-${uid}-${tag}`;
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw Error('医生的私有目录不是本人所有的 0700 目录。');
  return dir;
}
export function socketPath(dir: string, instance: string) {
  if (!/^[0-9a-f]{24}$/.test(instance)) throw Error('探针实例无效。');
  return join(dir, `${instance}.sock`);
}
export function announce(dir: string, target: Target) {
  const path = join(dir, `${target.instance}.json`), tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...target, pid: process.pid }), { mode: 0o600, flag: 'wx' });
  try { renameSync(tmp, path); } finally { if (existsSync(tmp)) unlinkSync(tmp); }
}
export function registrations(dir: string): Target[] {
  const items: Target[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^[0-9a-f]{24}\.json$/.test(name)) continue;
    const path = join(dir, name);
    try {
      const st = lstatSync(path); if (!st.isFile() || st.uid !== process.getuid!() || st.size > 16_384 || (st.mode & 0o077)) continue;
      const r = JSON.parse(readFileSync(path, 'utf8'));
      if (`${r?.instance}.json` !== name || typeof r.id !== 'string' || typeof r.cwd !== 'string' || !Number.isSafeInteger(r.pid) || r.pid <= 0 || !Number.isFinite(r.activity)) continue;
      process.kill(r.pid, 0);
      if (!lstatSync(socketPath(dir, r.instance)).isSocket()) continue;
      items.push({ id: r.id, instance: r.instance, name: label(r.name), cwd: r.cwd, activity: r.activity, file: typeof r.file === 'string' ? r.file : undefined });
    } catch { /* A stale registration is not a live target. */ }
  }
  return items;
}
export function privateSocket(path: string) { chmodSync(path, 0o600); }
export type Packet = Record<string, unknown>;
export function receive(socket: Socket, message: (p: Packet) => void) {
  socket.setEncoding('utf8'); let tail = '';
  socket.on('error', () => socket.destroy());
  socket.on('data', data => {
    tail += data;
    for (let n = tail.indexOf('\n'); n >= 0; n = tail.indexOf('\n')) {
      if (n > 128_000) return socket.destroy();
      try { const p: unknown = JSON.parse(tail.slice(0, n)); if (!object(p)) throw Error(); message(p); }
      catch { return socket.destroy(); }
      tail = tail.slice(n + 1);
    }
    if (tail.length > 128_000) socket.destroy();
  });
}
export function send(s: Socket, p: Packet) {
  if (s.destroyed) return;
  const line = JSON.stringify(p);
  if (s.writableLength > 512_000 || line.length > 128_000) { s.destroy(); return; }
  s.write(`${line}\n`);
}
export class Link {
  socket: Socket; private waiting = new Map<string, (p?: Packet) => void>();
  constructor(dir: string, t: Target, onEvent: (p: Packet) => void, onClose: () => void) {
    this.socket = createConnection(socketPath(dir, t.instance!));
    this.socket.once('connect', () => send(this.socket, { t: 'subscribe', id: t.id, instance: t.instance, memory: !t.file }));
    receive(this.socket, p => { if (p.t === 'reply' && typeof p.req === 'string') this.waiting.get(p.req)?.(p); else onEvent(p); });
    this.socket.once('close', () => { for (const finish of this.waiting.values()) finish(); onClose(); });
  }
  request(t: string, fields: Packet = {}, timeout = 4000): Promise<Packet> {
    if (this.socket.destroyed) return Promise.reject(Error('实时连接不可用。'));
    const req = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(), timeout);
      const finish = (p?: Packet) => {
        clearTimeout(timer); this.waiting.delete(req);
        if (p && !p.error) resolve(p); else reject(Error(p ? label(p.error, 300) : '未收到目标回执，结果未知；不会重发。'));
      };
      this.waiting.set(req, finish); send(this.socket, { ...fields, t, req });
    });
  }
  close() { this.socket.destroy(); }
}
