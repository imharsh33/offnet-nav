import type {
  DesiredBounds,
  LatLngTuple,
  MapBuilding,
  MapEdge,
  MapMetadata,
  MapNode,
  MapPayload,
  PinCategory,
  Point2D,
} from '../types/map';
import { compileGraph, distanceMeters, latLngToMeters } from './graphCompiler';

export const OVERPASS_MIRRORS = [
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
] as const;

export const OVERPASS_PROXY_PATH = '/api/overpass';

export const MAX_SCAN_SPAN_METERS = 2000;
export const DEFAULT_SCAN_RADIUS_METERS = 600;
export const OVERPASS_TIMEOUT_MS = 8_000;
export const MAX_OSM_BUILDINGS = 400;
export const MAX_OSM_EDGES = 800;
export const MAX_OSM_POIS = 150;

export interface BoundingBox {
  south: number;
  west: number;
  north: number;
  east: number;
}

export interface ScanResult {
  source: 'overpass' | 'blank-canvas';
  mirrorUsed?: string;
  fallbackReason?: string;
  accuracyMeters?: number;
  metadata: MapMetadata;
  payload: MapPayload;
}

interface OverpassRelationMember {
  type: 'node' | 'way' | 'relation';
  ref: number;
  role?: string;
}

interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  geometry?: Array<{ lat: number; lon: number }>;
  members?: OverpassRelationMember[];
  tags?: Record<string, string>;
}

interface OverpassResponse {
  elements?: OverpassElement[];
}

const EXCLUDED_HIGHWAYS = new Set([
  'motorway',
  'motorway_link',
  'trunk',
  'trunk_link',
]);

const IGNORED_AMENITIES = new Set([
  'bench',
  'waste_basket',
  'waste_disposal',
  'recycling',
  'post_box',
  'grit_bin',
  'college',
  'university',
  'school',
]);

function mapLandmarkTagsToPin(
  tags: Record<string, string>,
): { category: PinCategory; label: string } | null {
  const name = tags.name?.trim();
  const amenity = tags.amenity;

  if (tags.barrier === 'gate' || tags.entrance) {
    return { category: 'Gate', label: name || (tags.barrier === 'gate' ? 'Gate' : 'Entrance') };
  }

  if (amenity) {
    if (IGNORED_AMENITIES.has(amenity)) {
      return name ? { category: 'Help', label: name } : null;
    }
    if (amenity === 'toilets') {
      return { category: 'Washroom', label: name || 'Washroom' };
    }
    if (amenity === 'drinking_water' || amenity === 'fountain') {
      return { category: 'Water', label: name || 'Drinking Water' };
    }
    if (
      amenity === 'parking' ||
      amenity === 'bicycle_parking' ||
      amenity === 'motorcycle_parking'
    ) {
      return { category: 'Parking', label: name || 'Parking' };
    }
    if (
      amenity === 'first_aid' ||
      amenity === 'clinic' ||
      amenity === 'hospital' ||
      amenity === 'doctors' ||
      amenity === 'pharmacy'
    ) {
      return { category: 'First Aid', label: name || 'First Aid' };
    }
    if (
      amenity === 'cafe' ||
      amenity === 'restaurant' ||
      amenity === 'fast_food' ||
      amenity === 'food_court' ||
      amenity === 'canteen' ||
      amenity === 'vending_machine'
    ) {
      return { category: 'Food', label: name || 'Food' };
    }
    if (amenity === 'charging_station') {
      return { category: 'Charging', label: name || 'Charging' };
    }
    if (amenity === 'events_venue' || amenity === 'theatre' || amenity === 'auditorium') {
      return { category: 'Stage', label: name || 'Stage' };
    }
    if (amenity === 'library') {
      return { category: 'Help', label: name || 'Library' };
    }
    if (name) {
      return { category: 'Help', label: name };
    }
    return null;
  }

  if (name) {
    return { category: 'Help', label: name };
  }

  return null;
}

