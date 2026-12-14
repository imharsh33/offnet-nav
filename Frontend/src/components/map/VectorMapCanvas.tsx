import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import 'ol/ol.css';
import Feature from 'ol/Feature';
import OlMap from 'ol/Map';
import View from 'ol/View';
import LineString from 'ol/geom/LineString';
import Point from 'ol/geom/Point';
import Polygon from 'ol/geom/Polygon';
import TileLayer from 'ol/layer/Tile';
import VectorLayer from 'ol/layer/Vector';
import { fromLonLat, toLonLat } from 'ol/proj';
import VectorSource from 'ol/source/Vector';
import XYZ from 'ol/source/XYZ';
import CircleStyle from 'ol/style/Circle';
import Fill from 'ol/style/Fill';
import Icon from 'ol/style/Icon';
import RegularShape from 'ol/style/RegularShape';
import Stroke from 'ol/style/Stroke';
import Style from 'ol/style/Style';
import Text from 'ol/style/Text';
import {
  type CustomVisitorMark,
  type DesiredBounds,
  type LatLngTuple,
  type MapEdge,
  type MapNode,
  type MapPayload,
  type PinCategory,
  type PoiNode,
  type Point2D,
  type PrivateParkingPin,
} from '../../types/map';
import type { RouteResult } from '../../engine/pathfinder';
import { projectPointOnPolyline } from '../../engine/positioning';
import { isNullIsland } from '../../engine/overpassScanner';
import {
  distanceMeters,
  latLngToMeters,
  metersToLatLng,
  nearestEdgeProjection,
} from '../../engine/graphCompiler';
import {
  computeOfflineMaxResolution,
  createOfflineTileLoadFunction,
  DESIRE_AREA_TILE_MARGIN_METERS,
  expandBoundsByMeters,
  SATELLITE_MAX_ZOOM,
  SATELLITE_TILE_URL_TEMPLATE,
  STREET_MAX_ZOOM,
  STREET_TILE_URL_TEMPLATE,
  type BasemapMode,
} from '../../utils/offlineTileCache';
import {
  EditPencilIcon,
  SYMBOL_LIBRARY_META,
  TransitSymbol,
  TrashIcon,
} from '../ui/TransitIcons';

export interface MapCamera {
  centerX: number;
  centerY: number;
  pxPerMeter: number;
}

interface VectorMapCanvasProps {
  payload: MapPayload;
  originLatLng?: LatLngTuple;
  camera: MapCamera;
  onCameraChange: (next: MapCamera) => void;
  selectedNodeId?: string | null;
  selectedEdgeId?: string | null;
  selectedMarkId?: string | null;
  activeRoute?: RouteResult | null;
  visitorPosition?: Point2D | null;
  visitorHeadingDeg?: number;
  /** Clockwise heading-up rotation angle in degrees (0 = North-up). */
  rotationDeg?: number;
  studioUserLocation?: { x: number; y: number; accuracyMeters?: number } | null;
  parkingPin?: PrivateParkingPin | null;
  customMarks?: CustomVisitorMark[];
  draftFromPoint?: Point2D | null;
  previewTargetPoint?: Point2D | null;
  snapTargetPoint?: Point2D | null;
  showJunctions?: boolean;
  showCenterCrosshair?: boolean;
  crosshairAccent?: 'ink' | 'vermilion' | 'blue';
  /** Enables <=14px node & <=12px edge screen-space hit-testing before canvas tap. */
  preferElementHitTest?: boolean;
  desireAreaActive?: boolean;
  desiredBounds?: DesiredBounds | null;
  restrictBounds?: DesiredBounds | null;
  onDesiredBoundsDraft?: (bounds: DesiredBounds) => void;
  onBasemapModeChange?: (mode: BasemapMode) => void;
  recenterNonce?: number;
  onUserInteractionChange?: (interacting: boolean) => void;
  onUserPanStart?: () => void;
  onRotationChange?: (nextDeg: number) => void;
  onResetRotation?: () => void;
  leftFloatingControls?: ReactNode;
  rightFloatingControls?: ReactNode;
  centerBottomControls?: (getCrosshairWorldPoint: () => Point2D) => ReactNode;
  emptyOverlay?: ReactNode;
  onCanvasTap?: (point: Point2D, crosshairWorld: Point2D) => void;
  onCanvasHover?: (point: Point2D | null) => void;
  onNodeTap?: (node: MapNode) => void;
  onEdgeTap?: (edge: MapEdge) => void;
  onCustomMarkTap?: (mark: CustomVisitorMark) => void;
  onInlineEditPoi?: (nodeId: string, patch: Partial<PoiNode>) => void;
  onInlineDeletePoi?: (nodeId: string) => void;
  onInlineDeleteEdge?: (edgeId: string) => void;
}

const BASE_PX_PER_METER = 4;

