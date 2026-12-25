import { useEffect, useState } from 'react';
import { getLang, LANGS, type Lang, type ServerInfo, type SystemInfo } from '@srvmc/shared';
import { can, useAuth } from '../auth.ts';
import { Dropdown } from '../components/Dropdown.tsx';
import { api } from '../api.ts';
import { Progress, StatusPill } from '../components/Controls.tsx';
import { Icon } from '../components/Icon.tsx';
import { useToast } from '../components/Overlays.tsx';
import { AddressBox, ServerTile } from '../components/ServerBits.tsx';
import { gb, isActive, mcVersion, typeName } from '../format.ts';
import { useLive } from '../live.ts';
import { coverVars } from '../cover.ts';
import { href } from '../router.ts';
import { t } from '@srvmc/shared';

function useTick(ms: number) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

function ServerRow({ server }: { server: ServerInfo }) {
  const toast = useToast();
  const points = useLive((s) => s.metrics[server.id]);
  const last = points?.at(-1);
  const [busy, setBusy] = useState(false);
  const active = isActive(server);
  const canStart = server.status === 'stopped' || server.status === 'crashed';

  const act = async () => {
    setBusy(true);
    try {
      await api.action(server.id, active ? 'stop' : 'start');
    } catch (err) {
      toast('error', active ? t('Stopping failed') : t('Starting failed'), (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={`srv-row${server.cover ? ' has-cover' : ''}`} style={coverVars(server)}>
      <ServerTile server={server} />
      <div style={{ minWidth: 0 }}>
        <a className="name" href={href({ page: 'server', id: server.id, tab: 'konzole' })}>
          {server.name}
        </a>
        <span className="muted" style={{ fontSize: 13 }}>
          {typeName(server)} {mcVersion(server)}
        </span>
      </div>
      <StatusPill server={server} />
      <span className="num players">{active ? t('{n} online', { n: server.players.length }) : ''}</span>
      <div className="ram">
        {active && last && (
          <>
            <span className="num" style={{ fontSize: 13 }}>
              {gb(last.memMb)} <span className="muted">{t('of {ram}', { ram: gb(server.ramMaxMb) })}</span>
            </span>
            <Progress pct={Math.min(100, Math.round((last.memMb / server.ramMaxMb) * 100))} />
          </>
        )}
      </div>
      <AddressBox server={server} />
      <button type="button" className={`btn sm go${active ? ' danger' : ''}`} disabled={busy || server.status === 'stopping' || (!active && !canStart)} onClick={act}>
        {active ? t('Stop') : server.status === 'installing' ? t('Installing…') : t('Start')}
      </button>
    </article>
  );
}

export function Overview({ system }: { system: SystemInfo | null }) {
  useTick(15_000);
  const toast = useToast();
  const auth = useAuth();
  const owner = can(auth, 'owner');
  const servers = useLive((s) => s.servers);
  const metrics = useLive((s) => s.metrics);
  const loaded = useLive((s) => s.loaded);
  const list = Object.values(servers).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const running = list.filter(isActive);
  const players = running.reduce((n, s) => n + s.players.length, 0);
  const usedMb = running.reduce((n, s) => n + (metrics[s.id]?.at(-1)?.memMb ?? 0), 0);

  return (
    <main className="main">
      <header className="section-head">
        <h1 className="h1">{t('My servers')}</h1>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
          {owner && (
            <div style={{ minWidth: 130 }}>
              <Dropdown
                ariaLabel={t('Language')}
                value={getLang()}
                options={LANGS.map((l) => ({ value: l.id, label: l.label }))}
                searchable={false}
                onChange={(v) =>
                  void api
                    .setLanguage(v as Lang)
                    .then(() => location.reload())
                    .catch((err: Error) => toast('error', t('Could not change the language'), err.message))
                }
              />
            </div>
          )}
          {can(auth, 'admin') && list.length > 0 && (
            <a className="btn primary" href={href({ page: 'new' })}>
              <Icon name="plus" size={16} />
              {t('New server')}
            </a>
          )}
        </div>
      </header>

      {list.length > 0 && (
        <dl className="figures" aria-label={t('Summary')}>
          <div>
            <dt>{t('Running')}</dt>
            <dd>
              {running.length} <small>{t('of {ram}', { ram: list.length })}</small>
            </dd>
          </div>
          <div>
            <dt>{t('Players online')}</dt>
            <dd>{players}</dd>
          </div>
          <div>
            <dt>{t('Server RAM')}</dt>
            <dd>
              {gb(usedMb)} {system && <small>{t('of {ram}', { ram: gb(system.totalMemMb) })}</small>}
            </dd>
          </div>
          <div>
            <dt>{t('Free space')}</dt>
            <dd>{system?.diskFreeMb == null ? '–' : gb(system.diskFreeMb)}</dd>
          </div>
        </dl>
      )}

      {loaded && list.length === 0 ? (
        <div className="empty">
          <span style={{ color: 'var(--green)' }}>
            <Icon name="bolt" size={28} strokeWidth={1.8} />
          </span>
          <h2 className="h2">{t('Nothing here yet')}</h2>
          <p className="muted">{t('Pick a type and a Minecraft version. srvMC downloads the server and Java and gets everything ready to start.')}</p>
          <a className="btn primary" href={href({ page: 'new' })}>
            {t('Create the first server')}
          </a>
        </div>
      ) : (
        <section aria-label={t('Server list')} className="srv-list">
          {list.map((s) => (
            <ServerRow key={s.id} server={s} />
          ))}
        </section>
      )}
    </main>
  );
}
