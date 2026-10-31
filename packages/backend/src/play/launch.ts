// srvMC starts the game itself: libraries, natives, assets and the client jar into a shared folder,
// then Java with the version's arguments. The account is an offline (unpaid) one for now.
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, cp, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import yauzl from 'yauzl';
import { fetchOk } from '../http.ts';
import { ensureJava } from '../java.ts';
import { guessJavaMajor, normalizeJavaMajor } from '../mojang.ts';
import type { Paths } from '../paths.ts';
import { UserError } from '../providers/types.ts';
import { offlineUuid } from '../uuid.ts';
import { argsOf, currentPlatform, fillArg, hasQuickPlay, mavenPath, resolveVersion, type Library, type VersionJson } from './versions.ts';
import { t } from '@srvmc/shared';

const exists = (p: string) => access(p).then(
  () => true,
  () => false,
);

/** Downloads `url` to `dest` unless a file of the right size is there already. */
async function fetchFile(url: string, dest: string, sha1?: string, size?: number): Promise<void> {
  const st = await stat(dest).catch(() => null);
  if (st?.isFile() && (size === undefined || st.size === size)) return;
  await mkdir(path.dirname(dest), { recursive: true });
  const res = await fetchOk(url, { timeoutMs: 10 * 60_000 });
  if (!res.body) throw new Error(`Empty response for ${url}`);
  const part = `${dest}.${randomBytes(4).toString('hex')}.part`;
  const hash = createHash('sha1');
  try {
    await pipeline(
      Readable.fromWeb(res.body as WebReadableStream<Uint8Array>),
      async function* (src: AsyncIterable<Buffer>) {
        for await (const chunk of src) {
          hash.update(chunk);
          yield chunk;
        }
      },
      createWriteStream(part),
    );
    if (sha1 && hash.digest('hex') !== sha1.toLowerCase()) throw new Error(`Checksum mismatch for ${path.basename(dest)}`);
    await rename(part, dest);
  } catch (err) {
    await rm(part, { force: true });
    throw err;
  }
}

/** Runs `fn` over `items`, `n` at a time. */
async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

const NATIVE_FILE = /\.(dll|so|dylib|jnilib)$/i;

/** Native libraries (LWJGL's DLLs) go flat into one folder the game is pointed at. */
function extractNatives(jar: string, dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    yauzl.open(jar, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      zip.on('entry', (entry: yauzl.Entry) => {
        if (!NATIVE_FILE.test(entry.fileName) || entry.fileName.startsWith('META-INF/')) return zip.readEntry();
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return zip.readEntry();
          pipeline(stream, createWriteStream(path.join(dir, path.posix.basename(entry.fileName)))).then(() => zip.readEntry(), reject);
        });
      });
      zip.on('end', () => resolve());
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

interface LibFile {
  url: string;
  path: string;
  sha1?: string;
  size?: number;
  natives: boolean;
  /** Old-style natives (a classifier jar) are only unpacked, never put on the classpath. */
  classpath: boolean;
}

/** Where each library comes from and whether it holds natives. */
export function libraryFiles(libs: Library[], os: string, arch: string): LibFile[] {
  const out: LibFile[] = [];
  for (const lib of libs) {
    // Old Forge lists libraries only the server needs.
    if ((lib as { clientreq?: boolean }).clientreq === false) continue;
    const art = lib.downloads?.artifact;
    if (art) out.push({ url: art.url, path: art.path, sha1: art.sha1, size: art.size, natives: lib.name.includes(':natives-'), classpath: true });
    else if (!lib.downloads && !lib.natives) {
      const base = (lib.url ?? 'https://libraries.minecraft.net/').replace(/\/?$/, '/');
      const p = mavenPath(lib.name);
      out.push({ url: base + p, path: p, sha1: lib.sha1, size: lib.size, natives: false, classpath: true });
    }
    const classifier = lib.natives?.[os]?.replace('${arch}', arch === 'x86' ? '32' : '64');
    if (classifier) {
      const c = lib.downloads?.classifiers?.[classifier];
      if (c) out.push({ url: c.url, path: c.path, sha1: c.sha1, size: c.size, natives: true, classpath: false });
      else {
        const p = mavenPath(`${lib.name}:${classifier}`);
        out.push({ url: (lib.url ?? 'https://libraries.minecraft.net/').replace(/\/?$/, '/') + p, path: p, natives: true, classpath: false });
      }
    }
  }
  return out;
}

