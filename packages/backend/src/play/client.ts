// The game client a server needs: Minecraft version, loader, and the files of a game folder (mods
// the server runs minus the server-only ones, a modpack's player-only files and settings, the
// server in the multiplayer list). One function fills any game folder, so every launcher gets the same.
import { copyFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ServerConfig } from '@srvmc/shared';
import { CLASS, cfClientOnly, cfDownloadHeaders, cfDownloadUrl, cfFileName, cfSha1, getFile, getFiles, getMod, getMods } from '../curseforge.ts';
import { downloadToCache, hashFile, type DownloadSpec } from '../download.ts';
import { fetchJson } from '../http.ts';
import type { ServerInstance } from '../instance.ts';
import { readJarEntries, readJarMeta } from '../jarmeta.ts';
import { getProjects, identifyHashes, primaryFile, type MrVersion } from '../modrinth.ts';
import { detectLoader, manifestLoader, unpack, type PackLoader } from '../packs.ts';
import type { Paths } from '../paths.ts';
import { packLoader, safePackPath, type MrpackIndex } from '../providers/modpack.ts';
import { forge, neoforge } from '../providers/forge.ts';
import { fabric } from '../providers/fabric.ts';
import { UserError } from '../providers/types.ts';
import { upsertServer } from './serversdat.ts';
import { t } from '@srvmc/shared';

export type LoaderType = PackLoader['type'];

export interface ClientLoader {
  type: LoaderType;
  /** The loader's own version; Forge without the game version ("47.2.0"). */
  version: string;
}

export interface ClientSpec {
  mc: string;
  loader?: ClientLoader;
}

/** A file srvMC puts into the game folder from a download (a pack's player-only mod, resource pack…). */
interface ExtraFile {
  rel: string;
  url: string;
  sha1?: string;
  size?: number;
}

interface Stamp {
  serverId: string;
  mc: string;
  loader?: ClientLoader;
  /** Pack version the settings (overrides) came from; they are copied again only when it changes. */
  packKey?: string;
  extras: ExtraFile[];
  /** Files srvMC put here; the player's own files are never touched. */
  managed: string[];
}

const STAMP = '.srvmc-client.json';
const MR_API = 'https://api.modrinth.com/v2';

export type Progress = (text: string, pct: number | null) => void;

/** The address players on this computer use. */
export function localAddress(port: number): string {
  return port === 25565 ? 'localhost' : `localhost:${port}`;
}

/** Forge build ids are "<mc>-<forge>"; older ones end with "-<mc>" again. */
export function forgeVersion(mc: string, build: string): string {
  return build.startsWith(`${mc}-`) ? build.slice(mc.length + 1) : build;
}

/** Arclight's build id is the jar name, which says which loader it is built on. */
function arclightLoader(build: string | undefined): LoaderType {
  return (/arclight-(forge|neoforge|fabric)-/.exec(build ?? '')?.[1] as LoaderType) ?? 'neoforge';
}

function fromPackLoader(l: PackLoader): ClientLoader {
  return { type: l.type, version: l.type === 'forge' ? forgeVersion(l.mc, l.build) : l.build };
}

const NO_CLIENT = new Set(['velocity', 'bedrock', 'bedrock-preview', 'hytale']);

export function canPlay(cfg: Pick<ServerConfig, 'type' | 'installed'>): boolean {
  return cfg.installed && !NO_CLIENT.has(cfg.type);
}

/** What a modpack adds for players, found once per pack version. */
interface PackPart {
  key: string;
  spec: ClientSpec;
  extras: ExtraFile[];
  /** Unpacked pack folders whose files go into the game folder (overrides, client-overrides). */
  overrideDirs: string[];
}

