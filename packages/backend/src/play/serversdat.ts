// The game's multiplayer list (servers.dat, uncompressed NBT). srvMC adds or updates its own entry
// and keeps the player's other servers as they are.
import { readFile, writeFile } from 'node:fs/promises';
import { readNbt, type NbtCompound } from '../nbt.ts';

export interface ServerEntry {
  name: string;
  ip: string;
  /** Base64 PNG, 64×64. */
  icon?: string;
  /** Any other field the game keeps (acceptTextures, hidden…); all of them are bytes. */
  [key: string]: string | number | undefined;
}

export function parseServersDat(buf: Buffer): ServerEntry[] {
  const list = readNbt(buf).servers;
  if (!Array.isArray(list)) return [];
  return list.filter((e): e is NbtCompound => !!e && typeof e === 'object' && !Array.isArray(e) && !ArrayBuffer.isView(e)).map((e) => {
    const out: ServerEntry = { name: '', ip: '' };
    for (const [k, v] of Object.entries(e)) if (typeof v === 'string' || typeof v === 'number') out[k] = v;
    return out;
  });
}

export function encodeServersDat(entries: ServerEntry[]): Buffer {
  const parts: Buffer[] = [];
  const str = (s: string) => {
    const b = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    parts.push(len, b);
  };
  const tag = (type: number, name: string) => {
    parts.push(Buffer.from([type]));
    str(name);
  };
  tag(10, '');
  tag(9, 'servers');
  const head = Buffer.alloc(5);
  head.writeUInt8(entries.length ? 10 : 0, 0);
  head.writeInt32BE(entries.length, 1);
  parts.push(head);
  for (const e of entries) {
    for (const [k, v] of Object.entries(e)) {
      if (typeof v === 'string') {
        tag(8, k);
        str(v);
      } else if (typeof v === 'number') {
        tag(1, k);
        parts.push(Buffer.from([v & 0xff]));
      }
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/** Puts the server first in the list: an entry with the same address is replaced, the rest stay. */
export async function upsertServer(file: string, entry: ServerEntry, oldIps: string[] = []): Promise<void> {
  const buf = await readFile(file).catch(() => null);
  let list: ServerEntry[] = [];
  try {
    list = buf ? parseServersDat(buf) : [];
  } catch {
    list = [];
  }
  const drop = new Set([entry.ip, ...oldIps]);
  const old = list.find((e) => drop.has(e.ip));
  const rest = list.filter((e) => !drop.has(e.ip));
  await writeFile(file, encodeServersDat([{ ...old, ...entry, ...(entry.icon ? {} : old?.icon ? { icon: old.icon } : {}) }, ...rest]));
}
