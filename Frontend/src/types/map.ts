export const PIN_CATEGORIES = [
  'Stage',
  'Food',
  'Water',
  'Washroom',
  'First Aid',
  'Registration',
  'Help',
  'Parking',
  'Charging',
  'Gate',
  'Stairs',
  'Emergency',
  'Store',
  'Food Stall',
  'Cafe',
  'Restaurant',
  'Drinking Water',
  'Entry Gate',
  'Exit',
  'Ticket Counter',
  'ATM',
  'Security',
  'Lost & Found',
  'Dustbin',
  'Lounge',
  'Library',
  'Lab',
  'Classroom',
  'Hostel',
  'Sports Ground',
  'Prayer Room',
  'Bus Stop',
  'Auditorium',
  'Exhibition',
  'Workshop',
  'Seminar Hall',
  'Office',
  'Reception',
  'Meeting Room',
  'Cafeteria',
  'Bakery',
  'Juice Bar',
  'Pharmacy',
  'Elevator',
  'Ramp',
  'Shuttle',
  'Taxi Stand',
  'Bike Rack',
  'Lockers',
  'WiFi Zone',
  'Baby Care',
  'Photo Spot',
  'Souvenir',
  'VIP Zone',
  'Media Desk',
  'Fire Point',
  'Assembly Point',
  'Garden',
  'Custom',
] as const;

export type PinCategory = (typeof PIN_CATEGORIES)[number];

export interface CustomPoiIcon {
  kind: 'emoji' | 'image';
  /** 1-2 char glyph/emoji or <=64x64 data URL image. */
  value: string;
}

export type MapMode = 'temporary' | 'permanent';

export interface Point2D {
  x: number;
  y: number;
}

export type LatLngTuple = [number, number];

export interface DesiredBounds {
  minLat: number;
  maxLat: number;
  minLng: number;
  maxLng: number;
}

export interface JunctionNode extends Point2D {
  id: string;
  type: 'junction';
}

export interface PoiNode extends Point2D {
  id: string;
  type: 'poi';
  label: string;
  category: PinCategory;
  customIcon?: CustomPoiIcon;
  /** Nearest road/path entry node produced by nearestEdgeProjection. */
  entryNodeId?: string;
}

export type MapNode = JunctionNode | PoiNode;

export interface MapEdge {
  id: string;
  from: string;
  to: string;
  /** Distance in local meters. */
  distance: number;
  accessible: boolean;
  closed: boolean;
}

export interface MapBuilding {
  id: string;
  name: string;
  points: Point2D[];
}

export interface MapMetadata {
  originLatLng: LatLngTuple;
  northOffsetDeg: number;
  desiredBounds?: DesiredBounds;
  scanBounds?: DesiredBounds;
}

export interface MapPayload {
  nodes: MapNode[];
  edges: MapEdge[];
  buildings: MapBuilding[];
}

/** Single-document Firestore schema at `maps/{mapId}`. */
export interface OffNetMap {
  id: string;
  creatorUid: string;
  name: string;
  mode: MapMode;
  /** True when venue never expires or auto-deletes. */
  isPermanent?: boolean;
  /** Unix epoch seconds. */
  eventStart: number;
  /** Unix epoch milliseconds; scheduled event start timestamp (normalized 00:00:00). */
  eventStartAt?: number;
  /** Unix epoch seconds. */
  eventEnd: number;
  /** Unix epoch milliseconds; scheduled event end timestamp. */
  eventEndAt?: number;
  /** Unix epoch milliseconds; hard deletion timestamp (`eventEndAt + 4 days`). */
  deleteAfterAt?: number;
  /** Unix epoch seconds; Firestore public read cutoff aligned with `deleteAfterAt`. */
  existenceEnd: number;
  /** Legacy Unix epoch milliseconds expiry field (treated as `eventEndAt` if `eventEndAt`/`deleteAfterAt` omitted). */
  expiresAt?: number;
  /** Unix epoch milliseconds; organizer 5-minute reversible delete deadline. */
  pendingDeleteUntil?: number;
  version: number;
  metadata: MapMetadata;
  payload: MapPayload;
}

export const OFFNET_MAP_SCHEMA_VERSION = 1 as const;

/** IndexedDB `offnet_maps` record. */
export interface LocalSavedMap {
  schemaVersion: typeof OFFNET_MAP_SCHEMA_VERSION;
  /** Unix epoch milliseconds. */
  savedAt: number;
  map: OffNetMap;
}

/** Device-only LocalStorage `offnet_parking_{mapId}` record. */
export interface PrivateParkingPin {
  mapId: string;
  x: number;
  y: number;
  note?: string;
  /** Unix epoch seconds. */
  timestamp: number;
}

/** Device-only custom visitor waypoint saved in LocalStorage (`offnet_marks_{mapId}`). */
export interface CustomVisitorMark {
  id: string;
  mapId: string;
  name: string;
  x: number;
  y: number;
  /** Nearest walkable path anchor (<= 15m) captured at pin creation time. */
  entryPoint?: Point2D;
  /** Unix epoch seconds. */
  timestamp: number;
}
