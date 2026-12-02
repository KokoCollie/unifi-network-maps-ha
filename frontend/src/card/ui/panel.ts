import {
  ISP_NODE_ID,
  ROLE_COLORS,
  ROLE_LABELS,
  ROLE_PLURALS,
  MAP_ROLES,
  parseRole,
  visibleRoleCounts,
  type DeviceRoles,
  type MapRole,
} from "../shared/device-roles";
import type {
  EdgeConnection,
  MapPayload,
  Neighbor,
  NodeStatus,
  StatusCounts,
  SignalQuality,
  VlanInfo,
  VpnTunnel,
} from "../core/types";
import type { IconName } from "./icons";
import {
  getNodeEntityId,
  getNodeIpFromPayload,
  getNodeModel,
  getNodeType,
  nodeMacFromId,
} from "../shared/node-utils";
import { formatEntityState } from "../shared/entity-state";
import { extractPortInfo, portSortNumber } from "../shared/port-label";
import { CLIENT_SUBTYPES } from "../interaction/filter-state";

export type IspInfo = { name: string; lines: string[]; gateway: string | null };
export type PanelContext = {
  roles?: DeviceRoles;
  ispInfo?: IspInfo | null;
  ispStats?: Record<string, string>;
  forceRefreshing?: boolean;
  payload?: MapPayload;
  selectedNode?: string;
  activeTab: "overview" | "stats" | "actions";
  /** Nodes left by the card's network filter; the overview counts only these. */
  visibleNodes?: Set<string>;
};

export type PanelHelpers = {
  escapeHtml: (value: string) => string;
  getNodeTypeIcon: (nodeType: string) => string;
  getStatusBadgeHtml: (state: "online" | "offline" | "unknown") => string;
  formatLastChanged: (value: string | null | undefined) => string;
  getIcon: (name: IconName) => string;
  getDomainIcon: (domain: string) => string;
  localize: (key: string, replacements?: Record<string, string | number>) => string;
};

export function renderPanelContent(context: PanelContext, helpers: PanelHelpers): string {
  if (!context.selectedNode) {
    return renderMapOverview(context, helpers);
  }
  if (context.selectedNode === ISP_NODE_ID) return renderIspPanel(context, helpers);
  return renderNodePanel(context, context.selectedNode, helpers);
}
function renderIspPanel(context: PanelContext, helpers: PanelHelpers) {
  const info = context.ispInfo ?? { name: "ISP", lines: [], gateway: null };
  const esc = (value: unknown) => helpers.escapeHtml(String(value));
  const row = (label: string, value: string) =>
    `<div class="stats-row"><span class="stats-row__label">${esc(label)}</span><span class="stats-row__value">${esc(value)}</span></div>`;
  const section = (title: string, rows: string) =>
    `<div class="panel-section"><div class="panel-section__title">${esc(title)}</div><div class="stats-list">${rows}</div></div>`;
  const lines = info.lines;
  const overview =
    section(
      "Internet connection",
      row("Provider", info.name) +
        lines
          .map((line) => {
            const match = line.match(/^(WAN\d*)\s*:\s*(.*)$/i);
            const ip =
              /^(?:\d{1,3}\.){3}\d{1,3}$/.test(line) || /^[0-9a-f:]+:[0-9a-f:]+$/i.test(line);
            return match
              ? row(match[1], match[2])
              : row(ip ? "WAN IP address" : "WAN information", line);
          })
          .join(""),
    ) + connectedGateway(info, context, helpers);
  const stats = Object.entries(context.ispStats ?? {})
    .map(([label, state]) => row(label, state))
    .join("");
  return `<div class="panel-header"><button type="button" class="panel-header__back" data-action="back">←</button><div class="panel-header__info"><div class="panel-header__title-row"><span class="panel-header__title">${esc(info.name)}</span></div><div class="panel-header__badge" style="--role-color:${ROLE_COLORS.isp}">${helpers.getNodeTypeIcon("isp")} ISP</div></div></div><div class="panel-tabs"><button type="button" class="panel-tab ${context.activeTab !== "stats" ? "panel-tab--active" : ""}" data-tab="overview">${helpers.localize("panel.tabs.overview")}</button><button type="button" class="panel-tab ${context.activeTab === "stats" ? "panel-tab--active" : ""}" data-tab="stats">${helpers.localize("panel.tabs.stats")}</button></div><div class="panel-tab-content">${context.activeTab === "stats" ? section("WAN statistics", stats || '<div class="panel-empty__text">No WAN statistics are available. You can add Home Assistant sensor entity IDs under isp_stats in the card YAML.</div>') + section("Reported WAN information", lines.map((line) => row("WAN", line)).join("") || row("WAN", "Unavailable")) : overview}</div>`;
}
function connectedGateway(info: IspInfo, context: PanelContext, helpers: PanelHelpers) {
  return info.gateway
    ? `<div class="panel-section"><div class="panel-section__title">Connected gateway</div><div class="neighbor-list neighbor-list--compact">${renderNeighborItem({ name: info.gateway }, context.payload?.node_names ?? {}, helpers)}</div></div>`
    : "";
}

