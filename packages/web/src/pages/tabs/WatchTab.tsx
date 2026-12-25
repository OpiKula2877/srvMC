import { useCallback, useEffect, useRef, useState } from 'react';
import { t, type AddonState, type ServerInfo } from '@srvmc/shared';
import { api } from '../../api.ts';
import { can, useAuth } from '../../auth.ts';
import { Icon, Spinner } from '../../components/Icon.tsx';
import { nameColor } from '../../format.ts';
import { href } from '../../router.ts';

type Status = 'loading' | 'ready' | 'ok' | 'hidden' | 'underground' | 'offline';

const NOTE: Partial<Record<Status, (name: string) => string>> = {
  hidden: (name) => t('{name} is not on the map right now. Spectators and invisible players are not shown.', { name }),
  underground: (name) => t('{name} is underground. The map only has the surface, so you see the place from above.', { name }),
  offline: () => t('The map does not answer. Trying again…'),
};

/** Third-person view of a player on the server's 3D map. The camera cannot be moved. */
export function WatchTab({ server }: { server: ServerInfo }) {
  const auth = useAuth();
  const [addon, setAddon] = useState<AddonState | null>(null);
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const [reachable, setReachable] = useState(false);
  const [status, setStatus] = useState<Status>('loading');
  const [picked, setPicked] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const running = server.status === 'running';
  const players = server.players;
  const name = picked && players.includes(picked) ? picked : (players[0] ?? null);
  const usable = !!addon?.installed && !addon.needsConsent && !addon.pendingStart && running;

  useEffect(() => {
    let live = true;
    api
      .addons(server.id)
      .then((list) => live && setAddon(list.find((a) => a.id === 'bluemap') ?? null))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [server.id, server.status]);

  // BlueMap starts a little after the server does.
  useEffect(() => {
    setReachable(false);
    setReady(false);
    if (!usable) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const ask = () =>
      void fetch(api.watchUrl(server.id))
        .then((r) => r.ok)
        .catch(() => false)
        .then((ok) => {
          if (!live) return;
          if (ok) setReachable(true);
          else timer = setTimeout(ask, 3000);
        });
    ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [server.id, usable]);

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.source !== frame.current?.contentWindow || e.data?.type !== 'srvmc-watch') return;
      if (e.data.status === 'ready') setReady(true);
      else setStatus(e.data.status as Status);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    if (ready && name) frame.current?.contentWindow?.postMessage({ type: 'srvmc-watch-player', name }, location.origin);
  }, [ready, name]);

  const step = useCallback(
    (by: number) => {
      const at = players.indexOf(name ?? '');
      setPicked(players[(at + by + players.length) % players.length] ?? null);
    },
    [players, name],
  );

  if (!addon) return failed ? <p className="muted">{t('Could not load the map.')}</p> : <Spinner />;

  if (!addon.installed || addon.needsConsent) {
    return (
      <section className="card stack" style={{ gap: 12, alignItems: 'flex-start' }}>
        <h2 className="h2">{t('Watching players needs the world map')}</h2>
        <p className="muted" style={{ maxWidth: '62ch' }}>
          {addon.supported ? t('Turn on the world map (BlueMap). Then you can watch players here in third person.') : addon.reason}
        </p>
        {addon.supported && can(auth, 'manage') && (
          <a className="btn primary" href={href({ page: 'server', id: server.id, tab: 'mody' })}>
            {addon.installed ? t('Allow the download') : t('Turn on the map')}
          </a>
        )}
      </section>
    );
  }

  const empty = !running ? t('Start the server to watch players.') : addon.pendingStart ? t('Restart the server so the map can start.') : !players.length ? t('Nobody is playing right now.') : null;
  const note = name ? NOTE[status]?.(name) : undefined;
  const waiting = !empty && (!ready || status === 'loading');

  return (
    <section className="stack watching" style={{ gap: 14 }} aria-label={t('Watching players')}>
      <div className="watch">
        {usable && reachable && players.length > 0 && <iframe ref={frame} src={api.watchUrl(server.id)} title={t('Watching {name}', { name: name ?? '' })} tabIndex={-1} />}
        {(empty || waiting) && <div className="watch-cover">{empty ? <span>{empty}</span> : <><Spinner /><span>{t('Loading the map…')}</span></>}</div>}
        {!empty && !waiting && note && <div className="watch-note" role="status">{note}</div>}
        {!empty && name && (
          <div className="watch-bar">
            <button type="button" className="btn icon" aria-label={t('Previous player')} disabled={players.length < 2} onClick={() => step(-1)}>
              <Icon name="back" size={18} />
            </button>
            <strong>{name}</strong>
            <button type="button" className="btn icon" aria-label={t('Next player')} disabled={players.length < 2} onClick={() => step(1)}>
              <span style={{ display: 'grid', transform: 'scaleX(-1)' }}><Icon name="back" size={18} /></span>
            </button>
          </div>
        )}
      </div>
      {!empty && players.length > 1 && (
        <div className="watch-players" role="group" aria-label={t('Players')}>
          {players.map((p) => (
            <button key={p} type="button" aria-pressed={p === name} onClick={() => setPicked(p)}>
              <span className="initial" style={{ background: nameColor(p) }}>{p.replace(/^\./, '').slice(0, 1).toUpperCase()}</span>
              {p}
            </button>
          ))}
        </div>
      )}
      <p className="muted small" style={{ maxWidth: '75ch' }}>
        {t('The camera is locked behind the player and cannot be moved. New buildings show up once the map redraws them.')}
      </p>
    </section>
  );
}
