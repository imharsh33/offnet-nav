import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { User } from 'firebase/auth';
import {
  isFirebaseConfigured,
  signInWithGoogle,
  signOutUser,
  subscribeAuth,
} from '../lib/firebase';
import {
  deleteCachedMap,
  listCachedMaps,
  resolveEventRetentionStatus,
} from '../storage/mapCache';
import { getPrivateParkingPin } from '../storage/parkingStorage';
import {
  cancelScheduledRemoteMapDeletion,
  convertTemporaryToPermanent,
  deleteRemoteMap,
  listCreatorMaps,
  readPendingDeletes,
  scheduleRemoteMapDeletion,
} from '../storage/firestoreMaps';
import { purgeUnsharedVenueTilesOffline } from '../utils/offlineTileCache';
import type { LocalSavedMap, MapPayload, OffNetMap } from '../types/map';
import {
  InAppBrowserBanner,
  StatusTag,
  SwissButton,
  formatCountdownShort,
} from '../components/ui/SwissPrimitives';
import {
  CloseXIcon,
  CloudMapIcon,
  CompassGuideIcon,
  DownloadIcon,
  EditPencilIcon,
  HelpQuestionIcon,
  MapOutlineIcon,
  TrashIcon,
  UserAccountIcon,
} from '../components/ui/TransitIcons';

