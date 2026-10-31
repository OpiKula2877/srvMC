import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { forgeVersion, localAddress } from '../src/play/client.ts';
import { curseForgeLoaders, mrpackDependencies } from '../src/play/export.ts';
import { libraryFiles, buildArgs } from '../src/play/launch.ts';
import { prismComponents, writeLauncherProfile } from '../src/play/launchers.ts';
import { encodeServersDat, parseServersDat, upsertServer } from '../src/play/serversdat.ts';
import { mavenPath, resolveVersion, rulesAllow, type VersionJson } from '../src/play/versions.ts';

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'srvmc-play-'));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe('servers.dat', () => {
  it('round-trips entries with strings and bytes', () => {
    const entries = [{ name: 'A', ip: 'a.example', acceptTextures: 1 }, { name: 'B', ip: 'localhost:25570', icon: 'iVBOR' }];
    expect(parseServersDat(encodeServersDat(entries))).toEqual(entries);
  });

  it('puts the server first and keeps the player\'s other servers', async () => {
    const file = path.join(await tmp(), 'servers.dat');
    await writeFile(file, encodeServersDat([{ name: 'Hypixel', ip: 'mc.hypixel.net' }, { name: 'Old name', ip: 'localhost:25566', icon: 'OLD' }]));
    await upsertServer(file, { name: 'My server', ip: 'localhost:25566' });
    expect(parseServersDat(await readFile(file))).toEqual([
      { name: 'My server', ip: 'localhost:25566', icon: 'OLD' },
      { name: 'Hypixel', ip: 'mc.hypixel.net' },
    ]);
  });

  it('starts a list when the game has none yet', async () => {
    const file = path.join(await tmp(), 'servers.dat');
    await upsertServer(file, { name: 'S', ip: 'localhost' });
    expect(parseServersDat(await readFile(file))).toEqual([{ name: 'S', ip: 'localhost' }]);
  });
});

describe('client spec helpers', () => {
  it('names the address and the Forge version', () => {
    expect(localAddress(25565)).toBe('localhost');
    expect(localAddress(25566)).toBe('localhost:25566');
    expect(forgeVersion('1.20.1', '1.20.1-47.2.0')).toBe('47.2.0');
    expect(forgeVersion('1.7.10', '1.7.10-10.13.4.1614-1.7.10')).toBe('10.13.4.1614-1.7.10');
  });

  it('writes the loader the way each launcher names it', () => {
    const spec = { mc: '1.7.10', loader: { type: 'forge' as const, version: '10.13.4.1614-1.7.10' } };
    expect(prismComponents(spec)).toEqual([
      { uid: 'net.minecraft', version: '1.7.10', important: true },
      { uid: 'net.minecraftforge', version: '10.13.4.1614' },
    ]);
    expect(mrpackDependencies({ mc: '1.21.1', loader: { type: 'fabric', version: '0.16.9' } })).toEqual({ minecraft: '1.21.1', 'fabric-loader': '0.16.9' });
    expect(curseForgeLoaders({ mc: '1.21.1', loader: { type: 'neoforge', version: '21.1.77' } })).toEqual([{ id: 'neoforge-21.1.77', primary: true }]);
    expect(curseForgeLoaders({ mc: '1.21.1' })).toEqual([]);
  });
});

