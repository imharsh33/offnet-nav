import type {
  LatLngTuple,
  MapBuilding,
  MapEdge,
  MapNode,
  MapPayload,
  Point2D,
} from '../types/map';
import {
  buildNodeLookup,
  distanceMeters,
  latLngToMeters,
  nearestEdgeProjection,
  projectPointOnSegment,
} from './graphCompiler';

export const GPS_HANDSHAKE_TIMEOUT_MS = 3000;
export const GPS_COG_SPEED_THRESHOLD_MPS = 1.2;
export const GPS_HEADING_MIN_SPEED_MPS = 0.5;
export const GPS_SMOOTHING_ALPHA = 0.35;
export const MAX_GPS_ACCURACY_METERS = 25;
export const MAX_WALK_SPEED_MPS = 6;
export const ROUTE_SNAP_ENGAGE_METERS = 6.0;
export const PATH_SNAP_ENGAGE_METERS = 3.5;
export const PATH_SNAP_RELEASE_METERS = 6.5;
export const INDOOR_ACCURACY_THRESHOLD_METERS = 30;
export const DISPLACEMENT_MIN_METERS = 2.0;
export const HEADING_MOVE_SPEED_MPS = 0.7;
export const MAX_HEADING_RATE_DEG_PER_SEC = 150;

export type SensorPermissionStatus = 'granted' | 'denied' | 'unsupported';
export type HeadingSource = 'gps-cog' | 'compass' | 'static';
export type SensorMode = 'fusion' | 'gps-only' | 'static';

export interface InitialGpsFixResult {
  ok: boolean;
  position?: Point2D;
  latLng?: LatLngTuple;
  accuracyMeters?: number;
  reason?: string;
}

export interface HeadingFusionInput {
  compassHeadingDeg: number | null;
  gpsCourseDeg: number | null;
  speedMps: number | null;
  northOffsetDeg?: number;
}

export interface HeadingFusionOutput {
  headingDeg: number;
  source: HeadingSource;
}

export interface StepDetectionResult {
  detected: boolean;
  stepLengthMeters: number;
}

export interface PositioningState {
  position: Point2D | null;
  snapped: boolean;
  indoorBypassed: boolean;
  headingDeg: number;
  headingSource: HeadingSource;
  speedMps: number;
  accuracyMeters: number | null;
  stepCount: number;
  sensorMode: SensorMode;
  positionSource: 'gps' | 'pdr' | 'manual' | 'none';
}

export function normalizeCompassDeg(deg: number): number {
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

/**
 * Heading fusion: overrides raw magnetometer compass with GPS Course-Over-Ground
 * whenever walking speed > 1.2 m/s to prevent steel stage/speaker magnetic spin.
 */
export function fuseHeading(input: HeadingFusionInput): HeadingFusionOutput {
  const offset = input.northOffsetDeg ?? 0;

  if (
    input.speedMps !== null &&
    Number.isFinite(input.speedMps) &&
    input.speedMps > GPS_COG_SPEED_THRESHOLD_MPS &&
    input.gpsCourseDeg !== null &&
    Number.isFinite(input.gpsCourseDeg)
  ) {
    return {
      headingDeg: normalizeCompassDeg(input.gpsCourseDeg + offset),
      source: 'gps-cog',
    };
  }

  if (input.compassHeadingDeg !== null && Number.isFinite(input.compassHeadingDeg)) {
    return {
      headingDeg: normalizeCompassDeg(input.compassHeadingDeg + offset),
      source: 'compass',
    };
  }

  if (
    input.gpsCourseDeg !== null &&
    Number.isFinite(input.gpsCourseDeg) &&
    input.speedMps !== null &&
    Number.isFinite(input.speedMps) &&
    input.speedMps >= GPS_HEADING_MIN_SPEED_MPS
  ) {
    return {
      headingDeg: normalizeCompassDeg(input.gpsCourseDeg + offset),
      source: 'gps-cog',
    };
  }

  return { headingDeg: 0, source: 'static' };
}

export function advancePositionByStep(
  pos: Point2D,
  stepLengthMeters: number,
  headingDeg: number,
): Point2D {
  const rad = (normalizeCompassDeg(headingDeg) * Math.PI) / 180;
  return {
    x: Number((pos.x + stepLengthMeters * Math.sin(rad)).toFixed(3)),
    y: Number((pos.y + stepLengthMeters * Math.cos(rad)).toFixed(3)),
  };
}

/**
 * Corridor path-snapping onto nearest open (closed === false) edge.
 */
export function snapToWalkableCorridor(
  point: Point2D,
  payload: MapPayload,
  maxSnapMeters = 12,
): { point: Point2D; snapped: boolean } {
  if (payload.edges.length === 0) {
    return { point, snapped: false };
  }
  const nodeLookup = buildNodeLookup(payload.nodes);
  const proj = nearestEdgeProjection(point, payload.edges, nodeLookup, maxSnapMeters, false);
  if (!proj) return { point, snapped: false };
  return {
    point: {
      x: Number(proj.point.x.toFixed(2)),
      y: Number(proj.point.y.toFixed(2)),
    },
    snapped: true,
  };
}

/**
 * Ray-casting check: returns true if (x, y) falls inside any building polygon.
 */
export function isPointInsideBuilding(
  x: number,
  y: number,
  buildings: readonly MapBuilding[],
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Array.isArray(buildings)) {
    return false;
  }
  for (const b of buildings) {
    const pts = b?.points;
    if (!Array.isArray(pts) || pts.length < 3) continue;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i].x;
      const yi = pts[i].y;
      const xj = pts[j].x;
      const yj = pts[j].y;
      if (
        !Number.isFinite(xi) ||
        !Number.isFinite(yi) ||
        !Number.isFinite(xj) ||
        !Number.isFinite(yj)
      ) {
        continue;
      }
      const intersect =
        (yi > y) !== (yj > y) &&
        x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    if (inside) return true;
  }
  return false;
}

