// A game folder as a file other launchers import: a Modrinth pack (.mrpack, also read by ATLauncher)
// or a CurseForge profile (.zip). srvMC's stamp goes along, so srvMC finds the imported instance later.
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import { hashFile } from '../download.ts';
import { identifyHashes } from '../modrinth.ts';
import { collectFiles, type ZipItem } from '../zip.ts';
import type { ClientSpec } from './client.ts';

/** Things a game folder collects while playing; none of it belongs in an instance. */
const SKIP = /^(logs|crash-reports|screenshots|saves|natives|\.fabric|\.mixin\.out|downloads|telemetry)(\/|$)|\.part$|^servers\.dat_old$/i;

async function writeZipFile(out: string, build: (zip: yazl.ZipFile) => void): Promise<void> {
  await mkdir(path.dirname(out), { recursive: true });
  const zip = new yazl.ZipFile();
  build(zip);
  zip.end();
  const tmp = `${out}.part`;
  try {
    await pipeline(zip.outputStream, createWriteStream(tmp));
    await rename(tmp, out);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const add = (zip: yazl.ZipFile, items: ZipItem[], prefix: string) => {
  for (const it of items) zip.addFile(it.abs, `${prefix}${it.rel}`, { mtime: it.mtime });
};

/** The loader as Modrinth's index names it. */
export function mrpackDependencies(spec: ClientSpec): Record<string, string> {
  const deps: Record<string, string> = { minecraft: spec.mc };
  const l = spec.loader;
  if (l) deps[{ fabric: 'fabric-loader', quilt: 'quilt-loader', forge: 'forge', neoforge: 'neoforge' }[l.type]] = l.version;
  return deps;
}

/** Writes a .mrpack: mods Modrinth has are listed by address, everything else rides along as overrides. */
export async function exportMrpack(gameDir: string, spec: ClientSpec, name: string, out: string): Promise<void> {
  const items = await collectFiles(gameDir, [''], (rel) => SKIP.test(rel));
  const jars = items.filter((i) => /^mods\/[^/]+\.jar$/i.test(i.rel));
  const sha1s = await Promise.all(jars.map((j) => hashFile(j.abs, 'sha1')));
  const found = await identifyHashes(sha1s).catch(() => ({}) as Awaited<ReturnType<typeof identifyHashes>>);
  const listed = new Set<string>();
  const files = [];
  for (let i = 0; i < jars.length; i++) {
    const v = found[sha1s[i]!];
    const f = v?.files.find((x) => x.hashes.sha1 === sha1s[i]);
    if (!f) continue;
    listed.add(jars[i]!.rel);
    files.push({ path: jars[i]!.rel, hashes: { sha1: sha1s[i]!, sha512: f.hashes.sha512 ?? (await hashFile(jars[i]!.abs, 'sha512')) }, downloads: [f.url], fileSize: jars[i]!.size });
  }
  const index = { formatVersion: 1, game: 'minecraft', versionId: '1', name, summary: 'Made by srvMC for its server.', files, dependencies: mrpackDependencies(spec) };
  await writeZipFile(out, (zip) => {
    zip.addBuffer(Buffer.from(JSON.stringify(index, null, 2)), 'modrinth.index.json');
    add(zip, items.filter((i) => !listed.has(i.rel)), 'overrides/');
  });
}

/** The loader as CurseForge's manifest names it. */
export function curseForgeLoaders(spec: ClientSpec): { id: string; primary: boolean }[] {
  const l = spec.loader;
  return l ? [{ id: `${l.type}-${l.version}`, primary: true }] : [];
}

/** Writes a CurseForge profile: every file as an override, for "Create Custom Profile → Import". */
export async function exportCurseForge(gameDir: string, spec: ClientSpec, name: string, out: string): Promise<void> {
  const items = await collectFiles(gameDir, [''], (rel) => SKIP.test(rel));
  const manifest = {
    minecraft: { version: spec.mc, modLoaders: curseForgeLoaders(spec) },
    manifestType: 'minecraftModpack',
    manifestVersion: 1,
    name,
    version: '1',
    author: 'srvMC',
    files: [],
    overrides: 'overrides',
  };
  await writeZipFile(out, (zip) => {
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json');
    add(zip, items, 'overrides/');
  });
}