function renderMapOverview(context: PanelContext, helpers: PanelHelpers): string {
  if (!context.payload) {
    return `
      <div class="panel-empty">
        <div class="panel-empty__icon">${helpers.getIcon("network")}</div>
        <div class="panel-empty__text">${helpers.localize("panel.loading")}</div>
      </div>
    `;
  }
  const nodeTypes = context.roles ?? {};
  const nodes = onlyVisible(Object.keys(nodeTypes), context.visibleNodes);
  const nodeStatus = visibleStatus(context.payload.node_status ?? {}, context.visibleNodes);

  const deviceCounts = visibleRoleCounts(
    Object.fromEntries(nodes.map((id) => [id, nodeTypes[id]])),
  );
  const statusCounts = countNodeStatus(nodeStatus);

  return `
    <div class="panel-header">
      <div class="panel-header__title">${helpers.localize("panel.overview")}</div>
      <button type="button" class="panel-force-refresh" data-action="force-refresh" title="Fetch fresh topology from UniFi" aria-label="Force refresh network topology" ${context.forceRefreshing ? 'disabled aria-busy="true"' : ""}>
        <svg class="panel-force-refresh__icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 6.7"/><path d="M20 4v7h-7"/></svg>
        <span>Refresh</span>
      </button>
    </div>
    ${renderNodeCount(nodes.length, helpers)}
    ${renderOverviewStatusSection(statusCounts, helpers)}
    ${renderOverviewDeviceBreakdown(deviceCounts, helpers)}
    <div class="panel-hint">
      <span class="panel-hint__icon">${helpers.getIcon("hint")}</span>
      ${helpers.localize("panel.hint")}
    </div>
  `;
}

function renderNodePanel(context: PanelContext, name: string, helpers: PanelHelpers): string {
  const safeName = helpers.escapeHtml(getDisplayName(context.payload, name));
  if (!context.payload) {
    return `
      <div class="panel-header">
        <button type="button" class="panel-header__back" data-action="back">←</button>
        <div class="panel-header__title">${safeName}</div>
      </div>
      <div class="panel-empty">
        <div class="panel-empty__text">${helpers.localize("panel.no_data")}</div>
      </div>
    `;
  }

  const nodeType = context.payload.node_types?.[name] ?? "unknown";
  const role = panelRole(context, name, nodeType);
  const typeIcon = helpers.getNodeTypeIcon(role);
  const status = context.payload.node_status?.[name];
  const statusBadge = status ? helpers.getStatusBadgeHtml(status.state) : "";

  return `
    <div class="panel-header">
      <button type="button" class="panel-header__back" data-action="back">←</button>
      <div class="panel-header__info">
        <div class="panel-header__title-row">
          <span class="panel-header__title">${safeName}</span>
          ${statusBadge}
        </div>
        <div class="panel-header__badge" data-device-role="${role}" style="--role-color:${ROLE_COLORS[role]}">${typeIcon} ${ROLE_LABELS[role]}</div>
      </div>
    </div>
    <div class="panel-tabs">
      <button type="button" class="panel-tab ${context.activeTab === "overview" ? "panel-tab--active" : ""}" data-tab="overview">${helpers.localize("panel.tabs.overview")}</button>
      <button type="button" class="panel-tab ${context.activeTab === "stats" ? "panel-tab--active" : ""}" data-tab="stats">${helpers.localize("panel.tabs.stats")}</button>
      <button type="button" class="panel-tab ${context.activeTab === "actions" ? "panel-tab--active" : ""}" data-tab="actions">${helpers.localize("panel.tabs.actions")}</button>
    </div>
    <div class="panel-tab-content">
      ${renderTabContent(context, name, helpers)}
    </div>
  `;
}