/**
 * Finds the closest walkable road/footway/gate node located strictly outside all building polygons.
 */
export function findNearestOutdoorNode(
  x: number,
  y: number,
  nodes: readonly MapNode[],
  buildings: readonly MapBuilding[],
  edges?: readonly MapEdge[],
): MapNode | null {
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Array.isArray(nodes)) {
    return null;
  }

  const walkableIds = new Set<string>();
  if (Array.isArray(edges)) {
    for (const edge of edges) {
      if (!edge || edge.closed) continue;
      walkableIds.add(edge.from);
      walkableIds.add(edge.to);
    }
  }

  let bestConnected: MapNode | null = null;
  let bestConnectedDistSq = Infinity;
  let bestAnyOutdoor: MapNode | null = null;
  let bestAnyDistSq = Infinity;

  for (const node of nodes) {
    if (!node || !Number.isFinite(node.x) || !Number.isFinite(node.y)) continue;
    const isWalkableKind =
      node.type === 'junction' || (node.type === 'poi' && node.category === 'Gate');
    if (!isWalkableKind) continue;
    if (isPointInsideBuilding(node.x, node.y, buildings)) continue;

    const dx = node.x - x;
    const dy = node.y - y;
    const distSq = dx * dx + dy * dy;

    if (walkableIds.size > 0 && walkableIds.has(node.id) && distSq < bestConnectedDistSq) {
      bestConnectedDistSq = distSq;
      bestConnected = node;
    }
    if (distSq < bestAnyDistSq) {
      bestAnyDistSq = distSq;
      bestAnyOutdoor = node;
    }
  }

  return bestConnected ?? bestAnyOutdoor;
}

/**
 * Resolves live (x, y) against indoor bypass rules:
 * inside any building polygon OR accuracy > 30m -> snap to nearest outdoor walkable node.
 */
export function resolveOutdoorAnchoredPosition(
  rawPoint: Point2D,
  accuracyMeters: number | null,
  payload: MapPayload,
): { point: Point2D; snapped: boolean; indoorBypassed: boolean } {
  const inside = isPointInsideBuilding(rawPoint.x, rawPoint.y, payload.buildings ?? []);
  const lowAccuracy =
    typeof accuracyMeters === 'number' &&
    Number.isFinite(accuracyMeters) &&
    accuracyMeters > INDOOR_ACCURACY_THRESHOLD_METERS;

  if (inside || lowAccuracy) {
    const outdoorNode = findNearestOutdoorNode(
      rawPoint.x,
      rawPoint.y,
      payload.nodes ?? [],
      payload.buildings ?? [],
      payload.edges ?? [],
    );
    if (outdoorNode) {
      return {
        point: { x: outdoorNode.x, y: outdoorNode.y },
        snapped: true,
        indoorBypassed: true,
      };
    }
    const fallbackCorridor = snapToWalkableCorridor(rawPoint, payload, 15);
    return {
      point: fallbackCorridor.point,
      snapped: fallbackCorridor.snapped,
      indoorBypassed: inside,
    };
  }

  const corridor = snapToWalkableCorridor(rawPoint, payload, 15);
  return {
    point: corridor.point,
    snapped: corridor.snapped,
    indoorBypassed: false,
  };
}

/**
 * Weinberg accelerometer step-peak detector:
 * stride = K * (a_max - a_min)^(1/4)
 */
export class WeinbergStepDetector {
  private readonly k: number;
  private readonly minPeakToValley: number;
  private readonly refractoryMs: number;

  private baselineMag: number | null = null;
  private prevFiltered = 0;
  private cycleMax = 0;
  private cycleMin = 0;
  private seenPeak = false;
  private lastStepMs = -Infinity;

  constructor(options?: { k?: number; minPeakToValley?: number; refractoryMs?: number }) {
    this.k = options?.k ?? 0.48;
    this.minPeakToValley = options?.minPeakToValley ?? 1.25;
    this.refractoryMs = options?.refractoryMs ?? 300;
  }

  reset(): void {
    this.baselineMag = null;
    this.prevFiltered = 0;
    this.cycleMax = 0;
    this.cycleMin = 0;
    this.seenPeak = false;
    this.lastStepMs = -Infinity;
  }

