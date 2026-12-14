import type { UseStore } from 'idb-keyval';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured, requireFirestore } from '../lib/firebase';
import {
  getCachedMap,
  isLocalMapExpired,
  saveCachedMap,
} from '../storage/mapCache';
import {
  OFFNET_MAP_SCHEMA_VERSION,
  type MapPayload,
  type OffNetMap,
} from '../types/map';

export const EXPIRED_MAP_NOTICE =
  'This temporary event map has expired and is no longer public.';
export const EVENT_CLOUD_RETENTION_MS = 4 * 24 * 60 * 60 * 1000;

export function computeEventExpiresAtMs(
  mode: OffNetMap['mode'],
  eventEndSec: number,
  nowMs = Date.now(),
): number | undefined {
  if (mode !== 'temporary') return undefined;
  const endMs = eventEndSec > 0 ? eventEndSec * 1000 : nowMs;
  return endMs + EVENT_CLOUD_RETENTION_MS;
}

export interface CloudBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface CloudMapDocument extends OffNetMap {
  schemaVersion: typeof OFFNET_MAP_SCHEMA_VERSION;
  existenceStart: number;
  originLatLng: [number, number];
  bounds: CloudBounds;
}

export interface FetchCloudMapResult {
  status:
  | 'downloaded'
  | 'updated'
  | 'up-to-date'
  | 'cached-local'
  | 'cached-offline'
  | 'expired'
  | 'not-found';
  map: OffNetMap | null;
  message?: string;
}

export interface FetchCloudMapOptions {
  /** Force a Firestore read even when an unexpired local copy exists (used by Studio & manual update check). */
  forceNetwork?: boolean;
  isOnline?: boolean;
  nowMs?: number;
  store?: UseStore;
  fetchRemote?: (id: string) => Promise<Partial<CloudMapDocument> | null>;
}

function toUnixSeconds(val: number, fallbackSec: number): number {
  if (!Number.isFinite(val)) return fallbackSec;
  return val > 1e11 ? Math.floor(val / 1000) : Math.trunc(val);
}

function computePayloadBounds(payload: MapPayload): CloudBounds {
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
    return { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  }
  return {
    minX: Number(Math.min(...xs).toFixed(2)),
    maxX: Number(Math.max(...xs).toFixed(2)),
    minY: Number(Math.min(...ys).toFixed(2)),
    maxY: Number(Math.max(...ys).toFixed(2)),
  };
}

function sanitizePayloadForFirestore(payload: MapPayload): MapPayload {
  return {
    nodes: payload.nodes.map((node) => {
      if (node.type === 'junction') {
        return { id: node.id, x: node.x, y: node.y, type: 'junction' as const };
      }
      const poi = {
        id: node.id,
        x: node.x,
        y: node.y,
        type: 'poi' as const,
        label: node.label,
        category: node.category,
        ...(node.customIcon ? { customIcon: node.customIcon } : {}),
      };
      return node.entryNodeId
        ? { ...poi, entryNodeId: node.entryNodeId }
        : poi;
    }),
    edges: payload.edges.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      distance: e.distance,
      accessible: e.accessible,
      closed: e.closed,
    })),
    buildings: payload.buildings.map((b) => ({
      id: b.id,
      name: b.name,
      points: b.points.map((p) => ({ x: p.x, y: p.y })),
    })),
  };
}

/**
 * Publishes/updates a single document at `maps/{mapId}` in Firestore,
 * using integer Unix seconds to match Backend/firestore.rules, then caches in IndexedDB.
 */
