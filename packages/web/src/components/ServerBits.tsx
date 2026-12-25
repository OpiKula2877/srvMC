import { useState } from 'react';
import { serverTypeInfo, type ServerInfo } from '@srvmc/shared';
import { api } from '../api.ts';
import { Icon } from './Icon.tsx';
import { useToast } from './Overlays.tsx';
import { t } from '@srvmc/shared';

/** The server's own icon as players see it in the game, or its initial in the color of its type. */
export function ServerTile({ server, large }: { server: ServerInfo; large?: boolean }) {
  const [bust] = useState(() => Date.now());
  const [missing, setMissing] = useState(false);
  return (
    <div className={`tile${large ? ' lg' : ''}`} style={{ ['--c' as string]: serverTypeInfo(server.type).color }} aria-hidden="true">
      {missing ? server.name.charAt(0).toUpperCase() : <img src={api.iconUrl(server.id, bust)} alt="" onError={() => setMissing(true)} />}
    </div>
  );
}

export function serverAddress(server: ServerInfo): string {
  return server.port === 25565 ? 'localhost' : `localhost:${server.port}`;
}

export function AddressBox({ server }: { server: ServerInfo }) {
  const toast = useToast();
  const address = serverAddress(server);
  return (
    <button
      type="button"
      className="addr"
      aria-label={t('Copy address')}
      onClick={() => {
        void navigator.clipboard.writeText(address);
        toast('ok', t('Address copied'), address);
      }}
    >
      <span>{address}</span>
      <Icon name="copy" size={14} />
    </button>
  );
}
