import type { MapPayload, CardConfig } from "../core/types";
export const ISP_NODE_ID = "__unm_isp__";
export const MAP_ROLES = [
  "isp",
  "gateway",
  "switch",
  "server",
  "ap",
  "virtual_machine",
  "wired_client",
  "wireless_client",
] as const;
export type MapRole = (typeof MAP_ROLES)[number];
export type DeviceRoles = Record<string, MapRole>;
export const ROLE_LABELS = {
  isp: "ISP",
  gateway: "Gateway",
  ap: "Access Point",
  switch: "Switch",
  server: "Server",
  virtual_machine: "Virtual Machine",
  wired_client: "Wired Clients",
  wireless_client: "Wireless Clients",
};
export const ROLE_PLURALS = {
  ...ROLE_LABELS,
  isp: "ISPs",
  gateway: "Gateways",
  switch: "Switches",
  server: "Servers",
  ap: "Access Points",
  virtual_machine: "Virtual Machines",
};
export const ROLE_COLORS = {
  isp: "#a74861",
  gateway: "#dec34d",
  ap: "#69a975",
  switch: "#5fb3ee",
  server: "#56b7ad",
  virtual_machine: "#df8b4e",
  wired_client: "#df736f",
  wireless_client: "#ad77c3",
};

export function parseRole(value: unknown): MapRole | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toLowerCase().replace(/[ -]+/g, "_");
  const aliases: Record<string, MapRole> = {
    access_point: "ap",
    access_points: "ap",
    gateways: "gateway",
    switches: "switch",
    server: "server",
    servers: "server",
    vm: "virtual_machine",
    vms: "virtual_machine",
    virtual_machines: "virtual_machine",
    isps: "isp",
    wired: "wired_client",
    wireless: "wireless_client",
    wired_clients: "wired_client",
    wireless_clients: "wireless_client",
  };
  return Object.prototype.hasOwnProperty.call(aliases, key)
    ? aliases[key]
    : MAP_ROLES.includes(key as MapRole)
      ? (key as MapRole)
      : null;
}
function collectNodeTypes(payload?: MapPayload, svg?: SVGElement) {
  const types = { ...(payload?.node_types ?? {}) };
  for (const node of svg?.querySelectorAll("[data-node-id]") ?? []) {
    const id = node.getAttribute("data-node-id")!;
    if (id && id !== ISP_NODE_ID && !Object.prototype.hasOwnProperty.call(types, id))
      types[id] = node.getAttribute("data-node-type") ?? "unknown";
  }
  return types;
}
function linkEndpoints(payload: MapPayload | undefined, wireless: boolean) {
  const ids = new Set<string>();
  for (const edge of payload?.edges ?? []) {
    if (edge.wireless === wireless) {
      ids.add(edge.left);
      ids.add(edge.right);
    }
  }
  return ids;
}
function clientRole(
  id: string,
  type: string,
  ssid: string | undefined,
  wireless: Set<string>,
  wired: Set<string>,
): MapRole {
  return (typeof ssid === "string" && ssid.trim()) ||
    (!wired.has(id) && (wireless.has(id) || type === "client_cluster"))
    ? "wireless_client"
    : "wired_client";
}
export function getDeviceRoles(
  payload: MapPayload | undefined,
  config?: CardConfig,
  svg?: SVGElement,
): DeviceRoles {
  const types = collectNodeTypes(payload, svg);
  const overrides = new Map(
    Object.entries(config?.device_roles ?? {}).map(([key, role]) => [
      key.trim().toLowerCase(),
      parseRole(role),
    ]),
  );
  const wired = linkEndpoints(payload, false),
    wireless = linkEndpoints(payload, true);
  const roles: DeviceRoles = Object.create(null);
  const roleForNode = (id: string, type: string): MapRole => {
    const name = payload?.node_names?.[id] ?? id;
    const override = overrides.get(id.toLowerCase()) ?? overrides.get(name.trim().toLowerCase());
    return (
      override ??
      parseRole(type) ??
      clientRole(id, type, payload?.node_ssids?.[id], wireless, wired)
    );
  };
  for (const [id, type] of Object.entries(types)) roles[id] = roleForNode(id, type);
  if (svg?.querySelector("[data-isp-tile] [data-node-id]")) roles[ISP_NODE_ID] = "isp";
  return roles;
}
export function visibleRoleCounts(roles: DeviceRoles) {
  const counts = Object.fromEntries(MAP_ROLES.map((role) => [role, 0])) as Record<MapRole, number>;
  for (const role of Object.values(roles))
    if (Object.prototype.hasOwnProperty.call(counts, role)) counts[role]++;
  return counts;
}
