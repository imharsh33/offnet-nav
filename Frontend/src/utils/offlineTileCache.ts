import { createStore, del, get, keys, set, type UseStore } from 'idb-keyval';
import type ImageTile from 'ol/ImageTile';
import { fromLonLat } from 'ol/proj';
import type Tile from 'ol/Tile';
import TileState from 'ol/TileState';
import { metersToLatLng } from '../engine/graphCompiler';
import { isNullIsland } from '../engine/overpassScanner';
import type { DesiredBounds, LatLngTuple, MapPayload, OffNetMap } from '../types/map';

export type BasemapMode = 'street' | 'satellite';

export const STREET_TILE_URL_TEMPLATE =
  'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const SATELLITE_TILE_URL_TEMPLATE =
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

export const STREET_MAX_ZOOM = 18;
export const SATELLITE_MAX_ZOOM = 18;
export const TILE_ZOOM_LEVELS = [15, 16, 17, 18] as const;
export const VENUE_TILE_PADDING_METERS = 0;
export const DESIRE_AREA_TILE_MARGIN_METERS = 40;
export const STREET_ESTIMATED_TILE_BYTES = 22 * 1024;
export const SATELLITE_ESTIMATED_TILE_BYTES = 26 * 1024;
export const TILE_PRECACHE_CONCURRENCY = 6;
export const STREET_TILE_CONCURRENCY = 3;
export const STREET_TILE_BATCH_DELAY_MS = 40;
const LEGACY_STREET_MIGRATION_KEY = '__street_osm_v2__';
const TILE_CACHE_MIGRATION_KEY = '__tile_cache_v3_osm_sat18__';

export interface CachedTileRecord {
  key: string;
  blob: Blob;
  timestamp: number;
}

export interface TileCoordSpec {
  layer: BasemapMode;
  z: number;
  x: number;
  y: number;
}

export interface TileCacheProgress {
  active: boolean;
  mapId: string;
  completed: number;
  total: number;
  percent: number;
  downloadedBytes: number;
  estimatedTotalBytes: number;
}

export interface CacheVenueTilesResult {
  total: number;
  alreadyCached: number;
  downloaded: number;
  failed: number;
  downloadedBytes: number;
}

const defaultTileStore: UseStore | null =
  typeof indexedDB !== 'undefined' ? createStore('offnet_tile_cache', 'tiles') : null;

function resolveTileStore(store?: UseStore): UseStore | null {
  return store ?? defaultTileStore;
}