export function isNullIsland(lat: number, lng: number): boolean {
  return (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    (Math.abs(lat) < 0.01 && Math.abs(lng) < 0.01)
  );
}

export function createBlankCanvasMap(
  originLatLng: LatLngTuple,
  reason = 'No OSM vectors found here — ready on blank metric grid',
): ScanResult {
  return {
    source: 'blank-canvas',
    fallbackReason: reason,
    metadata: {
      originLatLng: [
        Number(originLatLng[0].toFixed(6)),
        Number(originLatLng[1].toFixed(6)),
      ],
      northOffsetDeg: 0,
    },
    payload: {
      nodes: [],
      edges: [],
      buildings: [],
    },
  };
}

/**
 * Clamps any requested bounding box to at most 2 km x 2 km around its center.
 */
export function clampBoundingBoxTo2Km(box: BoundingBox): {
  box: BoundingBox;
  center: LatLngTuple;
} {
  const centerLat = (box.south + box.north) / 2;
  const centerLng = (box.west + box.east) / 2;

  const metersPerDegLat = 111_320;
  const metersPerDegLng = Math.max(
    1e-3,
    metersPerDegLat * Math.cos((centerLat * Math.PI) / 180),
  );

  const maxHalfLat = MAX_SCAN_SPAN_METERS / 2 / metersPerDegLat;
  const maxHalfLng = MAX_SCAN_SPAN_METERS / 2 / metersPerDegLng;

  const halfLat = Math.min(Math.abs(box.north - box.south) / 2, maxHalfLat);
  const halfLng = Math.min(Math.abs(box.east - box.west) / 2, maxHalfLng);

  return {
    center: [centerLat, centerLng],
    box: {
      south: centerLat - halfLat,
      north: centerLat + halfLat,
      west: centerLng - halfLng,
      east: centerLng + halfLng,
    },
  };
}

export function boundingBoxFromCenter(
  center: LatLngTuple,
  widthMeters = 1500,
  heightMeters = 1500,
): BoundingBox {
  const clampedW = Math.max(100, Math.min(MAX_SCAN_SPAN_METERS, widthMeters));
  const clampedH = Math.max(100, Math.min(MAX_SCAN_SPAN_METERS, heightMeters));
  const metersPerDegLat = 111_320;
  const metersPerDegLng = Math.max(
    1e-3,
    metersPerDegLat * Math.cos((center[0] * Math.PI) / 180),
  );

  const halfLat = clampedH / 2 / metersPerDegLat;
  const halfLng = clampedW / 2 / metersPerDegLng;

  return {
    south: center[0] - halfLat,
    north: center[0] + halfLat,
    west: center[1] - halfLng,
    east: center[1] + halfLng,
  };
}

export function computeScanBounds(
  centerLat: number,
  centerLng: number,
  radiusMeters: number,
): DesiredBounds {
  const r = Math.min(1000, Math.max(150, Number(radiusMeters) || 500));
  const dLat = r / 110_540;
  const dLng = r / (111_320 * Math.max(0.1, Math.cos((centerLat * Math.PI) / 180)));
  return {
    minLat: Number((centerLat - dLat).toFixed(6)),
    maxLat: Number((centerLat + dLat).toFixed(6)),
    minLng: Number((centerLng - dLng).toFixed(6)),
    maxLng: Number((centerLng + dLng).toFixed(6)),
  };
}

function buildBboxOverpassQuery(
  lat: number,
  lng: number,
  radiusMeters: number,
): string {
  const b = computeScanBounds(lat, lng, radiusMeters);
  const bbox = `${b.minLat.toFixed(6)},${b.minLng.toFixed(6)},${b.maxLat.toFixed(6)},${b.maxLng.toFixed(6)}`;

  return `[out:json][timeout:15];(way["building"](${bbox});way["highway"](${bbox});node["amenity"](${bbox});node["entrance"](${bbox});node["barrier"="gate"](${bbox});way["leisure"](${bbox}););out geom;`;
}