async function modrinthPack(cfg: ServerConfig, paths: Paths): Promise<PackPart> {
  const mp = cfg.modpack!;
  const version = await fetchJson<MrVersion>(`${MR_API}/version/${encodeURIComponent(mp.versionId)}`);
  const pack = version.files.find((f) => f.filename.endsWith('.mrpack')) ?? primaryFile(version);
  if (!pack) throw new UserError(t('The modpack has no .mrpack file.'));
  const file = await downloadToCache(paths, { url: pack.url, fileName: pack.filename.replace(/[^\w.+-]/g, '_'), sha1: pack.hashes.sha1, size: pack.size });
  const index = JSON.parse((await readJarEntries(file, new Set(['modrinth.index.json']))).get('modrinth.index.json') ?? 'null') as MrpackIndex | null;
  if (!index) throw new UserError(t('The modpack file is damaged (modrinth.index.json is missing).'));
  const loader = packLoader(index.dependencies);
  const extras: ExtraFile[] = [];
  for (const f of index.files) {
    // The server already has everything it runs; the client gets those from the server's folder.
    if (f.env?.server !== 'unsupported' || f.env?.client === 'unsupported') continue;
    const rel = safePackPath(f.path);
    const url = f.downloads.find((u) => u.startsWith('https://'));
    if (rel && url) extras.push({ rel, url, sha1: f.hashes.sha1, size: f.fileSize });
  }
  const root = await unpack(file, path.join(paths.cache, 'unpacked', `client-${version.id}`));
  return {
    key: `modrinth:${version.id}`,
    spec: { mc: loader.mc, loader: fromPackLoader({ ...loader, type: loader.type as LoaderType }) },
    extras,
    overrideDirs: [path.join(root, 'overrides'), path.join(root, 'client-overrides')],
  };
}

/** CurseForge classes players use: resource packs and shaders. */
const CF_FOLDER: Record<number, string> = { [CLASS.mod]: 'mods', 12: 'resourcepacks', 6552: 'shaderpacks' };

async function curseForgePack(cfg: ServerConfig, paths: Paths, progress: Progress): Promise<PackPart | null> {
  const mp = cfg.modpack!;
  const modId = Number(mp.projectId.replace(/^cf:/, ''));
  const fileId = Number(mp.versionId);
  const file = await getFile(modId, fileId);
  const url = cfDownloadUrl(file);
  // A pack only its website may hand out: the game is built from the server's mods alone.
  if (!url) return null;
  const zip = await downloadToCache(paths, { url, fileName: cfFileName(file), sha1: cfSha1(file), size: file.fileLength, headers: cfDownloadHeaders(url) });
  const manifest = JSON.parse((await readJarEntries(zip, new Set(['manifest.json']))).get('manifest.json') ?? 'null') as {
    minecraft: { version: string; modLoaders: { id: string; primary?: boolean }[] };
    files: { projectID: number; fileID: number; required?: boolean }[];
    overrides?: string;
  } | null;
  if (!manifest?.minecraft) throw new UserError(t('The modpack file is damaged (manifest.json is missing).'));
  const mc = manifest.minecraft.version;
  const primary = manifest.minecraft.modLoaders.find((l) => l.primary) ?? manifest.minecraft.modLoaders[0];
  const loader = primary ? manifestLoader(mc, primary.id) : null;

  progress(t('Finding the player files of the modpack'), null);
  const wanted = manifest.files.filter((f) => f.required !== false);
  const [files, mods] = await Promise.all([getFiles(wanted.map((f) => f.fileID)), getMods([...new Set(wanted.map((f) => f.projectID))])]);
  const byMod = new Map(mods.map((m) => [m.id, m]));
  const extras: ExtraFile[] = [];
  const picked = files.filter((f) => {
    const cls = byMod.get(f.modId)?.classId ?? CLASS.mod;
    return cls === CLASS.mod ? cfClientOnly(f) : cls in CF_FOLDER;
  });
  const onModrinth = await identifyHashes(picked.map((f) => cfSha1(f)).filter((h): h is string => !!h)).catch(() => ({}) as Record<string, MrVersion>);
  for (const f of picked) {
    const sha1 = cfSha1(f);
    const mr = sha1 ? onModrinth[sha1] : undefined;
    const mrFile = mr?.files.find((x) => x.hashes.sha1 === sha1);
    const src = mrFile?.url ?? cfDownloadUrl(f);
    // Files only the CurseForge website hands out are left out of the game (resource packs, menus…).
    if (!src) continue;
    extras.push({ rel: `${CF_FOLDER[byMod.get(f.modId)?.classId ?? CLASS.mod]}/${cfFileName(f)}`, url: src, sha1, size: f.fileLength });
  }
  const root = await unpack(zip, path.join(paths.cache, 'unpacked', `client-cf-${file.id}`));
  return {
    key: `curseforge:${file.id}`,
    spec: { mc, loader: loader ? fromPackLoader(loader) : undefined },
    extras,
    overrideDirs: [path.join(root, manifest.overrides ?? 'overrides')],
  };
}

