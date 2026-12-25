import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { need } from '../src/access.ts';
import type { ServerManager } from '../src/manager.ts';
import { findWatched, mapPathAllowed, WatchService, watchPage, watchSettings } from '../src/watch.ts';

const at = (name: string, x: number, foreign = false) => ({ uuid: `id-${name}`, name, foreign, position: { x, y: 64, z: 0 }, rotation: { yaw: 90, pitch: 5 } });

describe('watching a player', () => {
  it('finds the map the player is really in and only names those next to them', () => {
    const maps = [
      { map: 'world', players: [at('Alex', 0, true), at('Far', 0)] },
      { map: 'nether', players: [at('Alex', 10), at('Near', 20), at('Distant', 500), at('Far', 0, true)] },
    ];
    const live = findWatched(maps, 'Alex');
    expect(live.map).toBe('nether');
    expect(live.player).toMatchObject({ name: 'Alex', x: 10, yaw: 90 });
    expect(live.near.map((p) => p.name)).toEqual(['Near']);
    expect(findWatched(maps, 'Nobody')).toEqual({ map: null, player: null, near: [] });
  });

  it('passes the map and its program, never live data or anything outside', () => {
    for (const ok of ['assets/index-abc.js', 'lang/settings.conf', 'maps/world/settings.json', 'maps/world/tiles/0/x1/z-2.prbm']) expect(mapPathAllowed(ok)).toBe(true);
    for (const bad of ['maps/world/live/players.json', 'maps/world/live/markers.json', 'maps/world/assets/playerheads/x.png', 'maps/world/tiles/../live/players.json', 'maps//live/players.json', '../secret', 'sql.php', 'index.html', 'settings.json'])
      expect(mapPathAllowed(bad)).toBe(false);
  });

  it('takes BlueMap’s own interface and custom scripts out', () => {
    const page = watchPage('<html><head><link rel="manifest" href="m"></head><body></body></html>');
    expect(page).toContain('/watch.js');
    expect(page).not.toContain('manifest');
    expect(watchSettings({ maps: ['world'], scripts: ['x.js'], useCookies: true })).toMatchObject({ maps: ['world'], scripts: [], useCookies: false });
  });

  it('is for moderators and up', () => {
    expect(need('GET', '/api/servers/a/watch/')).toEqual({ cap: 'console', serverId: 'a' });
    expect(need('GET', '/api/servers/a/watch/live?name=x')).toEqual({ cap: 'console', serverId: 'a' });
  });
});

describe('the map behind the camera', () => {
  let server: http.Server | undefined;
  afterEach(() => server?.close());

  it('asks BlueMap once for many watchers', async () => {
    let asked = 0;
    server = http.createServer((req, res) => {
      if (req.url === '/settings.json') return res.end(JSON.stringify({ maps: ['world'], liveDataRoot: 'maps' }));
      asked++;
      res.end(JSON.stringify({ players: [at('Alex', 1)] }));
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const inst = { status: 'running', cfg: { bluemapPort: (server.address() as AddressInfo).port } };
    const watch = new WatchService({ get: () => inst } as unknown as ServerManager);
    const all = await Promise.all([watch.watched('a', 'Alex'), watch.watched('a', 'Alex'), watch.watched('a', 'Steve')]);
    expect(all.map((l) => l.player?.name)).toEqual(['Alex', 'Alex', undefined]);
    expect(asked).toBe(1);
    inst.status = 'stopped';
    await expect(watch.page('a')).rejects.toThrow();
  });
});
