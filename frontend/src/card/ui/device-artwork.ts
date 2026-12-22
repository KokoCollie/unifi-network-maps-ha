import { isoPackImages } from "./isopack-images";
import { ISP_NODE_ID, ROLE_COLORS } from "../shared/device-roles";
import { getNodeType } from "../shared/node-utils";
import type { MapPayload } from "../core/types";
// The isometric renderer lifts AP towers. Place replacement artwork using the
// ordinary icon offset relative to the visible tile, including stacked port tiles.
function alignAccessPointIcon(node: Element, icon: SVGImageElement) {
  const stackedTop = node.querySelector<SVGPolygonElement>(":scope > polygon.label-tile");
  const top = stackedTop ?? node.querySelector<SVGPolygonElement>(":scope > polygon.node-hitbox");
  if (!top || top.points.numberOfItems !== 4) return;
  const ys = Array.from(top.points, (point) => point.y);
  const north = Math.min(...ys);
  const tileHeight = Math.max(...ys) - north;
  const iconHeight = icon.height.baseVal.value;
  if (!(tileHeight > 0 && iconHeight > 0)) return;
  const centerY = north + tileHeight * (stackedTop ? 0.43 : 0.41);
  const tileHeightShift = Number(icon.getAttribute("data-unm-tile-height-shift") ?? 0);
  icon.setAttribute("y", String(centerY - iconHeight / 2 - tileHeightShift));
}

function resolveMapIcon(icon: unknown) {
  if (typeof icon !== "string") return null;
  let source = Object.prototype.hasOwnProperty.call(isoPackImages, icon)
    ? isoPackImages[icon]
    : null;
  if (!source && icon.startsWith("/local/")) {
    try {
      const url = new URL(icon, location.href);
      if (url.origin === location.origin && url.pathname.startsWith("/local/")) source = url.href;
    } catch {
      return null;
    }
  }
  return source;
}