interface AssetIndex {
  objects: Record<string, { hash: string; size: number }>;
  virtual?: boolean;
  map_to_resources?: boolean;
}

/** Downloads the game's sounds, languages and textures; returns the folder the game reads them from. */
async function ensureAssets(root: string, gameDir: string, v: VersionJson, progress: (text: string, pct: number | null) => void): Promise<string> {
  const assetsRoot = path.join(root, 'assets');
  const idx = v.assetIndex;
  if (!idx) return assetsRoot;
  const indexFile = path.join(assetsRoot, 'indexes', `${idx.id}.json`);
  await fetchFile(idx.url, indexFile, idx.sha1, idx.size);
  const index = JSON.parse(await readFile(indexFile, 'utf8')) as AssetIndex;
  const objects = Object.entries(index.objects);
  let done = 0;
  await pool(objects, 16, async ([, o]) => {
    const rel = `${o.hash.slice(0, 2)}/${o.hash}`;
    await fetchFile(`https://resources.download.minecraft.net/${rel}`, path.join(assetsRoot, 'objects', rel), o.hash, o.size);
    done++;
    if (done % 100 === 0) progress(t('Downloading the game sounds and textures · {i} of {n}', { i: done, n: objects.length }), Math.round((done / objects.length) * 100));
  });
  // Very old versions read assets by name from a plain folder.
  if (!index.virtual && !index.map_to_resources) return assetsRoot;
  const flat = index.map_to_resources ? path.join(gameDir, 'resources') : path.join(assetsRoot, 'virtual', idx.id);
  for (const [name, o] of objects) {
    const out = path.join(flat, ...name.split('/'));
    if (await exists(out)) continue;
    await mkdir(path.dirname(out), { recursive: true });
    await cp(path.join(assetsRoot, 'objects', o.hash.slice(0, 2), o.hash), out);
  }
  return flat;
}

export interface LaunchOptions {
  paths: Paths;
  /** Shared folder with versions/, libraries/, assets/. */
  root: string;
  versionId: string;
  gameDir: string;
  playerName: string;
  ramMb: number;
  /** Joins this server right after the game starts. */
  join?: { host: string; port: number };
  progress: (text: string, pct: number | null) => void;
  log: (text: string) => void;
}

/** The full command line: Java options, main class, game options. */
export function buildArgs(v: VersionJson, vars: Record<string, string>, opts: { ramMb: number; join?: { host: string; port: number }; loggingArg?: string }): string[] {
  const p = currentPlatform();
  const quick = !!opts.join && hasQuickPlay(v);
  const features = { is_quick_play_multiplayer: quick };
  const jvm = v.arguments?.jvm ? argsOf(v.arguments.jvm, vars, p, features) : [`-Djava.library.path=${vars.natives_directory}`, '-cp', vars.classpath!];
  const game = v.arguments?.game ? argsOf(v.arguments.game, vars, p, features) : (v.minecraftArguments ?? '').split(/\s+/).filter(Boolean).map((a) => fillArg(a, vars));
  if (opts.join && !quick) game.push('--server', opts.join.host, '--port', String(opts.join.port));
  return [`-Xmx${opts.ramMb}M`, `-Xms${Math.min(512, opts.ramMb)}M`, ...(opts.loggingArg ? [opts.loggingArg] : []), ...jvm, v.mainClass!, ...game];
}

