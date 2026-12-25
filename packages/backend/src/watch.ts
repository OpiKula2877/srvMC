// Watching a player in third person. The picture is BlueMap's 3D map, served through the panel so the
// panel's sign-in and roles apply, with BlueMap's own controls, markers and player list taken out:
// the page only ever learns about the watched player and whoever stands right next to them.
import http from 'node:http';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { t, type WatchLive, type WatchPlayer } from '@srvmc/shared';
import { fetchJson, fetchOk } from './http.ts';
import type { ServerManager } from './manager.ts';
import { UserError } from './providers/types.ts';

/** Others within this many blocks are drawn too: they are on the picture anyway. */
const NEARBY = 32;

interface MapPlayer {
  uuid: string;
  name: string;
  foreign?: boolean;
  position?: { x: number; y: number; z: number };
  rotation?: { yaw?: number; pitch?: number };
}

const round = (n: number | undefined) => Math.round((n ?? 0) * 100) / 100;

const toPlayer = (p: MapPlayer): WatchPlayer => ({
  uuid: p.uuid,
  name: p.name,
  x: round(p.position!.x),
  y: round(p.position!.y),
  z: round(p.position!.z),
  yaw: round(p.rotation?.yaw),
  pitch: round(p.rotation?.pitch),
});

/** The watched player's map and place, from what BlueMap reports per map; null when no map shows them. */
export function findWatched(maps: { map: string; players: MapPlayer[] }[], name: string): WatchLive {
  for (const { map, players } of maps) {
    const here = players.filter((p) => !p.foreign && p.position);
    const me = here.find((p) => p.name === name);
    if (!me) continue;
    const near = here.filter((p) => p !== me && Math.hypot(p.position!.x - me.position!.x, p.position!.y - me.position!.y, p.position!.z - me.position!.z) <= NEARBY);
    return { map, player: toPlayer(me), near: near.map(toPlayer) };
  }
  return { map: null, player: null, near: [] };
}

/** Only BlueMap's program and map tiles pass; live data (all players, markers) never does. */
export function mapPathAllowed(p: string): boolean {
  const parts = p.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..' || s.includes('\\') || s.includes('\0'))) return false;
  if (parts[0] === 'assets' || parts[0] === 'lang') return true;
  return parts[0] === 'maps' && parts[2] !== 'live' && parts[2] !== 'assets';
}

/** BlueMap's page without its interface and with srvMC's camera. */
export function watchPage(html: string): string {
  const inject = '<style>#app{display:none!important}html,body{background:#131217;overflow:hidden}*{cursor:default!important}</style><script src="/watch.js"></script>';
  return html.replace(/<link rel="manifest"[^>]*>/i, '').replace(/<\/head>/i, `${inject}</head>`);
}

/** BlueMap's settings with nothing remembered in the browser, no custom scripts and a view distance that suits one player. */
export function watchSettings(raw: Record<string, unknown>): Record<string, unknown> {
  return { ...raw, useCookies: false, scripts: [], styles: [], startLocation: undefined, defaultToFlatView: false, hiresSliderDefault: 160, lowresSliderDefault: 1500, mapDataRoot: 'maps', liveDataRoot: 'maps' };
}

export class WatchService {
  private readonly live = new Map<string, { at: number; data: Promise<{ map: string; players: MapPlayer[] }[]> }>();
  private readonly skins = new Map<string, Promise<{ png: Buffer; slim: boolean } | null>>();

  constructor(private readonly manager: ServerManager) {}

  private base(id: string): string {
    const inst = this.manager.get(id);
    if (!inst.cfg.bluemapPort) throw new UserError(t('Turn on the world map (BlueMap) first.'));
    if (inst.status !== 'running') throw new UserError(t('The server is not running.'));
    return `http://127.0.0.1:${inst.cfg.bluemapPort}`;
  }

  private async get(url: string): Promise<Response> {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
    if (!res?.ok) throw new UserError(t('The map is not ready yet.'));
    return res;
  }

  async page(id: string): Promise<string> {
    return watchPage(await (await this.get(`${this.base(id)}/`)).text());
  }

  async settings(id: string): Promise<Record<string, unknown>> {
    return watchSettings((await (await this.get(`${this.base(id)}/settings.json`)).json()) as Record<string, unknown>);
  }