function stripTags(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function extractOverpassError(rawText: string, status?: number): string {
  const remarkMatch = rawText.match(/<remark[^>]*>([\s\S]*?)<\/remark>/i);
  if (remarkMatch) {
    const cleaned = stripTags(remarkMatch[1]).slice(0, 120);
    if (cleaned) return cleaned;
  }

  const pErrorMatch = rawText.match(
    /<p[^>]*>\s*<strong>\s*Error[^<]*<\/strong>([\s\S]*?)<\/p>/i,
  );
  if (pErrorMatch) {
    const cleaned = stripTags(pErrorMatch[1]).replace(/^[:\-\s]+/, '').slice(0, 120);
    if (cleaned) return `Error: ${cleaned}`.slice(0, 120);
  }

  const pMatch = rawText.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
  if (pMatch) {
    const cleaned = stripTags(pMatch[1]).slice(0, 120);
    if (cleaned) return cleaned;
  }

  const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const cleaned = stripTags(titleMatch[1]).slice(0, 120);
    if (cleaned) return cleaned;
  }

  const plain = stripTags(rawText).slice(0, 120);
  if (plain) return plain;
  return status ? `HTTP ${status}` : 'Empty Overpass error response';
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message?: string) {
    super(message || `HTTP ${status}`);
    this.status = status;
  }
}

class OverpassProxyError extends Error {}

function extractXmlTags(parent: Element): Record<string, string> | undefined {
  let tags: Record<string, string> | undefined;
  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    if (child.tagName.toLowerCase() !== 'tag') continue;
    const k = child.getAttribute('k');
    const v = child.getAttribute('v');
    if (k != null && v != null) {
      tags ??= {};
      tags[k] = v;
    }
  }
  return tags;
}

function parseOsmXmlResponse(xmlText: string): OverpassResponse {
  if (typeof DOMParser === 'undefined') {
    throw new Error('DOMParser is unavailable to parse OSM XML response');
  }
  const doc = new DOMParser().parseFromString(xmlText, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length > 0) {
    throw new Error('Invalid OSM XML response');
  }

  const nodeCoords = new Map<string, { lat: number; lon: number }>();
  const elements: OverpassElement[] = [];

  const nodeEls = doc.getElementsByTagName('node');
  for (let i = 0; i < nodeEls.length; i++) {
    const el = nodeEls[i];
    const idStr = el.getAttribute('id');
    const id = Number(idStr);
    const lat = Number(el.getAttribute('lat'));
    const lon = Number(el.getAttribute('lon'));
    if (!idStr || !Number.isFinite(id) || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      continue;
    }
    nodeCoords.set(idStr, { lat, lon });
    const tags = extractXmlTags(el);
    elements.push({ type: 'node', id, lat, lon, ...(tags ? { tags } : {}) });
  }

  const wayEls = doc.getElementsByTagName('way');
  for (let i = 0; i < wayEls.length; i++) {
    const el = wayEls[i];
    const id = Number(el.getAttribute('id'));
    if (!Number.isFinite(id)) continue;

    const geometry: Array<{ lat: number; lon: number }> = [];
    const nodes: number[] = [];

    for (let j = 0; j < el.children.length; j++) {
      const child = el.children[j];
      if (child.tagName.toLowerCase() !== 'nd') continue;
      const refStr = child.getAttribute('ref');
      if (refStr) {
        const refId = Number(refStr);
        if (Number.isFinite(refId)) nodes.push(refId);
      }

      const latAttr = child.getAttribute('lat');
      const lonAttr = child.getAttribute('lon');
      const lat = latAttr != null ? Number(latAttr) : Number.NaN;
      const lon = lonAttr != null ? Number(lonAttr) : Number.NaN;
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        geometry.push({ lat, lon });
      } else if (refStr) {
        const coord = nodeCoords.get(refStr);
        if (coord) geometry.push(coord);
      }
    }

    const tags = extractXmlTags(el);
    elements.push({
      type: 'way',
      id,
      ...(geometry.length > 0 ? { geometry } : {}),
      ...(nodes.length > 0 ? { nodes } : {}),
      ...(tags ? { tags } : {}),
    });
  }

  const relEls = doc.getElementsByTagName('relation');
  for (let i = 0; i < relEls.length; i++) {
    const el = relEls[i];
    const id = Number(el.getAttribute('id'));
    if (!Number.isFinite(id)) continue;

    const members: OverpassRelationMember[] = [];
    for (let j = 0; j < el.children.length; j++) {
      const child = el.children[j];
      if (child.tagName.toLowerCase() !== 'member') continue;
      const mType = child.getAttribute('type');
      const ref = Number(child.getAttribute('ref'));
      if (
        (mType === 'node' || mType === 'way' || mType === 'relation') &&
        Number.isFinite(ref)
      ) {
        const role = child.getAttribute('role') ?? undefined;
        members.push({ type: mType, ref, ...(role ? { role } : {}) });
      }
    }

    const tags = extractXmlTags(el);
    elements.push({
      type: 'relation',
      id,
      ...(members.length > 0 ? { members } : {}),
      ...(tags ? { tags } : {}),
    });
  }

  return { elements };
}