const element = <K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
) => {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  return el;
};
function ispDimensions(box: Element, gatewayTop: SVGPolygonElement) {
  // Attribute geometry remains available even while HA is laying out the card.
  const anchor = {
    x: parseFloat(box.getAttribute("x") || "0"),
    y: parseFloat(box.getAttribute("y") || "0"),
    width: parseFloat(box.getAttribute("width") || "0"),
    height: parseFloat(box.getAttribute("height") || "0"),
  };
  const points = Array.from(gatewayTop.points);
  const tile = {
    width: Math.max(...points.map((p) => p.x)) - Math.min(...points.map((p) => p.x)),
    height: Math.max(...points.map((p) => p.y)) - Math.min(...points.map((p) => p.y)),
  };
  return { anchor, tile };
}
function appendIspIcon(art: Element, height: number, configuredIcon?: string) {
  const size = height * 1.08;
  const source = resolveMapIcon(configuredIcon) || isoPackImages.office;
  const officeArtwork = source === isoPackImages.office || /\/office\.svg(?:[?#]|$)/i.test(source);
  // Anchor the building by the centre of its footprint in the icon frame.
  const icon = element("image", {
    x: -size / 2,
    y: -size * (officeArtwork ? 0.77 : 0.59),
    width: size,
    height: size,
    preserveAspectRatio: "xMidYMid meet",
  });
  if (source !== isoPackImages.office)
    icon.addEventListener(
      "error",
      () => {
        icon.setAttribute("y", String(-size * 0.77));
        icon.setAttribute("href", isoPackImages.office);
      },
      { once: true },
    );
  icon.setAttribute("href", source);
  art.append(icon);
}
function providerName(firstLine: string, configuredName?: string) {
  const provider = firstLine
    .replace(/^WAN\d*:\s*/i, "")
    .split(/\s+\((?:Link\s|ISP\s|active\)|disabled\))/i)[0]
    .trim();
  return (typeof configuredName === "string" && configuredName.trim()) || provider || "ISP";
}
function moveWanLinkToGround(svg: SVGElement, wan: Element, link: SVGPathElement, art: Element) {
  // SVG paints later siblings over earlier ones. The original WAN group is
  // appended after the devices, so its link would cross over the gateway.
  // Keep only the tile in that group and put the link in the ground layer.
  const firstDevice = [...svg.querySelectorAll("[data-node-id]")].find((node) => node !== art);
  if (firstDevice && wan.parentNode === svg) {
    let layer: Node = firstDevice;
    while (layer.parentNode && layer.parentNode !== svg) layer = layer.parentNode;
    if (layer.parentNode === svg) {
      const groundLink = element("g", { "data-isp-ground-link": "true", "pointer-events": "none" });
      if (wan.hasAttribute("transform"))
        groundLink.setAttribute("transform", wan.getAttribute("transform")!);
      groundLink.append(link);
      svg.insertBefore(groundLink, layer);
    }
  }
  link.style.pointerEvents = "none";
}
function ispAnchors(svg: SVGElement) {
  const wan = svg.querySelector("g.wan-upstream");
  const box = wan?.querySelector(":scope > rect");
  const gatewayTop =
    svg.querySelector<SVGPolygonElement>('[data-node-type="gateway"] > polygon.node-hitbox') ??
    svg.querySelector<SVGPolygonElement>("[data-node-id] > polygon.node-hitbox");
  if (!wan || !box || !gatewayTop || wan.hasAttribute("data-isp-tile")) return;
  const link = wan.querySelector<SVGPathElement>(":scope > path");
  if (!link) return;
  return { wan, box, gatewayTop, link };
}
export function renderIspTile(svg: SVGElement, configuredIcon?: string, configuredName?: string) {
  const anchors = ispAnchors(svg);
  if (!anchors) return;
  const { wan, box, gatewayTop, link } = anchors;
  const { anchor, tile } = ispDimensions(box, gatewayTop);
  if (!(anchor.width > 0 && tile.width > 0 && tile.height > 0)) return;
  const labels = [...wan.querySelectorAll(":scope > text")];
  const wanLines = labels
    .flatMap((el) => {
      const spans = [...el.querySelectorAll("tspan")];
      return spans.length ? spans.map((s) => s.textContent.trim()) : [el.textContent.trim()];
    })
    .filter(Boolean);
  const width = Math.min(tile.width, anchor.width);
  const height = (tile.height * width) / tile.width;
  const x = width / 2,
    y = height / 2,
    depth = height * 0.15;
  // The WAN line leaves the gateway from its upper-right face. Match it
  // at the midpoint of the ISP tile's lower-left face, on the same axis.
  const start = link.getPointAtLength(0);
  const centerX = anchor.x + x / 2;
  const centerY = start.y - ((centerX - start.x) * y) / x;
  link.setAttribute("d", `M ${start.x} ${start.y} L ${centerX} ${centerY}`);
  const art = element("g", {
    transform: `translate(${centerX} ${centerY})`,
    "data-node-id": ISP_NODE_ID,
    "data-node-type": "isp",
    "data-node-role": "isp",
  });
  const edge = ROLE_COLORS.isp;
  const face = (points: string, fill: string) =>
    art.append(element("polygon", { points, fill, stroke: edge, "stroke-width": 2 }));
  face(`${-x},0 0,${y} 0,${y + depth} ${-x},${depth}`, "#5a5a5a");
  face(`0,${y} ${x},0 ${x},${depth} 0,${y + depth}`, "#4a4a4a");
  face(`0,${-y} ${x},0 0,${y} ${-x},0`, edge);
  appendIspIcon(art, height, configuredIcon);
  const label = element("text", {
    transform: `translate(${-x / 2} ${y / 2 + depth * 0.5}) rotate(${(Math.atan2(y, x) * 180) / Math.PI}) skewX(30)`,
    "text-anchor": "middle",
    "font-size": Math.min(depth * 0.85, 12),
    fill: labels[0]?.getAttribute("fill") || "white",
  });
  const firstLine = wanLines[0] ?? "";
  label.textContent = providerName(firstLine, configuredName);
  art.append(label);
  wan.replaceChildren(link, art);
  wan.setAttribute("data-isp-tile", "");
  wan.removeAttribute("pointer-events");
  art.setAttribute("aria-label", label.textContent);
  art.setAttribute("data-isp-lines", JSON.stringify(wanLines));
  link.setAttribute("data-isp-link", "true");
  moveWanLinkToGround(svg, wan, link, art);
  const gateway = gatewayTop.closest("[data-node-id]")?.getAttribute("data-node-id")!;
  if (gateway) art.setAttribute("data-isp-gateway", gateway);
}

export function applyDeviceIcons(
  svg: SVGElement,
  payload: MapPayload | undefined,
  overrides?: Record<string, string>,
) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) return;
  const sources = new Map();
  for (const [key, icon] of Object.entries(overrides)) {
    const source = resolveMapIcon(icon);
    if (source) sources.set(key.trim().toLowerCase(), source);
  }
  if (!sources.size) return;
  for (const node of svg.querySelectorAll("[data-node-id]")) {
    applyNodeIcon(node, payload, sources);
  }
}
function applyNodeIcon(
  node: Element,
  payload: MapPayload | undefined,
  sources: Map<string, string>,
) {
  const id = node.getAttribute("data-node-id")!;
  const name = payload?.node_names?.[id] ?? id;
  const source = sources.get(id.toLowerCase()) ?? sources.get(name.trim().toLowerCase());
  if (!source) return;
  const icon = node.querySelector<SVGImageElement>(
    ':scope > image[filter*="iso-icon-emboss"], :scope > image',
  );
  if (!icon) return;
  const original = icon.getAttribute("href");
  const originalY = icon.getAttribute("y");
  const type = node.getAttribute("data-node-type") ?? getNodeType(payload, id);
  const shouldAlignAccessPoint = type === "ap" && source !== isoPackImages.tower;
  icon.addEventListener(
    "error",
    () => {
      if (originalY === null) icon.removeAttribute("y");
      else icon.setAttribute("y", originalY);
      if (original === null) icon.removeAttribute("href");
      else icon.setAttribute("href", original);
    },
    { once: true },
  );
  icon.setAttribute("href", source);
  if (shouldAlignAccessPoint) scheduleAccessPointAlignment(node, icon);
}
// Re-align once the replacement artwork has loaded and its size is known.
function scheduleAccessPointAlignment(node: Element, icon: SVGImageElement) {
  icon.addEventListener(
    "load",
    () => requestAnimationFrame(() => alignAccessPointIcon(node, icon)),
    { once: true },
  );
  alignAccessPointIcon(node, icon);
  requestAnimationFrame(() => alignAccessPointIcon(node, icon));
}