describe('version json', () => {
  const win = { os: 'windows' as const, arch: 'x64' as const };

  it('applies Mojang rules: the last match wins', () => {
    expect(rulesAllow(undefined, win)).toBe(true);
    expect(rulesAllow([{ action: 'allow' }, { action: 'disallow', os: { name: 'osx' } }], win)).toBe(true);
    expect(rulesAllow([{ action: 'allow', os: { name: 'osx' } }], win)).toBe(false);
    expect(rulesAllow([{ action: 'allow', features: { is_quick_play_multiplayer: true } }], win, { is_quick_play_multiplayer: true })).toBe(true);
    expect(rulesAllow([{ action: 'allow', features: { is_demo_user: true } }], win)).toBe(false);
  });

  it('merges a loader version over vanilla, loader libraries first', async () => {
    const root = await tmp();
    const put = async (v: VersionJson) => {
      await mkdir(path.join(root, 'versions', v.id), { recursive: true });
      await writeFile(path.join(root, 'versions', v.id, `${v.id}.json`), JSON.stringify(v));
    };
    await put({
      id: '1.21.1',
      mainClass: 'net.minecraft.client.main.Main',
      assetIndex: { id: '17', url: 'https://x/17.json' },
      arguments: { game: ['--username', '${auth_player_name}'], jvm: ['-cp', '${classpath}'] },
      libraries: [
        { name: 'org.ow2.asm:asm:9.3', downloads: { artifact: { path: 'org/ow2/asm/asm/9.3/asm-9.3.jar', url: 'https://x/asm-9.3.jar' } } },
        { name: 'org.lwjgl:lwjgl:3.3.3', rules: [{ action: 'allow', os: { name: 'osx' } }], downloads: { artifact: { path: 'mac.jar', url: 'https://x/mac.jar' } } },
        { name: 'org.lwjgl:lwjgl:3.3.3', rules: [{ action: 'allow' }, { action: 'disallow', os: { name: 'osx' } }], downloads: { artifact: { path: 'win.jar', url: 'https://x/win.jar' } } },
      ],
    });
    await put({
      id: 'fabric-loader-0.16.9-1.21.1',
      inheritsFrom: '1.21.1',
      mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient',
      arguments: { game: [], jvm: ['-DFabricMcEmu= net.minecraft.client.main.Main '] },
      libraries: [{ name: 'org.ow2.asm:asm:9.7', url: 'https://maven.fabricmc.net/' }],
    });
    const v = await resolveVersion(root, 'fabric-loader-0.16.9-1.21.1', win);
    expect(v.mainClass).toBe('net.fabricmc.loader.impl.launch.knot.KnotClient');
    expect(v.jar).toBe('1.21.1');
    expect(v.assetIndex?.id).toBe('17');
    expect(v.libraries!.map((l) => l.name)).toEqual(['org.ow2.asm:asm:9.7', 'org.lwjgl:lwjgl:3.3.3']);
    expect(libraryFiles(v.libraries!, 'windows', 'x64').map((l) => l.path)).toEqual([mavenPath('org.ow2.asm:asm:9.7'), 'win.jar']);
  });

  it('finds old-style natives by classifier', () => {
    const files = libraryFiles(
      [{ name: 'org.lwjgl.lwjgl:lwjgl-platform:2.9.4', natives: { windows: 'natives-windows-${arch}' }, downloads: { classifiers: { 'natives-windows-64': { path: 'n64.jar', url: 'https://x/n64.jar' } } } }],
      'windows',
      'x64',
    );
    expect(files).toEqual([{ url: 'https://x/n64.jar', path: 'n64.jar', sha1: undefined, size: undefined, natives: true, classpath: false }]);
  });

  it('joins the server with quick play on new versions and --server on old ones', () => {
    const vars = { auth_player_name: 'Steve', classpath: 'a.jar', natives_directory: 'n', quickPlayMultiplayer: 'localhost:25566' };
    const modern: VersionJson = {
      id: '1.21.1',
      mainClass: 'M',
      arguments: { game: ['--username', '${auth_player_name}', { rules: [{ action: 'allow', features: { is_quick_play_multiplayer: true } }], value: ['--quickPlayMultiplayer', '${quickPlayMultiplayer}'] }], jvm: ['-cp', '${classpath}'] },
    };
    expect(buildArgs(modern, vars, { ramMb: 4096, join: { host: 'localhost', port: 25566 } })).toEqual(['-Xmx4096M', '-Xms512M', '-cp', 'a.jar', 'M', '--username', 'Steve', '--quickPlayMultiplayer', 'localhost:25566']);
    const old: VersionJson = { id: '1.12.2', mainClass: 'M', minecraftArguments: '--username ${auth_player_name}' };
    expect(buildArgs(old, vars, { ramMb: 2048, join: { host: 'localhost', port: 25566 } })).toEqual(['-Xmx2048M', '-Xms512M', '-Djava.library.path=n', '-cp', 'a.jar', 'M', '--username', 'Steve', '--server', 'localhost', '--port', '25566']);
  });
});

describe('launcher profile', () => {
  it('adds the server\'s profile next to the player\'s own and marks it as just used', async () => {
    const mc = await tmp();
    await writeFile(path.join(mc, 'launcher_profiles.json'), JSON.stringify({ profiles: { mine: { name: 'Mine', type: 'custom' } }, settings: { keep: true } }));
    await writeLauncherProfile(mc, { key: 'srvmc-1', name: 'srvMC - S', versionId: '1.21.1', gameDir: 'C:\\g', ramMb: 4096 });
    const json = JSON.parse(await readFile(path.join(mc, 'launcher_profiles.json'), 'utf8'));
    expect(json.settings).toEqual({ keep: true });
    expect(json.profiles.mine.name).toBe('Mine');
    expect(json.profiles['srvmc-1']).toMatchObject({ name: 'srvMC - S', lastVersionId: '1.21.1', gameDir: 'C:\\g', type: 'custom', icon: 'Grass' });
  });
});
