export function isOwnOptionsPage(): boolean {
  if (
    typeof window === 'undefined' ||
    window.top !== window ||
    window.location.pathname !== '/options.html' ||
    typeof chrome === 'undefined' ||
    typeof chrome.runtime?.getURL !== 'function'
  ) {
    return false;
  }
  const page = new URL(window.location.href);
  page.hash = '';
  return page.href === chrome.runtime.getURL('options.html');
}

/** Cover the gap between starting the options bootstrap and the first React effect. */
export function watchOptionsSuspension() {
  let hidden = false;
  const hide = () => {
    hidden = true;
  };
  const show = (event: PageTransitionEvent) => {
    // The initial display is not a return to a suspended document.
    if (event.persisted === false) return;
    hidden = false;
  };
  window.addEventListener('pagehide', hide);
  window.addEventListener('pageshow', show);
  return () => {
    window.removeEventListener('pagehide', hide);
    window.removeEventListener('pageshow', show);
    return hidden;
  };
}