async function fetchMirror(
  mirrorUrl: string,
  query: string,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<OverpassResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort('Request timed out'), timeoutMs);

  try {
    const url = `${mirrorUrl}?data=${encodeURIComponent(query)}`;
    const response = await fetchImpl(url, { signal: controller.signal });
    const text = await response.text();
    const trimmed = text.trim();

    if (!response.ok) {
      let proxyReason: string | null = null;
      if (mirrorUrl === OVERPASS_PROXY_PATH && trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed) as { error?: unknown };
          if (typeof parsed.error === 'string' && parsed.error.trim()) {
            proxyReason = parsed.error.trim();
          }
        } catch {
          // Fall through to generic status extraction
        }
      }
      if (proxyReason) {
        if (response.status === 502 || response.status === 504) {
          console.warn(`[Overpass ${mirrorUrl}] HTTP ${response.status}: ${proxyReason}`);
          throw new HttpStatusError(response.status, proxyReason);
        }
        throw new OverpassProxyError(proxyReason);
      }
      const reason = extractOverpassError(trimmed, response.status);
      console.warn(`[Overpass ${mirrorUrl}] HTTP ${response.status}: ${reason}`);
      throw new HttpStatusError(response.status, `HTTP ${response.status}: ${reason}`);
    }

    if (trimmed.startsWith('{')) {
      return JSON.parse(trimmed) as OverpassResponse;
    }

    if (trimmed.startsWith('<')) {
      const hasOsmRoot = /<osm[\s>]/i.test(trimmed);
      const isErrorMarkup =
        /<html[\s>]|<h1[\s>]|502 Bad Gateway|429 Too Many Requests/i.test(trimmed) ||
        /<remark\b/i.test(trimmed);

      if (hasOsmRoot && !isErrorMarkup) {
        return parseOsmXmlResponse(trimmed);
      }

      const reason = extractOverpassError(trimmed);
      console.warn(`[Overpass ${mirrorUrl}] ${reason}`);
      throw new Error(reason);
    }

    return JSON.parse(trimmed) as OverpassResponse;
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(
        typeof controller.signal.reason === 'string'
          ? controller.signal.reason
          : 'Request timed out',
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface MetricBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function clipSegmentToBox(
  a: Point2D,
  b: Point2D,
  box: MetricBox,
): { p0: Point2D; p1: Point2D; clippedA: boolean; clippedB: boolean } | null {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a.x - box.minX],
    [dx, box.maxX - a.x],
    [-dy, a.y - box.minY],
    [dy, box.maxY - a.y],
  ];
  for (const [p, q] of checks) {
    if (Math.abs(p) < 1e-12) {
      if (q < 0) return null;
      continue;
    }
    const r = q / p;
    if (p < 0) {
      if (r > t1) return null;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return null;
      if (r < t1) t1 = r;
    }
  }
  if (t0 >= t1) return null;
  return {
    p0: { x: a.x + t0 * dx, y: a.y + t0 * dy },
    p1: { x: a.x + t1 * dx, y: a.y + t1 * dy },
    clippedA: t0 > 1e-6,
    clippedB: t1 < 1 - 1e-6,
  };
}

