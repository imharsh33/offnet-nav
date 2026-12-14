import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  buildNodeLookup,
  distanceMeters,
  nearestEdgeProjection,
} from '../engine/graphCompiler';
import { findShortestPath, type RouteResult, type RouteTarget } from '../engine/pathfinder';
import {
  PositioningController,
  projectPointOnPolyline,
  requestInitialGpsFix,
  stepHeadingToward,
  type PositioningState,
} from '../engine/positioning';
import { fetchMapFromCloud } from '../services/mapCloud';
import { resolveEventRetentionStatus } from '../storage/mapCache';
import {
  addCustomVisitorMark,
  deleteCustomVisitorMark,
  getCustomVisitorMarks,
  savePrivateParkingPin,
} from '../storage/parkingStorage';
import type { CustomVisitorMark, OffNetMap, PoiNode, Point2D } from '../types/map';
import {
  cacheVenueTilesOffline,
  clampPxPerMeterToResolutionLimit,
  computeOfflineMaxResolution,
  DESIRE_AREA_TILE_MARGIN_METERS,
  expandBoundsByMeters,
  type BasemapMode,
} from '../utils/offlineTileCache';
import {
  VectorMapCanvas,
  computeFitCamera,
  type MapCamera,
} from '../components/map/VectorMapCanvas';
import { ReachedVehicleBanner } from '../components/nav/ParkingTrackerControl';
import { TurnByTurnBanner } from '../components/nav/TurnByTurnBanner';
import {
  UtilitySearchBar,
  type QuickUtilityChip,
} from '../components/nav/UtilitySearchBar';
import {
  InAppBrowserBanner,
  StatusTag,
  SwissButton,
} from '../components/ui/SwissPrimitives';
import {
  AccessibleIcon,
  CloseXIcon,
  CrosshairTargetIcon,
  PinPlusIcon,
  TrashIcon,
} from '../components/ui/TransitIcons';

interface NavigatorPageProps {
  mapId: string;
  onBackHome: () => void;
}

function useSmoothAngle(targetDeg: number): number {
  const [angle, setAngle] = useState(targetDeg);
  const currentRef = useRef(targetDeg);
  currentRef.current = angle;

  useEffect(() => {
    let rafId: number | null = null;
    let lastTs = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(64, Math.max(4, now - lastTs));
      lastTs = now;
      const cur = currentRef.current;
      const diff = ((targetDeg - cur + 540) % 360) - 180;
      if (Math.abs(diff) < 0.3) {
        currentRef.current = targetDeg;
        setAngle(targetDeg);
        return;
      }
      // Rate-limited shortest-arc interpolation capped at 150 deg/sec
      const next = stepHeadingToward(cur, targetDeg, dt);
      currentRef.current = next;
      setAngle(next);
      if (next !== targetDeg) {
        rafId = window.requestAnimationFrame(tick);
      }
    };
    const initialDiff = ((targetDeg - currentRef.current + 540) % 360) - 180;
    if (Math.abs(initialDiff) < 0.3) {
      if (currentRef.current !== targetDeg) {
        currentRef.current = targetDeg;
        setAngle(targetDeg);
      }
      return;
    }
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [targetDeg]);

  return angle;
}

function computeRouteBearingDeg(
  route: RouteResult | null,
  userPos: Point2D | null,
): number | null {
  if (!route?.reachable) return null;
  if (userPos && route.graphPoints.length >= 2) {
    const proj = projectPointOnPolyline(userPos, route.graphPoints);
    if (proj?.forwardBearingDeg !== null && proj?.forwardBearingDeg !== undefined) {
      return proj.forwardBearingDeg;
    }
  }
  if (route.firstMile) {
    const dx = route.firstMile.to.x - route.firstMile.from.x;
    const dy = route.firstMile.to.y - route.firstMile.from.y;
    if (Math.hypot(dx, dy) >= 0.5) {
      return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
    }
  }
  const pts = route.graphPoints;
  if (pts.length >= 2) {
    const start = pts[0];
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i].x - start.x;
      const dy = pts[i].y - start.y;
      if (Math.hypot(dx, dy) >= 0.5) {
        return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
      }
    }
  }
  if (route.lastMile) {
    return route.lastMile.bearingDeg;
  }
  return null;
}

