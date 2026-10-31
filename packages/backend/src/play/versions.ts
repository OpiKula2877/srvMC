// Game versions in a launcher folder (versions/, libraries/): the vanilla version json, Fabric and
// Quilt profiles, and Forge/NeoForge through their own installer. Used for srvMC's own launch and
// to give the official launcher (or SKlauncher) a version it can start.
import { createWriteStream } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { downloadToCache } from '../download.ts';
import { fetchJson } from '../http.ts';
import { runJava } from '../installer.ts';
import { readJarEntries } from '../jarmeta.ts';
import { getManifest } from '../mojang.ts';
import type { Paths } from '../paths.ts';
import { UserError } from '../providers/types.ts';
import type { ClientSpec } from './client.ts';
import { t } from '@srvmc/shared';

export interface Library {
  name: string;
  url?: string;
  sha1?: string;
  size?: number;
  downloads?: {
    artifact?: { path: string; url: string; sha1?: string; size?: number };
    classifiers?: Record<string, { path: string; url: string; sha1?: string; size?: number }>;
  };
  natives?: Record<string, string>;
  extract?: { exclude?: string[] };
  rules?: Rule[];
}

export interface Rule {
  action: 'allow' | 'disallow';
  os?: { name?: string; arch?: string; version?: string };
  features?: Record<string, boolean>;
}

export type Arg = string | { rules?: Rule[]; value: string | string[] };

export interface VersionJson {
  id: string;
  inheritsFrom?: string;
  type?: string;
  mainClass?: string;
  jar?: string;
  minecraftArguments?: string;
  arguments?: { game?: Arg[]; jvm?: Arg[] };
  libraries?: Library[];
  assetIndex?: { id: string; url: string; sha1?: string; size?: number };
  assets?: string;
  downloads?: { client?: { url: string; sha1?: string; size?: number } };
  javaVersion?: { majorVersion: number };
  logging?: { client?: { argument: string; file: { id: string; url: string; sha1?: string; size?: number } } };
}

export const versionFile = (root: string, id: string) => path.join(root, 'versions', id, `${id}.json`);

const exists = (p: string) => access(p).then(
  () => true,
  () => false,
);

async function writeVersion(root: string, json: VersionJson): Promise<void> {
  const file = versionFile(root, json.id);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(json, null, 2), 'utf8');
}

export async function readVersion(root: string, id: string): Promise<VersionJson> {
  const text = await readFile(versionFile(root, id), 'utf8').catch(() => null);
  if (!text) throw new UserError(t('The game version {id} is missing.', { id }));
  return JSON.parse(text) as VersionJson;
}

/** The vanilla version json, from Mojang (kept when already there). */
async function ensureVanilla(root: string, mc: string): Promise<void> {
  if (await exists(versionFile(root, mc))) return;
  const entry = (await getManifest()).versions.find((v) => v.id === mc);
  if (!entry) throw new UserError(t('Minecraft {version} is not in Mojang\'s version list.', { version: mc }));
  await writeVersion(root, await fetchJson<VersionJson>(entry.url));
}

/** Maven coordinates ("group:artifact:version[:classifier][@ext]") to a path under libraries/. */
export function mavenPath(name: string): string {
  const [coords, ext = 'jar'] = name.split('@') as [string, string?];
  const [group, artifact, version, classifier] = coords.split(':');
  if (!group || !artifact || !version) throw new Error(`Bad library name: ${name}`);
  return `${group.replace(/\./g, '/')}/${artifact}/${version}/${artifact}-${version}${classifier ? `-${classifier}` : ''}.${ext}`;
}

function extractEntry(zipFile: string, entryName: string, out: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipFile, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err || !zip) return reject(err);
      let found = false;
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName !== entryName) return zip.readEntry();
        found = true;
        zip.openReadStream(entry, (e, stream) => {
          if (e || !stream) return reject(e);
          mkdir(path.dirname(out), { recursive: true })
            .then(() => pipeline(stream, createWriteStream(out)))
            .then(() => {
              zip.close();
              resolve(true);
            }, reject);
        });
      });
      zip.on('end', () => {
        if (!found) resolve(false);
      });
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