function clipPolygonToBox(pts: Point2D[], box: MetricBox): Point2D[] {
  if (pts.length < 3) return [];
  const edges: Array<{
    inside: (p: Point2D) => boolean;
    intersect: (a: Point2D, b: Point2D) => Point2D;
  }> = [
    {
      inside: (p) => p.x >= box.minX,
      intersect: (a, b) => {
        const t = (box.minX - a.x) / (b.x - a.x || 1e-9);
        return { x: box.minX, y: a.y + t * (b.y - a.y) };
      },
    },
    {
      inside: (p) => p.x <= box.maxX,
      intersect: (a, b) => {
        const t = (box.maxX - a.x) / (b.x - a.x || 1e-9);
        return { x: box.maxX, y: a.y + t * (b.y - a.y) };
      },
    },
    {
      inside: (p) => p.y >= box.minY,
      intersect: (a, b) => {
        const t = (box.minY - a.y) / (b.y - a.y || 1e-9);
        return { x: a.x + t * (b.x - a.x), y: box.minY };
      },
    },
    {
      inside: (p) => p.y <= box.maxY,
      intersect: (a, b) => {
        const t = (box.maxY - a.y) / (b.y - a.y || 1e-9);
        return { x: a.x + t * (b.x - a.x), y: box.maxY };
      },
    },
  ];

  let output = pts;
  for (const edge of edges) {
    const input = output;
    output = [];
    if (input.length === 0) break;
    let s = input[input.length - 1];
    for (const e of input) {
      if (edge.inside(e)) {
        if (!edge.inside(s)) output.push(edge.intersect(s, e));
        output.push(e);
      } else if (edge.inside(s)) {
        output.push(edge.intersect(s, e));
      }
      s = e;
    }
  }
  return output.map((p) => ({
    x: Number(p.x.toFixed(2)),
    y: Number(p.y.toFixed(2)),
  }));
}