/** The loader of a plain (not modpack) server, from its config. */
async function serverSpec(inst: ServerInstance): Promise<ClientSpec> {
  const cfg = inst.cfg;
  const mc = cfg.version;
  const type = cfg.type === 'modpack' ? cfg.modpack?.loader : cfg.type;
  switch (type) {
    case 'fabric':
    case 'quilt':
    case 'neoforge':
      if (cfg.build && cfg.type !== 'modpack') return { mc, loader: { type, version: cfg.build } };
      break;
    case 'forge':
      if (cfg.build && cfg.type !== 'modpack') return { mc, loader: { type, version: forgeVersion(mc, cfg.build) } };
      break;
    case 'arclight': {
      // Arclight runs mods of its loader; the client gets that loader's recommended build.
      const loader = arclightLoader(cfg.build);
      const plan = await (loader === 'forge' ? forge : loader === 'fabric' ? fabric : neoforge).plan(mc);
      return { mc, loader: { type: loader, version: loader === 'forge' ? forgeVersion(mc, plan.build) : plan.build } };
    }
    case 'vanilla':
    case 'paper':
    case 'purpur':
    case 'spigot':
      return { mc };
    default:
      break;
  }
  // Modpacks without their pack (Technic, or the pack could not be fetched): the server's files tell.
  const found = await detectLoader(inst.dir, mc);
  if (found) return { mc: found.mc || mc, loader: fromPackLoader({ ...found, mc: found.mc || mc }) };
  if (type === 'fabric' || type === 'quilt' || type === 'forge' || type === 'neoforge') throw new UserError(t('Could not tell which loader version the server runs.'));
  return { mc };
}

const sideCache = new Map<string, boolean>();

/** Mods the server runs that players need too: everything except mods marked server-only. */
async function serverMods(dir: string): Promise<string[]> {
  const modsDir = path.join(dir, 'mods');
  const jars = (await readdir(modsDir).catch(() => [] as string[])).filter((f) => /\.jar$/i.test(f));
  const keep: string[] = [];
  const hashes = new Map<string, string>();
  for (const f of jars) {
    if ((await readJarMeta(path.join(modsDir, f))).serverOnly) continue;
    keep.push(f);
    hashes.set(f, await hashFile(path.join(modsDir, f), 'sha1'));
  }
  // Modrinth knows which side a project runs on, by file hash.
  const unknown = [...new Set(hashes.values())].filter((h) => !sideCache.has(h));
  if (unknown.length) {
    try {
      const found = await identifyHashes(unknown);
      const projects = await getProjects([...new Set(Object.values(found).map((v) => v.project_id))]);
      const serverOnly = new Set(projects.filter((p) => p.client_side === 'unsupported').map((p) => p.id));
      for (const h of unknown) sideCache.set(h, !!found[h] && serverOnly.has(found[h]!.project_id));
    } catch {
      // Without Modrinth every mod goes to the client; a server-only mod there is harmless.
    }
  }
  return keep.filter((f) => !sideCache.get(hashes.get(f)!));
}

async function readStamp(gameDir: string): Promise<Stamp | null> {
  return readFile(path.join(gameDir, STAMP), 'utf8').then((s) => JSON.parse(s) as Stamp, () => null);
}

const sizeOf = (p: string) => stat(p).then((s) => s.size, () => -1);

/** Copies a folder's files over the game folder, for a pack's settings. Mods only when they are player-only. */
async function copyOverrides(from: string, to: string, serverJars: Set<string>): Promise<number> {
  let n = 0;
  const walk = async (rel: string): Promise<void> => {
    for (const e of await readdir(path.join(from, rel), { withFileTypes: true }).catch(() => [])) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!safePackPath(r)) continue;
      if (e.isDirectory()) {
        await walk(r);
        continue;
      }
      if (/^mods\//i.test(r) && /\.jar$/i.test(r)) {
        // A pack's own copy of a mod the server runs could be older than the server's: the server's wins.
        if (serverJars.has(e.name) || !(await readJarMeta(path.join(from, r))).clientOnly) continue;
      }
      const out = path.join(to, ...r.split('/'));
      await mkdir(path.dirname(out), { recursive: true });
      await cp(path.join(from, ...r.split('/')), out, { force: true });
      n++;
    }
  };
  await walk('');
  return n;
}

