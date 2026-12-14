import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  buildNodeLookup,
  checkGraphHealth,
  compileGraph,
  distanceMeters,
  latLngToMeters,
  nearestEdgeProjection,
  simplifyPolylineRDP,
  snapEndpointToNode,
} from '../engine/graphCompiler';
import {
  isNullIsland,
  type ScanResult,
} from '../engine/overpassScanner';
import {
  resolveOutdoorAnchoredPosition,
  sampleBestGpsFix,
} from '../engine/positioning';
import { isFirebaseConfigured, subscribeAuth } from '../lib/firebase';
import {
  EVENT_CLOUD_RETENTION_MS,
  computeEventExpiresAtMs,
  fetchMapFromCloud,
  publishMapToCloud,
} from '../services/mapCloud';
import { getCachedMap, saveCachedMap } from '../storage/mapCache';
import {
  cacheVenueTilesOffline,
  type BasemapMode,
} from '../utils/offlineTileCache';
import type {
  CustomPoiIcon,
  DesiredBounds,
  MapEdge,
  MapMode,
  MapNode,
  OffNetMap,
  PinCategory,
  PoiNode,
  Point2D,
} from '../types/map';
import {
  VectorMapCanvas,
  computeFitCamera,
  type MapCamera,
} from '../components/map/VectorMapCanvas';
import { PublishShareModal } from '../components/studio/PublishShareModal';
import { RegionScannerModal } from '../components/studio/RegionScannerModal';
import {
  ClearAllButton,
  HorizontalSymbolStrip,
  StudioInspector,
} from '../components/studio/StudioInspector';
import { StatusTag, SwissButton } from '../components/ui/SwissPrimitives';
import {
  BlockPathIcon,
  BrandMarkIcon,
  CalendarIcon,
  CheckIcon,
  ChevronDownIcon,
  CloseXIcon,
  DesireAreaIcon,
  DrawPathIcon,
  DropPinIcon,
  GridSymbolsIcon,
  ScanRegionIcon,
  SelectToolIcon,
  TransitSymbol,
  UndoIcon,
  WalkGpsIcon,
} from '../components/ui/TransitIcons';

type StudioTool = 'select' | 'pin' | 'path' | 'block' | 'desireArea';

type JoinSnapTarget =
  | { kind: 'node'; nodeId: string; point: Point2D }
  | { kind: 'edge'; edge: MapEdge; point: Point2D };

interface StudioPageProps {
  initialMapId?: string;
  onBackHome: () => void;
  onRequireSignIn?: () => void;
}