/** Gets everything the version needs and starts the game. Resolves once it is clearly running. */
export async function launchDirect(o: LaunchOptions): Promise<void> {
  const p = currentPlatform();
  const v = await resolveVersion(o.root, o.versionId, p);
  if (!v.mainClass) throw new UserError(t('The game version {id} is missing.', { id: o.versionId }));
  const major = normalizeJavaMajor(v.javaVersion?.majorVersion ?? guessJavaMajor(o.versionId));
  const java = await ensureJava(o.paths, major, (text, pct) => o.progress(text, pct));

  const libs = libraryFiles(v.libraries ?? [], p.os, p.arch);
  const libDir = path.join(o.root, 'libraries');
  let done = 0;
  await pool(libs, 8, async (l) => {
    const dest = path.join(libDir, ...l.path.split('/'));
    // Forge builds some of its libraries during install; those have no download address.
    if (!l.url) {
      if (!(await exists(dest))) throw new UserError(t('A library of the loader is missing: {name}', { name: l.path }));
    } else await fetchFile(l.url, dest, l.sha1, l.size);
    done++;
    o.progress(t('Downloading the game libraries · {i} of {n}', { i: done, n: libs.length }), Math.round((done / libs.length) * 100));
  });

  const natives = path.join(o.root, 'natives', o.versionId);
  await rm(natives, { recursive: true, force: true });
  await mkdir(natives, { recursive: true });
  for (const l of libs.filter((x) => x.natives)) await extractNatives(path.join(libDir, ...l.path.split('/')), natives);

  const jarId = v.jar ?? o.versionId;
  const clientJar = path.join(o.root, 'versions', jarId, `${jarId}.jar`);
  const client = v.downloads?.client;
  if (client) {
    o.progress(t('Downloading Minecraft'), null);
    await fetchFile(client.url, clientJar, client.sha1, client.size);
  }
  o.progress(t('Downloading the game sounds and textures'), null);
  const gameAssets = await ensureAssets(o.root, o.gameDir, v, o.progress);

  let loggingArg: string | undefined;
  const logging = v.logging?.client;
  if (logging) {
    const file = path.join(o.root, 'assets', 'log_configs', logging.file.id);
    await fetchFile(logging.file.url, file, logging.file.sha1, logging.file.size);
    loggingArg = logging.argument.replace('${path}', file);
  }

  const classpath = [...libs.filter((l) => l.classpath).map((l) => path.join(libDir, ...l.path.split('/'))), clientJar];
  const uuid = offlineUuid(o.playerName).replace(/-/g, '');
  const token = randomBytes(16).toString('hex');
  const vars: Record<string, string> = {
    auth_player_name: o.playerName,
    version_name: o.versionId,
    game_directory: o.gameDir,
    assets_root: path.join(o.root, 'assets'),
    game_assets: gameAssets,
    assets_index_name: v.assetIndex?.id ?? v.assets ?? 'legacy',
    auth_uuid: uuid,
    auth_access_token: token,
    auth_session: `token:${token}:${uuid}`,
    auth_xuid: '0',
    clientid: '',
    user_type: 'legacy',
    user_properties: '{}',
    version_type: 'srvMC',
    natives_directory: natives,
    launcher_name: 'srvMC',
    launcher_version: '1',
    classpath: [...new Set(classpath)].join(path.delimiter),
    classpath_separator: path.delimiter,
    library_directory: libDir,
    quickPlayMultiplayer: o.join ? `${o.join.host}:${o.join.port}` : '',
  };
  const args = buildArgs(v, vars, { ramMb: o.ramMb, join: o.join, loggingArg });

  await mkdir(path.join(o.gameDir, 'logs'), { recursive: true });
  const logFile = path.join(o.gameDir, 'logs', 'srvmc-launch.log');
  const out = await open(logFile, 'w');
  // javaw has no console window.
  const javaw = process.platform === 'win32' ? path.join(path.dirname(java), 'javaw.exe') : java;
  const exe = (await exists(javaw)) ? javaw : java;
  o.progress(t('Starting the game'), null);
  const child = spawn(exe, args, { cwd: o.gameDir, detached: true, stdio: ['ignore', out.fd, out.fd], windowsHide: false });
  o.log(t('Play: Minecraft {version} started as {name} (Java {java}).', { version: o.versionId, name: o.playerName, java: major }));
  // A game that dies within seconds did not start; its log says why.
  const code = await new Promise<number | null | 'running'>((resolve) => {
    const timer = setTimeout(() => resolve('running'), 12_000);
    child.once('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
    child.once('error', () => {
      clearTimeout(timer);
      resolve(-1);
    });
  });
  await out.close();
  if (code === 'running') {
    child.unref();
    return;
  }
  if (code === 0) return;
  const tail = (await readFile(logFile, 'utf8').catch(() => '')).split(/\r?\n/).filter((l) => /error|exception|caused by/i.test(l)).slice(-3).join(' · ');
  throw new UserError(t('The game closed right after starting (code {code}). {details}', { code: String(code), details: tail || t('The log is in {file}.', { file: logFile }) }));
}
