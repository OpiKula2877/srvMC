import { useCallback, useEffect, useRef, useState } from 'react';
import type { PlayLauncher, PlaySettings, PlayState, ServerInfo } from '@srvmc/shared';
import { api } from '../api.ts';
import { RamPicker } from '../components/Controls.tsx';
import { Dropdown } from '../components/Dropdown.tsx';
import { Icon } from '../components/Icon.tsx';
import { useToast } from '../components/Overlays.tsx';
import { t } from '@srvmc/shared';

const NO_CLIENT = new Set(['velocity', 'bedrock', 'bedrock-preview', 'hytale']);
const EXTERNAL = ['official', 'sklauncher', 'prism', 'modrinth', 'curseforge', 'atlauncher'] as const;

export const canPlay = (s: ServerInfo) => s.installed && !NO_CLIENT.has(s.type);

const launcherLabel = (state: PlayState, id: PlayLauncher) =>
  id === 'auto' ? t('Automatic') : id === 'folder' ? t('Open the game folder') : (state.launchers.find((l) => l.id === id)?.name ?? id);

/**
 * "Play": gets the server's game ready and starts it in the chosen launcher. Only on the computer
 * srvMC runs on; the panel on a phone or another computer does not show it.
 */
export function PlayButton({ server }: { server: ServerInfo }) {
  const toast = useToast();
  const [state, setState] = useState<PlayState | null>(null);
  const [open, setOpen] = useState(false);
  const [settings, setSettings] = useState(false);
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  const load = useCallback(() => api.playState().then(setState).catch(() => setState(null)), []);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!open) return;
    void load();
    const down = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
    };
  }, [open, load]);

  if (!state?.available || !canPlay(server)) return null;

  const current: PlayLauncher = server.playLauncher ?? 'auto';
  const preparing = busy || !!server.play;

  const play = async (launcher?: PlayLauncher) => {
    setOpen(false);
    setBusy(true);
    try {
      const res = await api.play(server.id, launcher);
      toast('ok', launcher === 'folder' ? t('Game folder ready') : t('The game is on its way'), res.message);
    } catch (err) {
      toast('error', t('The game did not start'), (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const choose = async (launcher: PlayLauncher) => {
    setOpen(false);
    try {
      await api.setPlayLauncher(server.id, launcher);
      toast('ok', t('This server starts the game in: {launcher}', { launcher: launcherLabel(state, launcher === 'auto' ? state.settings.launcher : launcher) }));
    } catch (err) {
      toast('error', t('That did not work'), (err as Error).message);
    }
  };

  const options: PlayLauncher[] = ['auto', ...state.launchers.filter((l) => l.id !== 'folder').map((l) => l.id)];

  return (
    <div className="menu-wrap" ref={ref} style={{ display: 'flex' }}>
      <button type="button" className={server.status === 'running' ? 'btn primary' : 'btn'} style={{ borderTopRightRadius: 0, borderBottomRightRadius: 0 }} disabled={preparing} onClick={() => void play()}>
        <Icon name="game" size={18} />
        {preparing ? t('Preparing the game…') : t('Play')}
      </button>
      <button
        type="button"
        className={server.status === 'running' ? 'btn primary icon' : 'btn icon'}
        style={{ width: 38, borderTopLeftRadius: 0, borderBottomLeftRadius: 0, borderLeft: '1px solid rgba(0,0,0,.25)' }}
        aria-label={t('Choose where the game starts')}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={preparing}
        onClick={() => setOpen((o) => !o)}
      >
        <Icon name="chevron" size={16} strokeWidth={2.4} />
      </button>
      {open && (
        <div className="menu" role="menu" style={{ minWidth: 260 }}>
          <span className="muted small" style={{ padding: '6px 10px 4px' }}>
            {t('Start the game in')}
          </span>
          {options.map((id) => {
            const info = state.launchers.find((l) => l.id === id);
            const missing = id !== 'auto' && !info?.installed;
            return (
              <button key={id} type="button" role="menuitemradio" aria-checked={current === id} onClick={() => void choose(id)} style={missing ? { color: 'var(--faint)' } : undefined}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ width: 16, display: 'inline-flex' }}>{current === id && <Icon name="check" size={15} strokeWidth={2.4} />}</span>
                  {launcherLabel(state, id)}
                </span>
                <span className="k">{id === 'auto' ? (state.settings.launcher === 'auto' ? t('pack → its launcher') : launcherLabel(state, state.settings.launcher)) : missing ? t('not found') : ''}</span>
              </button>
            );
          })}
          <div style={{ height: 1, background: 'var(--line)', margin: '4px 0' }} />
          <button type="button" role="menuitem" onClick={() => void play('folder')}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Icon name="folder" size={15} />
              {t('Open the game folder')}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setSettings(true);
            }}
          >
            <span style={{ paddingLeft: 23 }}>{t('Game settings…')}</span>
          </button>
        </div>
      )}
      {settings && (
        <PlaySettingsDialog
          state={state}
          onClose={() => setSettings(false)}
          onSaved={(s) => {
            setState({ ...state, settings: s });
            setSettings(false);
            void load();
          }}
        />
      )}
    </div>
  );
}