export function NavigatorPage({ mapId, onBackHome }: NavigatorPageProps) {
  const [mapData, setMapData] = useState<OffNetMap | null>(null);
  const [syncStatus, setSyncStatus] = useState<string>('LOADING');
  const [loadedFromLocalCache, setLoadedFromLocalCache] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [camera, setCamera] = useState<MapCamera>({
    centerX: 0,
    centerY: 0,
    pxPerMeter: 4,
  });

  const [posState, setPosState] = useState<PositioningState>({
    position: null,
    snapped: false,
    indoorBypassed: false,
    headingDeg: 0,
    headingSource: 'static',
    speedMps: 0,
    accuracyMeters: null,
    stepCount: 0,
    sensorMode: 'static',
    positionSource: 'none',
  });
  const [navigationActive, setNavigationActive] = useState(false);
  const [accessibleOnly, setAccessibleOnly] = useState(false);

  const [activeTarget, setActiveTarget] = useState<RouteTarget | null>(null);
  const [activeChip, setActiveChip] = useState<QuickUtilityChip | null>(null);
  const [selectedMarkId, setSelectedMarkId] = useState<string | null>(null);
  const [customMarks, setCustomMarks] = useState<CustomVisitorMark[]>(() =>
    getCustomVisitorMarks(mapId),
  );
  const [placingCrosshairPin, setPlacingCrosshairPin] = useState(false);
  const [customMarkName, setCustomMarkName] = useState('');

  const [controller, setController] = useState<PositioningController | null>(null);
  const isUserInteractingRef = useRef(false);
  const [followUser, setFollowUser] = useState(true);
  const [recenterNonce, setRecenterNonce] = useState(0);
  const [manualRotationDeg, setManualRotationDeg] = useState<number | null>(null);
  const [basemapMode, setBasemapMode] = useState<BasemapMode>('street');
  const mapViewportRef = useRef<HTMLElement | null>(null);
  const cameraAnimRafRef = useRef<number | null>(null);
  const hasAutoCenteredRef = useRef(false);
  const latestCameraRef = useRef(camera);
  latestCameraRef.current = camera;
  const latestPosRef = useRef(posState.position);
  latestPosRef.current = posState.position;
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const offlineActiveBounds =
    !isOnline && mapData
      ? (mapData.metadata.desiredBounds ?? mapData.metadata.scanBounds ?? null)
      : null;
  const offlinePaddedBounds = useMemo(() => {
    if (
      !offlineActiveBounds ||
      offlineActiveBounds.maxLat <= offlineActiveBounds.minLat ||
      offlineActiveBounds.maxLng <= offlineActiveBounds.minLng
    ) {
      return null;
    }
    return expandBoundsByMeters(
      offlineActiveBounds,
      DESIRE_AREA_TILE_MARGIN_METERS,
    );
  }, [offlineActiveBounds]);
  const latestOfflinePaddedRef = useRef(offlinePaddedBounds);
  latestOfflinePaddedRef.current = offlinePaddedBounds;
  const latestOriginLatRef = useRef<number | null>(null);
  latestOriginLatRef.current = mapData?.metadata.originLatLng[0] ?? null;

  const clampPxToOfflineLimit = useCallback((desiredPx: number): number => {
    const padded = latestOfflinePaddedRef.current;
    const originLat = latestOriginLatRef.current;
    if (!padded || originLat === null) return desiredPx;
    const vw =
      mapViewportRef.current?.clientWidth ||
      (typeof window !== 'undefined' ? window.innerWidth : 800) ||
      800;
    const vh =
      mapViewportRef.current?.clientHeight ||
      (typeof window !== 'undefined' ? window.innerHeight : 600) ||
      600;
    const maxRes = computeOfflineMaxResolution(padded, vw, vh);
    return Number(
      clampPxPerMeterToResolutionLimit(desiredPx, maxRes, originLat).toFixed(4),
    );
  }, []);

  useEffect(() => {
    const goOnline = () => setIsOnline(true);
    const goOffline = () => setIsOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      if (cameraAnimRafRef.current !== null) {
        window.cancelAnimationFrame(cameraAnimRafRef.current);
      }
    };
  }, []);

  const cancelCameraAnimation = useCallback(() => {
    if (cameraAnimRafRef.current !== null) {
      window.cancelAnimationFrame(cameraAnimRafRef.current);
      cameraAnimRafRef.current = null;
    }
  }, []);

  const computeTargetCameraForUser = useCallback(
    (
      pos: Point2D,
      pxPerMeter: number,
      headingDeg: number,
      isNavigating: boolean,
    ): MapCamera => {
      const clampedPx = clampPxToOfflineLimit(pxPerMeter);
      if (!isNavigating) {
        return { centerX: pos.x, centerY: pos.y, pxPerMeter: clampedPx };
      }
      const viewH = mapViewportRef.current?.clientHeight || 600;
      const leadMeters = (0.18 * viewH) / Math.max(1, clampedPx);
      const rad = (headingDeg * Math.PI) / 180;
      return {
        centerX: pos.x + leadMeters * Math.sin(rad),
        centerY: pos.y + leadMeters * Math.cos(rad),
        pxPerMeter: clampedPx,
      };
    },
    [clampPxToOfflineLimit],
  );

  const animateCameraTo = useCallback(
    (target: MapCamera, durationMs = 260) => {
      cancelCameraAnimation();
      const start = latestCameraRef.current;
      const startTime = performance.now();
      const step = (now: number) => {
        if (isUserInteractingRef.current) {
          cameraAnimRafRef.current = null;
          return;
        }
        const t = Math.min(1, (now - startTime) / durationMs);
        const eased = 1 - Math.pow(1 - t, 3);
        setCamera({
          centerX: start.centerX + (target.centerX - start.centerX) * eased,
          centerY: start.centerY + (target.centerY - start.centerY) * eased,
          pxPerMeter:
            start.pxPerMeter + (target.pxPerMeter - start.pxPerMeter) * eased,
        });
        if (t < 1) {
          cameraAnimRafRef.current = window.requestAnimationFrame(step);
        } else {
          cameraAnimRafRef.current = null;
        }
      };
      cameraAnimRafRef.current = window.requestAnimationFrame(step);
    },
    [cancelCameraAnimation],
  );

  const handleUserInteractionChange = useCallback((interacting: boolean) => {
    isUserInteractingRef.current = interacting;
  }, []);

  const handleUserPanStart = useCallback(() => {
    cancelCameraAnimation();
    setFollowUser(false);
  }, [cancelCameraAnimation]);

  useEffect(() => {
    let active = true;
    hasAutoCenteredRef.current = false;
    setFollowUser(true);
    setLoadError(null);
    setSyncStatus('SYNCING');
    setNavigationActive(false);

    let localController: PositioningController | null = null;
    let unsub: (() => void) | null = null;

    (async () => {
      const res = await fetchMapFromCloud(mapId);
      if (!active) return;

      if (!res.map) {
        setLoadError(
          res.message ||
          (res.status === 'expired'
            ? 'This temporary event map has expired and is no longer public.'
            : 'Map not found or offline cache unavailable.'),
        );
        setSyncStatus(res.status === 'expired' ? 'EXPIRED' : 'UNAVAILABLE');
        return;
      }

      setMapData(res.map);
      const fitCam = computeFitCamera(res.map.payload);
      const initActive =
        typeof navigator !== 'undefined' && navigator.onLine === false
          ? (res.map.metadata.desiredBounds ?? res.map.metadata.scanBounds ?? null)
          : null;
      if (initActive) {
        const initPadded = expandBoundsByMeters(
          initActive,
          DESIRE_AREA_TILE_MARGIN_METERS,
        );
        const vw = mapViewportRef.current?.clientWidth || window.innerWidth || 800;
        const vh = mapViewportRef.current?.clientHeight || window.innerHeight || 600;
        const initMaxRes = computeOfflineMaxResolution(initPadded, vw, vh);
        fitCam.pxPerMeter = Number(
          clampPxPerMeterToResolutionLimit(
            fitCam.pxPerMeter,
            initMaxRes,
            res.map.metadata.originLatLng[0],
          ).toFixed(4),
        );
      }
      setCamera(fitCam);
      void cacheVenueTilesOffline(res.map);
      setLoadedFromLocalCache(
        res.status === 'cached-local' || res.status === 'cached-offline',
      );
      setSyncStatus(
        res.status === 'cached-offline'
          ? 'OFFLINE READY'
          : res.status === 'cached-local'
            ? `CACHED · v${res.map.version}`
            : `READY · v${res.map.version}`,
      );
      setCustomMarks(getCustomVisitorMarks(res.map.id));

      localController = new PositioningController({
        originLatLng: res.map.metadata.originLatLng,
        northOffsetDeg: res.map.metadata.northOffsetDeg,
        payload: res.map.payload,
      });
      setController(localController);
      unsub = localController.subscribe(setPosState);

      // Start continuous automatic GPS + Indoor Bypass tracking immediately on open
      await localController.start({ enableMotionSensors: false });

      const fix = await requestInitialGpsFix(res.map.metadata.originLatLng);
      if (!active) return;
      if (fix.ok && fix.position) {
        localController.applyGpsFix(fix.position, fix.accuracyMeters ?? null);
        const anchored = localController.getState().position ?? fix.position;
        if (!isUserInteractingRef.current) {
          hasAutoCenteredRef.current = true;
          setCamera((c) => ({ ...c, centerX: anchored.x, centerY: anchored.y }));
        }
      }
    })();

    return () => {
      active = false;
      unsub?.();
      localController?.stop();
    };
  }, [mapId]);

  const pois = mapData?.payload.nodes.filter((n): n is PoiNode => n.type === 'poi') ?? [];

  let activeRoute: RouteResult | null = null;
  if (mapData && activeTarget && posState.position) {
    if (activeChip === 'Exit') {
      const candidates = [
        findShortestPath(
          mapData.payload,
          posState.position,
          { kind: 'category', category: 'Exit' },
          { accessibleOnly },
        ),
        findShortestPath(
          mapData.payload,
          posState.position,
          { kind: 'category', category: 'Gate' },
          { accessibleOnly },
        ),
        findShortestPath(
          mapData.payload,
          posState.position,
          { kind: 'category', category: 'Emergency' },
          { accessibleOnly },
        ),
      ].filter((r) => r.reachable);
      if (candidates.length > 0) {
        candidates.sort((a, b) => a.totalDistance - b.totalDistance);
        activeRoute = candidates[0];
      } else {
        activeRoute = findShortestPath(
          mapData.payload,
          posState.position,
          { kind: 'category', category: 'Gate' },
          { accessibleOnly },
        );
      }
    } else {
      activeRoute = findShortestPath(mapData.payload, posState.position, activeTarget, {
        accessibleOnly,
      });
    }
  }

  const activeRouteGraphKey =
    navigationActive && activeRoute?.reachable && activeRoute.graphPoints.length >= 2
      ? activeRoute.graphPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(';')
      : '';
  useEffect(() => {
    if (!controller) return;
    controller.setActiveRoute(
      navigationActive && activeRoute?.reachable ? activeRoute.graphPoints : null,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [controller, navigationActive, activeRouteGraphKey]);

  const routeBearingDeg = computeRouteBearingDeg(activeRoute, posState.position);
  const rawNavHeadingDeg = navigationActive
    ? posState.headingSource !== 'static' || posState.speedMps > 0.4
      ? posState.headingDeg
      : (routeBearingDeg ?? posState.headingDeg)
    : posState.headingDeg;
  const smoothedNavHeadingDeg = useSmoothAngle(rawNavHeadingDeg);

  // Live follow-camera lock on YOU (navigation lead offset + initial GPS fix centering)
  useEffect(() => {
    const pos = posState.position;
    if (!pos) return;
    if (navigationActive && followUser && !isUserInteractingRef.current) {
      cancelCameraAnimation();
      const rot = manualRotationDeg ?? smoothedNavHeadingDeg;
      setCamera((c) => computeTargetCameraForUser(pos, c.pxPerMeter, rot, true));
      return;
    }
    if (!hasAutoCenteredRef.current && followUser && !isUserInteractingRef.current) {
      hasAutoCenteredRef.current = true;
      setCamera((c) => ({ ...c, centerX: pos.x, centerY: pos.y }));
      return;
    }
    if (followUser && !isUserInteractingRef.current) {
      setCamera((c) => ({ ...c, centerX: pos.x, centerY: pos.y }));
    }
  }, [
    posState.position,
    navigationActive,
    followUser,
    manualRotationDeg,
    smoothedNavHeadingDeg,
    cancelCameraAnimation,
    computeTargetCameraForUser,
  ]);

  const handleStartNavigation = async () => {
    isUserInteractingRef.current = false;
    cancelCameraAnimation();
    setFollowUser(true);
    setManualRotationDeg(null);
    setRecenterNonce((n) => n + 1);
    setNavigationActive(true);
    setPlacingCrosshairPin(false);
    const navPx = clampPxToOfflineLimit(6);
    const livePos = controller?.getState().position ?? latestPosRef.current;
    if (livePos) {
      const targetHeading =
        computeRouteBearingDeg(activeRoute, livePos) ?? smoothedNavHeadingDeg;
      setCamera(computeTargetCameraForUser(livePos, navPx, targetHeading, true));
    } else {
      setCamera((c) => ({ ...c, pxPerMeter: clampPxToOfflineLimit(navPx) }));
    }
    if (controller) {
      await controller.start({ enableMotionSensors: true });
      const postPos = controller.getState().position;
      if (postPos && !isUserInteractingRef.current) {
        const targetHeading =
          computeRouteBearingDeg(activeRoute, postPos) ??
          controller.getState().headingDeg;
        setCamera(
          computeTargetCameraForUser(
            postPos,
            clampPxToOfflineLimit(6),
            targetHeading,
            true,
          ),
        );
      }
    }
  };

  const handleClearRoute = () => {
    setNavigationActive(false);
    setManualRotationDeg(null);
    setActiveTarget(null);
    setActiveChip(null);
    setSelectedMarkId(null);
  };

  const handleSelectPoi = (poi: PoiNode) => {
    setPlacingCrosshairPin(false);
    setSelectedMarkId(null);
    setActiveChip(null);
    setActiveTarget({ kind: 'node', nodeId: poi.id });
  };

  const handleSelectUtilityChip = (chip: QuickUtilityChip) => {
    setPlacingCrosshairPin(false);
    setSelectedMarkId(null);
    setActiveChip(chip);
    setActiveTarget({
      kind: 'category',
      category: chip === 'Exit' ? 'Gate' : chip,
    });
  };

  const handleSelectCustomMark = (mark: CustomVisitorMark) => {
    setPlacingCrosshairPin(false);
    setActiveChip(null);
    setSelectedMarkId(mark.id);
    setActiveTarget({
      kind: 'point',
      point: { x: mark.x, y: mark.y },
      entryPoint: mark.entryPoint,
      label: mark.name,
    });
  };

  const handleDeleteCustomMark = (markId: string) => {
    if (!mapData) return;
    const next = deleteCustomVisitorMark(mapData.id, markId);
    setCustomMarks(next);
    if (selectedMarkId === markId) {
      handleClearRoute();
    }
  };

  const handleOpenCrosshairPin = () => {
    const nextOpen = !placingCrosshairPin;
    setPlacingCrosshairPin(nextOpen);
    if (nextOpen) {
      setCustomMarkName('');
      const precisePos = controller?.getInverseVariancePosition() ?? posState.position;
      if (precisePos) {
        setCamera((c) => ({
          ...c,
          centerX: precisePos.x,
          centerY: precisePos.y,
        }));
      }
    }
  };

  const handleRecenter = () => {
    isUserInteractingRef.current = false;
    setFollowUser(true);
    setManualRotationDeg(null);
    setRecenterNonce((n) => n + 1);
    const livePos = controller?.getState().position ?? latestPosRef.current;
    if (livePos) {
      const targetPx = clampPxToOfflineLimit(
        navigationActive ? 6 : Math.max(latestCameraRef.current.pxPerMeter, 4),
      );
      const rot = navigationActive ? smoothedNavHeadingDeg : 0;
      animateCameraTo(
        computeTargetCameraForUser(livePos, targetPx, rot, navigationActive),
      );
    } else if (mapData) {
      const fitCam = computeFitCamera(mapData.payload);
      animateCameraTo({
        ...fitCam,
        pxPerMeter: clampPxToOfflineLimit(fitCam.pxPerMeter),
      });
    }
  };

  const handleCheckMapUpdates = async () => {
    if (!isOnline || checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const res = await fetchMapFromCloud(mapId, { forceNetwork: true });
      if (res.status === 'updated' && res.map) {
        setMapData(res.map);
        controller?.updatePayload(res.map.payload);
        void cacheVenueTilesOffline(res.map);
        setSyncStatus(`UPDATED · v${res.map.version}`);
        setLoadedFromLocalCache(false);
      } else if (res.status === 'up-to-date' && res.map) {
        setSyncStatus(`UP TO DATE · v${res.map.version}`);
        setLoadedFromLocalCache(false);
      } else if (res.status === 'expired' || res.status === 'not-found') {
        setSyncStatus(res.status === 'expired' ? 'EXPIRED' : 'UNAVAILABLE');
      }
    } finally {
      setCheckingUpdates(false);
    }
  };

  if (loadError) {
    return (
      <div className="min-h-full bg-[#F4F7FA] flex flex-col">
        <InAppBrowserBanner />
        <div className="flex-1 flex items-center justify-center p-4">
          <div className="swiss-panel-ink max-w-md w-full p-5 space-y-3">
            <StatusTag tone="teal">{syncStatus}</StatusTag>
            <h1 className="text-base font-bold text-[#0F172A]">Cannot Open Venue Map</h1>
            <p className="text-xs text-[#475569]">{loadError}</p>
            <SwissButton variant="ink" onClick={onBackHome}>
              ← Back to Saved Maps
            </SwissButton>
          </div>
        </div>
      </div>
    );
  }

  const activeCustomPinForBanner =
    customMarks.find((m) => m.id === selectedMarkId) ?? customMarks[0] ?? null;
  const retentionStatus = mapData ? resolveEventRetentionStatus(mapData) : null;

  return (
    <div className="h-full flex flex-col bg-[#F4F7FA] text-[#0F172A]">
      <InAppBrowserBanner />

      {/* Compact Top Header + Cartographic Search & Category Bar */}
      <div
        className={`relative bg-[#F4F7FA] shrink-0 z-20 transition-shadow duration-200 ${basemapMode === 'satellite'
          ? 'border-b border-slate-300/80 shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
          : 'border-b border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
          }`}
      >
        {/* Lightweight Topographic Contour Lines + Surveyor + Crosshairs */}
        <div
          className="pointer-events-none absolute inset-0 overflow-hidden"
          aria-hidden="true"
        >
          <svg
            className="w-full h-full"
            viewBox="0 0 960 160"
            preserveAspectRatio="xMidYMid slice"
          >
            <g fill="none" stroke="#DCE3EC" strokeWidth={1.1} opacity={0.45}>
              <path d="M-40 32 Q 180 8, 360 44 T 760 28 T 1000 50" />
              <path d="M-40 72 Q 210 42, 410 82 T 810 64 T 1000 88" />
              <path d="M-40 116 Q 230 82, 450 124 T 840 106 T 1000 132" />
              <path d="M240 0V160M480 0V160M720 0V160" strokeDasharray="3 5" />
            </g>
            <g stroke="#94A3B8" strokeOpacity={0.5} strokeWidth={1}>
              <path d="M234 44H246M240 38V50M474 82H486M480 76V88M714 64H726M720 58V70" />
            </g>
          </svg>
        </div>

        <header className="relative z-10 h-[52px] border-b border-slate-200/60 px-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={onBackHome}
              title="Back to Saved Maps"
              aria-label="Back to Saved Maps"
              className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] text-sm font-bold shrink-0 cursor-pointer transition-colors"
            >
              ←
            </button>
            <h1 className="text-sm font-bold uppercase tracking-tight truncate">
              {mapData?.name ?? mapId}
            </h1>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {retentionStatus?.inRetentionWindow && (
              <StatusTag tone="teal">
                Event Ended • Kept for {retentionStatus.remainingDays}d
              </StatusTag>
            )}
            {isOnline && loadedFromLocalCache && mapData && !navigationActive && (
              <button
                type="button"
                onClick={handleCheckMapUpdates}
                disabled={checkingUpdates}
                className="px-2 py-1 rounded-md bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0055FF] text-[10px] sm:text-[11px] font-semibold whitespace-nowrap cursor-pointer disabled:opacity-50 transition-colors"
              >
                {checkingUpdates ? 'Checking...' : 'Check for map updates'}
              </button>
            )}
            <StatusTag tone="emerald">{syncStatus}</StatusTag>
          </div>
        </header>

        {/* State 1 & 2: Top Search Bar + Category Chips (Hidden during Active Navigation) */}
        {!navigationActive && (
          <div className="relative z-10 px-3 py-2.5">
            <div className="max-w-3xl mx-auto">
              <UtilitySearchBar
                pois={pois}
                customMarks={customMarks}
                activeChip={activeChip}
                activeMarkId={selectedMarkId}
                onSelectPoi={handleSelectPoi}
                onSelectCustomMark={handleSelectCustomMark}
                onDeleteCustomMark={handleDeleteCustomMark}
                onSelectUtilityChip={handleSelectUtilityChip}
              />
            </div>
          </div>
        )}
      </div>

      {/* Full-Bleed Architectural Map Canvas */}
      <main ref={mapViewportRef} className="flex-1 relative min-h-0 overflow-hidden">
        {/* State 3: Dark Slate Active Navigation Card Floating at Top (leaves right gutter clear on mobile) */}
        {activeRoute && navigationActive && (
          <div className="pointer-events-none absolute top-3 mt-[env(safe-area-inset-top)] left-3 right-16 sm:right-3 z-30 flex justify-center">
            <div className="pointer-events-auto w-full max-w-xl">
              <TurnByTurnBanner
                route={activeRoute}
                visitorPosition={posState.position}
                navigationActive
                onStartNavigation={handleStartNavigation}
                onClearRoute={handleClearRoute}
              />
            </div>
          </div>
        )}

        {/* Indoor Bypass Telemetry Pill (stacked cleanly below active card if active) */}
        {posState.indoorBypassed && !placingCrosshairPin && (
          <div
            className={`pointer-events-none absolute left-3 z-20 bg-[#FFFFFF] text-[#0F172A] border border-slate-200/80 shadow-[0_2px_10px_rgba(15,23,42,0.08)] font-mono-tech text-[11px] font-semibold px-2.5 py-1 rounded-lg max-w-[calc(100%-84px)] truncate ${activeRoute && navigationActive ? 'top-24' : 'top-3'
              }`}
          >
            INDOOR — ROUTING FROM OUTSIDE ROAD
          </div>
        )}

        {/* Crosshair Placement Prompt Pill */}
        {placingCrosshairPin && (
          <div className="pointer-events-none absolute top-3 left-3 right-16 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 z-30 flex justify-center">
            <div className="bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[11px] font-semibold px-3 py-1.5 rounded-lg shadow-[0_6px_18px_rgba(15,23,42,0.18)] truncate">
              Pan map to position crosshair
            </div>
          </div>
        )}

        {mapData && (
          <VectorMapCanvas
            payload={mapData.payload}
            originLatLng={mapData.metadata.originLatLng}
            restrictBounds={
              !isOnline
                ? (mapData.metadata.desiredBounds ?? mapData.metadata.scanBounds ?? null)
                : null
            }
            onBasemapModeChange={setBasemapMode}
            camera={camera}
            onCameraChange={setCamera}
            recenterNonce={recenterNonce}
            onUserInteractionChange={handleUserInteractionChange}
            onUserPanStart={handleUserPanStart}
            selectedNodeId={
              activeTarget?.kind === 'node' ? activeTarget.nodeId : null
            }
            selectedMarkId={selectedMarkId}
            activeRoute={activeRoute}
            visitorPosition={posState.position}
            visitorHeadingDeg={smoothedNavHeadingDeg}
            rotationDeg={
              manualRotationDeg ?? (navigationActive ? smoothedNavHeadingDeg : 0)
            }
            onRotationChange={setManualRotationDeg}
            onResetRotation={() =>
              setManualRotationDeg((prev) =>
                prev !== null ? null : navigationActive ? 0 : null,
              )
            }
            showJunctions={false}
            customMarks={customMarks}
            showCenterCrosshair={placingCrosshairPin}
            crosshairAccent="vermilion"
            centerBottomControls={
              placingCrosshairPin
                ? (getCrosshairWorldPoint) => (
                  <div
                    data-canvas-overlay="true"
                    onTouchStart={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    className="rounded-xl bg-[#FFFFFF] border border-slate-200/80 shadow-[0_8px_24px_rgba(15,23,42,0.14)] p-2.5 flex flex-col gap-2 w-[min(88vw,320px)]"
                  >
                    <input
                      type="text"
                      value={customMarkName}
                      maxLength={32}
                      onChange={(e) => setCustomMarkName(e.target.value)}
                      onTouchStart={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      placeholder="Enter pin name (e.g., My Car, Gate B)"
                      aria-label="Enter pin name"
                      className="w-full bg-[#E8EEF5] text-[#0F172A] placeholder:text-[#64748B] rounded-lg px-3 py-2 text-xs font-semibold focus:outline-none focus:bg-[#FFFFFF] focus:ring-1 focus:ring-[#0055FF]"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const crosshairPt = getCrosshairWorldPoint();
                          const inverseVarGps = controller?.getInverseVariancePosition() ?? null;
                          const useGpsAverage =
                            inverseVarGps !== null &&
                            (!posState.position ||
                              distanceMeters(crosshairPt, posState.position) <= 4);
                          const pt = useGpsAverage ? inverseVarGps : crosshairPt;
                          const entryProj = nearestEdgeProjection(
                            pt,
                            mapData.payload.edges,
                            buildNodeLookup(mapData.payload.nodes),
                            15,
                            false,
                          );
                          const label = customMarkName.trim() || 'Saved Spot';
                          const updated = addCustomVisitorMark({
                            mapId: mapData.id,
                            name: label,
                            x: pt.x,
                            y: pt.y,
                            entryPoint: entryProj?.point,
                          });
                          if (label.toLowerCase().includes('vehicle') || label.toLowerCase().includes('car')) {
                            savePrivateParkingPin({
                              mapId: mapData.id,
                              x: pt.x,
                              y: pt.y,
                              note: label,
                            });
                          }
                          setCustomMarks(updated);
                          setPlacingCrosshairPin(false);
                        }}
                        className="flex-1 h-10 px-3 sm:px-4 inline-flex items-center justify-center rounded-lg bg-[#0055FF] text-white text-xs sm:text-sm font-bold whitespace-nowrap hover:bg-[#0044CC] cursor-pointer transition-colors"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => setPlacingCrosshairPin(false)}
                        title="Cancel Spot Placement"
                        aria-label="Cancel Spot Placement"
                        className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] cursor-pointer shrink-0 transition-colors"
                      >
                        <CloseXIcon size={17} />
                      </button>
                    </div>
                  </div>
                )
                : undefined
            }
            rightFloatingControls={
              <div className="flex flex-col items-end gap-2">
                <button
                  type="button"
                  title="Center on my location"
                  aria-label="Center on my location"
                  onClick={handleRecenter}
                  className={`w-10 h-10 inline-flex items-center justify-center bg-[#FFFFFF] text-[#0F172A] rounded-lg hover:bg-[#E8EEF5] cursor-pointer transition-colors ${basemapMode === 'satellite'
                    ? 'border border-slate-300/80 shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
                    : 'border border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
                    }`}
                >
                  <CrosshairTargetIcon size={18} />
                </button>

                <button
                  type="button"
                  title={
                    accessibleOnly
                      ? 'Step-Free Paths Only (On)'
                      : 'All Paths (Toggle Step-Free)'
                  }
                  aria-label={
                    accessibleOnly
                      ? 'Step-Free Paths Only (On)'
                      : 'Toggle Step-Free Paths'
                  }
                  onClick={() => setAccessibleOnly((v) => !v)}
                  className={`w-10 h-10 inline-flex items-center justify-center rounded-lg cursor-pointer transition-colors ${basemapMode === 'satellite'
                    ? 'shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
                    : 'shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
                    } ${accessibleOnly
                      ? 'bg-[#0F8A4B] text-white border border-[#0F8A4B]'
                      : 'bg-[#FFFFFF] text-[#0F172A] border border-slate-300/80 hover:bg-[#E8EEF5]'
                    }`}
                >
                  <AccessibleIcon size={18} />
                </button>

                <button
                  type="button"
                  title="Mark Location / Pin"
                  aria-label="Mark Location / Pin"
                  onClick={handleOpenCrosshairPin}
                  className={`w-10 h-10 inline-flex items-center justify-center rounded-lg cursor-pointer transition-colors ${basemapMode === 'satellite'
                    ? 'shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
                    : 'shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
                    } ${placingCrosshairPin
                      ? 'bg-[#0D9488] text-white border border-[#0D9488]'
                      : 'bg-[#FFFFFF] text-[#0F172A] border border-slate-300/80 hover:bg-[#E8EEF5]'
                    }`}
                >
                  <PinPlusIcon size={18} />
                </button>
              </div>
            }
            onCustomMarkTap={handleSelectCustomMark}
            onNodeTap={(node) => {
              if (node.type === 'poi') {
                handleSelectPoi(node);
              }
            }}
          />
        )}

        {/* Proximity Alert When Within 5m of Saved Spot */}
        {!placingCrosshairPin && activeCustomPinForBanner && (
          <div
            className={`pointer-events-none absolute inset-x-3 z-20 flex justify-center ${activeRoute && !navigationActive ? 'bottom-32 sm:bottom-24' : 'bottom-12 sm:bottom-5'
              }`}
          >
            <div className="pointer-events-auto w-full max-w-xl">
              <ReachedVehicleBanner
                parkingPin={{
                  mapId: activeCustomPinForBanner.mapId,
                  x: activeCustomPinForBanner.x,
                  y: activeCustomPinForBanner.y,
                  note: activeCustomPinForBanner.name,
                  timestamp: activeCustomPinForBanner.timestamp,
                }}
                visitorPosition={posState.position}
                onClearPin={() => handleDeleteCustomMark(activeCustomPinForBanner.id)}
              />
            </div>
          </div>
        )}

        {/* State 2: Dark Obsidian Route Preview Card Floating at Bottom (clears scale ruler & right zoom on mobile) */}
        {!navigationActive && !placingCrosshairPin && (activeRoute || (selectedMarkId && activeCustomPinForBanner)) && (
          <div className="pointer-events-none absolute bottom-11 sm:bottom-5 left-3 right-3 md:right-16 z-30 flex justify-center">
            <div className="pointer-events-auto w-full max-w-xl">
              {activeRoute ? (
                <TurnByTurnBanner
                  route={activeRoute}
                  visitorPosition={posState.position}
                  navigationActive={false}
                  canRemoveCustomPin={Boolean(selectedMarkId)}
                  onRemoveCustomPin={
                    selectedMarkId
                      ? () => handleDeleteCustomMark(selectedMarkId)
                      : undefined
                  }
                  onStartNavigation={handleStartNavigation}
                  onClearRoute={handleClearRoute}
                />
              ) : (
                activeCustomPinForBanner && (
                  <div
                    role="region"
                    aria-label="Selected Custom Pin"
                    className="w-full rounded-xl bg-[#0F172A] text-[#FFFFFF] shadow-[0_10px_28px_rgba(15,23,42,0.28)] pt-3 pb-3.5 px-4 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="font-mono-tech text-[11px] font-semibold text-[#5EEAD4] uppercase tracking-wide truncate">
                        MY PIN
                      </p>
                      <p className="text-sm sm:text-base font-bold text-[#FFFFFF] leading-snug mt-0.5 truncate">
                        {activeCustomPinForBanner.name}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleDeleteCustomMark(activeCustomPinForBanner.id)}
                        title="Remove Pin"
                        aria-label="Remove Pin"
                        className="h-10 px-2.5 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#1E293B] text-[#FCA5A5] border border-slate-600/80 hover:bg-[#DC2626] hover:text-white hover:border-[#DC2626] text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer"
                      >
                        <TrashIcon size={15} />
                        <span>Remove Pin</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleClearRoute}
                        title="Close Pin Card"
                        aria-label="Close Pin Card"
                        className="w-10 h-10 inline-flex items-center justify-center rounded-lg bg-[#1E293B] text-[#FFFFFF] hover:bg-[#334155] transition-colors cursor-pointer"
                      >
                        <CloseXIcon size={18} />
                      </button>
                    </div>
                  </div>
                )
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
