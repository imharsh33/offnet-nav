# OffNet Nav — Zero-Hardware, Offline-First Venue Navigation PWA

OffNet Nav is a zero-hardware, offline-first Progressive Web App (PWA) for navigating outdoor venues such as college fests, campuses, fairgrounds, and open-air events—requiring **no beacons, QR checkpoints, or continuous internet connectivity**.

Organizers scan or draft a venue map in minutes and share a single link. Visitors open the link once to cache the venue graph and basemap tiles offline, then navigate with live GPS, step/compass dead-reckoning, and path snapping even when cellular networks drop out.

---

## Key Features

### Organizer Map Studio
- **Live GPS + Overpass OSM Scan:** Lock onto live GPS coordinates (or search/pan any location) and scan up to a `2 km × 2 km` bounding box via OpenStreetMap Overpass API with multi-mirror fallback (`overpass.private.coffee`, `overpass-api.de`, `maps.mail.ru`), plus a blank-canvas fallback for unmapped grounds.
- **Custom Walking Path Editor:** Draw, split, edit, mark wheelchair accessibility (`accessible`), or block (`closed`) walking paths on an OpenLayers metric grid with automatic intersection splitting (`1.5m`) and magnetic endpoint snapping.
- **POI Placement:** Place categorized Points of Interest (Stage, Food, Water, Washroom, First Aid, Parking, Gate, Custom emoji/image badges, etc.) with automatic nearest walkable road/path entry projection.
- **5-Minute Undo Safety:** Deleting a published cloud map triggers a 5-minute reversible cooldown (`pendingDeleteUntil`), hiding the public link immediately while allowing one-tap **Undo** before permanent deletion. Temporary event maps also retain a 4-day post-event window (`deleteAfterAt`).

### Visitor Offline Mode
- **IndexedDB Street + Esri Satellite Caching:** Downloads the compiled venue graph (`offnet_maps` IndexedDB store) and pre-caches OpenStreetMap Street (`z15–z18`) and Esri World Imagery Satellite (`z15–z18`) tiles (`offnet_tile_cache` IndexedDB store) for 100% offline rendering.
- **A\* & Wheelchair Routing:** Computes shortest walkable routes with an accessible-only toggle that avoids non-accessible edges (such as stairs) and dynamically routes around organizer-blocked paths.
- **8m T-Junction Auto-Bridging:** Automatically bridges near-miss path endpoints onto nearby walkable segments within `8m` during graph compilation (`bridgeNearMissJunctions`) so slightly disconnected intersections remain routable.
- **Multi-Fix Averaged `MY PIN` & Private Parking:** Drop custom visitor waypoints (`MY PIN`) using inverse-variance weighted multi-fix GPS averaging (or manual crosshair placement) and save a device-only private vehicle pin (`offnet_parking_{mapId}` in `localStorage`)—never uploaded to the cloud.

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite (`vite-plugin-pwa`), Tailwind CSS v4
- **Mapping & Spatial Data:** OpenLayers (`ol`), OpenStreetMap Overpass API, Esri World Imagery
- **Offline Storage:** IndexedDB (`idb-keyval`), `localStorage`, Workbox Service Worker
- **Backend / Cloud Sync:** Firebase Authentication (Google Sign-In) & Cloud Firestore (single-document map sync), plus optional Firebase Admin SDK scheduled cleanup (`Backend/scripts/cleanup-expired-maps.mjs`)

---

## Quick Local Setup

### 1. Install Dependencies
```bash
cd Frontend
npm install
```

### 2. Configure Environment Variables
Copy the example environment file and add your Firebase Web App credentials:
```bash
cp .env.example .env
```
*(On Windows PowerShell: `Copy-Item .env.example .env`)*

Update `Frontend/.env` with your Firebase project values:
```env
VITE_FIREBASE_API_KEY=your_api_key_here
VITE_FIREBASE_AUTH_DOMAIN=your_project_id.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your_project_id
VITE_FIREBASE_STORAGE_BUCKET=your_project_id.firebasestorage.app
VITE_FIREBASE_MESSAGING_SENDER_ID=your_messaging_sender_id
VITE_FIREBASE_APP_ID=your_app_id
```

### 3. Run the Development Server
```bash
npm run dev
```

### 4. Production Build Check
```bash
npm run build
```

---

## Project Structure

- `Frontend/` — React + TypeScript + OpenLayers PWA (`src/engine/`, `src/components/`, `src/pages/`, `src/services/`, `src/storage/`, `src/utils/`)
- `Backend/` — Firestore security rules (`firestore.rules`), indexes (`firestore.indexes.json`), and scheduled expired-map cleanup script (`scripts/cleanup-expired-maps.mjs`)
