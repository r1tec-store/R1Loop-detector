import { useEffect, useState } from 'react';

export type Route = 'home' | 'app' | 'history' | 'settings' | 'docs';

// Path-style deep links (e.g. /<base>/settings) can reach index.html directly via the service-worker
// navigation fallback (not only via 404.html). Normalise them to the hash route before first render.
(function normalisePathRoute() {
  const base = import.meta.env.BASE_URL;
  const p = window.location.pathname;
  if (!p.startsWith(base)) return;
  let rest = p.slice(base.length);
  while (rest.endsWith('/')) rest = rest.slice(0, -1);
  if (!rest || rest === 'index.html' || window.location.hash) return;
  window.history.replaceState(null, '', `${base}${window.location.search}#/${rest}`);
})();

function parse(): Route {
  const h = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  if (h === 'app' || h === 'history' || h === 'settings' || h === 'docs') return h;
  return 'home';
}

export function useRoute(): Route {
  const [r, setR] = useState<Route>(parse);
  useEffect(() => {
    const on = () => {
      setR(parse());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return r;
}

export function go(r: Route): void {
  window.location.hash = r === 'home' ? '#/' : `#/${r}`;
}