  processSample(
    ax: number,
    ay: number,
    az: number,
    timestampMs: number,
  ): StepDetectionResult {
    const rawMag = Math.hypot(ax, ay, az);
    if (!Number.isFinite(rawMag)) {
      return { detected: false, stepLengthMeters: 0 };
    }

    if (this.baselineMag === null) {
      this.baselineMag = rawMag;
      return { detected: false, stepLengthMeters: 0 };
    }

    // Slow EMA removes static gravity offset whether input includes gravity or not
    this.baselineMag = 0.88 * this.baselineMag + 0.12 * rawMag;
    const filtered = rawMag - this.baselineMag;

    if (filtered > this.cycleMax) {
      this.cycleMax = filtered;
    }
    if (filtered < this.cycleMin) {
      this.cycleMin = filtered;
    }

    // Detect positive peak onset before crossing downward toward valley
    if (!this.seenPeak && this.cycleMax > 0.65 && filtered < this.prevFiltered) {
      this.seenPeak = true;
    }

    let result: StepDetectionResult = { detected: false, stepLengthMeters: 0 };

    // Complete step once valley forms after peak and refractory period elapsed
    if (
      this.seenPeak &&
      filtered < -0.35 &&
      filtered > this.prevFiltered &&
      timestampMs - this.lastStepMs >= this.refractoryMs
    ) {
      const span = this.cycleMax - this.cycleMin;
      if (span >= this.minPeakToValley) {
        const rawStride = this.k * Math.pow(span, 0.25);
        const stepLengthMeters = Number(
          Math.max(0.35, Math.min(1.15, rawStride)).toFixed(2),
        );
        this.lastStepMs = timestampMs;
        result = { detected: true, stepLengthMeters };
      }
      this.cycleMax = Math.max(0, filtered);
      this.cycleMin = Math.min(0, filtered);
      this.seenPeak = false;
    }

    // Prevent stale uncompleted peak from getting stuck
    if (timestampMs - this.lastStepMs > 1800 && this.seenPeak && Math.abs(filtered) < 0.2) {
      this.cycleMax = 0;
      this.cycleMin = 0;
      this.seenPeak = false;
    }

    this.prevFiltered = filtered;
    return result;
  }
}

export function computeAdaptiveGpsAlpha(accuracyMeters: number | null): number {
  if (
    typeof accuracyMeters !== 'number' ||
    !Number.isFinite(accuracyMeters) ||
    accuracyMeters <= 0
  ) {
    return GPS_SMOOTHING_ALPHA;
  }
  return Math.max(0.15, Math.min(0.45, 5 / Math.max(accuracyMeters, 5)));
}

export interface PolylineProjection {
  point: Point2D;
  distance: number;
  segmentIndex: number;
  t: number;
  forwardBearingDeg: number | null;
}

/**
 * Orthogonal projection onto a route/path polyline with directed forward bearing
 * aimed toward the next forward waypoint along the polyline.
 */
export function projectPointOnPolyline(
  point: Point2D,
  polyline: Point2D[],
): PolylineProjection | null {
  if (polyline.length < 2) return null;
  let best: PolylineProjection | null = null;
  for (let i = 0; i < polyline.length - 1; i++) {
    const proj = projectPointOnSegment(point, polyline[i], polyline[i + 1]);
    if (!best || proj.distance < best.distance) {
      let forwardBearingDeg: number | null = null;
      for (let j = i + 1; j < polyline.length; j++) {
        const dx = polyline[j].x - proj.point.x;
        const dy = polyline[j].y - proj.point.y;
        if (Math.hypot(dx, dy) >= 0.3) {
          forwardBearingDeg = normalizeCompassDeg((Math.atan2(dx, dy) * 180) / Math.PI);
          break;
        }
      }
      best = {
        point: proj.point,
        distance: proj.distance,
        segmentIndex: i,
        t: proj.t,
        forwardBearingDeg,
      };
    }
  }
  return best;
}

/**
 * Rate-limited shortest-arc angular smoothing capped at `maxDegPerSec` (default 150°/sec).
 */
export function stepHeadingToward(
  currentDeg: number,
  targetDeg: number,
  dtMs: number,
  maxDegPerSec = MAX_HEADING_RATE_DEG_PER_SEC,
): number {
  const cur = normalizeCompassDeg(currentDeg);
  const target = normalizeCompassDeg(targetDeg);
  const diff = ((target - cur + 540) % 360) - 180;
  const maxStep = Math.max(0, (maxDegPerSec * Math.max(0, dtMs)) / 1000);
  if (Math.abs(diff) <= maxStep) {
    return target;
  }
  return normalizeCompassDeg(cur + Math.sign(diff) * maxStep);
}

export function extractCompassHeadingDeg(event: DeviceOrientationEvent): number | null {
  const iosHeading = (event as DeviceOrientationEvent & { webkitCompassHeading?: number })
    .webkitCompassHeading;
  if (typeof iosHeading === 'number' && Number.isFinite(iosHeading)) {
    return normalizeCompassDeg(iosHeading);
  }
  if (typeof event.alpha === 'number' && Number.isFinite(event.alpha)) {
    const screenAngle =
      typeof window !== 'undefined' && typeof window.screen?.orientation?.angle === 'number'
        ? window.screen.orientation.angle
        : 0;
    return normalizeCompassDeg(360 - event.alpha + screenAngle);
  }
  return null;
}

/**
 * Safely triggers iOS Safari DeviceMotionEvent.requestPermission() on user gesture.
 * Never throws; returns 'denied' or 'unsupported' so caller falls back to Static Route Mode.
 */
export async function requestMotionAndOrientationPermission(): Promise<SensorPermissionStatus> {
  if (typeof window === 'undefined') return 'unsupported';

  const motionCtor = (
    window as unknown as {
      DeviceMotionEvent?: { requestPermission?: () => Promise<'granted' | 'denied'> };
    }
  ).DeviceMotionEvent;

  const orientationCtor = (
    window as unknown as {
      DeviceOrientationEvent?: { requestPermission?: () => Promise<'granted' | 'denied'> };
    }
  ).DeviceOrientationEvent;

  try {
    if (motionCtor && typeof motionCtor.requestPermission === 'function') {
      const motionRes = await motionCtor.requestPermission();
      if (motionRes !== 'granted') return 'denied';
    }
    if (orientationCtor && typeof orientationCtor.requestPermission === 'function') {
      const orientRes = await orientationCtor.requestPermission();
      if (orientRes !== 'granted') return 'denied';
    }
    if (!('DeviceMotionEvent' in window) && !('DeviceOrientationEvent' in window)) {
      return 'unsupported';
    }
    return 'granted';
  } catch {
    return 'denied';
  }
}

