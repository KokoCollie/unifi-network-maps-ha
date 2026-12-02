import { MAP_ROLES, type MapRole } from "../shared/device-roles";
import type { DeviceType } from "../core/types";

/**
 * Client subtypes from the unifi-topology payload.
 * These are all filtered together under the "client" filter button.
 */
export const CLIENT_SUBTYPES = [
  "client",
  "camera",
  "tv",
  "phone",
  "printer",
  "nas",
  "speaker",
  "game_console",
  "iot",
  "client_cluster",
] as const;

export function createFilterState(): Record<MapRole, boolean> {
  return Object.fromEntries(MAP_ROLES.map((role) => [role, true])) as Record<MapRole, boolean>;
}

export function toggleFilter(
  state: Record<MapRole, boolean>,
  type: MapRole,
): Record<MapRole, boolean> {
  return {
    ...state,
    [type]: !state[type],
  };
}

export function enableFilter(
  state: Record<MapRole, boolean>,
  type: MapRole,
): Record<MapRole, boolean> {
  if (state[type]) {
    return state;
  }
  return {
    ...state,
    [type]: true,
  };
}

export function normalizeDeviceType(type: string): DeviceType {
  if (type === "gateway" || type === "switch" || type === "ap") {
    return type;
  }
  if ((CLIENT_SUBTYPES as readonly string[]).includes(type)) {
    return "client";
  }
  return "other";
}
