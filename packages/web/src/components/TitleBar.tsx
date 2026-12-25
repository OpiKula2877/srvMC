import { isDesktop } from '../desktop.ts';
import { href } from '../router.ts';

/** Top strip of the desktop window: drags it and carries the app's name. */
export function TitleBar() {
  if (!isDesktop) return null;
  return (
    <div className="titlebar">
      <a className="titlebar-brand" href={href({ page: 'overview' })}>
        <img src="/brand.png" width={18} height={18} alt="" />
        srvMC
      </a>
    </div>
  );
}
