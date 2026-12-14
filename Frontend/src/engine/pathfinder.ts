import type {
  MapEdge,
  MapNode,
  MapPayload,
  PinCategory,
  PoiNode,
  Point2D,
} from '../types/map';
import {
  bridgeNearMissJunctions,
  buildNodeLookup,
  distanceMeters,
  nearestEdgeProjection,
  type EdgeProjection,
} from './graphCompiler';

export type RouteTarget =
  | { kind: 'node'; nodeId: string }
  | { kind: 'category'; category: PinCategory }
  | { kind: 'point'; point: Point2D; entryPoint?: Point2D; label?: string };

export type RouteManeuver =
  | 'start'
  | 'straight'
  | 'slight-left'
  | 'left'
  | 'slight-right'
  | 'right'
  | 'u-turn'
  | 'last-mile'
  | 'arrive';

export interface RouteStep {
  maneuver: RouteManeuver;
  distanceMeters: number;
  point: Point2D;
  landmark?: string;
  instruction: string;
}

export interface LastMileConnector {
  from: Point2D;
  to: Point2D;
  distance: number;
  /** Compass bearing in degrees [0, 360), 0 = North, 90 = East. */
  bearingDeg: number;
}

export interface RouteResult {
  reachable: boolean;
  reason?: string;
  targetNode?: PoiNode;
  targetLabel: string;
  totalDistance: number;
  graphDistance: number;
  /** Ordered polyline points along the walkable graph (excluding off-network lastMile). */
  graphPoints: Point2D[];
  nodeIds: string[];
  firstMile: LastMileConnector | null;
  lastMile: LastMileConnector | null;
  steps: RouteStep[];
}

export interface PathfinderOptions {
  accessibleOnly?: boolean;
  /** Max search radius to snap start/parking coordinates onto a road edge. */
  maxSnapMeters?: number;
}

interface AdjItem {
  to: string;
  weight: number;
}

class MinHeap<T> {
  private items: Array<{ priority: number; value: T }> = [];

  get size(): number {
    return this.items.length;
  }

  push(priority: number, value: T): void {
    this.items.push({ priority, value });
    this.bubbleUp(this.items.length - 1);
  }

  pop(): T | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0].value;
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  private bubbleUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.items[parent].priority <= this.items[idx].priority) break;
      [this.items[parent], this.items[idx]] = [this.items[idx], this.items[parent]];
      idx = parent;
    }
  }

  private sinkDown(idx: number): void {
    const len = this.items.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && this.items[left].priority < this.items[smallest].priority) {
        smallest = left;
      }
      if (right < len && this.items[right].priority < this.items[smallest].priority) {
        smallest = right;
      }
      if (smallest === idx) break;
      [this.items[smallest], this.items[idx]] = [this.items[idx], this.items[smallest]];
      idx = smallest;
    }
  }
}

export function computeBearingDeg(from: Point2D, to: Point2D): number {
  const dx = to.x - from.x; // East
  const dy = to.y - from.y; // North
  const deg = (Math.atan2(dx, dy) * 180) / Math.PI;
  return (deg + 360) % 360;
}

interface BuiltWalkableGraph {
  positions: Map<string, Point2D>;
  adj: Map<string, AdjItem[]>;
  walkableEdges: MapEdge[];
  nodeLookup: Map<string, MapNode>;
}

const BRIDGED_GRAPH_CACHE = new WeakMap<
  MapPayload,
  { all?: BuiltWalkableGraph; accessible?: BuiltWalkableGraph }
>();

