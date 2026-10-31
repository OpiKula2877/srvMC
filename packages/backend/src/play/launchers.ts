// Launchers on this computer: where they live, and the small files srvMC writes so they show the
// server's game (a launcher profile, a Prism instance).
import { spawn } from 'node:child_process';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PlayLauncher, PlayLauncherInfo, PlaySettings } from '@srvmc/shared';
import type { ClientSpec } from './client.ts';

export type LauncherId = Exclude<PlayLauncher, 'auto'>;
type External = Exclude<LauncherId, 'srvmc' | 'folder'>;

const exists = (p: string) => access(p).then(
  () => true,
  () => false,
);

const env = (k: string, fallback: string) => process.env[k] || fallback;
const home = os.homedir();
const appData = () => env('APPDATA', path.join(home, 'AppData', 'Roaming'));
const localAppData = () => env('LOCALAPPDATA', path.join(home, 'AppData', 'Local'));
const programFiles = () => env('ProgramFiles', 'C:\\Program Files');
const programFilesX86 = () => env('ProgramFiles(x86)', 'C:\\Program Files (x86)');

export const minecraftDir = () => path.join(appData(), '.minecraft');

/** The Microsoft Store edition of the official launcher. */
const STORE_PACKAGE = 'Microsoft.4297127D64EC6_8wekyb3d8bbwe';

function candidates(id: External): string[] {
  switch (id) {
    case 'official':
      return [
        path.join(programFilesX86(), 'Minecraft Launcher', 'MinecraftLauncher.exe'),
        path.join(programFiles(), 'Minecraft Launcher', 'MinecraftLauncher.exe'),
        'C:\\XboxGames\\Minecraft Launcher\\Content\\Minecraft.exe',
      ];
    case 'sklauncher':
      return [path.join(localAppData(), 'Programs', 'SKlauncher', 'SKlauncher.exe'), path.join(programFiles(), 'SKlauncher', 'SKlauncher.exe'), path.join(minecraftDir(), 'SKlauncher.exe')];
    case 'prism':
      return [path.join(localAppData(), 'Programs', 'PrismLauncher', 'prismlauncher.exe'), path.join(programFiles(), 'PrismLauncher', 'prismlauncher.exe')];
    case 'modrinth':
      return [
        path.join(localAppData(), 'Programs', 'Modrinth App', 'Modrinth App.exe'),
        path.join(localAppData(), 'Modrinth App', 'Modrinth App.exe'),
        path.join(programFiles(), 'Modrinth App', 'Modrinth App.exe'),
      ];
    case 'curseforge':
      return [path.join(localAppData(), 'Programs', 'CurseForge Windows', 'CurseForge.exe'), path.join(programFiles(), 'CurseForge Windows', 'CurseForge.exe')];
    case 'atlauncher':
      return [path.join(appData(), 'ATLauncher', 'ATLauncher.exe'), path.join(localAppData(), 'Programs', 'ATLauncher', 'ATLauncher.exe')];
  }
}

const NAMES: Record<LauncherId, string> = {
  srvmc: 'srvMC',
  official: 'Minecraft Launcher',
  sklauncher: 'SKlauncher',
  prism: 'Prism Launcher',
  modrinth: 'Modrinth App',
  curseforge: 'CurseForge',
  atlauncher: 'ATLauncher',
  folder: '',
};

export const ORDER: LauncherId[] = ['srvmc', 'official', 'sklauncher', 'prism', 'modrinth', 'curseforge', 'atlauncher', 'folder'];

/** The launcher's program: the path the user set, else the first place it usually installs to. */
export async function findLauncher(id: External, settings: PlaySettings): Promise<string | undefined> {
  const own = settings.paths[id];
  if (own && (await exists(own))) return own;
  for (const p of candidates(id)) if (await exists(p)) return p;
  if (id === 'official' && (await exists(path.join(localAppData(), 'Packages', STORE_PACKAGE)))) return `shell:AppsFolder\\${STORE_PACKAGE}!Minecraft`;
  return undefined;
}

export async function detectLaunchers(settings: PlaySettings): Promise<PlayLauncherInfo[]> {
  return Promise.all(
    ORDER.map(async (id): Promise<PlayLauncherInfo> => {
      if (id === 'srvmc' || id === 'folder') return { id, name: NAMES[id], installed: true };
      const p = await findLauncher(id, settings);
      return { id, name: NAMES[id], installed: !!p, ...(p && { path: p }) };
    }),
  );
}

export const launcherName = (id: LauncherId) => NAMES[id];

/** Starts a program without waiting for it; a .jar runs with `java`. */
export function startProgram(exe: string, args: string[] = [], java?: string): void {
  if (exe.startsWith('shell:')) {
    spawn('explorer.exe', [exe], { detached: true, stdio: 'ignore' }).unref();
    return;
  }
  const [cmd, all] = /\.jar$/i.test(exe) ? [java ?? 'javaw', ['-jar', exe, ...args]] : [exe, args];
  spawn(cmd, all, { cwd: path.dirname(exe), detached: true, stdio: 'ignore' }).unref();
}

/** Opens a file, folder or link the way a double-click in Explorer would. */
export function openWithShell(target: string): void {
  spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
}

/** Shows a file selected in Explorer. */
export function revealFile(file: string): void {
  spawn('explorer.exe', [`/select,${file}`], { detached: true, stdio: 'ignore' }).unref();
}

// ---- the official launcher (and SKlauncher, which reads the same files) ----

export interface ProfileInput {
  key: string;
  name: string;
  versionId: string;
  gameDir: string;
  ramMb: number;
  /** Base64 PNG of the server icon. */
  icon?: string;
}