const FORGE_MAVEN = 'https://maven.minecraftforge.net/net/minecraftforge/forge';
const NEO_MAVEN = 'https://maven.neoforged.net/releases/net/neoforged/neoforge';

export interface InstallEnv {
  paths: Paths;
  /** Java for the game version (Forge's installer runs on it). */
  java: () => Promise<string>;
  progress: (text: string, pct: number | null) => void;
  log: (text: string) => void;
}

/** Runs the Forge/NeoForge installer for the client, or unpacks an old (pre-1.13) one by hand. */
async function installForge(root: string, spec: ClientSpec, env: InstallEnv): Promise<string> {
  const { type, version } = spec.loader!;
  const full = type === 'forge' ? `${spec.mc}-${version}` : version;
  const url = type === 'forge' ? `${FORGE_MAVEN}/${full}/forge-${full}-installer.jar` : `${NEO_MAVEN}/${full}/neoforge-${full}-installer.jar`;
  env.progress(t('Downloading the {loader} installer', { loader: type === 'forge' ? 'Forge' : 'NeoForge' }), null);
  const installer = await downloadToCache(env.paths, { url, fileName: path.posix.basename(url) });
  const profile = JSON.parse((await readJarEntries(installer, new Set(['install_profile.json']))).get('install_profile.json') ?? 'null') as {
    version?: string;
    versionInfo?: VersionJson;
    install?: { path?: string; filePath?: string; target?: string };
  } | null;
  if (!profile) throw new UserError(t('The {loader} installer is damaged.', { loader: type }));

  // Old installers carry the version json and the universal jar; no installer run needed.
  if (profile.versionInfo) {
    const id = profile.install?.target ?? profile.versionInfo.id;
    await ensureVanilla(root, spec.mc);
    await writeVersion(root, { ...profile.versionInfo, id });
    if (profile.install?.path && profile.install.filePath) {
      const out = path.join(root, 'libraries', ...mavenPath(profile.install.path).split('/'));
      if (!(await exists(out))) await extractEntry(installer, profile.install.filePath, out);
    }
    return id;
  }

  const id = profile.version;
  if (!id) throw new UserError(t('The {loader} installer is damaged.', { loader: type }));
  if (await exists(versionFile(root, id))) return id;
  // The installer refuses a folder without a launcher profile file.
  const profiles = path.join(root, 'launcher_profiles.json');
  if (!(await exists(profiles)) && !(await exists(path.join(root, 'launcher_profiles_microsoft_store.json')))) {
    await mkdir(root, { recursive: true });
    await writeFile(profiles, JSON.stringify({ profiles: {} }, null, 2), 'utf8');
  }
  env.progress(t('The {loader} installer is working (it downloads libraries, this takes a while)', { loader: type === 'forge' ? 'Forge' : 'NeoForge' }), null);
  let lines = 0;
  await runJava(await env.java(), ['-jar', installer, '--installClient', root], {
    cwd: path.dirname(installer),
    onLine: (l) => {
      lines++;
      if (/^\s*(\[?ERROR|SEVERE|Exception in|Caused by)/.test(l)) env.log(l);
      if (lines % 25 === 0) env.progress(t('The installer is working · {n} steps', { n: lines }), null);
    },
  });
  if (!(await exists(versionFile(root, id)))) throw new UserError(t('The {loader} installer did not create the game version.', { loader: type }));
  return id;
}

/** Makes the version the spec needs available in `root` and returns its id. */
export async function installVersion(root: string, spec: ClientSpec, env: InstallEnv): Promise<string> {
  env.progress(t('Getting Minecraft {version}', { version: spec.mc }), null);
  await ensureVanilla(root, spec.mc);
  const loader = spec.loader;
  if (!loader) return spec.mc;
  if (loader.type === 'fabric' || loader.type === 'quilt') {
    const meta = loader.type === 'fabric' ? 'https://meta.fabricmc.net/v2' : 'https://meta.quiltmc.org/v3';
    const json = await fetchJson<VersionJson>(`${meta}/versions/loader/${encodeURIComponent(spec.mc)}/${encodeURIComponent(loader.version)}/profile/json`);
    await writeVersion(root, json);
    return json.id;
  }
  return installForge(root, spec, env);
}

// ---- reading a version for launch ----

export interface Platform {
  os: 'windows' | 'osx' | 'linux';
  arch: 'x86' | 'x64' | 'arm64';
}

export function currentPlatform(): Platform {
  return {
    os: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux',
    arch: process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'x86' : 'x64',
  };
}

/** Mojang's rules: the last matching rule decides; without rules everything is allowed. */
export function rulesAllow(rules: Rule[] | undefined, p: Platform, features: Record<string, boolean> = {}): boolean {
  if (!rules?.length) return true;
  let allowed = false;
  for (const r of rules) {
    let match = true;
    if (r.os?.name && r.os.name !== p.os) match = false;
    if (r.os?.arch && r.os.arch !== p.arch) match = false;
    if (r.features && Object.entries(r.features).some(([k, v]) => !!features[k] !== v)) match = false;
    if (match) allowed = r.action === 'allow';
  }
  return allowed;
}

/** Library identity without the version, so a loader's newer copy replaces the game's. */
function libKey(name: string): string {
  const [group, artifact, , classifier] = name.split('@')[0]!.split(':');
  return `${group}:${artifact}${classifier ? `:${classifier}` : ''}`;
}

/** Merges a version with the ones it inherits from (Fabric/Forge on top of vanilla), keeping this system's libraries. */
export async function resolveVersion(root: string, id: string, p: Platform = currentPlatform()): Promise<VersionJson> {
  const chain: VersionJson[] = [];
  let cur: string | undefined = id;
  while (cur && chain.length < 5) {
    const v = await readVersion(root, cur);
    chain.push(v);
    cur = v.inheritsFrom;
  }
  const merged: VersionJson = { id };
  const libs: Library[] = [];
  const seen = new Set<string>();
  // Child first: its libraries win and come first on the classpath.
  for (const v of chain) {
    for (const lib of v.libraries ?? []) {
      // Old versions list a library once per system; only the one for this system counts.
      if (!rulesAllow(lib.rules, p)) continue;
      const key = libKey(lib.name);
      if (seen.has(key) && !lib.natives) continue;
      seen.add(key);
      libs.push(lib);
    }
  }
  for (const v of [...chain].reverse()) {
    merged.mainClass = v.mainClass ?? merged.mainClass;
    merged.minecraftArguments = v.minecraftArguments ?? merged.minecraftArguments;
    merged.assetIndex = v.assetIndex ?? merged.assetIndex;
    merged.assets = v.assets ?? merged.assets;
    merged.downloads = v.downloads ?? merged.downloads;
    merged.javaVersion = v.javaVersion ?? merged.javaVersion;
    merged.logging = v.logging ?? merged.logging;
    merged.type = v.type ?? merged.type;
    if (v.arguments) {
      merged.arguments = {
        game: [...(merged.arguments?.game ?? []), ...(v.arguments.game ?? [])],
        jvm: [...(merged.arguments?.jvm ?? []), ...(v.arguments.jvm ?? [])],
      };
    }
  }
  merged.libraries = libs;
  // The client jar comes from the vanilla version at the bottom of the chain.
  merged.jar = chain.find((v) => v.jar)?.jar ?? chain[chain.length - 1]!.id;
  return merged;
}

/** Fills ${…} placeholders; unknown ones stay as they are. */
export function fillArg(arg: string, vars: Record<string, string>): string {
  return arg.replace(/\$\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}

/** The arguments of one list (game or jvm) that apply here, placeholders filled. */
export function argsOf(list: Arg[] | undefined, vars: Record<string, string>, p: Platform, features: Record<string, boolean>): string[] {
  const out: string[] = [];
  for (const a of list ?? []) {
    if (typeof a === 'string') out.push(fillArg(a, vars));
    else if (rulesAllow(a.rules, p, features)) for (const v of Array.isArray(a.value) ? a.value : [a.value]) out.push(fillArg(v, vars));
  }
  return out;
}

/** Whether the version understands --quickPlayMultiplayer (1.20 and newer). */
export function hasQuickPlay(v: VersionJson): boolean {
  return JSON.stringify(v.arguments?.game ?? []).includes('quickPlayMultiplayer');
}