/**
 * Fast non-blocking initial GPS handshake (1.5s high-accuracy grace, then immediate
 * cached/network Wi-Fi fix fallback so indoor opens never stall).
 */
export function requestInitialGpsFix(
  originLatLng: LatLngTuple,
  timeoutMs = GPS_HANDSHAKE_TIMEOUT_MS,
): Promise<InitialGpsFixResult> {
  if (typeof navigator === 'undefined' || !('geolocation' in navigator)) {
    return Promise.resolve({ ok: false, reason: 'Geolocation unavailable on device' });
  }

  return new Promise((resolve) => {
    let settled = false;
    let fallbackStarted = false;

    const resolveWithCoords = (pos: GeolocationPosition) => {
      if (settled) return;
      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)
      ) {
        return;
      }
      settled = true;
      clearTimeout(hardTimer);
      clearTimeout(indoorTimer);
      const latLng: LatLngTuple = [lat, lng];
      resolve({
        ok: true,
        latLng,
        position: latLngToMeters(latLng, originLatLng),
        accuracyMeters: pos.coords.accuracy,
      });
    };

    const runNetworkFallback = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;
      navigator.geolocation.getCurrentPosition(
        resolveWithCoords,
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(hardTimer);
          resolve({ ok: false, reason: err.message || 'GPS unavailable' });
        },
        {
          enableHighAccuracy: false,
          timeout: 4000,
          maximumAge: 60_000,
        },
      );
    };

    const indoorTimer = setTimeout(runNetworkFallback, 1500);
    const hardTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(indoorTimer);
      resolve({ ok: false, reason: 'GPS fix timed out' });
    }, Math.max(timeoutMs, 4200));

    navigator.geolocation.getCurrentPosition(
      resolveWithCoords,
      () => {
        runNetworkFallback();
      },
      {
        enableHighAccuracy: true,
        timeout: Math.min(timeoutMs, 2000),
        maximumAge: 0,
      },
    );
  });
}

export interface BestGpsFixResult {
  ok: boolean;
  latLng?: LatLngTuple;
  accuracyMeters?: number;
  reason?: string;
}

function formatGeolocationError(code?: number, fallback?: string): string {
  if (code === 1) {
    return 'Location permission blocked — click the site icon in your address bar and allow Location.';
  }
  if (code === 2) {
    return 'Device location unavailable — enable Location Services in OS settings or test on phone.';
  }
  if (code === 3) {
    return 'Location request timed out — move near a window or test outdoors on phone.';
  }
  return fallback || 'Device location unavailable — enable Location Services in OS settings or test on phone.';
}

/**
 * Strict live-GPS lock for Map Studio "Scan Venue Area":
 * Always requests a fresh high-accuracy fix (`maximumAge: 0`, `timeout: 10000`)
 * without reusing cached coordinates or falling back to stale locations.
 */
export function requestStrictLiveGpsFix(options?: {
  timeoutMs?: number;
  geolocation?: Pick<Geolocation, 'getCurrentPosition'>;
}): Promise<BestGpsFixResult> {
  const geo =
    options?.geolocation ??
    (typeof navigator !== 'undefined' && 'geolocation' in navigator
      ? navigator.geolocation
      : null);

  if (!geo || typeof geo.getCurrentPosition !== 'function') {
    return Promise.resolve({
      ok: false,
      reason: 'Device location unavailable — enable Location Services in OS settings or test on phone.',
    });
  }

  const timeoutMs = options?.timeoutMs ?? 10_000;
  return new Promise((resolve) => {
    geo.getCurrentPosition(
      (pos) => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        if (
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)
        ) {
          resolve({
            ok: false,
            reason: formatGeolocationError(2),
          });
          return;
        }
        const accuracy = Number.isFinite(pos.coords.accuracy)
          ? pos.coords.accuracy
          : 9999;
        resolve({
          ok: true,
          latLng: [lat, lng],
          accuracyMeters: accuracy,
        });
      },
      (err) => {
        resolve({
          ok: false,
          reason: formatGeolocationError(err.code, err.message),
        });
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: timeoutMs,
      },
    );
  });
}

/**
 * Fast non-blocking two-stage GPS lock:
 * 1) High-accuracy watchPosition up to collectMs (default 2s), stopping early <= 25m.
 * 2) Automatically accepts any valid network/Wi-Fi/cached fix (enableHighAccuracy: false,
 *    maximumAge: 60000, timeout: 4000) within 1.5s if high-accuracy doesn't respond indoors.
 */
