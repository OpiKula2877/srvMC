// The Play button: picks the launcher, gets the server's game ready there and starts it.
import { readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PlayLauncher, PlayResult, PlaySettings, PlayState } from '@srvmc/shared';
import type { ServerInstance } from '../instance.ts';
import { ensureJava } from '../java.ts';
import type { ServerManager } from '../manager.ts';
import { javaMajorFor } from '../mojang.ts';
import type { Paths } from '../paths.ts';
import { readServerProperties } from '../properties.ts';
import { UserError } from '../providers/types.ts';
import { canPlay, prepareClient, type Progress } from './client.ts';
import { exportCurseForge, exportMrpack } from './export.ts';
import { launchDirect } from './launch.ts';
import {
  atlauncherInstanceName,
  curseForgeInstances,
  detectLaunchers,
  findCurseForgePack,
  findLauncher,
  findStampedInstance,
  launcherName,
  minecraftDir,
  modrinthProfiles,
  openWithShell,
  prismDataDir,
  revealFile,
  startProgram,
  writeLauncherProfile,
  writePrismInstance,
  type LauncherId,
} from './launchers.ts';
import { upsertServer } from './serversdat.ts';
import { installVersion } from './versions.ts';
import { t } from '@srvmc/shared';

const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

function defaultName(): string {
  const user = os.userInfo().username.replace(/[^A-Za-z0-9_]/g, '').slice(0, 16);
  return NAME_RE.test(user) ? user : 'Player';
}

/** A file name from the server name, for exports and instance folders. */
const safeName = (s: string) => s.replace(/[^\w .()+-]/g, '_').trim().slice(0, 48) || 'server';

export class PlayService {
  private readonly file: string;
  private settings: PlaySettings = { launcher: 'auto', playerName: defaultName(), ramMb: 4096, paths: {} };
  private readonly busy = new Set<string>();

  constructor(
    private readonly manager: ServerManager,
    private readonly paths: Paths,
  ) {
    this.file = path.join(paths.root, 'play.json');
  }

  async load(): Promise<void> {
    const saved = await readFile(this.file, 'utf8').then((s) => JSON.parse(s) as Partial<PlaySettings>, (): Partial<PlaySettings> => ({}));
    this.settings = { ...this.settings, ...saved, paths: { ...saved.paths } };
  }

  async state(available: boolean): Promise<PlayState> {
    return { available, settings: this.settings, launchers: await detectLaunchers(this.settings) };
  }

  async save(patch: Partial<PlaySettings>): Promise<PlaySettings> {
    if (patch.playerName !== undefined && !NAME_RE.test(patch.playerName)) throw new UserError(t('A player name has 3 to 16 letters, digits or underscores.'));
    this.settings = { ...this.settings, ...patch, paths: { ...this.settings.paths, ...patch.paths } };
    for (const [k, v] of Object.entries(this.settings.paths)) if (!v) delete this.settings.paths[k as keyof PlaySettings['paths']];
    await writeFile(this.file, JSON.stringify(this.settings, null, 2), 'utf8');
    return this.settings;
  }

  /** srvMC's own game folder for a server (also used by the official launcher and the folder option). */
  gameDir(id: string): string {
    return path.join(this.paths.root, 'clients', id);
  }

  private async onlineMode(inst: ServerInstance): Promise<boolean> {
    return (await readServerProperties(inst.dir)).values.get('online-mode') !== 'false';
  }

  /** The launcher this server's game starts in. "auto": the pack's own launcher, else one that suits. */
  private async pick(inst: ServerInstance, override?: PlayLauncher): Promise<LauncherId> {
    const want = override && override !== 'auto' ? override : (inst.cfg.playLauncher ?? this.settings.launcher);
    if (want !== 'auto') return want;
    const found = new Set((await detectLaunchers(this.settings)).filter((l) => l.installed).map((l) => l.id));
    const source = inst.cfg.modpack?.source;
    if (source === 'curseforge' && found.has('curseforge')) return 'curseforge';
    if (source === 'modrinth' && found.has('modrinth')) return 'modrinth';
    // srvMC signs in only unpaid accounts; a server for paid accounts needs a launcher that signs in.
    if (await this.onlineMode(inst)) for (const l of ['official', 'prism', 'sklauncher'] as const) if (found.has(l)) return l;
    return 'srvmc';
  }