export function renderTabContent(
  context: PanelContext,
  name: string,
  helpers: PanelHelpers,
): string {
  switch (context.activeTab) {
    case "overview":
      return renderOverviewTab(context, name, helpers);
    case "stats":
      return renderStatsTab(context, name, helpers);
    case "actions":
      return renderActionsTab(context, name, helpers);
    default:
      return "";
  }
}

function renderOverviewTab(context: PanelContext, name: string, helpers: PanelHelpers): string {
  const edges = context.payload?.edges ?? [];
  const neighbors: Neighbor[] = edges
    .filter((edge) => edge.left === name || edge.right === name)
    .map((edge) => {
      const isLeft = edge.left === name;
      const neighborName = isLeft ? edge.right : edge.left;
      const portInfo = extractPortInfo(edge.label, isLeft);
      return {
        name: neighborName,
        label: portInfo,
        portNumber: portSortNumber(portInfo),
        wireless: edge.wireless,
        poe: edge.poe,
      };
    });
  const uniqueNeighbors: Neighbor[] = Array.from(
    new Map(neighbors.map((n) => [n.name, n])).values(),
  );

  // Sort by port number (ascending), wireless connections last
  const sortedNeighbors = sortNeighborsByPort(uniqueNeighbors);

  const nodeNames = context.payload?.node_names ?? {};
  const neighborList = sortedNeighbors.length
    ? sortedNeighbors.map((n) => renderNeighborItem(n, nodeNames, helpers)).join("")
    : `<div class="panel-empty__text">${helpers.localize("panel.no_connections")}</div>`;

  const relatedEntitiesSection = renderRelatedEntitiesSection(context, name, helpers);
  const vlanSection = renderVlanSection(context, name, helpers);
  const vpnSection = renderVpnTunnelsSection(context, name, helpers);

  return `
    ${vlanSection}
    ${vpnSection}
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.connected_devices")}</div>
      <div class="neighbor-list neighbor-list--compact">${neighborList}</div>
    </div>
    ${relatedEntitiesSection}
  `;
}

function sortNeighborsByPort(neighbors: Neighbor[]): Neighbor[] {
  return [...neighbors].sort((a, b) => {
    // Wireless connections go last
    if (a.wireless && !b.wireless) return 1;
    if (!a.wireless && b.wireless) return -1;
    // Sort by port number
    return (a.portNumber ?? 999) - (b.portNumber ?? 999);
  });
}

function renderNeighborItem(
  n: Neighbor,
  nodeNames: Record<string, string>,
  helpers: PanelHelpers,
): string {
  const badges: string[] = [];
  if (n.label) badges.push(`<span class="badge badge--port">${helpers.escapeHtml(n.label)}</span>`);
  if (n.poe)
    badges.push(`<span class="badge badge--poe">${helpers.localize("panel.badge.poe")}</span>`);
  if (n.wireless)
    badges.push(
      `<span class="badge badge--wireless">${helpers.localize("panel.badge.wifi")}</span>`,
    );

  const displayName = nodeNames[n.name] ?? n.name;
  const safeDisplayName = helpers.escapeHtml(displayName);
  const safeId = helpers.escapeHtml(n.name);
  return `
    <div class="neighbor-item neighbor-item--compact">
      <a href="#" class="neighbor-item__name neighbor-item__name--link" data-navigate-device="${safeId}">${safeDisplayName}</a>
      <span class="neighbor-item__badges">${badges.join("")}</span>
    </div>
  `;
}