export interface Prepared {
  spec: ClientSpec;
  gameDir: string;
  /** Mods (file names) srvMC put in, for launchers that rebuild their own instance. */
  mods: string[];
}

/**
 * Fills `gameDir` with what the server needs on the player's side and returns the game's version
 * and loader. Runs again on every Play: new server mods come in, removed ones go.
 */
export async function prepareClient(inst: ServerInstance, paths: Paths, gameDir: string, progress: Progress): Promise<Prepared> {
  const cfg = inst.cfg;
  if (!canPlay(cfg)) throw new UserError(t('The game can only be started for Java servers.'));
  await mkdir(gameDir, { recursive: true });
  const stamp = await readStamp(gameDir);
  progress(t('Checking the mods of the server'), null);

  // A modpack's player files come from the pack itself, once per pack version.
  let pack: PackPart | null = null;
  const mp = cfg.modpack;
  const packKey = mp && (mp.source === 'modrinth' || mp.source === 'curseforge') ? `${mp.source}:${mp.versionId}` : undefined;
  let spec: ClientSpec;
  let extras: ExtraFile[];
  if (packKey && stamp?.packKey === packKey) {
    spec = { mc: stamp.mc, loader: stamp.loader };
    extras = stamp.extras;
  } else {
    if (packKey) {
      progress(t('Getting the modpack for the game'), null);
      try {
        pack = mp!.source === 'modrinth' ? await modrinthPack(cfg, paths) : await curseForgePack(cfg, paths, progress);
      } catch (err) {
        inst.pushLog('system', t('Play: the modpack could not be fetched ({error}); the game gets the server\'s mods only.', { error: (err as Error).message }));
      }
    }
    spec = pack?.spec.loader ? pack.spec : await serverSpec(inst);
    extras = pack?.extras ?? [];
  }

  const jars = spec.loader ? await serverMods(inst.dir) : [];
  const desired = new Map<string, { from?: string; dl?: DownloadSpec }>();
  for (const f of jars) desired.set(`mods/${f}`, { from: path.join(inst.dir, 'mods', f) });
  for (const e of extras) {
    if (desired.has(e.rel)) continue;
    desired.set(e.rel, { dl: { url: e.url, fileName: path.posix.basename(e.rel), sha1: e.sha1, size: e.size } });
  }

  // Files srvMC put here before and the server no longer has.
  for (const rel of stamp?.managed ?? []) {
    if (!desired.has(rel) && safePackPath(rel)) await rm(path.join(gameDir, ...rel.split('/')), { force: true });
  }

  let i = 0;
  for (const [rel, src] of desired) {
    i++;
    const out = path.join(gameDir, ...rel.split('/'));
    progress(t('Copying the game files · {i} of {n}', { i, n: desired.size }), Math.round((i / desired.size) * 100));
    let from = src.from;
    if (src.dl) {
      if (src.dl.size && (await sizeOf(out)) === src.dl.size) continue;
      from = await downloadToCache(paths, src.dl).catch(() => undefined);
      if (!from) continue;
    }
    if (!from) continue;
    if ((await sizeOf(out)) === (await sizeOf(from))) continue;
    await mkdir(path.dirname(out), { recursive: true });
    await copyFile(from, out);
  }

  if (pack) {
    progress(t('Copying the settings of the modpack'), null);
    for (const dir of pack.overrideDirs) await copyOverrides(dir, gameDir, new Set(jars));
  }

  // The server in the multiplayer list, first, with its icon.
  const icon = await readFile(path.join(inst.dir, 'server-icon.png')).then((b) => b.toString('base64'), () => undefined);
  await upsertServer(path.join(gameDir, 'servers.dat'), { name: cfg.name, ip: localAddress(cfg.port), ...(icon && { icon }) }, [`localhost:${cfg.port}`, `127.0.0.1:${cfg.port}`]);

  const next: Stamp = { serverId: cfg.id, mc: spec.mc, loader: spec.loader, packKey: pack || stamp?.packKey === packKey ? packKey : undefined, extras, managed: [...desired.keys()] };
  await writeFile(path.join(gameDir, STAMP), JSON.stringify(next, null, 2), 'utf8');
  return { spec, gameDir, mods: jars };
}
