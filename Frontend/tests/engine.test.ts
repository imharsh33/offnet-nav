import assert from 'node:assert/strict';
import test from 'node:test';
import type { UseStore } from 'idb-keyval';

import {
  compileGraph,
  latLngToMeters,
  metersToLatLng,
  nearestEdgeProjection,
  simplifyPolylineRDP,
  buildNodeLookup,
} from '../src/engine/graphCompiler.ts';
import {
  MAX_OSM_BUILDINGS,
  MAX_OSM_EDGES,
  MAX_OSM_POIS,
  OVERPASS_MIRRORS,
  OVERPASS_PROXY_PATH,
  clampBoundingBoxTo2Km,
  fetchOsmVenueArea,
  parseOverpassElements,
  scanVenueWithOverpass,
} from '../src/engine/overpassScanner.ts';
import { findShortestPath } from '../src/engine/pathfinder.ts';
import {
  PositioningController,
  computeAdaptiveGpsAlpha,
  computeInverseVariancePosition,
  extractCompassHeadingDeg,
  requestStrictLiveGpsFix,
  findNearestOutdoorNode,
  fuseHeading,
  isPointInsideBuilding,
  projectPointOnPolyline,
  resolveOutdoorAnchoredPosition,
  sampleBestGpsFix,
  snapToWalkableCorridor,
  stepHeadingToward,
  WeinbergStepDetector,
} from '../src/engine/positioning.ts';
import {
  MAP_EXPIRY_GRACE_MS,
  getCachedMap,
  isLocalMapExpired,
  purgeExpiredCachedMaps,
  resolveEventRetentionStatus,
  saveCachedMap,
  syncMapWithDifferentialCheck,
} from '../src/storage/mapCache.ts';
import {
  addCustomVisitorMark,
  clearPrivateParkingPin,
  deleteCustomVisitorMark,
  getCustomVisitorMarks,
  getPrivateParkingPin,
  savePrivateParkingPin,
} from '../src/storage/parkingStorage.ts';
import {
  EVENT_CLOUD_RETENTION_MS,
  computeEventExpiresAtMs,
  fetchMapFromCloud,
} from '../src/services/mapCloud.ts';
import {
  buildTileUrl,
  cacheVenueTilesOffline,
  clampPxPerMeterToResolutionLimit,
  computeOfflineMaxResolution,
  computeVenueTileList,
  ensureStreetTileCacheMigrated,
  formatTileBytes,
  makeTileCacheKey,
  parseTileCoordsFromUrl,
  purgeUnsharedVenueTilesOffline,
  tileCoordsIntersectBounds,
} from '../src/utils/offlineTileCache.ts';
import type { OffNetMap } from '../src/types/map.ts';

test('equirectangular projection round-trips within millimeters', () => {
  const origin: [number, number] = [22.5234, 72.9182];
  const target: [number, number] = [22.5241, 72.9195];
  const local = latLngToMeters(target, origin);
  assert.ok(local.x > 100 && local.y > 50);
  const back = metersToLatLng(local, origin);
  assert.ok(Math.abs(back[0] - target[0]) < 1e-6);
  assert.ok(Math.abs(back[1] - target[1]) < 1e-6);
});

test('compileGraph splits crossing paths and links off-road POIs via nearestEdgeProjection', () => {
  const compiled = compileGraph({
    nodes: [
      { id: 'a', x: 0, y: 0, type: 'junction' },
      { id: 'b', x: 20, y: 0, type: 'junction' },
      { id: 'c', x: 10, y: -10, type: 'junction' },
      { id: 'd', x: 10, y: 10, type: 'junction' },
      {
        id: 'tent',
        x: 15,
        y: 8,
        type: 'poi',
        label: 'First Aid Tent',
        category: 'First Aid',
      },
    ],
    edges: [
      { id: 'e1', from: 'a', to: 'b', distance: 20, accessible: true, closed: false },
      { id: 'e2', from: 'c', to: 'd', distance: 20, accessible: true, closed: false },
    ],
    buildings: [],
  });

  // Crossing at (10, 0) creates shared junction and splits e1 & e2 into 4 edges,
  // then First Aid Tent at (15, 8) projects onto (10, 8) along c-d splitting again.
  const crossJunction = compiled.nodes.find(
    (n) => n.type === 'junction' && Math.abs(n.x - 10) < 0.1 && Math.abs(n.y) < 0.1,
  );
  assert.ok(crossJunction, 'expected shared junction at crossing (10, 0)');

  const tent = compiled.nodes.find((n) => n.id === 'tent');
  assert.ok(tent && tent.type === 'poi' && tent.entryNodeId, 'expected POI entryNodeId');
  const entryNode = compiled.nodes.find((n) => n.id === tent.entryNodeId)!;
  assert.ok(Math.abs(entryNode.x - 10) < 0.2 && Math.abs(entryNode.y - 8) < 0.2);

  // Farther than 30m should return null from nearestEdgeProjection
  const lookup = buildNodeLookup(compiled.nodes);
  assert.equal(nearestEdgeProjection({ x: 100, y: 100 }, compiled.edges, lookup, 30), null);
});

test('A* routes around closed edges and supports hybrid last-mile parking', () => {
  const payload = compileGraph({
    nodes: [
      { id: 'n1', x: 0, y: 0, type: 'junction' },
      { id: 'n2', x: 30, y: 0, type: 'junction' },
      { id: 'n3', x: 0, y: 20, type: 'junction' },
      { id: 'n4', x: 30, y: 20, type: 'junction' },
      {
        id: 'stage',
        x: 35,
        y: 20,
        type: 'poi',
        label: 'Main Stage',
        category: 'Stage',
      },
    ],
    edges: [
      { id: 'direct', from: 'n1', to: 'n2', distance: 30, accessible: true, closed: true },
      { id: 'left', from: 'n1', to: 'n3', distance: 20, accessible: true, closed: false },
      { id: 'top', from: 'n3', to: 'n4', distance: 30, accessible: true, closed: false },
      { id: 'right', from: 'n4', to: 'n2', distance: 20, accessible: true, closed: false },
    ],
    buildings: [],
  });

  const route = findShortestPath(payload, { nodeId: 'n1' }, { kind: 'node', nodeId: 'stage' });
  assert.equal(route.reachable, true);
  assert.ok(!route.nodeIds.includes('n2'), 'must avoid closed shortcut to n2');
  assert.ok(route.lastMile && route.lastMile.distance >= 4.9);

  // Open-lot parking pin 18m off-road
  const parkingRoute = findShortestPath(
    payload,
    { x: 1, y: 1 },
    { kind: 'point', point: { x: 30, y: 38 }, label: 'My Vehicle' },
  );
  assert.equal(parkingRoute.reachable, true);
  assert.ok(parkingRoute.lastMile && Math.abs(parkingRoute.lastMile.distance - 18) < 0.5);
});

