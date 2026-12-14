import { createStore, del, entries, get, set, type UseStore } from 'idb-keyval';
import { doc, getDoc } from 'firebase/firestore';
import { db, isFirebaseConfigured } from '../lib/firebase';
import {
  OFFNET_MAP_SCHEMA_VERSION,
  type LocalSavedMap,
  type OffNetMap,
} from '../types/map';
import { purgeUnsharedVenueTilesOffline } from '../utils/offlineTileCache';

export const EVENT_POST_END_RETENTION_DAYS = 4;
export const MAP_EXPIRY_GRACE_MS = EVENT_POST_END_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EventRetentionStatus {
  isTemporary: boolean;
  eventEndAtMs: number | null;
  deleteAfterAtMs: number | null;
  isEventEnded: boolean;
  isExpiredForDeletion: boolean;
  inRetentionWindow: boolean;
  remainingDays: number;
}

export function resolveEventRetentionStatus(
  map: Pick<
    OffNetMap,
    | 'mode'
    | 'isPermanent'
    | 'eventEnd'
    | 'existenceEnd'
    | 'expiresAt'
    | 'eventEndAt'
    | 'deleteAfterAt'
  >,
  nowMs = Date.now(),
): EventRetentionStatus {
  if (map.isPermanent === true || map.mode !== 'temporary') {
    return {
      isTemporary: false,
      eventEndAtMs: null,
      deleteAfterAtMs: null,
      isEventEnded: false,
      isExpiredForDeletion: false,
      inRetentionWindow: false,
      remainingDays: 0,
    };
  }

  let eventEndAtMs: number | null = null;
  if (typeof map.eventEndAt === 'number' && Number.isFinite(map.eventEndAt) && map.eventEndAt > 0) {
    eventEndAtMs = map.eventEndAt;
  } else if (typeof map.expiresAt === 'number' && Number.isFinite(map.expiresAt) && map.expiresAt > 0) {
    // Legacy maps that only carry `expiresAt` treat `expiresAt` as `eventEndAt`
    eventEndAtMs = map.expiresAt;
  } else if (typeof map.eventEnd === 'number' && map.eventEnd > 0) {
    eventEndAtMs = map.eventEnd * 1000;
  } else if (typeof map.existenceEnd === 'number' && map.existenceEnd > 0) {
    eventEndAtMs = map.existenceEnd * 1000;
  }

  let deleteAfterAtMs: number | null = null;
  if (
    typeof map.deleteAfterAt === 'number' &&
    Number.isFinite(map.deleteAfterAt) &&
    map.deleteAfterAt > 0
  ) {
    deleteAfterAtMs = map.deleteAfterAt;
  } else if (eventEndAtMs !== null) {
    deleteAfterAtMs = eventEndAtMs + MAP_EXPIRY_GRACE_MS;
  }

  const isEventEnded = eventEndAtMs !== null && nowMs > eventEndAtMs;
  const isExpiredForDeletion = deleteAfterAtMs !== null && nowMs > deleteAfterAtMs;
  const inRetentionWindow = isEventEnded && !isExpiredForDeletion;
  const remainingDays =
    deleteAfterAtMs !== null && nowMs <= deleteAfterAtMs
      ? Math.max(1, Math.ceil((deleteAfterAtMs - nowMs) / DAY_MS))
      : 0;

  return {
    isTemporary: true,
    eventEndAtMs,
    deleteAfterAtMs,
    isEventEnded,
    isExpiredForDeletion,
    inRetentionWindow,
    remainingDays,
  };
}

const defaultStore: UseStore | null =
  typeof indexedDB !== 'undefined' ? createStore('offnet_maps', 'maps') : null;

function resolveStore(store?: UseStore): UseStore {
  const target = store ?? defaultStore;
  if (!target) {
    throw new Error('IndexedDB is unavailable in this environment.');
  }
  return target;
}

export function isLocalMapExpired(map: OffNetMap, nowMs = Date.now()): boolean {
  return resolveEventRetentionStatus(map, nowMs).isExpiredForDeletion;
}

export function isPublicReadActive(map: OffNetMap, nowMs = Date.now()): boolean {
  return !resolveEventRetentionStatus(map, nowMs).isExpiredForDeletion;
}

export async function saveCachedMap(
  map: OffNetMap,
  options?: { nowMs?: number; store?: UseStore },
): Promise<LocalSavedMap> {
  const store = resolveStore(options?.store);
  const record: LocalSavedMap = {
    schemaVersion: OFFNET_MAP_SCHEMA_VERSION,
    savedAt: options?.nowMs ?? Date.now(),
    map,
  };
  await set(map.id, record, store);
  return record;
}

