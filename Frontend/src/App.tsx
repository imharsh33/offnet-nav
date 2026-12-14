import { useEffect, useState } from 'react';
import type { User } from 'firebase/auth';
import { subscribeAuth } from './lib/firebase';
import { HomePage } from './app/page';
import { NavigatorPage } from './pages/NavigatorPage';
import { StudioPage } from './pages/StudioPage';
import {
  formatTileBytes,
  subscribeTileCacheProgress,
  type TileCacheProgress,
} from './utils/offlineTileCache';

type RouteView =
  | { view: 'home' }
  | { view: 'navigator'; mapId: string }
  | { view: 'studio'; mapId?: string };

function parseLocation(): RouteView {
  const params = new URLSearchParams(window.location.search);
  const mapParam = params.get('map') ?? params.get('venue');
  if (mapParam) {
    return { view: 'navigator', mapId: mapParam };
  }
  const studioParam = params.get('studio');
  if (studioParam !== null) {
    return {
      view: 'studio',
      mapId: studioParam === 'new' || studioParam === '' ? undefined : studioParam,
    };
  }
  return { view: 'home' };
}

export function App() {
  const [route, setRoute] = useState<RouteView>(() => parseLocation());
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [studioSignInRequired, setStudioSignInRequired] = useState(false);
  const [tileProgress, setTileProgress] = useState<TileCacheProgress>({
    active: false,
    mapId: '',
    completed: 0,
    total: 0,
    percent: 0,
    downloadedBytes: 0,
    estimatedTotalBytes: 0,
  });

  useEffect(() => {
    return subscribeAuth((nextUser) => {
      setAuthUser(nextUser);
      setAuthReady(true);
      if (nextUser && !nextUser.isAnonymous) {
        setStudioSignInRequired(false);
      }
    });
  }, []);

  const isAuthenticatedOrganizer = Boolean(authUser && !authUser.isAnonymous);

  useEffect(() => {
    if (!authReady) return;
    if (route.view === 'studio' && !isAuthenticatedOrganizer) {
      window.history.replaceState(null, '', window.location.pathname);
      setStudioSignInRequired(true);
      setRoute({ view: 'home' });
    }
  }, [authReady, route.view, isAuthenticatedOrganizer]);

  useEffect(() => {
    return subscribeTileCacheProgress(setTileProgress);
  }, []);

  useEffect(() => {
    const onPopState = () => setRoute(parseLocation());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = (next: RouteView) => {
    if (next.view === 'studio' && !isAuthenticatedOrganizer) {
      setStudioSignInRequired(true);
      if (window.location.search) {
        window.history.replaceState(null, '', window.location.pathname);
      }
      setRoute({ view: 'home' });
      return;
    }
    let search = '';
    if (next.view === 'navigator') {
      search = `?map=${encodeURIComponent(next.mapId)}`;
    } else if (next.view === 'studio') {
      search = next.mapId ? `?studio=${encodeURIComponent(next.mapId)}` : '?studio=new';
    }
    const targetUrl = `${window.location.pathname}${search}`;
    window.history.pushState(null, '', targetUrl);
    setRoute(next);
  };

  const progressOverlay =
    tileProgress.active && tileProgress.total > 0 ? (
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed top-14 sm:top-16 inset-x-3 z-40 flex justify-center"
      >
        <div className="w-full max-w-sm rounded-xl bg-white/95 border border-slate-200/80 shadow-[0_8px_24px_rgba(15,23,42,0.12)] px-3.5 py-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#0F172A]">
            <span className="truncate">
              Downloading offline street &amp; satellite map...
            </span>
            <span className="font-mono-tech text-[10px] text-[#334155] shrink-0">
              {formatTileBytes(tileProgress.downloadedBytes)} /{' '}
              {formatTileBytes(tileProgress.estimatedTotalBytes)} · {tileProgress.percent}%
            </span>
          </div>
          <div className="h-2 w-full rounded-full bg-[#E8EEF5] overflow-hidden">
            <div
              className="h-full rounded-full bg-[#0055FF] transition-[width] duration-200"
              style={{ width: `${tileProgress.percent}%` }}
            />
          </div>
        </div>
      </div>
    ) : null;

  if (route.view === 'navigator') {
    return (
      <>
        <NavigatorPage
          mapId={route.mapId}
          onBackHome={() => navigate({ view: 'home' })}
        />
        {progressOverlay}
      </>
    );
  }

  if (route.view === 'studio') {
    if (!authReady) {
      return (
        <div className="min-h-full bg-[#F4F7FA] text-[#0F172A] flex items-center justify-center p-4">
          <p className="font-mono-tech text-xs text-[#475569]">
            Checking organizer session...
          </p>
        </div>
      );
    }
    if (isAuthenticatedOrganizer) {
      return (
        <>
          <StudioPage
            initialMapId={route.mapId}
            onBackHome={() => navigate({ view: 'home' })}
            onRequireSignIn={() => {
              setStudioSignInRequired(true);
              navigate({ view: 'home' });
            }}
          />
          {progressOverlay}
        </>
      );
    }
  }

  return (
    <>
      <HomePage
        studioAuthRequired={studioSignInRequired}
        onDismissStudioAuthRequired={() => setStudioSignInRequired(false)}
        onOpenNavigator={(mapId) => navigate({ view: 'navigator', mapId })}
        onOpenStudio={(mapId) => navigate({ view: 'studio', mapId })}
      />
      {progressOverlay}
    </>
  );
}

export default App;