/**
 * Adds or updates the server's profile in the launcher's profile files. Marking it as just used
 * makes the launcher pick it, so the player only clicks Play.
 */
export async function writeLauncherProfile(mcDir: string, p: ProfileInput): Promise<void> {
  const files = ['launcher_profiles.json', 'launcher_profiles_microsoft_store.json'];
  const present = (await Promise.all(files.map((f) => exists(path.join(mcDir, f))))).some(Boolean);
  for (const f of files) {
    const file = path.join(mcDir, f);
    if (present && !(await exists(file))) continue;
    const json = JSON.parse(await readFile(file, 'utf8').catch(() => '{}')) as { profiles?: Record<string, Record<string, unknown>> };
    json.profiles ??= {};
    const now = new Date().toISOString();
    json.profiles[p.key] = {
      ...json.profiles[p.key],
      name: p.name,
      type: 'custom',
      lastVersionId: p.versionId,
      gameDir: p.gameDir,
      javaArgs: `-Xmx${p.ramMb}M -XX:+UnlockExperimentalVMOptions -XX:+UseG1GC -XX:G1NewSizePercent=20 -XX:G1ReservePercent=20 -XX:MaxGCPauseMillis=50 -XX:G1HeapRegionSize=32M`,
      icon: p.icon ? `data:image/png;base64,${p.icon}` : 'Grass',
      created: (json.profiles[p.key]?.created as string | undefined) ?? now,
      lastUsed: now,
    };
    await mkdir(mcDir, { recursive: true });
    await writeFile(file, JSON.stringify(json, null, 2), 'utf8');
  }
}

// ---- Prism Launcher ----

/** Prism keeps its data next to the program when it runs portable. */
export async function prismDataDir(exe: string | undefined): Promise<string> {
  if (exe && (await exists(path.join(path.dirname(exe), 'portable.txt')))) return path.dirname(exe);
  return path.join(appData(), 'PrismLauncher');
}

/** Prism's components: it fills in the rest (intermediary mappings, LWJGL) by itself. */
export function prismComponents(spec: ClientSpec): { uid: string; version: string; important?: boolean }[] {
  const out: { uid: string; version: string; important?: boolean }[] = [{ uid: 'net.minecraft', version: spec.mc, important: true }];
  const l = spec.loader;
  if (!l) return out;
  const uid = { fabric: 'net.fabricmc.fabric-loader', quilt: 'org.quiltmc.quilt-loader', forge: 'net.minecraftforge', neoforge: 'net.neoforged' }[l.type];
  // Old Forge builds repeat the game version at the end ("10.13.4.1614-1.7.10"); Prism lists them without it.
  out.push({ uid, version: l.type === 'forge' ? l.version.replace(new RegExp(`-${spec.mc.replace(/\./g, '\\.')}$`), '') : l.version });
  return out;
}

export async function writePrismInstance(instDir: string, name: string, spec: ClientSpec, ramMb: number): Promise<void> {
  await mkdir(instDir, { recursive: true });
  const cfgFile = path.join(instDir, 'instance.cfg');
  const old = await readFile(cfgFile, 'utf8').catch(() => '');
  const keep = old.split(/\r?\n/).filter((l) => l && !/^(InstanceType|name|OverrideMemory|MaxMemAlloc|iconKey)=/.test(l));
  const iconKey = /^iconKey=(.*)$/m.exec(old)?.[1] ?? 'grass';
  await writeFile(cfgFile, ['[General]', ...keep.filter((l) => l !== '[General]'), 'InstanceType=OneSix', `name=${name}`, `iconKey=${iconKey}`, 'OverrideMemory=true', `MaxMemAlloc=${ramMb}`, ''].join('\n'), 'utf8');
  await writeFile(path.join(instDir, 'mmc-pack.json'), JSON.stringify({ components: prismComponents(spec), formatVersion: 1 }, null, 2), 'utf8');
}

// ---- instances srvMC made in other launchers ----

/** Finds a game folder under `root/<instance>/<sub>` that carries srvMC's stamp for this server. */
export async function findStampedInstance(root: string, serverId: string, sub = ''): Promise<string | undefined> {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = path.join(root, name, sub);
    const stamp = await readFile(path.join(dir, '.srvmc-client.json'), 'utf8').then((s) => JSON.parse(s) as { serverId?: string }, () => null);
    if (stamp?.serverId === serverId) return dir;
  }
  return undefined;
}

export const modrinthProfiles = async () => {
  for (const d of ['ModrinthApp', 'com.modrinth.theseus']) {
    const dir = path.join(appData(), d, 'profiles');
    if (await exists(dir)) return dir;
  }
  return path.join(appData(), 'ModrinthApp', 'profiles');
};

export const curseForgeInstances = () => path.join(home, 'curseforge', 'minecraft', 'Instances');

/** CurseForge's instance of a pack it installed itself (minecraftinstance.json names the project). */
export async function findCurseForgePack(projectId: number): Promise<string | undefined> {
  const root = curseForgeInstances();
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const meta = await readFile(path.join(root, name, 'minecraftinstance.json'), 'utf8').then((s) => JSON.parse(s) as { projectID?: number }, () => null);
    if (meta?.projectID === projectId) return path.join(root, name);
  }
  return undefined;
}

/** ATLauncher's instance name (instance.json), which its --launch option takes. */
export async function atlauncherInstanceName(dir: string): Promise<string> {
  const meta = await readFile(path.join(dir, 'instance.json'), 'utf8').then((s) => JSON.parse(s) as { launcher?: { name?: string } }, () => null);
  return meta?.launcher?.name ?? path.basename(dir);
}
