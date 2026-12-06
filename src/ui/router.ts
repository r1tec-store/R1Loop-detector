import { useEffect, useState } from 'react';

export type Route = 'home' | 'app' | 'history' | 'settings' | 'docs';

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
