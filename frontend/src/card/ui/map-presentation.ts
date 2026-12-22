import type { MapPayload } from "../core/types";
import { buildNeighbors } from "../interaction/network-filter";
import { buildEdgeLookup, edgeKey } from "../data/svg";
import {
  ISP_NODE_ID,
  ROLE_COLORS,
  parseRole,
  type DeviceRoles,
  type MapRole,
} from "../shared/device-roles";
const FORCE_CUSTOM_ROLE_FILLS = new Set(["isp", "gateway", "switch", "server", "virtual_machine"]);
// Identify the painted platform face, not the invisible interaction hitbox or icon.
const TILE_FACE_CACHE = new WeakMap<Element, SVGElement>();
function getTileFace(node: Element): SVGElement | undefined {
  if (TILE_FACE_CACHE.has(node)) return TILE_FACE_CACHE.get(node);
  const candidates = [
    ...node.querySelectorAll<SVGElement>(
      ":scope > polygon, :scope > rect, :scope > circle, :scope > ellipse",
    ),
  ];
  const painted = candidates.filter((el) => {
    const style = getComputedStyle(el);
    return (
      style.fill !== "none" &&
      style.fill !== "transparent" &&
      style.fill !== "rgba(0, 0, 0, 0)" &&
      Number(style.fillOpacity) > 0 &&
      Number(style.opacity) > 0
    );
  });
  const diamond = (el: SVGElement) => {
    if (
      el.tagName.toLowerCase() !== "polygon" ||
      (el as SVGPolygonElement).points.numberOfItems !== 4
    )
      return false;
    const points = Array.from((el as SVGPolygonElement).points);
    const xs = points.map((p) => p.x),
      ys = points.map((p) => p.y);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2,
      y = (Math.min(...ys) + Math.max(...ys)) / 2;
    const tol =
      Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.035;
    return points.every((p) => Math.abs(p.x - x) <= tol || Math.abs(p.y - y) <= tol);
  };
  const face =
    painted.find((el) => el.classList.contains("label-tile") && diamond(el)) ??
    painted.find(diamond) ??
    painted.find(
      (el) => el.classList.contains("node-hitbox") || el.classList.contains("label-tile"),
    ) ??
    painted.find((el) => el.tagName.toLowerCase() !== "polygon");
  if (face) TILE_FACE_CACHE.set(node, face);
  return face;
}
const ORIGINAL_TILE_FILL = new WeakMap();
const WIRED_GRADIENTS = new WeakMap();
let wiredGradientSequence = 0;
function wiredTileFill(svg: SVGElement, originalFill: string): string {
  const match = originalFill.match(/^url\(["']?(?:[^#"']*)#([^"')]+)["']?\)$/);
  const source = match && svg.querySelector(`#${CSS.escape(match[1])}`);
  if (!source || !/^(linearGradient|radialGradient)$/i.test(source.tagName))
    return ROLE_COLORS.wired_client;
  const stops = [...source.querySelectorAll("stop")];
  if (stops.length < 2) return ROLE_COLORS.wired_client;
  let gradients = WIRED_GRADIENTS.get(svg);
  if (!gradients) WIRED_GRADIENTS.set(svg, (gradients = new Map()));
  if (gradients.has(source)) return gradients.get(source);
  const gradient = source.cloneNode(true) as SVGGradientElement;
  gradient.id = `unm-wired-${++wiredGradientSequence}`;
  gradient.removeAttribute("href");
  gradient.removeAttribute("xlink:href");
  const newStops = [...gradient.querySelectorAll("stop")];
  newStops.forEach((stop, i) => {
    const t = i / (newStops.length - 1);
    const rgb = [Math.round(205 + 33 * t), Math.round(84 + 54 * t), Math.round(80 + 55 * t)];
    stop.style.setProperty("stop-color", `rgb(${rgb.join(",")})`, "important");
  });
  let defs = svg.querySelector(":scope > defs");
  if (!defs) {
    defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
    svg.prepend(defs);
  }
  defs.append(gradient);
  const fill = `url(#${gradient.id})`;
  gradients.set(source, fill);
  return fill;
}
type TileEntry = { node: Element; role: MapRole; native: MapRole; face: SVGElement | undefined };
function rememberTileFill(face: SVGElement) {
  if (!ORIGINAL_TILE_FILL.has(face)) {
    const inline = face.style.getPropertyValue("fill");
    const attr = face.getAttribute("fill");
    const computed = getComputedStyle(face).fill;
    // Preserve an explicit SVG gradient even if it has not resolved during cold startup.
    ORIGINAL_TILE_FILL.set(face, {
      inline,
      priority: face.style.getPropertyPriority("fill"),
      computed: (inline || attr)?.startsWith("url(") ? inline || attr : computed,
    });
  }
}
function collectNativeFills(entries: TileEntry[]) {
  const nativeFills: Partial<Record<MapRole, string>> = {};
  for (const item of entries) {
    const { node, role, native, face } = item;
    if (!role) continue;
    node.setAttribute("data-node-role", role);
    if (!face) continue;
    rememberTileFill(face);
    const original = ORIGINAL_TILE_FILL.get(face);
    if (native !== "wired_client" && native !== "isp") nativeFills[native] ??= original.computed;
  }
  return nativeFills;
}
function roleFill(
  svg: SVGElement,
  role: MapRole,
  originalFill: string,
  nativeFills: Partial<Record<MapRole, string>>,
) {
  return role === "wired_client"
    ? wiredTileFill(svg, originalFill)
    : FORCE_CUSTOM_ROLE_FILLS.has(role)
      ? ROLE_COLORS[role]
      : (nativeFills[role] ?? ROLE_COLORS[role]);
}
function setRoleFill(
  svg: SVGElement,
  entry: TileEntry,
  nativeFills: Partial<Record<MapRole, string>>,
) {
  const { face, role, native } = entry;
  if (!face || !role) return;
  const original = ORIGINAL_TILE_FILL.get(face);
  if (!original) return;
  if (role === native && role !== "wired_client" && !FORCE_CUSTOM_ROLE_FILLS.has(role)) {
    if (original.inline) face.style.setProperty("fill", original.inline, original.priority);
    else face.style.removeProperty("fill");
  } else {
    // Preserve native AP/client colours when possible. Explicit role colors keep
    // the gateway, switch, server, VM, and ISP tiles coordinated with their links.
    const fill = roleFill(svg, role, original.computed, nativeFills);
    if (
      face.style.getPropertyValue("fill") !== fill ||
      face.style.getPropertyPriority("fill") !== "important"
    )
      face.style.setProperty("fill", fill, "important");
  }
}
export function applyDeviceRoles(svg: SVGElement, roles: DeviceRoles) {
  const entries = [...svg.querySelectorAll("[data-node-id]")].map((node) => ({
    node,
    role: roles[node.getAttribute("data-node-id")!],
    native: parseRole(node.getAttribute("data-node-type")) ?? "wireless_client",
    face: getTileFace(node),
  }));
  const nativeFills = collectNativeFills(entries);
  for (const entry of entries) setRoleFill(svg, entry, nativeFills);
}
export function applyTileBorders(svg: SVGElement, roles: DeviceRoles) {
  for (const node of svg.querySelectorAll("[data-node-id]")) {
    const id = node.getAttribute("data-node-id")!;
    const role = roles?.[id];
    if (!role) continue;
    const color = linkColorForNode(svg, node, role);
    const polygons = [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")].filter(
      (el) => {
        const style = getComputedStyle(el);
        return (
          style.fill !== "none" &&
          style.fill !== "transparent" &&
          style.fill !== "rgba(0, 0, 0, 0)" &&
          Number(style.fillOpacity) > 0 &&
          Number(style.opacity) > 0
        );
      },
    );
    for (const poly of polygons) {
      poly.style.setProperty("stroke", color);
      poly.style.setProperty("stroke-width", "2px");
    }
  }
}
// Shallow isometric slabs are generated downwards from the grid plane;
// stacked label tiles already extend upwards from it. Move only verified
// shallow slabs, keeping their artwork, hitbox and label together. Edges
// stay on the original ground plane. No work is done during pan/zoom.
const points = (polygon: Element | null | undefined) =>
  (polygon?.getAttribute("points") || "")
    .trim()
    .split(/\s+/)
    .map((pair) => pair.split(",").map(Number));
const valid = (ps: number[][]) =>
  ps.length === 4 && ps.every((p) => p.length === 2 && p.every(Number.isFinite));
const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
const same = (a: number[], b: number[]) => near(a[0], b[0]) && near(a[1], b[1]);
function isDiamond(top: number[][]) {
  const [north, east, south, west] = top;
  return (
    near(north[0], south[0]) &&
    near(east[1], west[1]) &&
    north[1] < east[1] &&
    east[1] < south[1] &&
    west[0] < north[0] &&
    east[0] > north[0]
  );
}
function validSlabFaces(top: number[][], side: number[][]) {
  return valid(top) && valid(side) && isDiamond(top);
}
function slabDepth(top: number[][], side: number[][]) {
  if (!validSlabFaces(top, side)) return 0;
  const [north, south, west] = [top[0], top[2], top[3]];
  const depth = side[2][1] - side[1][1];
  if (
    !(depth > 0 && depth < (south[1] - north[1]) / 2) ||
    !same(side[0], west) ||
    !same(side[1], south) ||
    !near(side[2][0], south[0]) ||
    !near(side[3][0], west[0]) ||
    !near(side[3][1] - west[1], depth)
  )
    return 0;
  return depth;
}
function nodeSlabDepth(node: Element) {
  const polygons = [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")];
  const isp = node.getAttribute("data-node-id")! === ISP_NODE_ID;
  const hit = node.querySelector<SVGPolygonElement>(":scope > polygon.node-hitbox");
  if (!isp && (!hit || polygons.length < 4)) return 0;
  const top = points(isp ? polygons[2] : hit);
  const side = points(isp ? polygons[0] : polygons[(hit ? polygons.indexOf(hit) : -1) + 1]);
  return slabDepth(top, side);
}
export function alignShallowTileBases(svg: SVGElement) {
  for (const node of svg.querySelectorAll("[data-node-id]")) {
    if (
      node.hasAttribute("data-unm-base-aligned") ||
      node.querySelector<SVGPolygonElement>(":scope > polygon.label-tile")
    )
      continue;
    const depth = nodeSlabDepth(node);
    if (!depth) continue;
    const original = node.getAttribute("transform");
    node.setAttribute("data-unm-base-original-transform", original ?? "");
    node.setAttribute("data-unm-base-depth", String(depth));
    node.setAttribute("transform", `translate(0 ${-depth})${original ? " " + original : ""}`);
    node.setAttribute("data-unm-base-aligned", "true");
  }
}

export function applyDeviceTileHeights(
  svg: SVGElement,
  payload: MapPayload | undefined,
  overrides?: Record<string, number | string>,
) {
  if (!overrides) return;
  const heightUnits = parseTileHeightUnits(overrides);
  if (!heightUnits.size) return;
  for (const node of svg.querySelectorAll("[data-node-id]")) {
    applyDeviceTileHeight(node, payload, heightUnits);
  }
}

function parseTileHeightUnits(overrides: Record<string, number | string>) {
  return new Map(
    Object.entries(overrides)
      .map(([device, value]) => [deviceKey(device), parseTileHeightUnitsValue(value)] as const)
      .filter((entry): entry is readonly [string, number] => entry[1] !== null),
  );
}

function applyDeviceTileHeight(
  node: Element,
  payload: MapPayload | undefined,
  heightUnits: Map<string, number>,
) {
  const id = node.getAttribute("data-node-id");
  if (!id) return;
  const units = findTileHeightOverride(
    [
      id,
      payload?.node_names?.[id],
      node.getAttribute("aria-label"),
      node.querySelector(":scope > text")?.textContent,
    ],
    heightUnits,
  );
  if (units === undefined) return;
  if (id === ISP_NODE_ID) {
    setIspTileDepth(node, units);
    return;
  }
  const labelTile = node.querySelector<SVGPolygonElement>(":scope > polygon.label-tile");
  if (labelTile) setRaisedTileDepth(node, labelTile, units);
  else setShallowTileDepth(node, units);
}

function findTileHeightOverride(
  aliases: Array<string | null | undefined>,
  overrides: Map<string, number>,
) {
  for (const alias of aliases) {
    if (typeof alias !== "string" || !alias.trim()) continue;
    const height = overrides.get(deviceKey(alias));
    if (height !== undefined) return height;
  }
}

function deviceKey(value: string) {
  const key = value.trim().toLowerCase();
  const compactMac = key.replace(/[:.-]/g, "");
  return /^[0-9a-f]{12}$/.test(compactMac) ? compactMac : key;
}

function parseTileHeightUnitsValue(value: number | string): number | null {
  const text = typeof value === "number" ? String(value) : value.trim();
  const match = text.match(/^(\d+)\s*U?$/i);
  if (!match) return null;
  const units = Number(match[1]);
  return units <= 10 ? units : null;
}

function setRaisedTileDepth(node: Element, top: SVGPolygonElement, units: number) {
  const geometry = raisedTileGeometry(node, top);
  if (!geometry || (!geometry.unitDepth && units > 0)) return;
  const target = geometry.unitDepth * units;
  const shift = geometry.depth - target;
  // The label face can already be at target depth while a side wall is shorter.
  // Rebase each wall on the fixed hitbox plane instead of applying one shared delta.
  const targetTop = geometry.ground.map(([x, y]) => [x, y - target]);
  writePoints(top, targetTop);
  const adjustedSides = geometry.sides.map((side) => positionRaisedTileSide(side, targetTop));
  centerTileNameLabels(
    node,
    geometry.sides.map(({ points: sidePoints }) => sidePoints),
    adjustedSides,
  );
  shiftTileArtwork(node, shift);
}

function positionRaisedTileSide(side: RaisedTileSide, targetTop: number[][]) {
  const adjusted = side.points.map((point, index) => {
    const edgePoint = side.edge.side.indexOf(index);
    return edgePoint < 0 ? point : targetTop[side.edge.top[edgePoint]];
  });
  writePoints(side.polygon, adjusted);
  return adjusted;
}

function raisedTileGeometry(node: Element, top: SVGPolygonElement) {
  const ground = node.querySelector<SVGPolygonElement>(":scope > polygon.node-hitbox");
  if (!ground) return null;
  const topPoints = points(top);
  const groundPoints = points(ground);
  const depth = groundPoints[0]?.[1] - topPoints[0]?.[1];
  if (!valid(topPoints) || !valid(groundPoints) || !(depth > 0)) return null;
  if (!raisedTileTopMatchesGround(topPoints, groundPoints, depth)) return null;
  const sides = raisedTileSides(node, top, ground, topPoints);
  if (!sides.length) return null;
  return {
    ground: groundPoints,
    sides,
    depth,
    unitDepth: tileUnitDepth(groundPoints),
  };
}

function raisedTileTopMatchesGround(top: number[][], ground: number[][], depth: number) {
  return top.every((point, index) => same(point, [ground[index][0], ground[index][1] - depth]));
}

function raisedTileSides(
  node: Element,
  top: SVGPolygonElement,
  ground: SVGPolygonElement,
  topPoints: number[][],
) {
  // Trust the renderer's explicit side markers before applying shape heuristics.
  const labelledSides = [
    ...node.querySelectorAll<SVGPolygonElement>(":scope > polygon.label-tile-side"),
  ];
  const candidates = labelledSides.length
    ? labelledSides
    : [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")].filter(
        (polygon) => polygon !== top && polygon !== ground,
      );
  return candidates.flatMap((polygon) => {
    const sidePoints = points(polygon);
    if (!valid(sidePoints) || (!labelledSides.length && isDiamond(sidePoints))) return [];
    const edge = raisedTileTopEdge(sidePoints, topPoints);
    return edge ? [{ polygon, points: sidePoints, edge }] : [];
  });
}

type RaisedTileEdge = { side: [number, number]; top: [number, number] };
type RaisedTileSide = {
  polygon: SVGPolygonElement;
  points: number[][];
  edge: RaisedTileEdge;
};

function raisedTileTopEdge(side: number[][], top: number[][]): RaisedTileEdge | null {
  if (!valid(side)) return null;
  let best: RaisedTileEdge | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let edge = 0; edge < top.length; edge++) {
    const next = (edge + 1) % top.length;
    for (let first = 0; first < side.length; first++) {
      const second = (first + 1) % side.length;
      for (const [sideIndexes, topIndexes] of [
        [
          [first, second],
          [edge, next],
        ],
        [
          [second, first],
          [edge, next],
        ],
      ] as Array<[[number, number], [number, number]]>) {
        const distance =
          pointDistanceSquared(side[sideIndexes[0]], top[topIndexes[0]]) +
          pointDistanceSquared(side[sideIndexes[1]], top[topIndexes[1]]);
        if (distance < bestDistance) {
          best = {
            side: sideIndexes,
            top: topIndexes,
          };
          bestDistance = distance;
        }
      }
    }
  }
  return best;
}

function pointDistanceSquared(first: number[], second: number[]) {
  return (first[0] - second[0]) ** 2 + (first[1] - second[1]) ** 2;
}

type ShallowTileSide = { polygon: SVGPolygonElement; points: number[][] };

function shallowTileSides(node: Element, ground: SVGPolygonElement): ShallowTileSide[] {
  return [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")].flatMap((polygon) => {
    if (polygon === ground) return [];
    const sidePoints = points(polygon);
    return sideDepth(sidePoints) ? [{ polygon, points: sidePoints }] : [];
  });
}