function PlaySettingsDialog({ state, onClose, onSaved }: { state: PlayState; onClose: () => void; onSaved: (s: PlaySettings) => void }) {
  const toast = useToast();
  const [name, setName] = useState(state.settings.playerName);
  const [ram, setRam] = useState(state.settings.ramMb);
  const [launcher, setLauncher] = useState<PlayLauncher>(state.settings.launcher);
  const [paths, setPaths] = useState<PlaySettings['paths']>(state.settings.paths);
  const [maxMb, setMaxMb] = useState(16384);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void api.system().then((s) => setMaxMb(s.totalMemMb)).catch(() => undefined);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const valid = /^[A-Za-z0-9_]{3,16}$/.test(name);
  const save = async () => {
    setSaving(true);
    try {
      onSaved(await api.setPlaySettings({ playerName: name, ramMb: ram, launcher, paths }));
      toast('ok', t('Saved'));
    } catch (err) {
      toast('error', t('Could not save'), (err as Error).message);
      setSaving(false);
    }
  };

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog stack" role="dialog" aria-modal="true" aria-labelledby="play-settings-title" style={{ maxWidth: 560, gap: 16 }}>
        <h2 id="play-settings-title" style={{ fontSize: 18, fontWeight: 600 }}>
          {t('Game settings')}
        </h2>
        <Dropdown
          label={t('Start the game in (default for all servers)')}
          value={launcher}
          options={[
            { value: 'auto', label: t('Automatic'), hint: t('CurseForge and Modrinth packs in their own launcher, else srvMC') },
            ...state.launchers.filter((l) => l.id !== 'folder').map((l) => ({ value: l.id, label: l.name, hint: l.installed ? undefined : t('not found') })),
          ]}
          onChange={(v) => setLauncher(v as PlayLauncher)}
        />
        <label className="field">
          <span className="label">{t('Player name when srvMC starts the game')}</span>
          <input className="input mono" value={name} maxLength={16} onChange={(e) => setName(e.target.value)} aria-invalid={!valid} />
          <span className="muted small">
            {valid ? t('An unpaid (offline) account: it joins servers that let unpaid accounts in. Paid accounts follow once Microsoft approves srvMC.') : t('3 to 16 letters, digits or underscores.')}
          </span>
        </label>
        <RamPicker id="play-ram" label={t('Memory for the game')} valueMb={ram} maxMb={maxMb} onChange={setRam} />
        <details>
          <summary className="muted" style={{ cursor: 'pointer', fontSize: 13 }}>
            {t('Where the launchers are')}
          </summary>
          <div className="stack" style={{ gap: 10, marginTop: 10 }}>
            {EXTERNAL.map((id) => {
              const info = state.launchers.find((l) => l.id === id);
              return (
                <label key={id} className="field">
                  <span className="label">{info?.name ?? id}</span>
                  <input
                    className="input mono"
                    style={{ fontSize: 12 }}
                    value={paths[id] ?? ''}
                    placeholder={info?.installed ? info.path : t('Not found – paste the path to the program')}
                    onChange={(e) => setPaths({ ...paths, [id]: e.target.value })}
                  />
                </label>
              );
            })}
          </div>
        </details>
        <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
          <button type="button" className="btn ghost" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!valid || saving} onClick={() => void save()}>
            {t('Save')}
          </button>
        </div>
      </div>
    </div>
  );
}