export function sampleBestGpsFix(options?: {
  collectMs?: number;
  targetAccuracyMeters?: number;
  timeoutMs?: number;
  geolocation?: Pick<Geolocation, 'watchPosition' | 'clearWatch'> &
    Partial<Pick<Geolocation, 'getCurrentPosition'>>;
  onSample?: (sample: { latLng: LatLngTuple; accuracyMeters: number }) => void;
}): Promise<BestGpsFixResult> {
  const geo =
    options?.geolocation ??
    (typeof navigator !== 'undefined' && 'geolocation' in navigator
      ? navigator.geolocation
      : null);

  if (!geo) {
    return Promise.resolve({
      ok: false,
      reason: 'Device location unavailable — enable Location Services in OS settings or test on phone.',
    });
  }

  const collectMs = options?.collectMs ?? 2000;
  const targetAccuracy = options?.targetAccuracyMeters ?? 25;
  const timeoutMs = options?.timeoutMs ?? 4000;

  return new Promise((resolve) => {
    let settled = false;
    let fallbackStarted = false;
    let best: { latLng: LatLngTuple; accuracyMeters: number } | null = null;
    let lastErrorCode: number | undefined;
    let lastErrorMessage: string | undefined;
    let watchId: number | null = null;

    const cleanupWatch = () => {
      clearTimeout(collectTimer);
      clearTimeout(indoorRaceTimer);
      if (watchId !== null) {
        geo.clearWatch(watchId);
        watchId = null;
      }
    };

    const resolveResult = (result: BestGpsFixResult) => {
      if (settled) return;
      settled = true;
      cleanupWatch();
      resolve(result);
    };

    const startNetworkFallback = () => {
      if (settled || fallbackStarted) return;
      fallbackStarted = true;

      if (typeof geo.getCurrentPosition !== 'function') {
        resolveResult({
          ok: false,
          reason: formatGeolocationError(lastErrorCode, lastErrorMessage),
        });
        return;
      }

      geo.getCurrentPosition(
        (pos) => {
          if (settled) return;
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          if (
            !Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)
          ) {
            if (!best) {
              resolveResult({
                ok: false,
                reason: formatGeolocationError(2),
              });
            }
            return;
          }
          const accuracy = Number.isFinite(pos.coords.accuracy)
            ? pos.coords.accuracy
            : 9999;
          resolveResult({
            ok: true,
            latLng: [lat, lng],
            accuracyMeters: accuracy,
          });
        },
        (err) => {
          if (settled) return;
          if (best) {
            resolveResult({
              ok: true,
              latLng: best.latLng,
              accuracyMeters: best.accuracyMeters,
            });
            return;
          }
          resolveResult({
            ok: false,
            reason: formatGeolocationError(err.code, err.message),
          });
        },
        {
          enableHighAccuracy: false,
          maximumAge: 60_000,
          timeout: 4000,
        },
      );
    };

    const finishStageOne = () => {
      if (settled) return;
      if (best) {
        resolveResult({
          ok: true,
          latLng: best.latLng,
          accuracyMeters: best.accuracyMeters,
        });
      } else {
        startNetworkFallback();
      }
    };

    const indoorRaceTimer = setTimeout(() => {
      if (!settled && !best && typeof geo.getCurrentPosition === 'function') {
        startNetworkFallback();
      }
    }, Math.min(1500, collectMs));

    const collectTimer = setTimeout(finishStageOne, collectMs);

    try {
      watchId = geo.watchPosition(
        (pos) => {
          if (settled) return;
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          if (
            !Number.isFinite(lat) ||
            !Number.isFinite(lng) ||
            (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)
          ) {
            return;
          }
          const accuracy = Number.isFinite(pos.coords.accuracy)
            ? pos.coords.accuracy
            : 9999;

          if (!best || accuracy < best.accuracyMeters) {
            best = { latLng: [lat, lng], accuracyMeters: accuracy };
            options?.onSample?.(best);
          }

          if (accuracy <= targetAccuracy) {
            finishStageOne();
          }
        },
        (err) => {
          lastErrorCode = err.code;
          lastErrorMessage = err.message;
          if (!best) {
            if (err.code === 1) {
              resolveResult({
                ok: false,
                reason: formatGeolocationError(1, err.message),
              });
            } else if (err.code === 2 || err.code === 3) {
              startNetworkFallback();
            }
          }
        },
        {
          enableHighAccuracy: true,
          maximumAge: 0,
          timeout: timeoutMs,
        },
      );
    } catch {
      startNetworkFallback();
    }
  });
}

export function computeInverseVariancePosition(
  fixes: ReadonlyArray<{ point: Point2D; accuracyMeters: number }>,
  maxAccuracyMeters = 15,
  maxSamples = 5,
): Point2D | null {
  const valid = fixes
    .filter(
      (f) =>
        Number.isFinite(f.point.x) &&
        Number.isFinite(f.point.y) &&
        Number.isFinite(f.accuracyMeters) &&
        f.accuracyMeters > 0 &&
        f.accuracyMeters <= maxAccuracyMeters,
    )
    .slice(-maxSamples);

  if (valid.length === 0) return null;

  let sumW = 0;
  let sumWX = 0;
  let sumWY = 0;
  for (const fix of valid) {
    const sigma = Math.max(1, fix.accuracyMeters);
    const weight = 1 / (sigma * sigma);
    sumW += weight;
    sumWX += weight * fix.point.x;
    sumWY += weight * fix.point.y;
  }
  if (sumW <= 0) return null;

  return {
    x: Number((sumWX / sumW).toFixed(2)),
    y: Number((sumWY / sumW).toFixed(2)),
  };
}

export class PositioningController {
  private readonly originLatLng: LatLngTuple;
  private readonly northOffsetDeg: number;
  private payload: MapPayload;
  private readonly stepDetector = new WeinbergStepDetector();
  private readonly listeners = new Set<(state: PositioningState) => void>();

  private state: PositioningState = {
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
  };