function positionShallowTileSide(side: ShallowTileSide, shift: number) {
  const adjusted = side.points.map(([x, y], point) => [x, y + (point > 1 ? shift : 0)]);
  writePoints(side.polygon, adjusted);
  return adjusted;
}

function setShallowTileDepth(node: Element, units: number) {
  const polygons = [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")];
  const ground = node.querySelector<SVGPolygonElement>(":scope > polygon.node-hitbox");
  if (!ground || polygons.length < 4) return;
  const topPoints = points(ground);
  const current = slabDepth(topPoints, points(polygons[polygons.indexOf(ground) + 1]));
  if (!current) return;
  const sides = shallowTileSides(node, ground);
  if (!sides.length || sides.some((side) => !near(sideDepth(side.points), current))) return;
  const target = tileUnitDepth(topPoints) * units;
  if (!target && units !== 0) return;
  const original = node.getAttribute("data-unm-base-original-transform");
  if (original === null) return;
  const shift = target - current;
  const adjustedSides = sides.map((side) => positionShallowTileSide(side, shift));
  centerTileNameLabels(
    node,
    sides.map(({ points: sidePoints }) => sidePoints),
    adjustedSides,
  );
  const suffix = original.trim();
  node.setAttribute("transform", `translate(0 ${-target})${suffix ? ` ${suffix}` : ""}`);
  node.setAttribute("data-unm-base-depth", String(target));
}

function setIspTileDepth(node: Element, units: number) {
  const polygons = [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon")];
  if (polygons.length < 3) return;
  const top = polygons[2];
  const sides = polygons.slice(0, 2);
  const topPoints = points(top);
  const originalSidePoints = sides.map((side) => points(side));
  const currentDepths = originalSidePoints.map((side) => sideDepth(side));
  if (!valid(topPoints) || currentDepths.some((depth) => !depth)) return;
  const current = currentDepths[0];
  if (!currentDepths.every((depth) => near(depth, current))) return;
  const target = tileUnitDepth(topPoints) * units;
  if (!target && units !== 0) return;
  const original = node.getAttribute("data-unm-base-original-transform");
  if (original === null) return;
  const change = target - current;
  const adjustedSidePoints = sides.map((side, index) => {
    const sidePoints = originalSidePoints[index].map(([x, y], point) => [
      x,
      y + (point > 1 ? change : 0),
    ]);
    writePoints(side, sidePoints);
    return sidePoints;
  });
  centerTileNameLabels(node, originalSidePoints, adjustedSidePoints);
  const suffix = original.trim();
  node.setAttribute("transform", `translate(0 ${-target})${suffix ? ` ${suffix}` : ""}`);
  node.setAttribute("data-unm-base-depth", String(target));
}

function sideDepth(side: number[][]) {
  if (!valid(side)) return 0;
  const depth = side[2][1] - side[1][1];
  if (
    !(depth > 0) ||
    !near(side[3][1] - side[0][1], depth) ||
    !near(side[0][0], side[3][0]) ||
    !near(side[1][0], side[2][0])
  )
    return 0;
  return depth;
}

function centerTileNameLabels(
  node: Element,
  originalSides: number[][][],
  adjustedSides: number[][][],
) {
  const isIsp = node.getAttribute("data-node-id") === ISP_NODE_ID;
  const labels = isIsp
    ? [node.querySelector<SVGTextElement>(":scope > text")].filter(
        (label): label is SVGTextElement => label !== null,
      )
    : [...node.querySelectorAll<SVGTextElement>(":scope > text.node-label")];
  for (const label of labels) {
    const currentY = svgTextTranslateY(label);
    let bestSide: number | undefined;
    let bestDistance = Number.POSITIVE_INFINITY;
    originalSides.forEach((side, index) => {
      if (!valid(side) || !valid(adjustedSides[index] ?? [])) return;
      const distance = Math.abs(sideCenterY(side) - currentY);
      if (distance < bestDistance) {
        bestSide = index;
        bestDistance = distance;
      }
    });
    if (bestSide !== undefined) setSvgTextTranslateY(label, sideCenterY(adjustedSides[bestSide]));
  }
}

function sideCenterY(side: number[][]) {
  return side.reduce((sum, point) => sum + point[1], 0) / side.length;
}

function svgTextTranslateY(label: SVGTextElement) {
  const transform = label.getAttribute("transform") ?? "";
  const translate = transform.match(/translate\(\s*[-+\d.e]+(?:[\s,]+([-+\d.e]+))?\s*\)/i);
  if (translate) return Number(translate[1] ?? 0);
  return Number(label.getAttribute("y") ?? 0);
}

function setSvgTextTranslateY(label: SVGTextElement, y: number) {
  const transform = label.getAttribute("transform") ?? "";
  const translate = /translate\(\s*([-+\d.e]+)(?:[\s,]+([-+\d.e]+))?\s*\)/i;
  if (translate.test(transform)) {
    label.setAttribute(
      "transform",
      transform.replace(translate, (_match, x: string) => `translate(${x} ${y})`),
    );
    return;
  }
  const delta = y - svgTextTranslateY(label);
  label.setAttribute("transform", `translate(0 ${delta})${transform ? ` ${transform}` : ""}`);
}

function tileUnitDepth(top: number[][]) {
  if (!valid(top) || !isDiamond(top)) return 0;
  return (top[2][1] - top[0][1]) * 0.15;
}

function writePoints(polygon: SVGPolygonElement, polygonPoints: number[][]) {
  polygon.setAttribute("points", polygonPoints.map((point) => point.join(",")).join(" "));
}

function shiftTileArtwork(node: Element, shift: number) {
  if (Math.abs(shift) < 0.001) return;
  for (const image of node.querySelectorAll(":scope > image")) {
    const original =
      image.getAttribute("data-unm-base-transform") ?? image.getAttribute("transform") ?? "";
    const totalShift = Number(image.getAttribute("data-unm-tile-height-shift") ?? 0) + shift;
    image.setAttribute("data-unm-base-transform", original);
    if (Math.abs(totalShift) < 0.001) {
      image.removeAttribute("data-unm-tile-height-shift");
      if (original) image.setAttribute("transform", original);
      else image.removeAttribute("transform");
      continue;
    }
    image.setAttribute("data-unm-tile-height-shift", String(totalShift));
    image.setAttribute("transform", `translate(0 ${totalShift})${original ? ` ${original}` : ""}`);
  }
}

// Use actual painted tile colours, including role overrides and SVG themes.
// Sample a gradient to a solid stroke so vertical/horizontal links also render.
const LINK_STYLES = new WeakMap<SVGPathElement, Record<string, [string, string]>>();
const INFRASTRUCTURE_ROLES = new Set(["isp", "gateway", "switch", "ap", "server"]);
function linkColorForNode(svg: SVGElement, node: Element | undefined, role: MapRole) {
  const face = node && getTileFace(node);
  if (!face) return ROLE_COLORS[role];
  const fill = getComputedStyle(face).fill;
  const match = fill.match(/^url\(["']?(?:[^#"']*)#([^"')]+)["']?\)$/);
  if (match) return gradientLinkColor(svg, match[1], role);
  return fill && fill !== "none" && fill !== "transparent" ? fill : ROLE_COLORS[role];
}
function gradientLinkColor(svg: SVGElement, id: string, role: MapRole) {
  const gradient = svg.querySelector(`#${CSS.escape(id)}`);
  const stops = [...(gradient?.querySelectorAll("stop") ?? [])];
  if (stops.length) {
    const colors = [stops[0], stops[stops.length - 1]].map(
      (stop) => getComputedStyle(stop).stopColor,
    );
    const rgb = colors.map((c) => /^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/i.exec(c));
    if (rgb[0] && rgb[1])
      return `rgb(${[1, 2, 3].map((i) => Math.round((Number(rgb[0]![i]) + Number(rgb[1]![i])) / 2)).join(",")})`;
    return colors[0];
  }
  return ROLE_COLORS[role];
}
function restoreLinkStyles(paths: SVGPathElement[]) {
  // Restore original styles even if this card is rewired in place.
  for (const path of paths) {
    if (!LINK_STYLES.has(path))
      LINK_STYLES.set(
        path,
        Object.fromEntries(
          ["stroke", "stroke-dasharray"].map((prop) => [
            prop,
            [path.style.getPropertyValue(prop), path.style.getPropertyPriority(prop)],
          ]),
        ),
      );
    for (const [prop, [value, priority]] of Object.entries(LINK_STYLES.get(path) ?? {})) {
      if (value) path.style.setProperty(prop, value, priority);
      else path.style.removeProperty(prop);
    }
  }
}
function collectEdges(paths: SVGPathElement[], payload?: MapPayload) {
  const edgeByKey = buildEdgeLookup(payload?.edges ?? []);
  const edges = [...(payload?.edges ?? [])];
  for (const path of paths) {
    const left = path.getAttribute("data-edge-left"),
      right = path.getAttribute("data-edge-right");
    if (left && right && !edgeByKey.has(edgeKey(left, right))) {
      const edge = { left, right };
      edges.push(edge);
      edgeByKey.set(edgeKey(left, right), edge);
    }
  }
  return { edges, edgeByKey };
}
function gatewayDistances(edges: MapPayload["edges"], roles: DeviceRoles) {
  const neighbors = buildNeighbors(edges);
  const distance = new Map();
  const queue = Object.keys(roles).filter((id) => roles[id] === "gateway");
  queue.forEach((id) => distance.set(id, 0));
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    // Endpoints are not transit devices.
    if (!INFRASTRUCTURE_ROLES.has(roles[id])) continue;
    for (const next of neighbors.get(id) ?? [])
      if (!distance.has(next)) {
        distance.set(next, distance.get(id) + 1);
        queue.push(next);
      }
  }
  return distance;
}
function closerParent(
  left: string,
  right: string,
  uplink: (id: string) => string | null,
  distance: Map<string, number>,
) {
  const leftIsParent = uplink(right) === left.toLowerCase();
  const rightIsParent = uplink(left) === right.toLowerCase();
  if (leftIsParent !== rightIsParent) return leftIsParent ? left : right;
  const dl = distance.get(left) ?? Infinity,
    dr = distance.get(right) ?? Infinity;
  if (dl !== dr) return dl < dr ? left : right;
  // Equal-depth links have no unique upstream side. Keep their original colour.
  return null;
}
function upstreamResolver(
  payload: MapPayload | undefined,
  roles: DeviceRoles,
  distance: Map<string, number>,
) {
  const uplink = (id: string) => {
    const value =
      payload?.device_details?.[id]?.uplink_device ??
      payload?.client_details?.[id]?.connected_to_mac;
    return typeof value === "string" ? value.trim().toLowerCase() : null;
  };
  const infrastructure = (id: string) => INFRASTRUCTURE_ROLES.has(roles[id]);
  return (left: string, right: string) => {
    if (left === right) return null;
    if (infrastructure(left) !== infrastructure(right)) return infrastructure(left) ? left : right;
    if (!infrastructure(left)) return null;
    const root = rootEndpoint(left, right, roles);
    if (root) return root;
    return closerParent(left, right, uplink, distance);
  };
}
function rootEndpoint(left: string, right: string, roles: DeviceRoles) {
  for (const role of ["isp", "gateway"]) {
    if (roles[left] === role && (role === "isp" || roles[right] !== role)) return left;
    if (roles[right] === role && roles[left] !== role) return right;
  }
  return null;
}
export function applyRoleLinkColors(
  svg: SVGElement,
  payload: MapPayload | undefined,
  roles: DeviceRoles,
  enabled: boolean,
) {
  const paths = [
    ...svg.querySelectorAll<SVGPathElement>(
      "path[data-edge-left][data-edge-right]:not([data-edge-hitbox]), path[data-isp-link]",
    ),
  ];
  restoreLinkStyles(paths);
  if (!enabled) return;
  const nodes = new Map(
    [...svg.querySelectorAll("[data-node-id]")].map((node) => [
      node.getAttribute("data-node-id")!,
      node,
    ]),
  );
  const { edges, edgeByKey } = collectEdges(paths, payload);
  const upstream = upstreamResolver(payload, roles, gatewayDistances(edges, roles));
  const colors = new Map();
  for (const path of paths) {
    if (path.hasAttribute("data-isp-link")) {
      path.style.setProperty(
        "stroke",
        linkColorForNode(svg, nodes.get(ISP_NODE_ID), "isp"),
        "important",
      );
      path.style.setProperty("stroke-width", "4", "important");
      continue;
    }
    const left = path.getAttribute("data-edge-left"),
      right = path.getAttribute("data-edge-right");
    if (!left || !right) continue;
    const parent = upstream(left, right);
    if (!parent) continue;
    if (!colors.has(parent))
      colors.set(parent, linkColorForNode(svg, nodes.get(parent), roles[parent]));
    const color = colors.get(parent);
    if (color) path.style.setProperty("stroke", color, "important");
    styleWirelessDash(path, edgeByKey.get(edgeKey(left, right)));
  }
}
function styleWirelessDash(path: SVGPathElement, edge: MapPayload["edges"][number] | undefined) {
  // Dash only actual wireless edges, not wired uplinks into APs. Preserve
  // the renderer's dash length if present, and all original line opacity.
  if (edge?.wireless === true && getComputedStyle(path).strokeDasharray === "none")
    path.style.setProperty("stroke-dasharray", "8 6", "important");
}
