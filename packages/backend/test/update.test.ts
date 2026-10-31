import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makePaths } from '../src/paths.ts';
import { installerOf, UpdateService, type Release } from '../src/update.ts';

const release = (tag: string, extra: Partial<Release> = {}): Release => ({
  tag_name: tag,
  html_url: `https://github.com/OpiKula2877/srvMC/releases/tag/${tag}`,
  assets: [
    { name: 'latest.yml', browser_download_url: 'https://x/latest.yml', size: 1 },
    { name: `srvMC-Setup-${tag.slice(1)}.exe`, browser_download_url: `https://x/srvMC-Setup-${tag.slice(1)}.exe`, size: 100, digest: `sha256:${'a'.repeat(64)}` },
  ],
  ...extra,
});

describe('app updates', () => {
  it('finds the installer and its checksum in a release', () => {
    expect(installerOf(release('v1.2.0'))).toEqual({ version: '1.2.0', url: 'https://x/srvMC-Setup-1.2.0.exe', fileName: 'srvMC-Setup-1.2.0.exe', size: 100, sha256: 'a'.repeat(64) });
    expect(installerOf({ ...release('v1.2.0'), assets: [] })).toBeNull();
    expect(installerOf(release('nightly'))).toBeNull();
  });

  it('offers only a newer, published version', async () => {
    const paths = makePaths(path.join(os.tmpdir(), 'srvmc-update-test'));
    const check = async (current: string, r: Release) => new UpdateService(paths, current, undefined, async () => r).check();
    expect(await check('1.1.0', release('v1.2.0'))).toMatchObject({ current: '1.1.0', latest: '1.2.0', available: true, canInstall: false });
    expect((await check('1.1.0', release('v1.1.0'))).available).toBe(false);
    expect((await check('1.10.0', release('v1.9.0'))).available).toBe(false);
    expect((await check('1.1.0', release('v2.0.0', { prerelease: true }))).available).toBe(false);
  });

  it('installs only in the desktop app', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'srvmc-update-'));
    try {
      const svc = new UpdateService(makePaths(dir), '1.1.0', undefined, async () => release('v1.2.0'));
      await svc.check();
      await expect(svc.update()).rejects.toThrow('Only the desktop app');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