  private lastCompassDeg: number | null = null;
  private lastGpsCourseDeg: number | null = null;
  private lastDisplacementDeg: number | null = null;
  private displacementAnchor: Point2D | null = null;
  private smoothedRawPos: Point2D | null = null;
  private recentPinFixes: Array<{ point: Point2D; accuracyMeters: number }> = [];
  private pathSnapEngaged = false;
  private onActiveRoute = false;
  private activeRoutePolyline: Point2D[] | null = null;
  private directedRouteBearingDeg: number | null = null;
  private lastAcceptedRawPos: Point2D | null = null;
  private lastAcceptedTimestampMs: number | null = null;
  private lastInferredSpeedMps = 0;
  private watchId: number | null = null;
  private motionBound = false;
  private orientationBound = false;

  constructor(options: {
    originLatLng: LatLngTuple;
    northOffsetDeg?: number;
    payload: MapPayload;
  }) {
    this.originLatLng = options.originLatLng;
    this.northOffsetDeg = options.northOffsetDeg ?? 0;
    this.payload = options.payload;
  }

  updatePayload(payload: MapPayload): void {
    this.payload = payload;
  }

  /**
   * Sets the active A* route polyline so outdoor fixes within 6.0m prioritize the
   * active corridor and slow on-route heading aligns to the next forward waypoint.
   */
  setActiveRoute(polyline: Point2D[] | null): void {
    const normalized = polyline && polyline.length >= 2 ? polyline : null;
    if (
      normalized === null &&
      this.activeRoutePolyline === null
    ) {
      return;
    }
    if (
      normalized &&
      this.activeRoutePolyline &&
      normalized.length === this.activeRoutePolyline.length &&
      normalized.every(
        (p, idx) =>
          p.x === this.activeRoutePolyline![idx].x && p.y === this.activeRoutePolyline![idx].y,
      )
    ) {
      return;
    }

    this.activeRoutePolyline = normalized;
    if (!normalized) {
      this.onActiveRoute = false;
      this.directedRouteBearingDeg = null;
    } else if (this.state.position && !this.state.indoorBypassed) {
      const routeProj = projectPointOnPolyline(this.state.position, normalized);
      if (routeProj && routeProj.distance <= ROUTE_SNAP_ENGAGE_METERS) {
        this.onActiveRoute = true;
        this.directedRouteBearingDeg = routeProj.forwardBearingDeg;
      } else {
        this.onActiveRoute = false;
        this.directedRouteBearingDeg = null;
      }
    }
    this.refreshHeading();
  }

  getInverseVariancePosition(): Point2D | null {
    return computeInverseVariancePosition(this.recentPinFixes, 15, 5);
  }

  getState(): PositioningState {
    return { ...this.state };
  }