function renderVlanSection(context: PanelContext, name: string, helpers: PanelHelpers): string {
  const vlanInfo = getNodeVlanInfo(name, context.payload);
  if (!vlanInfo) {
    return "";
  }

  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.network")}</div>
      <div class="stats-list">
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.vlan")}</span>
          <span class="stats-row__value">${helpers.escapeHtml(vlanInfo.name)}</span>
        </div>
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.vlan_id")}</span>
          <span class="stats-row__value">${vlanInfo.id}</span>
        </div>
      </div>
    </div>
  `;
}

function renderVpnTunnelsSection(
  context: PanelContext,
  name: string,
  helpers: PanelHelpers,
): string {
  const nodeType = context.payload?.node_types?.[name];
  if (nodeType !== "gateway") return "";

  const tunnels = getNodeVpnTunnels(name, context.payload);
  if (tunnels.length === 0) return "";

  const tunnelRows = tunnels
    .map((t) => {
      const statusClass = t.up ? "badge--online" : "badge--offline";
      const statusLabel = t.up
        ? helpers.localize("panel.vpn.status_up")
        : helpers.localize("panel.vpn.status_down");
      const safeName = helpers.escapeHtml(t.name);
      const safeType = helpers.escapeHtml(t.vpn_type);
      const subnets = t.remote_subnets.map((s) => helpers.escapeHtml(s)).join(", ");
      const ifnameRow = t.ifname
        ? `<div class="stats-row"><span class="stats-row__label">${helpers.localize("panel.vpn.interface")}</span><span class="stats-row__value"><code>${helpers.escapeHtml(t.ifname)}</code></span></div>`
        : "";
      const subnetsRow = subnets
        ? `<div class="stats-row"><span class="stats-row__label">${helpers.localize("panel.vpn.remote_subnets")}</span><span class="stats-row__value">${subnets}</span></div>`
        : "";
      return `
        <div class="vpn-tunnel">
          <div class="stats-row">
            <span class="stats-row__label">${safeName}</span>
            <span class="badge ${statusClass}">${statusLabel}</span>
          </div>
          <div class="stats-row">
            <span class="stats-row__label">${helpers.localize("panel.vpn.type")}</span>
            <span class="stats-row__value">${safeType}</span>
          </div>
          ${ifnameRow}
          ${subnetsRow}
        </div>
      `;
    })
    .join("");

  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.vpn_tunnels")}</div>
      <div class="stats-list">${tunnelRows}</div>
    </div>
  `;
}

function getNodeVpnTunnels(name: string, payload?: MapPayload): VpnTunnel[] {
  if (!payload?.vpn_tunnels) return [];
  const mac = name.toLowerCase();
  return payload.vpn_tunnels.filter((t) => !t.gateway_mac || t.gateway_mac.toLowerCase() === mac);
}

