import type { MapPayload, Edge } from "../core/types";
import { edgeKey } from "./svg";
// Optional presentation-layer deduplication. Preserve the original payload and SVG.
const DEDUP_PAYLOAD_CACHE = new WeakMap<MapPayload, MapPayload>();
export function deduplicatedPayload(payload: MapPayload | undefined): MapPayload | undefined {
  if (!payload || !Array.isArray(payload.edges)) return payload;
  if (DEDUP_PAYLOAD_CACHE.has(payload)) return DEDUP_PAYLOAD_CACHE.get(payload);
  const byPair = new Map<string, Edge>();
  // Retain the last record, matching the card's existing edge lookup behavior.
  for (const edge of payload.edges) byPair.set(edgeKey(edge.left, edge.right), edge);
  const result =
    byPair.size === payload.edges.length ? payload : { ...payload, edges: [...byPair.values()] };
  DEDUP_PAYLOAD_CACHE.set(payload, result);
  return result;
}
function groupPaths(svg: SVGElement) {
  const groups = new Map<string, SVGPathElement[]>(),
    incoming = new Map<string, Set<string>>();
  const paths = svg.querySelectorAll<SVGPathElement>(
    "path[data-edge-left][data-edge-right]:not([data-edge-hitbox])",
  );
  for (const path of paths) {
    const left = path.getAttribute("data-edge-left"),
      right = path.getAttribute("data-edge-right");
    if (!left || !right || left === right) continue;
    const key = edgeKey(left, right);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(path);
    if (!incoming.has(right)) incoming.set(right, new Set());
    incoming.get(right)!.add(left);
  }
  return { groups, incoming };
}
function removeDuplicatePaths(group: SVGPathElement[], keep: SVGPathElement) {
  for (const path of group) {
    if (path === keep) continue;
    const hitbox = path.nextElementSibling;
    if (
      hitbox?.hasAttribute("data-edge-hitbox") &&
      hitbox.getAttribute("d") === path.getAttribute("d")
    )
      hitbox.remove();
    path.remove();
  }
}
export function deduplicateSvgLinks(svg: SVGElement) {
  const { groups, incoming } = groupPaths(svg);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const lengths = group.map((path) => {
      try {
        return path.getTotalLength();
      } catch {
        return Infinity;
      }
    });
    if (!lengths.every((n) => Number.isFinite(n) && n > 0)) continue;
    const keep = group[lengths.indexOf(Math.min(...lengths))];
    removeDuplicatePaths(group, keep);
    collapseSingleParentPlatform(svg, group, keep, incoming);
  }
}
function collapseSingleParentPlatform(
  svg: SVGElement,
  group: SVGPathElement[],
  keep: SVGPathElement,
  incoming: Map<string, Set<string>>,
) {
  // Only collapse a verified raised platform with one unique incoming parent,
  // and only when all duplicate paths agree on the downstream endpoint.
  const target = keep.getAttribute("data-edge-right");
  if (
    target &&
    incoming.get(target)?.size === 1 &&
    group.every((p) => p.getAttribute("data-edge-right") === target)
  ) {
    const node = [...svg.querySelectorAll("[data-node-id]")].find(
      (n) => n.getAttribute("data-node-id")! === target,
    );
    if (node) collapseDuplicatePlatform(node);
  }
}
function collapseDuplicatePlatform(node: Element) {
  if (node.hasAttribute("data-unm-dedup-platform")) return;
  const top = node.querySelector<SVGPolygonElement>(":scope > polygon.label-tile");
  const ground = node.querySelector<SVGPolygonElement>(":scope > polygon.node-hitbox");
  const sides = [...node.querySelectorAll<SVGPolygonElement>(":scope > polygon.label-tile-side")];
  const read = (el: SVGPolygonElement | null) =>
    el ? Array.from((el as SVGPolygonElement).points, (p) => [p.x, p.y]) : [];
  const t = read(top),
    g = read(ground);
  if (t.length !== 4 || g.length !== 4 || sides.length !== 2) return;
  const oldDepth = g[0][1] - t[0][1];
  const depth = (g[2][1] - g[0][1]) * 0.15;
  const shift = oldDepth - depth;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  if (
    !(depth > 0 && shift > 0) ||
    !t.every((p, i) => near(p[0], g[i][0]) && near(p[1] + oldDepth, g[i][1]))
  )
    return;
  const sidePoints = sides.map(read);
  if (
    !sidePoints.every(
      (ps) =>
        ps.length === 4 &&
        near(ps[0][0], ps[3][0]) &&
        near(ps[1][0], ps[2][0]) &&
        near(ps[2][1] - ps[1][1], oldDepth) &&
        near(ps[3][1] - ps[0][1], oldDepth),
    )
  )
    return;
  const write = (el: SVGPolygonElement, ps: number[][]) =>
    el.setAttribute("points", ps.map((p) => p.join(",")).join(" "));
  write(
    top!,
    t.map(([x, y]) => [x, y + shift]),
  );
  sides.forEach((side, i) =>
    write(
      side,
      sidePoints[i].map(([x, y], j) => [x, y + (j < 2 ? shift : 0)]),
    ),
  );
  shiftImages(node, shift);
  node.setAttribute("data-unm-dedup-platform", "true");
}
function shiftImages(node: Element, shift: number) {
  for (const image of node.querySelectorAll(":scope > image")) {
    const transform = image.getAttribute("transform");
    image.setAttribute("transform", `translate(0 ${shift})${transform ? " " + transform : ""}`);
  }
}