  subscribe(listener: (state: PositioningState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 1-tap "I Am Here" manual position override (resets GPS/PDR drift immediately).
   */
  setManualPosition(point: Point2D, snapToCorridor = true): void {
    const snappedResult = snapToCorridor
      ? snapToWalkableCorridor(point, this.payload, 10)
      : { point, snapped: false };
    this.stepDetector.reset();
    this.smoothedRawPos = { x: point.x, y: point.y };
    this.recentPinFixes = [];
    this.displacementAnchor = { x: point.x, y: point.y };
    this.pathSnapEngaged = snappedResult.snapped;
    this.onActiveRoute = false;
    this.directedRouteBearingDeg = null;
    this.state = {
      ...this.state,
      position: snappedResult.point,
      snapped: snappedResult.snapped,
      indoorBypassed: false,
      positionSource: 'manual',
    };
    this.emit();
  }

  private resolveWithHysteresis(
    rawPoint: Point2D,
    useSmoothing: boolean,
    accuracyMeters: number | null = null,
  ): {
    point: Point2D;
    snapped: boolean;
  } {
    let targetPoint = rawPoint;
    if (useSmoothing) {
      if (
        !this.smoothedRawPos ||
        distanceMeters(this.smoothedRawPos, rawPoint) > 25
      ) {
        this.smoothedRawPos = { x: rawPoint.x, y: rawPoint.y };
      } else {
        const alpha = computeAdaptiveGpsAlpha(accuracyMeters);
        this.smoothedRawPos = {
          x: alpha * rawPoint.x + (1 - alpha) * this.smoothedRawPos.x,
          y: alpha * rawPoint.y + (1 - alpha) * this.smoothedRawPos.y,
        };
      }
      targetPoint = this.smoothedRawPos;
    } else {
      this.smoothedRawPos = { x: rawPoint.x, y: rawPoint.y };
    }

    if (!this.displacementAnchor) {
      this.displacementAnchor = { x: targetPoint.x, y: targetPoint.y };
    } else if (distanceMeters(this.displacementAnchor, targetPoint) >= DISPLACEMENT_MIN_METERS) {
      const dx = targetPoint.x - this.displacementAnchor.x;
      const dy = targetPoint.y - this.displacementAnchor.y;
      this.lastDisplacementDeg = normalizeCompassDeg((Math.atan2(dx, dy) * 180) / Math.PI);
      this.displacementAnchor = { x: targetPoint.x, y: targetPoint.y };
    }

    if (this.activeRoutePolyline && this.activeRoutePolyline.length >= 2) {
      const routeProj = projectPointOnPolyline(targetPoint, this.activeRoutePolyline);
      if (routeProj && routeProj.distance <= ROUTE_SNAP_ENGAGE_METERS) {
        this.pathSnapEngaged = true;
        this.onActiveRoute = true;
        this.directedRouteBearingDeg = routeProj.forwardBearingDeg;
        return {
          point: {
            x: Number(routeProj.point.x.toFixed(2)),
            y: Number(routeProj.point.y.toFixed(2)),
          },
          snapped: true,
        };
      }
    }

    this.onActiveRoute = false;
    this.directedRouteBearingDeg = null;

    const edges = this.payload.edges ?? [];
    if (edges.length === 0) {
      this.pathSnapEngaged = false;
      return {
        point: {
          x: Number(targetPoint.x.toFixed(2)),
          y: Number(targetPoint.y.toFixed(2)),
        },
        snapped: false,
      };
    }

    const nodeLookup = buildNodeLookup(this.payload.nodes ?? []);
    const proj = nearestEdgeProjection(
      targetPoint,
      edges,
      nodeLookup,
      PATH_SNAP_RELEASE_METERS,
      false,
    );

    if (
      proj &&
      (proj.distance <= PATH_SNAP_ENGAGE_METERS ||
        (this.pathSnapEngaged && proj.distance <= PATH_SNAP_RELEASE_METERS))
    ) {
      this.pathSnapEngaged = true;
      return {
        point: {
          x: Number(proj.point.x.toFixed(2)),
          y: Number(proj.point.y.toFixed(2)),
        },
        snapped: true,
      };
    }

    this.pathSnapEngaged = false;
    return {
      point: {
        x: Number(targetPoint.x.toFixed(2)),
        y: Number(targetPoint.y.toFixed(2)),
      },
      snapped: false,
    };
  }

  /**
   * Applies a live or initial GPS fix with noise rejection (>25m once valid fix exists),
   * impossible-walking-teleport guard (>6 m/s), accuracy-adaptive EMA, active-route priority
   * snap (6.0m), 3.5m/6.5m path hysteresis, and automatic indoor bypass when >30m or inside.
   */
  applyGpsFix(
    rawPoint: Point2D,
    accuracyMeters: number | null,
    speedMps = 0,
    courseDeg: number | null = null,
    timestampMs?: number,
  ): void {
    const hasValidFix = this.state.position !== null;
    if (
      hasValidFix &&
      typeof accuracyMeters === 'number' &&
      Number.isFinite(accuracyMeters) &&
      accuracyMeters > MAX_GPS_ACCURACY_METERS
    ) {
      return;
    }

    const validTimestamp =
      typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? timestampMs : null;
    if (
      this.lastAcceptedRawPos &&
      this.lastAcceptedTimestampMs !== null &&
      validTimestamp !== null &&
      !this.state.indoorBypassed
    ) {
      const dtSec = (validTimestamp - this.lastAcceptedTimestampMs) / 1000;
      if (dtSec >= 0.25) {
        const impliedSpeedMps = distanceMeters(this.lastAcceptedRawPos, rawPoint) / dtSec;
        if (impliedSpeedMps > MAX_WALK_SPEED_MPS) {
          return;
        }
        this.lastInferredSpeedMps = impliedSpeedMps;
      }
    }

    if (typeof courseDeg === 'number' && Number.isFinite(courseDeg)) {
      this.lastGpsCourseDeg = courseDeg;
    }

    const inside = isPointInsideBuilding(
      rawPoint.x,
      rawPoint.y,
      this.payload.buildings ?? [],
    );
    const lowAccuracy =
      typeof accuracyMeters === 'number' &&
      Number.isFinite(accuracyMeters) &&
      accuracyMeters > INDOOR_ACCURACY_THRESHOLD_METERS;

    let resolved: { point: Point2D; snapped: boolean; indoorBypassed: boolean };
    if (inside || lowAccuracy) {
      this.smoothedRawPos = null;
      this.displacementAnchor = null;
      this.pathSnapEngaged = false;
      this.onActiveRoute = false;
      this.directedRouteBearingDeg = null;
      resolved = resolveOutdoorAnchoredPosition(
        rawPoint,
        accuracyMeters,
        this.payload,
      );
    } else {
      if (
        typeof accuracyMeters === 'number' &&
        Number.isFinite(accuracyMeters) &&
        accuracyMeters > 0 &&
        accuracyMeters <= 15
      ) {
        this.recentPinFixes.push({
          point: { x: rawPoint.x, y: rawPoint.y },
          accuracyMeters,
        });
        if (this.recentPinFixes.length > 5) {
          this.recentPinFixes = this.recentPinFixes.slice(-5);
        }
      }
      const outdoor = this.resolveWithHysteresis(rawPoint, true, accuracyMeters);
      resolved = { ...outdoor, indoorBypassed: false };
    }

    this.lastAcceptedRawPos = { x: rawPoint.x, y: rawPoint.y };
    this.lastAcceptedTimestampMs = validTimestamp ?? Date.now();

    const safeSpeedMps = Number.isFinite(speedMps) ? Math.max(0, speedMps) : 0;
    this.state = {
      ...this.state,
      position: resolved.point,
      snapped: resolved.snapped,
      indoorBypassed: resolved.indoorBypassed,
      speedMps: safeSpeedMps,
      accuracyMeters,
      positionSource: 'gps',
    };
    this.refreshHeading();
    this.emit();
  }

  async start(options: { enableMotionSensors?: boolean } = {}): Promise<SensorMode> {
    this.startGpsWatch();

    if (options.enableMotionSensors === false) {
      this.state = { ...this.state, sensorMode: this.watchId !== null ? 'gps-only' : 'static' };
      this.emit();
      return this.state.sensorMode;
    }

    const perm = await requestMotionAndOrientationPermission();
    if (perm === 'granted' && typeof window !== 'undefined') {
      this.bindMotionAndOrientation();
      this.state = { ...this.state, sensorMode: 'fusion' };
    } else {
      this.state = {
        ...this.state,
        sensorMode: this.watchId !== null ? 'gps-only' : 'static',
      };
    }
    this.emit();
    return this.state.sensorMode;
  }

  stop(): void {
    if (this.watchId !== null && typeof navigator !== 'undefined' && 'geolocation' in navigator) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    if (typeof window !== 'undefined') {
      if (this.motionBound) {
        window.removeEventListener('devicemotion', this.onDeviceMotion);
        this.motionBound = false;
      }
      if (this.orientationBound) {
        window.removeEventListener('deviceorientation', this.onDeviceOrientation);
        this.orientationBound = false;
      }
    }
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private refreshHeading(): void {
    const effectiveSpeed =
      this.state.speedMps > 0 ? this.state.speedMps : this.lastInferredSpeedMps;

    // Priority 1: Filtered movement displacement vector (>= 0.7 m/s & >= 2.0m displacement)
    if (effectiveSpeed >= HEADING_MOVE_SPEED_MPS && this.lastDisplacementDeg !== null) {
      this.state = {
        ...this.state,
        headingDeg: normalizeCompassDeg(this.lastDisplacementDeg + this.northOffsetDeg),
        headingSource: 'gps-cog',
      };
      return;
    }

    // Priority 2: Directed forward route segment bearing when snapped on active route & slow
    if (
      this.state.snapped &&
      this.onActiveRoute &&
      this.directedRouteBearingDeg !== null
    ) {
      this.state = {
        ...this.state,
        headingDeg: this.directedRouteBearingDeg,
        headingSource: 'gps-cog',
      };
      return;
    }

    // Priority 3: Screen-orientation-compensated compass fallback (or GPS COG when > 1.2 m/s)
    const fused = fuseHeading({
      compassHeadingDeg: this.lastCompassDeg,
      gpsCourseDeg: this.lastGpsCourseDeg,
      speedMps: effectiveSpeed,
      northOffsetDeg: this.northOffsetDeg,
    });
    this.state = {
      ...this.state,
      headingDeg: fused.headingDeg,
      headingSource: fused.source,
    };
  }

  private startGpsWatch(): void {
    if (
      this.watchId !== null ||
      typeof navigator === 'undefined' ||
      !('geolocation' in navigator)
    ) {
      return;
    }

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const rawPt = latLngToMeters(
          [pos.coords.latitude, pos.coords.longitude],
          this.originLatLng,
        );
        const speedMps =
          typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed)
            ? Math.max(0, pos.coords.speed)
            : 0;
        this.applyGpsFix(
          rawPt,
          pos.coords.accuracy,
          speedMps,
          typeof pos.coords.heading === 'number' ? pos.coords.heading : null,
          typeof pos.timestamp === 'number' ? pos.timestamp : Date.now(),
        );
      },
      () => {
        // Keep last known manual/PDR position on transient GPS drop
      },
      {
        enableHighAccuracy: true,
        maximumAge: 1500,
        timeout: 5000,
      },
    );
  }