interface HomePageProps {
  studioAuthRequired?: boolean;
  onDismissStudioAuthRequired?: () => void;
  onOpenNavigator: (mapId: string) => void;
  onOpenStudio: (mapId?: string) => void;
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

declare global {
  interface Window {
    __pwaPrompt?: BeforeInstallPromptEvent | null;
  }
}

function extractMapId(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  try {
    if (trimmed.includes('://') || trimmed.includes('?')) {
      const url = new URL(trimmed, window.location.origin);
      const fromParam = url.searchParams.get('map') ?? url.searchParams.get('venue');
      if (fromParam) return fromParam.trim();
    }
  } catch {
    // Fall through to raw ID extraction
  }
  return trimmed.replace(/^#/, '').replace(/^\/+/, '');
}

function formatDeleteCooldownMmSs(remainingMs: number): string {
  const totalSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function computeSvgBounds(payload: MapPayload) {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const n of payload.nodes) {
    xs.push(n.x);
    ys.push(n.y);
  }
  for (const b of payload.buildings) {
    for (const p of b.points) {
      xs.push(p.x);
      ys.push(p.y);
    }
  }
  if (xs.length === 0) {
    return { minX: -50, maxX: 50, minY: -50, maxY: 50 };
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const padX = Math.max(12, (maxX - minX) * 0.14);
  const padY = Math.max(12, (maxY - minY) * 0.14);
  return {
    minX: minX - padX,
    maxX: maxX + padX,
    minY: minY - padY,
    maxY: maxY + padY,
  };
}

function MapVectorThumbnail({
  payload,
  width,
  height,
  className = '',
}: {
  payload: MapPayload | null;
  width: number;
  height: number;
  className?: string;
}) {
  const rendered = useMemo(() => {
    if (!payload || (payload.edges.length === 0 && payload.buildings.length === 0)) {
      return null;
    }
    const nodeMap = new Map(payload.nodes.map((n) => [n.id, n]));
    const bounds = computeSvgBounds(payload);
    const spanX = Math.max(1, bounds.maxX - bounds.minX);
    const spanY = Math.max(1, bounds.maxY - bounds.minY);
    const scale = Math.min(width / spanX, height / spanY);
    const offsetX = (width - spanX * scale) / 2;
    const offsetY = (height - spanY * scale) / 2;
    const proj = (x: number, y: number) => ({
      sx: offsetX + (x - bounds.minX) * scale,
      sy: height - (offsetY + (y - bounds.minY) * scale),
    });

    const buildings = payload.buildings.map((b) => ({
      id: b.id,
      pts: b.points
        .map((p) => {
          const s = proj(p.x, p.y);
          return `${s.sx.toFixed(1)},${s.sy.toFixed(1)}`;
        })
        .join(' '),
    }));

    const edges = payload.edges
      .map((e) => {
        const a = nodeMap.get(e.from);
        const b = nodeMap.get(e.to);
        if (!a || !b) return null;
        const sa = proj(a.x, a.y);
        const sb = proj(b.x, b.y);
        return { id: e.id, x1: sa.sx, y1: sa.sy, x2: sb.sx, y2: sb.sy };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);

    return { buildings, edges };
  }, [payload, width, height]);

  return (
    <svg
      width="100%"
      height="100%"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid slice"
      className={`block bg-[#F4F7FA] ${className}`}
      aria-hidden="true"
    >
      {/* Topographic contour lines & surveyor registration crosshairs */}
      <g opacity={0.65}>
        <path
          d={`M0 ${height * 0.33}H${width}M0 ${height * 0.66}H${width}M${width * 0.25} 0V${height}M${width * 0.5} 0V${height}M${width * 0.75} 0V${height}`}
          stroke="#DCE3EC"
          strokeWidth={1}
        />
        <path
          d={`M-20 ${height * 0.22} Q ${width * 0.28} ${height * 0.05}, ${width * 0.54} ${height * 0.34} T ${width + 20} ${height * 0.24}`}
          fill="none"
          stroke="#DCE3EC"
          strokeWidth={1}
        />
        <path
          d={`M-20 ${height * 0.78} Q ${width * 0.32} ${height * 0.55}, ${width * 0.65} ${height * 0.84} T ${width + 20} ${height * 0.7}`}
          fill="none"
          stroke="#DCE3EC"
          strokeWidth={1}
        />
      </g>
      {rendered ? (
        <>
          {rendered.buildings.map((b) => (
            <polygon
              key={b.id}
              points={b.pts}
              fill="#E6ECF3"
              stroke="#334155"
              strokeWidth={0.8}
            />
          ))}
          {rendered.edges.map((e) => (
            <line
              key={`c_${e.id}`}
              x1={e.x1}
              y1={e.y1}
              x2={e.x2}
              y2={e.y2}
              stroke="#64748B"
              strokeOpacity={0.75}
              strokeWidth={Math.max(2.5, width * 0.045)}
              strokeLinecap="round"
            />
          ))}
          {rendered.edges.map((e) => (
            <line
              key={`f_${e.id}`}
              x1={e.x1}
              y1={e.y1}
              x2={e.x2}
              y2={e.y2}
              stroke="#FFFFFF"
              strokeWidth={Math.max(1.5, width * 0.03)}
              strokeLinecap="round"
            />
          ))}
        </>
      ) : (
        /* Cartographic architectural fallback geometry */
        <g>
          <rect
            x={width * 0.12}
            y={height * 0.18}
            width={width * 0.22}
            height={height * 0.44}
            fill="#E6ECF3"
            stroke="#334155"
            strokeWidth={1}
          />
          <rect
            x={width * 0.54}
            y={height * 0.26}
            width={width * 0.28}
            height={height * 0.48}
            fill="#E6ECF3"
            stroke="#334155"
            strokeWidth={1}
          />
          <path
            d={`M0 ${height * 0.76}H${width}M${width * 0.44} 0V${height}M${width * 0.44} ${height * 0.48}L${width * 0.88} ${height * 0.14}`}
            stroke="#64748B"
            strokeOpacity={0.75}
            strokeWidth={6}
            strokeLinecap="round"
          />
          <path
            d={`M0 ${height * 0.76}H${width}M${width * 0.44} 0V${height}M${width * 0.44} ${height * 0.48}L${width * 0.88} ${height * 0.14}`}
            stroke="#FFFFFF"
            strokeWidth={4}
            strokeLinecap="round"
          />
        </g>
      )}
    </svg>
  );
}

function estimateMapKb(map: OffNetMap): number {
  try {
    return Math.max(1, Math.round(JSON.stringify(map).length / 1024));
  } catch {
    return 1;
  }
}

export function HomePage({
  studioAuthRequired = false,
  onDismissStudioAuthRequired,
  onOpenNavigator,
  onOpenStudio,
}: HomePageProps) {
  const [user, setUser] = useState<User | null>(null);
  const [signInGateModalOpen, setSignInGateModalOpen] = useState(false);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [savedMaps, setSavedMaps] = useState<LocalSavedMap[]>([]);
  const [creatorMaps, setCreatorMaps] = useState<OffNetMap[]>([]);
  const [linkDrawerOpen, setLinkDrawerOpen] = useState(false);
  const [linkInput, setLinkInput] = useState('');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [avatarBroken, setAvatarBroken] = useState(false);
  const accountMenuRef = useRef<HTMLDivElement>(null);
  const [deferredPrompt, setDeferredPrompt] =
    useState<BeforeInstallPromptEvent | null>(() =>
      typeof window !== 'undefined' ? (window.__pwaPrompt ?? null) : null,
    );
  const [isStandalone, setIsStandalone] = useState(() => {
    if (typeof window === 'undefined') return false;
    return (
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true
    );
  });
  const [installGuideOpen, setInstallGuideOpen] = useState(false);
  const [faqOpen, setFaqOpen] = useState(false);
  const [tutorialOpen, setTutorialOpen] = useState(false);
  const [deleteConfirmTarget, setDeleteConfirmTarget] = useState<{
    scope: 'visitor' | 'organizer';
    map: OffNetMap;
  } | null>(null);
  const [pendingDeletes, setPendingDeletes] = useState<Record<string, number>>(() =>
    readPendingDeletes(),
  );
  const [cooldownNowMs, setCooldownNowMs] = useState(() => Date.now());
  const finalizingDeleteIdsRef = useRef<Set<string>>(new Set());

  const refreshSavedMaps = async () => {
    try {
      const items = await listCachedMaps();
      setSavedMaps(items);
    } catch {
      setSavedMaps([]);
    }
  };

  useEffect(() => {
    refreshSavedMaps();
    const unsub = subscribeAuth(setUser);
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    const onPromptReady = () => {
      if (window.__pwaPrompt) {
        setDeferredPrompt(window.__pwaPrompt);
      }
    };
    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      const evt = e as BeforeInstallPromptEvent;
      window.__pwaPrompt = evt;
      setDeferredPrompt(evt);
    };
    const onAppInstalled = () => {
      window.__pwaPrompt = null;
      setDeferredPrompt(null);
      setIsStandalone(true);
      setInstallGuideOpen(false);
    };
    const standaloneMedia =
      typeof window !== 'undefined'
        ? window.matchMedia('(display-mode: standalone)')
        : null;
    const onStandaloneChange = (ev: MediaQueryListEvent) => {
      if (ev.matches) {
        window.__pwaPrompt = null;
        setIsStandalone(true);
        setDeferredPrompt(null);
        setInstallGuideOpen(false);
      }
    };

    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    window.addEventListener('pwa-prompt-ready', onPromptReady);
    window.addEventListener('pwa-installed', onAppInstalled);
    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    standaloneMedia?.addEventListener('change', onStandaloneChange);
    return () => {
      unsub();
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('pwa-prompt-ready', onPromptReady);
      window.removeEventListener('pwa-installed', onAppInstalled);
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      standaloneMedia?.removeEventListener('change', onStandaloneChange);
    };
  }, []);

  useEffect(() => {
    setAvatarBroken(false);
    setAccountMenuOpen(false);
  }, [user?.uid, user?.photoURL]);

  useEffect(() => {
    if (!accountMenuOpen) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (
        accountMenuRef.current &&
        !accountMenuRef.current.contains(e.target as Node)
      ) {
        setAccountMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAccountMenuOpen(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [accountMenuOpen]);

  useEffect(() => {
    if (!user || !isFirebaseConfigured) {
      setCreatorMaps([]);
      return;
    }
    listCreatorMaps(user.uid)
      .then((maps) => {
        setCreatorMaps(maps);
        setPendingDeletes(readPendingDeletes());
        void refreshSavedMaps();
      })
      .catch(() => setCreatorMaps([]));
  }, [user]);

  useEffect(() => {
    const entries = Object.entries(pendingDeletes);
    if (entries.length === 0) return;
    setCooldownNowMs(Date.now());
    const id = window.setInterval(() => {
      setCooldownNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [pendingDeletes]);

  useEffect(() => {
    if (!isOnline || !isFirebaseConfigured) return;
    const dueIds = Object.entries(pendingDeletes)
      .filter(([, untilMs]) => cooldownNowMs >= untilMs)
      .map(([id]) => id);
    if (dueIds.length === 0) return;

    for (const id of dueIds) {
      if (finalizingDeleteIdsRef.current.has(id)) continue;
      finalizingDeleteIdsRef.current.add(id);
      const known =
        creatorMaps.find((m) => m.id === id) ??
        savedMaps.find((s) => s.map.id === id)?.map ??
        null;
      void (async () => {
        try {
          await deleteRemoteMap(id, known);
          setCreatorMaps((prev) => prev.filter((m) => m.id !== id));
          setPendingDeletes(readPendingDeletes());
          await refreshSavedMaps();
        } catch (err) {
          setStatusError(
            err instanceof Error ? err.message : 'Could not finalize map deletion',
          );
        } finally {
          finalizingDeleteIdsRef.current.delete(id);
        }
      })();
    }
  }, [cooldownNowMs, pendingDeletes, isOnline, creatorMaps, savedMaps]);

  const handleOpenLinkSubmit = (e: FormEvent) => {
    e.preventDefault();
    const mapId = extractMapId(linkInput);
    if (!mapId) {
      setStatusError('Enter a valid map code or ?map=... share link.');
      return;
    }
    setStatusError(null);
    setLinkDrawerOpen(false);
    onOpenNavigator(mapId);
  };

  const handleGoogleSignIn = async () => {
    setStatusError(null);
    try {
      await signInWithGoogle();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Sign-in failed');
    }
  };

  const handleConvertPermanent = async (map: OffNetMap) => {
    setBusyAction(map.id);
    try {
      const updated = await convertTemporaryToPermanent(map);
      setCreatorMaps((prev) => prev.map((m) => (m.id === map.id ? updated : m)));
      await refreshSavedMaps();
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not update map');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUndoDeleteCreatorMap = async (mapId: string) => {
    setBusyAction(mapId);
    try {
      await cancelScheduledRemoteMapDeletion(mapId);
      setPendingDeletes(readPendingDeletes());
      setCreatorMaps((prev) =>
        prev.map((m) => {
          if (m.id !== mapId) return m;
          const next = { ...m };
          delete next.pendingDeleteUntil;
          return next;
        }),
      );
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not restore map');
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmDeleteModal = async () => {
    const target = deleteConfirmTarget;
    if (!target) return;
    setDeleteConfirmTarget(null);
    setBusyAction(target.map.id);
    try {
      if (target.scope === 'visitor') {
        const remainingMaps = savedMaps
          .filter((s) => s.map.id !== target.map.id)
          .map((s) => s.map);
        await deleteCachedMap(target.map.id);
        await purgeUnsharedVenueTilesOffline(target.map, remainingMaps).catch(() => { });
        await refreshSavedMaps();
      } else {
        const untilMs = await scheduleRemoteMapDeletion(target.map.id);
        setPendingDeletes(readPendingDeletes());
        setCreatorMaps((prev) =>
          prev.map((m) =>
            m.id === target.map.id ? { ...m, pendingDeleteUntil: untilMs } : m,
          ),
        );
      }
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : 'Could not delete map');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInstallApp = async () => {
    const promptEvent =
      (typeof window !== 'undefined' ? window.__pwaPrompt : null) ??
      deferredPrompt;
    if (promptEvent) {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        if (typeof window !== 'undefined') {
          window.__pwaPrompt = null;
        }
        setDeferredPrompt(null);
        setInstallGuideOpen(false);
      }
      return;
    }
    setInstallGuideOpen(true);
  };

  const isAuthenticatedOrganizer = Boolean(user && !user.isAnonymous);

  useEffect(() => {
    if (studioAuthRequired && !isAuthenticatedOrganizer) {
      setSignInGateModalOpen(true);
    } else if (isAuthenticatedOrganizer) {
      setSignInGateModalOpen(false);
    }
  }, [studioAuthRequired, isAuthenticatedOrganizer]);

  const handleRequestOpenStudio = (mapId?: string) => {
    if (!isAuthenticatedOrganizer) {
      setSignInGateModalOpen(true);
      if (isFirebaseConfigured) {
        void handleGoogleSignIn();
      }
      return;
    }
    onOpenStudio(mapId);
  };

  const heroMap = savedMaps[0]?.map ?? null;

  return (
    <div className="min-h-full flex flex-col bg-[#F4F7FA] text-[#0F172A]">
      <InAppBrowserBanner />

      {/* Top Bar: Pure Cool-White surface with hairline slate border */}
      <header className="w-full bg-[#FFFFFF] border-b border-slate-200/80 shrink-0 relative z-30">
        <div className="max-w-3xl mx-auto px-3 sm:px-4 h-[52px] flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
            <span className="font-mono-tech text-[11px] font-bold text-[#0D9488] shrink-0">+</span>
            <h1 className="text-sm sm:text-lg font-bold tracking-tight uppercase truncate">
              OffNet Nav
            </h1>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <span className="font-mono-tech inline-flex items-center gap-1.5 px-2 sm:px-2.5 py-1 bg-[#E8EEF5] rounded-lg text-[10px] font-semibold uppercase tracking-wider text-[#0F172A] whitespace-nowrap shrink-0">
              <span
                className={`w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-[#0F8A4B]' : 'bg-[#64748B]'
                  }`}
              />
              {isOnline ? 'Offline Ready' : 'Offline Mode'}
            </span>

            {isFirebaseConfigured &&
              (user ? (
                <div ref={accountMenuRef} className="relative">
                  <button
                    type="button"
                    onClick={() => setAccountMenuOpen((open) => !open)}
                    title={user.displayName || user.email || 'Account'}
                    aria-label="Account menu"
                    aria-expanded={accountMenuOpen}
                    className="w-9 h-9 inline-flex items-center justify-center rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] border border-slate-200/80 overflow-hidden cursor-pointer transition-colors"
                  >
                    {user.photoURL && !avatarBroken ? (
                      <img
                        src={user.photoURL}
                        alt={user.displayName || 'Account'}
                        referrerPolicy="no-referrer"
                        onError={() => setAvatarBroken(true)}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <UserAccountIcon size={18} />
                    )}
                  </button>

                  {accountMenuOpen && (
                    <div className="absolute right-0 mt-2 w-60 bg-[#FFFFFF] border border-slate-200 rounded-xl shadow-[0_10px_28px_rgba(15,23,42,0.14)] p-3 z-50 space-y-2.5">
                      <div className="min-w-0 border-b border-slate-200/80 pb-2 space-y-0.5">
                        {user.displayName && (
                          <p className="text-xs font-bold text-[#0F172A] truncate">
                            {user.displayName}
                          </p>
                        )}
                        {user.email && (
                          <p className="font-mono-tech text-[11px] text-[#64748B] truncate">
                            {user.email}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setAccountMenuOpen(false);
                          void signOutUser();
                        }}
                        className="w-full py-1.5 px-3 rounded-lg bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] text-xs font-semibold transition-colors cursor-pointer"
                      >
                        Sign Out
                      </button>
                    </div>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleGoogleSignIn}
                  className="h-9 px-3 inline-flex items-center justify-center rounded-lg bg-[#0055FF] hover:bg-[#0044CC] text-white border border-[#0044CC] text-xs font-semibold tracking-wide transition-colors cursor-pointer whitespace-nowrap"
                >
                  Sign In
                </button>
              ))}
          </div>
        </div>
      </header>

      {/* Cool Slate-White Topographic Cartographic Hero Section */}
      <section className="w-full bg-[#F4F7FA] border-b border-slate-200/80 relative overflow-hidden shrink-0">
        {/* Vector Topographic Contour Lines + Surveyor Crosshairs + Edge Coordinate Ticks */}
        <svg
          className="pointer-events-none absolute inset-0 w-full h-full"
          viewBox="0 0 960 220"
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        >
          <g fill="none" stroke="#DCE3EC" strokeWidth={1.1} opacity={0.85}>
            <path d="M-40 42 Q 180 12, 360 54 T 760 38 T 1000 62" />
            <path d="M-40 84 Q 210 46, 410 92 T 810 74 T 1000 98" />
            <path d="M-40 128 Q 230 88, 450 136 T 840 116 T 1000 144" />
            <path d="M-40 174 Q 240 138, 480 182 T 860 162 T 1000 188" />
            <path d="M240 0V220M480 0V220M720 0V220" strokeDasharray="3 5" />
          </g>
          {/* Surveyor + Registration Crosshairs */}
          <g stroke="#94A3B8" strokeOpacity={0.55} strokeWidth={1}>
            <path d="M234 54H246M240 48V60M474 136H486M480 130V142M714 74H726M720 68V80" />
          </g>
          {/* Edge Coordinate Tick Marks */}
          <g stroke="#64748B" strokeOpacity={0.45} strokeWidth={1}>
            <path d="M120 0V6M240 0V8M360 0V6M480 0V8M600 0V6M720 0V8M840 0V6" />
            <path d="M120 214V220M240 212V220M360 214V220M480 212V220M600 214V220M720 212V220M840 214V220" />
          </g>
        </svg>

        <div className="max-w-3xl mx-auto px-4 pt-3.5 pb-6 relative space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-1.5 min-w-0 flex-1">
              <p className="font-mono-tech text-[10px] font-semibold uppercase tracking-widest text-[#64748B]">
                {heroMap
                  ? `${heroMap.name.toUpperCase()} · ${heroMap.metadata.originLatLng[0].toFixed(4)}°N, ${heroMap.metadata.originLatLng[1].toFixed(4)}°E`
                  : 'OUTDOOR CARTOGRAPHY · ZERO-SIGNAL NAVIGATION'}
              </p>
              <h2 className="text-xl sm:text-2xl font-bold uppercase tracking-tight leading-tight text-[#0F172A]">
                Offline Outdoor Venue Mapping
              </h2>
              <p className="text-xs text-[#475569] max-w-xl">
                Draft campus paths, snap indoor GPS to outside roads, and share lightweight offline-ready maps.
              </p>
            </div>

            <div className="flex flex-col items-end gap-2.5 shrink-0">
              <div className="inline-flex items-center gap-1 rounded-full bg-[#DCE5F0] p-1">
                <button
                  type="button"
                  title="Frequently Asked Questions"
                  aria-label="Open FAQ"
                  onClick={() => setFaqOpen(true)}
                  className="w-8 h-8 rounded-full hover:bg-[#CBD5E1] text-[#0F172A] border-0 inline-flex items-center justify-center cursor-pointer transition-colors"
                >
                  <HelpQuestionIcon size={17} />
                </button>
                <button
                  type="button"
                  title="Quick Start Tutorial"
                  aria-label="Open Tutorial"
                  onClick={() => setTutorialOpen(true)}
                  className="w-8 h-8 rounded-full hover:bg-[#CBD5E1] text-[#0F172A] border-0 inline-flex items-center justify-center cursor-pointer transition-colors"
                >
                  <CompassGuideIcon size={17} />
                </button>
              </div>

              {heroMap && (
                <div className="hidden sm:block w-28 h-20 border border-slate-200 rounded-lg overflow-hidden shrink-0 bg-[#FFFFFF]">
                  <MapVectorThumbnail
                    payload={heroMap.payload}
                    width={112}
                    height={80}
                  />
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center mx-auto gap-2.5 sm:gap-3">
            <SwissButton
              variant="blue"
              onClick={() => handleRequestOpenStudio()}
              className="rounded-2xl px-6 py-3 sm:px-6 sm:py-3 text-xs sm:text-sm uppercase tracking-wide"
            >
              Open Map Studio
            </SwissButton>
            <SwissButton
              variant="surface"
              onClick={() => setLinkDrawerOpen(true)}
              className="rounded-2xl px-6 py-3 sm:px-6 sm:py-3 text-xs sm:text-sm uppercase tracking-wide bg-[#FFFFFF] border border-slate-200/80 hover:bg-[#E8EEF5]"
            >
              Enter Venue Link
            </SwissButton>
            {!isStandalone && (
              <SwissButton
                variant="surface"
                onClick={() => {
                  void handleInstallApp();
                }}
                className="rounded-2xl px-6 py-3 sm:px-6 sm:py-3 text-xs sm:text-sm uppercase tracking-wide border border-slate-300"
              >
                <DownloadIcon size={15} />
                <span>Install App</span>
              </SwissButton>
            )}
          </div>
        </div>
      </section>

      {/* Scrollable Content */}
      <main className="flex-1 max-w-3xl w-full mx-auto px-4 py-5 pb-10 space-y-6">
        {statusError && (
          <div className="border border-slate-300 bg-[#FFFFFF] text-[#0F172A] rounded-lg px-3 py-2 text-xs font-medium flex items-center justify-between">
            <span>{statusError}</span>
            <button
              type="button"
              onClick={() => setStatusError(null)}
              className="font-mono-tech text-[11px] text-[#0055FF] underline cursor-pointer"
            >
              DISMISS
            </button>
          </div>
        )}

        {/* SAVED & OFFLINE MAPS — Clean tonal drafting rows with prominent map previews */}
        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/80">
            <div className="flex items-center gap-2 min-w-0">
              <MapOutlineIcon size={22} className="text-[#0055FF] shrink-0" />
              <h2 className="text-lg sm:text-xl font-bold uppercase tracking-tight text-[#0F172A] truncate">
                SAVED &amp; OFFLINE MAPS
              </h2>
            </div>
            <span className="font-mono-tech text-[11px] text-[#64748B] shrink-0">
              {savedMaps.length} SAVED
            </span>
          </div>

          {savedMaps.length === 0 ? (
            <div className="bg-[#FFFFFF] border border-slate-200/80 rounded-xl py-8 px-4 text-center space-y-1.5">
              <p className="text-sm font-bold uppercase tracking-tight text-[#0F172A]">
                No offline maps saved yet
              </p>
              <p className="text-xs text-[#64748B]">
                Use Enter Venue Code to download a map, or Open Map Studio to draft a new venue.
              </p>
            </div>
          ) : (
            <div className="bg-[#FFFFFF] border border-slate-200/80 rounded-xl divide-y divide-slate-200/80 overflow-hidden">
              {savedMaps.map(({ map }) => {
                const isPermanentMap = map.isPermanent === true || map.mode === 'permanent';
                const retention = resolveEventRetentionStatus(map);
                const pinCount = map.payload.nodes.filter((n) => n.type === 'poi').length;
                const sizeKb = estimateMapKb(map);
                const parkingBeacon = getPrivateParkingPin(map.id);
                return (
                  <div
                    key={map.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`Open ${map.name}`}
                    onClick={() => onOpenNavigator(map.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onOpenNavigator(map.id);
                      }
                    }}
                    className="px-3.5 py-3 flex items-center justify-between gap-3 cursor-pointer hover:bg-[#F8FAFC] transition-colors group"
                  >
                    <div className="flex-1 min-w-0 flex flex-col justify-between gap-2">
                      <div className="w-full text-left space-y-1.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-bold uppercase tracking-tight text-[#0F172A] group-hover:text-[#0055FF] transition-colors truncate">
                            {map.name}
                          </span>
                          <StatusTag tone="emerald">READY · {sizeKb} KB</StatusTag>
                          {isPermanentMap ? (
                            <StatusTag tone="emerald">Permanent</StatusTag>
                          ) : retention.inRetentionWindow ? (
                            <StatusTag tone="teal">
                              Event Ended • Kept for {retention.remainingDays}d
                            </StatusTag>
                          ) : retention.eventEndAtMs !== null ? (
                            <StatusTag tone="teal">
                              {formatCountdownShort(Math.floor(retention.eventEndAtMs / 1000))}
                            </StatusTag>
                          ) : null}
                          {parkingBeacon && (
                            <StatusTag tone="blue">VEHICLE PIN</StatusTag>
                          )}
                        </div>

                        <div className="flex items-center gap-3 font-mono-tech text-[11px] text-[#64748B]">
                          <span>v{map.version}</span>
                          <span>{pinCount} pins</span>
                          <span>{map.payload.buildings.length} bldgs</span>
                        </div>
                      </div>

                      {/* Clean 34x34 Local Cache Remove Action (read-only view for saved maps) */}
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          title={`Remove ${map.name} from device`}
                          aria-label={`Remove ${map.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteConfirmTarget({ scope: 'visitor', map });
                          }}
                          onKeyDown={(e) => e.stopPropagation()}
                          className="w-[34px] h-[34px] inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A] transition-colors cursor-pointer"
                        >
                          <TrashIcon size={15} />
                        </button>
                      </div>
                    </div>

                    {/* Prominent Right-Column Miniature Map Outline + Open Arrow */}
                    <div className="flex items-center gap-2 shrink-0">
                      <div className="w-24 h-24 sm:w-28 sm:h-28 rounded-lg bg-[#F4F7FA] border border-slate-200 overflow-hidden group-hover:border-[#0055FF] transition-colors">
                        <MapVectorThumbnail
                          payload={map.payload}
                          width={112}
                          height={112}
                        />
                      </div>
                      <span
                        aria-hidden="true"
                        className="p-1 text-[#0F172A] group-hover:text-[#0055FF] transition-colors"
                      >
                        <svg width={16} height={16} viewBox="0 0 14 14" fill="none">
                          <path
                            d="M2.5 7H11.5M8 3.5L11.5 7L8 10.5"
                            stroke="currentColor"
                            strokeWidth={1.6}
                            strokeLinecap="square"
                          />
                        </svg>
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Organizer Cloud Section (Horizontal Drafting Rows with Icon Actions) */}
        {isFirebaseConfigured && user && (
          <section className="space-y-2.5 pt-2">
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-200/80">
              <div className="flex items-center gap-2 min-w-0">
                <CloudMapIcon size={22} className="text-[#0D9488] shrink-0" />
                <h2 className="text-lg sm:text-xl font-bold uppercase tracking-tight text-[#0F172A] truncate">
                  ORGANIZER CLOUD MAPS
                </h2>
              </div>
            </div>

            {creatorMaps.length === 0 ? (
              <p className="text-xs text-[#64748B] py-2">
                No cloud-published maps under this account yet.
              </p>
            ) : (
              <div className="bg-[#FFFFFF] border border-slate-200/80 rounded-xl divide-y divide-slate-200/80 overflow-hidden">
                {creatorMaps.map((map) => {
                  const isPermanentMap = map.isPermanent === true || map.mode === 'permanent';
                  const retention = resolveEventRetentionStatus(map);
                  const pendingUntil = pendingDeletes[map.id] ?? map.pendingDeleteUntil;
                  const isPendingDelete =
                    typeof pendingUntil === 'number' && pendingUntil > 0;
                  const remainingCooldownMs = isPendingDelete
                    ? Math.max(0, pendingUntil - cooldownNowMs)
                    : 0;
                  return (
                    <div
                      key={map.id}
                      role={isPendingDelete ? undefined : 'button'}
                      tabIndex={isPendingDelete ? -1 : 0}
                      aria-label={isPendingDelete ? undefined : `Open ${map.name}`}
                      onClick={() => {
                        if (!isPendingDelete) onOpenNavigator(map.id);
                      }}
                      onKeyDown={(e) => {
                        if (!isPendingDelete && (e.key === 'Enter' || e.key === ' ')) {
                          e.preventDefault();
                          onOpenNavigator(map.id);
                        }
                      }}
                      className={`px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 sm:gap-3 transition-colors group ${isPendingDelete
                        ? 'bg-[#FEF2F2]/70'
                        : 'cursor-pointer hover:bg-[#F8FAFC]'
                        }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-bold uppercase tracking-tight text-[#0F172A] group-hover:text-[#0055FF] transition-colors truncate">
                            {map.name}
                          </span>
                          <StatusTag tone="teal">LIVE · v{map.version}</StatusTag>
                          {isPermanentMap ? (
                            <StatusTag tone="emerald">Permanent</StatusTag>
                          ) : retention.inRetentionWindow ? (
                            <StatusTag tone="teal">
                              Event Ended • Kept for {retention.remainingDays}d
                            </StatusTag>
                          ) : retention.eventEndAtMs !== null ? (
                            <StatusTag tone="teal">
                              {formatCountdownShort(Math.floor(retention.eventEndAtMs / 1000))}
                            </StatusTag>
                          ) : null}
                        </div>
                        <p className="font-mono-tech text-[11px] text-[#64748B] truncate">
                          ?map={map.id}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        {isPendingDelete ? (
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-tech text-[11px] font-bold text-[#B91C1C] bg-[#FEE2E2] px-2.5 py-1.5 rounded-lg">
                              Scheduled for deletion in {formatDeleteCooldownMmSs(remainingCooldownMs)}
                            </span>
                            <button
                              type="button"
                              disabled={busyAction === map.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleUndoDeleteCreatorMap(map.id);
                              }}
                              onKeyDown={(e) => e.stopPropagation()}
                              className="h-[34px] px-3 rounded-lg bg-[#0F172A] hover:bg-[#1E293B] text-white text-xs font-bold disabled:opacity-45 transition-colors cursor-pointer"
                            >
                              Undo
                            </button>
                          </div>
                        ) : (
                          <>
                            <button
                              type="button"
                              title={`Edit ${map.name}`}
                              aria-label={`Edit ${map.name}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleRequestOpenStudio(map.id);
                              }}
                              onKeyDown={(e) => e.stopPropagation()}
                              className="w-[34px] h-[34px] inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] transition-colors cursor-pointer"
                            >
                              <EditPencilIcon size={15} />
                            </button>
                            {!isPermanentMap && (
                              <SwissButton
                                variant="blue"
                                disabled={busyAction === map.id}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleConvertPermanent(map);
                                }}
                                onKeyDown={(e) => e.stopPropagation()}
                                className="h-[34px] px-2.5 text-[11px]"
                              >
                                Permanent
                              </SwissButton>
                            )}
                            <button
                              type="button"
                              title={`Delete ${map.name} from cloud`}
                              aria-label={`Delete ${map.name}`}
                              disabled={busyAction === map.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                setDeleteConfirmTarget({ scope: 'organizer', map });
                              }}
                              onKeyDown={(e) => e.stopPropagation()}
                              className="w-[34px] h-[34px] inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A] disabled:opacity-45 transition-colors cursor-pointer"
                            >
                              <TrashIcon size={15} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </main>

      {/* FAQ Modal */}
      {faqOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setFaqOpen(false)}
        >
          <div
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.18)] rounded-t-xl sm:rounded-xl w-full max-w-md p-4 space-y-3 text-[#0F172A] max-h-[85vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-2">
              <div className="flex items-center gap-2">
                <HelpQuestionIcon size={18} className="text-[#0055FF]" />
                <h3 className="text-sm font-bold uppercase tracking-tight">
                  Troubleshooting &amp; FAQ
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setFaqOpen(false)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>
            <div className="space-y-2.5 text-xs text-[#334155]">
              <div className="bg-[#F4F7FA] border border-slate-200 rounded-lg p-3 space-y-1">
                <p className="font-bold text-[#0F172A]">
                  1. Brave blocking location or cloud maps?
                </p>
                <p>
                  Tap the Brave lion icon in the address bar, turn off <strong>Brave Shields</strong> for this site, and allow <strong>Location</strong> permission.
                </p>
              </div>
              <div className="bg-[#F4F7FA] border border-slate-200 rounded-lg p-3 space-y-1">
                <p className="font-bold text-[#0F172A]">
                  2. GPS prompt not appearing?
                </p>
                <p>
                  Make sure the page is opened via an <strong>https://</strong> URL and enable <strong>Precise Location</strong> in your phone&apos;s browser/app settings.
                </p>
              </div>
              <div className="bg-[#F4F7FA] border border-slate-200 rounded-lg p-3 space-y-1">
                <p className="font-bold text-[#0F172A]">
                  3. Using offline in Airplane Mode?
                </p>
                <p>
                  Open or download the venue map once while online (or install the app). It stays cached locally under <strong>Saved &amp; Offline Maps</strong> for zero-signal use.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Quick-Start Tutorial Modal */}
      {tutorialOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setTutorialOpen(false)}
        >
          <div
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.18)] rounded-t-xl sm:rounded-xl w-full max-w-md p-4 space-y-3.5 text-[#0F172A] max-h-[85vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-2">
              <div className="flex items-center gap-2">
                <CompassGuideIcon size={18} className="text-[#0D9488]" />
                <h3 className="text-sm font-bold uppercase tracking-tight">
                  Quick-Start Tutorial
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setTutorialOpen(false)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>

            <div className="space-y-3 text-xs text-[#334155]">
              <div className="space-y-1.5">
                <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#0055FF]">
                  FOR ORGANIZERS
                </p>
                <ol className="space-y-1.5">
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0055FF]">01</span>
                    <span>Tap <strong>Open Map Studio</strong> and choose <strong>Scan Venue Area</strong> or <strong>Start With Blank Grid</strong>.</span>
                  </li>
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0055FF]">02</span>
                    <span>Draft walkable paths, drop named venue pins (Washrooms, Stage, Gate), and mark closed routes.</span>
                  </li>
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0055FF]">03</span>
                    <span>Tap <strong>Publish &amp; Share</strong> to generate a shareable venue code and offline-ready link.</span>
                  </li>
                </ol>
              </div>

              <div className="space-y-1.5">
                <p className="font-mono-tech text-[10px] font-bold uppercase tracking-wider text-[#0D9488]">
                  FOR VISITORS
                </p>
                <ol className="space-y-1.5">
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0D9488]">01</span>
                    <span>Open the venue share link or tap <strong>Enter Venue Code</strong> to cache the map offline.</span>
                  </li>
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0D9488]">02</span>
                    <span>Your live position anchors automatically and snaps indoor GPS fixes to the nearest outside road.</span>
                  </li>
                  <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                    <span className="font-mono-tech text-[11px] font-bold text-[#0D9488]">03</span>
                    <span>Tap any destination chip/pin and press <strong>Play</strong> for heading-up turn-by-turn guidance, or save your parking spot.</span>
                  </li>
                </ol>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Manual Install Guide Modal (iOS Safari, Brave, or pre-SW environments) */}
      {installGuideOpen && !isStandalone && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setInstallGuideOpen(false)}
        >
          <div
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.18)] rounded-t-xl sm:rounded-xl w-full max-w-md p-4 space-y-3 text-[#0F172A]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-2">
              <h3 className="text-sm font-bold uppercase tracking-tight">
                Install OffNet Nav
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setInstallGuideOpen(false)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>
            <ol className="space-y-2 text-xs text-[#334155]">
              <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                <span className="font-mono-tech text-[11px] font-bold text-[#0055FF] shrink-0">
                  01
                </span>
                <span>
                  Tap browser menu (<strong>⋮</strong> or <strong>Share</strong>)
                </span>
              </li>
              <li className="flex items-start gap-2 bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2">
                <span className="font-mono-tech text-[11px] font-bold text-[#0055FF] shrink-0">
                  02
                </span>
                <span>
                  Tap <strong>&quot;Install App&quot;</strong> or <strong>&quot;Add to Home Screen&quot;</strong>
                </span>
              </li>
            </ol>
            <SwissButton
              type="button"
              variant="blue"
              onClick={() => setInstallGuideOpen(false)}
              className="w-full py-2 sm:py-2.5 uppercase tracking-wide"
            >
              Got It
            </SwissButton>
          </div>
        </div>
      )}

      {/* Sign-In Gate Modal for Map Studio */}
      {signInGateModalOpen && !isAuthenticatedOrganizer && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-center justify-center p-4"
          onClick={() => {
            setSignInGateModalOpen(false);
            onDismissStudioAuthRequired?.();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="studio-signin-dialog-title"
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_12px_32px_rgba(15,23,42,0.18)] rounded-2xl w-full max-w-sm p-5 space-y-4 text-[#0F172A]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <h3
                  id="studio-signin-dialog-title"
                  className="text-base font-bold tracking-tight text-[#0F172A]"
                >
                  Sign in required
                </h3>
                <p className="text-xs text-[#475569] leading-relaxed">
                  Please sign in with your organizer account to open Map Studio.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => {
                  setSignInGateModalOpen(false);
                  onDismissStudioAuthRequired?.();
                }}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setSignInGateModalOpen(false);
                  onDismissStudioAuthRequired?.();
                }}
                className="px-4 h-10 rounded-xl bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] text-xs font-bold cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleGoogleSignIn();
                }}
                className="px-4 h-10 rounded-xl bg-[#0055FF] hover:bg-[#0044CC] text-white text-xs font-bold cursor-pointer transition-colors"
              >
                Sign In with Google
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirmTarget && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-center justify-center p-4"
          onClick={() => setDeleteConfirmTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-map-dialog-title"
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.18)] rounded-2xl w-full max-w-sm p-5 space-y-4 text-[#0F172A]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1 min-w-0">
                <h3
                  id="delete-map-dialog-title"
                  className="text-base font-bold tracking-tight text-[#0F172A] break-words"
                >
                  Delete {deleteConfirmTarget.map.name}?
                </h3>
                <p className="text-xs text-[#475569] leading-relaxed">
                  {deleteConfirmTarget.scope === 'visitor'
                    ? 'Removes this saved map and its unshared offline tiles from this device.'
                    : 'Hides the public visitor link and schedules permanent cloud deletion with a 5-minute Undo window.'}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setDeleteConfirmTarget(null)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>
            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteConfirmTarget(null)}
                className="px-4 h-10 rounded-xl bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] text-xs font-bold cursor-pointer transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  void handleConfirmDeleteModal();
                }}
                className="px-4 h-10 rounded-xl bg-[#DC2626] hover:bg-[#B91C1C] text-white text-xs font-bold cursor-pointer transition-colors"
              >
                Confirm Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Link-Paste Modal / Drawer */}
      {linkDrawerOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={() => setLinkDrawerOpen(false)}
        >
          <div
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.18)] rounded-t-xl sm:rounded-xl w-full max-w-md p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200/80 pb-2">
              <h3 className="text-sm font-bold uppercase tracking-tight text-[#0F172A]">
                Enter Venue Code or Link
              </h3>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setLinkDrawerOpen(false)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0"
              >
                <CloseXIcon size={16} />
              </button>
            </div>
            <form onSubmit={handleOpenLinkSubmit} className="space-y-3">
              <label className="flex flex-col gap-1.5 text-xs font-semibold text-[#0F172A]">
                Share Link or Map Code
                <input
                  type="text"
                  autoFocus
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  placeholder="https://.../?map=techfest26 or techfest26"
                  className="font-mono-tech bg-[#E8EEF5] text-[#0F172A] placeholder:text-[#64748B] rounded-lg px-3 py-2 text-xs focus:outline-none focus:bg-[#F4F7FA] focus:ring-1 focus:ring-[#0055FF]"
                />
              </label>
              <SwissButton type="submit" variant="blue" className="w-full py-2 sm:py-2.5 uppercase tracking-wide">
                Download &amp; Navigate
              </SwissButton>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default HomePage;