function renderRelatedEntitiesSection(
  context: PanelContext,
  name: string,
  helpers: PanelHelpers,
): string {
  const relatedEntities = context.payload?.related_entities?.[name] ?? [];
  if (relatedEntities.length === 0) {
    return "";
  }

  const entityItems = relatedEntities
    .map((entity) => {
      const icon = helpers.getDomainIcon(entity.domain);
      const displayName = entity.friendly_name ?? entity.entity_id;
      const stateClass = getEntityStateClass(entity.state);
      const stateLabel = normalizeStateLabel(
        entity.state,
        entity.domain,
        entity.entity_id,
        helpers.localize,
      );
      const safeDisplayName = helpers.escapeHtml(displayName);
      const safeEntityId = helpers.escapeHtml(entity.entity_id);

      return `
        <div class="entity-item" data-entity-id="${safeEntityId}">
          <span class="entity-item__icon">${icon}</span>
          <div class="entity-item__info">
            <span class="entity-item__name" title="${safeDisplayName}">${safeDisplayName}</span>
            <span class="entity-item__id" title="${safeEntityId}">${safeEntityId}</span>
          </div>
          <span class="entity-item__state ${stateClass}" title="${helpers.escapeHtml(entity.state ?? "")}">${helpers.escapeHtml(stateLabel)}</span>
        </div>
      `;
    })
    .join("");

  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.entities")}</div>
      <div class="entity-list">${entityItems}</div>
    </div>
  `;
}

function normalizeStateLabel(
  state: string | null,
  domain: string,
  entityId: string,
  localize: (key: string) => string,
): string {
  if (!state) return localize("panel.status.unknown");

  const trackerLabel = formatDeviceTrackerState(state, domain, localize);
  if (trackerLabel) return trackerLabel;

  return formatEntityState({ state, domain, entityId }).display;
}

function formatDeviceTrackerState(
  state: string,
  domain: string,
  localize: (key: string) => string,
): string | null {
  if (domain !== "device_tracker") return null;
  const lower = state.toLowerCase();
  if (lower === "home" || lower === "connected") return localize("panel.status.online");
  if (lower === "not_home" || lower === "disconnected") return localize("panel.status.offline");
  return null;
}

function getEntityStateClass(state: string | null): string {
  if (!state) return "entity-item__state--unknown";
  const onStates = ["on", "home", "connected", "online", "true"];
  const offStates = ["off", "not_home", "disconnected", "offline", "false", "unavailable"];
  if (onStates.includes(state.toLowerCase())) return "entity-item__state--on";
  if (offStates.includes(state.toLowerCase())) return "entity-item__state--off";
  return "entity-item__state--neutral";
}

function renderStatsTab(context: PanelContext, name: string, helpers: PanelHelpers): string {
  const data = getStatsTabData(context, name);
  return `
    ${renderStatsLiveStatus(data.status, helpers)}
    ${renderStatsConnectionSection(data.nodeEdges, data.nodeType, data.apWirelessClients, helpers)}
    ${renderStatsWirelessSection(data.wirelessConnection, helpers)}
    ${renderStatsNetworkInfo(data.vlanInfo, helpers)}
    ${renderStatsDeviceInfo(data.mac, data.ip, data.model, helpers)}
  `;
}

function renderStatsLiveStatus(status: NodeStatus | undefined, helpers: PanelHelpers): string {
  if (!status) {
    return "";
  }
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.status.live")}</div>
      <div class="stats-list">
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.status.status")}</span>
          <span class="stats-row__value">${helpers.getStatusBadgeHtml(status.state)}</span>
        </div>
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.status.last_changed")}</span>
          <span class="stats-row__value">${helpers.formatLastChanged(status.last_changed)}</span>
        </div>
      </div>
    </div>
  `;
}

function renderStatsConnectionSection(
  nodeEdges: Array<{ wireless?: boolean | null; poe?: boolean | null }>,
  nodeType: string | undefined,
  apWirelessClients: number | undefined,
  helpers: PanelHelpers,
): string {
  const wiredCount = nodeEdges.filter((e) => !e.wireless).length;
  const poeCount = nodeEdges.filter((e) => e.poe).length;
  const poeRow =
    poeCount > 0
      ? `<div class="stats-row"><span class="stats-row__label">${helpers.localize("panel.stats.connection_poe")}</span><span class="stats-row__value">${poeCount}</span></div>`
      : "";

  // For APs, show wireless client count from ap_client_counts (always available)
  const isAp = nodeType === "ap" || nodeType === "access_point";
  const wirelessClientsRow =
    isAp && apWirelessClients !== undefined
      ? `<div class="stats-row"><span class="stats-row__label">${helpers.localize("panel.stats.wireless_clients")}</span><span class="stats-row__value">${apWirelessClients}</span></div>`
      : "";

  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.stats.connection")}</div>
      <div class="stats-list">
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.stats.total_connections")}</span>
          <span class="stats-row__value">${nodeEdges.length}</span>
        </div>
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.stats.wired")}</span>
          <span class="stats-row__value">${wiredCount}</span>
        </div>
        ${poeRow}
        ${wirelessClientsRow}
      </div>
    </div>
  `;
}

const SIGNAL_QUALITIES: readonly SignalQuality[] = ["excellent", "good", "fair", "poor"];

function renderStatsWirelessSection(
  connection: EdgeConnection | undefined,
  helpers: PanelHelpers,
): string {
  if (!connection) {
    return "";
  }
  const rows = [
    renderStatsRow("panel.stats.signal", formatSignal(connection, helpers), helpers),
    renderStatsRow("panel.stats.noise", withUnit(connection.noise_dbm, " dBm"), helpers),
    renderStatsRow("panel.stats.tx_rate", withUnit(connection.tx_rate_mbps, " Mbps"), helpers),
    renderStatsRow("panel.stats.rx_rate", withUnit(connection.rx_rate_mbps, " Mbps"), helpers),
    renderStatsRow("panel.stats.satisfaction", withUnit(connection.satisfaction, "%"), helpers),
  ].join("");
  if (!rows) {
    return "";
  }
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.stats.wireless_signal")}</div>
      <div class="stats-list">${rows}</div>
    </div>
  `;
}