export async function publishMapToCloud(
  mapDoc: OffNetMap,
  userUid: string,
): Promise<OffNetMap> {
  const firestore = requireFirestore();
  const ref = doc(firestore, 'maps', mapDoc.id);

  let nextVersion = Math.max(1, Math.trunc(mapDoc.version || 1));
  try {
    const existing = await getDoc(ref);
    if (existing.exists()) {
      const existingData = existing.data() as Partial<OffNetMap>;
      if (typeof existingData.version === 'number') {
        nextVersion = Math.max(1, Math.trunc(existingData.version)) + 1;
      }
    }
  } catch {
    // Non-existent docs evaluate to permission-denied under creator/public get rules;
    // proceed cleanly to setDoc (allow create).
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const effectivePermanent = mapDoc.isPermanent === true || mapDoc.mode === 'permanent';
  const effectiveMode: CloudMapDocument['mode'] = effectivePermanent ? 'permanent' : 'temporary';
  const eventStart = toUnixSeconds(mapDoc.eventStart, nowSec);
  const eventStartAt =
    !effectivePermanent
      ? typeof mapDoc.eventStartAt === 'number' && mapDoc.eventStartAt > 0
        ? mapDoc.eventStartAt
        : eventStart * 1000
      : typeof mapDoc.eventStartAt === 'number' && mapDoc.eventStartAt > 0
        ? mapDoc.eventStartAt
        : undefined;
  const eventEnd =
    effectivePermanent
      ? toUnixSeconds(mapDoc.eventEnd || eventStart, eventStart)
      : mapDoc.eventEnd > 0
        ? toUnixSeconds(mapDoc.eventEnd, nowSec)
        : nowSec;
  const eventEndAt =
    !effectivePermanent
      ? typeof mapDoc.eventEndAt === 'number' && mapDoc.eventEndAt > 0
        ? mapDoc.eventEndAt
        : eventEnd * 1000
      : undefined;
  const deleteAfterAt =
    !effectivePermanent && typeof eventEndAt === 'number'
      ? typeof mapDoc.deleteAfterAt === 'number' && mapDoc.deleteAfterAt > 0
        ? mapDoc.deleteAfterAt
        : eventEndAt + EVENT_CLOUD_RETENTION_MS
      : undefined;
  const existenceEnd =
    !effectivePermanent && typeof deleteAfterAt === 'number'
      ? Math.floor(deleteAfterAt / 1000)
      : toUnixSeconds(mapDoc.existenceEnd || eventEnd, eventEnd);

  const cleanPayload = sanitizePayloadForFirestore(mapDoc.payload);
  const cleanName = (mapDoc.name || 'Untitled Outdoor Venue').trim().slice(0, 120);
  const cleanMetadata: CloudMapDocument['metadata'] = {
    originLatLng: [mapDoc.metadata.originLatLng[0], mapDoc.metadata.originLatLng[1]],
    northOffsetDeg: mapDoc.metadata.northOffsetDeg ?? 0,
    ...(mapDoc.metadata.desiredBounds
      ? { desiredBounds: mapDoc.metadata.desiredBounds }
      : {}),
    ...(mapDoc.metadata.scanBounds
      ? { scanBounds: mapDoc.metadata.scanBounds }
      : {}),
  };

  const cloudDoc: CloudMapDocument = {
    schemaVersion: OFFNET_MAP_SCHEMA_VERSION,
    id: mapDoc.id,
    creatorUid: userUid,
    name: cleanName,
    mode: effectiveMode,
    isPermanent: effectivePermanent,
    eventStart,
    ...(typeof eventStartAt === 'number' ? { eventStartAt } : {}),
    eventEnd,
    ...(typeof eventEndAt === 'number' ? { eventEndAt } : {}),
    ...(typeof deleteAfterAt === 'number'
      ? { deleteAfterAt, expiresAt: deleteAfterAt }
      : {}),
    existenceStart: eventStart,
    existenceEnd,
    version: nextVersion,
    originLatLng: [mapDoc.metadata.originLatLng[0], mapDoc.metadata.originLatLng[1]],
    bounds: computePayloadBounds(cleanPayload),
    metadata: cleanMetadata,
    payload: cleanPayload,
  };

  await setDoc(ref, cloudDoc);

  const localMap: OffNetMap = {
    id: cloudDoc.id,
    creatorUid: cloudDoc.creatorUid,
    name: cloudDoc.name,
    mode: cloudDoc.mode,
    isPermanent: effectivePermanent,
    eventStart: cloudDoc.eventStart,
    ...(typeof cloudDoc.eventStartAt === 'number' ? { eventStartAt: cloudDoc.eventStartAt } : {}),
    eventEnd: cloudDoc.eventEnd,
    ...(typeof cloudDoc.eventEndAt === 'number' ? { eventEndAt: cloudDoc.eventEndAt } : {}),
    ...(typeof cloudDoc.deleteAfterAt === 'number'
      ? { deleteAfterAt: cloudDoc.deleteAfterAt }
      : {}),
    existenceEnd: cloudDoc.existenceEnd,
    ...(typeof cloudDoc.expiresAt === 'number' ? { expiresAt: cloudDoc.expiresAt } : {}),
    version: cloudDoc.version,
    metadata: cloudDoc.metadata,
    payload: cloudDoc.payload,
  };
  await saveCachedMap(localMap);
  return localMap;
}

/**
 * Local-first map loader:
 * 1) Returns unexpired local cached maps immediately with 0 Firestore reads unless `forceNetwork: true`.
 * 2) Otherwise fetches `maps/{mapId}` online, respects organizer `pendingDeleteUntil`, and updates `mapCache`.
 */
export async function fetchMapFromCloud(
  mapId: string,
  options?: FetchCloudMapOptions,
): Promise<FetchCloudMapResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const localRecord = await getCachedMap(mapId, {
    nowMs,
    store: options?.store,
  });
  const online =
    options?.isOnline ??
    (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean'
      ? navigator.onLine
      : true);

  if (localRecord && !options?.forceNetwork) {
    return {
      status: online ? 'cached-local' : 'cached-offline',
      map: localRecord.map,
    };
  }

  const canFetchRemote = Boolean(options?.fetchRemote) || (isFirebaseConfigured && Boolean(db));
  if (!online || !canFetchRemote) {
    return localRecord
      ? { status: 'cached-offline', map: localRecord.map }
      : { status: 'not-found', map: null };
  }

  try {
    let raw: Partial<CloudMapDocument> | null = null;
    if (options?.fetchRemote) {
      raw = await options.fetchRemote(mapId);
    } else if (db) {
      const snap = await getDoc(doc(db, 'maps', mapId));
      raw = snap.exists() ? (snap.data() as Partial<CloudMapDocument>) : null;
    }

    if (!raw) {
      return localRecord
        ? { status: 'cached-offline', map: localRecord.map }
        : { status: 'not-found', map: null };
    }

    const currentUid = auth?.currentUser?.uid ?? null;
    if (
      typeof raw.pendingDeleteUntil === 'number' &&
      raw.pendingDeleteUntil > 0 &&
      raw.creatorUid !== currentUid
    ) {
      return {
        status: 'not-found',
        map: null,
        message: 'This venue map is scheduled for deletion by the organizer.',
      };
    }

    const remoteIsPermanent = raw.isPermanent === true || raw.mode === 'permanent';
    const remoteMap: OffNetMap = {
      id: raw.id || mapId,
      creatorUid: raw.creatorUid || '',
      name: raw.name || mapId,
      mode: remoteIsPermanent ? 'permanent' : 'temporary',
      isPermanent: remoteIsPermanent,
      eventStart: toUnixSeconds(raw.eventStart ?? 0, 0),
      ...(typeof raw.eventStartAt === 'number' ? { eventStartAt: raw.eventStartAt } : {}),
      eventEnd: toUnixSeconds(raw.eventEnd ?? 0, 0),
      ...(!remoteIsPermanent && typeof raw.eventEndAt === 'number'
        ? { eventEndAt: raw.eventEndAt }
        : {}),
      ...(!remoteIsPermanent && typeof raw.deleteAfterAt === 'number'
        ? { deleteAfterAt: raw.deleteAfterAt }
        : {}),
      existenceEnd: toUnixSeconds(raw.existenceEnd ?? 0, 0),
      ...(!remoteIsPermanent && typeof raw.expiresAt === 'number'
        ? { expiresAt: raw.expiresAt }
        : {}),
      ...(typeof raw.pendingDeleteUntil === 'number'
        ? { pendingDeleteUntil: raw.pendingDeleteUntil }
        : {}),
      version: typeof raw.version === 'number' ? raw.version : 1,
      metadata: raw.metadata ?? {
        originLatLng: raw.originLatLng ?? [0, 0],
        northOffsetDeg: 0,
      },
      payload: raw.payload ?? { nodes: [], edges: [], buildings: [] },
    };

    if (isLocalMapExpired(remoteMap, nowMs)) {
      return {
        status: 'expired',
        map: null,
        message: EXPIRED_MAP_NOTICE,
      };
    }

    if (!localRecord) {
      await saveCachedMap(remoteMap, { nowMs, store: options?.store });
      return { status: 'downloaded', map: remoteMap };
    }

    if (remoteMap.version > localRecord.map.version) {
      await saveCachedMap(remoteMap, { nowMs, store: options?.store });
      return { status: 'updated', map: remoteMap };
    }

    return { status: 'up-to-date', map: localRecord.map };
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code === 'permission-denied') {
      if (localRecord && !isLocalMapExpired(localRecord.map)) {
        return {
          status: 'cached-offline',
          map: localRecord.map,
          message: EXPIRED_MAP_NOTICE,
        };
      }
      return {
        status: 'expired',
        map: null,
        message: EXPIRED_MAP_NOTICE,
      };
    }

    if (localRecord) {
      return {
        status: 'cached-offline',
        map: localRecord.map,
        message: err instanceof Error ? err.message : String(err),
      };
    }

    return {
      status: 'not-found',
      map: null,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