function buildWalkableGraph(
  payload: MapPayload,
  accessibleOnly: boolean,
): BuiltWalkableGraph {
  const cachedEntry = BRIDGED_GRAPH_CACHE.get(payload);
  const cached = accessibleOnly ? cachedEntry?.accessible : cachedEntry?.all;
  if (cached) return cached;

  const filteredEdges = payload.edges.filter(
    (edge) => !edge.closed && (!accessibleOnly || edge.accessible),
  );
  const bridged = bridgeNearMissJunctions(payload.nodes, filteredEdges, 8);
  const nodeLookup = buildNodeLookup(bridged.nodes);
  const positions = new Map<string, Point2D>();
  const adj = new Map<string, AdjItem[]>();

  for (const node of bridged.nodes) {
    positions.set(node.id, { x: node.x, y: node.y });
    adj.set(node.id, []);
  }

  const walkableEdges: MapEdge[] = [];
  for (const edge of bridged.edges) {
    if (edge.closed) continue;
    if (accessibleOnly && !edge.accessible) continue;
    const a = nodeLookup.get(edge.from);
    const b = nodeLookup.get(edge.to);
    if (!a || !b) continue;

    walkableEdges.push(edge);
    const weight = edge.distance > 0 ? edge.distance : distanceMeters(a, b);
    adj.get(edge.from)!.push({ to: edge.to, weight });
    adj.get(edge.to)!.push({ to: edge.from, weight });
  }

  const built: BuiltWalkableGraph = { positions, adj, walkableEdges, nodeLookup };
  const nextCache = cachedEntry ?? {};
  if (accessibleOnly) {
    nextCache.accessible = built;
  } else {
    nextCache.all = built;
  }
  BRIDGED_GRAPH_CACHE.set(payload, nextCache);
  return built;
}

function attachVirtualProjectionNode(
  virtualId: string,
  proj: EdgeProjection,
  positions: Map<string, Point2D>,
  adj: Map<string, AdjItem[]>,
): void {
  positions.set(virtualId, proj.point);
  adj.set(virtualId, []);

  const fromPos = positions.get(proj.edge.from)!;
  const toPos = positions.get(proj.edge.to)!;
  const dFrom = distanceMeters(proj.point, fromPos);
  const dTo = distanceMeters(proj.point, toPos);

  adj.get(virtualId)!.push({ to: proj.edge.from, weight: dFrom });
  adj.get(proj.edge.from)!.push({ to: virtualId, weight: dFrom });

  adj.get(virtualId)!.push({ to: proj.edge.to, weight: dTo });
  adj.get(proj.edge.to)!.push({ to: virtualId, weight: dTo });
}

function runAStar(
  startId: string,
  goalId: string,
  positions: Map<string, Point2D>,
  adj: Map<string, AdjItem[]>,
): { nodeIds: string[]; distance: number } | null {
  const goalPos = positions.get(goalId);
  const startPos = positions.get(startId);
  if (!startPos || !goalPos) return null;

  if (startId === goalId) {
    return { nodeIds: [startId], distance: 0 };
  }

  const gScore = new Map<string, number>([[startId, 0]]);
  const cameFrom = new Map<string, string>();
  const closedSet = new Set<string>();
  const open = new MinHeap<string>();

  open.push(distanceMeters(startPos, goalPos), startId);

  while (open.size > 0) {
    const current = open.pop()!;
    if (closedSet.has(current)) continue;
    if (current === goalId) {
      const nodeIds: string[] = [current];
      let cursor = current;
      while (cameFrom.has(cursor)) {
        cursor = cameFrom.get(cursor)!;
        nodeIds.push(cursor);
      }
      nodeIds.reverse();
      return { nodeIds, distance: gScore.get(goalId)! };
    }

    closedSet.add(current);
    const currentG = gScore.get(current)!;

    for (const neighbor of adj.get(current) ?? []) {
      if (closedSet.has(neighbor.to)) continue;
      const tentativeG = currentG + neighbor.weight;
      const prevG = gScore.get(neighbor.to);
      if (prevG === undefined || tentativeG < prevG) {
        cameFrom.set(neighbor.to, current);
        gScore.set(neighbor.to, tentativeG);
        const neighborPos = positions.get(neighbor.to)!;
        const h = distanceMeters(neighborPos, goalPos);
        open.push(tentativeG + h, neighbor.to);
      }
    }
  }

  return null;
}

function findNearestLandmark(point: Point2D, nodes: MapNode[], maxDist = 15): string | undefined {
  let best: string | undefined;
  let bestDist = maxDist;
  for (const n of nodes) {
    if (n.type !== 'poi') continue;
    const d = distanceMeters(point, n);
    if (d <= bestDist) {
      bestDist = d;
      best = n.label;
    }
  }
  return best;
}

