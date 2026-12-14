import type {
  LatLngTuple,
  MapEdge,
  MapNode,
  MapPayload,
  PoiNode,
  Point2D,
} from '../types/map';

const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export interface EdgeProjection {
  edge: MapEdge;
  point: Point2D;
  /** Normalized position along edge [0, 1] from `edge.from` to `edge.to`. */
  t: number;
  distance: number;
  nearestEndpointId: string;
}

export interface GraphHealthReport {
  ok: boolean;
  nodeCount: number;
  edgeCount: number;
  walkableEdgeCount: number;
  unlinkedPoiIds: string[];
  disconnectedComponentCount: number;
}

export function distanceMeters(a: Point2D, b: Point2D): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * Equirectangular projection from WGS84 (lat, lng) to local (x=East, y=North) meters.
 */
export function latLngToMeters(
  latLng: LatLngTuple,
  originLatLng: LatLngTuple,
): Point2D {
  const [lat, lng] = latLng;
  const [originLat, originLng] = originLatLng;
  const cosOrigin = Math.cos(originLat * DEG_TO_RAD);
  const x = (lng - originLng) * DEG_TO_RAD * EARTH_RADIUS_METERS * cosOrigin;
  const y = (lat - originLat) * DEG_TO_RAD * EARTH_RADIUS_METERS;
  return { x, y };
}

export function metersToLatLng(
  point: Point2D,
  originLatLng: LatLngTuple,
): LatLngTuple {
  const [originLat, originLng] = originLatLng;
  const cosOrigin = Math.cos(originLat * DEG_TO_RAD);
  const lat = originLat + (point.y / EARTH_RADIUS_METERS) * RAD_TO_DEG;
  const lng =
    originLng +
    (cosOrigin === 0 ? 0 : (point.x / (EARTH_RADIUS_METERS * cosOrigin)) * RAD_TO_DEG);
  return [lat, lng];
}

export function buildNodeLookup(nodes: MapNode[]): Map<string, MapNode> {
  const map = new Map<string, MapNode>();
  for (const node of nodes) {
    map.set(node.id, node);
  }
  return map;
}

export function projectPointOnSegment(
  p: Point2D,
  a: Point2D,
  b: Point2D,
): { point: Point2D; t: number; distance: number } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) {
    return { point: { x: a.x, y: a.y }, t: 0, distance: distanceMeters(p, a) };
  }
  const rawT = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  const t = Math.max(0, Math.min(1, rawT));
  const proj = { x: a.x + t * dx, y: a.y + t * dy };
  return { point: proj, t, distance: distanceMeters(p, proj) };
}

/**
 * Finds the closest point on any walkable (or optionally closed) path edge within maxDistanceMeters.
 */
export function nearestEdgeProjection(
  point: Point2D,
  edges: MapEdge[],
  nodeLookup: Map<string, MapNode>,
  maxDistanceMeters = 30,
  includeClosed = false,
): EdgeProjection | null {
  let best: EdgeProjection | null = null;

  for (const edge of edges) {
    if (!includeClosed && edge.closed) continue;
    const fromNode = nodeLookup.get(edge.from);
    const toNode = nodeLookup.get(edge.to);
    if (!fromNode || !toNode) continue;

    const proj = projectPointOnSegment(point, fromNode, toNode);
    if (proj.distance > maxDistanceMeters) continue;

    if (!best || proj.distance < best.distance) {
      best = {
        edge,
        point: proj.point,
        t: proj.t,
        distance: proj.distance,
        nearestEndpointId: proj.t <= 0.5 ? edge.from : edge.to,
      };
    }
  }

  return best;
}

/**
 * Snaps a drawn endpoint to an existing node within snapRadiusMeters (3m desktop, ~24px mobile).
 */
export function snapEndpointToNode(
  point: Point2D,
  nodes: MapNode[],
  snapRadiusMeters = 3,
): MapNode | null {
  let closest: MapNode | null = null;
  let closestDist = snapRadiusMeters;

  for (const node of nodes) {
    const d = distanceMeters(point, node);
    if (d <= closestDist) {
      closestDist = d;
      closest = node;
    }
  }
  return closest;
}

interface SegmentIntersection {
  point: Point2D;
  t1: number;
  t2: number;
}