function toScheduleDateValue(unixSec: number): string {
  const safeMs =
    Number.isFinite(unixSec) && unixSec > 0 ? unixSec * 1000 : Date.now();
  const d = new Date(safeMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseScheduleDateMs(value: string, endOfDay: boolean): number | null {
  if (!value) return null;
  const parts = value.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null;
  const [y, m, d] = parts;
  const dt = endOfDay
    ? new Date(y, m - 1, d, 23, 59, 59, 0)
    : new Date(y, m - 1, d, 0, 0, 0, 0);
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function slugifyMapId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return slug || `venue-${Math.floor(Date.now() / 1000) % 100000}`;
}

function createInitialMap(): OffNetMap {
  const nowSec = Math.floor(Date.now() / 1000);
  const eventEnd = nowSec + 86400 * 2;
  const eventEndAt = eventEnd * 1000;
  const deleteAfterAt = eventEndAt + EVENT_CLOUD_RETENTION_MS;
  return {
    id: `venue-${nowSec % 100000}`,
    creatorUid: 'local',
    name: 'Untitled Outdoor Venue',
    mode: 'temporary',
    isPermanent: false,
    eventStart: nowSec,
    eventStartAt: nowSec * 1000,
    eventEnd,
    eventEndAt,
    deleteAfterAt,
    existenceEnd: Math.floor(deleteAfterAt / 1000),
    expiresAt: deleteAfterAt,
    version: 1,
    metadata: {
      originLatLng: [0, 0],
      northOffsetDeg: 0,
    },
    payload: {
      nodes: [],
      edges: [],
      buildings: [],
    },
  };
}

function computeMapSnapshotHash(map: OffNetMap): string {
  return JSON.stringify({
    title: (map.name || '').trim(),
    mode: map.mode,
    originLatLng: [
      Number(map.metadata.originLatLng[0].toFixed(6)),
      Number(map.metadata.originLatLng[1].toFixed(6)),
    ],
    desiredBounds: map.metadata.desiredBounds ?? null,
    scanBounds: map.metadata.scanBounds ?? null,
    existenceStart: map.eventStart,
    eventEnd: map.eventEnd,
    existenceEnd: map.existenceEnd,
    buildings: (map.payload.buildings ?? []).map((b) => ({
      id: b.id,
      name: b.name,
      points: b.points.map((p) => [p.x, p.y]),
    })),
    nodes: (map.payload.nodes ?? []).map((n) =>
      n.type === 'poi'
        ? [
          n.id,
          n.x,
          n.y,
          n.type,
          n.label,
          n.category,
          n.customIcon ?? null,
          n.entryNodeId ?? '',
        ]
        : [n.id, n.x, n.y, n.type],
    ),
    edges: (map.payload.edges ?? []).map((e) => [
      e.id,
      e.from,
      e.to,
      e.distance,
      e.accessible,
      e.closed,
    ]),
  });
}

function triggerHaptic(durationMs = 10): void {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    navigator.vibrate(durationMs);
  }
}

export function StudioPage({
  initialMapId,
  onBackHome,
  onRequireSignIn,
}: StudioPageProps) {
  const [user, setUser] = useState<User | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [mapData, setMapData] = useState<OffNetMap>(createInitialMap);
  const [originLat, setOriginLat] = useState<number | null>(null);
  const [originLng, setOriginLng] = useState<number | null>(null);
  const [hasLiveGpsFix, setHasLiveGpsFix] = useState(false);
  const [idLocked, setIdLocked] = useState(Boolean(initialMapId));
  const [canvasReady, setCanvasReady] = useState(Boolean(initialMapId));
  const [camera, setCamera] = useState<MapCamera>({
    centerX: 0,
    centerY: 0,
    pxPerMeter: 4,
  });
  const [mapRotationDeg, setMapRotationDeg] = useState(0);

  const [tool, setTool] = useState<StudioTool>('select');
  const [activeCategory, setActiveCategory] = useState<PinCategory>('Stage');
  const [activeCustomIcon, setActiveCustomIcon] = useState<CustomPoiIcon | null>(null);
  const [draftDesiredBounds, setDraftDesiredBounds] = useState<DesiredBounds | null>(null);
  const [basemapMode, setBasemapMode] = useState<BasemapMode>('street');
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [pendingPathNodeId, setPendingPathNodeId] = useState<string | null>(null);
  const [hoverMetricPoint, setHoverMetricPoint] = useState<Point2D | null>(null);
  const [history, setHistory] = useState<OffNetMap['payload'][]>([]);

  const [scannerOpen, setScannerOpen] = useState(false);
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false);
  const [scheduleIsPermanent, setScheduleIsPermanent] = useState(false);
  const [scheduleStartInput, setScheduleStartInput] = useState(() =>
    toScheduleDateValue(Math.floor(Date.now() / 1000)),
  );
  const [scheduleEndInput, setScheduleEndInput] = useState(() =>
    toScheduleDateValue(Math.floor(Date.now() / 1000) + 86400 * 2),
  );
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [mobileSheetOpen, setMobileSheetOpen] = useState(false);
  const [mobilePinPickerOpen, setMobilePinPickerOpen] = useState(false);
  const [isMobileViewport, setIsMobileViewport] = useState(false);
  const [isCoarsePointer, setIsCoarsePointer] = useState(false);
  const [walkRecording, setWalkRecording] = useState(false);
  const [publishModalState, setPublishModalState] = useState<null | 'cloud' | 'local-only'>(
    null,
  );
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [isPublishing, setIsPublishing] = useState(false);
  const [publishError, setPublishError] = useState<string | null>(null);
  const [lastPublishedHash, setLastPublishedHash] = useState<string | null>(null);
  const [unchangedOnPublish, setUnchangedOnPublish] = useState(false);
  const [studioUserLocation, setStudioUserLocation] = useState<{
    x: number;
    y: number;
    accuracyMeters?: number;
    indoorBypassed?: boolean;
  } | null>(null);
  const [blankGridGpsOff, setBlankGridGpsOff] = useState(false);

  const walkWatchRef = useRef<number | null>(null);
  const lastWalkNodeRef = useRef<{ id: string; point: Point2D } | null>(null);
  const walkSessionRef = useRef<{
    points: Point2D[];
    nodeIds: Set<string>;
    edgeIds: Set<string>;
  } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blankGridAnchorSeqRef = useRef(0);
  const isUserInteractingRef = useRef(false);
  const latestPayloadRef = useRef(mapData.payload);
  latestPayloadRef.current = mapData.payload;

  const handleUserInteractionChange = useCallback((interacting: boolean) => {
    isUserInteractingRef.current = interacting;
  }, []);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(null), 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    return subscribeAuth((nextUser) => {
      setUser(nextUser);
      setAuthChecked(true);
    });
  }, []);

  const isAuthenticatedOrganizer = Boolean(user && !user.isAnonymous);

  useEffect(() => {
    if (!authChecked || isAuthenticatedOrganizer) return;
    if (onRequireSignIn) {
      onRequireSignIn();
    } else {
      onBackHome();
    }
  }, [authChecked, isAuthenticatedOrganizer, onBackHome, onRequireSignIn]);

  useEffect(() => {
    const checkViewport = () => setIsMobileViewport(window.innerWidth < 768);
    checkViewport();
    window.addEventListener('resize', checkViewport);
    return () => window.removeEventListener('resize', checkViewport);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(pointer: coarse)');
    const sync = () => setIsCoarsePointer(mq.matches);
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !('geolocation' in navigator) ||
      isNullIsland(
        mapData.metadata.originLatLng[0],
        mapData.metadata.originLatLng[1],
      )
    ) {
      return;
    }

    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const la = pos.coords.latitude;
        const ln = pos.coords.longitude;
        if (isNullIsland(la, ln)) return;
        const pt = latLngToMeters([la, ln], mapData.metadata.originLatLng);
        if (Math.hypot(pt.x, pt.y) > 2500) return;
        setHasLiveGpsFix(true);
        const resolved = resolveOutdoorAnchoredPosition(
          pt,
          pos.coords.accuracy,
          latestPayloadRef.current,
        );
        setBlankGridGpsOff(false);
        setStudioUserLocation({
          x: Number(resolved.point.x.toFixed(2)),
          y: Number(resolved.point.y.toFixed(2)),
          accuracyMeters: pos.coords.accuracy,
          indoorBypassed: resolved.indoorBypassed,
        });
      },
      () => {
        // Keep last location on transient GPS drop
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 },
    );

    return () => {
      navigator.geolocation.clearWatch(watchId);
    };
  }, [mapData.metadata.originLatLng]);

  useEffect(() => {
    if (!initialMapId) return;
    let active = true;
    (async () => {
      const synced = await fetchMapFromCloud(initialMapId, { forceNetwork: true });
      const local = synced.map ?? (await getCachedMap(initialMapId))?.map ?? null;
      if (!active || !local) return;
      setMapData(local);
      if (!isNullIsland(local.metadata.originLatLng[0], local.metadata.originLatLng[1])) {
        setOriginLat(local.metadata.originLatLng[0]);
        setOriginLng(local.metadata.originLatLng[1]);
      }
      setLastPublishedHash(computeMapSnapshotHash(local));
      setIdLocked(true);
      setCanvasReady(true);
      setCamera(computeFitCamera(local.payload));
    })();
    return () => {
      active = false;
    };
  }, [initialMapId]);

  const graphHealth = useMemo(() => checkGraphHealth(mapData.payload), [mapData.payload]);
  const nodeLookup = useMemo(() => buildNodeLookup(mapData.payload.nodes), [mapData.payload.nodes]);

  const selectedNode = useMemo(
    () => mapData.payload.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [mapData.payload.nodes, selectedNodeId],
  );

  const selectedEdge = useMemo(
    () => mapData.payload.edges.find((e) => e.id === selectedEdgeId) ?? null,
    [mapData.payload.edges, selectedEdgeId],
  );

  const draftFromPoint = useMemo(() => {
    if (!pendingPathNodeId) return null;
    return mapData.payload.nodes.find((n) => n.id === pendingPathNodeId) ?? null;
  }, [mapData.payload.nodes, pendingPathNodeId]);

  const commitPayload = useCallback((nextRaw: OffNetMap['payload'], recordHistory = true) => {
    setCanvasReady(true);
    setMapData((prev) => {
      if (recordHistory) {
        setHistory((h) => [...h.slice(-19), prev.payload]);
      }
      const compiled = compileGraph(nextRaw);
      return { ...prev, payload: compiled };
    });
  }, []);

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (h.length === 0) return h;
      const previous = h[h.length - 1];
      setMapData((prev) => ({ ...prev, payload: previous }));
      triggerHaptic();
      showToast('Undone');
      return h.slice(0, -1);
    });
    setPendingPathNodeId(null);
  }, [showToast]);

  const handleClearAll = useCallback(() => {
    setHistory((h) => [...h.slice(-19), mapData.payload]);
    setMapData((prev) => ({
      ...prev,
      payload: { nodes: [], edges: [], buildings: [] },
    }));
    setPendingPathNodeId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setCanvasReady(true);
    triggerHaptic();
    showToast('Canvas cleared');
  }, [mapData.payload, showToast]);

  const snapRadiusMeters = Math.max(
    isMobileViewport ? 24 / camera.pxPerMeter : 3,
    12 / camera.pxPerMeter,
  );

  const resolveJoinSnap = useCallback(
    (pt: Point2D): JoinSnapTarget | null => {
      const snappedNode = snapEndpointToNode(
        pt,
        mapData.payload.nodes,
        snapRadiusMeters,
      );
      if (snappedNode && snappedNode.id !== pendingPathNodeId) {
        return {
          kind: 'node',
          nodeId: snappedNode.id,
          point: { x: snappedNode.x, y: snappedNode.y },
        };
      }

      const edgeProj = nearestEdgeProjection(
        pt,
        mapData.payload.edges,
        nodeLookup,
        snapRadiusMeters,
        true,
      );
      if (edgeProj) {
        return {
          kind: 'edge',
          edge: edgeProj.edge,
          point: {
            x: Number(edgeProj.point.x.toFixed(2)),
            y: Number(edgeProj.point.y.toFixed(2)),
          },
        };
      }
      return null;
    },
    [mapData.payload.nodes, mapData.payload.edges, nodeLookup, snapRadiusMeters, pendingPathNodeId],
  );

  const centerPoint: Point2D = useMemo(
    () => ({
      x: Number(camera.centerX.toFixed(2)),
      y: Number(camera.centerY.toFixed(2)),
    }),
    [camera.centerX, camera.centerY],
  );

  const pathAimPoint =
    tool === 'path' ? (isMobileViewport ? centerPoint : hoverMetricPoint) : null;

  const activeJoinSnap = useMemo(() => {
    if (tool !== 'path' || !pathAimPoint) return null;
    return resolveJoinSnap(pathAimPoint);
  }, [tool, pathAimPoint, resolveJoinSnap]);

  const previewTargetPoint =
    tool === 'path' && pendingPathNodeId && pathAimPoint
      ? (activeJoinSnap?.point ?? pathAimPoint)
      : null;

  const dropPinAt = useCallback(
    (pt: Point2D) => {
      // Collision guard: prevent overlapping pins within 4m or 28px screen radius
      const collisionRadiusMeters = Math.max(4, 28 / camera.pxPerMeter);
      let existingPoi: PoiNode | null = null;
      let minDist = collisionRadiusMeters;
      for (const node of mapData.payload.nodes) {
        if (node.type !== 'poi') continue;
        const d = distanceMeters(pt, node);
        if (d <= minDist) {
          minDist = d;
          existingPoi = node;
        }
      }

      if (existingPoi) {
        setSelectedNodeId(existingPoi.id);
        setSelectedEdgeId(null);
        triggerHaptic(15);
        showToast('Pin already exists here — edit or delete it');
        return;
      }

      const id = `poi_${Date.now().toString(36)}_${Math.floor(Math.random() * 100)}`;
      const count =
        mapData.payload.nodes.filter(
          (n) => n.type === 'poi' && n.category === activeCategory,
        ).length + 1;
      const newPoi: PoiNode = {
        id,
        x: Number(pt.x.toFixed(2)),
        y: Number(pt.y.toFixed(2)),
        type: 'poi',
        label:
          activeCategory === 'Custom'
            ? `Custom ${count}`
            : `${activeCategory} ${count}`,
        category: activeCategory,
        ...(activeCategory === 'Custom' && activeCustomIcon
          ? { customIcon: activeCustomIcon }
          : {}),
      };
      commitPayload({
        ...mapData.payload,
        nodes: [...mapData.payload.nodes, newPoi],
      });
      setSelectedNodeId(id);
      setSelectedEdgeId(null);
      triggerHaptic(10);
      showToast('Pin dropped');
    },
    [
      activeCategory,
      activeCustomIcon,
      camera.pxPerMeter,
      commitPayload,
      mapData.payload,
      showToast,
    ],
  );

  const addPathVertexAt = useCallback(
    (rawPt: Point2D) => {
      const snap = resolveJoinSnap(rawPt);
      const nextNodes = [...mapData.payload.nodes];
      let nextEdges = [...mapData.payload.edges];
      let targetNodeId: string;
      let joinedExisting = false;

      if (snap?.kind === 'node') {
        targetNodeId = snap.nodeId;
        joinedExisting = true;
      } else if (snap?.kind === 'edge') {
        targetNodeId = `j_${Date.now().toString(36)}_${Math.floor(Math.random() * 100)}`;
        const joinNode: MapNode = {
          id: targetNodeId,
          x: snap.point.x,
          y: snap.point.y,
          type: 'junction',
        };
        nextNodes.push(joinNode);

        const fromNode = nodeLookup.get(snap.edge.from);
        const toNode = nodeLookup.get(snap.edge.to);
        if (fromNode && toNode) {
          nextEdges = nextEdges.flatMap((e) =>
            e.id === snap.edge.id
              ? [
                {
                  ...e,
                  to: targetNodeId,
                  distance: Number(distanceMeters(fromNode, joinNode).toFixed(2)),
                },
                {
                  ...e,
                  id: `e_${Date.now().toString(36)}_s`,
                  from: targetNodeId,
                  distance: Number(distanceMeters(joinNode, toNode).toFixed(2)),
                },
              ]
              : [e],
          );
        }
        joinedExisting = true;
      } else {
        targetNodeId = `j_${Date.now().toString(36)}_${Math.floor(Math.random() * 100)}`;
        nextNodes.push({
          id: targetNodeId,
          x: Number(rawPt.x.toFixed(2)),
          y: Number(rawPt.y.toFixed(2)),
          type: 'junction',
        });
      }

      if (!pendingPathNodeId) {
        if (!snap || snap.kind === 'edge') {
          commitPayload({ ...mapData.payload, nodes: nextNodes, edges: nextEdges });
        } else {
          setCanvasReady(true);
        }
        setPendingPathNodeId(targetNodeId);
        setSelectedNodeId(targetNodeId);
        triggerHaptic();
        showToast(joinedExisting ? 'Chain started at node' : 'Path started');
        return;
      }

      if (pendingPathNodeId === targetNodeId) {
        setPendingPathNodeId(null);
        showToast('Path chain ended');
        return;
      }

      const fromNode = nextNodes.find((n) => n.id === pendingPathNodeId);
      const toNode = nextNodes.find((n) => n.id === targetNodeId);
      if (!fromNode || !toNode) return;

      const newEdge: MapEdge = {
        id: `e_${Date.now().toString(36)}_${Math.floor(Math.random() * 100)}`,
        from: fromNode.id,
        to: toNode.id,
        distance: Number(distanceMeters(fromNode, toNode).toFixed(2)),
        accessible: true,
        closed: false,
      };

      commitPayload({
        ...mapData.payload,
        nodes: nextNodes,
        edges: [...nextEdges, newEdge],
      });
      setPendingPathNodeId(targetNodeId);
      setSelectedNodeId(targetNodeId);
      triggerHaptic();
      showToast(joinedExisting ? 'Path joined' : 'Segment added');
    },
    [
      commitPayload,
      mapData.payload,
      nodeLookup,
      pendingPathNodeId,
      resolveJoinSnap,
      showToast,
    ],
  );

  const handleUpdatePoi = useCallback(
    (nodeId: string, patch: Partial<PoiNode>) => {
      commitPayload({
        ...mapData.payload,
        nodes: mapData.payload.nodes.map((n) =>
          n.id === nodeId && n.type === 'poi' ? { ...n, ...patch } : n,
        ),
      });
    },
    [commitPayload, mapData.payload],
  );

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const target = mapData.payload.nodes.find((n) => n.id === nodeId);
      commitPayload({
        ...mapData.payload,
        nodes: mapData.payload.nodes.filter((n) => n.id !== nodeId),
        edges: mapData.payload.edges.filter(
          (e) => e.from !== nodeId && e.to !== nodeId,
        ),
      });
      setSelectedNodeId(null);
      if (pendingPathNodeId === nodeId) {
        setPendingPathNodeId(null);
      }
      triggerHaptic(10);
      showToast(target?.type === 'junction' ? 'Junction deleted' : 'Pin deleted');
    },
    [commitPayload, mapData.payload, pendingPathNodeId, showToast],
  );

  const handleDeleteEdge = useCallback(
    (edgeId: string) => {
      const remainingEdges = mapData.payload.edges.filter((e) => e.id !== edgeId);
      const connectedIds = new Set<string>();
      for (const e of remainingEdges) {
        connectedIds.add(e.from);
        connectedIds.add(e.to);
      }
      // Remove orphaned 0-degree junction nodes while preserving POI pins
      const remainingNodes = mapData.payload.nodes.filter(
        (n) => n.type === 'poi' || connectedIds.has(n.id),
      );
      commitPayload({
        ...mapData.payload,
        nodes: remainingNodes,
        edges: remainingEdges,
      });
      setSelectedEdgeId(null);
      if (pendingPathNodeId && !connectedIds.has(pendingPathNodeId)) {
        setPendingPathNodeId(null);
      }
      triggerHaptic(10);
      showToast('Path deleted');
    },
    [commitPayload, mapData.payload, pendingPathNodeId, showToast],
  );

  // Desktop Keyboard Shortcuts (V, P, L, B, Delete/Backspace, Ctrl/Cmd+Z, Esc)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedNodeId) {
          e.preventDefault();
          handleDeleteNode(selectedNodeId);
          return;
        }
        if (selectedEdgeId) {
          e.preventDefault();
          handleDeleteEdge(selectedEdgeId);
          return;
        }
      }

      if (e.key === 'Escape') {
        if (pendingPathNodeId) {
          setPendingPathNodeId(null);
          showToast('Path chain ended');
        } else {
          setSelectedNodeId(null);
          setSelectedEdgeId(null);
          setMobilePinPickerOpen(false);
        }
        return;
      }

      const key = e.key.toLowerCase();
      if (key === 'v') {
        setTool('select');
        setPendingPathNodeId(null);
      } else if (key === 'p') {
        setTool('pin');
        setPendingPathNodeId(null);
      } else if (key === 'l') {
        setTool('path');
      } else if (key === 'b') {
        setTool('block');
        setPendingPathNodeId(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleDeleteEdge,
    handleDeleteNode,
    handleUndo,
    pendingPathNodeId,
    selectedEdgeId,
    selectedNodeId,
    showToast,
  ]);

  const handleSelectLibrarySymbol = useCallback((category: PinCategory) => {
    setCanvasReady(true);
    setActiveCategory(category);
    setTool('pin');
    setPendingPathNodeId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    triggerHaptic(10);
  }, []);

  const handleCanvasTap = (pt: Point2D, crosshairWorld: Point2D) => {
    setCanvasReady(true);
    setMobilePinPickerOpen(false);
    // On mobile (< 768px), ignore finger tap coordinates and place strictly at center crosshair (+)
    const targetPoint = isMobileViewport ? crosshairWorld : pt;
    if (tool === 'pin') {
      dropPinAt(targetPoint);
    } else if (tool === 'path') {
      addPathVertexAt(targetPoint);
    } else {
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
    }
  };

  const handleNodeTap = (node: MapNode) => {
    setCanvasReady(true);
    if (!isMobileViewport && tool === 'path') {
      addPathVertexAt(node);
      return;
    }
    setSelectedNodeId(node.id);
    setSelectedEdgeId(null);
  };

  const handleEdgeTap = (edge: MapEdge) => {
    setCanvasReady(true);
    if (tool === 'block') {
      commitPayload({
        ...mapData.payload,
        edges: mapData.payload.edges.map((e) =>
          e.id === edge.id ? { ...e, closed: !e.closed } : e,
        ),
      });
      setSelectedEdgeId(edge.id);
      setSelectedNodeId(null);
      triggerHaptic();
      showToast(edge.closed ? 'Path reopened' : 'Path blocked');
      return;
    }
    setSelectedEdgeId(edge.id);
    setSelectedNodeId(null);
  };

  const startBlankGridWithLiveAnchor = useCallback(async () => {
    const seq = ++blankGridAnchorSeqRef.current;
    setScannerOpen(false);
    setCanvasReady(true);
    setPendingPathNodeId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setBlankGridGpsOff(false);
    setCamera({ centerX: 0, centerY: 0, pxPerMeter: 3 });

    try {
      const gps = await sampleBestGpsFix({
        collectMs: 2000,
        targetAccuracyMeters: 25,
        timeoutMs: 4000,
      });
      if (blankGridAnchorSeqRef.current !== seq) return;

      if (!gps.ok || !gps.latLng) {
        setBlankGridGpsOff(true);
        return;
      }

      const nextOriginLatLng: [number, number] = [
        Number(gps.latLng[0].toFixed(6)),
        Number(gps.latLng[1].toFixed(6)),
      ];
      const acc = gps.accuracyMeters ?? 10;
      const anchor = resolveOutdoorAnchoredPosition(
        { x: 0, y: 0 },
        acc,
        latestPayloadRef.current,
      );

      setOriginLat(nextOriginLatLng[0]);
      setOriginLng(nextOriginLatLng[1]);
      setHasLiveGpsFix(true);
      setMapData((prev) => ({
        ...prev,
        metadata: {
          ...prev.metadata,
          originLatLng: nextOriginLatLng,
        },
      }));
      setCamera({
        centerX: anchor.point.x,
        centerY: anchor.point.y,
        pxPerMeter: 3,
      });
      setStudioUserLocation({
        x: anchor.point.x,
        y: anchor.point.y,
        accuracyMeters: acc,
        indoorBypassed: anchor.indoorBypassed,
      });
    } catch {
      if (blankGridAnchorSeqRef.current === seq) {
        setBlankGridGpsOff(true);
      }
    }
  }, []);

  const handleLiveLocationLocked = useCallback(
    (latLng: [number, number], accuracyMeters: number) => {
      const liveLat = Number(latLng[0].toFixed(6));
      const liveLng = Number(latLng[1].toFixed(6));
      setOriginLat(liveLat);
      setOriginLng(liveLng);
      setHasLiveGpsFix(true);
      setBlankGridGpsOff(false);
      setCanvasReady(true);
      setCamera({ centerX: 0, centerY: 0, pxPerMeter: 3 });
      setStudioUserLocation({
        x: 0,
        y: 0,
        accuracyMeters,
        indoorBypassed: false,
      });

      const prevOrigin = mapData.metadata.originLatLng;
      const movedOrigin =
        isNullIsland(prevOrigin[0], prevOrigin[1]) ||
        distanceMeters(latLngToMeters([liveLat, liveLng], prevOrigin), { x: 0, y: 0 }) > 10;

      setMapData((prev) => ({
        ...prev,
        metadata: {
          ...prev.metadata,
          originLatLng: [liveLat, liveLng],
          ...(movedOrigin ? { desiredBounds: undefined, scanBounds: undefined } : {}),
        },
        payload: movedOrigin
          ? { nodes: [], edges: [], buildings: [] }
          : prev.payload,
      }));
    },
    [mapData.metadata.originLatLng],
  );

  const handleScanComplete = (result: ScanResult) => {
    blankGridAnchorSeqRef.current++;
    setScannerOpen(false);
    setCanvasReady(true);
    setPendingPathNodeId(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setBlankGridGpsOff(false);

    if (result.source === 'blank-canvas') {
      void startBlankGridWithLiveAnchor();
      return;
    }

    try {
      const nextOrigin = result.metadata?.originLatLng ?? mapData.metadata.originLatLng;
      if (!isNullIsland(nextOrigin[0], nextOrigin[1])) {
        setOriginLat(nextOrigin[0]);
        setOriginLng(nextOrigin[1]);
        setHasLiveGpsFix(true);
      }

      const prevOrigin = mapData.metadata.originLatLng;
      const originShifted =
        isNullIsland(prevOrigin[0], prevOrigin[1]) ||
        (!isNullIsland(nextOrigin[0], nextOrigin[1]) &&
          distanceMeters(latLngToMeters(nextOrigin, prevOrigin), { x: 0, y: 0 }) > 10);

      const scanNodes = (result.payload?.nodes ?? []).filter(
        (n) => n && typeof n.id === 'string' && Number.isFinite(n.x) && Number.isFinite(n.y),
      );
      const scanEdges = (result.payload?.edges ?? []).filter(
        (e) => e && typeof e.id === 'string' && typeof e.from === 'string' && typeof e.to === 'string',
      );
      const scanBuildings = (result.payload?.buildings ?? []).filter(
        (b) =>
          b &&
          typeof b.id === 'string' &&
          Array.isArray(b.points) &&
          b.points.length >= 3 &&
          b.points.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y)),
      );

      // Clear previously scanned OSM/earlier-location vectors before applying new scan
      setHistory((h) => [...h.slice(-19), mapData.payload]);

      const manualNodes = originShifted
        ? []
        : (mapData.payload.nodes ?? []).filter(
          (n) =>
            !n.id.startsWith('osm_') &&
            !n.id.startsWith('osm_poi_') &&
            !n.id.startsWith('j_'),
        );
      const manualNodeIds = new Set(manualNodes.map((n) => n.id));
      const manualEdges = originShifted
        ? []
        : (mapData.payload.edges ?? []).filter(
          (e) =>
            !e.id.startsWith('e_osm_') &&
            manualNodeIds.has(e.from) &&
            manualNodeIds.has(e.to),
        );
      const manualBuildings = originShifted
        ? []
        : (mapData.payload.buildings ?? []).filter(
          (b) => !b.id.startsWith('b_osm_'),
        );

      const existingIds = new Set<string>([
        ...manualNodes.map((n) => n.id),
        ...manualEdges.map((e) => e.id),
        ...manualBuildings.map((b) => b.id),
      ]);

      const mergedPayload = compileGraph({
        nodes: [
          ...manualNodes,
          ...scanNodes.filter((n) => !existingIds.has(n.id)),
        ],
        edges: [
          ...manualEdges,
          ...scanEdges.filter((e) => !existingIds.has(e.id)),
        ],
        buildings: [
          ...manualBuildings,
          ...scanBuildings.filter((b) => !existingIds.has(b.id)),
        ],
      });

      setMapData((prev) => ({
        ...prev,
        metadata: {
          ...(result.metadata ?? prev.metadata),
          ...(originShifted
            ? {}
            : prev.metadata.desiredBounds
              ? { desiredBounds: prev.metadata.desiredBounds }
              : {}),
        },
        payload: mergedPayload,
      }));
      // Center camera smoothly on user's scanned standing spot or outside road anchor
      const acc = result.accuracyMeters ?? 10;
      const anchor = resolveOutdoorAnchoredPosition(
        { x: 0, y: 0 },
        acc,
        mergedPayload,
      );
      setCamera({ centerX: anchor.point.x, centerY: anchor.point.y, pxPerMeter: 3 });
      setStudioUserLocation({
        x: anchor.point.x,
        y: anchor.point.y,
        accuracyMeters: acc,
        indoorBypassed: anchor.indoorBypassed,
      });
      showToast(
        `Scanned ${scanEdges.length} paths & ${scanBuildings.length} buildings`,
      );
    } catch (err) {
      showToast(
        err instanceof Error
          ? `Scan import error: ${err.message}`
          : 'Failed to import scanned map vectors',
      );
    }
  };

  const toggleWalkToDraw = () => {
    if (walkRecording) {
      if (walkWatchRef.current !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(walkWatchRef.current);
      }
      walkWatchRef.current = null;
      lastWalkNodeRef.current = null;
      const session = walkSessionRef.current;
      walkSessionRef.current = null;
      setWalkRecording(false);

      if (session && session.points.length >= 3) {
        const simplified = simplifyPolylineRDP(session.points, 2.0);
        if (simplified.length >= 2 && simplified.length < session.points.length) {
          const ts = Date.now().toString(36);
          const simpNodes: MapNode[] = simplified.map((p, idx) => ({
            id: `w_${ts}_${idx}`,
            x: Number(p.x.toFixed(2)),
            y: Number(p.y.toFixed(2)),
            type: 'junction',
          }));
          const simpEdges: MapEdge[] = [];
          for (let i = 0; i < simpNodes.length - 1; i++) {
            simpEdges.push({
              id: `ew_${ts}_${i}`,
              from: simpNodes[i].id,
              to: simpNodes[i + 1].id,
              distance: Number(distanceMeters(simpNodes[i], simpNodes[i + 1]).toFixed(2)),
              accessible: true,
              closed: false,
            });
          }
          setMapData((prev) => ({
            ...prev,
            payload: compileGraph({
              ...prev.payload,
              nodes: [
                ...prev.payload.nodes.filter((n) => !session.nodeIds.has(n.id)),
                ...simpNodes,
              ],
              edges: [
                ...prev.payload.edges.filter((e) => !session.edgeIds.has(e.id)),
                ...simpEdges,
              ],
            }),
          }));
        }
        showToast(`Walk-to-Draw stopped (${simplified.length} pts)`);
        return;
      }

      showToast('Walk-to-Draw stopped');
      return;
    }

    if (!('geolocation' in navigator)) {
      showToast('GPS unavailable');
      return;
    }

    walkSessionRef.current = {
      points: [],
      nodeIds: new Set(),
      edgeIds: new Set(),
    };
    setCanvasReady(true);
    setWalkRecording(true);
    showToast('Walk-to-Draw active (3m steps)');
    walkWatchRef.current = navigator.geolocation.watchPosition(
      (pos) => {
        const pt = latLngToMeters(
          [pos.coords.latitude, pos.coords.longitude],
          mapData.metadata.originLatLng,
        );
        const last = lastWalkNodeRef.current;
        if (last && distanceMeters(last.point, pt) < 3) return;

        const stamp = `${Date.now().toString(36)}_${Math.floor(Math.random() * 100)}`;
        const newId = `w_${stamp}`;
        const edgeId = `ew_${stamp}`;
        const newNode: MapNode = {
          id: newId,
          x: Number(pt.x.toFixed(2)),
          y: Number(pt.y.toFixed(2)),
          type: 'junction',
        };

        if (walkSessionRef.current) {
          walkSessionRef.current.points.push(pt);
          walkSessionRef.current.nodeIds.add(newId);
          if (last) {
            walkSessionRef.current.edgeIds.add(edgeId);
          }
        }

        setMapData((prev) => {
          const nextNodes = [...prev.payload.nodes, newNode];
          const nextEdges = [...prev.payload.edges];
          if (last) {
            nextEdges.push({
              id: edgeId,
              from: last.id,
              to: newId,
              distance: Number(distanceMeters(last.point, pt).toFixed(2)),
              accessible: true,
              closed: false,
            });
          }
          return {
            ...prev,
            payload: compileGraph({
              ...prev.payload,
              nodes: nextNodes,
              edges: nextEdges,
            }),
          };
        });

        lastWalkNodeRef.current = { id: newId, point: pt };
        if (!isUserInteractingRef.current) {
          setCamera((c) => ({ ...c, centerX: pt.x, centerY: pt.y }));
        }
      },
      (err) => {
        showToast(err.message || 'Walk-to-Draw GPS error');
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 5000 },
    );
  };

  useEffect(() => {
    return () => {
      if (walkWatchRef.current !== null && 'geolocation' in navigator) {
        navigator.geolocation.clearWatch(walkWatchRef.current);
      }
    };
  }, []);

  const publishLiveToCloud = useCallback(
    async (sourceMap: OffNetMap = mapData) => {
      if (!isFirebaseConfigured || !user) return;
      const deleteAfterAt = computeEventExpiresAtMs(sourceMap.mode, sourceMap.eventEnd);
      const eventEndAt =
        sourceMap.mode === 'temporary' ? sourceMap.eventEnd * 1000 : undefined;
      const prepared: OffNetMap = {
        ...sourceMap,
        creatorUid: user.uid,
        ...(typeof eventEndAt === 'number' ? { eventEndAt } : {}),
        ...(typeof deleteAfterAt === 'number'
          ? {
            deleteAfterAt,
            expiresAt: deleteAfterAt,
            existenceEnd: Math.floor(deleteAfterAt / 1000),
          }
          : {}),
      };
      const nextHash = computeMapSnapshotHash(prepared);
      if (lastPublishedHash !== null && nextHash === lastPublishedHash) {
        setUnchangedOnPublish(true);
        setPublishModalState('cloud');
        showToast(`No changes · v${prepared.version} current`);
        return;
      }

      setIsPublishing(true);
      setPublishError(null);
      setUnchangedOnPublish(false);
      try {
        const published = await publishMapToCloud(prepared, user.uid);
        setMapData(published);
        setLastPublishedHash(computeMapSnapshotHash(published));
        setIdLocked(true);
        setPublishModalState('cloud');
        showToast(`Published LIVE · v${published.version}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Cloud publish failed';
        setPublishError(msg);
        showToast(msg);
      } finally {
        setIsPublishing(false);
      }
    },
    [lastPublishedHash, mapData, showToast, user],
  );

  const handlePublish = async () => {
    setPublishError(null);
    const isPerm = mapData.isPermanent === true || mapData.mode === 'permanent';
    const deleteAfterAt = isPerm
      ? undefined
      : computeEventExpiresAtMs('temporary', mapData.eventEnd);
    const eventStartAt =
      !isPerm ? mapData.eventStart * 1000 : mapData.eventStartAt;
    const eventEndAt =
      !isPerm ? mapData.eventEnd * 1000 : undefined;
    const prepared: OffNetMap = {
      ...mapData,
      isPermanent: isPerm,
      mode: isPerm ? 'permanent' : 'temporary',
      creatorUid: user?.uid ?? mapData.creatorUid,
      ...(typeof eventStartAt === 'number' ? { eventStartAt } : {}),
      ...(typeof eventEndAt === 'number' ? { eventEndAt } : { eventEndAt: undefined }),
      ...(typeof deleteAfterAt === 'number'
        ? {
          deleteAfterAt,
          expiresAt: deleteAfterAt,
          existenceEnd: Math.floor(deleteAfterAt / 1000),
        }
        : { deleteAfterAt: undefined, expiresAt: undefined }),
    };
    const currentHash = computeMapSnapshotHash(prepared);

    if (lastPublishedHash !== null && currentHash === lastPublishedHash) {
      setUnchangedOnPublish(true);
      setPublishModalState(isFirebaseConfigured && user ? 'cloud' : 'local-only');
      return;
    }

    setUnchangedOnPublish(false);
    await saveCachedMap(prepared);
    void cacheVenueTilesOffline(prepared);
    setMapData(prepared);
    setIdLocked(true);

    if (isFirebaseConfigured && user) {
      setPublishModalState('local-only');
      await publishLiveToCloud(prepared);
    } else {
      setLastPublishedHash(currentHash);
      setPublishModalState('local-only');
    }
  };

  const handleLifecycleChange = (patch: {
    mode?: MapMode;
    eventStart?: number;
    eventEnd?: number;
  }) => {
    setMapData((prev) => {
      const nextMode = patch.mode ?? prev.mode;
      const nextIsPerm = nextMode === 'permanent';
      const nextStart = patch.eventStart ?? prev.eventStart;
      const nextEnd = patch.eventEnd ?? prev.eventEnd;
      const nextEventStartAt =
        !nextIsPerm ? nextStart * 1000 : prev.eventStartAt;
      const nextEventEndAt =
        !nextIsPerm ? nextEnd * 1000 : undefined;
      const nextDeleteAfterAt = computeEventExpiresAtMs(nextMode, nextEnd);
      return {
        ...prev,
        mode: nextMode,
        isPermanent: nextIsPerm,
        eventStart: nextStart,
        eventStartAt: nextEventStartAt,
        eventEnd: nextEnd,
        eventEndAt: nextEventEndAt,
        deleteAfterAt: nextDeleteAfterAt,
        existenceEnd:
          typeof nextDeleteAfterAt === 'number'
            ? Math.floor(nextDeleteAfterAt / 1000)
            : prev.existenceEnd,
        expiresAt: nextDeleteAfterAt,
      };
    });
  };

  const openScheduleModal = () => {
    setScheduleIsPermanent(Boolean(mapData.isPermanent || mapData.mode === 'permanent'));
    const startSec =
      typeof mapData.eventStartAt === 'number' && mapData.eventStartAt > 0
        ? Math.floor(mapData.eventStartAt / 1000)
        : mapData.eventStart;
    setScheduleStartInput(toScheduleDateValue(startSec));
    const endSec =
      typeof mapData.eventEndAt === 'number' && mapData.eventEndAt > 0
        ? Math.floor(mapData.eventEndAt / 1000)
        : mapData.eventEnd;
    setScheduleEndInput(toScheduleDateValue(endSec));
    setScheduleError(null);
    setScheduleModalOpen(true);
  };

  const handleSaveSchedule = async () => {
    if (scheduleIsPermanent) {
      const startMs = scheduleStartInput
        ? parseScheduleDateMs(scheduleStartInput, false)
        : mapData.eventStart * 1000;
      if (scheduleStartInput && startMs === null) {
        setScheduleError('Select a valid start / launch date.');
        return;
      }
      const eventStart =
        typeof startMs === 'number' ? Math.floor(startMs / 1000) : mapData.eventStart;
      const eventStartAt = typeof startMs === 'number' ? startMs : undefined;
      setScheduleError(null);
      setSavingSchedule(true);
      const {
        eventEndAt: _oldEndAt,
        deleteAfterAt: _oldDeleteAt,
        expiresAt: _oldExpires,
        ...baseMap
      } = mapData;
      const updatedMap: OffNetMap = {
        ...baseMap,
        mode: 'permanent',
        isPermanent: true,
        eventStart,
        ...(typeof eventStartAt === 'number' ? { eventStartAt } : {}),
        eventEnd: eventStart,
        existenceEnd: eventStart,
      };

      try {
        setMapData(updatedMap);
        await saveCachedMap(updatedMap).catch(() => { });
        if ((lastPublishedHash !== null || Boolean(initialMapId)) && isFirebaseConfigured && user) {
          const synced = await publishMapToCloud(updatedMap, user.uid);
          setMapData(synced);
          setLastPublishedHash(computeMapSnapshotHash(synced));
          showToast('Permanent venue saved & synced');
        } else {
          showToast('Marked as Permanent Event');
        }
        setScheduleModalOpen(false);
      } catch (err) {
        setScheduleError(
          err instanceof Error ? err.message : 'Could not sync schedule to cloud.',
        );
      } finally {
        setSavingSchedule(false);
      }
      return;
    }

    const startMs = parseScheduleDateMs(scheduleStartInput, false);
    const endMs = parseScheduleDateMs(scheduleEndInput, true);
    if (startMs === null || endMs === null) {
      setScheduleError('Select valid start and end dates.');
      return;
    }
    if (endMs <= startMs) {
      setScheduleError('End date must be on or after the start date.');
      return;
    }
    setScheduleError(null);
    setSavingSchedule(true);
    const eventStart = Math.floor(startMs / 1000);
    const eventStartAt = startMs;
    const eventEnd = Math.floor(endMs / 1000);
    const eventEndAt = endMs;
    const deleteAfterAt = eventEndAt + EVENT_CLOUD_RETENTION_MS;
    const updatedMap: OffNetMap = {
      ...mapData,
      mode: 'temporary',
      isPermanent: false,
      eventStart,
      eventStartAt,
      eventEnd,
      eventEndAt,
      deleteAfterAt,
      existenceEnd: Math.floor(deleteAfterAt / 1000),
      expiresAt: deleteAfterAt,
    };

    try {
      setMapData(updatedMap);
      await saveCachedMap(updatedMap).catch(() => { });
      if ((lastPublishedHash !== null || Boolean(initialMapId)) && isFirebaseConfigured && user) {
        const synced = await publishMapToCloud(updatedMap, user.uid);
        setMapData(synced);
        setLastPublishedHash(computeMapSnapshotHash(synced));
        showToast('Schedule saved & synced');
      } else {
        showToast('Event schedule updated');
      }
      setScheduleModalOpen(false);
    } catch (err) {
      setScheduleError(
        err instanceof Error ? err.message : 'Could not sync event schedule to cloud.',
      );
    } finally {
      setSavingSchedule(false);
    }
  };

  const hasContent =
    mapData.payload.nodes.length > 0 ||
    mapData.payload.edges.length > 0 ||
    mapData.payload.buildings.length > 0;

  const isCanvasEmpty = !canvasReady && !hasContent;

  const activeDesireBounds =
    tool === 'desireArea'
      ? (draftDesiredBounds ?? mapData.metadata.desiredBounds ?? null)
      : (mapData.metadata.desiredBounds ?? null);

  const desireAreaDimensions = useMemo(() => {
    if (!activeDesireBounds || isNullIsland(mapData.metadata.originLatLng[0], mapData.metadata.originLatLng[1])) {
      return null;
    }
    const sw = latLngToMeters(
      [activeDesireBounds.minLat, activeDesireBounds.minLng],
      mapData.metadata.originLatLng,
    );
    const ne = latLngToMeters(
      [activeDesireBounds.maxLat, activeDesireBounds.maxLng],
      mapData.metadata.originLatLng,
    );
    return {
      widthM: Math.max(1, Math.round(Math.abs(ne.x - sw.x))),
      heightM: Math.max(1, Math.round(Math.abs(ne.y - sw.y))),
    };
  }, [activeDesireBounds, mapData.metadata.originLatLng]);

  const switchTool = (nextTool: StudioTool) => {
    setCanvasReady(true);
    setTool(nextTool);
    if (nextTool === 'desireArea') {
      setDraftDesiredBounds(mapData.metadata.desiredBounds ?? null);
    } else {
      setDraftDesiredBounds(null);
    }
    if (nextTool !== 'path') setPendingPathNodeId(null);
    if (nextTool !== 'pin') setMobilePinPickerOpen(false);
  };

  const handleApplyDesireArea = () => {
    const nextBounds = draftDesiredBounds ?? mapData.metadata.desiredBounds ?? null;
    if (!nextBounds) {
      setTool('select');
      return;
    }
    const updated: OffNetMap = {
      ...mapData,
      metadata: {
        ...mapData.metadata,
        desiredBounds: nextBounds,
      },
    };
    setMapData(updated);
    setDraftDesiredBounds(null);
    setTool('select');
    triggerHaptic(10);
    showToast('Desire Area saved for offline tiles');
  };

  const handleClearDesireArea = () => {
    const { desiredBounds: _removed, ...restMeta } = mapData.metadata;
    setMapData((prev) => ({
      ...prev,
      metadata: restMeta,
    }));
    setDraftDesiredBounds(null);
    setTool('select');
    showToast('Desire Area cleared');
  };

  if (!authChecked || !isAuthenticatedOrganizer) {
    return null;
  }

  return (
    <div className="h-full flex flex-col bg-[#F4F7FA] text-[#0F172A]">
      {/* Desktop Top Header (52px) & Mobile Single-Row Top Bar */}
      <header
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className={`h-[52px] bg-[#FFFFFF] px-3 flex items-center justify-between gap-2 shrink-0 z-20 transition-shadow duration-200 ${basemapMode === 'satellite'
          ? 'border-b border-slate-300/80 shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
          : 'border-b border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
          }`}
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            type="button"
            onClick={onBackHome}
            aria-label="Back to Home"
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] hover:bg-[#DCE5F0] text-sm font-bold shrink-0 cursor-pointer transition-colors"
          >
            ←
          </button>

          <span className="hidden md:inline-flex items-center gap-1.5 text-xs font-medium text-[#64748B] whitespace-nowrap">
            <BrandMarkIcon size={16} />
            <span>OffNet Nav / Map Studio /</span>
          </span>

          <input
            type="text"
            value={mapData.name}
            onChange={(e) => {
              const name = e.target.value;
              setMapData((prev) => ({
                ...prev,
                name,
                id: idLocked ? prev.id : slugifyMapId(name),
              }));
            }}
            aria-label="Venue Title"
            className="font-bold text-sm bg-transparent border-b border-transparent focus:border-[#0055FF] focus:outline-none px-1 min-w-0 w-full max-w-[240px] truncate"
          />
        </div>

        {/* Desktop Right Group */}
        <div className="hidden md:flex items-center gap-2 shrink-0">
          <div className="inline-flex bg-[#E8EEF5] rounded-lg p-0.5 gap-0.5">
            <button
              type="button"
              onClick={() => handleLifecycleChange({ mode: 'temporary' })}
              className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer transition-colors duration-150 ${mapData.mode === 'temporary'
                ? 'bg-[#FFFFFF] text-[#0F172A] shadow-[0_1px_3px_rgba(15,23,42,0.08)]'
                : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
            >
              Temporary Event
            </button>
            <button
              type="button"
              onClick={() => handleLifecycleChange({ mode: 'permanent' })}
              className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer transition-colors duration-150 ${mapData.mode === 'permanent'
                ? 'bg-[#FFFFFF] text-[#0F172A] shadow-[0_1px_3px_rgba(15,23,42,0.08)]'
                : 'text-[#64748B] hover:text-[#0F172A]'
                }`}
            >
              Permanent Campus
            </button>
          </div>

          <StatusTag tone={graphHealth.ok ? 'emerald' : 'teal'}>
            {graphHealth.ok
              ? 'Graph Check: OK'
              : `Graph Check: ${graphHealth.unlinkedPoiIds.length} Issue`}
          </StatusTag>

          <SwissButton variant="blue" onClick={handlePublish} disabled={isPublishing}>
            {isPublishing ? 'Publishing...' : 'Publish & Share'}
          </SwissButton>
        </div>

        {/* Mobile Right Group (Single Row: Scan + Desire Area + Publish) */}
        <div className="flex md:hidden items-center gap-1.5 shrink-0">
          <button
            type="button"
            title="Scan Venue Area"
            aria-label="Scan Region"
            onClick={() => setScannerOpen(true)}
            className="w-9 h-9 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] hover:bg-[#DCE5F0] cursor-pointer transition-colors"
          >
            <ScanRegionIcon size={18} />
          </button>
          <button
            type="button"
            title="Desire Area"
            aria-label="Desire Area"
            onClick={() => switchTool(tool === 'desireArea' ? 'select' : 'desireArea')}
            className={`w-9 h-9 inline-flex items-center justify-center rounded-lg cursor-pointer transition-colors ${tool === 'desireArea'
              ? 'bg-[#0055FF] text-white'
              : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
          >
            <DesireAreaIcon size={18} />
          </button>
          <SwissButton
            variant="blue"
            onClick={handlePublish}
            disabled={isPublishing}
            className="px-3 py-1.5 text-xs"
          >
            {isPublishing ? '...' : 'Publish'}
          </SwissButton>
        </div>
      </header>

      {/* Workspace Body */}
      <div className="flex-1 flex min-h-0 relative">
        {/* Desktop Slim Icon-Only Left Tool Rail (48px) */}
        <aside className="hidden md:flex flex-col items-center gap-1.5 w-12 bg-[#FFFFFF] border-r border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)] z-10 py-2.5 shrink-0">
          {(
            [
              ['select', 'Select', 'V', SelectToolIcon],
              ['pin', 'Drop Pin', 'P', DropPinIcon],
              ['path', 'Draw Path', 'L', DrawPathIcon],
              ['block', 'Block Path', 'B', BlockPathIcon],
            ] as const
          ).map(([id, label, shortcut, Icon]) => {
            const active = tool === id;
            const tooltipText = isCoarsePointer ? label : `${label} (${shortcut})`;
            return (
              <button
                key={id}
                type="button"
                title={tooltipText}
                aria-label={label}
                onClick={() => switchTool(id)}
                className={`group relative w-9 h-9 inline-flex items-center justify-center rounded-lg transition-all duration-150 ease-[cubic-bezier(0.2,0,0,1)] cursor-pointer ${active
                  ? 'bg-[#0F172A] text-[#FFFFFF]'
                  : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
                  }`}
              >
                <Icon size={20} />
                {!isCoarsePointer && (
                  <span className="hidden md:inline-flex pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute left-full ml-2 z-30 whitespace-nowrap bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[10px] px-2 py-1 rounded">
                    {tooltipText}
                  </span>
                )}
              </button>
            );
          })}

          <button
            type="button"
            title="Schedule Event"
            aria-label="Schedule Event"
            onClick={openScheduleModal}
            className={`group relative w-9 h-9 inline-flex items-center justify-center rounded-lg transition-all duration-150 ease-[cubic-bezier(0.2,0,0,1)] cursor-pointer ${scheduleModalOpen
              ? 'bg-[#0055FF] text-[#FFFFFF]'
              : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
          >
            <CalendarIcon size={20} />
            {!isCoarsePointer && (
              <span className="hidden md:inline-flex pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute left-full ml-2 z-30 whitespace-nowrap bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[10px] px-2 py-1 rounded">
                Schedule Event
              </span>
            )}
          </button>

          <button
            type="button"
            title="Scan Region"
            aria-label="Scan Region"
            onClick={() => setScannerOpen(true)}
            className="group relative w-9 h-9 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] transition-all duration-150 ease-[cubic-bezier(0.2,0,0,1)] cursor-pointer"
          >
            <ScanRegionIcon size={20} />
            {!isCoarsePointer && (
              <span className="hidden md:inline-flex pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute left-full ml-2 z-30 whitespace-nowrap bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[10px] px-2 py-1 rounded">
                Scan Region
              </span>
            )}
          </button>

          <button
            type="button"
            title="Desire Area"
            aria-label="Desire Area"
            onClick={() => switchTool(tool === 'desireArea' ? 'select' : 'desireArea')}
            className={`group relative w-9 h-9 inline-flex items-center justify-center rounded-lg transition-all duration-150 ease-[cubic-bezier(0.2,0,0,1)] cursor-pointer ${tool === 'desireArea'
              ? 'bg-[#0055FF] text-[#FFFFFF]'
              : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
              }`}
          >
            <DesireAreaIcon size={20} />
            {!isCoarsePointer && (
              <span className="hidden md:inline-flex pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute left-full ml-2 z-30 whitespace-nowrap bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[10px] px-2 py-1 rounded">
                Desire Area
              </span>
            )}
          </button>

          <div className="mt-auto flex flex-col items-center gap-1.5">
            <button
              type="button"
              title={
                isCoarsePointer
                  ? `Undo (${history.length})`
                  : `Undo (${history.length}) (Ctrl+Z)`
              }
              aria-label="Undo"
              onClick={handleUndo}
              disabled={history.length === 0}
              className="group relative w-9 h-9 inline-flex items-center justify-center rounded-lg bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] disabled:opacity-35 transition-all duration-150 ease-out cursor-pointer"
            >
              <UndoIcon size={20} />
              {!isCoarsePointer && (
                <span className="hidden md:inline-flex pointer-events-none opacity-0 group-hover:opacity-100 transition-opacity duration-150 absolute left-full ml-2 z-30 whitespace-nowrap bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[10px] px-2 py-1 rounded">
                  Undo ({history.length}) · Ctrl+Z
                </span>
              )}
            </button>

            <ClearAllButton
              iconOnly
              disabled={!hasContent}
              onClearAll={handleClearAll}
            />
          </div>
        </aside>

        {/* Architectural Map Canvas (#F4F7FA Cool Ice-White Backdrop) */}
        <main className="flex-1 relative min-w-0">
          <VectorMapCanvas
            payload={mapData.payload}
            originLatLng={
              originLat !== null && originLng !== null
                ? [originLat, originLng]
                : mapData.metadata.originLatLng
            }
            camera={camera}
            onCameraChange={setCamera}
            rotationDeg={mapRotationDeg}
            onRotationChange={setMapRotationDeg}
            onResetRotation={() => setMapRotationDeg(0)}
            onUserInteractionChange={handleUserInteractionChange}
            selectedNodeId={selectedNodeId}
            selectedEdgeId={selectedEdgeId}
            studioUserLocation={studioUserLocation}
            draftFromPoint={draftFromPoint}
            previewTargetPoint={previewTargetPoint}
            snapTargetPoint={activeJoinSnap?.point ?? null}
            showJunctions={tool === 'path'}
            preferElementHitTest={isMobileViewport || tool === 'select' || tool === 'block'}
            desireAreaActive={tool === 'desireArea'}
            desiredBounds={activeDesireBounds}
            onDesiredBoundsDraft={setDraftDesiredBounds}
            onBasemapModeChange={setBasemapMode}
            showCenterCrosshair={isMobileViewport && !isCanvasEmpty}
            crosshairAccent={tool === 'pin' ? 'vermilion' : tool === 'block' ? 'vermilion' : 'vermilion'}
            leftFloatingControls={
              isMobileViewport ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    title="Undo last action"
                    aria-label="Undo last action"
                    disabled={history.length === 0}
                    onClick={handleUndo}
                    className="relative w-10 h-10 inline-flex items-center justify-center bg-[#FFFFFF] text-[#0F172A] border border-slate-200/80 shadow-[0_4px_14px_rgba(15,23,42,0.08)] rounded-lg disabled:opacity-35 transition-colors cursor-pointer"
                  >
                    <UndoIcon size={18} />
                    {history.length > 0 && (
                      <span className="font-mono-tech absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 bg-[#0F172A] text-[#FFFFFF] text-[9px] font-bold rounded flex items-center justify-center leading-none">
                        {history.length}
                      </span>
                    )}
                  </button>
                  <ClearAllButton
                    iconOnly
                    disabled={!hasContent}
                    onClearAll={handleClearAll}
                  />
                </div>
              ) : undefined
            }
            rightFloatingControls={
              isMobileViewport ? (
                <button
                  type="button"
                  title={walkRecording ? 'Stop Walk-to-Draw GPS' : 'Walk-to-Draw GPS'}
                  aria-label={walkRecording ? 'Stop Walk-to-Draw' : 'Walk-to-Draw GPS'}
                  onClick={toggleWalkToDraw}
                  className={`w-10 h-10 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${basemapMode === 'satellite'
                    ? 'shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
                    : 'shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
                    } ${walkRecording
                      ? 'bg-[#0D9488] text-white border border-[#0D9488]'
                      : 'bg-[#FFFFFF] text-[#0F172A] border border-slate-300/80 hover:bg-[#E8EEF5]'
                    }`}
                >
                  <WalkGpsIcon size={18} />
                </button>
              ) : undefined
            }
            emptyOverlay={
              isCanvasEmpty ? (
                <div className="relative bg-[#FFFFFF] border border-slate-200/80 shadow-[0_10px_28px_rgba(15,23,42,0.12)] rounded-xl p-5 max-w-sm w-full space-y-3 text-center">
                  <button
                    type="button"
                    aria-label="Dismiss card"
                    onClick={() => setCanvasReady(true)}
                    className="absolute top-2.5 right-2.5 w-7 h-7 inline-flex items-center justify-center bg-[#E8EEF5] hover:bg-[#DCE5F0] rounded-lg text-sm font-bold leading-none cursor-pointer transition-colors"
                  >
                    ×
                  </button>
                  <div className="space-y-1 pt-1">
                    <p className="font-mono-tech text-[10px] uppercase tracking-wider text-[#64748B]">
                      METRIC CARTOGRAPHY CANVAS
                    </p>
                    <h2 className="text-sm font-bold uppercase tracking-tight text-[#0F172A]">Initialize Venue Base Map</h2>
                    <p className="text-xs text-[#475569]">
                      Pull OpenStreetMap footpaths and building footprints (up to 2 km × 2 km), or start on a clean metric grid.
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <SwissButton
                      variant="blue"
                      onClick={() => setScannerOpen(true)}
                      className="flex-1 py-2 sm:py-2.5"
                    >
                      Scan Venue Area
                    </SwissButton>
                    <SwissButton
                      variant="surface"
                      onClick={() => {
                        void startBlankGridWithLiveAnchor();
                      }}
                      className="flex-1 py-2 sm:py-2.5"
                    >
                      Start With Blank Grid
                    </SwissButton>
                  </div>
                </div>
              ) : undefined
            }
            onCanvasHover={setHoverMetricPoint}
            onCanvasTap={handleCanvasTap}
            onNodeTap={handleNodeTap}
            onEdgeTap={isMobileViewport || tool !== 'path' ? handleEdgeTap : undefined}
            onInlineEditPoi={handleUpdatePoi}
            onInlineDeletePoi={handleDeleteNode}
            onInlineDeleteEdge={handleDeleteEdge}
          />

          {/* Top Auto-Dismissing Status Toast or Cartographic Telemetry Pill (never collides with right controls) */}
          {toastMsg ? (
            <div className="pointer-events-none absolute top-2.5 left-3 z-30 bg-[#0F172A] text-[#FFFFFF] font-mono-tech text-[11px] font-medium px-2.5 py-1 rounded-lg max-w-[calc(100%-84px)] truncate">
              {toastMsg}
            </div>
          ) : studioUserLocation ? (
            studioUserLocation.indoorBypassed ? (
              <div className="pointer-events-none absolute top-2.5 left-3 z-20 bg-[#FFFFFF] text-[#0F172A] border border-slate-200/80 shadow-[0_2px_8px_rgba(15,23,42,0.08)] font-mono-tech text-[11px] font-semibold px-2.5 py-1 rounded-lg max-w-[calc(100%-84px)] truncate">
                INDOOR — ROUTING FROM OUTSIDE ROAD
              </div>
            ) : (
              typeof studioUserLocation.accuracyMeters === 'number' && (
                <div className="pointer-events-none absolute top-2.5 left-3 z-20 bg-[#FFFFFF] text-[#0F172A] border border-slate-200/80 shadow-[0_2px_8px_rgba(15,23,42,0.08)] font-mono-tech text-[11px] font-medium px-2.5 py-1 rounded-lg max-w-[calc(100%-84px)] truncate">
                  {studioUserLocation.accuracyMeters <= 25
                    ? `GPS LOCK (±${Math.round(studioUserLocation.accuracyMeters)}M)`
                    : `WI-FI FIX (±${Math.round(studioUserLocation.accuracyMeters)}M) • USE PHONE FOR EXACT GPS`}
                </div>
              )
            )
          ) : (
            blankGridGpsOff && (
              <div className="pointer-events-none absolute top-2.5 left-3 z-20 bg-[#FFFFFF] text-[#0F172A] border border-slate-200/80 shadow-[0_2px_8px_rgba(15,23,42,0.08)] font-mono-tech text-[11px] font-medium px-2.5 py-1 rounded-lg max-w-[calc(100%-84px)] truncate">
                BLANK GRID • GPS OFF
              </div>
            )
          )}

          {/* Mobile Top Active Pin Selector Pill + Quick-Switcher Strip (clears top telemetry pill) */}
          {isMobileViewport && tool === 'pin' && !isCanvasEmpty && (
            <div
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className={`absolute left-1/2 -translate-x-1/2 z-20 flex flex-col items-center gap-1.5 max-w-[92vw] ${toastMsg || studioUserLocation || blankGridGpsOff ? 'top-11' : 'top-2.5'
                }`}
            >
              <button
                type="button"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                }}
                onPointerUp={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                }}
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setMobilePinPickerOpen((v) => !v);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#FFFFFF] text-[#0F172A] border border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)] rounded-lg text-xs font-semibold transition-colors cursor-pointer"
              >
                <TransitSymbol
                  category={activeCategory}
                  customIcon={activeCategory === 'Custom' ? activeCustomIcon ?? undefined : undefined}
                  size={16}
                />
                <span>{activeCategory}</span>
                <ChevronDownIcon size={13} />
              </button>

              {mobilePinPickerOpen && (
                <div className="animate-swiss-sheet">
                  <HorizontalSymbolStrip
                    activeCategory={activeCategory}
                    activeCustomIcon={activeCustomIcon}
                    onSelectLibrarySymbol={(category) => {
                      setActiveCategory(category);
                      if (category !== 'Custom') {
                        setMobilePinPickerOpen(false);
                      }
                      triggerHaptic();
                    }}
                    onSelectCustomIcon={(icon) => {
                      setActiveCustomIcon(icon);
                      setActiveCategory('Custom');
                      setMobilePinPickerOpen(false);
                      triggerHaptic();
                    }}
                  />
                </div>
              )}
            </div>
          )}

          {/* Floating Desire Area Dimensions & Actions Pill */}
          {tool === 'desireArea' && !isCanvasEmpty && (
            <div
              data-canvas-overlay="true"
              onPointerDown={(e) => e.stopPropagation()}
              onPointerUp={(e) => e.stopPropagation()}
              onClick={(e) => e.stopPropagation()}
              className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 bg-[#FFFFFF] border border-slate-200/80 shadow-[0_8px_24px_rgba(15,23,42,0.14)] rounded-xl px-3 py-2 flex items-center gap-2 max-w-[94vw] flex-wrap justify-center"
            >
              <span className="font-mono-tech text-xs font-bold text-[#0F172A] whitespace-nowrap">
                {desireAreaDimensions
                  ? `${desireAreaDimensions.widthM}m × ${desireAreaDimensions.heightM}m`
                  : 'Drag to draw Desire Area'}
              </span>
              {desireAreaDimensions && (
                <>
                  <button
                    type="button"
                    onClick={handleApplyDesireArea}
                    className="px-2.5 py-1 rounded-lg bg-[#0055FF] text-white text-xs font-semibold hover:bg-[#0044CC] cursor-pointer whitespace-nowrap"
                  >
                    Apply Area
                  </button>
                  <button
                    type="button"
                    onClick={handleClearDesireArea}
                    className="px-2.5 py-1 rounded-lg bg-[#E8EEF5] text-[#0F172A] text-xs font-semibold hover:bg-[#DCE5F0] cursor-pointer whitespace-nowrap"
                  >
                    Clear
                  </button>
                </>
              )}
            </div>
          )}

          {/* Floating End Chain Pill (clears right controls on mobile) */}
          {pendingPathNodeId && (
            <div
              onPointerDown={(e) => {
                e.stopPropagation();
                e.preventDefault();
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                e.preventDefault();
              }}
              onClick={(e) => e.stopPropagation()}
              className="absolute top-2.5 right-16 md:right-3 z-20 flex items-center gap-1.5"
            >
              {activeJoinSnap && (
                <span className="font-mono-tech text-[10px] font-semibold bg-[#0F8A4B] text-white px-2 py-1 rounded-lg">
                  JOIN READY
                </span>
              )}
              <button
                type="button"
                title={isCoarsePointer ? 'End Path Chain' : 'End Path Chain (Esc)'}
                aria-label="End Path Chain"
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  setPendingPathNodeId(null);
                  showToast('Path chain ended');
                }}
                className="w-10 h-10 inline-flex items-center justify-center bg-[#0F172A] text-[#FFFFFF] rounded-lg shadow-[0_4px_14px_rgba(15,23,42,0.18)] hover:bg-[#1E293B] transition-colors duration-150 cursor-pointer"
              >
                <CheckIcon size={18} />
              </button>
            </div>
          )}

          {/* Mobile Center-Bottom Crosshair Commit Pill moved into VectorMapCanvas centerBottomControls */}
        </main>

        {/* Desktop Right Inspector (300px) */}
        <aside className="hidden md:block w-[300px] bg-[#FFFFFF] border-l border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)] z-10 p-4 overflow-y-auto shrink-0">
          <StudioInspector
            activeCategory={activeCategory}
            activeCustomIcon={activeCustomIcon}
            onSelectLibrarySymbol={handleSelectLibrarySymbol}
            onSelectCustomIcon={(icon) => {
              setActiveCustomIcon(icon);
              setActiveCategory('Custom');
              setTool('pin');
            }}
            selectedNode={selectedNode}
            selectedEdge={selectedEdge}
            onUpdatePoi={handleUpdatePoi}
            onDeleteNode={handleDeleteNode}
            onUpdateEdge={(edgeId, patch) =>
              commitPayload({
                ...mapData.payload,
                edges: mapData.payload.edges.map((e) =>
                  e.id === edgeId ? { ...e, ...patch } : e,
                ),
              })
            }
            onDeleteEdge={handleDeleteEdge}
            mode={mapData.mode}
            eventStart={mapData.eventStart}
            eventEnd={mapData.eventEnd}
            hasContent={hasContent}
            onClearAll={handleClearAll}
            onChangeLifecycle={handleLifecycleChange}
          />
        </aside>
      </div>

      {/* Mobile 6-Icon Bottom Toolbar (< 768px: Select, Pin, Path, Block, Schedule, Symbols) */}
      <footer
        onPointerDown={(e) => e.stopPropagation()}
        onPointerUp={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className="md:hidden bg-[#FFFFFF] border-t border-slate-200/90 shadow-[0_-6px_20px_rgba(15,23,42,0.08)] z-20 px-3 py-2 grid grid-cols-6 gap-2 shrink-0"
      >
        {(
          [
            ['select', 'Select', SelectToolIcon],
            ['pin', 'Drop Pin', DropPinIcon],
            ['path', 'Draw Path', DrawPathIcon],
            ['block', 'Block Path', BlockPathIcon],
          ] as const
        ).map(([id, label, Icon]) => {
          const active = tool === id;
          return (
            <button
              key={id}
              type="button"
              aria-label={label}
              onClick={() => switchTool(id)}
              className={`h-10 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${active
                ? 'bg-[#0F172A] text-[#FFFFFF]'
                : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
                }`}
            >
              <Icon size={20} />
            </button>
          );
        })}

        <button
          type="button"
          title="Schedule Event"
          aria-label="Schedule Event"
          onClick={openScheduleModal}
          className={`h-10 inline-flex items-center justify-center rounded-lg transition-colors cursor-pointer ${scheduleModalOpen
            ? 'bg-[#0055FF] text-[#FFFFFF]'
            : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
            }`}
        >
          <CalendarIcon size={20} />
        </button>

        <button
          type="button"
          aria-label="Symbols and Dates"
          onClick={() => setMobileSheetOpen(true)}
          className="h-10 inline-flex items-center justify-center bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] rounded-lg transition-colors cursor-pointer"
        >
          <GridSymbolsIcon size={20} />
        </button>
      </footer>

      {/* Mobile Slide-Up Bottom Sheet */}
      {mobileSheetOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 bg-[#0F172A]/40 flex flex-col justify-end"
          onClick={() => setMobileSheetOpen(false)}
        >
          <div
            className="animate-swiss-sheet bg-[#FFFFFF] border-t border-slate-200 rounded-t-xl px-4 pb-5 pt-2.5 max-h-[78vh] overflow-y-auto space-y-3 shadow-[0_-10px_28px_rgba(15,23,42,0.14)]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex justify-center pb-1">
              <div className="w-10 h-1 bg-slate-300 rounded-full" />
            </div>

            <div className="flex items-center justify-between border-b border-slate-200/80 pb-2 gap-2">
              <span className="font-mono-tech text-[11px] font-semibold uppercase tracking-wider text-[#0F172A]">
                Symbols &amp; Dates
              </span>
              <div className="flex items-center gap-1.5">
                <ClearAllButton
                  compact
                  disabled={!hasContent}
                  onClearAll={() => {
                    handleClearAll();
                    setMobileSheetOpen(false);
                  }}
                />
                <SwissButton variant="ink" onClick={() => setMobileSheetOpen(false)}>
                  Done
                </SwissButton>
              </div>
            </div>

            <StudioInspector
              activeCategory={activeCategory}
              activeCustomIcon={activeCustomIcon}
              onSelectLibrarySymbol={(category) => {
                handleSelectLibrarySymbol(category);
                if (category !== 'Custom') {
                  setMobileSheetOpen(false);
                }
              }}
              onSelectCustomIcon={(icon) => {
                setActiveCustomIcon(icon);
                setActiveCategory('Custom');
                setTool('pin');
                setMobileSheetOpen(false);
              }}
              selectedNode={selectedNode}
              selectedEdge={selectedEdge}
              onUpdatePoi={handleUpdatePoi}
              onDeleteNode={handleDeleteNode}
              onUpdateEdge={(edgeId, patch) =>
                commitPayload({
                  ...mapData.payload,
                  edges: mapData.payload.edges.map((e) =>
                    e.id === edgeId ? { ...e, ...patch } : e,
                  ),
                })
              }
              onDeleteEdge={handleDeleteEdge}
              mode={mapData.mode}
              eventStart={mapData.eventStart}
              eventEnd={mapData.eventEnd}
              showModeToggle
              onChangeLifecycle={handleLifecycleChange}
            />
          </div>
        </div>
      )}

      {scheduleModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-[#0F172A]/45 flex items-center justify-center p-4"
          onClick={() => !savingSchedule && setScheduleModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="schedule-event-dialog-title"
            className="bg-[#FFFFFF] border border-slate-200/80 shadow-[0_12px_32px_rgba(15,23,42,0.18)] rounded-2xl w-full max-w-sm p-5 space-y-4 text-[#0F172A]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 border-b border-slate-200/80 pb-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <CalendarIcon size={18} className="text-[#0055FF] shrink-0" />
                <h3
                  id="schedule-event-dialog-title"
                  className="text-sm font-bold uppercase tracking-tight truncate"
                >
                  Schedule Event
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close"
                disabled={savingSchedule}
                onClick={() => setScheduleModalOpen(false)}
                className="w-8 h-8 rounded-full bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] flex items-center justify-center cursor-pointer transition-colors shrink-0 disabled:opacity-45"
              >
                <CloseXIcon size={16} />
              </button>
            </div>

            <div className="space-y-3">
              <label className="flex items-center justify-between gap-3 bg-[#F4F7FA] border border-slate-200 rounded-xl px-3 py-2.5 cursor-pointer select-none">
                <div className="min-w-0">
                  <span className="block text-xs font-bold text-[#0F172A]">
                    Permanent Event (Never Expires)
                  </span>
                  <span className="block text-[10px] text-[#64748B]">
                    Keep active indefinitely without 4-day cleanup
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={scheduleIsPermanent}
                  onChange={(e) => {
                    setScheduleIsPermanent(e.target.checked);
                    setScheduleError(null);
                  }}
                  aria-label="Permanent Event (Never Expires)"
                  className="w-4 h-4 accent-[#0055FF] shrink-0 cursor-pointer"
                />
              </label>

              <label className="flex flex-col gap-1 text-xs font-semibold text-[#0F172A]">
                {scheduleIsPermanent ? 'Start / Launch Date (Optional)' : 'Start Date'}
                <input
                  type="date"
                  value={scheduleStartInput}
                  onChange={(e) => setScheduleStartInput(e.target.value)}
                  className="font-mono-tech bg-[#F4F7FA] text-[#0F172A] border border-slate-300 focus:border-[#0055FF] focus:outline-none rounded-lg px-3 py-2 text-xs w-full"
                />
              </label>

              <label
                className={`flex flex-col gap-1 text-xs font-semibold ${
                  scheduleIsPermanent ? 'text-[#94A3B8]' : 'text-[#0F172A]'
                }`}
              >
                End Date
                <input
                  type="date"
                  disabled={scheduleIsPermanent}
                  value={scheduleEndInput}
                  onChange={(e) => setScheduleEndInput(e.target.value)}
                  className={`font-mono-tech border rounded-lg px-3 py-2 text-xs w-full transition-colors ${
                    scheduleIsPermanent
                      ? 'bg-slate-100 text-[#94A3B8] border-slate-200 opacity-60 cursor-not-allowed'
                      : 'bg-[#F4F7FA] text-[#0F172A] border-slate-300 focus:border-[#0055FF] focus:outline-none'
                  }`}
                />
              </label>

              <p className="text-[11px] text-[#475569] bg-[#F4F7FA] border border-slate-200 rounded-lg px-3 py-2 leading-relaxed">
                {scheduleIsPermanent
                  ? 'This venue map is permanent and will stay active indefinitely unless you manually delete it.'
                  : 'Map remains accessible to you and visitors for 4 days after the event ends.'}
              </p>

              {scheduleError && (
                <p className="text-[11px] font-semibold text-[#DC2626] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2">
                  {scheduleError}
                </p>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingSchedule}
                onClick={() => setScheduleModalOpen(false)}
                className="px-4 h-10 rounded-xl bg-[#E8EEF5] hover:bg-[#DCE5F0] text-[#0F172A] text-xs font-bold cursor-pointer transition-colors disabled:opacity-45"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingSchedule}
                onClick={() => {
                  void handleSaveSchedule();
                }}
                className="px-4 h-10 rounded-xl bg-[#0055FF] hover:bg-[#0044CC] text-white text-xs font-bold cursor-pointer transition-colors disabled:opacity-45"
              >
                {savingSchedule ? 'Saving...' : 'Save Schedule'}
              </button>
            </div>
          </div>
        </div>
      )}

      {scannerOpen && (
        <RegionScannerModal
          initialCenter={
            originLat !== null && originLng !== null
              ? [originLat, originLng]
              : mapData.metadata.originLatLng
          }
          customDesiredBounds={hasLiveGpsFix || initialMapId ? activeDesireBounds : null}
          onLiveLocationLocked={handleLiveLocationLocked}
          onErrorToast={showToast}
          onClose={() => setScannerOpen(false)}
          onScanComplete={handleScanComplete}
        />
      )}

      {publishModalState && (
        <PublishShareModal
          map={mapData}
          user={user}
          publishStatus={publishModalState}
          isPublishing={isPublishing}
          publishError={publishError}
          unchangedVersion={unchangedOnPublish}
          onRenameMap={(nextName) => {
            const updated: OffNetMap = {
              ...mapData,
              name: nextName,
              id: idLocked ? mapData.id : slugifyMapId(nextName),
            };
            setMapData(updated);
            saveCachedMap(updated).catch(() => { });
          }}
          onPublishLiveMap={() => publishLiveToCloud()}
          onClose={() => {
            setPublishModalState(null);
            setPublishError(null);
          }}
        />
      )}
    </div>
  );
}