const TURN_ANGLE_MIN_DEG = 32;
const MICRO_SEGMENT_MERGE_METERS = 4;

function classifyTurn(pPrev: Point2D, pCur: Point2D, pNext: Point2D): RouteManeuver {
  const v1x = pCur.x - pPrev.x;
  const v1y = pCur.y - pPrev.y;
  const v2x = pNext.x - pCur.x;
  const v2y = pNext.y - pCur.y;
  const len1 = Math.hypot(v1x, v1y);
  const len2 = Math.hypot(v2x, v2y);
  if (len1 < 0.5 || len2 < 0.5) return 'straight';

  const cross = (v1x * v2y - v1y * v2x) / (len1 * len2);
  const dot = (v1x * v2x + v1y * v2y) / (len1 * len2);
  // Signed angle in degrees (+ = CCW/left in East-North coords, - = CW/right)
  const angleDeg = (Math.atan2(cross, dot) * 180) / Math.PI;
  const absAngle = Math.abs(angleDeg);

  if (absAngle < TURN_ANGLE_MIN_DEG) return 'straight';
  if (absAngle > 145) return 'u-turn';
  if (angleDeg > 0) return absAngle < 55 ? 'slight-left' : 'left';
  return absAngle < 55 ? 'slight-right' : 'right';
}

