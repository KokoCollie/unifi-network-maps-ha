import type { MapPayload } from "../card/core/types";
import { deduplicatedPayload } from "../card/data/deduplicate-links";
import { getDeviceRoles } from "../card/shared/device-roles";
import { applyDeviceIcons } from "../card/ui/device-artwork";

const payload: MapPayload = {
  node_types: { ap: "ap", phone: "phone", desktop: "client" },
  node_names: { desktop: "Workstation" },
  edges: [
    { left: "ap", right: "phone", wireless: true, speed: 54 },
    { left: "phone", right: "ap", wireless: true, speed: 300 },
  ],
};

it("prefers device ID overrides to name overrides and infers wireless clients from links", () => {
  expect(getDeviceRoles(payload)).toEqual({
    ap: "ap",
    phone: "wireless_client",
    desktop: "wired_client",
  });
  const config = { device_roles: { Workstation: "gateway", DESKTOP: "access point" } };
  expect(getDeviceRoles(payload, config).desktop).toBe("ap");
});

it("keeps the last link in either direction and preserves the original payload", () => {
  const displayed = deduplicatedPayload(payload);
  expect(displayed?.edges).toEqual([payload.edges[1]]);
  expect(payload.edges).toHaveLength(2);
  expect(deduplicatedPayload(payload)).toBe(displayed);
  expect(deduplicatedPayload(displayed)).toBe(displayed);
});

it("restores the renderer's icon when a local replacement fails to load", () => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.innerHTML = '<g data-node-id="desktop"><image href="original.svg" y="4"/></g>';
  const image = svg.querySelector("image")!;
  applyDeviceIcons(svg, payload, { Workstation: "https://example.com/icon.svg" });
  expect(image.getAttribute("href")).toBe("original.svg");
  applyDeviceIcons(svg, payload, { Workstation: "/local/desktop.svg" });
  expect(image.getAttribute("href")).toBe(new URL("/local/desktop.svg", location.href).href);
  image.dispatchEvent(new Event("error"));
  expect(image.getAttribute("href")).toBe("original.svg");
  expect(image.getAttribute("y")).toBe("4");
});