function renderStatsRow(labelKey: string, valueHtml: string | null, helpers: PanelHelpers): string {
  if (valueHtml === null) {
    return "";
  }
  return `<div class="stats-row"><span class="stats-row__label">${helpers.localize(labelKey)}</span><span class="stats-row__value">${valueHtml}</span></div>`;
}

function withUnit(value: number | null, unit: string): string | null {
  return value === null || value === undefined ? null : `${value}${unit}`;
}

function formatSignal(connection: EdgeConnection, helpers: PanelHelpers): string | null {
  const signal = withUnit(connection.signal_dbm, " dBm");
  if (signal === null) {
    return null;
  }
  const quality = SIGNAL_QUALITIES.find((value) => value === connection.quality);
  if (!quality) {
    return signal;
  }
  const label = helpers.escapeHtml(helpers.localize(`panel.stats.signal_quality.${quality}`));
  return `${signal} <span class="signal-quality signal-quality--${quality}">${label}</span>`;
}

/** Signal of the selected client's own wireless uplink; never an AP's clients. */
function findWirelessConnection(
  nodeEdges: Array<{ wireless?: boolean | null; connection?: EdgeConnection | null }>,
  nodeType: string | undefined,
): EdgeConnection | undefined {
  if (!nodeType || !isClientType(nodeType)) {
    return undefined;
  }
  return nodeEdges.find((edge) => edge.wireless && edge.connection)?.connection ?? undefined;
}

function renderStatsNetworkInfo(vlanInfo: VlanInfo | null, helpers: PanelHelpers): string {
  if (!vlanInfo) {
    return "";
  }
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.network_info")}</div>
      <div class="stats-list">
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.network")}</span>
          <span class="stats-row__value">${helpers.escapeHtml(vlanInfo.name)}</span>
        </div>
        <div class="stats-row">
          <span class="stats-row__label">${helpers.localize("panel.vlan_id")}</span>
          <span class="stats-row__value">${vlanInfo.id}</span>
        </div>
      </div>
    </div>
  `;
}

function renderStatsDeviceInfo(
  mac: string | null,
  ip: string | null,
  model: string | null,
  helpers: PanelHelpers,
): string {
  if (!mac && !ip && !model) {
    return "";
  }
  const modelRow = model
    ? `
      <div class="info-row">
        <span class="info-row__label">${helpers.localize("panel.stats.model")}</span>
        <span class="info-row__value">${helpers.escapeHtml(model)}</span>
      </div>
    `
    : "";
  const macRow = mac
    ? `
      <div class="info-row">
        <span class="info-row__label">${helpers.localize("panel.stats.mac")}</span>
        <code class="info-row__value">${helpers.escapeHtml(mac)}</code>
      </div>
    `
    : "";
  const ipRow = ip
    ? `
      <div class="info-row">
        <span class="info-row__label">${helpers.localize("panel.stats.ip")}</span>
        <code class="info-row__value">${helpers.escapeHtml(ip)}</code>
      </div>
    `
    : "";
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.device_info")}</div>
      ${modelRow}
      ${macRow}
      ${ipRow}
    </div>
  `;
}