// Cached lightweight SVG data URLs for native OpenLayers Style/Icon rendering
const svgDataUri = (svg: string) =>
  `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

const BADGE_BG_DEFAULT = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36"><rect x="1" y="1" width="34" height="34" rx="8" fill="#FFFFFF" stroke="#E2E8F0" stroke-width="1.5"/></svg>',
);
const BADGE_BG_SELECTED = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36"><rect x="1" y="1" width="34" height="34" rx="8" fill="#0D9488" stroke="#0D9488" stroke-width="1.5"/></svg>',
);
const MARK_BG_DEFAULT = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36"><rect x="1" y="1" width="34" height="34" rx="8" fill="#0D9488"/><path d="M18 11c-2.8 0-5 2.1-5 4.8 0 3.7 5 9.2 5 9.2s5-5.5 5-9.2c0-2.7-2.2-4.8-5-4.8z" fill="none" stroke="#FFFFFF" stroke-width="1.8"/><circle cx="18" cy="15.8" r="1.7" fill="#FFFFFF"/></svg>',
);
const MARK_BG_SELECTED = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36"><rect x="1" y="1" width="34" height="34" rx="8" fill="#0055FF"/><path d="M18 11c-2.8 0-5 2.1-5 4.8 0 3.7 5 9.2 5 9.2s5-5.5 5-9.2c0-2.7-2.2-4.8-5-4.8z" fill="none" stroke="#FFFFFF" stroke-width="1.8"/><circle cx="18" cy="15.8" r="1.7" fill="#FFFFFF"/></svg>',
);
const CHEVRON_ARROW_URI = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="-6 -6 12 12"><path d="M-3 -3.5L3 0L-3 3.5" fill="none" stroke="#FFFFFF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
);
const HEADING_CONE_URI = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="64" viewBox="-18 -32 36 64"><polygon points="0,-2 13,-28 -13,-28" fill="#0055FF" fill-opacity="0.24"/><line x1="0" y1="0" x2="0" y2="-22" stroke="#0055FF" stroke-width="2"/></svg>',
);
const CLOSED_EDGE_CROSS_URI = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="-8 -8 16 16"><rect x="-7" y="-7" width="14" height="14" rx="2" fill="#0F172A"/><path d="M-3.5 -3.5L3.5 3.5M3.5 -3.5L-3.5 3.5" stroke="#FFFFFF" stroke-width="1.8"/></svg>',
);
const PARKING_BADGE_URI = svgDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" width="26" height="26" viewBox="-13 -13 26 26"><rect x="-12" y="-12" width="24" height="24" rx="4" fill="#0055FF" stroke="#0F172A" stroke-width="1.5"/><text x="0" y="4.5" text-anchor="middle" fill="#FFFFFF" font-size="12" font-weight="700" font-family="JetBrains Mono, monospace">P</text></svg>',
);

const transitIconCache = new Map<string, Icon>();
function getTransitSymbolIcon(category: PinCategory, selected: boolean): Icon {
  const key = `${category}:${selected ? '1' : '0'}`;
  const existing = transitIconCache.get(key);
  if (existing) return existing;
  const color = selected ? '#FFFFFF' : '#0F172A';
  const rawMarkup = renderToStaticMarkup(
    <TransitSymbol category={category} size={18} />,
  );
  const coloredSvg = rawMarkup
    .replace('<svg ', `<svg xmlns="http://www.w3.org/2000/svg" color="${color}" `)
    .replace(/currentColor/g, color);
  const icon = new Icon({ src: svgDataUri(coloredSvg), width: 18, height: 18 });
  transitIconCache.set(key, icon);
  return icon;
}

const customImageIconCache = new Map<string, Icon>();
function getCustomImageIcon(src: string): Icon {
  const existing = customImageIconCache.get(src);
  if (existing) return existing;
  const icon = new Icon({ src, width: 20, height: 20 });
  customImageIconCache.set(src, icon);
  return icon;
}

const chevronIconCache = new Map<number, Icon>();
function getChevronIconForAngle(angleRad: number): Icon {
  const deg = Math.round(((-angleRad * 180) / Math.PI + 360) % 360);
  const existing = chevronIconCache.get(deg);
  if (existing) return existing;
  const icon = new Icon({
    src: CHEVRON_ARROW_URI,
    rotateWithView: true,
    rotation: (deg * Math.PI) / 180,
  });
  chevronIconCache.set(deg, icon);
  return icon;
}

const headingConeIcon = new Icon({
  src: HEADING_CONE_URI,
  rotateWithView: true,
  anchor: [0.5, 0.5],
});
const closedCrossIcon = new Icon({
  src: CLOSED_EDGE_CROSS_URI,
});
const parkingPinIcon = new Icon({
  src: PARKING_BADGE_URI,
});
const badgeBgDefaultIcon = new Icon({ src: BADGE_BG_DEFAULT });
const badgeBgSelectedIcon = new Icon({ src: BADGE_BG_SELECTED });
const markBgDefaultIcon = new Icon({ src: MARK_BG_DEFAULT });
const markBgSelectedIcon = new Icon({ src: MARK_BG_SELECTED });

function pointToSegmentDistPx(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-6) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function localToOlCoord(
  pt: Point2D,
  originLatLng?: LatLngTuple,
): [number, number] {
  if (originLatLng && !isNullIsland(originLatLng[0], originLatLng[1])) {
    const [lat, lng] = metersToLatLng(pt, originLatLng);
    return fromLonLat([lng, lat]) as [number, number];
  }
  return [pt.x, pt.y];
}

function olCoordToLocal(
  coord: number[],
  originLatLng?: LatLngTuple,
): Point2D {
  if (originLatLng && !isNullIsland(originLatLng[0], originLatLng[1])) {
    const [lng, lat] = toLonLat(coord);
    return latLngToMeters([lat, lng], originLatLng);
  }
  return { x: coord[0], y: coord[1] };
}

function cameraToViewParams(
  cam: MapCamera,
  originLatLng?: LatLngTuple,
): { center: [number, number]; resolution: number } {
  const safePx = Math.max(0.05, cam.pxPerMeter);
  if (originLatLng && !isNullIsland(originLatLng[0], originLatLng[1])) {
    const cosOrigin = Math.max(
      0.1,
      Math.cos((originLatLng[0] * Math.PI) / 180),
    );
    return {
      center: localToOlCoord({ x: cam.centerX, y: cam.centerY }, originLatLng),
      resolution: 1 / (safePx * cosOrigin),
    };
  }
  return {
    center: [cam.centerX, cam.centerY],
    resolution: 1 / safePx,
  };
}

function viewToMapCamera(
  view: View,
  originLatLng?: LatLngTuple,
): MapCamera | null {
  const center = view.getCenter();
  const res = view.getResolution();
  if (!center || !res || !Number.isFinite(res) || res <= 0) return null;
  if (originLatLng && !isNullIsland(originLatLng[0], originLatLng[1])) {
    const cosOrigin = Math.max(
      0.1,
      Math.cos((originLatLng[0] * Math.PI) / 180),
    );
    const local = olCoordToLocal(center, originLatLng);
    return {
      centerX: local.x,
      centerY: local.y,
      pxPerMeter: Number((1 / (res * cosOrigin)).toFixed(4)),
    };
  }
  return {
    centerX: center[0],
    centerY: center[1],
    pxPerMeter: Number((1 / res).toFixed(4)),
  };
}

function getBoundsPolygonRing(bounds: DesiredBounds): Array<[number, number]> {
  const sw = fromLonLat([bounds.minLng, bounds.minLat]) as [number, number];
  const se = fromLonLat([bounds.maxLng, bounds.minLat]) as [number, number];
  const ne = fromLonLat([bounds.maxLng, bounds.maxLat]) as [number, number];
  const nw = fromLonLat([bounds.minLng, bounds.maxLat]) as [number, number];
  return [sw, se, ne, nw, sw];
}

function isLatLngInsideBounds(
  lat: number,
  lng: number,
  bounds: DesiredBounds,
): boolean {
  return (
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lng >= bounds.minLng &&
    lng <= bounds.maxLng
  );
}

export function computeFitCamera(
  payload: MapPayload,
  width = 800,
  height = 600,
): MapCamera {
  const xs: number[] = [];
  const ys: number[] = [];

  for (const n of payload?.nodes ?? []) {
    if (n && Number.isFinite(n.x) && Number.isFinite(n.y)) {
      xs.push(n.x);
      ys.push(n.y);
    }
  }
  for (const b of payload?.buildings ?? []) {
    for (const p of b?.points ?? []) {
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        xs.push(p.x);
        ys.push(p.y);
      }
    }
  }

  if (xs.length === 0) {
    return { centerX: 0, centerY: 0, pxPerMeter: 4 };
  }

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);

  const spanX = Math.max(40, maxX - minX);
  const spanY = Math.max(40, maxY - minY);
  const pxPerMeter = Math.max(
    1,
    Math.min(14, Math.min((width * 0.72) / spanX, (height * 0.72) / spanY)),
  );

  return {
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
    pxPerMeter,
  };
}

export function VectorMapCanvas({
  payload,
  originLatLng,
  camera,
  onCameraChange,
  selectedNodeId = null,
  selectedEdgeId = null,
  selectedMarkId = null,
  activeRoute = null,
  visitorPosition = null,
  visitorHeadingDeg = 0,
  rotationDeg = 0,
  studioUserLocation = null,
  parkingPin = null,
  customMarks = [],
  draftFromPoint = null,
  previewTargetPoint = null,
  snapTargetPoint = null,
  showJunctions = false,
  showCenterCrosshair = false,
  crosshairAccent = 'ink',
  preferElementHitTest = true,
  desireAreaActive = false,
  desiredBounds = null,
  restrictBounds = null,
  onDesiredBoundsDraft,
  onBasemapModeChange,
  recenterNonce = 0,
  onUserInteractionChange,
  onUserPanStart,
  onRotationChange,
  onResetRotation,
  leftFloatingControls,
  rightFloatingControls,
  centerBottomControls,
  emptyOverlay,
  onCanvasTap,
  onCanvasHover,
  onNodeTap,
  onEdgeTap,
  onCustomMarkTap,
  onInlineEditPoi,
  onInlineDeletePoi,
  onInlineDeleteEdge,
}: VectorMapCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const olContainerRef = useRef<HTMLDivElement | null>(null);
  const olMapRef = useRef<OlMap | null>(null);
  const streetLayerRef = useRef<TileLayer<XYZ> | null>(null);
  const satelliteLayerRef = useRef<TileLayer<XYZ> | null>(null);

  // Native OpenLayers Vector Sources & Layers (single compositor pass)
  const gridSourceRef = useRef(new VectorSource());
  const gridLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const baseSourceRef = useRef(new VectorSource());
  const baseLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const outerRingSourceRef = useRef(new VectorSource());
  const outerRingLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const routeSourceRef = useRef(new VectorSource());
  const routeLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const poiSourceRef = useRef(new VectorSource());
  const poiLayerRef = useRef<VectorLayer<VectorSource> | null>(null);
  const userSourceRef = useRef(new VectorSource());
  const userLayerRef = useRef<VectorLayer<VectorSource> | null>(null);

  const compassArrowRef = useRef<HTMLSpanElement | null>(null);
  const scaleLabelRef = useRef<HTMLSpanElement | null>(null);
  const scaleBarRef = useRef<HTMLDivElement | null>(null);
  const selectedPoiCardRef = useRef<HTMLDivElement | null>(null);
  const selectedJunctionCardRef = useRef<HTMLDivElement | null>(null);
  const selectedEdgeCardRef = useRef<HTMLDivElement | null>(null);

  const [size, setSize] = useState({ width: 800, height: 600 });
  const [basemapMode, setBasemapMode] = useState<BasemapMode>('street');
  const [editingPoiId, setEditingPoiId] = useState<string | null>(null);
  const [draftPoiLabel, setDraftPoiLabel] = useState('');

  const hasGeoOrigin = Boolean(
    originLatLng && !isNullIsland(originLatLng[0], originLatLng[1]),
  );

  const paddedBounds = useMemo(() => {
    if (
      !restrictBounds ||
      restrictBounds.maxLat <= restrictBounds.minLat ||
      restrictBounds.maxLng <= restrictBounds.minLng
    ) {
      return null;
    }
    return expandBoundsByMeters(restrictBounds, DESIRE_AREA_TILE_MARGIN_METERS);
  }, [restrictBounds]);

  const paddedMercatorExtent = useMemo(() => {
    if (!paddedBounds) return undefined;
    const [minX, minY] = fromLonLat([paddedBounds.minLng, paddedBounds.minLat]);
    const [maxX, maxY] = fromLonLat([paddedBounds.maxLng, paddedBounds.maxLat]);
    return [minX, minY, maxX, maxY] as [number, number, number, number];
  }, [paddedBounds]);

  const offlineMaxResolution = useMemo(
    () => computeOfflineMaxResolution(paddedBounds, size.width, size.height),
    [paddedBounds, size.width, size.height],
  );

  const safeNodes = useMemo(
    () =>
      (payload?.nodes ?? []).filter(
        (n) =>
          n &&
          typeof n.id === 'string' &&
          Number.isFinite(n.x) &&
          Number.isFinite(n.y),
      ),
    [payload?.nodes],
  );

  const safeEdges = useMemo(
    () =>
      (payload?.edges ?? []).filter(
        (e) =>
          e &&
          typeof e.id === 'string' &&
          typeof e.from === 'string' &&
          typeof e.to === 'string',
      ),
    [payload?.edges],
  );

  const safeBuildings = useMemo(
    () =>
      (payload?.buildings ?? []).filter(
        (b) =>
          b &&
          typeof b.id === 'string' &&
          Array.isArray(b.points) &&
          b.points.length >= 3 &&
          b.points.every(
            (p) => p && Number.isFinite(p.x) && Number.isFinite(p.y),
          ),
      ),
    [payload?.buildings],
  );

  const nodeById = useMemo(() => {
    const map = new Map<string, MapNode>();
    for (const n of safeNodes) map.set(n.id, n);
    return map;
  }, [safeNodes]);

  const poiNodes = useMemo(
    () => safeNodes.filter((n): n is PoiNode => n.type === 'poi'),
    [safeNodes],
  );

  const junctionNodes = useMemo(
    () => (showJunctions ? safeNodes.filter((n) => n.type === 'junction') : []),
    [safeNodes, showJunctions],
  );

  const youPoint = visitorPosition ?? studioUserLocation;
  const nearestPathPoint = useMemo(() => {
    if (!youPoint || safeEdges.length === 0) return null;
    const proj = nearestEdgeProjection(
      youPoint,
      safeEdges,
      nodeById,
      Infinity,
      false,
    );
    if (!proj || proj.distance <= 2.5) return null;
    return proj.point;
  }, [youPoint, safeEdges, nodeById]);

  const activePointersRef = useRef<Set<number>>(new Set());
  const isUserInteractingRef = useRef(false);
  const interactionCooldownTimerRef = useRef<number | null>(null);
  const [interactionCooldownNonce, setInteractionCooldownNonce] = useState(0);

  const latestOriginRef = useRef(originLatLng);
  latestOriginRef.current = originLatLng;
  const latestHasGeoOriginRef = useRef(hasGeoOrigin);
  latestHasGeoOriginRef.current = hasGeoOrigin;
  const latestBasemapModeRef = useRef(basemapMode);
  latestBasemapModeRef.current = basemapMode;
  const latestOnBasemapModeChangeRef = useRef(onBasemapModeChange);
  latestOnBasemapModeChangeRef.current = onBasemapModeChange;
  const latestRestrictBoundsRef = useRef(restrictBounds);
  latestRestrictBoundsRef.current = restrictBounds;
  const latestOfflineMaxResRef = useRef(offlineMaxResolution);
  latestOfflineMaxResRef.current = offlineMaxResolution;
  const latestSizeRef = useRef(size);
  latestSizeRef.current = size;
  const latestCameraPropRef = useRef(camera);
  latestCameraPropRef.current = camera;
  const latestOnCameraChangeRef = useRef(onCameraChange);
  latestOnCameraChangeRef.current = onCameraChange;
  const latestOnRotationChangeRef = useRef(onRotationChange);
  latestOnRotationChangeRef.current = onRotationChange;
  const latestOnResetRotationRef = useRef(onResetRotation);
  latestOnResetRotationRef.current = onResetRotation;
  const latestOnInteractionChangeRef = useRef(onUserInteractionChange);
  latestOnInteractionChangeRef.current = onUserInteractionChange;
  const latestOnUserPanStartRef = useRef(onUserPanStart);
  latestOnUserPanStartRef.current = onUserPanStart;

  const latestSelectionRef = useRef({
    poiNodes,
    junctionNodes,
    safeEdges,
    nodeById,
    selectedNodeId,
    selectedEdgeId,
  });
  latestSelectionRef.current = {
    poiNodes,
    junctionNodes,
    safeEdges,
    nodeById,
    selectedNodeId,
    selectedEdgeId,
  };

  const dragState = useRef<{
    active: boolean;
    pointerId: number;
    mode: 'pan' | 'rotate' | 'desireBox';
    anchorWorld?: Point2D;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    startCenter: [number, number];
    startRes: number;
    startRot: number;
    moved: boolean;
    multiTouch: boolean;
  } | null>(null);

  const pinchStateRef = useRef<{
    startDist: number;
    startAngle: number;
    anchorWorld: [number, number];
    startRes: number;
    startRot: number;
    rectLeft: number;
    rectTop: number;
    viewW: number;
    viewH: number;
    twistEngaged: boolean;
  } | null>(null);

  const currentRotDegRef = useRef(rotationDeg);
  const wheelCommitRafRef = useRef<number | null>(null);

  useEffect(() => {
    setEditingPoiId(null);
  }, [selectedNodeId]);

  const markUserInteractionStart = useCallback(() => {
    if (interactionCooldownTimerRef.current !== null) {
      window.clearTimeout(interactionCooldownTimerRef.current);
      interactionCooldownTimerRef.current = null;
    }
    if (!isUserInteractingRef.current) {
      isUserInteractingRef.current = true;
      latestOnInteractionChangeRef.current?.(true);
    }
  }, []);

  const scheduleUserInteractionEnd = useCallback(() => {
    if (interactionCooldownTimerRef.current !== null) {
      window.clearTimeout(interactionCooldownTimerRef.current);
    }
    interactionCooldownTimerRef.current = window.setTimeout(() => {
      interactionCooldownTimerRef.current = null;
      isUserInteractingRef.current = false;
      latestOnInteractionChangeRef.current?.(false);
      setInteractionCooldownNonce((n) => n + 1);
    }, 2500);
  }, []);

  useEffect(() => {
    if (recenterNonce === 0) return;
    if (interactionCooldownTimerRef.current !== null) {
      window.clearTimeout(interactionCooldownTimerRef.current);
      interactionCooldownTimerRef.current = null;
    }
    isUserInteractingRef.current = false;
    latestOnInteractionChangeRef.current?.(false);
    setInteractionCooldownNonce((n) => n + 1);
  }, [recenterNonce]);

  useEffect(() => {
    return () => {
      if (interactionCooldownTimerRef.current !== null) {
        window.clearTimeout(interactionCooldownTimerRef.current);
      }
      if (wheelCommitRafRef.current !== null) {
        window.cancelAnimationFrame(wheelCommitRafRef.current);
      }
    };
  }, []);

  const getMinAllowedResolution = useCallback((): number => {
    const origin = latestOriginRef.current;
    const cosOrigin =
      origin && !isNullIsland(origin[0], origin[1])
        ? Math.max(0.1, Math.cos((origin[0] * Math.PI) / 180))
        : 1;
    const maxZoomInRes = 1 / (BASE_PX_PER_METER * 4 * cosOrigin);
    const offlineMax = latestOfflineMaxResRef.current;
    return offlineMax !== undefined
      ? Math.min(maxZoomInRes, offlineMax)
      : maxZoomInRes;
  }, []);

  const getMaxAllowedResolution = useCallback((): number => {
    const offlineMax = latestOfflineMaxResRef.current;
    if (offlineMax !== undefined) return offlineMax;
    const origin = latestOriginRef.current;
    const cosOrigin =
      origin && !isNullIsland(origin[0], origin[1])
        ? Math.max(0.1, Math.cos((origin[0] * Math.PI) / 180))
        : 1;
    return 1 / (BASE_PX_PER_METER * 0.25 * cosOrigin);
  }, []);

  const commitViewCameraToParent = useCallback(() => {
    const map = olMapRef.current;
    if (!map) return;
    const committed = viewToMapCamera(map.getView(), latestOriginRef.current);
    if (!committed) return;
    const cur = latestCameraPropRef.current;
    if (
      committed.centerX !== cur.centerX ||
      committed.centerY !== cur.centerY ||
      committed.pxPerMeter !== cur.pxPerMeter
    ) {
      latestOnCameraChangeRef.current(committed);
    }
  }, []);

  // Refresh Blank Canvas metric grid + live Scale Bar + North Arrow + Floating Edit Cards from OpenLayers View
  const syncHudFromOpenLayers = useCallback(() => {
    const map = olMapRef.current;
    if (!map) return;
    const olSize = map.getSize();
    const viewW =
      olSize && olSize[0] > 0 ? olSize[0] : latestSizeRef.current.width;
    const viewH =
      olSize && olSize[1] > 0 ? olSize[1] : latestSizeRef.current.height;
    if (viewW <= 0 || viewH <= 0) return;

    const view = map.getView();
    const viewRes = view.getResolution() || 1;
    const viewRotRad = view.getRotation() || 0;
    const viewCenter = view.getCenter() || [0, 0];
    const origin = latestOriginRef.current;
    const geoActive = latestHasGeoOriginRef.current;

    const centerLat = geoActive ? toLonLat(viewCenter)[1] : 0;
    const groundMetersPerPixel = geoActive
      ? viewRes * Math.cos((centerLat * Math.PI) / 180)
      : viewRes;
    const livePxPerMeter = 1 / Math.max(1e-6, groundMetersPerPixel);

    const scaleMeters =
      livePxPerMeter >= 4
        ? 10
        : livePxPerMeter >= 1.8
          ? 25
          : livePxPerMeter >= 0.9
            ? 50
            : 100;
    const scalePx = Math.max(32, Math.min(120, scaleMeters * livePxPerMeter));
    if (scaleLabelRef.current) {
      scaleLabelRef.current.textContent = `${scaleMeters}m`;
    }
    if (scaleBarRef.current) {
      scaleBarRef.current.style.width = `${scalePx.toFixed(1)}px`;
    }
    if (compassArrowRef.current) {
      compassArrowRef.current.style.transform = `rotate(${(viewRotRad * 180) / Math.PI}deg)`;
    }

    // Blank Canvas metric grid (only when no GPS origin basemap is present)
    const gridSource = gridSourceRef.current;
    if (!geoActive) {
      const halfDiag = Math.hypot(viewW, viewH) / (2 * livePxPerMeter);
      const isMobile = viewW < 768;
      const step = isMobile
        ? livePxPerMeter >= 3.2
          ? 20
          : 50
        : livePxPerMeter >= 2.2
          ? 10
          : 50;
      const startX = Math.floor((viewCenter[0] - halfDiag) / step) * step;
      const endX = Math.ceil((viewCenter[0] + halfDiag) / step) * step;
      const startY = Math.floor((viewCenter[1] - halfDiag) / step) * step;
      const endY = Math.ceil((viewCenter[1] + halfDiag) / step) * step;
      const gridFeatures: Feature[] = [];
      for (let x = startX; x <= endX; x += step) {
        const isMajor = x % 50 === 0;
        if (!isMajor && isMobile && livePxPerMeter < 2.2) continue;
        const f = new Feature({
          geometry: new LineString([
            [x, startY],
            [x, endY],
          ]),
        });
        f.set('major', isMajor);
        gridFeatures.push(f);
      }
      for (let y = startY; y <= endY; y += step) {
        const isMajor = y % 50 === 0;
        if (!isMajor && isMobile && livePxPerMeter < 2.2) continue;
        const f = new Feature({
          geometry: new LineString([
            [startX, y],
            [endX, y],
          ]),
        });
        f.set('major', isMajor);
        gridFeatures.push(f);
      }
      gridSource.clear(true);
      gridSource.addFeatures(gridFeatures);
    } else if (gridSource.getFeatures().length > 0) {
      gridSource.clear(true);
    }

    // Position floating HTML Studio inline Edit/Delete cards via OpenLayers coordinate transform
    const { poiNodes: pois, junctionNodes: junctions, safeEdges: edges, nodeById: nodesMap, selectedNodeId: selNodeId, selectedEdgeId: selEdgeId } =
      latestSelectionRef.current;

    const poiCard = selectedPoiCardRef.current;
    if (poiCard && selNodeId) {
      const selectedPoi = pois.find((p) => p.id === selNodeId);
      const s = selectedPoi
        ? map.getPixelFromCoordinate(localToOlCoord(selectedPoi, origin))
        : null;
      if (
        !s ||
        s[0] < -40 ||
        s[1] < -40 ||
        s[0] > viewW + 40 ||
        s[1] > viewH + 40
      ) {
        poiCard.style.display = 'none';
      } else {
        const placeBelow = s[1] < 125;
        const clampedLeft = Math.max(120, Math.min(viewW - 120, s[0]));
        poiCard.style.display = '';
        poiCard.style.left = `${clampedLeft}px`;
        poiCard.style.top = `${placeBelow ? s[1] + 34 : s[1] - 34}px`;
        poiCard.style.transform = placeBelow
          ? 'translate(-50%, 0)'
          : 'translate(-50%, -100%)';
      }
    }

    const junctionCard = selectedJunctionCardRef.current;
    if (junctionCard && selNodeId) {
      const selectedJunction = junctions.find((n) => n.id === selNodeId);
      const s = selectedJunction
        ? map.getPixelFromCoordinate(localToOlCoord(selectedJunction, origin))
        : null;
      if (
        !s ||
        s[0] < -40 ||
        s[1] < -40 ||
        s[0] > viewW + 40 ||
        s[1] > viewH + 40
      ) {
        junctionCard.style.display = 'none';
      } else {
        const placeBelow = s[1] < 90;
        const clampedLeft = Math.max(104, Math.min(viewW - 104, s[0]));
        junctionCard.style.display = '';
        junctionCard.style.left = `${clampedLeft}px`;
        junctionCard.style.top = `${placeBelow ? s[1] + 18 : s[1] - 18}px`;
        junctionCard.style.transform = placeBelow
          ? 'translate(-50%, 0)'
          : 'translate(-50%, -100%)';
      }
    }

    const edgeCard = selectedEdgeCardRef.current;
    if (edgeCard && selEdgeId) {
      const selectedEdge = edges.find((e) => e.id === selEdgeId);
      const fromNode = selectedEdge ? nodesMap.get(selectedEdge.from) : null;
      const toNode = selectedEdge ? nodesMap.get(selectedEdge.to) : null;
      const s =
        fromNode && toNode
          ? map.getPixelFromCoordinate(
              localToOlCoord(
                {
                  x: (fromNode.x + toNode.x) / 2,
                  y: (fromNode.y + toNode.y) / 2,
                },
                origin,
              ),
            )
          : null;
      if (
        !s ||
        s[0] < -40 ||
        s[1] < -40 ||
        s[0] > viewW + 40 ||
        s[1] > viewH + 40
      ) {
        edgeCard.style.display = 'none';
      } else {
        const placeBelow = s[1] < 90;
        const clampedLeft = Math.max(114, Math.min(viewW - 114, s[0]));
        edgeCard.style.display = '';
        edgeCard.style.left = `${clampedLeft}px`;
        edgeCard.style.top = `${placeBelow ? s[1] + 18 : s[1] - 18}px`;
        edgeCard.style.transform = placeBelow
          ? 'translate(-50%, 0)'
          : 'translate(-50%, -100%)';
      }
    }
  }, []);

  const latestSyncHudRef = useRef(syncHudFromOpenLayers);
  latestSyncHudRef.current = syncHudFromOpenLayers;

  // Mount single OpenLayers Map with TileLayers + 5 native VectorLayers
  useEffect(() => {
    const el = olContainerRef.current;
    if (!el) return;

    const streetLayer = new TileLayer({
      zIndex: 0,
      visible:
        latestHasGeoOriginRef.current &&
        latestBasemapModeRef.current === 'street',
      extent: paddedMercatorExtent,
      source: new XYZ({
        url: STREET_TILE_URL_TEMPLATE,
        crossOrigin: 'anonymous',
        maxZoom: STREET_MAX_ZOOM,
        transition: 150,
        tileLoadFunction: createOfflineTileLoadFunction('street', {
          getAllowedBounds: () => latestRestrictBoundsRef.current,
        }),
      }),
    });

    const satelliteLayer = new TileLayer({
      zIndex: 0,
      visible:
        latestHasGeoOriginRef.current &&
        latestBasemapModeRef.current === 'satellite',
      extent: paddedMercatorExtent,
      source: new XYZ({
        url: SATELLITE_TILE_URL_TEMPLATE,
        crossOrigin: 'anonymous',
        maxZoom: SATELLITE_MAX_ZOOM,
        transition: 150,
        tileLoadFunction: createOfflineTileLoadFunction('satellite', {
          getAllowedBounds: () => latestRestrictBoundsRef.current,
        }),
      }),
    });

    const gridLayer = new VectorLayer({
      zIndex: 5,
      source: gridSourceRef.current,
      style: (feature) =>
        new Style({
          stroke: new Stroke({
            color: feature.get('major') ? '#CBD5E1' : '#DCE3EC',
            width: 1,
          }),
        }),
    });

    // 1. Base Geometry Layer (zIndex: 10): Buildings & Vector Roads
    const baseLayer = new VectorLayer({
      zIndex: 10,
      extent: paddedMercatorExtent,
      source: baseSourceRef.current,
      style: (feature, resolution) => {
        const kind = feature.get('kind');
        const mode = latestBasemapModeRef.current;
        const origin = latestOriginRef.current;
        const cosOrigin =
          origin && !isNullIsland(origin[0], origin[1])
            ? Math.max(0.1, Math.cos((origin[0] * Math.PI) / 180))
            : 1;
        const pxPerM = 1 / Math.max(1e-6, resolution * cosOrigin);

        if (kind === 'building') {
          const name = feature.get('name') as string | undefined;
          return new Style({
            fill: new Fill({
              color:
                mode === 'satellite' ? 'rgba(255,255,255,0.22)' : '#E6ECF3',
            }),
            stroke: new Stroke({
              color: mode === 'satellite' ? '#FFFFFF' : '#64748B',
              width: mode === 'satellite' ? 1.4 : 1,
            }),
            text:
              name && pxPerM >= 1.2
                ? new Text({
                    text: name.toUpperCase(),
                    font: '700 9.5px Inter, sans-serif',
                    fill: new Fill({ color: '#0F172A' }),
                    stroke:
                      mode === 'satellite'
                        ? new Stroke({ color: '#FFFFFF', width: 3 })
                        : undefined,
                  })
                : undefined,
          });
        }

        const isSelected = Boolean(feature.get('selected'));
        const isClosed = Boolean(feature.get('closed'));
        const isAccessible = feature.get('accessible') !== false;
        const roadCasingWidth = Math.max(7, Math.min(13, pxPerM * 2.2));
        const roadFillWidth = roadCasingWidth - 2;

        const styles: Style[] = [
          new Style({
            zIndex: 1,
            stroke: new Stroke({
              color:
                isClosed || mode === 'satellite'
                  ? 'rgba(15, 23, 42, 0.9)'
                  : 'rgba(51, 65, 85, 0.72)',
              width: roadCasingWidth,
              lineCap: 'round',
            }),
          }),
          new Style({
            zIndex: 2,
            stroke: new Stroke({
              color: isClosed ? '#E8EEF5' : '#FFFFFF',
              width: roadFillWidth,
              lineCap: 'round',
            }),
          }),
        ];

        if (!isAccessible && !isClosed && !isSelected) {
          styles.push(
            new Style({
              zIndex: 3,
              stroke: new Stroke({
                color: 'rgba(71, 85, 105, 0.65)',
                width: 1.5,
                lineDash: [3, 4],
              }),
            }),
          );
        }
        if (isSelected) {
          styles.push(
            new Style({
              zIndex: 4,
              stroke: new Stroke({
                color: '#0D9488',
                width: 4,
                lineCap: 'round',
              }),
            }),
          );
        }
        if (isClosed) {
          styles.push(
            new Style({
              zIndex: 4,
              stroke: new Stroke({
                color: '#0F172A',
                width: 2,
                lineDash: [4, 4],
              }),
            }),
          );
          const geom = feature.getGeometry();
          if (geom instanceof LineString) {
            const mid = geom.getCoordinateAt(0.5);
            styles.push(
              new Style({
                zIndex: 5,
                geometry: new Point(mid),
                image: closedCrossIcon,
              }),
            );
          }
        }
        return styles;
      },
    });

    // 2. Desire Area Outer-Ring Layer (zIndex: 15)
    const outerRingLayer = new VectorLayer({
      zIndex: 15,
      source: outerRingSourceRef.current,
      style: (feature) => {
        const kind = feature.get('kind');
        const mode = latestBasemapModeRef.current;
        if (kind === 'outerRing') {
          return new Style({
            fill: new Fill({
              color:
                mode === 'satellite'
                  ? 'rgba(15, 23, 42, 0.22)'
                  : 'rgba(148, 163, 184, 0.14)',
            }),
          });
        }
        if (kind === 'desireBox') {
          const active = Boolean(feature.get('active'));
          return new Style({
            fill: new Fill({
              color: active ? 'rgba(0, 85, 255, 0.08)' : 'rgba(0, 85, 255, 0.04)',
            }),
            stroke: new Stroke({
              color: active ? 'rgba(0, 85, 255, 0.95)' : 'rgba(0, 85, 255, 0.45)',
              width: active ? 2 : 1.5,
              lineDash: [6, 4],
            }),
          });
        }
        return new Style({
          image: new RegularShape({
            points: 4,
            radius: 6,
            angle: Math.PI / 4,
            fill: new Fill({ color: '#FFFFFF' }),
            stroke: new Stroke({ color: '#0055FF', width: 2 }),
          }),
        });
      },
    });

    // 3. Navigation Route Layer (zIndex: 20): A* Route + Off-Path Connectors + Draft/Junctions
    const routeLayer = new VectorLayer({
      zIndex: 20,
      source: routeSourceRef.current,
      style: (feature, resolution) => {
        const kind = feature.get('kind');
        if (kind === 'poiEntryConnector') {
          return new Style({
            stroke: new Stroke({
              color: '#64748B',
              width: 1.3,
              lineDash: [3, 3],
            }),
          });
        }
        if (kind === 'idleOffPath') {
          return new Style({
            stroke: new Stroke({
              color: 'rgba(13, 148, 136, 0.75)',
              width: 2.5,
              lineDash: [3, 6],
              lineCap: 'round',
            }),
          });
        }
        if (kind === 'idleOffPathDot') {
          return new Style({
            image: new CircleStyle({
              radius: 3,
              fill: new Fill({ color: 'rgba(13, 148, 136, 0.8)' }),
            }),
          });
        }
        if (kind === 'routeOffPath') {
          return new Style({
            stroke: new Stroke({
              color: '#0055FF',
              width: 3,
              lineDash: [4, 6],
              lineCap: 'round',
            }),
          });
        }
        if (kind === 'activeRoute') {
          const styles: Style[] = [
            new Style({
              stroke: new Stroke({
                color: '#0055FF',
                width: 4.5,
                lineCap: 'round',
                lineJoin: 'round',
              }),
            }),
          ];
          const geom = feature.getGeometry();
          if (geom instanceof LineString) {
            geom.forEachSegment((start, end) => {
              const dx = end[0] - start[0];
              const dy = end[1] - start[1];
              const segPx = Math.hypot(dx, dy) / Math.max(1e-6, resolution);
              if (segPx < 22) return;
              const angle = Math.atan2(dy, dx);
              const count = Math.max(1, Math.floor(segPx / 48));
              for (let k = 1; k <= count; k++) {
                const t = k / (count + 1);
                styles.push(
                  new Style({
                    geometry: new Point([start[0] + dx * t, start[1] + dy * t]),
                    image: getChevronIconForAngle(angle),
                  }),
                );
              }
            });
          }
          return styles;
        }
        if (kind === 'lastMile') {
          const isParking = Boolean(feature.get('parking'));
          return new Style({
            stroke: new Stroke({
              color: isParking ? '#0D9488' : '#0055FF',
              width: 3,
              lineDash: [6, 4],
            }),
          });
        }
        if (kind === 'draftLine') {
          const distLabel = feature.get('distLabel') as string | undefined;
          return new Style({
            stroke: new Stroke({
              color: '#0055FF',
              width: 2.5,
              lineDash: [6, 4],
              lineCap: 'square',
            }),
            text: distLabel
              ? new Text({
                  text: distLabel,
                  font: '600 9.5px "JetBrains Mono", monospace',
                  fill: new Fill({ color: '#FFFFFF' }),
                  backgroundFill: new Fill({ color: '#0F172A' }),
                  padding: [2, 4, 2, 4],
                  offsetY: -12,
                })
              : undefined,
          });
        }
        if (kind === 'draftPoint') {
          return new Style({
            image: new CircleStyle({
              radius: 6,
              fill: new Fill({ color: '#0055FF' }),
              stroke: new Stroke({ color: '#FFFFFF', width: 2 }),
            }),
          });
        }
        if (kind === 'snapRing') {
          return [
            new Style({
              image: new CircleStyle({
                radius: 12,
                fill: new Fill({ color: 'rgba(15, 138, 75, 0.14)' }),
                stroke: new Stroke({ color: '#0F8A4B', width: 2.2 }),
              }),
            }),
            new Style({
              image: new CircleStyle({
                radius: 3.5,
                fill: new Fill({ color: '#0F8A4B' }),
              }),
            }),
          ];
        }
        if (kind === 'junction') {
          const selected = Boolean(feature.get('selected'));
          const jStyles: Style[] = [];
          if (selected) {
            jStyles.push(
              new Style({
                image: new CircleStyle({
                  radius: 10,
                  fill: new Fill({ color: 'rgba(13, 148, 136, 0.14)' }),
                  stroke: new Stroke({ color: '#0D9488', width: 2 }),
                }),
              }),
            );
          }
          jStyles.push(
            new Style({
              image: new RegularShape({
                points: 4,
                radius: 5.5,
                angle: Math.PI / 4,
                fill: new Fill({ color: selected ? '#0D9488' : '#FFFFFF' }),
                stroke: new Stroke({ color: '#0F172A', width: 1.5 }),
              }),
            }),
          );
          return jStyles;
        }
        return undefined;
      },
    });

    // 4. POI & Custom Icon Layer (zIndex: 25)
    const poiLayer = new VectorLayer({
      zIndex: 25,
      source: poiSourceRef.current,
      style: (feature) => {
        const kind = feature.get('kind');
        if (kind === 'parking') {
          return new Style({
            image: parkingPinIcon,
            text: new Text({
              text: 'MY VEHICLE',
              font: '600 10px "JetBrains Mono", monospace',
              fill: new Fill({ color: '#FFFFFF' }),
              backgroundFill: new Fill({ color: '#0055FF' }),
              padding: [2, 5, 2, 5],
              offsetX: 52,
            }),
          });
        }
        if (kind === 'customMark') {
          const selected = Boolean(feature.get('selected'));
          const label = String(feature.get('label') || '');
          return [
            new Style({
              image: selected ? markBgSelectedIcon : markBgDefaultIcon,
            }),
            new Style({
              text: new Text({
                text: `MY PIN  ${label}`,
                font: '600 10px Inter, sans-serif',
                fill: new Fill({ color: '#FFFFFF' }),
                backgroundFill: new Fill({ color: '#0F172A' }),
                padding: [2, 5, 2, 5],
                offsetY: 26,
              }),
            }),
          ];
        }

        // Venue POI Pin + Symbol + Label
        const category = (feature.get('category') as PinCategory) || 'Help';
        const customKind = feature.get('customKind') as string | undefined;
        const customVal = feature.get('customValue') as string | undefined;
        const selected = Boolean(feature.get('selected'));
        const label = String(feature.get('label') || '');

        const styles: Style[] = [
          new Style({
            image: selected ? badgeBgSelectedIcon : badgeBgDefaultIcon,
          }),
        ];

        if (customKind === 'image' && customVal) {
          styles.push(
            new Style({
              image: getCustomImageIcon(customVal),
            }),
          );
        } else if (customKind === 'emoji' && customVal) {
          styles.push(
            new Style({
              text: new Text({
                text: customVal,
                font: 'bold 16px sans-serif',
                fill: new Fill({ color: selected ? '#FFFFFF' : '#0F172A' }),
              }),
            }),
          );
        } else {
          styles.push(
            new Style({
              image: getTransitSymbolIcon(category, selected),
            }),
          );
        }

        if (label) {
          styles.push(
            new Style({
              text: new Text({
                text: label,
                font: '600 10px Inter, sans-serif',
                fill: new Fill({ color: selected ? '#FFFFFF' : '#0F172A' }),
                backgroundFill: new Fill({
                  color: selected ? '#0D9488' : '#FFFFFF',
                }),
                backgroundStroke: new Stroke({
                  color: selected ? '#0D9488' : '#E2E8F0',
                  width: 1,
                }),
                padding: [2, 5, 2, 5],
                offsetY: 26,
              }),
            }),
          );
        }
        return styles;
      },
    });

    // 5. User Location (YOU) Layer (zIndex: 30)
    const userLayer = new VectorLayer({
      zIndex: 30,
      source: userSourceRef.current,
      style: (feature, resolution) => {
        const kind = feature.get('kind');
        if (kind === 'visitorYou') {
          const headingDeg = Number(feature.get('headingDeg') || 0);
          headingConeIcon.setRotation((headingDeg * Math.PI) / 180);
          return [
            new Style({
              image: headingConeIcon,
            }),
            new Style({
              image: new CircleStyle({
                radius: 7,
                fill: new Fill({ color: '#0055FF' }),
                stroke: new Stroke({ color: '#FFFFFF', width: 2.5 }),
              }),
            }),
          ];
        }
        // Studio live GPS marker + accuracy ring
        const accMeters = Number(feature.get('accuracyMeters') || 10);
        const origin = latestOriginRef.current;
        const cosOrigin =
          origin && !isNullIsland(origin[0], origin[1])
            ? Math.max(0.1, Math.cos((origin[0] * Math.PI) / 180))
            : 1;
        const pxPerM = 1 / Math.max(1e-6, resolution * cosOrigin);
        const ringR = Math.max(14, Math.min(96, accMeters * pxPerM));
        return [
          new Style({
            image: new CircleStyle({
              radius: ringR,
              fill: new Fill({ color: 'rgba(0, 85, 255, 0.15)' }),
              stroke: new Stroke({
                color: 'rgba(0, 85, 255, 0.35)',
                width: 1,
              }),
            }),
          }),
          new Style({
            image: new CircleStyle({
              radius: 6.5,
              fill: new Fill({ color: '#0055FF' }),
              stroke: new Stroke({ color: '#FFFFFF', width: 2 }),
            }),
            text: new Text({
              text: 'YOU',
              font: '700 9.5px "JetBrains Mono", monospace',
              fill: new Fill({ color: '#FFFFFF' }),
              backgroundFill: new Fill({ color: '#0F172A' }),
              padding: [2, 4, 2, 4],
              offsetX: 24,
            }),
          }),
        ];
      },
    });

    const initViewParams = cameraToViewParams(
      latestCameraPropRef.current,
      latestOriginRef.current,
    );
    const map = new OlMap({
      target: el,
      controls: [],
      interactions: [],
      layers: [
        streetLayer,
        satelliteLayer,
        gridLayer,
        baseLayer,
        outerRingLayer,
        routeLayer,
        poiLayer,
        userLayer,
      ],
      view: new View({
        projection: 'EPSG:3857',
        center: initViewParams.center,
        resolution: initViewParams.resolution,
        rotation: (-currentRotDegRef.current * Math.PI) / 180,
        extent: paddedMercatorExtent,
        constrainOnlyCenter: false,
        maxResolution: latestOfflineMaxResRef.current,
        minZoom: 1,
        maxZoom: 23,
        constrainResolution: false,
        constrainRotation: false,
        smoothExtentConstraint: false,
        smoothResolutionConstraint: false,
      }),
    });

    const onPostRender = () => {
      latestSyncHudRef.current();
    };
    map.on('postrender', onPostRender);

    streetLayerRef.current = streetLayer;
    satelliteLayerRef.current = satelliteLayer;
    gridLayerRef.current = gridLayer;
    baseLayerRef.current = baseLayer;
    outerRingLayerRef.current = outerRingLayer;
    routeLayerRef.current = routeLayer;
    poiLayerRef.current = poiLayer;
    userLayerRef.current = userLayer;
    olMapRef.current = map;

    map.updateSize();
    map.renderSync();

    return () => {
      map.un('postrender', onPostRender);
      map.setTarget(undefined);
      olMapRef.current = null;
      streetLayerRef.current = null;
      satelliteLayerRef.current = null;
      gridLayerRef.current = null;
      baseLayerRef.current = null;
      outerRingLayerRef.current = null;
      routeLayerRef.current = null;
      poiLayerRef.current = null;
      userLayerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Layer visibility & style updates on basemap change
  useEffect(() => {
    streetLayerRef.current?.setVisible(hasGeoOrigin && basemapMode === 'street');
    satelliteLayerRef.current?.setVisible(
      hasGeoOrigin && basemapMode === 'satellite',
    );
    baseLayerRef.current?.changed();
    outerRingLayerRef.current?.changed();
    latestOnBasemapModeChangeRef.current?.(basemapMode);
    olMapRef.current?.render();
  }, [hasGeoOrigin, basemapMode]);

  // Update offline extent + maxResolution across tile layers, Base Geometry VectorLayer, and View
  useEffect(() => {
    streetLayerRef.current?.setExtent(paddedMercatorExtent);
    satelliteLayerRef.current?.setExtent(paddedMercatorExtent);
    baseLayerRef.current?.setExtent(paddedMercatorExtent);
    streetLayerRef.current?.getSource()?.changed();
    satelliteLayerRef.current?.getSource()?.changed();

    const map = olMapRef.current;
    if (!map) return;
    const prevView = map.getView();
    const curCenter =
      prevView.getCenter() ??
      cameraToViewParams(latestCameraPropRef.current, latestOriginRef.current)
        .center;
    const curRes =
      prevView.getResolution() ??
      cameraToViewParams(latestCameraPropRef.current, latestOriginRef.current)
        .resolution;
    const curRot = prevView.getRotation() ?? 0;

    map.setView(
      new View({
        projection: 'EPSG:3857',
        center: curCenter,
        resolution: curRes,
        rotation: curRot,
        extent: paddedMercatorExtent,
        constrainOnlyCenter: false,
        maxResolution: offlineMaxResolution,
        minZoom: 1,
        maxZoom: 23,
        constrainResolution: false,
        constrainRotation: false,
        smoothExtentConstraint: false,
        smoothResolutionConstraint: false,
      }),
    );
    map.renderSync();
  }, [paddedMercatorExtent, offlineMaxResolution]);

  // Sync Layer 1: Base Geometry (Buildings & Roads)
  useEffect(() => {
    const features: Feature[] = [];
    for (const b of safeBuildings) {
      const ring = b.points.map((p) => localToOlCoord(p, originLatLng));
      ring.push([ring[0][0], ring[0][1]]);
      const f = new Feature({ geometry: new Polygon([ring]) });
      f.set('kind', 'building');
      f.set('name', b.name);
      features.push(f);
    }
    for (const edge of safeEdges) {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      if (!from || !to) continue;
      const f = new Feature({
        geometry: new LineString([
          localToOlCoord(from, originLatLng),
          localToOlCoord(to, originLatLng),
        ]),
      });
      f.set('kind', 'road');
      f.set('selected', selectedEdgeId === edge.id);
      f.set('closed', edge.closed);
      f.set('accessible', edge.accessible);
      features.push(f);
    }
    baseSourceRef.current.clear(true);
    baseSourceRef.current.addFeatures(features);
  }, [safeBuildings, safeEdges, nodeById, selectedEdgeId, originLatLng]);

  // Sync Layer 2: Desire Area Outer-Ring Tint (offline) & Studio Desire Area Outline
  useEffect(() => {
    const features: Feature[] = [];
    if (paddedBounds && restrictBounds && hasGeoOrigin) {
      const outer = getBoundsPolygonRing(paddedBounds);
      const inner = getBoundsPolygonRing(restrictBounds).reverse();
      const f = new Feature({ geometry: new Polygon([outer, inner]) });
      f.set('kind', 'outerRing');
      features.push(f);
    }
    if (desiredBounds && hasGeoOrigin) {
      const ring = getBoundsPolygonRing(desiredBounds);
      const box = new Feature({ geometry: new Polygon([ring]) });
      box.set('kind', 'desireBox');
      box.set('active', desireAreaActive);
      features.push(box);
      if (desireAreaActive) {
        for (let i = 0; i < 4; i++) {
          const corner = new Feature({ geometry: new Point(ring[i]) });
          corner.set('kind', 'desireHandle');
          features.push(corner);
        }
      }
    }
    outerRingSourceRef.current.clear(true);
    outerRingSourceRef.current.addFeatures(features);
  }, [paddedBounds, restrictBounds, desiredBounds, desireAreaActive, hasGeoOrigin]);

  // Sync Layer 3: Navigation Route, Off-Path Connectors, Drafts & Junctions
  useEffect(() => {
    const features: Feature[] = [];

    for (const poi of poiNodes) {
      if (!poi.entryNodeId || poi.entryNodeId === poi.id) continue;
      const entry = nodeById.get(poi.entryNodeId);
      if (!entry) continue;
      const f = new Feature({
        geometry: new LineString([
          localToOlCoord(poi, originLatLng),
          localToOlCoord(entry, originLatLng),
        ]),
      });
      f.set('kind', 'poiEntryConnector');
      features.push(f);
    }

    if (!activeRoute?.reachable && youPoint && nearestPathPoint) {
      const targetCoord = localToOlCoord(nearestPathPoint, originLatLng);
      const line = new Feature({
        geometry: new LineString([
          localToOlCoord(youPoint, originLatLng),
          targetCoord,
        ]),
      });
      line.set('kind', 'idleOffPath');
      features.push(line);

      const dot = new Feature({ geometry: new Point(targetCoord) });
      dot.set('kind', 'idleOffPathDot');
      features.push(dot);
    }

    if (activeRoute?.reachable) {
      const entryFrom = visitorPosition ?? activeRoute.firstMile?.from ?? null;
      const projectedRoutePoint =
        entryFrom && activeRoute.graphPoints.length >= 2
          ? projectPointOnPolyline(entryFrom, activeRoute.graphPoints)?.point ?? null
          : null;
      const entryTo =
        projectedRoutePoint ??
        activeRoute.firstMile?.to ??
        nearestPathPoint ??
        activeRoute.graphPoints[0];

      if (entryFrom && entryTo && distanceMeters(entryFrom, entryTo) > 2.5) {
        const f = new Feature({
          geometry: new LineString([
            localToOlCoord(entryFrom, originLatLng),
            localToOlCoord(entryTo, originLatLng),
          ]),
        });
        f.set('kind', 'routeOffPath');
        features.push(f);
      }

      if (activeRoute.graphPoints.length >= 2) {
        const coords = activeRoute.graphPoints.map((gp) =>
          localToOlCoord(gp, originLatLng),
        );
        const f = new Feature({ geometry: new LineString(coords) });
        f.set('kind', 'activeRoute');
        features.push(f);
      }

      if (activeRoute.lastMile) {
        const f = new Feature({
          geometry: new LineString([
            localToOlCoord(activeRoute.lastMile.from, originLatLng),
            localToOlCoord(activeRoute.lastMile.to, originLatLng),
          ]),
        });
        f.set('kind', 'lastMile');
        f.set('parking', Boolean(parkingPin));
        features.push(f);
      }
    }

    if (draftFromPoint) {
      const startCoord = localToOlCoord(draftFromPoint, originLatLng);
      if (previewTargetPoint) {
        const dist = Math.hypot(
          previewTargetPoint.x - draftFromPoint.x,
          previewTargetPoint.y - draftFromPoint.y,
        );
        const line = new Feature({
          geometry: new LineString([
            startCoord,
            localToOlCoord(previewTargetPoint, originLatLng),
          ]),
        });
        line.set('kind', 'draftLine');
        if (dist >= 0.5) line.set('distLabel', `${dist.toFixed(1)}m`);
        features.push(line);
      }
      const dot = new Feature({ geometry: new Point(startCoord) });
      dot.set('kind', 'draftPoint');
      features.push(dot);
    }

    if (snapTargetPoint) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(snapTargetPoint, originLatLng)),
      });
      f.set('kind', 'snapRing');
      features.push(f);
    }

    for (const n of junctionNodes) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(n, originLatLng)),
      });
      f.set('kind', 'junction');
      f.set('selected', selectedNodeId === n.id);
      features.push(f);
    }

    routeSourceRef.current.clear(true);
    routeSourceRef.current.addFeatures(features);
  }, [
    poiNodes,
    nodeById,
    activeRoute,
    youPoint,
    nearestPathPoint,
    visitorPosition,
    parkingPin,
    draftFromPoint,
    previewTargetPoint,
    snapTargetPoint,
    junctionNodes,
    selectedNodeId,
    originLatLng,
  ]);

  // Sync Layer 4: POI Pins, Custom Marks & Private Parking Pin
  useEffect(() => {
    const features: Feature[] = [];
    for (const poi of poiNodes) {
      if (restrictBounds && hasGeoOrigin && originLatLng) {
        const [lat, lng] = metersToLatLng(poi, originLatLng);
        if (!isLatLngInsideBounds(lat, lng, restrictBounds)) continue;
      }
      const f = new Feature({
        geometry: new Point(localToOlCoord(poi, originLatLng)),
      });
      f.set('kind', 'poi');
      f.set('category', poi.category);
      f.set('label', poi.label);
      f.set('selected', selectedNodeId === poi.id);
      if (poi.customIcon) {
        f.set('customKind', poi.customIcon.kind);
        f.set('customValue', poi.customIcon.value);
      }
      features.push(f);
    }

    for (const mark of customMarks) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(mark, originLatLng)),
      });
      f.set('kind', 'customMark');
      f.set('label', mark.name);
      f.set('selected', selectedMarkId === mark.id);
      features.push(f);
    }

    if (parkingPin) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(parkingPin, originLatLng)),
      });
      f.set('kind', 'parking');
      features.push(f);
    }

    poiSourceRef.current.clear(true);
    poiSourceRef.current.addFeatures(features);
  }, [
    poiNodes,
    customMarks,
    parkingPin,
    selectedNodeId,
    selectedMarkId,
    restrictBounds,
    hasGeoOrigin,
    originLatLng,
  ]);

  // Sync Layer 5: User Location (YOU) Marker + Heading Cone
  useEffect(() => {
    const features: Feature[] = [];
    if (visitorPosition) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(visitorPosition, originLatLng)),
      });
      f.set('kind', 'visitorYou');
      f.set('headingDeg', visitorHeadingDeg);
      features.push(f);
    }
    if (studioUserLocation) {
      const f = new Feature({
        geometry: new Point(localToOlCoord(studioUserLocation, originLatLng)),
      });
      f.set('kind', 'studioYou');
      f.set('accuracyMeters', studioUserLocation.accuracyMeters ?? 10);
      features.push(f);
    }
    userSourceRef.current.clear(true);
    userSourceRef.current.addFeatures(features);
  }, [visitorPosition, visitorHeadingDeg, studioUserLocation, originLatLng]);

  // Sync camera prop changes (`Start Navigation`, `Locate`, `followUser`, `computeFitCamera`, origin updates) into OpenLayers View
  const wasGeoOriginRef = useRef(hasGeoOrigin);
  const prevOriginKeyRef = useRef(
    originLatLng ? `${originLatLng[0]},${originLatLng[1]}` : '',
  );
  useEffect(() => {
    const map = olMapRef.current;
    if (!map) return;
    const view = map.getView();
    const originKey = originLatLng ? `${originLatLng[0]},${originLatLng[1]}` : '';
    const originChanged =
      wasGeoOriginRef.current !== hasGeoOrigin || prevOriginKeyRef.current !== originKey;
    wasGeoOriginRef.current = hasGeoOrigin;
    prevOriginKeyRef.current = originKey;

    if (isUserInteractingRef.current && !originChanged) {
      return;
    }

    const target = cameraToViewParams(camera, originLatLng);
    const curCenter = view.getCenter();
    const curRes = view.getResolution();
    const diffPx =
      curCenter && curRes
        ? Math.hypot(
            target.center[0] - curCenter[0],
            target.center[1] - curCenter[1],
          ) / curRes
        : Infinity;
    const diffRes = curRes
      ? Math.abs(target.resolution - curRes) / curRes
      : Infinity;

    if (originChanged || diffPx > 0.05 || diffRes > 1e-4) {
      view.setResolution(target.resolution);
      view.setCenter(target.center);
      if (originChanged) {
        map.renderSync();
      } else {
        map.render();
      }
    }
  }, [camera.centerX, camera.centerY, camera.pxPerMeter, originLatLng, hasGeoOrigin]);

  // Smooth heading-up rotation interpolation directly on OpenLayers View
  useEffect(() => {
    if (isUserInteractingRef.current) return;
    let rafId: number | null = null;
    const step = () => {
      if (isUserInteractingRef.current) return;
      const map = olMapRef.current;
      if (!map) return;
      const current = currentRotDegRef.current;
      const diff = ((rotationDeg - current + 540) % 360) - 180;
      if (Math.abs(diff) < 0.25) {
        currentRotDegRef.current = rotationDeg;
        map.getView().setRotation((-rotationDeg * Math.PI) / 180);
        map.render();
        return;
      }
      const next = (current + diff * 0.24 + 360) % 360;
      currentRotDegRef.current = next;
      map.getView().setRotation((-next * Math.PI) / 180);
      map.render();
      rafId = window.requestAnimationFrame(step);
    };
    const initialDiff =
      ((rotationDeg - currentRotDegRef.current + 540) % 360) - 180;
    if (Math.abs(initialDiff) < 0.25) {
      if (currentRotDegRef.current !== rotationDeg) {
        currentRotDegRef.current = rotationDeg;
        const map = olMapRef.current;
        if (map) {
          map.getView().setRotation((-rotationDeg * Math.PI) / 180);
          map.render();
        }
      }
      return;
    }
    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [rotationDeg, interactionCooldownNonce]);

  // Position newly mounted floating Studio Edit/Delete cards before browser paint
  useLayoutEffect(() => {
    latestSyncHudRef.current();
  }, [selectedNodeId, selectedEdgeId, editingPoiId, poiNodes, junctionNodes]);

  // ResizeObserver keeps OpenLayers viewport size synced to container dimensions
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      const nextW = Math.round(rect.width) || 800;
      const nextH = Math.round(rect.height) || 600;
      setSize((prev) =>
        prev.width === nextW && prev.height === nextH
          ? prev
          : { width: nextW, height: nextH },
      );
      const map = olMapRef.current;
      if (map) {
        map.updateSize();
        map.render();
      }
    };
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
  }, []);

  const screenToWorld = useCallback((clientX: number, clientY: number): Point2D => {
    const rect = containerRef.current?.getBoundingClientRect();
    const map = olMapRef.current;
    if (!rect || rect.width === 0 || rect.height === 0 || !map) {
      return {
        x: Number(latestCameraPropRef.current.centerX.toFixed(2)),
        y: Number(latestCameraPropRef.current.centerY.toFixed(2)),
      };
    }
    const localX = clientX - rect.left;
    const localY = clientY - rect.top;
    const coord = map.getCoordinateFromPixel([localX, localY]);
    if (!coord || !Number.isFinite(coord[0]) || !Number.isFinite(coord[1])) {
      return {
        x: Number(latestCameraPropRef.current.centerX.toFixed(2)),
        y: Number(latestCameraPropRef.current.centerY.toFixed(2)),
      };
    }
    const localPt = olCoordToLocal(coord, latestOriginRef.current);
    return {
      x: Number(localPt.x.toFixed(2)),
      y: Number(localPt.y.toFixed(2)),
    };
  }, []);

  const getCrosshairWorldPoint = useCallback((): Point2D => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) {
      return {
        x: Number(latestCameraPropRef.current.centerX.toFixed(2)),
        y: Number(latestCameraPropRef.current.centerY.toFixed(2)),
      };
    }
    return screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, [screenToWorld]);

  const hitTestElements = useCallback(
    (localX: number, localY: number):
      | { kind: 'mark'; mark: CustomVisitorMark }
      | { kind: 'node'; node: MapNode }
      | { kind: 'edge'; edge: MapEdge }
      | null => {
      const map = olMapRef.current;
      if (!map) return null;
      const origin = latestOriginRef.current;
      const restrict = latestRestrictBoundsRef.current;
      const geoActive = latestHasGeoOriginRef.current;

      const toPx = (pt: Point2D): [number, number] | null => {
        const px = map.getPixelFromCoordinate(localToOlCoord(pt, origin));
        return px && Number.isFinite(px[0]) && Number.isFinite(px[1])
          ? [px[0], px[1]]
          : null;
      };

      // 0. Check custom visitor marks (<= 20px)
      let bestMark: CustomVisitorMark | null = null;
      let bestMarkDist = 20;
      for (const mark of customMarks) {
        const s = toPx(mark);
        if (!s) continue;
        const d = Math.hypot(localX - s[0], localY - s[1]);
        if (d <= bestMarkDist) {
          bestMarkDist = d;
          bestMark = mark;
        }
      }
      if (bestMark) return { kind: 'mark', mark: bestMark };

      // 1. Check POI badges (<= 22px) & junction nodes (<= 16px)
      let bestNode: MapNode | null = null;
      let bestNodeDist = Infinity;
      for (const node of safeNodes) {
        if (node.type === 'junction' && !showJunctions) continue;
        if (node.type === 'poi' && restrict && geoActive && origin) {
          const [lat, lng] = metersToLatLng(node, origin);
          if (!isLatLngInsideBounds(lat, lng, restrict)) continue;
        }
        const s = toPx(node);
        if (!s) continue;
        const maxRadius = node.type === 'poi' ? 22 : 16;
        const d = Math.hypot(localX - s[0], localY - s[1]);
        if (d <= maxRadius && d < bestNodeDist) {
          bestNodeDist = d;
          bestNode = node;
        }
      }
      if (bestNode) return { kind: 'node', node: bestNode };

      // 2. Check all path edges within <= 16px screen radius
      let bestEdge: MapEdge | null = null;
      let bestEdgeDist = 16;
      for (const edge of safeEdges) {
        const from = nodeById.get(edge.from);
        const to = nodeById.get(edge.to);
        if (!from || !to) continue;
        const a = toPx(from);
        const b = toPx(to);
        if (!a || !b) continue;
        const d = pointToSegmentDistPx(localX, localY, a[0], a[1], b[0], b[1]);
        if (d <= bestEdgeDist) {
          bestEdgeDist = d;
          bestEdge = edge;
        }
      }
      if (bestEdge) return { kind: 'edge', edge: bestEdge };

      return null;
    },
    [customMarks, nodeById, safeEdges, safeNodes, showJunctions],
  );

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const isRotatePointer =
      e.pointerType === 'mouse' &&
      (e.button === 2 || (e.button === 0 && e.shiftKey));
    if (!isRotatePointer && e.button !== 0 && e.pointerType === 'mouse') return;
    const targetEl = e.target as HTMLElement | null;
    if (
      targetEl &&
      (targetEl.closest('[data-canvas-overlay="true"]') ||
        ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(targetEl.tagName))
    ) {
      return;
    }
    markUserInteractionStart();
    activePointersRef.current.add(e.pointerId);
    const isMulti = activePointersRef.current.size > 1;
    if (isMulti && dragState.current) {
      dragState.current.multiTouch = true;
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);

    const map = olMapRef.current;
    if (
      desireAreaActive &&
      hasGeoOrigin &&
      !isRotatePointer &&
      onDesiredBoundsDraft &&
      map
    ) {
      const rect = containerRef.current?.getBoundingClientRect();
      let anchorWorld = screenToWorld(e.clientX, e.clientY);
      if (desiredBounds && rect) {
        const localX = e.clientX - rect.left;
        const localY = e.clientY - rect.top;
        const corners: Array<{
          ptLatLng: [number, number];
          oppLatLng: [number, number];
        }> = [
          {
            ptLatLng: [desiredBounds.minLat, desiredBounds.minLng],
            oppLatLng: [desiredBounds.maxLat, desiredBounds.maxLng],
          },
          {
            ptLatLng: [desiredBounds.minLat, desiredBounds.maxLng],
            oppLatLng: [desiredBounds.maxLat, desiredBounds.minLng],
          },
          {
            ptLatLng: [desiredBounds.maxLat, desiredBounds.maxLng],
            oppLatLng: [desiredBounds.minLat, desiredBounds.minLng],
          },
          {
            ptLatLng: [desiredBounds.maxLat, desiredBounds.minLng],
            oppLatLng: [desiredBounds.minLat, desiredBounds.maxLng],
          },
        ];
        for (const c of corners) {
          const px = map.getPixelFromCoordinate(
            fromLonLat([c.ptLatLng[1], c.ptLatLng[0]]),
          );
          if (px && Math.hypot(localX - px[0], localY - px[1]) <= 22) {
            anchorWorld = originLatLng
              ? latLngToMeters(c.oppLatLng, originLatLng)
              : anchorWorld;
            break;
          }
        }
      }
      dragState.current = {
        active: true,
        pointerId: e.pointerId,
        mode: 'desireBox',
        anchorWorld,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        startCenter: [0, 0],
        startRes: 1,
        startRot: 0,
        moved: false,
        multiTouch: false,
      };
      return;
    }

    const view = map?.getView();
    const startCenter = (view?.getCenter() ?? [0, 0]) as [number, number];
    const startRes = view?.getResolution() ?? 1;
    const startRot = view?.getRotation() ?? 0;

    dragState.current = {
      active: true,
      pointerId: e.pointerId,
      mode: isRotatePointer ? 'rotate' : 'pan',
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      startCenter: [startCenter[0], startCenter[1]],
      startRes,
      startRot,
      moved: false,
      multiTouch: false,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragState.current;
    if (!d || !d.active || d.pointerId !== e.pointerId) {
      if (onCanvasHover && e.pointerType !== 'touch') {
        onCanvasHover(screenToWorld(e.clientX, e.clientY));
      }
      return;
    }
    if (d.multiTouch) return;

    d.lastX = e.clientX;
    d.lastY = e.clientY;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) >= 6) {
      d.moved = true;
      if (d.mode === 'pan') {
        latestOnUserPanStartRef.current?.();
      }
    }
    if (!d.moved) return;

    if (
      d.mode === 'desireBox' &&
      d.anchorWorld &&
      latestOriginRef.current &&
      onDesiredBoundsDraft
    ) {
      const cur = screenToWorld(e.clientX, e.clientY);
      const minX = Math.min(d.anchorWorld.x, cur.x);
      const maxX = Math.max(d.anchorWorld.x, cur.x);
      const minY = Math.min(d.anchorWorld.y, cur.y);
      const maxY = Math.max(d.anchorWorld.y, cur.y);
      if (maxX - minX >= 4 && maxY - minY >= 4) {
        const [minLat, minLng] = metersToLatLng(
          { x: minX, y: minY },
          latestOriginRef.current,
        );
        const [maxLat, maxLng] = metersToLatLng(
          { x: maxX, y: maxY },
          latestOriginRef.current,
        );
        onDesiredBoundsDraft({
          minLat: Number(minLat.toFixed(6)),
          maxLat: Number(maxLat.toFixed(6)),
          minLng: Number(minLng.toFixed(6)),
          maxLng: Number(maxLng.toFixed(6)),
        });
      }
      return;
    }

    const map = olMapRef.current;
    if (!map) return;
    const view = map.getView();

    if (d.mode === 'rotate') {
      const deltaRad = (dx * 0.45 * Math.PI) / 180;
      const nextRotRad = d.startRot + deltaRad;
      currentRotDegRef.current = ((-nextRotRad * 180) / Math.PI + 360) % 360;
      view.setRotation(nextRotRad);
      map.render();
      return;
    }

    const cosR = Math.cos(d.startRot);
    const sinR = Math.sin(d.startRot);
    const vx = dx * cosR + dy * sinR;
    const vy = -dx * sinR + dy * cosR;
    view.setCenter([
      d.startCenter[0] - vx * d.startRes,
      d.startCenter[1] + vy * d.startRes,
    ]);
    map.render();
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size === 0) {
      scheduleUserInteractionEnd();
    }
    const d = dragState.current;
    if (!d || d.pointerId !== e.pointerId) return;
    dragState.current = null;

    if (d.multiTouch) return;

    if (d.mode === 'desireBox') {
      return;
    }

    if (d.moved) {
      const map = olMapRef.current;
      if (map) {
        const view = map.getView();
        if (d.mode === 'rotate') {
          const rotRad = view.getRotation() ?? 0;
          const nextRot = ((-rotRad * 180) / Math.PI + 360) % 360;
          currentRotDegRef.current = nextRot;
          latestOnRotationChangeRef.current?.(Number(nextRot.toFixed(1)));
          return;
        }
        commitViewCameraToParent();
      }
      return;
    }

    if (d.mode === 'rotate') return;

    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const localX = e.clientX - rect.left;
    const localY = e.clientY - rect.top;

    if (preferElementHitTest) {
      const hit = hitTestElements(localX, localY);
      if (hit?.kind === 'mark' && onCustomMarkTap) {
        onCustomMarkTap(hit.mark);
        return;
      }
      if (hit?.kind === 'node' && onNodeTap) {
        onNodeTap(hit.node);
        return;
      }
      if (hit?.kind === 'edge' && onEdgeTap) {
        onEdgeTap(hit.edge);
        return;
      }
    }

    const crosshairWorld = screenToWorld(
      rect.left + rect.width / 2,
      rect.top + rect.height / 2,
    );
    onCanvasTap?.(screenToWorld(e.clientX, e.clientY), crosshairWorld);
  };

  const handlePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size === 0) {
      scheduleUserInteractionEnd();
    }
    if (dragState.current?.pointerId === e.pointerId) {
      dragState.current = null;
    }
  };

  const applyZoomMultiplier = useCallback(
    (multiplier: number) => {
      const map = olMapRef.current;
      if (!map) return;
      const view = map.getView();
      const curRes = view.getResolution() || 1;
      const minRes = getMinAllowedResolution();
      const maxRes = getMaxAllowedResolution();
      const targetRes = Math.max(minRes, Math.min(maxRes, curRes / multiplier));
      view.setResolution(targetRes);
      map.render();

      if (wheelCommitRafRef.current !== null) return;
      wheelCommitRafRef.current = window.requestAnimationFrame(() => {
        wheelCommitRafRef.current = null;
        commitViewCameraToParent();
      });
    },
    [commitViewCameraToParent, getMaxAllowedResolution, getMinAllowedResolution],
  );

  // Attach native non-passive wheel & touch listeners so preventDefault never warns
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onNativeWheel = (e: WheelEvent) => {
      e.preventDefault();
      applyZoomMultiplier(e.deltaY < 0 ? 1.15 : 1 / 1.15);
    };

    const onNativeTouchStart = (e: TouchEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl &&
        (targetEl.closest('[data-canvas-overlay="true"]') ||
          ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(targetEl.tagName))
      ) {
        return;
      }
      markUserInteractionStart();
      if (e.touches.length === 2) {
        const map = olMapRef.current;
        if (!map) return;
        latestOnUserPanStartRef.current?.();
        if (dragState.current) {
          dragState.current.multiTouch = true;
        }
        const rect = el.getBoundingClientRect();
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const startDist = Math.max(
          1,
          Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
        );
        const startAngle = Math.atan2(
          t2.clientY - t1.clientY,
          t2.clientX - t1.clientX,
        );
        const view = map.getView();
        const startCenter = (view.getCenter() ?? [0, 0]) as [number, number];
        const startRes = view.getResolution() ?? 1;
        const startRot = view.getRotation() ?? 0;
        const viewW = rect.width || 800;
        const viewH = rect.height || 600;
        const m0x = (t1.clientX + t2.clientX) / 2 - rect.left - viewW / 2;
        const m0y = (t1.clientY + t2.clientY) / 2 - rect.top - viewH / 2;
        const cos0 = Math.cos(startRot);
        const sin0 = Math.sin(startRot);
        const dx0 = m0x * cos0 + m0y * sin0;
        const dy0 = -m0x * sin0 + m0y * cos0;

        pinchStateRef.current = {
          startDist,
          startAngle,
          anchorWorld: [
            startCenter[0] + dx0 * startRes,
            startCenter[1] - dy0 * startRes,
          ],
          startRes,
          startRot,
          rectLeft: rect.left,
          rectTop: rect.top,
          viewW,
          viewH,
          twistEngaged: false,
        };
      }
    };

    const onNativeTouchMove = (e: TouchEvent) => {
      const targetEl = e.target as HTMLElement | null;
      if (
        targetEl &&
        (targetEl.closest('[data-canvas-overlay="true"]') ||
          ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(targetEl.tagName))
      ) {
        return;
      }
      e.preventDefault();
      if (e.touches.length === 2 && pinchStateRef.current) {
        const map = olMapRef.current;
        if (!map) return;
        const t1 = e.touches[0];
        const t2 = e.touches[1];
        const dist = Math.max(
          1,
          Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
        );
        const angle = Math.atan2(
          t2.clientY - t1.clientY,
          t2.clientX - t1.clientX,
        );
        const midX = (t1.clientX + t2.clientX) / 2;
        const midY = (t1.clientY + t2.clientY) / 2;
        const pinch = pinchStateRef.current;

        let deltaRad = angle - pinch.startAngle;
        while (deltaRad > Math.PI) deltaRad -= 2 * Math.PI;
        while (deltaRad < -Math.PI) deltaRad += 2 * Math.PI;
        if (!pinch.twistEngaged && Math.abs(deltaRad) >= (5 * Math.PI) / 180) {
          pinch.twistEngaged = true;
        }
        const targetRot = pinch.twistEngaged
          ? pinch.startRot + deltaRad
          : pinch.startRot;

        const minRes = getMinAllowedResolution();
        const maxRes = getMaxAllowedResolution();
        const targetRes = Math.max(
          minRes,
          Math.min(maxRes, pinch.startRes * (pinch.startDist / dist)),
        );

        const mNowX = midX - pinch.rectLeft - pinch.viewW / 2;
        const mNowY = midY - pinch.rectTop - pinch.viewH / 2;
        const cosN = Math.cos(targetRot);
        const sinN = Math.sin(targetRot);
        const dxN = mNowX * cosN + mNowY * sinN;
        const dyN = -mNowX * sinN + mNowY * cosN;
        const targetCenter: [number, number] = [
          pinch.anchorWorld[0] - dxN * targetRes,
          pinch.anchorWorld[1] + dyN * targetRes,
        ];

        const view = map.getView();
        view.setRotation(targetRot);
        view.setResolution(targetRes);
        view.setCenter(targetCenter);
        if (pinch.twistEngaged) {
          currentRotDegRef.current =
            ((-targetRot * 180) / Math.PI + 360) % 360;
        }
        map.render();
      }
    };

    const onNativeTouchEnd = (e: TouchEvent) => {
      if (e.touches.length < 2 && pinchStateRef.current) {
        const hadTwist = pinchStateRef.current.twistEngaged;
        pinchStateRef.current = null;

        const map = olMapRef.current;
        if (map) {
          const view = map.getView();
          if (hadTwist) {
            const rotRad = view.getRotation() ?? 0;
            const nextRot = ((-rotRad * 180) / Math.PI + 360) % 360;
            currentRotDegRef.current = nextRot;
            latestOnRotationChangeRef.current?.(Number(nextRot.toFixed(1)));
          }
          commitViewCameraToParent();
        }
      }
      if (e.touches.length === 0) {
        scheduleUserInteractionEnd();
      }
    };

    el.addEventListener('wheel', onNativeWheel, { passive: false });
    el.addEventListener('touchstart', onNativeTouchStart, { passive: true });
    el.addEventListener('touchmove', onNativeTouchMove, { passive: false });
    el.addEventListener('touchend', onNativeTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onNativeTouchEnd, { passive: true });

    return () => {
      el.removeEventListener('wheel', onNativeWheel);
      el.removeEventListener('touchstart', onNativeTouchStart);
      el.removeEventListener('touchmove', onNativeTouchMove);
      el.removeEventListener('touchend', onNativeTouchEnd);
      el.removeEventListener('touchcancel', onNativeTouchEnd);
    };
  }, [
    applyZoomMultiplier,
    commitViewCameraToParent,
    getMaxAllowedResolution,
    getMinAllowedResolution,
    markUserInteractionStart,
    scheduleUserInteractionEnd,
  ]);

  const crosshairStroke =
    crosshairAccent === 'vermilion'
      ? '#0D9488'
      : crosshairAccent === 'blue'
        ? '#0055FF'
        : '#0F172A';

  return (
    <div
      ref={containerRef}
      style={{ touchAction: 'none' }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onPointerLeave={() => onCanvasHover?.(null)}
      onContextMenu={(e) => e.preventDefault()}
      className={`relative w-full h-full overflow-hidden select-none touch-none ${
        !hasGeoOrigin
          ? 'bg-[#F4F7FA]'
          : basemapMode === 'satellite'
            ? 'bg-[#0F172A]'
            : 'bg-[#F4F7FA]'
      }`}
    >
      {/* Single OpenLayers Map Viewport (TileLayers + 5 Native VectorLayers) */}
      <div
        ref={olContainerRef}
        aria-hidden="true"
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
        className="pointer-events-none"
      />

      {/* Interactive Floating Inline Edit & Delete Cards in Studio */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {selectedNodeId &&
          (onInlineEditPoi || onInlineDeletePoi) &&
          (() => {
            const selectedPoi = poiNodes.find((p) => p.id === selectedNodeId);
            if (!selectedPoi) return null;
            const isEditing = editingPoiId === selectedPoi.id;

            return (
              <div
                ref={selectedPoiCardRef}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                style={{ display: 'none' }}
                className="pointer-events-auto absolute z-30 bg-[#FFFFFF] border border-slate-200 rounded-lg shadow-none md:shadow-[0_6px_20px_rgba(15,23,42,0.12)] p-2 min-w-[224px] max-w-[264px]"
              >
                {!isEditing ? (
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center justify-center w-6 h-6 bg-[#E8EEF5] rounded shrink-0">
                      <TransitSymbol
                        category={selectedPoi.category}
                        customIcon={selectedPoi.customIcon}
                        size={14}
                      />
                    </span>
                    <span className="text-xs font-bold text-[#0F172A] truncate flex-1">
                      {selectedPoi.label}
                    </span>
                    {onInlineEditPoi && (
                      <button
                        type="button"
                        aria-label="Edit pin"
                        title="Edit pin label & symbol"
                        onClick={() => {
                          setDraftPoiLabel(selectedPoi.label);
                          setEditingPoiId(selectedPoi.id);
                        }}
                        className="w-7 h-7 inline-flex items-center justify-center bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0] rounded shrink-0 cursor-pointer transition-all duration-150 ease-out"
                      >
                        <EditPencilIcon size={14} />
                      </button>
                    )}
                    {onInlineDeletePoi && (
                      <button
                        type="button"
                        aria-label="Delete pin"
                        title="Delete pin"
                        onClick={() => onInlineDeletePoi(selectedPoi.id)}
                        className="w-7 h-7 inline-flex items-center justify-center bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A] rounded shrink-0 cursor-pointer transition-all duration-150 ease-out"
                      >
                        <TrashIcon size={14} />
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const trimmed = draftPoiLabel.trim();
                        if (trimmed && onInlineEditPoi) {
                          onInlineEditPoi(selectedPoi.id, { label: trimmed });
                        }
                        setEditingPoiId(null);
                      }}
                      className="flex items-center gap-1.5"
                    >
                      <input
                        type="text"
                        autoFocus
                        value={draftPoiLabel}
                        onChange={(e) => setDraftPoiLabel(e.target.value)}
                        aria-label="Pin label"
                        className="flex-1 min-w-0 bg-[#F4F7FA] border border-slate-300 rounded px-2 py-1 text-xs font-semibold text-[#0F172A] focus:outline-none focus:border-[#0055FF]"
                      />
                      <button
                        type="submit"
                        className="px-2.5 py-1 bg-[#0055FF] hover:bg-[#0044CC] text-white rounded text-[11px] font-semibold cursor-pointer"
                      >
                        Save
                      </button>
                    </form>

                    <div
                      onWheel={(e) => {
                        if (e.deltaY !== 0) {
                          e.currentTarget.scrollLeft += e.deltaY;
                        }
                      }}
                      onTouchStart={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      className="flex flex-row flex-nowrap items-center gap-2 overflow-x-auto max-w-[290px] sm:max-w-[360px] p-2 rounded-2xl bg-white/95 backdrop-blur-md border border-slate-200/80 shadow-lg"
                    >
                      <button
                        type="button"
                        title="Custom"
                        aria-label="Custom"
                        onClick={() =>
                          onInlineEditPoi?.(selectedPoi.id, { category: 'Custom' })
                        }
                        className={`shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl transition-all duration-150 ease-out cursor-pointer ${
                          selectedPoi.category === 'Custom'
                            ? 'bg-[#0055FF] text-white'
                            : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
                        }`}
                      >
                        <TransitSymbol
                          category="Custom"
                          customIcon={selectedPoi.customIcon}
                          size={18}
                        />
                      </button>
                      {SYMBOL_LIBRARY_META.map(({ category: cat }) => {
                        const active = selectedPoi.category === cat;
                        return (
                          <button
                            key={cat}
                            type="button"
                            title={cat}
                            aria-label={cat}
                            onClick={() =>
                              onInlineEditPoi?.(selectedPoi.id, {
                                category: cat,
                                customIcon: undefined,
                              })
                            }
                            className={`shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl transition-all duration-150 ease-out cursor-pointer ${
                              active
                                ? 'bg-[#0F172A] text-white'
                                : 'bg-[#E8EEF5] text-[#0F172A] hover:bg-[#DCE5F0]'
                            }`}
                          >
                            <TransitSymbol category={cat} size={18} />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}

        {selectedNodeId &&
          onInlineDeletePoi &&
          (() => {
            const selectedJunction = junctionNodes.find(
              (n) => n.id === selectedNodeId,
            );
            if (!selectedJunction) return null;
            return (
              <div
                ref={selectedJunctionCardRef}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                style={{ display: 'none' }}
                className="pointer-events-auto absolute z-30 bg-[#FFFFFF] border border-slate-200 rounded-lg shadow-none md:shadow-[0_6px_20px_rgba(15,23,42,0.12)] px-2.5 py-1.5 flex items-center gap-2.5"
              >
                <span className="font-mono-tech text-[11px] font-semibold text-[#0F172A] whitespace-nowrap">
                  Node · {selectedJunction.x.toFixed(0)}m, {selectedJunction.y.toFixed(0)}m
                </span>
                <button
                  type="button"
                  aria-label="Delete path node"
                  title="Delete node and connected paths"
                  onClick={() => onInlineDeletePoi(selectedJunction.id)}
                  className="inline-flex items-center gap-1 px-2 py-1 bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A] rounded text-[11px] font-semibold shrink-0 cursor-pointer transition-all duration-150 ease-out"
                >
                  <TrashIcon size={13} />
                  <span>Delete</span>
                </button>
              </div>
            );
          })()}

        {selectedEdgeId &&
          onInlineDeleteEdge &&
          (() => {
            const selectedEdge = payload.edges.find(
              (e) => e.id === selectedEdgeId,
            );
            if (!selectedEdge) return null;
            return (
              <div
                ref={selectedEdgeCardRef}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                style={{ display: 'none' }}
                className="pointer-events-auto absolute z-30 bg-[#FFFFFF] border border-slate-200 rounded-lg shadow-none md:shadow-[0_6px_20px_rgba(15,23,42,0.12)] px-2.5 py-1.5 flex items-center gap-2.5"
              >
                <span className="font-mono-tech text-[11px] font-semibold text-[#0F172A] whitespace-nowrap">
                  {selectedEdge.distance.toFixed(1)}m
                </span>
                <button
                  type="button"
                  aria-label="Delete path segment"
                  title="Delete path segment"
                  onClick={() => onInlineDeleteEdge(selectedEdge.id)}
                  className="inline-flex items-center gap-1 px-2 py-1 bg-[#E8EEF5] text-[#334155] hover:bg-[#DCE5F0] hover:text-[#0F172A] rounded text-[11px] font-semibold shrink-0 cursor-pointer transition-all duration-150 ease-out"
                >
                  <TrashIcon size={13} />
                  <span>Delete Path</span>
                </button>
              </div>
            );
          })()}
      </div>

      {/* Fixed Center Crosshair strictly centered at (rect.width / 2, rect.height / 2) */}
      {showCenterCrosshair && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <svg width={36} height={36} viewBox="0 0 36 36" fill="none">
            <circle cx={18} cy={18} r={11} stroke={crosshairStroke} strokeWidth={1.5} />
            <path
              d="M18 2v9M18 25v9M2 18h9M25 18h9"
              stroke={crosshairStroke}
              strokeWidth={1.8}
            />
          </svg>
        </div>
      )}

      {/* Optional Empty Canvas Floating Card */}
      {emptyOverlay && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-4">
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto"
          >
            {emptyOverlay}
          </div>
        </div>
      )}

      {/* Bottom-Center Crosshair Action Slot (clears bottom-left scale ruler on mobile) */}
      {centerBottomControls && (
        <div className="pointer-events-none absolute bottom-11 sm:bottom-5 left-1/2 -translate-x-1/2 z-30">
          <div
            data-canvas-overlay="true"
            onPointerDown={(e) => {
              e.stopPropagation();
            }}
            onPointerUp={(e) => {
              e.stopPropagation();
            }}
            onClick={(e) => e.stopPropagation()}
            className="pointer-events-auto"
          >
            {centerBottomControls(getCrosshairWorldPoint)}
          </div>
        </div>
      )}

      {/* Edge Depth Inset Shadow Overlay */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-10 transition-shadow duration-200 ${
          basemapMode === 'satellite'
            ? 'shadow-[inset_0_14px_24px_-4px_rgba(2,6,23,0.52),inset_0_-6px_12px_rgba(2,6,23,0.16)]'
            : 'shadow-[inset_0_0_24px_rgba(15,23,42,0.10)]'
        }`}
      />

      {/* Bottom-Left Floating Controls + Live OpenLayers Metric Scale Bar & Compass */}
      <div className="pointer-events-none absolute bottom-3 left-3 z-20 flex flex-col items-start gap-2">
        {leftFloatingControls && (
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
            className="pointer-events-auto"
          >
            {leftFloatingControls}
          </div>
        )}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto flex items-center gap-2 text-[#0F172A]"
        >
          <div className="bg-white/95 backdrop-blur-md text-[#0F172A] border border-slate-200/90 shadow-[0_2px_8px_rgba(15,23,42,0.14)] px-2.5 py-1 rounded-lg flex flex-col items-start">
            <span
              ref={scaleLabelRef}
              className="font-mono-tech text-[10px] font-bold leading-none mb-1"
            >
              25m
            </span>
            <div
              ref={scaleBarRef}
              style={{ width: '64px' }}
              className="h-1.5 border-b-[1.5px] border-x-[1.5px] border-[#0F172A]"
            />
          </div>
          <button
            type="button"
            title="Reset map orientation"
            aria-label="Reset map orientation"
            onClick={(e) => {
              e.stopPropagation();
              if (latestOnResetRotationRef.current) {
                latestOnResetRotationRef.current();
              } else {
                latestOnRotationChangeRef.current?.(0);
              }
            }}
            className="font-mono-tech text-[11px] font-bold leading-none bg-white/95 backdrop-blur-md text-[#0F172A] border border-slate-200/90 shadow-[0_2px_8px_rgba(15,23,42,0.14)] px-2.5 py-1 rounded-lg hover:bg-[#E8EEF5] inline-flex items-center gap-0.5 cursor-pointer transition-colors"
          >
            <span>N</span>
            <span
              ref={compassArrowRef}
              style={{
                display: 'inline-block',
                transform: `rotate(${-rotationDeg}deg)`,
              }}
            >
              ↑
            </span>
          </button>
        </div>
      </div>

      {/* Right-Side Floating Controls + Basemap Toggle + Zoom Pills */}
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
        className="pointer-events-auto absolute right-3 top-3 md:top-auto md:bottom-3 z-20 flex flex-col items-end gap-2"
      >
        {rightFloatingControls}

        {hasGeoOrigin && (
          <button
            type="button"
            title={
              basemapMode === 'street'
                ? 'Switch to Satellite View'
                : 'Switch to Street View'
            }
            aria-label={
              basemapMode === 'street'
                ? 'Switch to Satellite View'
                : 'Switch to Street View'
            }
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
              setBasemapMode((m) => (m === 'street' ? 'satellite' : 'street'));
            }}
            className={`w-10 h-10 inline-flex items-center justify-center rounded-xl transition-colors cursor-pointer ${
              basemapMode === 'satellite'
                ? 'bg-white/95 text-[#0055FF] ring-2 ring-[#0055FF] border border-slate-300/80 shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
                : 'bg-white/95 text-[#0F172A] border border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)] hover:bg-[#E8EEF5]'
            }`}
          >
            {basemapMode === 'street' ? (
              <svg
                width={18}
                height={18}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.85}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M3.6 9h16.8M3.6 15h16.8" />
                <path d="M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
              </svg>
            ) : (
              <svg
                width={18}
                height={18}
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.85}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polygon points="3 6 9 3 15 6 21 3 21 18 15 21 9 18 3 21" />
                <line x1="9" y1="3" x2="9" y2="18" />
                <line x1="15" y1="6" x2="15" y2="21" />
              </svg>
            )}
          </button>
        )}

        <div
          className={`flex flex-col rounded-lg bg-[#FFFFFF] text-[#0F172A] overflow-hidden ${
            basemapMode === 'satellite'
              ? 'border border-slate-300/80 shadow-[0_6px_20px_rgba(2,6,23,0.28)]'
              : 'border border-slate-200/90 shadow-[0_6px_20px_rgba(15,23,42,0.08)]'
          }`}
        >
          <button
            type="button"
            title="Zoom in"
            aria-label="Zoom in"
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
              applyZoomMultiplier(1.25);
            }}
            className="w-10 h-10 flex items-center justify-center font-mono-tech text-base font-bold border-b border-slate-200/80 hover:bg-[#E8EEF5] transition-colors duration-150 cursor-pointer"
          >
            +
          </button>
          <button
            type="button"
            title="Zoom out"
            aria-label="Zoom out"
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
              applyZoomMultiplier(1 / 1.25);
            }}
            className="w-10 h-10 flex items-center justify-center font-mono-tech text-base font-bold hover:bg-[#E8EEF5] transition-colors duration-150 cursor-pointer"
          >
            −
          </button>
        </div>
      </div>
    </div>
  );
}
