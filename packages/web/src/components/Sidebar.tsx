import { Fragment, useEffect, useState } from 'react';
import { api } from '../api.ts';
import { can, ROLE_LABEL, useAuth } from '../auth.ts';
import { statusLook } from '../format.ts';
import { useLive } from '../live.ts';
import { href, type Route } from '../router.ts';
import { tabsFor } from '../tabs.ts';
import { Icon } from './Icon.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { UpdateButton } from './UpdateButton.tsx';
import { t } from '@srvmc/shared';

export function Sidebar({ route }: { route: Route }) {
  const servers = useLive((s) => s.servers);
  const connected = useLive((s) => s.connected);
  const list = Object.values(servers).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const activeId = route.page === 'server' ? route.id : null;
  const auth = useAuth();
  // On a phone the list folds into a menu; it closes whenever a page is picked.
  const [open, setOpen] = useState(false);
  const where = JSON.stringify(route);
  useEffect(() => setOpen(false), [where]);
  const owner = can(auth, 'owner');
  const [canRestart, setCanRestart] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [restarting, setRestarting] = useState(false);

  useEffect(() => {
    if (!owner) return;
    api
      .canRestart()
      .then((r) => setCanRestart(r.available))
      .catch(() => setCanRestart(false));
  }, [owner]);

  const restart = async () => {
    setRestarting(true);
    try {
      await api.restartApp();
    } catch {
      setRestarting(false);
      setConfirmRestart(false);
      return;
    }
    // The panel comes back once the app is up again.
    const wait = async () => {
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        if (await fetch('/api/auth/me').then((r) => r.ok, () => false)) return location.reload();
      }
    };
    setTimeout(() => void wait(), 3000);
  };

  return (
    <nav className={`sidebar${open ? ' open' : ''}`} aria-label={t('Servers')}>
      <div className="side-top">
        <a className="brand" href={href({ page: 'overview' })}>
          <img className="brand-mark" src="/brand.png" width={28} height={28} alt="" />
          <span className="brand-name">srvMC</span>
        </a>
        <button type="button" className="btn icon menu-btn" aria-label={open ? t('Close menu') : t('Open menu')} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Icon name={open ? 'close' : 'menu'} size={20} />
        </button>
      </div>
      <div className="side-body">
      <div className="side-list">
        <div className="side-head">
          <span className="side-label">{t('My servers')}</span>
          {can(auth, 'admin') && (
            <a className="btn ghost icon sm" href={href({ page: 'new' })} aria-label={t('New server')} title={t('New server')}>
              <Icon name="plus" size={16} />
            </a>
          )}
        </div>
        {list.length === 0 && <span className="muted small" style={{ padding: '0 10px' }}>{t('No servers yet')}</span>}
        {list.map((s) => (
          <Fragment key={s.id}>
            <a className={`side-link${s.id === activeId ? ' active' : ''}`} href={href({ page: 'server', id: s.id, tab: 'konzole' })}>
              <span className="dot" style={{ background: statusLook(s).dot }} title={statusLook(s).label} />
              <span className="name">{s.name}</span>
            </a>
            {route.page === 'server' && s.id === activeId && (
              <div className="side-sub" role="group" aria-label={t('Server sections')}>
                {tabsFor(s, auth).map((tab) => (
                  <a key={tab.id} className={tab.id === route.tab ? 'active' : undefined} aria-current={tab.id === route.tab ? 'page' : undefined} href={href({ page: 'server', id: s.id, tab: tab.id })}>
                    {tab.label}
                  </a>
                ))}
              </div>
            )}
          </Fragment>
        ))}
      </div>
      {auth?.user && (
        <div className="side-foot">
          {owner && <UpdateButton />}
          {owner && (
            <a className={`side-link${route.page === 'users' ? ' active' : ''}`} href={href({ page: 'users' })}>
              <Icon name="users" size={16} />
              <span className="name">{t('Users')}</span>
            </a>
          )}
          {owner && canRestart && (
            <button type="button" className="side-link" onClick={() => setConfirmRestart(true)}>
              <Icon name="restart" size={16} />
              <span className="name">{t('Restart the app')}</span>
            </button>
          )}
          {auth.user.id !== 'local' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 2px 0 10px' }}>
              <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
                <span style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{auth.user.name}</span>
                <span className="muted small">{ROLE_LABEL[auth.user.role]}</span>
              </span>
              <button type="button" className="btn ghost sm" onClick={() => void api.logout().finally(() => location.reload())}>
                {t('Sign out')}
              </button>
            </div>
          )}
        </div>
      )}
      {confirmRestart && (
        <ConfirmDialog
          title={t('Restart srvMC?')}
          text={t('Running servers stop safely and start again by themselves after the restart.')}
          confirmLabel={restarting ? t('Restarting…') : t('Restart')}
          busy={restarting}
          onCancel={() => setConfirmRestart(false)}
          onConfirm={() => void restart()}
        />
      )}
      {!connected && <span className="small" style={{ color: 'var(--amber-text)', padding: '8px 10px 0' }}>{t('Connecting to the core…')}</span>}
      </div>
    </nav>
  );
}