test('Overpass scanner clamps 2km box, falls back across 2 mirrors, and opens Blank Canvas', async () => {
  const clamped = clampBoundingBoxTo2Km({
    south: 22.4,
    west: 72.8,
    north: 22.6,
    east: 73.0,
  });
  const metersSpan =
    latLngToMeters([clamped.box.north, clamped.box.east], clamped.center).y * 2;
  assert.ok(metersSpan <= 2001);

  const statusMessages: string[] = [];
  const calls: string[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    calls.push(String(url));
    assert.ok(String(url).includes('?data='));
    assert.equal(init?.headers, undefined);
    if (calls.length === 1) {
      throw new Error('primary timeout');
    }
    return new Response(
      JSON.stringify({
        elements: [
          { type: 'node', id: 1, lat: 22.5234, lon: 72.9182 },
          { type: 'node', id: 2, lat: 22.5238, lon: 72.9182 },
          { type: 'node', id: 3, lat: 22.5238, lon: 72.9186 },
          { type: 'node', id: 4, lat: 22.5234, lon: 72.9186 },
          { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'footway' } },
          { type: 'way', id: 20, nodes: [1, 2, 3, 4, 1] },
          {
            type: 'relation',
            id: 30,
            tags: { building: 'yes', name: 'Main Block' },
            members: [{ type: 'way', ref: 20, role: 'outer' }],
          },
        ],
      }),
      { status: 200 },
    );
  };

  const okScan = await scanVenueWithOverpass(
    { south: 22.52, west: 72.91, north: 22.526, east: 72.922 },
    {
      fetchImpl: fakeFetch,
      timeoutMs: 200,
      onStatus: (m) => statusMessages.push(m),
    },
  );
  assert.equal(calls.length, 2);
  assert.ok(statusMessages.some((m) => m.includes('retrying mirror')));
  assert.equal(okScan.source, 'overpass');
  assert.equal(okScan.payload.edges.length, 1);
  assert.equal(okScan.payload.buildings.length, 1);
  assert.equal(okScan.payload.buildings[0].name, 'Main Block');

  // Block (0, 0) Null Island without calling fetch
  let nullIslandFetched = false;
  const nullScan = await fetchOsmVenueArea(0, 0, 750, {
    fetchImpl: async () => {
      nullIslandFetched = true;
      return new Response('{}');
    },
  });
  assert.equal(nullIslandFetched, false);
  assert.equal(nullScan.source, 'blank-canvas');

  const blankScan = await scanVenueWithOverpass(
    { south: 22.52, west: 72.91, north: 22.526, east: 72.922 },
    {
      fetchImpl: async () => new Response(JSON.stringify({ elements: [] }), { status: 200 }),
    },
  );
  assert.equal(blankScan.source, 'blank-canvas');
  assert.equal(blankScan.payload.edges.length, 0);

  const amenityScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    fetchImpl: async (url) => {
      const decoded = decodeURIComponent(String(url).split('?data=')[1] ?? '');
      assert.ok(decoded.includes('way["building"]('));
      assert.ok(decoded.endsWith('out geom;'));
      return new Response(
        JSON.stringify({
          elements: [
            {
              type: 'way',
              id: 10,
              geometry: [
                { lat: 22.5234, lon: 72.9182 },
                { lat: 22.5238, lon: 72.9182 },
              ],
              tags: { highway: 'footway' },
            },
            {
              type: 'node',
              id: 3,
              lat: 22.5235,
              lon: 72.9183,
              tags: { amenity: 'toilets' },
            },
            {
              type: 'node',
              id: 4,
              lat: 22.5236,
              lon: 72.9183,
              tags: { amenity: 'drinking_water' },
            },
            {
              type: 'node',
              id: 5,
              lat: 22.5237,
              lon: 72.9183,
              tags: { barrier: 'gate', name: 'North Gate' },
            },
            {
              type: 'way',
              id: 99,
              geometry: [
                { lat: 22.5234, lon: 72.9182 },
                { lat: 22.5238, lon: 72.9182 },
              ],
              tags: { highway: 'motorway' },
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(amenityScan.source, 'overpass');
  assert.ok(!amenityScan.payload.edges.some((e) => e.id.startsWith('e_osm_99_')));
  assert.equal(amenityScan.payload.edges.length, 4);

  // Verify 1x automatic retry on HTTP 504 on same mirror
  let retryCalls = 0;
  const retryScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    fetchImpl: async (url) => {
      retryCalls++;
      if (retryCalls === 1) {
        assert.ok(String(url).includes('overpass.private.coffee'));
        return new Response('Gateway Timeout', { status: 504 });
      }
      assert.ok(String(url).includes('overpass.private.coffee'));
      return new Response(
        JSON.stringify({
          elements: [
            { type: 'node', id: 1, lat: 22.5234, lon: 72.9182 },
            { type: 'node', id: 2, lat: 22.5238, lon: 72.9182 },
            { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'footway' } },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(retryCalls, 2);
  assert.equal(retryScan.source, 'overpass');
  const washroom = amenityScan.payload.nodes.find(
    (n) => n.type === 'poi' && n.category === 'Washroom',
  );
  const water = amenityScan.payload.nodes.find(
    (n) => n.type === 'poi' && n.category === 'Water',
  );
  const gate = amenityScan.payload.nodes.find(
    (n) => n.type === 'poi' && n.category === 'Gate' && n.label === 'North Gate',
  );
  assert.ok(washroom && water && gate, 'expected Washroom, Water, and Gate landmark pins');

  // Verify XML <remark> response does not throw JSON syntax error and falls through to next mirror
  let xmlCalls = 0;
  const xmlFallbackScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    fetchImpl: async () => {
      xmlCalls++;
      if (xmlCalls === 1) {
        return new Response(
          '<?xml version="1.0" encoding="UTF-8"?><osm><remark>runtime error: Query timed out</remark></osm>',
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          elements: [
            { type: 'node', id: 1, lat: 22.5234, lon: 72.9182 },
            { type: 'node', id: 2, lat: 22.5238, lon: 72.9182 },
            { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'footway' } },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(xmlCalls, 2);
  assert.equal(xmlFallbackScan.source, 'overpass');

  // Verify HTML <p><strong>Error</strong>...</p> reason is preserved when all mirrors fail
  const htmlErrorScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    fetchImpl: async () =>
      new Response(
        '<html><body><p><strong>Error</strong>: line 1: parse error</p></body></html>',
        { status: 400 },
      ),
  });
  assert.equal(htmlErrorScan.source, 'blank-canvas');
  assert.ok(htmlErrorScan.fallbackReason?.includes('parse error'));

  // Reject NaN / non-number coordinates cleanly without calling fetch
  let nanFetched = false;
  const nanScan = await fetchOsmVenueArea(Number.NaN, 72.9182, 600, {
    fetchImpl: async () => {
      nanFetched = true;
      return new Response('{}');
    },
  });
  assert.equal(nanFetched, false);
  assert.equal(nanScan.source, 'blank-canvas');

  // Verify /api/overpass 502/504 Upstream timeout does NOT abort and falls through to direct GET mirror
  const proxy502Urls: string[] = [];
  const proxy502FallbackScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    mirrors: [OVERPASS_PROXY_PATH, ...OVERPASS_MIRRORS],
    fetchImpl: async (url) => {
      const s = String(url);
      proxy502Urls.push(s);
      if (s.startsWith(OVERPASS_PROXY_PATH)) {
        return new Response(JSON.stringify({ error: 'Network error: Upstream timeout' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          elements: [
            { type: 'node', id: 1, lat: 22.5234, lon: 72.9182 },
            { type: 'node', id: 2, lat: 22.5238, lon: 72.9182 },
            { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'footway' } },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(proxy502Urls.length, 2);
  assert.ok(proxy502Urls[0].startsWith(OVERPASS_PROXY_PATH));
  assert.ok(proxy502Urls[1].startsWith(OVERPASS_MIRRORS[0]));
  assert.equal(proxy502FallbackScan.source, 'overpass');

  // Verify /api/overpass 400 JSON error surfaces exact message without fallback
  let proxyErrCalls = 0;
  const proxyErrScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    mirrors: [OVERPASS_PROXY_PATH, ...OVERPASS_MIRRORS],
    fetchImpl: async (url) => {
      proxyErrCalls++;
      assert.ok(String(url).startsWith(`${OVERPASS_PROXY_PATH}?data=`));
      return new Response(JSON.stringify({ error: 'Missing Overpass query parameter: data' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  assert.equal(proxyErrCalls, 1);
  assert.equal(proxyErrScan.source, 'blank-canvas');
  assert.equal(proxyErrScan.fallbackReason, 'Missing Overpass query parameter: data');

  // Verify HTML SPA fallback from /api/overpass falls back to direct GET mirror
  const fallbackUrls: string[] = [];
  const htmlProxyFallbackScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
    mirrors: [OVERPASS_PROXY_PATH, ...OVERPASS_MIRRORS],
    fetchImpl: async (url) => {
      const s = String(url);
      fallbackUrls.push(s);
      if (s.startsWith(OVERPASS_PROXY_PATH)) {
        return new Response('<!doctype html><html><body>SPA</body></html>', { status: 200 });
      }
      return new Response(
        JSON.stringify({
          elements: [
            { type: 'node', id: 1, lat: 22.5234, lon: 72.9182 },
            { type: 'node', id: 2, lat: 22.5238, lon: 72.9182 },
            { type: 'way', id: 10, nodes: [1, 2], tags: { highway: 'footway' } },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(fallbackUrls.length, 2);
  assert.ok(fallbackUrls[0].startsWith(OVERPASS_PROXY_PATH));
  assert.ok(fallbackUrls[1].startsWith(OVERPASS_MIRRORS[0]));
  assert.equal(htmlProxyFallbackScan.source, 'overpass');

  // Verify valid <osm> XML response is parsed into walkways, buildings, and landmarks
  const originalDomParser = (globalThis as { DOMParser?: unknown }).DOMParser;
  try {
    (globalThis as { DOMParser?: unknown }).DOMParser = class {
      parseFromString(xml: string) {
        type XmlNode = {
          tagName: string;
          attrs: Record<string, string>;
          children: XmlNode[];
          getAttribute: (k: string) => string | null;
        };
        const parseAttrs = (raw: string): Record<string, string> => {
          const out: Record<string, string> = {};
          for (const m of raw.matchAll(/([a-zA-Z0-9_:-]+)="([^"]*)"/g)) {
            out[m[1]] = m[2];
          }
          return out;
        };
        const makeNode = (tagName: string, attrs: Record<string, string>): XmlNode => ({
          tagName,
          attrs,
          children: [],
          getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
        });
        const allNodes: XmlNode[] = [];
        const stack: XmlNode[] = [];
        for (const m of xml.matchAll(/<(\/?)([a-zA-Z0-9_:-]+)([^>]*?)(\/?)>/g)) {
          const isClosing = m[1] === '/';
          const tagName = m[2];
          const selfClosing = m[4] === '/';
          if (isClosing) {
            stack.pop();
            continue;
          }
          const node = makeNode(tagName, parseAttrs(m[3]));
          allNodes.push(node);
          if (stack.length > 0) stack[stack.length - 1].children.push(node);
          if (!selfClosing) stack.push(node);
        }
        return {
          getElementsByTagName: (tag: string) =>
            allNodes.filter((n) => n.tagName.toLowerCase() === tag.toLowerCase()),
        };
      }
    };

    const xmlPayload = `<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="Overpass API">
  <note>The data included in this document is from www.openstreetmap.org. The data is made available under ODbL.</note>
  <node id="101" lat="22.5234" lon="72.9182"/>
  <node id="102" lat="22.5238" lon="72.9182"/>
  <node id="103" lat="22.5236" lon="72.9184">
    <tag k="amenity" v="drinking_water"/>
  </node>
  <way id="201">
    <nd ref="101"/>
    <nd ref="102"/>
    <tag k="highway" v="footway"/>
  </way>
  <way id="202">
    <nd lat="22.5234" lon="72.9183"/>
    <nd lat="22.5236" lon="72.9183"/>
    <nd lat="22.5236" lon="72.9185"/>
    <nd lat="22.5234" lon="72.9185"/>
    <tag k="building" v="yes"/>
    <tag k="name" v="Science Wing"/>
  </way>
</osm>`;

    const xmlScan = await fetchOsmVenueArea(22.5234, 72.9182, 600, {
      fetchImpl: async () => new Response(xmlPayload, { status: 200 }),
    });
    assert.equal(xmlScan.source, 'overpass');
    assert.equal(xmlScan.payload.buildings.length, 1);
    assert.equal(xmlScan.payload.buildings[0].name, 'Science Wing');
    assert.ok(
      xmlScan.payload.nodes.some((n) => n.type === 'poi' && n.category === 'Water'),
    );
    assert.ok(xmlScan.payload.edges.length >= 2);
  } finally {
    if (originalDomParser === undefined) {
      delete (globalThis as { DOMParser?: unknown }).DOMParser;
    } else {
      (globalThis as { DOMParser?: unknown }).DOMParser = originalDomParser;
    }
  }

  // Verify dense campus scan caps (400 buildings, 800 path edges, 150 POIs) and filters NaN/degenerate geometry fast
  const denseElements: Parameters<typeof parseOverpassElements>[0] = [];
  for (let i = 0; i < 450; i++) {
    const d = i * 0.00001;
    denseElements.push({
      type: 'way',
      id: 1000 + i,
      geometry: [
        { lat: 22.52 + d, lon: 72.918 },
        { lat: 22.52 + d, lon: 72.9182 },
        { lat: 22.52005 + d, lon: 72.9182 },
      ],
      tags: { building: 'yes', name: `B-${i}` },
    });
  }
  // Degenerate <3-point building and NaN building should be skipped
  denseElements.push({
    type: 'way',
    id: 9991,
    geometry: [
      { lat: 22.523, lon: 72.918 },
      { lat: 22.5231, lon: 72.9181 },
    ],
    tags: { building: 'yes' },
  });
  denseElements.push({
    type: 'way',
    id: 9992,
    geometry: [
      { lat: Number.NaN, lon: 72.918 },
      { lat: 22.5231, lon: 72.9181 },
      { lat: 22.5232, lon: 72.9182 },
    ],
    tags: { building: 'yes' },
  });
  for (let i = 0; i < 450; i++) {
    const lat = 22.52 + i * 0.000015;
    denseElements.push({
      type: 'way',
      id: 2000 + i,
      geometry: [
        { lat, lon: 72.9178 },
        { lat, lon: 72.9181 },
        { lat, lon: 72.9184 },
      ],
      tags: { highway: 'footway' },
    });
  }
  for (let i = 0; i < 200; i++) {
    denseElements.push({
      type: 'node',
      id: 5000 + i,
      lat: 22.523 + i * 0.00001,
      lon: 72.9182,
      tags: { amenity: 'toilets', name: `WC-${i}` },
    });
  }

  const t0 = performance.now();
  const densePayload = parseOverpassElements(denseElements, [22.5234, 72.9182]);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 1000, `Expected dense Overpass compile < 1000ms, got ${elapsedMs}ms`);
  assert.equal(densePayload.buildings.length, MAX_OSM_BUILDINGS);
  assert.ok(densePayload.edges.length >= MAX_OSM_EDGES && densePayload.edges.length <= MAX_OSM_EDGES * 2);
  const densePois = densePayload.nodes.filter((n) => n.type === 'poi');
  assert.equal(densePois.length, MAX_OSM_POIS);
  assert.ok(densePayload.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y)));
});

test('Positioning fuses GPS Course-Over-Ground > 1.2 m/s and detects Weinberg steps', () => {
  const slow = fuseHeading({
    compassHeadingDeg: 42,
    gpsCourseDeg: 185,
    speedMps: 0.9,
  });
  assert.equal(slow.source, 'compass');
  assert.equal(slow.headingDeg, 42);

  const walking = fuseHeading({
    compassHeadingDeg: 42,
    gpsCourseDeg: 185,
    speedMps: 1.35,
  });
  assert.equal(walking.source, 'gps-cog');
  assert.equal(walking.headingDeg, 185);

  const detector = new WeinbergStepDetector();
  const samples = [9.8, 9.8, 12.8, 13.5, 11.2, 8.1, 7.6, 8.9, 9.8];
  let steps = 0;
  samples.forEach((az, idx) => {
    const res = detector.processSample(0, 0, az, idx * 80);
    if (res.detected) {
      steps++;
      assert.ok(res.stepLengthMeters >= 0.35 && res.stepLengthMeters <= 1.15);
    }
  });
  assert.equal(steps, 1);

  const snapped = snapToWalkableCorridor(
    { x: 10, y: 4 },
    {
      nodes: [
        { id: 'a', x: 0, y: 0, type: 'junction' },
        { id: 'b', x: 20, y: 0, type: 'junction' },
      ],
      edges: [{ id: 'e1', from: 'a', to: 'b', distance: 20, accessible: true, closed: false }],
      buildings: [],
    },
  );
  assert.equal(snapped.snapped, true);
  assert.deepEqual(snapped.point, { x: 10, y: 0 });
});

test('sampleBestGpsFix rejects (0,0), picks lowest accuracy, and stops early <= 25m', async () => {
  let cleared = false;
  const fix = await sampleBestGpsFix({
    collectMs: 400,
    targetAccuracyMeters: 25,
    geolocation: {
      watchPosition(onSuccess) {
        queueMicrotask(() => {
          onSuccess({
            coords: { latitude: 0, longitude: 0, accuracy: 5 },
          } as GeolocationPosition);
          onSuccess({
            coords: { latitude: 22.523, longitude: 72.918, accuracy: 180 },
          } as GeolocationPosition);
          onSuccess({
            coords: { latitude: 22.5234, longitude: 72.9182, accuracy: 14 },
          } as GeolocationPosition);
        });
        return 7;
      },
      clearWatch() {
        cleared = true;
      },
    },
  });
  assert.equal(fix.ok, true);
  assert.equal(cleared, true);
  assert.equal(fix.accuracyMeters, 14);
  assert.deepEqual(fix.latLng, [22.5234, 72.9182]);

  // Stage 2 fallback when high-accuracy returns POSITION_UNAVAILABLE (code 2)
  const fallbackFix = await sampleBestGpsFix({
    collectMs: 400,
    geolocation: {
      watchPosition(_onSuccess, onError) {
        queueMicrotask(() =>
          onError?.({ code: 2, message: 'unavailable' } as GeolocationPositionError),
        );
        return 1;
      },
      clearWatch() {},
      getCurrentPosition(onSuccess) {
        onSuccess({
          coords: { latitude: 22.521, longitude: 72.919, accuracy: 140 },
        } as GeolocationPosition);
      },
    },
  });
  assert.equal(fallbackFix.ok, true);
  assert.equal(fallbackFix.accuracyMeters, 140);

  // Actionable error.code === 1 message
  const deniedFix = await sampleBestGpsFix({
    collectMs: 400,
    geolocation: {
      watchPosition(_onSuccess, onError) {
        queueMicrotask(() =>
          onError?.({ code: 1, message: 'denied' } as GeolocationPositionError),
        );
        return 2;
      },
      clearWatch() {},
    },
  });
  assert.equal(deniedFix.ok, false);
  assert.ok(deniedFix.reason?.includes('Location permission blocked'));

  // Fast network/Wi-Fi fallback when watchPosition does not respond indoors
  let capturedFallbackOpts: PositionOptions | undefined;
  const silentWatchFix = await sampleBestGpsFix({
    collectMs: 60,
    geolocation: {
      watchPosition() {
        return 9;
      },
      clearWatch() {},
      getCurrentPosition(onSuccess, _onError, opts) {
        capturedFallbackOpts = opts;
        onSuccess({
          coords: { latitude: 22.522, longitude: 72.918, accuracy: 65 },
        } as GeolocationPosition);
      },
    },
  });
  assert.equal(silentWatchFix.ok, true);
  assert.equal(silentWatchFix.accuracyMeters, 65);
  assert.equal(capturedFallbackOpts?.enableHighAccuracy, false);
  assert.equal(capturedFallbackOpts?.maximumAge, 60_000);
  assert.equal(capturedFallbackOpts?.timeout, 4000);
});

test('Indoor bypass detects building polygons, snaps to outdoor road, and resumes outdoors <= 30m', () => {
  const payload = {
    nodes: [
      { id: 'inside_j', x: 5, y: 5, type: 'junction' as const },
      { id: 'stage_poi', x: 2, y: 2, type: 'poi' as const, label: 'Hall', category: 'Stage' as const },
      { id: 'road_a', x: 20, y: 4, type: 'junction' as const },
      { id: 'road_b', x: 20, y: 24, type: 'junction' as const },
      { id: 'far_gate', x: 50, y: 0, type: 'poi' as const, label: 'East Gate', category: 'Gate' as const },
    ],
    edges: [
      { id: 'e_road', from: 'road_a', to: 'road_b', distance: 20, accessible: true, closed: false },
    ],
    buildings: [
      {
        id: 'b_main',
        name: 'Academic Block',
        points: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 10 },
          { x: 0, y: 10 },
        ],
      },
    ],
  };

  assert.equal(isPointInsideBuilding(5, 5, payload.buildings), true);
  assert.equal(isPointInsideBuilding(20, 5, payload.buildings), false);

  const outdoor = findNearestOutdoorNode(5, 5, payload.nodes, payload.buildings, payload.edges);
  assert.equal(outdoor?.id, 'road_a');

  // Inside building with crisp GPS still bypasses to outside road
  const indoorSnap = resolveOutdoorAnchoredPosition({ x: 5, y: 5 }, 12, payload);
  assert.equal(indoorSnap.indoorBypassed, true);
  assert.deepEqual(indoorSnap.point, { x: 20, y: 4 });

  // Outside building with accuracy > 30m also snaps to outside road
  const controller = new PositioningController({
    originLatLng: [22.5234, 72.9182],
    payload,
  });
  controller.applyGpsFix({ x: 18, y: 14 }, 55);
  const lowAccState = controller.getState();
  assert.equal(lowAccState.indoorBypassed, true);
  assert.deepEqual(lowAccState.position, { x: 20, y: 4 });

  // Moving outside all buildings with accuracy <= 30m resumes live corridor tracking
  controller.applyGpsFix({ x: 19.5, y: 14 }, 14);
  const outdoorState = controller.getState();
  assert.equal(outdoorState.indoorBypassed, false);
  assert.deepEqual(outdoorState.position, { x: 20, y: 14 });

  // Empty Blank Grid (no buildings or outdoor roads yet) anchors YOU at (0, 0) without indoor bypass
  const blankGridAnchor = resolveOutdoorAnchoredPosition({ x: 0, y: 0 }, 85, {
    nodes: [],
    edges: [],
    buildings: [],
  });
  assert.equal(blankGridAnchor.indoorBypassed, false);
  assert.deepEqual(blankGridAnchor.point, { x: 0, y: 0 });
});

test('RDP simplifies walking paths, low-speed GPS heading freezes < 0.5 m/s, and path snap uses 3.5m/6.5m hysteresis', () => {
  const simplified = simplifyPolylineRDP(
    [
      { x: 0, y: 0 },
      { x: 5, y: 0.4 },
      { x: 10, y: -0.3 },
      { x: 15, y: 8 },
      { x: 20, y: 8.1 },
      { x: 25, y: 8 },
    ],
    2.0,
  );
  assert.deepEqual(simplified, [
    { x: 0, y: 0 },
    { x: 10, y: -0.3 },
    { x: 15, y: 8 },
    { x: 25, y: 8 },
  ]);

  const stationary = fuseHeading({
    compassHeadingDeg: null,
    gpsCourseDeg: 140,
    speedMps: 0.25,
  });
  assert.equal(stationary.source, 'static');

  const slowMoving = fuseHeading({
    compassHeadingDeg: null,
    gpsCourseDeg: 140,
    speedMps: 0.7,
  });
  assert.equal(slowMoving.source, 'gps-cog');
  assert.equal(slowMoving.headingDeg, 140);

  const hystController = new PositioningController({
    originLatLng: [22.5234, 72.9182],
    payload: {
      nodes: [
        { id: 'r1', x: 0, y: 0, type: 'junction' },
        { id: 'r2', x: 50, y: 0, type: 'junction' },
      ],
      edges: [{ id: 'e1', from: 'r1', to: 'r2', distance: 50, accessible: true, closed: false }],
      buildings: [],
    },
  });
  // Snap engages <= 3.5m
  hystController.applyGpsFix({ x: 10, y: 2.0 }, 8);
  assert.equal(hystController.getState().snapped, true);
  assert.deepEqual(hystController.getState().position, { x: 10, y: 0 });

  // Walking slightly off-path within 6.5m keeps snap engaged (no rapid toggle)
  hystController.applyGpsFix({ x: 12, y: 6.5 }, 8); // adaptive alpha(8)=0.45 -> EMA y = 4.025m (3.5..6.5)
  assert.equal(hystController.getState().snapped, true);

  // Moving > 6.5m off-path releases snap back to continuous smoothed coordinates
  hystController.applyGpsFix({ x: 14, y: 12 }, 8); // EMA y = 0.45*12 + 0.55*4.025 = 7.61m > 6.5
  assert.equal(hystController.getState().snapped, false);
  assert.ok((hystController.getState().position?.y ?? 0) > 6.5);
});

test('IndexedDB differential sync & 24h purge and LocalStorage parking tracker', async () => {
  // Mock idb-keyval UseStore in-memory
  const mem = new Map<IDBValidKey, unknown>();
  const mockStore: UseStore = async (_txMode, callback) => {
    const fakeStore = {
      get: (k: IDBValidKey) => ({ result: mem.get(k) }),
    };
    return callback(fakeStore as unknown as IDBObjectStore);
  };
  // Use direct mapCache helpers via a minimal IDBObjectStore-compatible shim
  const idbMem = new Map<string, unknown>();
  const shimStore: UseStore = (_mode, cb) => {
    const tx = {
      oncomplete: null as null | (() => void),
      onerror: null as null | (() => void),
      onabort: null as null | (() => void),
      error: null,
    };
    const fakeObjectStore = {
      transaction: tx,
      get(key: string) {
        const req = { result: idbMem.get(key), error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put(val: unknown, key: string) {
        idbMem.set(key, val);
        const req = { result: key, error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
      delete(key: string) {
        idbMem.delete(key);
        const req = { result: undefined, error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
      openCursor() {
        const keys = Array.from(idbMem.keys());
        let idx = 0;
        const req: { result: unknown; error: null; onsuccess: null | (() => void) } = {
          result: null,
          error: null,
          onsuccess: null,
        };
        const advance = () => {
          if (idx >= keys.length) {
            req.result = null;
            queueMicrotask(() => {
              req.onsuccess?.();
              tx.oncomplete?.();
            });
            return;
          }
          const key = keys[idx++];
          req.result = {
            key,
            value: idbMem.get(key),
            continue: advance,
          };
          queueMicrotask(() => req.onsuccess?.());
        };
        advance();
        return req;
      },
    };
    return Promise.resolve(cb(fakeObjectStore as unknown as IDBObjectStore));
  };
  void mem;
  void mockStore;

  const baseMap: OffNetMap = {
    id: 'techfest26',
    creatorUid: 'u1',
    name: 'TechFest',
    mode: 'temporary',
    eventStart: 1000,
    eventEnd: 2000,
    existenceEnd: 2000,
    version: 1,
    metadata: { originLatLng: [22.52, 72.91], northOffsetDeg: 0 },
    payload: { nodes: [], edges: [], buildings: [] },
  };

  await saveCachedMap(baseMap, { nowMs: 1_500_000, store: shimStore });
  const sameVer = await syncMapWithDifferentialCheck('techfest26', {
    nowMs: 1_500_000,
    store: shimStore,
    isOnline: true,
    fetchRemoteMap: async () => baseMap,
  });
  assert.equal(sameVer.status, 'up-to-date');

  const newerVer = await syncMapWithDifferentialCheck('techfest26', {
    nowMs: 1_500_000,
    store: shimStore,
    isOnline: true,
    fetchRemoteMap: async () => ({ ...baseMap, version: 2 }),
  });
  assert.equal(newerVer.status, 'updated');
  assert.equal(newerVer.map?.version, 2);

  // Kept throughout 4-day post-event retention window
  const midGrace = await purgeExpiredCachedMaps({
    nowMs: 2000 * 1000 + 86401 * 1000,
    store: shimStore,
  });
  assert.deepEqual(midGrace, []);
  assert.ok((await getCachedMap('techfest26', { nowMs: 2000 * 1000 + 86401 * 1000, store: shimStore })) !== null);

  // Purge once past eventEnd + 4 days (MAP_EXPIRY_GRACE_MS)
  const purged = await purgeExpiredCachedMaps({
    nowMs: 2000 * 1000 + MAP_EXPIRY_GRACE_MS + 1000,
    store: shimStore,
  });
  assert.deepEqual(purged, ['techfest26']);
  assert.equal(await getCachedMap('techfest26', { store: shimStore }), null);

  // Private LocalStorage parking tracker
  const kv = new Map<string, string>();
  const mockLs = {
    getItem: (k: string) => kv.get(k) ?? null,
    setItem: (k: string, v: string) => {
      kv.set(k, v);
    },
    removeItem: (k: string) => {
      kv.delete(k);
    },
  };
  savePrivateParkingPin(
    { mapId: 'techfest26', x: -15.4, y: 8.2, note: 'Opposite Neem Tree' },
    mockLs,
  );
  assert.equal(kv.has('offnet_parking_techfest26'), true);
  const loaded = getPrivateParkingPin('techfest26', mockLs);
  assert.equal(loaded?.note, 'Opposite Neem Tree');
  clearPrivateParkingPin('techfest26', mockLs);
  assert.equal(getPrivateParkingPin('techfest26', mockLs), null);

  // Multi-mark custom visitor marks (add, list, delete)
  const marksAfterAdd = addCustomVisitorMark(
    { mapId: 'techfest26', name: 'Bike Gate B', x: 12.34, y: -5.67 },
    mockLs,
  );
  assert.equal(marksAfterAdd.length, 1);
  assert.equal(marksAfterAdd[0].name, 'Bike Gate B');
  assert.equal(getCustomVisitorMarks('techfest26', mockLs).length, 1);
  const marksAfterDelete = deleteCustomVisitorMark(
    'techfest26',
    marksAfterAdd[0].id,
    mockLs,
  );
  assert.equal(marksAfterDelete.length, 0);
});

test('GPS filter rejects >25m & >6 m/s teleports, prioritizes 6m active route, uses >=2m displacement & directed route heading, and caps smoothing at 150°/s', () => {
  assert.equal(computeAdaptiveGpsAlpha(4), 0.45);
  assert.ok(Math.abs(computeAdaptiveGpsAlpha(18) - 5 / 18) < 1e-6);
  assert.equal(computeAdaptiveGpsAlpha(45), 0.15);

  const controller = new PositioningController({
    originLatLng: [22.5234, 72.9182],
    payload: {
      nodes: [
        { id: 'r1', x: 0, y: 0, type: 'junction' },
        { id: 'r2', x: 40, y: 0, type: 'junction' },
        { id: 's1', x: 0, y: 6, type: 'junction' },
        { id: 's2', x: 40, y: 6, type: 'junction' },
      ],
      edges: [
        { id: 'route_e', from: 'r1', to: 'r2', distance: 40, accessible: true, closed: false },
        { id: 'side_e', from: 's1', to: 's2', distance: 40, accessible: true, closed: false },
      ],
      buildings: [],
    },
  });

  // Active East-bound route along y=0
  controller.setActiveRoute([
    { x: 0, y: 0 },
    { x: 40, y: 0 },
  ]);

  // Initial valid fix at (10, 4.5): closer to side_e (1.5m) than route_e (4.5m),
  // but <= 6.0m active-route priority snaps onto route_e at (10, 0) & aims East (90 deg)!
  controller.applyGpsFix({ x: 10, y: 4.5 }, 5, 0.2, null, 1000);
  assert.deepEqual(controller.getState().position, { x: 10, y: 0 });
  assert.equal(controller.getState().snapped, true);
  assert.ok(Math.abs(controller.getState().headingDeg - 90) < 0.5);

  // Reject noisy > 25m update once a valid fix exists
  controller.applyGpsFix({ x: 35, y: 4.5 }, 30, 0.5, null, 3000);
  assert.deepEqual(controller.getState().position, { x: 10, y: 0 });

  // Reject > 6 m/s impossible teleport (15m in 1s = 15 m/s)
  controller.applyGpsFix({ x: 25, y: 4.5 }, 5, 1.0, null, 2000);
  assert.deepEqual(controller.getState().position, { x: 10, y: 0 });

  // Genuine Northward displacement >= 2.0m at >= 0.7 m/s overrides stationary compass/route angle
  const routeProj = projectPointOnPolyline({ x: 10, y: 4.5 }, [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
  ]);
  assert.ok(routeProj && Math.abs((routeProj.forwardBearingDeg ?? 0) - 90) < 0.5);

  controller.applyGpsFix({ x: 10, y: 12 }, 4, 1.2, null, 8000); // alpha(4)=0.45 -> y=7.875m (>2m N)
  assert.ok(controller.getState().headingDeg < 5 || controller.getState().headingDeg > 355);

  // Screen orientation compensation + rate-limited 150°/sec angular smoothing
  const fakeWindow = { screen: { orientation: { angle: 90 } } };
  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = fakeWindow;
  try {
    const compensated = extractCompassHeadingDeg({
      alpha: 0,
    } as unknown as DeviceOrientationEvent);
    assert.equal(compensated, 90);
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
  }

// Note: re-import addCustomVisitorMark cleanly alongside parking helpers above
  // Over 100ms at 150°/sec, max step is 15° along shortest arc
  assert.equal(stepHeadingToward(350, 90, 100, 150), 5);
  assert.equal(stepHeadingToward(350, 355, 100, 150), 355);
});

test('offlineTileCache caps satellite at z18, supports desiredBounds & size formatting, clears stale street/sat19 tiles, and computes 5-day expiry', async () => {
  const streetUrl = buildTileUrl('street', 17, 92105, 57184);
  const satUrl = buildTileUrl('satellite', 17, 92105, 57184);
  assert.equal(streetUrl, 'https://tile.openstreetmap.org/17/92105/57184.png');
  assert.deepEqual(parseTileCoordsFromUrl('street', streetUrl), { z: 17, x: 92105, y: 57184 });
  assert.deepEqual(parseTileCoordsFromUrl('satellite', satUrl), { z: 17, x: 92105, y: 57184 });
  assert.equal(makeTileCacheKey('satellite', 17, 92105, 57184), 'satellite_17_92105_57184');
  assert.equal(formatTileBytes(512 * 1024), '512 KB');
  assert.equal(formatTileBytes(2.5 * 1024 * 1024), '2.5 MB');

  assert.equal(
    computeEventExpiresAtMs('temporary', 10_000),
    10_000 * 1000 + EVENT_CLOUD_RETENTION_MS,
  );
  assert.equal(computeEventExpiresAtMs('permanent', 10_000), undefined);

  const specs = computeVenueTileList(
    [22.5234, 72.9182],
    {
      nodes: [
        { id: 'a', x: -10, y: -10, type: 'junction' },
        { id: 'b', x: 10, y: 10, type: 'junction' },
      ],
      edges: [{ id: 'e', from: 'a', to: 'b', distance: 28, accessible: true, closed: false }],
      buildings: [],
    },
    150,
    [15, 16, 17, 18, 19],
  );
  const streetZoomSet = new Set(specs.filter((s) => s.layer === 'street').map((s) => s.z));
  const satZoomSet = new Set(specs.filter((s) => s.layer === 'satellite').map((s) => s.z));
  assert.deepEqual(Array.from(streetZoomSet).sort(), [15, 16, 17, 18]);
  assert.deepEqual(Array.from(satZoomSet).sort(), [15, 16, 17, 18]);

  const sampleStreet = specs.find((s) => s.layer === 'street' && s.z === 17);
  assert.ok(
    sampleStreet &&
      tileCoordsIntersectBounds(sampleStreet.z, sampleStreet.x, sampleStreet.y, {
        minLat: 22.522,
        maxLat: 22.525,
        minLng: 72.917,
        maxLng: 72.92,
      }),
  );
  assert.equal(
    tileCoordsIntersectBounds(17, 0, 0, {
      minLat: 22.522,
      maxLat: 22.525,
      minLng: 72.917,
      maxLng: 72.92,
    }),
    false,
  );

  const boundedSpecs = computeVenueTileList(
    [22.5234, 72.9182],
    {
      nodes: [
        { id: 'a', x: -800, y: -800, type: 'junction' },
        { id: 'b', x: 800, y: 800, type: 'junction' },
      ],
      edges: [{ id: 'e', from: 'a', to: 'b', distance: 2260, accessible: true, closed: false }],
      buildings: [],
    },
    150,
    [15, 16, 17, 18, 19],
    { minLat: 22.523, maxLat: 22.524, minLng: 72.918, maxLng: 72.919 },
  );
  const fullSpecs = computeVenueTileList(
    [22.5234, 72.9182],
    {
      nodes: [
        { id: 'a', x: -800, y: -800, type: 'junction' },
        { id: 'b', x: 800, y: 800, type: 'junction' },
      ],
      edges: [{ id: 'e', from: 'a', to: 'b', distance: 2260, accessible: true, closed: false }],
      buildings: [],
    },
  );
  assert.ok(boundedSpecs.length > 0 && boundedSpecs.length < fullSpecs.length / 4);

  // Verify scanBounds fallback priority when desiredBounds is unset, and desiredBounds > scanBounds
  const scanOnlySpecs = computeVenueTileList(
    [22.5234, 72.9182],
    {
      nodes: [
        { id: 'a', x: -800, y: -800, type: 'junction' },
        { id: 'b', x: 800, y: 800, type: 'junction' },
      ],
      edges: [{ id: 'e', from: 'a', to: 'b', distance: 2260, accessible: true, closed: false }],
      buildings: [],
    },
    0,
    [15, 16, 17, 18, 19],
    null,
    { minLat: 22.523, maxLat: 22.524, minLng: 72.918, maxLng: 72.919 },
  );
  assert.equal(scanOnlySpecs.length, boundedSpecs.length);

  // Overpass clipping discards/clips segments extending far outside scanBounds
  const clippedScan = await fetchOsmVenueArea(22.5234, 72.9182, 200, {
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          elements: [
            {
              type: 'way',
              id: 777,
              geometry: [
                { lat: 22.5234, lon: 72.9182 },
                { lat: 22.54, lon: 72.9182 }, // ~1.8km North (outside 200m scan)
              ],
              tags: { highway: 'footway' },
            },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.ok(clippedScan.metadata.scanBounds);
  const maxNorthY = Math.max(...clippedScan.payload.nodes.map((n) => n.y));
  assert.ok(maxNorthY <= 205, `expected clipped road <= 205m, got ${maxNorthY}`);

  const mem = new Map<string, unknown>([
    ['street_17_0_0', { key: 'street_17_0_0', blob: new Blob([]), timestamp: 1 }],
    ['satellite_19_0_0', { key: 'satellite_19_0_0', blob: new Blob([]), timestamp: 1 }],
    ['satellite_17_0_0', { key: 'satellite_17_0_0', blob: new Blob([]), timestamp: 1 }],
  ]);
  const tileStore: UseStore = (_mode, cb) => {
    const tx = { oncomplete: null as null | (() => void) };
    const os = {
      transaction: tx,
      get(key: string) {
        const req = { result: mem.get(key), error: null, onsuccess: null as null | (() => void) };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put(val: unknown, key: string) {
        mem.set(key, val);
        const req = { result: key, error: null, onsuccess: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
      delete(key: string) {
        mem.delete(key);
        const req = { result: undefined, error: null, onsuccess: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
      getAllKeys() {
        const req = {
          result: Array.from(mem.keys()),
          error: null,
          onsuccess: null as null | (() => void),
        };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    };
    return Promise.resolve(cb(os as unknown as IDBObjectStore));
  };

  await ensureStreetTileCacheMigrated(tileStore);
  assert.equal(mem.has('street_17_0_0'), false);
  assert.equal(mem.has('satellite_19_0_0'), false);
  assert.equal(mem.has('satellite_17_0_0'), true);

  let fetchedCount = 0;
  let maxStreetConcurrent = 0;
  let activeStreet = 0;
  let maxSatConcurrent = 0;
  let activeSat = 0;
  const percents: number[] = [];
  const totalEstimates: number[] = [];
  let lastBytes = 0;

  const mockFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    const isStreet = url.includes('tile.openstreetmap.org');
    fetchedCount += 1;
    if (isStreet) {
      activeStreet += 1;
      maxStreetConcurrent = Math.max(maxStreetConcurrent, activeStreet);
    } else {
      activeSat += 1;
      maxSatConcurrent = Math.max(maxSatConcurrent, activeSat);
    }
    await new Promise((r) => setTimeout(r, 2));
    if (isStreet) activeStreet -= 1;
    else activeSat -= 1;
    return {
      ok: true,
      blob: async () => new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' }),
    } as Response;
  }) as unknown as typeof fetch;

  const res = await cacheVenueTilesOffline(
    {
      id: 'tile_test_map',
      metadata: { originLatLng: [22.5234, 72.9182], northOffsetDeg: 0 },
      payload: {
        nodes: [{ id: 'a', x: 0, y: 0, type: 'junction' }],
        edges: [],
        buildings: [],
      },
    },
    {
      store: tileStore,
      streetBatchDelayMs: 5,
      fetchImpl: mockFetch,
      onProgress: (p) => {
        percents.push(p.percent);
        totalEstimates.push(p.estimatedTotalBytes);
        lastBytes = p.downloadedBytes;
      },
    },
  );

  assert.equal(res.downloaded, fetchedCount);
  assert.equal(res.downloadedBytes, fetchedCount * 4);
  assert.equal(lastBytes, fetchedCount * 4);
  assert.ok(fetchedCount > 0);
  assert.ok(maxStreetConcurrent <= 3);
  assert.ok(maxSatConcurrent <= 6);
  assert.equal(percents[percents.length - 1], 100);
  // Monotonic non-decreasing totalBytes estimate
  for (let i = 1; i < totalEstimates.length; i++) {
    assert.ok(totalEstimates[i] >= totalEstimates[i - 1]);
  }

  // Second run skips all cached tiles cleanly
  const second = await cacheVenueTilesOffline(
    {
      id: 'tile_test_map',
      metadata: { originLatLng: [22.5234, 72.9182], northOffsetDeg: 0 },
      payload: {
        nodes: [{ id: 'a', x: 0, y: 0, type: 'junction' }],
        edges: [],
        buildings: [],
      },
    },
    {
      store: tileStore,
      streetBatchDelayMs: 5,
      fetchImpl: mockFetch,
    },
  );
  assert.equal(second.alreadyCached, fetchedCount);
  assert.equal(second.downloaded, 0);

  // Offline scale limit: computeOfflineMaxResolution & clampPxPerMeterToResolutionLimit
  const offlineRes = computeOfflineMaxResolution(
    { minLat: 22.523, maxLat: 22.5245, minLng: 72.918, maxLng: 72.9195 },
    390,
    720,
  );
  assert.ok(offlineRes !== undefined && offlineRes > 0);
  // Wide desired zoom (px=1 -> wider than offline limit) gets clamped up to minPx
  const clampedWidePx = clampPxPerMeterToResolutionLimit(1, offlineRes, 22.5234);
  assert.ok(clampedWidePx > 1);
  // Tighter zoom (px=12) stays untouched
  assert.equal(clampPxPerMeterToResolutionLimit(12, offlineRes, 22.5234), 12);
  // Online mode (undefined maxResolution) passes through unclamped
  assert.equal(clampPxPerMeterToResolutionLimit(1, undefined, 22.5234), 1);
});

test('8m T-junction bridge prevents block detours and >=32deg + <4m merge keeps immediate first turn', () => {
  // Street bottom (0,0)-(60,0); block loop goes around top (0,50)-(60,50);
  // T-junction spur drops down at x=30 stopping 6m short at (30,6).
  const uncompiledPayload = {
    nodes: [
      { id: 'b1', x: 0, y: 0, type: 'junction' as const },
      { id: 'b2', x: 60, y: 0, type: 'junction' as const },
      { id: 't1', x: 0, y: 50, type: 'junction' as const },
      { id: 't2', x: 60, y: 50, type: 'junction' as const },
      { id: 'midTop', x: 30, y: 50, type: 'junction' as const },
      { id: 'spurEnd', x: 30, y: 6, type: 'junction' as const },
      { id: 'chamferA', x: 10, y: 0, type: 'junction' as const },
      { id: 'chamferB', x: 11.5, y: 1.5, type: 'junction' as const },
      { id: 'chamferC', x: 11.5, y: 30, type: 'junction' as const },
    ],
    edges: [
      { id: 'eb1', from: 'b1', to: 'chamferA', distance: 10, accessible: true, closed: false },
      { id: 'eb2', from: 'chamferA', to: 'b2', distance: 50, accessible: true, closed: false },
      { id: 'el', from: 'b1', to: 't1', distance: 50, accessible: true, closed: false },
      { id: 'et1', from: 't1', to: 'midTop', distance: 30, accessible: true, closed: false },
      { id: 'et2', from: 'midTop', to: 't2', distance: 30, accessible: true, closed: false },
      { id: 'er', from: 'b2', to: 't2', distance: 50, accessible: true, closed: false },
      { id: 'espur', from: 'midTop', to: 'spurEnd', distance: 44, accessible: true, closed: false },
      // Chamfered corner <4m at chamferA -> chamferB -> chamferC
      { id: 'ech1', from: 'chamferA', to: 'chamferB', distance: 2.12, accessible: true, closed: false },
      { id: 'ech2', from: 'chamferB', to: 'chamferC', distance: 28.5, accessible: true, closed: false },
    ],
    buildings: [],
  };

  // Runtime A* automatically bridges the 6m T-junction gap without looping via t2
  const shortcutRoute = findShortestPath(
    uncompiledPayload,
    { nodeId: 'midTop' },
    { kind: 'point', point: { x: 30, y: 0 }, label: 'MY PIN' },
  );
  assert.equal(shortcutRoute.reachable, true);
  assert.ok(shortcutRoute.totalDistance < 55, `expected bridged <55m route, got ${shortcutRoute.totalDistance}`);

  // Micro-segment <4m at chamferA->chamferB merges into immediate single Turn Left step
  const turnRoute = findShortestPath(
    uncompiledPayload,
    { nodeId: 'b1' },
    { kind: 'node', nodeId: 'chamferC' },
  );
  assert.equal(turnRoute.reachable, true);
  assert.equal(turnRoute.steps[0]?.maneuver, 'left');
});

test('inverse-variance GPS averaging and custom pin 15m entry anchor routing', () => {
  const avg = computeInverseVariancePosition([
    { point: { x: 10, y: 10 }, accuracyMeters: 12 },
    { point: { x: 20, y: 20 }, accuracyMeters: 3 },
    { point: { x: 0, y: 0 }, accuracyMeters: 40 }, // >15m ignored
  ]);
  assert.ok(avg !== null);
  // weight(3m)=1/9 vs weight(12m)=1/144 => avg should sit very close to (20, 20)
  assert.ok(avg.x > 19 && avg.y > 19);

  const mapStoreMap = new Map<string, string>();
  const kv = {
    getItem: (k: string) => mapStoreMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      mapStoreMap.set(k, v);
    },
    removeItem: (k: string) => {
      mapStoreMap.delete(k);
    },
  };
  const savedMarks = addCustomVisitorMark(
    {
      mapId: 'pin_map',
      name: 'My Car',
      x: 20,
      y: 8,
      entryPoint: { x: 20, y: 0 },
    },
    kv,
  );
  assert.equal(savedMarks[0].entryPoint?.x, 20);
  assert.equal(savedMarks[0].entryPoint?.y, 0);

  const pinRoute = findShortestPath(
    compileGraph({
      nodes: [
        { id: 'n1', x: 0, y: 0, type: 'junction' },
        { id: 'n2', x: 40, y: 0, type: 'junction' },
      ],
      edges: [{ id: 'e1', from: 'n1', to: 'n2', distance: 40, accessible: true, closed: false }],
      buildings: [],
    }),
    { nodeId: 'n1' },
    { kind: 'point', point: { x: 20, y: 8 }, entryPoint: savedMarks[0].entryPoint, label: 'My Car' },
  );
  assert.equal(pinRoute.reachable, true);
  assert.equal(pinRoute.lastMile?.from.x, 20);
  assert.equal(pinRoute.lastMile?.from.y, 0);
  assert.equal(pinRoute.lastMile?.distance, 8);
});

function makeFakeUseStore(initialEntries: Array<[string, unknown]> = []): {
  store: UseStore;
  backing: Map<string, unknown>;
} {
  const backing = new Map<string, unknown>(initialEntries);
  const store: UseStore = (_mode, cb) => {
    const tx = {
      oncomplete: null as null | (() => void),
      onerror: null as null | (() => void),
      onabort: null as null | (() => void),
      error: null,
    };
    const fakeObjectStore = {
      transaction: tx,
      get(key: string) {
        const req = { result: backing.get(key), error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
      put(val: unknown, key: string) {
        backing.set(key, val);
        const req = { result: key, error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
      delete(key: string) {
        backing.delete(key);
        const req = { result: undefined, error: null, onsuccess: null as null | (() => void), onerror: null as null | (() => void) };
        queueMicrotask(() => {
          req.onsuccess?.();
          tx.oncomplete?.();
        });
        return req;
      },
    };
    return cb(fakeObjectStore as unknown as IDBObjectStore);
  };
  return { store, backing };
}

test('local-first 0-read venue loading and unshared offline tile purge on delete', async () => {
  const { store: mapStore } = makeFakeUseStore();
  const venueA: OffNetMap = {
    id: 'venue_local_first',
    creatorUid: 'u1',
    name: 'Local Venue',
    mode: 'permanent',
    eventStart: 1000,
    eventEnd: 2000,
    existenceEnd: 2000,
    version: 2,
    metadata: { originLatLng: [22.5234, 72.9182], northOffsetDeg: 0 },
    payload: { nodes: [{ id: 'a', x: 0, y: 0, type: 'junction' }], edges: [], buildings: [] },
  };
  await saveCachedMap(venueA, { store: mapStore });

  let networkCalls = 0;
  const cachedRes = await fetchMapFromCloud('venue_local_first', {
    store: mapStore,
    fetchRemote: async () => {
      networkCalls++;
      return venueA;
    },
  });
  assert.equal(cachedRes.status, 'cached-local');
  assert.equal(networkCalls, 0);

  const checkedRes = await fetchMapFromCloud('venue_local_first', {
    store: mapStore,
    forceNetwork: true,
    fetchRemote: async () => {
      networkCalls++;
      return { ...venueA, version: 3 };
    },
  });
  assert.equal(networkCalls, 1);
  assert.equal(checkedRes.status, 'updated');
  assert.equal(checkedRes.map?.version, 3);

  // Tile purge removes unshared keys while keeping shared keys intact
  const { store: tileStore, backing: tileBacking } = makeFakeUseStore([
    ['__street_osm_v2__', true],
    ['__tile_cache_v3_osm_sat18__', true],
  ]);
  const specsA = computeVenueTileList(venueA.metadata.originLatLng, venueA.payload);
  assert.ok(specsA.length > 0);
  for (const s of specsA) {
    tileBacking.set(makeTileCacheKey(s.layer, s.z, s.x, s.y), { key: 'k', blob: new Blob(['a']), timestamp: 1 });
  }
  const sharedNeighbor: OffNetMap = { ...venueA, id: 'venue_shared' };
  const keptCount = await purgeUnsharedVenueTilesOffline(venueA, [sharedNeighbor], tileStore);
  assert.equal(keptCount, 0);
  const removedCount = await purgeUnsharedVenueTilesOffline(venueA, [], tileStore);
  assert.equal(removedCount, specsA.length);
});

test('requestStrictLiveGpsFix enforces maximumAge=0, highAccuracy=true, and rejects Null Island or denied GPS', async () => {
  let capturedOpts: PositionOptions | undefined;
  const okFix = await requestStrictLiveGpsFix({
    geolocation: {
      getCurrentPosition(success, _err, opts) {
        capturedOpts = opts;
        success({
          coords: { latitude: 23.0225, longitude: 72.5714, accuracy: 9 },
        } as GeolocationPosition);
      },
    },
  });
  assert.equal(capturedOpts?.enableHighAccuracy, true);
  assert.equal(capturedOpts?.maximumAge, 0);
  assert.equal(capturedOpts?.timeout, 10_000);
  assert.equal(okFix.ok, true);
  assert.deepEqual(okFix.latLng, [23.0225, 72.5714]);

  const nullFix = await requestStrictLiveGpsFix({
    geolocation: {
      getCurrentPosition(success) {
        success({
          coords: { latitude: 0, longitude: 0, accuracy: 5 },
        } as GeolocationPosition);
      },
    },
  });
  assert.equal(nullFix.ok, false);

  const deniedFix = await requestStrictLiveGpsFix({
    geolocation: {
      getCurrentPosition(_success, err) {
        err?.({ code: 1, message: 'User denied Geolocation' } as GeolocationPositionError);
      },
    },
  });
  assert.equal(deniedFix.ok, false);
  assert.ok(deniedFix.reason?.includes('permission blocked'));
});

test('4-day post-event retention window, legacy expiresAt handling, and visitor custom pin deletion', async () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const eventEndAt = 10_000_000;
  const deleteAfterAt = eventEndAt + 4 * dayMs;
  const scheduledMap: OffNetMap = {
    id: 'ret_evt',
    creatorUid: 'u1',
    name: 'Expo',
    mode: 'temporary',
    eventStart: 9000,
    eventEnd: 10_000,
    eventEndAt,
    deleteAfterAt,
    existenceEnd: Math.floor(deleteAfterAt / 1000),
    version: 1,
    metadata: { originLatLng: [22.5234, 72.9182], northOffsetDeg: 0 },
    payload: { nodes: [{ id: 'a', x: 0, y: 0, type: 'junction' }], edges: [], buildings: [] },
  };

  // Day +2 after event ended -> kept openable with remainingDays = 2
  const twoDaysLater = eventEndAt + 2 * dayMs;
  const status = resolveEventRetentionStatus(scheduledMap, twoDaysLater);
  assert.equal(status.isEventEnded, true);
  assert.equal(status.inRetentionWindow, true);
  assert.equal(status.isExpiredForDeletion, false);
  assert.equal(status.remainingDays, 2);
  assert.equal(isLocalMapExpired(scheduledMap, twoDaysLater), false);

  // Past deleteAfterAt -> expired for deletion
  assert.equal(isLocalMapExpired(scheduledMap, deleteAfterAt + 1), true);

  // Legacy map with only `expiresAt` treats `expiresAt` as `eventEndAt` + 4 days
  const legacyMap: OffNetMap = {
    id: 'legacy_evt',
    creatorUid: 'u1',
    name: 'Legacy',
    mode: 'temporary',
    eventStart: 1000,
    eventEnd: 2000,
    existenceEnd: 2000,
    expiresAt: 5_000_000,
    version: 1,
    metadata: { originLatLng: [22.5234, 72.9182], northOffsetDeg: 0 },
    payload: { nodes: [], edges: [], buildings: [] },
  };
  const legacyStatus = resolveEventRetentionStatus(legacyMap, 5_000_000 + 3 * dayMs);
  assert.equal(legacyStatus.inRetentionWindow, true);
  assert.equal(legacyStatus.remainingDays, 1);
  assert.equal(isLocalMapExpired(legacyMap, 5_000_000 + 4 * dayMs + 1), true);

  // Permanent Event (`isPermanent: true`) never expires or triggers cleanup even far in the future
  const permanentMap: OffNetMap = {
    ...legacyMap,
    id: 'perm_evt',
    mode: 'temporary',
    isPermanent: true,
  };
  assert.equal(isLocalMapExpired(permanentMap, 999_999_999_999), false);
  assert.equal(resolveEventRetentionStatus(permanentMap, 999_999_999_999).isExpiredForDeletion, false);

  // Visitor Remove Pin cleans custom marks from storage cleanly
  const backing = new Map<string, string>();
  const kv = {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
    removeItem: (k: string) => {
      backing.delete(k);
    },
  };
  const added = addCustomVisitorMark(
    { mapId: 'ret_evt', name: 'Gate B Bike', x: 4, y: 5 },
    kv,
  );
  assert.equal(added.length, 1);
  const afterRemove = deleteCustomVisitorMark('ret_evt', added[0].id, kv);
  assert.equal(afterRemove.length, 0);
  assert.equal(getCustomVisitorMarks('ret_evt', kv).length, 0);
});
