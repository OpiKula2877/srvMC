// The desktop window has no title bar of its own: the panel draws it, Windows adds only the three buttons.
export const isDesktop = navigator.userAgent.includes('Electron/');

export function setUpDesktop(): void {
  if (!isDesktop) return;
  const root = document.documentElement;
  root.classList.add('desktop');
  // Once the page scrolls, the bar needs a ground so the content does not run under the buttons.
  const mark = () => root.classList.toggle('scrolled', (document.querySelector('.main')?.scrollTop ?? 0) > 8);
  document.addEventListener('scroll', mark, { capture: true, passive: true });
  new MutationObserver(mark).observe(document.getElementById('root')!, { childList: true, subtree: true });
}
