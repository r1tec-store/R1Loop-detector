import { lazy, Suspense } from 'react';
import { useRoute, type Route } from './ui/router';
import Landing from './ui/Landing';
import ErrorBoundary from './ui/ErrorBoundary';

const Workspace = lazy(() => import('./ui/Workspace'));
const HistoryPage = lazy(() => import('./ui/HistoryPage'));
const SettingsPage = lazy(() => import('./ui/SettingsPage'));
const DocsPage = lazy(() => import('./ui/DocsPage'));

const NAV: { r: Route; label: string }[] = [
  { r: 'app', label: 'Workspace' },
  { r: 'history', label: 'History' },
  { r: 'settings', label: 'Settings' },
  { r: 'docs', label: 'How it works' },
];

export default function App() {
  const route = useRoute();
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#/">
          <span className="brand-mark">R1</span>
          <span className="name">R1 Loop Detector</span>
        </a>
        <nav className="nav">
          {NAV.map((n) => (
            <a key={n.r} href={`#/${n.r}`} className={route === n.r ? 'active' : ''}>
              {n.label}
            </a>
          ))}
        </nav>
      </header>
      <main>
        <ErrorBoundary key={route}>
        <Suspense fallback={<div className="muted">Loading…</div>}>
          {route === 'home' && <Landing />}
          {route === 'app' && <Workspace />}
          {route === 'history' && <HistoryPage />}
          {route === 'settings' && <SettingsPage />}
          {route === 'docs' && <DocsPage />}
        </Suspense>
        </ErrorBoundary>
      </main>
      <footer>
        R1 Loop Detector · deterministic computer vision &amp; DSP — no AI, no uploads · processing happens on your device ·{' '}
        <a href={import.meta.env.VITE_REPO_URL || 'https://github.com/'} id="repo-link" target="_blank" rel="noreferrer">
          source
        </a>
      </footer>
    </div>
  );
}