export async function getCachedMap(
  mapId: string,
  options?: { nowMs?: number; store?: UseStore },
): Promise<LocalSavedMap | null> {
  const store = resolveStore(options?.store);
  const record = await get<LocalSavedMap>(mapId, store);
  if (!record || record.schemaVersion !== OFFNET_MAP_SCHEMA_VERSION) {
    if (record) await del(mapId, store);
    return null;
  }
  if (isLocalMapExpired(record.map, options?.nowMs)) {
    await del(mapId, store);
    return null;
  }
  return record;
}

export async function deleteCachedMap(
  mapId: string,
  options?: { store?: UseStore },
): Promise<void> {
  const store = resolveStore(options?.store);
  await del(mapId, store);
}

/**
 * Auto-deletes temporary maps from IndexedDB (and unshared offline tiles) when Date.now() > deleteAfterAt (eventEndAt + 4 days).
 */
export async function purgeExpiredCachedMaps(
  options?: { nowMs?: number; store?: UseStore; tileStore?: UseStore },
): Promise<string[]> {
  const store = resolveStore(options?.store);
  const nowMs = options?.nowMs ?? Date.now();
  const allEntries = await entries<string, LocalSavedMap>(store);
  const purgedIds: string[] = [];
  const expiredMaps: OffNetMap[] = [];
  const remainingMaps: OffNetMap[] = [];

  for (const [key, record] of allEntries) {
    const invalidSchema = !record || record.schemaVersion !== OFFNET_MAP_SCHEMA_VERSION;
    if (invalidSchema || isLocalMapExpired(record.map, nowMs)) {
      await del(key, store);
      purgedIds.push(String(key));
      if (!invalidSchema && record?.map) {
        expiredMaps.push(record.map);
      }
    } else if (record?.map) {
      remainingMaps.push(record.map);
    }
  }

  if (expiredMaps.length > 0 && (!options?.store || options?.tileStore)) {
    await Promise.all(
      expiredMaps.map((expired) =>
        purgeUnsharedVenueTilesOffline(expired, remainingMaps, options?.tileStore).catch(() => {}),
      ),
    );
  }

  return purgedIds;
}

/**
 * Returns only locally saved maps (never fetches a global public directory).
 */
export async function listCachedMaps(
  options?: { nowMs?: number; store?: UseStore },
): Promise<LocalSavedMap[]> {
  const store = resolveStore(options?.store);
  const nowMs = options?.nowMs ?? Date.now();
  await purgeExpiredCachedMaps({ nowMs, store });
  const allEntries = await entries<string, LocalSavedMap>(store);
  return allEntries
    .map(([, record]) => record)
    .sort((a, b) => b.savedAt - a.savedAt);
}

export interface SyncMapResult {
  status: 'downloaded' | 'updated' | 'up-to-date' | 'cached-offline' | 'expired' | 'not-found';
  map: OffNetMap | null;
  error?: string;
}

/**
 * Differential version sync:
 * Compares remote.version > local.version before rewriting IndexedDB,
 * falling back cleanly to valid local cache when offline or post-existenceEnd.
 */
export async function syncMapWithDifferentialCheck(
  mapId: string,
  options?: {
    nowMs?: number;
    store?: UseStore;
    fetchRemoteMap?: (id: string) => Promise<OffNetMap | null>;
    isOnline?: boolean;
  },
): Promise<SyncMapResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const store = options?.store;
  const localRecord = await getCachedMap(mapId, { nowMs, store });

  const online =
    options?.isOnline ??
    (typeof navigator !== 'undefined' ? navigator.onLine : true);

  const remoteFetcher =
    options?.fetchRemoteMap ??
    (isFirebaseConfigured && db
      ? async (id: string): Promise<OffNetMap | null> => {
          const snap = await getDoc(doc(db!, 'maps', id));
          return snap.exists() ? (snap.data() as OffNetMap) : null;
        }
      : null);

  if (!online || !remoteFetcher) {
    return localRecord
      ? { status: 'cached-offline', map: localRecord.map }
      : { status: 'not-found', map: null };
  }

  try {
    const remoteMap = await remoteFetcher(mapId);
    if (!remoteMap) {
      return localRecord
        ? { status: 'cached-offline', map: localRecord.map }
        : { status: 'not-found', map: null };
    }

    if (isLocalMapExpired(remoteMap, nowMs)) {
      await deleteCachedMap(mapId, { store });
      return { status: 'expired', map: null };
    }

    if (!localRecord) {
      await saveCachedMap(remoteMap, { nowMs, store });
      return { status: 'downloaded', map: remoteMap };
    }

    if (remoteMap.version > localRecord.map.version) {
      await saveCachedMap(remoteMap, { nowMs, store });
      return { status: 'updated', map: remoteMap };
    }

    return { status: 'up-to-date', map: localRecord.map };
  } catch (err) {
    if (localRecord) {
      return {
        status: 'cached-offline',
        map: localRecord.map,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      status: 'not-found',
      map: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