export function parseOverpassElements(
  elements: OverpassElement[],
  originLatLng: LatLngTuple,
  options?: { includeStarterAmenities?: boolean; clipBounds?: DesiredBounds },
): MapPayload {
  if (
    !Array.isArray(elements) ||
    !originLatLng ||
    !Number.isFinite(originLatLng[0]) ||
    !Number.isFinite(originLatLng[1])
  ) {
    return { nodes: [], edges: [], buildings: [] };
  }

  const includeLandmarks = options?.includeStarterAmenities ?? true;
  let clipBox: MetricBox | null = null;
  if (
    options?.clipBounds &&
    options.clipBounds.maxLat > options.clipBounds.minLat &&
    options.clipBounds.maxLng > options.clipBounds.minLng
  ) {
    const sw = latLngToMeters(
      [options.clipBounds.minLat, options.clipBounds.minLng],
      originLatLng,
    );
    const ne = latLngToMeters(
      [options.clipBounds.maxLat, options.clipBounds.maxLng],
      originLatLng,
    );
    clipBox = {
      minX: Math.min(sw.x, ne.x),
      maxX: Math.max(sw.x, ne.x),
      minY: Math.min(sw.y, ne.y),
      maxY: Math.max(sw.y, ne.y),
    };
  }
  const osmNodes = new Map<number, { lat: number; lon: number }>();
  const waysById = new Map<number, OverpassElement>();
  const landmarkNodes: OverpassElement[] = [];
  const ways: OverpassElement[] = [];
  const relations: OverpassElement[] = [];

  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (
      el.type === 'node' &&
      typeof el.lat === 'number' &&
      Number.isFinite(el.lat) &&
      typeof el.lon === 'number' &&
      Number.isFinite(el.lon)
    ) {
      osmNodes.set(el.id, { lat: el.lat, lon: el.lon });
      if (
        includeLandmarks &&
        el.tags &&
        (el.tags.amenity || el.tags.entrance || el.tags.barrier === 'gate' || el.tags.name)
      ) {
        landmarkNodes.push(el);
      }
    } else if (
      el.type === 'way' &&
      ((Array.isArray(el.geometry) && el.geometry.length >= 2) ||
        (Array.isArray(el.nodes) && el.nodes.length >= 2))
    ) {
      ways.push(el);
      waysById.set(el.id, el);
    } else if (el.type === 'relation' && Array.isArray(el.members)) {
      relations.push(el);
    }
  }

  const graphNodeIds = new Map<number, string>();
  const spatialGrid = new Map<string, string>();
  const nodes: MapNode[] = [];
  const edges: MapEdge[] = [];
  const buildings: MapBuilding[] = [];

  const getOrCreateMetricNode = (
    pt: Point2D,
    explicitOsmId?: number,
  ): string | null => {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    if (explicitOsmId !== undefined) {
      const existing = graphNodeIds.get(explicitOsmId);
      if (existing) return existing;
    }

    const x = Number(pt.x.toFixed(2));
    const y = Number(pt.y.toFixed(2));
    const gridKey = `${Math.round(x)},${Math.round(y)}`;
    const existingByGrid = spatialGrid.get(gridKey);
    if (existingByGrid) {
      if (explicitOsmId !== undefined) graphNodeIds.set(explicitOsmId, existingByGrid);
      return existingByGrid;
    }

    const id =
      explicitOsmId !== undefined
        ? `osm_${explicitOsmId}`
        : `osm_g_${nodes.length + 1}_${Math.round(x)}_${Math.round(y)}`;
    if (explicitOsmId !== undefined) graphNodeIds.set(explicitOsmId, id);
    spatialGrid.set(gridKey, id);
    nodes.push({
      id,
      x,
      y,
      type: 'junction',
    });
    return id;
  };

  const resolveWayCoords = (way: OverpassElement): Array<{ lat: number; lon: number }> => {
    if (Array.isArray(way.geometry) && way.geometry.length >= 2) {
      return way.geometry.filter(
        (c) => c && Number.isFinite(c.lat) && Number.isFinite(c.lon),
      );
    }
    const coords: Array<{ lat: number; lon: number }> = [];
    for (const nid of way.nodes ?? []) {
      const c = osmNodes.get(nid);
      if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) coords.push(c);
    }
    return coords;
  };

  const resolveWayPoints = (way: OverpassElement) => {
    const pts: Array<{ x: number; y: number }> = [];
    for (const c of resolveWayCoords(way)) {
      const pt = latLngToMeters([c.lat, c.lon], originLatLng);
      if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        pts.push({ x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) });
      }
    }
    return clipBox ? clipPolygonToBox(pts, clipBox) : pts;
  };

  let edgeSeq = 1;
  for (const way of ways) {
    const tags = way.tags ?? {};
    if (tags.highway && !EXCLUDED_HIGHWAYS.has(tags.highway)) {
      if (edges.length >= MAX_OSM_EDGES) continue;
      const accessible = tags.highway !== 'steps';
      const coords = resolveWayCoords(way);
      if (coords.length < 2) continue;
      const hasMatchingNodeIds =
        Array.isArray(way.nodes) && way.nodes.length === coords.length;

      for (let i = 0; i < coords.length - 1; i++) {
        if (edges.length >= MAX_OSM_EDGES) break;
        const cFrom = coords[i];
        const cTo = coords[i + 1];
        const rawFrom = latLngToMeters([cFrom.lat, cFrom.lon], originLatLng);
        const rawTo = latLngToMeters([cTo.lat, cTo.lon], originLatLng);
        if (
          !Number.isFinite(rawFrom.x) ||
          !Number.isFinite(rawFrom.y) ||
          !Number.isFinite(rawTo.x) ||
          !Number.isFinite(rawTo.y)
        ) {
          continue;
        }

        const clipped = clipBox
          ? clipSegmentToBox(rawFrom, rawTo, clipBox)
          : { p0: rawFrom, p1: rawTo, clippedA: false, clippedB: false };
        if (!clipped) continue;

        const fromId = getOrCreateMetricNode(
          clipped.p0,
          hasMatchingNodeIds && !clipped.clippedA ? way.nodes![i] : undefined,
        );
        const toId = getOrCreateMetricNode(
          clipped.p1,
          hasMatchingNodeIds && !clipped.clippedB ? way.nodes![i + 1] : undefined,
        );
        if (!fromId || !toId || fromId === toId) continue;

        const dist = distanceMeters(clipped.p0, clipped.p1);
        if (!Number.isFinite(dist) || dist < 0.2) continue;
        edges.push({
          id: `e_osm_${way.id}_${edgeSeq++}`,
          from: fromId,
          to: toId,
          distance: Number(dist.toFixed(2)),
          accessible,
          closed: false,
        });
      }
      continue;
    }

    // Skip outer college/university/school perimeter polygons unless tagged as a specific building
    const isOuterCampusWrapper =
      !tags.building &&
      (tags.amenity === 'college' ||
        tags.amenity === 'university' ||
        tags.amenity === 'school');

    if (
      buildings.length < MAX_OSM_BUILDINGS &&
      !isOuterCampusWrapper &&
      !tags.highway &&
      (tags.building || tags.leisure || tags.amenity || tags.name)
    ) {
      const points = resolveWayPoints(way);
      if (points.length >= 3) {
        buildings.push({
          id: `b_osm_${way.id}`,
          name: tags.name?.trim() || '',
          points,
        });
      }
    }
  }

  for (const rel of relations) {
    if (buildings.length >= MAX_OSM_BUILDINGS) break;
    const tags = rel.tags ?? {};
    if (!tags.building) continue;
    for (const member of rel.members ?? []) {
      if (buildings.length >= MAX_OSM_BUILDINGS) break;
      if (member.type !== 'way' || member.role === 'inner') continue;
      const memberWay = waysById.get(member.ref);
      if (!memberWay) continue;
      if (memberWay.tags?.building) continue;
      const points = resolveWayPoints(memberWay);
      if (points.length >= 3) {
        buildings.push({
          id: `b_osm_rel_${rel.id}_${member.ref}`,
          name: tags.name?.trim() || memberWay.tags?.name?.trim() || '',
          points,
        });
      }
    }
  }

  let poiCount = 0;
  for (const el of landmarkNodes) {
    if (poiCount >= MAX_OSM_POIS) break;
    if (!el.tags || !Number.isFinite(el.lat) || !Number.isFinite(el.lon)) continue;
    const mapped = mapLandmarkTagsToPin(el.tags);
    if (!mapped) continue;
    const pt = latLngToMeters([el.lat!, el.lon!], originLatLng);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (
      clipBox &&
      (pt.x < clipBox.minX ||
        pt.x > clipBox.maxX ||
        pt.y < clipBox.minY ||
        pt.y > clipBox.maxY)
    ) {
      continue;
    }
    poiCount++;
    nodes.push({
      id: `osm_poi_${el.id}`,
      x: Number(pt.x.toFixed(2)),
      y: Number(pt.y.toFixed(2)),
      type: 'poi',
      label: mapped.label,
      category: mapped.category,
    });
  }

  return compileGraph({ nodes, edges, buildings });
}

