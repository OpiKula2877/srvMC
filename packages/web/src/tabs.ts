// The sections of a server page: the menu lists them under the open server, phones show them as a row.
import { t, type AuthInfo, type ServerInfo } from '@srvmc/shared';
import { can, type Cap } from './auth.ts';

// The 3D map (BlueMap) does not exist for these.
const NO_MAP = new Set<ServerInfo['type']>(['vanilla', 'velocity', 'bedrock', 'hytale']);

// Each tab needs a capability; some only make sense for a kind of server.
const TABS: { id: string; label: string; cap: Cap; only?: (s: ServerInfo) => boolean }[] = [
  { id: 'konzole', label: t('Console'), cap: 'view' },
  { id: 'nastaveni', label: t('Settings'), cap: 'manage' },
  { id: 'proxy', label: t('Servers behind the proxy'), cap: 'manage', only: (s) => s.type === 'velocity' },
  { id: 'hraci', label: t('Players'), cap: 'console', only: (s) => s.type !== 'velocity' },
  { id: 'sledovani', label: t('Watch players'), cap: 'console', only: (s) => !NO_MAP.has(s.type) },
  { id: 'moznosti', label: t('Options'), cap: 'manage', only: (s) => s.type !== 'velocity' },
  { id: 'zaznamy', label: t('Logs'), cap: 'console' },
  { id: 'soubory', label: t('Files'), cap: 'manage' },
  { id: 'svety', label: t('Worlds'), cap: 'manage', only: (s) => s.type !== 'velocity' },
  { id: 'mody', label: t('Mods and plugins'), cap: 'manage' },
  { id: 'grafy', label: t('Graphs'), cap: 'view' },
  { id: 'statistiky', label: t('Statistics'), cap: 'console', only: (s) => s.type !== 'hytale' },
  { id: 'planovac', label: t('Scheduler'), cap: 'manage' },
  { id: 'sit', label: t('Network and domain'), cap: 'manage' },
];

export const tabsFor = (server: ServerInfo, auth: AuthInfo | null) => TABS.filter((tab) => can(auth, tab.cap) && (!tab.only || tab.only(server)));
