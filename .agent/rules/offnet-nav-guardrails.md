# OffNet Nav — Master Architecture & Design Specification (v1 Outdoor)

## 1. Core Product Identity & Scope
- **Project Name:** OffNet Nav
- **Purpose:** Offline-first Progressive Web App (PWA) for outdoor venue navigation (college fests, open grounds, campuses) with a self-serve Map Studio for organizers and zero-network navigation + private vehicle tracking for visitors.
- **v1 Scope Constraint:** Outdoor venues ONLY. **NO QR code scanners, NO QR checkpoints, and NO printable QR posters** in v1. Positioning relies purely on Satellite GPS + Path Snapping + Step/Compass PDR + 1-Tap "I Am Here" manual reset.

---

## 2. Repository Folder Architecture
- **`Frontend/`** (React / Next.js + TypeScript + Tailwind CSS + PWA Service Worker):
  - `src/app/` or `src/pages/`: Home/Saved Maps, Map Studio Editor, Live Visitor Navigator.
  - `src/components/ui/`: Swiss-transit primitives (1px bordered buttons, flat panels, status tags).
  - `src/components/studio/`: Map Studio canvas (desktop CAD + mobile touch crosshair), Overpass scanner, 12-symbol picker, Inspector, Publish & Share modal.
  - `src/components/nav/`: Vector map renderer, turn-by-turn top banner, 1-tap utility chips, private parking tracker UI.
  - `src/engine/`: Metric projection (`lat/lng` to `x/y` meters), A* pathfinder, `nearestEdgeProjection` connector, Weinberg step detector, GPS Course-Over-Ground + compass fusion, corridor path snapping.
  - `src/storage/`: IndexedDB manager (`idb-keyval` with `schemaVersion`), LocalStorage private parking store, Firestore sync client.
- **`Backend/`** (Zero-cost Firebase Spark Tier + Serverless Automation):
  - `firestore.rules`: Creator-only write/edit security rules + `existenceEnd` automatic read cutoff.
  - `firebase.json` & `firestore.indexes.json`: Firebase project configuration.
  - `scripts/cleanup-expired-maps.mjs`: Node.js cleanup script triggered daily by GitHub Actions to delete temporary maps past `existenceEnd + 24 hours`.
  - `.github/workflows/daily-purge.yml`: Free scheduled cron workflow.

---

## 3. Strict UI & Visual Design System (Swiss Transit / Architectural Drafting)
**CRITICAL DESIGN RULES — DO NOT VIOLATE:**
1. **NO AI Gradients:** Zero purple/blue/mesh gradients anywhere.
2. **NO Heavy Drop Shadows or Glassmorphism:** Flat matte surfaces only. Depth is created strictly via `1px solid` hairline borders (`#D8D5CC` or `#111111`).
3. **Sharp Geometry:** Minimal corner radius (`2px` to `4px` max). No bubbly rounded card grids.
4. **Typography:** Geometric sans (`Outfit` / `Inter`) for UI and headings; `JetBrains Mono` for distances (`45m`), coordinates, and version badges (`LIVE · v1`).

### Exact Locked Color Palette
- **Primary Canvas / Paper Background:** `#F7F6F2` (Warm Alabaster / Cartographic Paper)
- **Secondary Surface / Studio Backdrop:** `#ECEAE4` (Warm Stone Gray)
- **Building Footprints:** `#E3E0D7` with `#C8C4B8` `1px` outline
- **Primary Ink / Text / Active Borders:** `#111111` (Ink Black)
- **Accent 1 — Signal Vermilion (`#E63900`):** Active walking route line, live heading cone, bounding-box scan frame, expiry countdown badges (`ENDS IN 2D`).
- **Accent 2 — Transit Blue (`#0055FF`):** Primary CTA buttons (`+ New Map`, `Publish & Share`), active vehicle pin (`My Vehicle`), selected map elements.
- **Accent 3 — Emerald (`#0F8A4B`):** `READY` / `OFFLINE READY` badges, `LIVE · v1` status, `Graph Check: OK`, and `Share via WhatsApp` button.

### 12-Icon Geometric Transit Symbol Library (Monochrome High-Contrast Badges)
Every location pin uses one of these 12 crisp vector badges:
1. `Stage` (Star in circle)
2. `Food` (Crossed fork & knife)
3. `Water` (Water droplet)
4. `Washroom` (`WC` rounded square)
5. `First Aid` (Medical cross in square)
6. `Registration` (Desk & person silhouette)
7. `Help` (`i` info circle)
8. `Parking` (`P` square)
9. `Charging` (Lightning bolt)
10. `Gate` (Entry arrow & pillar)
11. `Stairs` (Step profile)
12. `Emergency` (Exit door & running figure)

---

## 4. Data Schemas (Firebase & Client Storage)