  async play(id: string, override?: PlayLauncher): Promise<PlayResult> {
    const inst = this.manager.get(id);
    if (!canPlay(inst.cfg)) throw new UserError(t('The game can only be started for Java servers.'));
    if (this.busy.has(id)) throw new UserError(t('The game is already being prepared.'));
    this.busy.add(id);
    const progress: Progress = (text, pct) => inst.setPlay({ step: 'play', text, pct });
    try {
      const launcher = await this.pick(inst, override);
      progress(t('Getting the game ready for {launcher}', { launcher: launcherName(launcher) || t('the folder') }), null);
      // The game is ready long after the server: start the server now, so it is up when the game is.
      if (inst.status === 'stopped' || inst.status === 'crashed') await this.manager.start(id).catch(() => undefined);
      const result = await this.run(inst, launcher, progress);
      inst.pushLog('system', t('Play: {message}', { message: result.message }));
      return result;
    } finally {
      this.busy.delete(id);
      inst.setPlay(undefined);
    }
  }

  private installEnv(inst: ServerInstance, progress: Progress, mc: string) {
    return {
      paths: this.paths,
      java: async () => ensureJava(this.paths, await javaMajorFor(mc), progress),
      progress,
      log: (text: string) => inst.pushLog('system', text),
    };
  }

  private async exe(launcher: Exclude<LauncherId, 'srvmc' | 'folder'>): Promise<string> {
    const exe = await findLauncher(launcher, this.settings);
    if (!exe) throw new UserError(t('{launcher} is not installed on this computer. Install it, set where it is, or pick another launcher.', { launcher: launcherName(launcher) }));
    return exe;
  }