function collapseMicroSegments(points: Point2D[], minSegMeters = MICRO_SEGMENT_MERGE_METERS): Point2D[] {
  if (points.length <= 2) return points;
  const pts = points.map((p) => ({ x: p.x, y: p.y }));
  let changed = true;
  while (changed && pts.length > 2) {
    changed = false;
    for (let i = 0; i < pts.length - 1; i++) {
      const segDist = distanceMeters(pts[i], pts[i + 1]);
      if (segDist >= minSegMeters) continue;

      if (i > 0 && i + 1 < pts.length - 1) {
        // Interior micro-segment: collapse chamfered corner into a single turn vertex
        pts.splice(i, 2, {
          x: Number(((pts[i].x + pts[i + 1].x) / 2).toFixed(2)),
          y: Number(((pts[i].y + pts[i + 1].y) / 2).toFixed(2)),
        });
        changed = true;
        break;
      }
      if (i === 0 && pts.length >= 3 && classifyTurn(pts[0], pts[1], pts[2]) === 'straight') {
        pts.splice(1, 1);
        changed = true;
        break;
      }
      if (
        i + 1 === pts.length - 1 &&
        pts.length >= 3 &&
        classifyTurn(pts[i - 1], pts[i], pts[i + 1]) === 'straight'
      ) {
        pts.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return pts;
}

function formatManeuverLabel(maneuver: RouteManeuver): string {
  switch (maneuver) {
    case 'left':
      return 'Turn Left';
    case 'slight-left':
      return 'Bear Left';
    case 'right':
      return 'Turn Right';
    case 'slight-right':
      return 'Bear Right';
    case 'u-turn':
      return 'Make U-Turn';
    case 'last-mile':
      return 'Head Straight Off-Path';
    case 'arrive':
      return 'Arrive';
    default:
      return 'Continue Straight';
  }
}

function buildSteps(
  graphPoints: Point2D[],
  lastMile: LastMileConnector | null,
  targetLabel: string,
  nodes: MapNode[],
): RouteStep[] {
  const steps: RouteStep[] = [];
  if (graphPoints.length === 0) return steps;

  const stepPoints = collapseMicroSegments(graphPoints);
  let accumulatedDist = 0;
  for (let i = 0; i < stepPoints.length - 1; i++) {
    const segLen = distanceMeters(stepPoints[i], stepPoints[i + 1]);
    accumulatedDist += segLen;

    if (i < stepPoints.length - 2) {
      const maneuver = classifyTurn(stepPoints[i], stepPoints[i + 1], stepPoints[i + 2]);
      if (maneuver !== 'straight') {
        const distRounded = Math.max(1, Math.round(accumulatedDist));
        const landmark = findNearestLandmark(stepPoints[i + 1], nodes);
        const atText = landmark ? ` at ${landmark}` : '';
        steps.push({
          maneuver,
          distanceMeters: distRounded,
          point: stepPoints[i + 1],
          landmark,
          instruction: `${distRounded}m ${formatManeuverLabel(maneuver)}${atText}`,
        });
        accumulatedDist = 0;
      }
    }
  }

  if (accumulatedDist >= 1) {
    const distRounded = Math.max(1, Math.round(accumulatedDist));
    steps.push({
      maneuver: 'straight',
      distanceMeters: distRounded,
      point: stepPoints[stepPoints.length - 1],
      instruction: `${distRounded}m Continue toward ${targetLabel}`,
    });
  }

  if (lastMile && lastMile.distance >= 1.5) {
    const distRounded = Math.max(1, Math.round(lastMile.distance));
    steps.push({
      maneuver: 'last-mile',
      distanceMeters: distRounded,
      point: lastMile.to,
      instruction: `${distRounded}m Head ${Math.round(lastMile.bearingDeg)}° to ${targetLabel}`,
    });
  }

  const finalPoint = lastMile ? lastMile.to : graphPoints[graphPoints.length - 1];
  steps.push({
    maneuver: 'arrive',
    distanceMeters: 0,
    point: finalPoint,
    instruction: `Arrive at ${targetLabel}`,
  });

  return steps;
}

function unreachableResult(targetLabel: string, reason: string): RouteResult {
  return {
    reachable: false,
    reason,
    targetLabel,
    totalDistance: Infinity,
    graphDistance: Infinity,
    graphPoints: [],
    nodeIds: [],
    firstMile: null,
    lastMile: null,
    steps: [],
  };
}

function routeToConcreteGoal(
  payload: MapPayload,
  start: Point2D | { nodeId: string },
  goal: {
    point: Point2D;
    entryPoint?: Point2D;
    nodeId?: string;
    entryNodeId?: string;
    label: string;
    poi?: PoiNode;
  },
  options: PathfinderOptions,
): RouteResult {
  const accessibleOnly = options.accessibleOnly ?? false;
  const maxSnapMeters = options.maxSnapMeters ?? 500;
  const { positions, adj, walkableEdges, nodeLookup } = buildWalkableGraph(
    payload,
    accessibleOnly,
  );

  if (walkableEdges.length === 0) {
    return unreachableResult(goal.label, 'No open walkable paths available');
  }

  let startId: string;
  let startProj: EdgeProjection | null = null;
  let firstMile: LastMileConnector | null = null;

  if ('nodeId' in start) {
    if (!positions.has(start.nodeId)) {
      return unreachableResult(goal.label, 'Start node does not exist');
    }
    startId = start.nodeId;
  } else {
    startProj = nearestEdgeProjection(start, walkableEdges, nodeLookup, maxSnapMeters, false);
    if (!startProj) {
      return unreachableResult(goal.label, 'Current location is too far from walkable paths');
    }
    startId = '__virtual_start__';
    attachVirtualProjectionNode(startId, startProj, positions, adj);
    if (startProj.distance > 1.5) {
      firstMile = {
        from: start,
        to: startProj.point,
        distance: Number(startProj.distance.toFixed(1)),
        bearingDeg: Math.round(computeBearingDeg(start, startProj.point)),
      };
    }
  }

  let goalGraphId: string;
  let goalProj: EdgeProjection | null = null;
  let lastMile: LastMileConnector | null = null;

  const directGraphNodeId =
    goal.entryNodeId && (adj.get(goal.entryNodeId)?.length ?? 0) > 0
      ? goal.entryNodeId
      : goal.nodeId && (adj.get(goal.nodeId)?.length ?? 0) > 0
        ? goal.nodeId
        : undefined;

  if (directGraphNodeId) {
    goalGraphId = directGraphNodeId;
    const entryPos = positions.get(directGraphNodeId)!;
    const dLast = distanceMeters(entryPos, goal.point);
    if (dLast > 1.5) {
      lastMile = {
        from: entryPos,
        to: goal.point,
        distance: Number(dLast.toFixed(1)),
        bearingDeg: Math.round(computeBearingDeg(entryPos, goal.point)),
      };
    }
  } else {
    goalProj =
      (goal.entryPoint
        ? nearestEdgeProjection(goal.entryPoint, walkableEdges, nodeLookup, 3, false)
        : null) ??
      nearestEdgeProjection(goal.point, walkableEdges, nodeLookup, maxSnapMeters, false);
    if (!goalProj) {
      return unreachableResult(goal.label, 'Destination has no nearby open path');
    }
    goalGraphId = '__virtual_goal__';
    attachVirtualProjectionNode(goalGraphId, goalProj, positions, adj);
    const dGoalLast = distanceMeters(goalProj.point, goal.point);
    if (dGoalLast > 1.5) {
      lastMile = {
        from: goalProj.point,
        to: goal.point,
        distance: Number(dGoalLast.toFixed(1)),
        bearingDeg: Math.round(computeBearingDeg(goalProj.point, goal.point)),
      };
    }
  }

  // Handle start and goal projected onto the exact same walkable edge
  if (startProj && goalProj && startProj.edge.id === goalProj.edge.id) {
    const directDist = distanceMeters(startProj.point, goalProj.point);
    adj.get(startId)!.push({ to: goalGraphId, weight: directDist });
    adj.get(goalGraphId)!.push({ to: startId, weight: directDist });
  }

  const astar = runAStar(startId, goalGraphId, positions, adj);
  if (!astar) {
    return unreachableResult(goal.label, 'No open path connects origin and destination');
  }

  const graphPoints = astar.nodeIds.map((id) => positions.get(id)!);
  const totalDistance =
    astar.distance + (firstMile?.distance ?? 0) + (lastMile?.distance ?? 0);

  return {
    reachable: true,
    targetNode: goal.poi,
    targetLabel: goal.label,
    totalDistance: Number(totalDistance.toFixed(1)),
    graphDistance: Number(astar.distance.toFixed(1)),
    graphPoints,
    nodeIds: astar.nodeIds,
    firstMile,
    lastMile,
    steps: buildSteps(graphPoints, lastMile, goal.label, payload.nodes),
  };
}

/**
 * Computes shortest path on walkable edges (closed === false) using A*,
 * supporting POI nodes, closest-by-category utility chips, and off-network Point2D targets.
 */
export function findShortestPath(
  payload: MapPayload,
  start: Point2D | { nodeId: string },
  target: RouteTarget,
  options: PathfinderOptions = {},
): RouteResult {
  if (target.kind === 'node') {
    const node = payload.nodes.find((n) => n.id === target.nodeId);
    if (!node) return unreachableResult('Destination', 'Target node not found');
    const label = node.type === 'poi' ? node.label : node.id;
    return routeToConcreteGoal(
      payload,
      start,
      {
        point: { x: node.x, y: node.y },
        nodeId: node.id,
        entryNodeId: node.type === 'poi' ? node.entryNodeId : node.id,
        label,
        poi: node.type === 'poi' ? node : undefined,
      },
      options,
    );
  }

  if (target.kind === 'point') {
    return routeToConcreteGoal(
      payload,
      start,
      {
        point: target.point,
        entryPoint: target.entryPoint,
        label: target.label ?? 'Pinned Location',
      },
      options,
    );
  }

  // target.kind === 'category': route to the candidate with shortest total path distance
  const candidates = payload.nodes.filter(
    (n): n is PoiNode => n.type === 'poi' && n.category === target.category,
  );
  if (candidates.length === 0) {
    return unreachableResult(target.category, `No ${target.category} pins on this map`);
  }

  let bestRoute: RouteResult | null = null;
  for (const poi of candidates) {
    const candidateRoute = routeToConcreteGoal(
      payload,
      start,
      {
        point: { x: poi.x, y: poi.y },
        nodeId: poi.id,
        entryNodeId: poi.entryNodeId,
        label: poi.label,
        poi,
      },
      options,
    );
    if (!candidateRoute.reachable) continue;
    if (!bestRoute || candidateRoute.totalDistance < bestRoute.totalDistance) {
      bestRoute = candidateRoute;
    }
  }

  return (
    bestRoute ??
    unreachableResult(target.category, `No open route to any ${target.category}`)
  );
}
