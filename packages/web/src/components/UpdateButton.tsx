import { useEffect, useState } from 'react';
import type { UpdateState } from '@srvmc/shared';
import { api } from '../api.ts';
import { Icon } from './Icon.tsx';
import { ConfirmDialog, useToast } from './Overlays.tsx';
import { t } from '@srvmc/shared';

/** "Update to x.y.z" in the sidebar when GitHub has a newer srvMC; the owner sees it only. */
export function UpdateButton() {
  const toast = useToast();
  const [state, setState] = useState<UpdateState | null>(null);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .updateState()
        .then((s) => alive && setState(s))
        .catch(() => undefined);
    void load();
    // The core checks GitHub every few hours; the panel asks the core now and then.
    const timer = setInterval(load, 10 * 60_000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  // Follow the download; once the installer runs, wait for the new version to answer.
  const busy = state?.phase === 'downloading' || state?.phase === 'installing';
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => {
      void api.updateState().then(
        (s) => {
          if (s.current !== state!.current) return location.reload();
          setState(s);
          if (s.phase === 'error') toast('error', t('The update failed'), s.error);
        },
        () => undefined,
      );
    }, 1000);
    return () => clearInterval(timer);
  }, [busy, state?.current, toast]);

  if (!state?.available) return null;

  if (!state.canInstall) {
    return (
      <a className="side-link" href={state.url} target="_blank" rel="noreferrer" style={{ color: 'var(--green-text)' }}>
        <Icon name="download" size={16} />
        <span className="name">{t('srvMC {version} is out', { version: state.latest ?? '' })}</span>
      </a>
    );
  }

  const label =
    state.phase === 'downloading'
      ? t('Downloading the update · {pct} %', { pct: state.pct ?? 0 })
      : state.phase === 'installing'
        ? t('Installing the update…')
        : t('Update to {version}', { version: state.latest ?? '' });

  return (
    <>
      <button type="button" className="side-link" style={{ color: 'var(--green-text)' }} disabled={busy} onClick={() => setConfirm(true)}>
        <Icon name="download" size={16} />
        <span className="name">{label}</span>
      </button>
      {confirm && (
        <ConfirmDialog
          title={t('Update srvMC to {version}?', { version: state.latest ?? '' })}
          text={
            <>
              {t('srvMC downloads the update, stops the servers safely, installs it and starts again; running servers start again by themselves. Windows asks for admin rights.')}{' '}
              {state.url && (
                <a href={state.url} target="_blank" rel="noreferrer">
                  {t('What is new')}
                </a>
              )}
            </>
          }
          confirmLabel={t('Update')}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            api.installUpdate().then(setState, (err: Error) => toast('error', t('The update failed'), err.message));
          }}
        />
      )}
    </>
  );
}
