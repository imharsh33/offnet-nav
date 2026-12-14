import type { CustomVisitorMark, PrivateParkingPin } from '../types/map';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function getParkingStorageKey(mapId: string): string {
  return `offnet_parking_${mapId}`;
}

export function getMarksStorageKey(mapId: string): string {
  return `offnet_marks_${mapId}`;
}

function resolveStorage(storage?: KeyValueStorage): KeyValueStorage | null {
  if (storage) return storage;
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage;
  }
  return null;
}

export function getPrivateParkingPin(
  mapId: string,
  storage?: KeyValueStorage,
): PrivateParkingPin | null {
  const store = resolveStorage(storage);
  if (!store) return null;

  const raw = store.getItem(getParkingStorageKey(mapId));
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<PrivateParkingPin>;
    if (
      typeof parsed.x !== 'number' ||
      typeof parsed.y !== 'number' ||
      typeof parsed.timestamp !== 'number'
    ) {
      return null;
    }
    return {
      mapId,
      x: parsed.x,
      y: parsed.y,
      note: typeof parsed.note === 'string' && parsed.note.trim() ? parsed.note.trim() : undefined,
      timestamp: parsed.timestamp,
    };
  } catch {
    return null;
  }
}

export function savePrivateParkingPin(
  pin: Omit<PrivateParkingPin, 'timestamp'> & { timestamp?: number },
  storage?: KeyValueStorage,
): PrivateParkingPin {
  const store = resolveStorage(storage);
  const record: PrivateParkingPin = {
    mapId: pin.mapId,
    x: Number(pin.x.toFixed(2)),
    y: Number(pin.y.toFixed(2)),
    note: pin.note?.trim() ? pin.note.trim() : undefined,
    timestamp: pin.timestamp ?? Math.floor(Date.now() / 1000),
  };

  if (store) {
    store.setItem(getParkingStorageKey(pin.mapId), JSON.stringify(record));
  }
  return record;
}

export function clearPrivateParkingPin(
  mapId: string,
  storage?: KeyValueStorage,
): void {
  const store = resolveStorage(storage);
  if (!store) return;
  store.removeItem(getParkingStorageKey(mapId));
}

export function getCustomVisitorMarks(
  mapId: string,
  storage?: KeyValueStorage,
): CustomVisitorMark[] {
  const store = resolveStorage(storage);
  if (!store) return [];

  const marks: CustomVisitorMark[] = [];
  const raw = store.getItem(getMarksStorageKey(mapId));
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (
            item &&
            typeof item.id === 'string' &&
            typeof item.name === 'string' &&
            typeof item.x === 'number' &&
            Number.isFinite(item.x) &&
            typeof item.y === 'number' &&
            Number.isFinite(item.y)
          ) {
            const rawEntry = (item as { entryPoint?: { x?: unknown; y?: unknown } }).entryPoint;
            const entryPoint =
              rawEntry &&
              typeof rawEntry.x === 'number' &&
              Number.isFinite(rawEntry.x) &&
              typeof rawEntry.y === 'number' &&
              Number.isFinite(rawEntry.y)
                ? { x: rawEntry.x, y: rawEntry.y }
                : undefined;
            marks.push({
              id: item.id,
              mapId,
              name: item.name.trim() || 'Saved Spot',
              x: item.x,
              y: item.y,
              ...(entryPoint ? { entryPoint } : {}),
              timestamp: typeof item.timestamp === 'number' ? item.timestamp : Math.floor(Date.now() / 1000),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt marks JSON
    }
  }

  // Include legacy single parking pin if not yet stored in marks list
  const legacy = getPrivateParkingPin(mapId, store);
  if (
    legacy &&
    !marks.some((m) => Math.abs(m.x - legacy.x) < 0.05 && Math.abs(m.y - legacy.y) < 0.05)
  ) {
    marks.unshift({
      id: `mark_legacy_${legacy.timestamp}`,
      mapId,
      name: legacy.note || 'My Vehicle',
      x: legacy.x,
      y: legacy.y,
      timestamp: legacy.timestamp,
    });
  }

  return marks;
}

export function addCustomVisitorMark(
  mark: Omit<CustomVisitorMark, 'id' | 'timestamp'> & { id?: string; timestamp?: number },
  storage?: KeyValueStorage,
): CustomVisitorMark[] {
  const store = resolveStorage(storage);
  const existing = getCustomVisitorMarks(mark.mapId, store ?? undefined);
  const entryPoint =
    mark.entryPoint &&
    Number.isFinite(mark.entryPoint.x) &&
    Number.isFinite(mark.entryPoint.y)
      ? {
          x: Number(mark.entryPoint.x.toFixed(2)),
          y: Number(mark.entryPoint.y.toFixed(2)),
        }
      : undefined;
  const record: CustomVisitorMark = {
    id: mark.id ?? `mark_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    mapId: mark.mapId,
    name: mark.name.trim() || 'Saved Spot',
    x: Number(mark.x.toFixed(2)),
    y: Number(mark.y.toFixed(2)),
    ...(entryPoint ? { entryPoint } : {}),
    timestamp: mark.timestamp ?? Math.floor(Date.now() / 1000),
  };
  const next = [record, ...existing];
  if (store) {
    store.setItem(getMarksStorageKey(mark.mapId), JSON.stringify(next));
  }
  return next;
}

export function deleteCustomVisitorMark(
  mapId: string,
  markId: string,
  storage?: KeyValueStorage,
): CustomVisitorMark[] {
  const store = resolveStorage(storage);
  const existing = getCustomVisitorMarks(mapId, store ?? undefined);
  const target = existing.find((m) => m.id === markId);
  const next = existing.filter((m) => m.id !== markId);

  if (store) {
    store.setItem(getMarksStorageKey(mapId), JSON.stringify(next));
    const legacy = getPrivateParkingPin(mapId, store);
    if (
      legacy &&
      target &&
      Math.abs(legacy.x - target.x) < 0.05 &&
      Math.abs(legacy.y - target.y) < 0.05
    ) {
      clearPrivateParkingPin(mapId, store);
    }
  }
  return next;
}
