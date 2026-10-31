// App updates: srvMC looks for a newer release on GitHub, downloads its installer (checked against
// GitHub's SHA-256) and hands it to the desktop app, which quits and runs it.
import type { UpdateState } from '@srvmc/shared';
import { downloadToCache } from './download.ts';
import { fetchJson } from './http.ts';
import type { Paths } from './paths.ts';
import { compareVersions, UserError } from './providers/types.ts';
import { t } from '@srvmc/shared';

export const RELEASES = 'https://api.github.com/repos/OpiKula2877/srvMC/releases/latest';
const CHECK_EVERY = 6 * 60 * 60_000;

export interface Release {
  tag_name: string;
  html_url: string;
  draft?: boolean;
  prerelease?: boolean;
  assets: { name: string; browser_download_url: string; size: number; digest?: string | null }[];
}

/** The installer of a release and its version, or null when the release has none. */
export function installerOf(r: Release): { version: string; url: string; fileName: string; size: number; sha256?: string } | null {
  const version = r.tag_name.replace(/^v/, '');
  if (!/^\d+\.\d+\.\d+$/.test(version)) return null;
  const asset = r.assets.find((a) => /^srvMC-Setup-[\d.]+\.exe$/.test(a.name));
  if (!asset) return null;
  const sha256 = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1];
  return { version, url: asset.browser_download_url, fileName: asset.name, size: asset.size, ...(sha256 && { sha256 }) };
}

export class UpdateService {
  private release: Release | null = null;
  private state: Omit<UpdateState, 'current' | 'canInstall' | 'available' | 'latest' | 'url'> = { phase: 'idle' };
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly paths: Paths,
    private readonly current: string,
    /** Quits the app and runs the installer; only the desktop app can. */
    private readonly install?: (installer: string) => Promise<void>,
    private readonly load: () => Promise<Release> = () => fetchJson<Release>(RELEASES, { headers: { accept: 'application/vnd.github+json' } }),
  ) {}

  /** Checks now (a little after start) and every few hours. */
  start(): void {
    const tick = () => void this.check().catch(() => undefined);
    setTimeout(tick, 30_000).unref();
    this.timer = setInterval(tick, CHECK_EVERY);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  info(): UpdateState {
    const inst = this.release && installerOf(this.release);
    const available = !!inst && compareVersions(inst.version, this.current) > 0;
    return {
      current: this.current,
      ...(inst && { latest: inst.version }),
      available,
      ...(this.release && { url: this.release.html_url }),
      canInstall: !!this.install,
      ...this.state,
    };
  }

  async check(): Promise<UpdateState> {
    const r = await this.load();
    if (!r.draft && !r.prerelease) this.release = r;
    this.state = { ...this.state, checkedAt: Date.now() };
    return this.info();
  }

  /** Downloads the newer installer and hands it over; the app then quits. */
  async update(): Promise<void> {
    if (!this.install) throw new UserError(t('Only the desktop app can install updates.'));
    if (this.state.phase === 'downloading' || this.state.phase === 'installing') return;
    const info = this.info();
    const inst = this.release && installerOf(this.release);
    if (!info.available || !inst) throw new UserError(t('srvMC is up to date.'));
    this.state = { phase: 'downloading', pct: 0 };
    try {
      const file = await downloadToCache(this.paths, { url: inst.url, fileName: inst.fileName, sha256: inst.sha256, size: inst.size }, (done, total) => {
        this.state = { phase: 'downloading', pct: total ? Math.round((done / total) * 100) : null };
      });
      this.state = { phase: 'installing' };
      await this.install(file);
    } catch (err) {
      this.state = { phase: 'error', error: (err as Error).message };
      throw err;
    }
  }
}