export function formatTileBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (safe >= 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(safe / 1024)} KB`;
}

export function makeTileCacheKey(
  layer: BasemapMode,
  z: number,
  x: number,
  y: number,
): string {
  return `${layer}_${z}_${x}_${y}`;
}

export function buildTileUrl(
  layer: BasemapMode,
  z: number,
  x: number,
  y: number,
): string {
  if (layer === 'street') {
    return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;
  }
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
}

export function parseTileCoordsFromUrl(
  layer: BasemapMode,
  src: string,
): { z: number; x: number; y: number } | null {
  if (layer === 'street') {
    const match = src.match(/\/(\d+)\/(\d+)\/(\d+)\.png(?:\?.*)?$/i);
    if (!match) return null;
    return { z: Number(match[1]), x: Number(match[2]), y: Number(match[3]) };
  }
  const match = src.match(/\/tile\/(\d+)\/(\d+)\/(\d+)(?:\?.*)?$/i);
  if (!match) return null;
  return { z: Number(match[1]), x: Number(match[3]), y: Number(match[2]) };
}

export function lngToTileX(lng: number, z: number): number {
  const n = 2 ** z;
  const raw = Math.floor(((lng + 180) / 360) * n);
  return Math.max(0, Math.min(n - 1, raw));
}

export function latToTileY(lat: number, z: number): number {
  const n = 2 ** z;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const latRad = (clampedLat * Math.PI) / 180;
  const raw = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
  );
  return Math.max(0, Math.min(n - 1, raw));
}

export function tileCoordsIntersectBounds(
  z: number,
  x: number,
  y: number,
  bounds: DesiredBounds,
): boolean {
  const xMin = lngToTileX(bounds.minLng, z);
  const xMax = lngToTileX(bounds.maxLng, z);
  const yMin = latToTileY(bounds.maxLat, z);
  const yMax = latToTileY(bounds.minLat, z);
  return x >= xMin && x <= xMax && y >= yMin && y <= yMax;
}

export function expandBoundsByMeters(
  bounds: DesiredBounds,
  marginMeters: number,
): DesiredBounds {
  if (marginMeters <= 0) return bounds;
  const midLat = (bounds.minLat + bounds.maxLat) / 2;
  const dLat = marginMeters / 111_320;
  const dLng =
    marginMeters / (111_320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180)));
  return {
    minLat: bounds.minLat - dLat,
    maxLat: bounds.maxLat + dLat,
    minLng: bounds.minLng - dLng,
    maxLng: bounds.maxLng + dLng,
  };
}

/**
 * Exact offline zoom-out ceiling (Web Mercator EPSG:3857 units per CSS pixel)
 * fitting `paddedBounds` cleanly to the viewport without exposing blank edges.
 */
export function computeOfflineMaxResolution(
  paddedBounds: DesiredBounds | null | undefined,
  viewportWidthPx: number,
  viewportHeightPx: number,
): number | undefined {
  if (
    !paddedBounds ||
    paddedBounds.maxLat <= paddedBounds.minLat ||
    paddedBounds.maxLng <= paddedBounds.minLng
  ) {
    return undefined;
  }
  const [minX, minY] = fromLonLat([paddedBounds.minLng, paddedBounds.minLat]);
  const [maxX, maxY] = fromLonLat([paddedBounds.maxLng, paddedBounds.maxLat]);
  const paddedMercatorWidth = Math.max(1e-3, maxX - minX);
  const paddedMercatorHeight = Math.max(1e-3, maxY - minY);
  const w = Math.max(1, viewportWidthPx);
  const h = Math.max(1, viewportHeightPx);
  return Math.min(paddedMercatorWidth / w, paddedMercatorHeight / h);
}

/**
 * Clamps a desired ground px/meter zoom level so its Mercator resolution never
 * exceeds `maxResolution` (`targetResolution = Math.min(desiredResolution, maxResolution)`).
 */
export function clampPxPerMeterToResolutionLimit(
  desiredPxPerMeter: number,
  maxResolution: number | undefined,
  originLat: number,
): number {
  const safePx = Math.max(0.05, desiredPxPerMeter);
  if (
    maxResolution === undefined ||
    !Number.isFinite(maxResolution) ||
    maxResolution <= 0
  ) {
    return safePx;
  }
  const cosOrigin = Math.max(0.1, Math.cos((originLat * Math.PI) / 180));
  const desiredResolution = 1 / (safePx * cosOrigin);
  const targetResolution = Math.min(desiredResolution, maxResolution);
  return 1 / (targetResolution * cosOrigin);
}

/**
 * Enumerates (z, x, y) tiles for Street (z<=18) and Satellite (z<=18).
 * Strict priority with +40m outer context margin around defined regions:
 *   1) desiredBounds -> 2) scanBounds -> 3) mapped feature bounds.
 */
export function computeVenueTileList(
  originLatLng: LatLngTuple,
  payload: MapPayload,
  paddingMeters = VENUE_TILE_PADDING_METERS,
  zooms: readonly number[] = TILE_ZOOM_LEVELS,
  desiredBounds?: DesiredBounds | null,
  scanBounds?: DesiredBounds | null,
): TileCoordSpec[] {
  const activeBounds =
    desiredBounds &&
    desiredBounds.maxLat > desiredBounds.minLat &&
    desiredBounds.maxLng > desiredBounds.minLng
      ? desiredBounds
      : scanBounds &&
          scanBounds.maxLat > scanBounds.minLat &&
          scanBounds.maxLng > scanBounds.minLng
        ? scanBounds
        : null;

  if (isNullIsland(originLatLng[0], originLatLng[1]) && !activeBounds) {
    return [];
  }

  let southLat: number;
  let northLat: number;
  let westLng: number;
  let eastLng: number;

  if (activeBounds) {
    const buffered = expandBoundsByMeters(activeBounds, DESIRE_AREA_TILE_MARGIN_METERS);
    southLat = buffered.minLat;
    northLat = buffered.maxLat;
    westLng = buffered.minLng;
    eastLng = buffered.maxLng;
  } else {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (const node of payload.nodes) {
      if (node.x < minX) minX = node.x;
      if (node.x > maxX) maxX = node.x;
      if (node.y < minY) minY = node.y;
      if (node.y > maxY) maxY = node.y;
    }
    for (const b of payload.buildings) {
      for (const pt of b.points) {
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
      }
    }

    if (!Number.isFinite(minX)) {
      minX = 0;
      maxX = 0;
      minY = 0;
      maxY = 0;
    }

    [southLat, westLng] = metersToLatLng(
      { x: minX - paddingMeters, y: minY - paddingMeters },
      originLatLng,
    );
    [northLat, eastLng] = metersToLatLng(
      { x: maxX + paddingMeters, y: maxY + paddingMeters },
      originLatLng,
    );
  }

  const tiles: TileCoordSpec[] = [];
  const layers: BasemapMode[] = ['street', 'satellite'];
  for (const z of zooms) {
    const xStart = lngToTileX(westLng, z);
    const xEnd = lngToTileX(eastLng, z);
    const yStart = latToTileY(northLat, z);
    const yEnd = latToTileY(southLat, z);
    for (const layer of layers) {
      if (layer === 'satellite' && z > SATELLITE_MAX_ZOOM) continue;
      if (layer === 'street' && z > STREET_MAX_ZOOM) continue;
      for (let x = xStart; x <= xEnd; x++) {
        for (let y = yStart; y <= yEnd; y++) {
          tiles.push({ layer, z, x, y });
        }
      }
    }
  }

  return tiles;
}

let tileCacheMigrationPromise: Promise<void> | null = null;

/**
 * One-time cleanup purging legacy Carto `street_*` watermark tiles (if not yet migrated)
 * and oversized/blank `satellite_19+` placeholder tiles while keeping valid tiles intact.
 */
export async function ensureStreetTileCacheMigrated(
  store?: UseStore,
): Promise<void> {
  const target = resolveTileStore(store);
  if (!target) return;
  const run = async () => {
    try {
      const v3Done = await get<boolean>(TILE_CACHE_MIGRATION_KEY, target);
      if (v3Done) return;
      const v2Done = await get<boolean>(LEGACY_STREET_MIGRATION_KEY, target);
      const existingKeys = await keys(target);
      const toDelete = existingKeys.filter((k) => {
        if (typeof k !== 'string') return false;
        if (!v2Done && k.startsWith('street_')) return true;
        return /^satellite_(?:19|2[0-9])_/.test(k);
      });
      await Promise.all(toDelete.map((k) => del(k, target)));
      await set(LEGACY_STREET_MIGRATION_KEY, true, target);
      await set(TILE_CACHE_MIGRATION_KEY, true, target);
    } catch {
      // Ignore environments or mock stores without cursor key enumeration
    }
  };
  if (!store) {
    tileCacheMigrationPromise ??= run();
    return tileCacheMigrationPromise;
  }
  return run();
}

export async function getCachedTile(
  key: string,
  store?: UseStore,
): Promise<CachedTileRecord | null> {
  const target = resolveTileStore(store);
  if (!target) return null;
  await ensureStreetTileCacheMigrated(store);
  try {
    return (await get<CachedTileRecord>(key, target)) ?? null;
  } catch {
    return null;
  }
}

export async function putCachedTile(
  key: string,
  blob: Blob,
  store?: UseStore,
): Promise<void> {
  const target = resolveTileStore(store);
  if (!target) return;
  try {
    const record: CachedTileRecord = {
      key,
      blob,
      timestamp: Date.now(),
    };
    await set(key, record, target);
  } catch {
    // Ignore storage quota or private-browsing IndexedDB errors silently
  }
}

function attachBlobToImage(img: HTMLImageElement, blob: Blob): void {
  const objectUrl = URL.createObjectURL(blob);
  const cleanup = () => {
    img.removeEventListener('load', cleanup);
    img.removeEventListener('error', cleanup);
    URL.revokeObjectURL(objectUrl);
  };
  img.addEventListener('load', cleanup, { once: true });
  img.addEventListener('error', cleanup, { once: true });
  img.src = objectUrl;
}

/**
 * Custom OpenLayers `tileLoadFunction`:
 * 1) Checks IndexedDB (`offnet_tile_cache`) first and displays via ObjectURL offline.
 * 2) When offline & uncached, marks TileState.ERROR silently without broken images or console errors.
 * 3) When online & uncached, fetches via CORS, stores in IndexedDB asynchronously, and renders.
 */
export function createOfflineTileLoadFunction(
  layer: BasemapMode,
  options?: { store?: UseStore; getAllowedBounds?: () => DesiredBounds | null },
): (tile: Tile, src: string) => void {
  return (tile: Tile, src: string) => {
    const imgTile = tile as ImageTile;
    const img = imgTile.getImage();
    if (!(img instanceof HTMLImageElement)) {
      tile.setState(TileState.ERROR);
      return;
    }

    const parsed = parseTileCoordsFromUrl(layer, src);
    const key = parsed ? makeTileCacheKey(layer, parsed.z, parsed.x, parsed.y) : null;
    const offline =
      typeof navigator !== 'undefined' && navigator.onLine === false;

    if (offline && parsed) {
      const allowedBounds = options?.getAllowedBounds?.();
      if (allowedBounds) {
        const bufferedAllowed = expandBoundsByMeters(
          allowedBounds,
          DESIRE_AREA_TILE_MARGIN_METERS,
        );
        if (!tileCoordsIntersectBounds(parsed.z, parsed.x, parsed.y, bufferedAllowed)) {
          tile.setState(TileState.ERROR);
          return;
        }
      }
    }

    (async () => {
      if (key) {
        const cached = await getCachedTile(key, options?.store);
        if (cached?.blob) {
          attachBlobToImage(img, cached.blob);
          return;
        }
      }

      if (offline) {
        tile.setState(TileState.ERROR);
        return;
      }

      const res = await fetch(src, { mode: 'cors' });
      if (!res.ok) {
        tile.setState(TileState.ERROR);
        return;
      }

      const blob = await res.blob();
      if (key) {
        void putCachedTile(key, blob, options?.store);
      }
      attachBlobToImage(img, blob);
    })().catch(() => {
      tile.setState(TileState.ERROR);
    });
  };
}

// Single shared progress notifier + active-job deduplication across views
const progressListeners = new Set<(progress: TileCacheProgress) => void>();
const inFlightMaps = new Map<string, Promise<CacheVenueTilesResult>>();
let currentProgress: TileCacheProgress = {
  active: false,
  mapId: '',
  completed: 0,
  total: 0,
  percent: 0,
  downloadedBytes: 0,
  estimatedTotalBytes: 0,
};
let hideTimer: ReturnType<typeof setTimeout> | null = null;

function emitProgress(next: TileCacheProgress): void {
  currentProgress = next;
  for (const listener of progressListeners) {
    listener(next);
  }
}

export function subscribeTileCacheProgress(
  listener: (progress: TileCacheProgress) => void,
): () => void {
  progressListeners.add(listener);
  listener(currentProgress);
  return () => {
    progressListeners.delete(listener);
  };
}

/**
 * Bulk pre-caches Street (OSM z15..19, concurrency 2 with 120ms pause) + Satellite
 * (Esri z15..18, concurrency 4) tiles into IndexedDB (`offnet_tile_cache`).
 */
export async function cacheVenueTilesOffline(
  map: Pick<OffNetMap, 'id' | 'metadata' | 'payload'>,
  options?: {
    onProgress?: (progress: TileCacheProgress) => void;
    store?: UseStore;
    concurrency?: number;
    streetBatchDelayMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<CacheVenueTilesResult> {
  const existingJob = inFlightMaps.get(map.id);
  if (existingJob) {
    return existingJob;
  }

  const run = async (): Promise<CacheVenueTilesResult> => {
    await ensureStreetTileCacheMigrated(options?.store);
    const specs = computeVenueTileList(
      map.metadata.originLatLng,
      map.payload,
      VENUE_TILE_PADDING_METERS,
      TILE_ZOOM_LEVELS,
      map.metadata.desiredBounds,
      map.metadata.scanBounds,
    );
    if (specs.length === 0) {
      return {
        total: 0,
        alreadyCached: 0,
        downloaded: 0,
        failed: 0,
        downloadedBytes: 0,
      };
    }

    const uncached: Array<TileCoordSpec & { key: string; url: string }> = [];
    let alreadyCached = 0;
    const checkBatchSize = 16;

    for (let i = 0; i < specs.length; i += checkBatchSize) {
      const batch = specs.slice(i, i + checkBatchSize);
      const hits = await Promise.all(
        batch.map(async (spec) => {
          const key = makeTileCacheKey(spec.layer, spec.z, spec.x, spec.y);
          const rec = await getCachedTile(key, options?.store);
          return { spec, key, cached: Boolean(rec?.blob) };
        }),
      );
      for (const h of hits) {
        if (h.cached) {
          alreadyCached += 1;
        } else {
          uncached.push({
            ...h.spec,
            key: h.key,
            url: buildTileUrl(h.spec.layer, h.spec.z, h.spec.x, h.spec.y),
          });
        }
      }
    }

    if (
      uncached.length === 0 ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      return {
        total: specs.length,
        alreadyCached,
        downloaded: 0,
        failed: 0,
        downloadedBytes: 0,
      };
    }

    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }

    let completed = alreadyCached;
    let downloaded = 0;
    let failed = 0;
    let downloadedBytes = 0;
    const total = specs.length;
    const remainingStreetTiles = uncached.filter((t) => t.layer === 'street');
    const remainingSatTiles = uncached.filter((t) => t.layer === 'satellite');
    let totalBytes =
      remainingStreetTiles.length * STREET_ESTIMATED_TILE_BYTES +
      remainingSatTiles.length * SATELLITE_ESTIMATED_TILE_BYTES;

    const notify = (active: boolean) => {
      const percent = Math.min(100, Math.max(0, Math.round((completed / total) * 100)));
      const snapshot: TileCacheProgress = {
        active,
        mapId: map.id,
        completed,
        total,
        percent,
        downloadedBytes,
        estimatedTotalBytes: totalBytes,
      };
      options?.onProgress?.(snapshot);
      emitProgress(snapshot);
    };

    notify(true);

    const doFetch = options?.fetchImpl ?? fetch;
    const fetchOne = async (item: TileCoordSpec & { key: string; url: string }) => {
      try {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          failed += 1;
        } else {
          const res = await doFetch(item.url, { mode: 'cors' });
          if (res.ok) {
            const blob = await res.blob();
            downloadedBytes += blob.size;
            if (downloadedBytes > totalBytes) {
              totalBytes = Math.round(downloadedBytes * 1.05);
            }
            await putCachedTile(item.key, blob, options?.store);
            downloaded += 1;
          } else {
            failed += 1;
          }
        }
      } catch {
        failed += 1;
      } finally {
        completed += 1;
        notify(true);
      }
    };

    const streetTiles = remainingStreetTiles;
    const satelliteTiles = remainingSatTiles;
    const streetBatchSize = Math.max(
      1,
      Math.min(STREET_TILE_CONCURRENCY, options?.concurrency ?? STREET_TILE_CONCURRENCY),
    );
    const streetDelayMs = Math.max(
      0,
      options?.streetBatchDelayMs ?? STREET_TILE_BATCH_DELAY_MS,
    );
    const satWorkerCount = Math.max(
      1,
      Math.min(options?.concurrency ?? TILE_PRECACHE_CONCURRENCY, satelliteTiles.length || 1),
    );

    const runStreetPoliteBatches = async () => {
      for (let i = 0; i < streetTiles.length; i += streetBatchSize) {
        const batch = streetTiles.slice(i, i + streetBatchSize);
        await Promise.all(batch.map((item) => fetchOne(item)));
        if (streetDelayMs > 0 && i + streetBatchSize < streetTiles.length) {
          await new Promise((resolve) => setTimeout(resolve, streetDelayMs));
        }
      }
    };

    const runSatellitePool = async () => {
      let cursor = 0;
      const worker = async () => {
        while (cursor < satelliteTiles.length) {
          const idx = cursor++;
          await fetchOne(satelliteTiles[idx]);
        }
      };
      await Promise.all(Array.from({ length: satWorkerCount }, () => worker()));
    };

    await Promise.all([runStreetPoliteBatches(), runSatellitePool()]);

    totalBytes = Math.max(totalBytes, downloadedBytes);
    const finalProgress: TileCacheProgress = {
      active: true,
      mapId: map.id,
      completed: total,
      total,
      percent: 100,
      downloadedBytes,
      estimatedTotalBytes: totalBytes,
    };
    options?.onProgress?.(finalProgress);
    emitProgress(finalProgress);

    hideTimer = setTimeout(() => {
      hideTimer = null;
      emitProgress({
        active: false,
        mapId: map.id,
        completed: total,
        total,
        percent: 100,
        downloadedBytes,
        estimatedTotalBytes: totalBytes,
      });
    }, 550);

    return {
      total,
      alreadyCached,
      downloaded,
      failed,
      downloadedBytes,
    };
  };

  const promise = run().finally(() => {
    inFlightMaps.delete(map.id);
  });
  inFlightMaps.set(map.id, promise);
  return promise;
}

/**
 * Deletes cached `(z, x, y)` tiles belonging to `deletedMap` from IndexedDB (`offnet_tile_cache`)
 * while preserving any tile keys still shared with `remainingMaps`.
 */
export async function purgeUnsharedVenueTilesOffline(
  deletedMap: OffNetMap,
  remainingMaps: ReadonlyArray<OffNetMap>,
  store?: UseStore,
): Promise<number> {
  const target = resolveTileStore(store);
  if (!target) return 0;

  const deletedSpecs = computeVenueTileList(
    deletedMap.metadata.originLatLng,
    deletedMap.payload,
    VENUE_TILE_PADDING_METERS,
    TILE_ZOOM_LEVELS,
    deletedMap.metadata.desiredBounds,
    deletedMap.metadata.scanBounds,
  );
  if (deletedSpecs.length === 0) return 0;

  const keepKeys = new Set<string>();
  for (const other of remainingMaps) {
    if (!other || other.id === deletedMap.id) continue;
    const otherSpecs = computeVenueTileList(
      other.metadata.originLatLng,
      other.payload,
      VENUE_TILE_PADDING_METERS,
      TILE_ZOOM_LEVELS,
      other.metadata.desiredBounds,
      other.metadata.scanBounds,
    );
    for (const s of otherSpecs) {
      keepKeys.add(makeTileCacheKey(s.layer, s.z, s.x, s.y));
    }
  }

  const keysToDelete: string[] = [];
  for (const s of deletedSpecs) {
    const key = makeTileCacheKey(s.layer, s.z, s.x, s.y);
    if (!keepKeys.has(key)) {
      keysToDelete.push(key);
    }
  }
  if (keysToDelete.length === 0) return 0;

  let removed = 0;
  await Promise.all(
    keysToDelete.map(async (key) => {
      try {
        await del(key, target);
        removed++;
      } catch {
        // Ignore single-key deletion failure
      }
    }),
  );
  return removed;
}