function renderActionsTab(context: PanelContext, name: string, helpers: PanelHelpers): string {
  const data = getActionsTabData(context, name, helpers);
  const actionItems = buildActionItems(data, helpers);
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.actions.title")}</div>
      <div class="actions-list">
        ${actionItems.join("")}
      </div>
    </div>
    ${renderEntityIdSection(data, helpers)}
  `;
}

type StatsTabData = {
  nodeEdges: Array<{ wireless?: boolean | null; poe?: boolean | null }>;
  wirelessConnection: EdgeConnection | undefined;
  mac: string | null;
  ip: string | null;
  model: string | null;
  status: NodeStatus | undefined;
  vlanInfo: VlanInfo | null;
  nodeType: string | undefined;
  apWirelessClients: number | undefined;
};

function getStatsTabData(context: PanelContext, name: string): StatsTabData {
  const edges = context.payload?.edges ?? [];
  const nodeEdges = edges.filter((edge) => edge.left === name || edge.right === name);
  const nodeType = getNodeType(context.payload, name);
  return {
    nodeEdges,
    wirelessConnection: findWirelessConnection(nodeEdges, nodeType),
    mac: nodeMacFromId(context.payload, name), // node ids are MACs
    ip: getNodeIpFromPayload(context.payload, name),
    model: getNodeModel(context.payload, name),
    status: context.payload?.node_status?.[name],
    vlanInfo: getNodeVlanInfo(name, context.payload),
    nodeType,
    apWirelessClients: context.payload?.ap_client_counts?.[name],
  };
}

type ActionsTabData = {
  entityId: string | null;
  hasPortInfo: boolean;
  safeEntityId: string;
  safeMac: string;
  safeIp: string;
  safeName: string;
};

function getActionsTabData(
  context: PanelContext,
  name: string,
  helpers: PanelHelpers,
): ActionsTabData {
  const entityId = getNodeEntityId(context.payload, name);
  const mac = nodeMacFromId(context.payload, name); // node ids are MACs
  const ip = getNodeIpFromPayload(context.payload, name);
  const nodeType = getNodeType(context.payload, name);
  return {
    entityId,
    hasPortInfo: nodeType === "switch" || nodeType === "gateway",
    safeEntityId: entityId ? helpers.escapeHtml(entityId) : "",
    safeMac: mac ? helpers.escapeHtml(mac) : "",
    safeIp: ip ? helpers.escapeHtml(ip) : "",
    safeName: helpers.escapeHtml(name), // name is a MAC, used as node identifier
  };
}

function buildActionItems(data: ActionsTabData, helpers: PanelHelpers): string[] {
  const items: string[] = [];
  pushIf(items, renderEntityAction(data, helpers));
  pushIf(items, renderPortsAction(data, helpers));
  pushIf(items, renderCopyAction("copy_mac", data.safeMac, helpers));
  pushIf(items, renderCopyAction("copy_ip", data.safeIp, helpers));
  return items;
}

function renderEntityAction(data: ActionsTabData, helpers: PanelHelpers): string {
  if (!data.entityId) {
    return `<div class="panel-empty__text">${helpers.localize("panel.actions.no_entity")}</div>`;
  }
  return `
    <button type="button" class="action-button" data-entity-id="${data.safeEntityId}">
      <span class="action-button__icon">${helpers.getIcon("action-details")}</span>
      <span class="action-button__text">${helpers.localize("panel.actions.view_entity")}</span>
    </button>
  `;
}

function renderPortsAction(data: ActionsTabData, helpers: PanelHelpers): string | null {
  if (!data.hasPortInfo) {
    return null;
  }
  return `
    <button type="button" class="action-button" data-action="view-ports" data-node-name="${data.safeName}">
      <span class="action-button__icon">${helpers.getIcon("action-ports")}</span>
      <span class="action-button__text">${helpers.localize("panel.actions.view_ports")}</span>
    </button>
  `;
}

function renderCopyAction(
  labelKey: "copy_mac" | "copy_ip",
  value: string,
  helpers: PanelHelpers,
): string | null {
  if (!value) {
    return null;
  }
  return `
    <button type="button" class="action-button" data-action="copy" data-copy-value="${value}">
      <span class="action-button__icon">${helpers.getIcon("action-copy")}</span>
      <span class="action-button__text">${helpers.localize(`panel.actions.${labelKey}`)}</span>
    </button>
  `;
}

function renderEntityIdSection(data: ActionsTabData, helpers: PanelHelpers): string {
  if (!data.entityId) {
    return "";
  }
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.actions.entity")}</div>
      <code class="entity-id">${data.safeEntityId}</code>
    </div>
  `;
}