  private bindMotionAndOrientation(): void {
    if (typeof window === 'undefined') return;
    if (!this.motionBound) {
      window.addEventListener('devicemotion', this.onDeviceMotion, { passive: true });
      this.motionBound = true;
    }
    if (!this.orientationBound) {
      window.addEventListener('deviceorientation', this.onDeviceOrientation, { passive: true });
      this.orientationBound = true;
    }
  }

  private readonly onDeviceOrientation = (event: DeviceOrientationEvent): void => {
    const heading = extractCompassHeadingDeg(event);
    if (heading === null) return;
    this.lastCompassDeg = heading;
    this.refreshHeading();
    this.emit();
  };

  private readonly onDeviceMotion = (event: DeviceMotionEvent): void => {
    const acc = event.acceleration ?? event.accelerationIncludingGravity;
    if (!acc || acc.x === null || acc.y === null || acc.z === null) return;

    const timestampMs = event.timeStamp > 0 ? event.timeStamp : Date.now();
    const step = this.stepDetector.processSample(acc.x, acc.y, acc.z, timestampMs);
    if (!step.detected) return;

    const nextCount = this.state.stepCount + 1;
    if (!this.state.position) {
      this.state = { ...this.state, stepCount: nextCount };
      this.emit();
      return;
    }

    const advanced = advancePositionByStep(
      this.state.position,
      step.stepLengthMeters,
      this.state.headingDeg,
    );
    const inside = isPointInsideBuilding(
      advanced.x,
      advanced.y,
      this.payload.buildings ?? [],
    );
    const lowAcc =
      typeof this.state.accuracyMeters === 'number' &&
      Number.isFinite(this.state.accuracyMeters) &&
      this.state.accuracyMeters > INDOOR_ACCURACY_THRESHOLD_METERS;
    const resolved =
      inside || lowAcc
        ? resolveOutdoorAnchoredPosition(
            advanced,
            this.state.accuracyMeters,
            this.payload,
          )
        : { ...this.resolveWithHysteresis(advanced, false), indoorBypassed: false };

    this.state = {
      ...this.state,
      position: resolved.point,
      snapped: resolved.snapped,
      indoorBypassed: resolved.indoorBypassed,
      stepCount: nextCount,
      positionSource: 'pdr',
    };
    this.emit();
  };
}