  /** Positions of everyone, asked from BlueMap at most twice a second no matter how many people watch. */
  private everyone(id: string): Promise<{ map: string; players: MapPlayer[] }[]> {
    const cached = this.live.get(id);
    if (cached && Date.now() - cached.at < 450) return cached.data;
    const base = this.base(id);
    const data = (async () => {
      const settings = (await (await this.get(`${base}/settings.json`)).json()) as { maps?: string[]; liveDataRoot?: string };
      return Promise.all(
        (settings.maps ?? []).map(async (map) => {
          const body = (await this.get(`${base}/${settings.liveDataRoot ?? 'maps'}/${encodeURIComponent(map)}/live/players.json`)
            .then((r) => r.json())
            .catch(() => ({}))) as { players?: MapPlayer[] };
          return { map, players: Array.isArray(body.players) ? body.players : [] };
        }),
      );
    })();
    this.live.set(id, { at: Date.now(), data });
    data.catch(() => this.live.delete(id));
    return data;
  }

  async watched(id: string, name: string): Promise<WatchLive> {
    return findWatched(await this.everyone(id), name);
  }

  /** Paid accounts have their skin at Mojang (version 4 UUIDs); offline players get the drawn default. */
  skin(uuid: string): Promise<{ png: Buffer; slim: boolean } | null> {
    const id = uuid.replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{12}4[0-9a-f]{19}$/.test(id)) return Promise.resolve(null);
    const cached = this.skins.get(id);
    if (cached) return cached;
    const load = (async () => {
      const profile = await fetchJson<{ properties?: { name: string; value: string }[] }>(`https://sessionserver.mojang.com/session/minecraft/profile/${id}`);
      const value = profile.properties?.find((p) => p.name === 'textures')?.value;
      const skin = value && (JSON.parse(Buffer.from(value, 'base64').toString('utf8')) as { textures?: { SKIN?: { url: string; metadata?: { model?: string } } } }).textures?.SKIN;
      const hash = skin && /^https?:\/\/textures\.minecraft\.net\/texture\/([0-9a-f]+)$/.exec(skin.url)?.[1];
      if (!skin || !hash) return null;
      const res = await fetchOk(`https://textures.minecraft.net/texture/${hash}`, { timeoutMs: 10_000 });
      return { png: Buffer.from(await res.arrayBuffer()), slim: skin.metadata?.model === 'slim' };
    })().catch(() => {
      this.skins.delete(id);
      return null;
    });
    if (this.skins.size > 500) this.skins.clear();
    this.skins.set(id, load);
    return load;
  }

  /** Passes one file of the map through as it is, compression included. */
  proxy(id: string, file: string, reply: FastifyReply): Promise<void> {
    if (!mapPathAllowed(file)) {
      reply.code(404).send({ error: t('Not found.') });
      return Promise.resolve();
    }
    const url = `${this.base(id)}/${file.split('/').map(encodeURIComponent).join('/')}`;
    return new Promise((resolve) => {
      const req = http.get(url, { headers: { 'accept-encoding': 'gzip' }, timeout: 15_000 }, (res) => {
        for (const h of ['content-type', 'content-encoding', 'content-length', 'etag', 'last-modified']) {
          const v = res.headers[h];
          if (v) reply.header(h, v);
        }
        reply.header('cache-control', file.startsWith('maps/') ? 'no-cache' : 'private, max-age=3600');
        reply.code(res.statusCode ?? 502).send(res);
        resolve();
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', () => {
        if (!reply.sent) reply.code(502).send({ error: t('The map is not ready yet.') });
        resolve();
      });
    });
  }
}

export function registerWatchRoutes(app: FastifyInstance, watch: WatchService): void {
  app.get<{ Params: { id: string } }>('/api/servers/:id/watch/', async (req, reply) => {
    const html = await watch.page(req.params.id);
    // The map's page may load its own files and nothing else (BlueMap compiles its texts, hence unsafe-eval).
    return reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('content-security-policy', "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-eval'; worker-src 'self' blob:; frame-ancestors 'self'; form-action 'none'")
      .send(html);
  });
  app.get<{ Params: { id: string } }>('/api/servers/:id/watch/settings.json', async (req, reply) => reply.header('cache-control', 'no-store').send(await watch.settings(req.params.id)));
  app.get<{ Params: { id: string }; Querystring: { name?: string } }>('/api/servers/:id/watch/live', async (req, reply) =>
    reply.header('cache-control', 'no-store').send(await watch.watched(req.params.id, String(req.query.name ?? ''))),
  );
  app.get<{ Params: { id: string; uuid: string } }>('/api/servers/:id/watch/skin/:uuid', async (req, reply) => {
    const skin = await watch.skin(req.params.uuid);
    if (!skin) return reply.code(204).send();
    return reply.header('content-type', 'image/png').header('x-slim', skin.slim ? '1' : '0').header('cache-control', 'private, max-age=3600').send(skin.png);
  });
  app.get<{ Params: { id: string; '*': string } }>('/api/servers/:id/watch/*', async (req, reply) => {
    await watch.proxy(req.params.id, req.params['*'], reply);
    return reply;
  });
}