function segmentCrossOrNear(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
  toleranceMeters: number,
): SegmentIntersection | null {
  const rX = a2.x - a1.x;
  const rY = a2.y - a1.y;
  const sX = b2.x - b1.x;
  const sY = b2.y - b1.y;
  const denom = rX * sY - rY * sX;

  if (Math.abs(denom) > 1e-6) {
    const qpx = b1.x - a1.x;
    const qpy = b1.y - a1.y;
    const t = (qpx * sY - qpy * sX) / denom;
    const u = (qpx * rY - qpy * rX) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
      return {
        point: { x: a1.x + t * rX, y: a1.y + t * rY },
        t1: t,
        t2: u,
      };
    }
  }

  // Check near-miss endpoints onto the opposite segment within toleranceMeters
  const candidates: Array<{ proj: { point: Point2D; t: number; distance: number }; onFirst: boolean; otherT: number }> = [
    { proj: projectPointOnSegment(b1, a1, a2), onFirst: true, otherT: 0 },
    { proj: projectPointOnSegment(b2, a1, a2), onFirst: true, otherT: 1 },
    { proj: projectPointOnSegment(a1, b1, b2), onFirst: false, otherT: 0 },
    { proj: projectPointOnSegment(a2, b1, b2), onFirst: false, otherT: 1 },
  ];

  let best: SegmentIntersection | null = null;
  let bestDist = toleranceMeters;
  for (const c of candidates) {
    if (c.proj.distance <= bestDist) {
      bestDist = c.proj.distance;
      best = c.onFirst
        ? { point: c.proj.point, t1: c.proj.t, t2: c.otherT }
        : { point: c.proj.point, t1: c.otherT, t2: c.proj.t };
    }
  }
  return best;
}