function pushIf(items: string[], value: string | null): void {
  if (value) {
    items.push(value);
  }
}

function getDisplayName(payload: PanelContext["payload"], nodeId: string): string {
  return payload?.node_names?.[nodeId] ?? nodeId;
}

function renderNodeCount(nodeCount: number, helpers: PanelHelpers): string {
  return `
    <div class="panel-stats-compact">
      <span class="panel-stats-compact__value">${nodeCount}</span>
      <span class="panel-stats-compact__label">${helpers.localize("panel.overview.total_nodes")}</span>
    </div>
  `;
}

function renderOverviewStatusSection(counts: StatusCounts, helpers: PanelHelpers): string {
  if (!counts.hasStatus) {
    return "";
  }
  return `
    <div class="panel-section">
      <div class="panel-section__title">${helpers.localize("panel.status.live")}</div>
      <div class="device-list">
        <div class="device-row"><span class="status-dot status-dot--online"></span><span class="device-row__label">${helpers.localize("panel.status.online")}</span><span class="device-row__count">${counts.online}</span></div>
        <div class="device-row"><span class="status-dot status-dot--offline"></span><span class="device-row__label">${helpers.localize("panel.status.offline")}</span><span class="device-row__count">${counts.offline}</span></div>
      </div>
    </div>
  `;
}

function renderOverviewDeviceBreakdown(
  counts: Record<MapRole, number>,
  helpers: PanelHelpers,
): string {
  const rows = MAP_ROLES.filter((role) => counts[role] > 0)
    .map(
      (role) =>
        `<div class="device-row"><span class="device-row__icon" style="color:${ROLE_COLORS[role]}">${helpers.getNodeTypeIcon(role)}</span><span class="device-row__label">${ROLE_PLURALS[role]}</span><span class="device-row__count">${counts[role]}</span></div>`,
    )
    .join("");
  return `<div class="panel-section"><div class="panel-section__title">${helpers.localize("panel.device_breakdown")}</div><div class="device-list">${rows}</div></div>`;
}

function isClientType(type: string): boolean {
  return (CLIENT_SUBTYPES as readonly string[]).includes(type);
}

function onlyVisible(nodes: string[], visibleNodes?: Set<string>): string[] {
  return visibleNodes ? nodes.filter((node) => visibleNodes.has(node)) : nodes;
}

function visibleStatus(
  nodeStatus: Record<string, NodeStatus>,
  visibleNodes?: Set<string>,
): Record<string, NodeStatus> {
  if (!visibleNodes) {
    return nodeStatus;
  }
  return Object.fromEntries(Object.entries(nodeStatus).filter(([node]) => visibleNodes.has(node)));
}

function countNodeStatus(nodeStatus: Record<string, NodeStatus>): StatusCounts {
  const values = Object.values(nodeStatus);
  return {
    online: values.filter((s) => s.state === "online").length,
    offline: values.filter((s) => s.state === "offline").length,
    hasStatus: values.length > 0,
  };
}

function getNodeVlanInfo(name: string, payload?: MapPayload): VlanInfo | null {
  if (!payload?.node_vlans || !payload?.vlan_info) {
    return null;
  }
  const vlanId = payload.node_vlans[name];
  if (vlanId === null || vlanId === undefined) {
    return null;
  }
  return payload.vlan_info[vlanId] ?? null;
}

function panelRole(context: PanelContext, name: string, nodeType: string) {
  return context.roles?.[name] ?? parseRole(nodeType) ?? "wired_client";
}
