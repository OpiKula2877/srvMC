import { useEffect, useRef, useState } from 'react';
import { t, type ServerInfo } from '@srvmc/shared';
import { api } from '../../api.ts';
import { Icon, Spinner } from '../../components/Icon.tsx';
import { useToast } from '../../components/Overlays.tsx';
import { coverUrl, coverVars, matteColors, prepareCover } from '../../cover.ts';

/** The picture behind the server's page and the colour it fades into. */
export function CoverCard({ server }: { server: ServerInfo }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [colors, setColors] = useState<string[]>([]);
  const url = coverUrl(server);

  useEffect(() => {
    if (!url) return setColors([]);
    const img = new Image();
    let live = true;
    img.onload = () => live && setColors(matteColors(img));
    img.src = url;
    return () => {
      live = false;
    };
  }, [url]);

  const run = async (title: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      toast('error', title, (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const upload = (file: File | undefined) => {
    if (!file) return;
    void run(t('Could not upload the picture'), async () => {
      const { jpeg, colors: found } = await prepareCover(file).catch(() => {
        throw new Error(t('Could not convert the image.'));
      });
      await api.uploadCover(server.id, jpeg, found[0]!);
    });
  };

  const current = server.cover?.color;
  const choices = current && !colors.includes(current) ? [current, ...colors] : colors;

  return (
    <section className="card stack" style={{ gap: 14, flex: '1 1 100%' }} aria-labelledby="h-cover">
      <h2 id="h-cover" className="h2">
        {t('Picture')}
      </h2>
      <div className="cover-edit">
        <button type="button" className={`cover-preview${url ? '' : ' empty'}`} style={coverVars(server)} disabled={busy} onClick={() => input.current?.click()}>
          {busy ? <Spinner /> : !url && <span>{t('Choose a picture')}</span>}
          {url && <span className="sr-only">{t('Change the picture')}</span>}
        </button>
        <div className="stack" style={{ gap: 14, alignItems: 'flex-start' }}>
          <p className="muted" style={{ maxWidth: '46ch' }}>
            {t('Shown at the top of this server and in the server list. It fades into the colour of the whole page.')}
          </p>
          {choices.length > 0 && (
            <div className="swatches" role="radiogroup" aria-label={t('Page colour')}>
              {choices.map((c, i) => (
                <button key={c} type="button" role="radio" aria-checked={c === current} aria-label={t('Colour {n}', { n: i + 1 })} style={{ background: c }} disabled={busy} onClick={() => void run(t('Could not change the colour'), () => api.setCoverColor(server.id, c))}>
                  {c === current && <Icon name="check" size={16} />}
                </button>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <button type="button" className="btn" disabled={busy} onClick={() => input.current?.click()}>
              <Icon name="folder" size={17} />
              {url ? t('Change the picture') : t('Choose a picture')}
            </button>
            {url && (
              <button type="button" className="btn ghost" disabled={busy} onClick={() => void run(t('Could not remove the picture'), () => api.deleteCover(server.id))}>
                {t('Remove picture')}
              </button>
            )}
          </div>
        </div>
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
        hidden
        onChange={(e) => {
          upload(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
    </section>
  );
}