### A. Firestore `maps/{mapId}` (Single-Document Architecture)
Entire map payload is compressed into **1 Firestore document** (~80–150 KB) so 10,000 visitor downloads = 10,000 reads (protecting the 50,000/day free Spark quota).
```json
{
  "id": "techfest26",
  "creatorUid": "firebase_auth_uid",
  "name": "MBIT TechFest 2026",
  "mode": "temporary",
  "eventStart": 1796544000,
  "eventEnd": 1796716800,
  "existenceEnd": 1796716800,
  "version": 1,
  "metadata": {
    "originLatLng": [22.5234, 72.9182],
    "northOffsetDeg": 0
  },
  "payload": {
    "nodes": [
      { "id": "n1", "x": 0.0, "y": 0.0, "type": "junction" },
      { "id": "n2", "x": 45.2, "y": 72.5, "type": "poi", "label": "Main Stage", "category": "Stage", "entryNodeId": "n1" }
    ],
    "edges": [
      { "id": "e1", "from": "n1", "to": "n2", "distance": 42.1, "accessible": true, "closed": false }
    ],
    "buildings": [
      { "id": "b1", "name": "Admin Block", "points": [{ "x": 10.1, "y": 20.4 }] }
    ]
  }
}


B. IndexedDB offnet_maps (Visitor Offline Storage)
Stores downloaded maps locally with schemaVersion: 1.

Auto-deletes temporary maps from IndexedDB when Date.now() > existenceEnd + 86400000 (24 hours after existenceEnd).

Never displays a global public directory; Home screen shows only maps saved locally by the user.

C. LocalStorage offnet_parking_{mapId} (100% Private Device-Only)
Never synced to Firebase.

JSON
{
  "mapId": "techfest26",
  "x": -15.4,
  "y": 8.2,
  "note": "Opposite Neem Tree, Row 3",
  "timestamp": 1796545320
}
5. Complete Functional Flows & Edge-Case Solutions
Flow 1: Organizer Auth, Map Lifecycle & Sharing
Auth: Firebase Google Sign-In. Only request.auth.uid == resource.data.creatorUid can update or delete a map.

Two Modes:

temporary: Organizer picks Event Start and Event End. Map is downloadable immediately upon publishing. At existenceEnd, Firestore security rules block public reads immediately; creator sees a 24-hour countdown (Auto-deletes in 19h 40m) with options to export .json backup or convert to Permanent before auto-purge.

permanent: Never expires.

Differential Versioning: Every edit increments version (v1 -> v2). Online visitors fetch only the lightweight version check first and re-download the full doc only if remote.version > local.version.

Share & Publish Panel: Displays LIVE · v1, read-only URL (?map=techfest26), 1-tap Copy Link, and Share via WhatsApp (https://wa.me/?text=...).

Flow 2: Map Studio (Desktop CAD + Mobile Field Mapping)
Region Scanner: Drag bounding box up to 2 km × 2 km. Query OpenStreetMap Overpass API with 2-mirror fallback (overpass-api.de -> overpass.kumi.systems, 8s timeout).

"Start With Blank Canvas" Fallback: If Overpass times out or venue is an unmapped open ground, lock center GPS coordinates and open blank metric grid immediately so organizer can drop pins first and connect approximate paths between them.

Graph Compiler & Magnetic Snap:

Convert (lat, lng) to local (x, y) meters.

Auto-split intersecting paths within 1.5m into shared junction nodes.

Snap drawn path endpoints within 3m (desktop) / 24px (mobile touch) to existing pins.

Compute nearestEdgeProjection for pins placed inside buildings/tents so A* routes to the nearest road entry point + dotted last-mile connector.

Block Path Tool: Sets closed: true on edges so A* dynamically routes around barricades.

Mobile Studio Adaptations: Fixed center crosshair (+) for thumb pinning, bottom tool strip, slide-up Symbol & Date sheet, and Walk-to-Draw GPS path recorder.

Flow 3: Visitor PWA & Offline Navigation
In-App Browser Guard: Detect WhatsApp/Instagram webviews and show a top banner: "Open in Chrome / Safari to Save Offline" so IndexedDB isn't trapped in a temporary webview sandbox.

Initial Position Lock: Request 3-second satellite GPS fix on map open (works offline); if unavailable, show 1-tap "Tap Your Current Location on Map" (I Am Here crosshair).

Sensor Fusion & Anti-Interference:

Weinberg accelerometer peak step detector + corridor path-snapping onto nearest closed: false edge.

Magnetic Interference Fix: When walking speed > 1.2 m/s, override raw magnetometer compass with GPS Course-Over-Ground so steel stages/speakers don't spin the arrow.

iOS Safari DeviceMotionEvent.requestPermission() triggered cleanly on "Start Navigation" tap, with graceful fallback to Static Route Mode if denied.

Guidance UI:

Flush top ink-black (#111111) turn-by-turn banner (45m Turn Left at Food Court) + subtle vibration 10m before turns.

1-tap utility chips below search (Washroom, Water, First Aid, Stage, Exit) routing to the shortest path distance.

Private Vehicle Parking Tracker:

Tap + Park Pin (GPS snap or manual map tap + optional 3-word note) -> saved to LocalStorage.

Chip changes to Transit Blue My Vehicle. Tapping routes via A* to nearest road point + dashed straight-line bearing pointer for the final 15–30m inside open parking lots. Prompts Reached Vehicle? Clear Pin within 5m.