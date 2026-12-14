import { publishMapToCloud } from '../services/mapCloud';
import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDocs,
  query,
  updateDoc,
  where,
} from 'firebase/firestore';
import { requireFirestore } from '../lib/firebase';
import type { OffNetMap } from '../types/map';
import { purgeUnsharedVenueTilesOffline } from '../utils/offlineTileCache';
import {
  deleteCachedMap,
  getCachedMap,
  isLocalMapExpired,
  listCachedMaps,
} from './mapCache';

export const ORGANIZER_DELETE_COOLDOWN_MS = 5 * 60 * 1000;
const PENDING_DELETES_STORAGE_KEY = 'offnet_pending_deletes';

export function readPendingDeletes(): Record<string, number> {
  if (typeof window === 'undefined' || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(PENDING_DELETES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingDeletes(map: Record<string, number>): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    if (Object.keys(map).length === 0) {
      window.localStorage.removeItem(PENDING_DELETES_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PENDING_DELETES_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota errors
  }
}

export async function scheduleRemoteMapDeletion(
  mapId: string,
  nowMs = Date.now(),
): Promise<number> {
  const pendingDeleteUntil = nowMs + ORGANIZER_DELETE_COOLDOWN_MS;
  const current = readPendingDeletes();
  current[mapId] = pendingDeleteUntil;
  writePendingDeletes(current);

  try {
    const firestore = requireFirestore();
    await updateDoc(doc(firestore, 'maps', mapId), { pendingDeleteUntil });
  } catch {
    // Local cooldown persists in localStorage even if offline
  }
  return pendingDeleteUntil;
}

export async function cancelScheduledRemoteMapDeletion(mapId: string): Promise<void> {
  const current = readPendingDeletes();
  if (mapId in current) {
    delete current[mapId];
    writePendingDeletes(current);
  }
  try {
    const firestore = requireFirestore();
    await updateDoc(doc(firestore, 'maps', mapId), {
      pendingDeleteUntil: deleteField(),
    });
  } catch {
    // Ignore transient network errors
  }
}

export async function publishMapToFirestore(
  map: OffNetMap,
): Promise<OffNetMap> {
  return publishMapToCloud(map, map.creatorUid);
}

export async function listCreatorMaps(creatorUid: string): Promise<OffNetMap[]> {
  const firestore = requireFirestore();
  const q = query(collection(firestore, 'maps'), where('creatorUid', '==', creatorUid));
  const snap = await getDocs(q);
  const nowMs = Date.now();
  const localPending = readPendingDeletes();
  let pendingDirty = false;
  const activeMaps: OffNetMap[] = [];
  const expiredMaps: OffNetMap[] = [];
  const purgeTasks: Array<Promise<unknown>> = [];

  for (const d of snap.docs) {
    const map = d.data() as OffNetMap;
    const pendingUntil =
      typeof map.pendingDeleteUntil === 'number' && map.pendingDeleteUntil > 0
        ? map.pendingDeleteUntil
        : localPending[map.id];

    const isPermanentMap = map.isPermanent === true || map.mode === 'permanent';
    const isPendingExpired = typeof pendingUntil === 'number' && nowMs >= pendingUntil;
    const isRetentionExpired = !isPermanentMap && isLocalMapExpired(map, nowMs);

    if (isPendingExpired || isRetentionExpired) {
      if (map.id in localPending) {
        delete localPending[map.id];
        pendingDirty = true;
      }
      expiredMaps.push(map);
      purgeTasks.push(
        deleteDoc(doc(firestore, 'maps', map.id)).catch(() => {}),
        deleteCachedMap(map.id).catch(() => {}),
      );
      continue;
    }

    if (typeof pendingUntil === 'number' && pendingUntil > nowMs) {
      if (localPending[map.id] !== pendingUntil) {
        localPending[map.id] = pendingUntil;
        pendingDirty = true;
      }
      activeMaps.push({ ...map, pendingDeleteUntil: pendingUntil });
    } else {
      activeMaps.push(map);
    }
  }

  if (expiredMaps.length > 0) {
    for (const exp of expiredMaps) {
      purgeTasks.push(purgeUnsharedVenueTilesOffline(exp, activeMaps).catch(() => {}));
    }
  }

  if (pendingDirty) {
    writePendingDeletes(localPending);
  }
  if (purgeTasks.length > 0) {
    await Promise.all(purgeTasks);
  }

  return activeMaps.sort((a, b) => b.eventStart - a.eventStart);
}

export async function convertTemporaryToPermanent(map: OffNetMap): Promise<OffNetMap> {
  const {
    eventEndAt: _endAt,
    deleteAfterAt: _delAt,
    expiresAt: _exp,
    ...rest
  } = map;
  return publishMapToCloud(
    {
      ...rest,
      mode: 'permanent',
      isPermanent: true,
    },
    map.creatorUid,
  );
}

export async function deleteRemoteMap(
  mapId: string,
  knownMap?: OffNetMap | null,
): Promise<void> {
  let deletedMap = knownMap ?? null;
  if (!deletedMap) {
    try {
      deletedMap = (await getCachedMap(mapId))?.map ?? null;
    } catch {
      deletedMap = null;
    }
  }

  const firestore = requireFirestore();
  await deleteDoc(doc(firestore, 'maps', mapId));

  const currentPending = readPendingDeletes();
  if (mapId in currentPending) {
    delete currentPending[mapId];
    writePendingDeletes(currentPending);
  }

  let remainingMaps: OffNetMap[] = [];
  try {
    remainingMaps = (await listCachedMaps())
      .map((r) => r.map)
      .filter((m) => m.id !== mapId);
  } catch {
    remainingMaps = [];
  }

  await deleteCachedMap(mapId);
  if (deletedMap) {
    await purgeUnsharedVenueTilesOffline(deletedMap, remainingMaps).catch(() => {});
  }
}

export function exportMapAsJson(map: OffNetMap): string {
  return JSON.stringify(map, null, 2);
}