/**
 * Live Overpass QL venue importer centered at (centerLat, centerLng) with radiusMeters (default 750m).
 * Uses (around:R,lat,lng) + (._;>;); out body; and 3-mirror fallback.
 */
export async function fetchOsmVenueArea(
  centerLat: number,
  centerLng: number,
  radiusMeters = DEFAULT_SCAN_RADIUS_METERS,
  options: {
    includeStarterAmenities?: boolean;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    mirrors?: readonly string[];
    onStatus?: (msg: string) => void;
  } = {},
): Promise<ScanResult> {
  if (
    typeof centerLat !== 'number' ||
    !Number.isFinite(centerLat) ||
    typeof centerLng !== 'number' ||
    !Number.isFinite(centerLng) ||
    typeof radiusMeters !== 'number' ||
    !Number.isFinite(radiusMeters) ||
    isNullIsland(centerLat, centerLng)
  ) {
    return createBlankCanvasMap(
      [0, 0],
      'Invalid or unavailable GPS coordinates — start with Blank Grid',
    );
  }

  const center: LatLngTuple = [centerLat, centerLng];

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return createBlankCanvasMap(
      center,
      'Offline — cannot query Overpass API. Ready on blank metric grid.',
    );
  }

  const clampedRadius = Math.max(
    150,
    Math.min(MAX_SCAN_SPAN_METERS / 2, Math.round(radiusMeters)),
  );
  const timeoutMs = options.timeoutMs ?? OVERPASS_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const defaultMirrors =
    typeof window !== 'undefined'
      ? [OVERPASS_PROXY_PATH, ...OVERPASS_MIRRORS]
      : OVERPASS_MIRRORS;
  const mirrors = options.mirrors ?? defaultMirrors;
  const scanBounds = computeScanBounds(centerLat, centerLng, clampedRadius);
  const query = buildBboxOverpassQuery(centerLat, centerLng, clampedRadius);

  let lastError = 'Request failed';

  for (let i = 0; i < mirrors.length; i++) {
    const mirror = mirrors[i];
    const mirrorTimeoutMs =
      mirror === OVERPASS_PROXY_PATH && options.timeoutMs == null ? 38_000 : timeoutMs;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const data = await fetchMirror(mirror, query, mirrorTimeoutMs, fetchImpl);
        const payload = parseOverpassElements(data.elements ?? [], center, {
          includeStarterAmenities: options.includeStarterAmenities,
          clipBounds: scanBounds,
        });

        if (payload.edges.length === 0 && payload.buildings.length === 0) {
          return createBlankCanvasMap(
            center,
            `0 vectors within ${clampedRadius}m of (${centerLat.toFixed(4)}, ${centerLng.toFixed(4)})`,
          );
        }

        return {
          source: 'overpass',
          mirrorUsed: mirror,
          metadata: {
            originLatLng: [Number(centerLat.toFixed(6)), Number(centerLng.toFixed(6))],
            northOffsetDeg: 0,
            scanBounds,
          },
          payload,
        };
      } catch (err) {
        if (err instanceof OverpassProxyError) {
          return createBlankCanvasMap(center, err.message);
        }
        lastError = err instanceof Error ? err.message : String(err);
        const isRetryableStatus =
          mirror !== OVERPASS_PROXY_PATH &&
          err instanceof HttpStatusError &&
          (err.status === 504 || err.status === 429);
        if (isRetryableStatus && attempt === 0) {
          options.onStatus?.('Overpass server busy (HTTP ' + err.status + ') — retrying...');
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        break;
      }
    }
    if (i < mirrors.length - 1) {
      options.onStatus?.('Overpass server busy — retrying mirror...');
    }
  }

  return createBlankCanvasMap(
    center,
    `Overpass servers unavailable (${lastError}) — try again or use Blank Grid`,
  );
}

/**
 * Bounding-box wrapper kept for compatibility with existing callers/tests.
 */
export async function scanVenueWithOverpass(
  rawBox: BoundingBox,
  options: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    mirrors?: readonly string[];
    includeStarterAmenities?: boolean;
    onStatus?: (msg: string) => void;
  } = {},
): Promise<ScanResult> {
  const { box, center } = clampBoundingBoxTo2Km(rawBox);
  const spanMeters = Math.max(
    Math.abs(box.north - box.south) * 111_320,
    Math.abs(box.east - box.west) *
      111_320 *
      Math.max(0.1, Math.cos((center[0] * Math.PI) / 180)),
  );
  const radiusMeters = Math.max(100, Math.min(MAX_SCAN_SPAN_METERS / 2, spanMeters / 2));
  return fetchOsmVenueArea(center[0], center[1], radiusMeters, options);
}