function nextUniqueId(prefix: string, usedIds: Set<string>, startCounter: { n: number }): string {
  while (true) {
    const candidate = `${prefix}${startCounter.n++}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
}

function cloneEdgesWithDistances(edges: MapEdge[], nodeLookup: Map<string, MapNode>): MapEdge[] {
  const result: MapEdge[] = [];
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const a = nodeLookup.get(edge.from);
    const b = nodeLookup.get(edge.to);
    if (!a || !b) continue;
    const dist = distanceMeters(a, b);
    if (dist < 0.05) continue;
    result.push({ ...edge, distance: Number(dist.toFixed(2)) });
  }
  return result;
}

/**
 * Auto-splits intersecting or near-crossing edges (within toleranceMeters = 1.5m)
 * using a single-pass spatial grid to guarantee bounded execution on large OSM scans.
 */
export function splitIntersectingPaths(
  inputNodes: MapNode[],
  inputEdges: MapEdge[],
  toleranceMeters = 1.5,
): { nodes: MapNode[]; edges: MapEdge[] } {
  const nodes: MapNode[] = (inputNodes ?? [])
    .filter((n) => n && typeof n.id === 'string' && Number.isFinite(n.x) && Number.isFinite(n.y))
    .map((n) => ({ ...n }));
  const safeInputEdges = Array.isArray(inputEdges) ? inputEdges : [];

  const usedIds = new Set<string>([
    ...nodes.map((n) => n.id),
    ...safeInputEdges.map((e) => e.id),
  ]);
  const nodeCounter = { n: nodes.length + 1 };
  const edgeCounter = { n: safeInputEdges.length + 1 };

  const nodeLookup = buildNodeLookup(nodes);
  const edges: MapEdge[] = cloneEdgesWithDistances(safeInputEdges, nodeLookup);
  if (edges.length < 2) {
    return { nodes, edges };
  }

  const CELL_SIZE = 25;
  const grid = new Map<string, number[]>();
  const aabbs: Array<{ minX: number; maxX: number; minY: number; maxY: number }> = [];

  for (let idx = 0; idx < edges.length; idx++) {
    const e = edges[idx];
    const a1 = nodeLookup.get(e.from)!;
    const a2 = nodeLookup.get(e.to)!;
    const minX = Math.min(a1.x, a2.x) - toleranceMeters;
    const maxX = Math.max(a1.x, a2.x) + toleranceMeters;
    const minY = Math.min(a1.y, a2.y) - toleranceMeters;
    const maxY = Math.max(a1.y, a2.y) + toleranceMeters;
    aabbs.push({ minX, maxX, minY, maxY });

    const cx0 = Math.floor(minX / CELL_SIZE);
    const cx1 = Math.floor(maxX / CELL_SIZE);
    const cy0 = Math.floor(minY / CELL_SIZE);
    const cy1 = Math.floor(maxY / CELL_SIZE);
    let cellsAdded = 0;
    for (let cx = cx0; cx <= cx1 && cellsAdded < 64; cx++) {
      for (let cy = cy0; cy <= cy1 && cellsAdded < 64; cy++) {
        const key = `${cx},${cy}`;
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(idx);
        cellsAdded++;
      }
    }
  }

  const seenPairs = new Set<string>();
  const splitGrid = new Map<string, string>();
  const splitsByEdge = new Map<number, Array<{ t: number; junctionId: string }>>();

  for (const bucket of grid.values()) {
    if (bucket.length < 2) continue;
    for (let bi = 0; bi < bucket.length; bi++) {
      const i = bucket[bi];
      const e1 = edges[i];
      const box1 = aabbs[i];
      const a1 = nodeLookup.get(e1.from)!;
      const a2 = nodeLookup.get(e1.to)!;

      for (let bj = bi + 1; bj < bucket.length; bj++) {
        const j = bucket[bj];
        const minIdx = i < j ? i : j;
        const maxIdx = i < j ? j : i;
        const pairKey = `${minIdx}:${maxIdx}`;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);

        const e2 = edges[j];
        if (
          e1.from === e2.from ||
          e1.from === e2.to ||
          e1.to === e2.from ||
          e1.to === e2.to
        ) {
          continue;
        }

        const box2 = aabbs[j];
        if (
          box1.maxX < box2.minX ||
          box2.maxX < box1.minX ||
          box1.maxY < box2.minY ||
          box2.maxY < box1.minY
        ) {
          continue;
        }

        const b1 = nodeLookup.get(e2.from)!;
        const b2 = nodeLookup.get(e2.to)!;
        const hit = segmentCrossOrNear(a1, a2, b1, b2, toleranceMeters);
        if (!hit) continue;

        const endpointCandidates: Array<{ id: string; dist: number }> = [
          { id: a1.id, dist: distanceMeters(hit.point, a1) },
          { id: a2.id, dist: distanceMeters(hit.point, a2) },
          { id: b1.id, dist: distanceMeters(hit.point, b1) },
          { id: b2.id, dist: distanceMeters(hit.point, b2) },
        ].sort((p, q) => p.dist - q.dist);

        let junctionId: string;
        if (endpointCandidates[0].dist <= toleranceMeters) {
          junctionId = endpointCandidates[0].id;
        } else {
          const jKey = `${Math.round(hit.point.x * 2) / 2},${Math.round(hit.point.y * 2) / 2}`;
          const existingSplit = splitGrid.get(jKey);
          if (existingSplit) {
            junctionId = existingSplit;
          } else {
            junctionId = nextUniqueId('j_', usedIds, nodeCounter);
            const jNode: MapNode = {
              id: junctionId,
              x: Number(hit.point.x.toFixed(2)),
              y: Number(hit.point.y.toFixed(2)),
              type: 'junction',
            };
            nodes.push(jNode);
            nodeLookup.set(junctionId, jNode);
            splitGrid.set(jKey, junctionId);
          }
        }

        if (junctionId !== e1.from && junctionId !== e1.to) {
          let list = splitsByEdge.get(i);
          if (!list) {
            list = [];
            splitsByEdge.set(i, list);
          }
          list.push({ t: hit.t1, junctionId });
        }
        if (junctionId !== e2.from && junctionId !== e2.to) {
          let list = splitsByEdge.get(j);
          if (!list) {
            list = [];
            splitsByEdge.set(j, list);
          }
          list.push({ t: hit.t2, junctionId });
        }
      }
    }
  }

  if (splitsByEdge.size === 0) {
    return { nodes, edges };
  }

  const nextEdges: MapEdge[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const splits = splitsByEdge.get(i);
    if (!splits || splits.length === 0) {
      nextEdges.push(e);
      continue;
    }

    splits.sort((a, b) => a.t - b.t);
    const waypoints: string[] = [e.from];
    for (const s of splits) {
      if (waypoints[waypoints.length - 1] !== s.junctionId && s.junctionId !== e.to) {
        waypoints.push(s.junctionId);
      }
    }
    waypoints.push(e.to);

    for (let w = 0; w < waypoints.length - 1; w++) {
      const fromId = waypoints[w];
      const toId = waypoints[w + 1];
      if (fromId === toId) continue;
      nextEdges.push({
        ...e,
        id: w === 0 ? e.id : nextUniqueId('e_', usedIds, edgeCounter),
        from: fromId,
        to: toId,
      });
    }
  }

  return {
    nodes,
    edges: cloneEdgesWithDistances(nextEdges, nodeLookup),
  };
}

/**
 * Bridges dead-end endpoints and non-parallel corner vertices that lie within
 * `maxBridgeMeters` (default 8m) of another open walkable path segment,
 * inserting a shared junction node on the target segment so T-junctions connect.
 */
export function bridgeNearMissJunctions(
  inputNodes: MapNode[],
  inputEdges: MapEdge[],
  maxBridgeMeters = 8,
): { nodes: MapNode[]; edges: MapEdge[] } {
  const nodes: MapNode[] = (inputNodes ?? [])
    .filter((n) => n && typeof n.id === 'string' && Number.isFinite(n.x) && Number.isFinite(n.y))
    .map((n) => ({ ...n }));
  const nodeLookup = buildNodeLookup(nodes);
  const edges: MapEdge[] = cloneEdgesWithDistances(
    Array.isArray(inputEdges) ? inputEdges : [],
    nodeLookup,
  );
  if (edges.length < 2 || maxBridgeMeters <= 0) {
    return { nodes, edges };
  }

  const usedIds = new Set<string>([
    ...nodes.map((n) => n.id),
    ...edges.map((e) => e.id),
  ]);
  const nodeCounter = { n: nodes.length + 1 };
  const edgeCounter = { n: edges.length + 1 };

  const openEdgeIndices: number[] = [];
  const adj = new Map<string, Set<string>>();
  const nodeEdges = new Map<string, number[]>();

  const addAdj = (u: string, v: string) => {
    let set = adj.get(u);
    if (!set) {
      set = new Set<string>();
      adj.set(u, set);
    }
    set.add(v);
  };

  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (e.closed) continue;
    openEdgeIndices.push(i);
    addAdj(e.from, e.to);
    addAdj(e.to, e.from);
    if (!nodeEdges.has(e.from)) nodeEdges.set(e.from, []);
    if (!nodeEdges.has(e.to)) nodeEdges.set(e.to, []);
    nodeEdges.get(e.from)!.push(i);
    nodeEdges.get(e.to)!.push(i);
  }

  if (openEdgeIndices.length < 2) {
    return { nodes, edges };
  }

  // Connected components across open edges
  const compId = new Map<string, number>();
  let nextComp = 1;
  for (const nodeId of adj.keys()) {
    if (compId.has(nodeId)) continue;
    const stack = [nodeId];
    compId.set(nodeId, nextComp);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const nb of adj.get(cur) ?? []) {
        if (!compId.has(nb)) {
          compId.set(nb, nextComp);
          stack.push(nb);
        }
      }
    }
    nextComp++;
  }

  // Spatial grid over open edges (expanded by maxBridgeMeters)
  const CELL_SIZE = 25;
  const grid = new Map<string, number[]>();
  for (const idx of openEdgeIndices) {
    const e = edges[idx];
    const a = nodeLookup.get(e.from)!;
    const b = nodeLookup.get(e.to)!;
    const minCx = Math.floor((Math.min(a.x, b.x) - maxBridgeMeters) / CELL_SIZE);
    const maxCx = Math.floor((Math.max(a.x, b.x) + maxBridgeMeters) / CELL_SIZE);
    const minCy = Math.floor((Math.min(a.y, b.y) - maxBridgeMeters) / CELL_SIZE);
    const maxCy = Math.floor((Math.max(a.y, b.y) + maxBridgeMeters) / CELL_SIZE);
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = `${cx},${cy}`;
        let list = grid.get(key);
        if (!list) {
          list = [];
          grid.set(key, list);
        }
        list.push(idx);
      }
    }
  }

  const areWithinTwoHops = (u: string, v: string): boolean => {
    if (u === v) return true;
    const nu = adj.get(u);
    if (!nu) return false;
    if (nu.has(v)) return true;
    for (const mid of nu) {
      if (adj.get(mid)?.has(v)) return true;
    }
    return false;
  };

  interface BridgeCandidate {
    nodeId: string;
    edgeIdx: number;
    t: number;
    point: Point2D;
    distance: number;
  }

  const COS_25_DEG = Math.cos(25 * DEG_TO_RAD);
  const candidates: BridgeCandidate[] = [];

  for (const [nodeId, incIndices] of nodeEdges.entries()) {
    const node = nodeLookup.get(nodeId);
    if (!node) continue;
    const degree = incIndices.length;
    const cx = Math.floor(node.x / CELL_SIZE);
    const cy = Math.floor(node.y / CELL_SIZE);
    const nearbyEdgeIndices = new Set<number>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const list = grid.get(`${cx + dx},${cy + dy}`);
        if (list) {
          for (const idx of list) nearbyEdgeIndices.add(idx);
        }
      }
    }

    let best: BridgeCandidate | null = null;
    for (const edgeIdx of nearbyEdgeIndices) {
      const targetEdge = edges[edgeIdx];
      if (targetEdge.from === nodeId || targetEdge.to === nodeId) continue;
      if (areWithinTwoHops(nodeId, targetEdge.from) || areWithinTwoHops(nodeId, targetEdge.to)) {
        continue;
      }

      const a = nodeLookup.get(targetEdge.from)!;
      const b = nodeLookup.get(targetEdge.to)!;
      const proj = projectPointOnSegment(node, a, b);
      if (proj.distance > maxBridgeMeters) continue;

      // Degree >= 2 same-component vertices only bridge when cross-angled (>= 25 deg),
      // keeping parallel two-sidewalk corridors separate mid-block.
      if (degree >= 2 && compId.get(nodeId) === compId.get(targetEdge.from)) {
        const tDx = b.x - a.x;
        const tDy = b.y - a.y;
        const tLen = Math.hypot(tDx, tDy);
        if (tLen <= 1e-6) continue;
        let allCross = true;
        for (const incIdx of incIndices) {
          const ie = edges[incIdx];
          const ia = nodeLookup.get(ie.from)!;
          const ib = nodeLookup.get(ie.to)!;
          const iLen = Math.hypot(ib.x - ia.x, ib.y - ia.y);
          if (iLen <= 1e-6) continue;
          const absDot = Math.abs(((ib.x - ia.x) * tDx + (ib.y - ia.y) * tDy) / (iLen * tLen));
          if (absDot > COS_25_DEG) {
            allCross = false;
            break;
          }
        }
        if (!allCross) continue;
      }

      if (!best || proj.distance < best.distance) {
        best = {
          nodeId,
          edgeIdx,
          t: proj.t,
          point: proj.point,
          distance: proj.distance,
        };
      }
    }

    if (best) {
      candidates.push(best);
    }
  }

  if (candidates.length === 0) {
    return { nodes, edges };
  }

  candidates.sort((a, b) => a.distance - b.distance);

  const splitsByEdge = new Map<number, Array<{ t: number; junctionId: string; point: Point2D }>>();
  const bridgeEdges: MapEdge[] = [];

  for (const cand of candidates) {
    const targetEdge = edges[cand.edgeIdx];
    if (
      areWithinTwoHops(cand.nodeId, targetEdge.from) ||
      areWithinTwoHops(cand.nodeId, targetEdge.to)
    ) {
      continue;
    }

    const fromNode = nodeLookup.get(targetEdge.from)!;
    const toNode = nodeLookup.get(targetEdge.to)!;
    let targetNodeId: string | null = null;

    if (distanceMeters(cand.point, fromNode) <= 1.5) {
      targetNodeId = fromNode.id;
    } else if (distanceMeters(cand.point, toNode) <= 1.5) {
      targetNodeId = toNode.id;
    } else {
      const existingSplits = splitsByEdge.get(cand.edgeIdx);
      if (existingSplits) {
        for (const s of existingSplits) {
          if (distanceMeters(cand.point, s.point) <= 1.5) {
            targetNodeId = s.junctionId;
            break;
          }
        }
      }
      if (!targetNodeId) {
        const jId = nextUniqueId('j_', usedIds, nodeCounter);
        const jNode: MapNode = {
          id: jId,
          x: Number(cand.point.x.toFixed(2)),
          y: Number(cand.point.y.toFixed(2)),
          type: 'junction',
        };
        nodes.push(jNode);
        nodeLookup.set(jId, jNode);
        adj.set(jId, new Set([targetEdge.from, targetEdge.to]));
        addAdj(targetEdge.from, jId);
        addAdj(targetEdge.to, jId);
        targetNodeId = jId;

        if (!splitsByEdge.has(cand.edgeIdx)) {
          splitsByEdge.set(cand.edgeIdx, []);
        }
        splitsByEdge.get(cand.edgeIdx)!.push({
          t: cand.t,
          junctionId: jId,
          point: cand.point,
        });
      }
    }

    if (targetNodeId === cand.nodeId || adj.get(cand.nodeId)?.has(targetNodeId)) {
      continue;
    }

    const incAccessible = (nodeEdges.get(cand.nodeId) ?? []).some((idx) => edges[idx].accessible);
    addAdj(cand.nodeId, targetNodeId);
    addAdj(targetNodeId, cand.nodeId);
    bridgeEdges.push({
      id: nextUniqueId('e_', usedIds, edgeCounter),
      from: cand.nodeId,
      to: targetNodeId,
      distance: Number(cand.distance.toFixed(2)),
      accessible: targetEdge.accessible && incAccessible,
      closed: false,
    });
  }

  if (bridgeEdges.length === 0 && splitsByEdge.size === 0) {
    return { nodes, edges };
  }

  const nextEdges: MapEdge[] = [];
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const splits = splitsByEdge.get(i);
    if (!splits || splits.length === 0) {
      nextEdges.push(e);
      continue;
    }
    splits.sort((a, b) => a.t - b.t);
    const waypoints: string[] = [e.from];
    for (const s of splits) {
      if (waypoints[waypoints.length - 1] !== s.junctionId && s.junctionId !== e.to) {
        waypoints.push(s.junctionId);
      }
    }
    waypoints.push(e.to);

    for (let w = 0; w < waypoints.length - 1; w++) {
      const fromId = waypoints[w];
      const toId = waypoints[w + 1];
      if (fromId === toId) continue;
      nextEdges.push({
        ...e,
        id: w === 0 ? e.id : nextUniqueId('e_', usedIds, edgeCounter),
        from: fromId,
        to: toId,
      });
    }
  }

  nextEdges.push(...bridgeEdges);
  return {
    nodes,
    edges: cloneEdgesWithDistances(nextEdges, nodeLookup),
  };
}

/**
 * Splits an edge at a projected point (or reuses an existing endpoint within 1.5m)
 * and returns the resulting road entry node ID.
 */
function ensureProjectionEntryNode(
  proj: EdgeProjection,
  nodes: MapNode[],
  edges: MapEdge[],
  usedIds: Set<string>,
  nodeCounter: { n: number },
  edgeCounter: { n: number },
): string {
  const nodeLookup = buildNodeLookup(nodes);
  const fromNode = nodeLookup.get(proj.edge.from);
  const toNode = nodeLookup.get(proj.edge.to);
  if (fromNode && distanceMeters(proj.point, fromNode) <= 1.5) return fromNode.id;
  if (toNode && distanceMeters(proj.point, toNode) <= 1.5) return toNode.id;

  const entryId = nextUniqueId('j_', usedIds, nodeCounter);
  const entryNode: MapNode = {
    id: entryId,
    x: Number(proj.point.x.toFixed(2)),
    y: Number(proj.point.y.toFixed(2)),
    type: 'junction',
  };
  nodes.push(entryNode);

  const edgeIdx = edges.findIndex((e) => e.id === proj.edge.id);
  if (edgeIdx !== -1 && fromNode && toNode) {
    const target = edges[edgeIdx];
    edges.splice(
      edgeIdx,
      1,
      {
        ...target,
        id: target.id,
        to: entryId,
        distance: Number(distanceMeters(fromNode, entryNode).toFixed(2)),
      },
      {
        ...target,
        id: nextUniqueId('e_', usedIds, edgeCounter),
        from: entryId,
        distance: Number(distanceMeters(entryNode, toNode).toFixed(2)),
      },
    );
  }

  return entryId;
}

/**
 * Compiles raw studio geometry:
 * 1) Splits intersecting paths within 1.5m into shared junctions.
 * 2) Computes nearestEdgeProjection (<= 30m) for off-network POI pins and assigns entryNodeId.
 */
export function compileGraph(
  payload: MapPayload,
  options: {
    intersectionToleranceMeters?: number;
    bridgeToleranceMeters?: number;
    maxPoiLinkMeters?: number;
  } = {},
): MapPayload {
  const intersectionTol = options.intersectionToleranceMeters ?? 1.5;
  const bridgeTol = options.bridgeToleranceMeters ?? 8;
  const maxPoiLink = options.maxPoiLinkMeters ?? 30;

  const split = splitIntersectingPaths(payload.nodes, payload.edges, intersectionTol);
  const bridged = bridgeNearMissJunctions(split.nodes, split.edges, bridgeTol);
  const nodes = bridged.nodes;
  const edges = bridged.edges;

  const usedIds = new Set<string>([
    ...nodes.map((n) => n.id),
    ...edges.map((e) => e.id),
  ]);
  const nodeCounter = { n: nodes.length + 1 };
  const edgeCounter = { n: edges.length + 1 };

  const connectedNodeIds = new Set<string>();
  for (const e of edges) {
    connectedNodeIds.add(e.from);
    connectedNodeIds.add(e.to);
  }

  const poiNodeLookup = buildNodeLookup(nodes);

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.type !== 'poi') continue;

    if (connectedNodeIds.has(node.id)) {
      nodes[i] = { ...node, entryNodeId: node.id };
      continue;
    }

    const proj = nearestEdgeProjection(node, edges, poiNodeLookup, maxPoiLink, false);
    if (!proj) {
      const updated: PoiNode = { ...node };
      delete updated.entryNodeId;
      nodes[i] = updated;
      continue;
    }

    const entryNodeId = ensureProjectionEntryNode(
      proj,
      nodes,
      edges,
      usedIds,
      nodeCounter,
      edgeCounter,
    );
    const createdEntry = nodes[nodes.length - 1];
    if (createdEntry && createdEntry.id === entryNodeId) {
      poiNodeLookup.set(entryNodeId, createdEntry);
    }
    connectedNodeIds.add(entryNodeId);
    nodes[i] = { ...node, entryNodeId };
  }

  return {
    nodes,
    edges: cloneEdgesWithDistances(edges, buildNodeLookup(nodes)),
    buildings: (payload.buildings ?? [])
      .filter((b) => b && typeof b.id === 'string' && Array.isArray(b.points) && b.points.length >= 3)
      .map((b) => ({
        ...b,
        name: b.name ?? '',
        points: b.points
          .filter((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y))
          .map((p) => ({ x: p.x, y: p.y })),
      }))
      .filter((b) => b.points.length >= 3),
  };
}

export function checkGraphHealth(payload: MapPayload): GraphHealthReport {
  const walkableEdges = payload.edges.filter((e) => !e.closed);
  const adj = new Map<string, string[]>();
  const connected = new Set<string>();

  for (const e of walkableEdges) {
    connected.add(e.from);
    connected.add(e.to);
    if (!adj.has(e.from)) adj.set(e.from, []);
    if (!adj.has(e.to)) adj.set(e.to, []);
    adj.get(e.from)!.push(e.to);
    adj.get(e.to)!.push(e.from);
  }

  const visited = new Set<string>();
  let components = 0;
  for (const id of connected) {
    if (visited.has(id)) continue;
    components++;
    const stack = [id];
    visited.add(id);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
  }

  const unlinkedPoiIds: string[] = [];
  for (const node of payload.nodes) {
    if (node.type !== 'poi') continue;
    const linked =
      connected.has(node.id) || (node.entryNodeId ? connected.has(node.entryNodeId) : false);
    if (!linked) unlinkedPoiIds.push(node.id);
  }

  return {
    ok: walkableEdges.length > 0 && unlinkedPoiIds.length === 0 && components <= 1,
    nodeCount: payload.nodes.length,
    edgeCount: payload.edges.length,
    walkableEdgeCount: walkableEdges.length,
    unlinkedPoiIds,
    disconnectedComponentCount: components,
  };
}

/**
 * Ramer-Douglas-Peucker polyline simplification removing redundant vertices within tolerance.
 */
export function simplifyPolylineRDP(
  points: readonly Point2D[],
  epsilonMeters = 2.0,
): Point2D[] {
  if (points.length <= 2) return points.map((p) => ({ x: p.x, y: p.y }));
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    let maxDist = -1;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const proj = projectPointOnSegment(points[i], points[start], points[end]);
      if (proj.distance > maxDist) {
        maxDist = proj.distance;
        maxIdx = i;
      }
    }
    if (maxIdx !== -1 && maxDist > epsilonMeters) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: Point2D[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push({ x: points[i].x, y: points[i].y });
  }
  return out;
}