  private async run(inst: ServerInstance, launcher: LauncherId, progress: Progress): Promise<PlayResult> {
    const cfg = inst.cfg;
    const title = `srvMC - ${safeName(cfg.name)}`;
    const ramMb = this.settings.ramMb;
    switch (launcher) {
      case 'srvmc': {
        if (await this.onlineMode(inst)) {
          throw new UserError(t('This server lets in paid accounts only, and srvMC starts the game with an unpaid name. Allow unpaid accounts in Options, or pick a launcher that signs you in.'));
        }
        const gameDir = this.gameDir(cfg.id);
        const { spec } = await prepareClient(inst, this.paths, gameDir, progress);
        const root = path.join(this.paths.root, 'client-runtime');
        const versionId = await installVersion(root, spec, this.installEnv(inst, progress, spec.mc));
        await launchDirect({ paths: this.paths, root, versionId, gameDir, playerName: this.settings.playerName, ramMb, join: { host: 'localhost', port: cfg.port }, progress, log: (text) => inst.pushLog('system', text) });
        return { launcher, message: t('Minecraft is starting as {name} and joins the server by itself.', { name: this.settings.playerName }) };
      }

      case 'official':
      case 'sklauncher': {
        const exe = await this.exe(launcher);
        const gameDir = this.gameDir(cfg.id);
        const { spec } = await prepareClient(inst, this.paths, gameDir, progress);
        const mcDir = minecraftDir();
        const versionId = await installVersion(mcDir, spec, this.installEnv(inst, progress, spec.mc));
        const icon = await readFile(path.join(inst.dir, 'server-icon.png')).then((b) => b.toString('base64'), () => undefined);
        await writeLauncherProfile(mcDir, { key: `srvmc-${cfg.id}`, name: title, versionId, gameDir, ramMb, icon });
        const java = /\.jar$/i.test(exe) ? await ensureJava(this.paths, 21, progress) : undefined;
        startProgram(exe, [], java);
        return { launcher, message: t('{launcher} is opening with the profile "{name}". Click Play; the server is in Multiplayer.', { launcher: launcherName(launcher), name: title }) };
      }

      case 'prism': {
        const exe = await this.exe('prism');
        const instId = `srvmc-${cfg.id.slice(0, 8)}`;
        const instDir = path.join(await prismDataDir(exe), 'instances', instId);
        const { spec } = await prepareClient(inst, this.paths, path.join(instDir, '.minecraft'), progress);
        await writePrismInstance(instDir, title, spec, ramMb);
        startProgram(exe, ['--launch', instId, '--server', `localhost:${cfg.port}`]);
        return { launcher, message: t('Prism Launcher starts "{name}" and joins the server.', { name: title }) };
      }

      case 'modrinth':
      case 'atlauncher': {
        const exe = await this.exe(launcher);
        const root = launcher === 'modrinth' ? await modrinthProfiles() : path.join(path.dirname(exe), 'instances');
        const existing = await findStampedInstance(root, cfg.id);
        if (existing) {
          // The instance srvMC handed over before: bring its mods and server list up to date.
          await prepareClient(inst, this.paths, existing, progress);
          if (launcher === 'atlauncher') {
            startProgram(exe, ['--launch', await atlauncherInstanceName(existing)]);
            return { launcher, message: t('ATLauncher starts "{name}". The server is in Multiplayer.', { name: path.basename(existing) }) };
          }
          startProgram(exe);
          return { launcher, message: t('Modrinth App is opening. Play "{name}"; the server is in Multiplayer.', { name: path.basename(existing) }) };
        }
        const gameDir = this.gameDir(cfg.id);
        const { spec } = await prepareClient(inst, this.paths, gameDir, progress);
        progress(t('Packing the game for {launcher}', { launcher: launcherName(launcher) }), null);
        const file = path.join(this.paths.root, 'clients', 'exports', `${title}.mrpack`);
        await exportMrpack(gameDir, spec, title, file);
        if (launcher === 'modrinth') {
          openWithShell(file);
          return { launcher, file, message: t('Modrinth App is importing "{name}". Then click Play; next time srvMC updates it by itself.', { name: title }) };
        }
        revealFile(file);
        startProgram(exe);
        return { launcher, file, message: t('In ATLauncher import the file {file} (Add instance → Import). Next time srvMC starts it by itself.', { file: path.basename(file) }) };
      }

      case 'curseforge': {
        const mp = cfg.modpack;
        const exe = await findLauncher('curseforge', this.settings);
        if (mp?.source === 'curseforge') {
          const projectId = Number(mp.projectId.replace(/^cf:/, ''));
          const dir = await findCurseForgePack(projectId);
          if (dir) {
            await upsertServer(path.join(dir, 'servers.dat'), { name: cfg.name, ip: `localhost:${cfg.port}` });
            if (exe) startProgram(exe);
            else openWithShell('curseforge://');
            return { launcher, message: t('CurseForge is opening. Play "{name}"; the server is in Multiplayer.', { name: path.basename(dir) }) };
          }
          openWithShell(`curseforge://install?addonId=${projectId}&fileId=${encodeURIComponent(mp.versionId)}`);
          return { launcher, message: t('CurseForge installs the modpack. Click Play again when it is done, and srvMC adds the server to the list.') };
        }
        if (!exe) await this.exe('curseforge');
        const existing = await findStampedInstance(curseForgeInstances(), cfg.id);
        if (existing) {
          await prepareClient(inst, this.paths, existing, progress);
          startProgram(exe!);
          return { launcher, message: t('CurseForge is opening. Play "{name}"; the server is in Multiplayer.', { name: path.basename(existing) }) };
        }
        const gameDir = this.gameDir(cfg.id);
        const { spec } = await prepareClient(inst, this.paths, gameDir, progress);
        progress(t('Packing the game for {launcher}', { launcher: 'CurseForge' }), null);
        const file = path.join(this.paths.root, 'clients', 'exports', `${title}.zip`);
        await exportCurseForge(gameDir, spec, title, file);
        revealFile(file);
        startProgram(exe!);
        return { launcher, file, message: t('In CurseForge choose Create Custom Profile → Import and pick {file}. Next time srvMC updates it by itself.', { file: path.basename(file) }) };
      }

      case 'folder': {
        const gameDir = this.gameDir(cfg.id);
        await prepareClient(inst, this.paths, gameDir, progress);
        openWithShell(gameDir);
        return { launcher, message: t('The game folder is open: mods, settings and the server list are ready.') };
      }
    }
  }
}
