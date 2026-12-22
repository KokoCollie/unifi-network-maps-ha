import {
  CONTROL_ZOOM_FACTOR,
  MAX_ZOOM_SCALE,
  MIN_PAN_MOVEMENT_THRESHOLD,
  MIN_ZOOM_SCALE,
  TOOLTIP_OFFSET_PX,
  ZOOM_INCREMENT,
} from "../shared/constants";
import {
  ISP_NODE_ID,
  MAP_ROLES,
  ROLE_PLURALS,
  ROLE_COLORS,
  getDeviceRoles,
  visibleRoleCounts,
  type DeviceRoles,
  type MapRole,
} from "../shared/device-roles";
import { applyDeviceIcons, renderIspTile } from "../ui/device-artwork";
import { deduplicateSvgLinks, deduplicatedPayload } from "../data/deduplicate-links";
import {
  applyDeviceTileHeights,
  alignShallowTileBases,
  applyDeviceRoles,
  applyTileBorders,
  applyRoleLinkColors,
} from "../ui/map-presentation";
import { findByDataNodeId } from "../interaction/node";
import {
  hideTooltip,
  applyZoomAtPoint,
  type ViewportCallbacks,
  type ViewportOptions,
} from "../interaction/viewport";
import type { IspInfo } from "../ui/panel";
import type { ViewTransform, RelatedEntity } from "./types";
import type { FetchWithAuth } from "../data/data";
import { escapeHtml, sanitizeHtml, sanitizeSvg } from "../data/sanitize";
import { annotateEdges, edgeKey } from "../data/svg";
import { highlightSelectedNode, removeSvgTitles } from "../interaction/node";
import {
  closeEntityModal,
  createEntityModalController,
  openEntityModal,
} from "../interaction/entity-modal-state";
import { closePortModal, createPortModalController, openPortModal } from "../ui/port-modal";
import { domainIcon, iconMarkup, nodeTypeIcon } from "../ui/icons";
import type { IconTheme } from "../ui/icons";
import { renderPanelContent } from "../ui/panel";
import { renderContextMenu } from "../ui/context-menu";
import { MISSING_AUTH_ERROR, fetchWithAuth } from "../data/auth";
import type { AuthFetchResult } from "../data/auth";
import { showToast } from "../shared/feedback";
import { loadPayload, loadSvg, type SvgLoadResult } from "../data/data";
import { subscribeMapUpdates } from "../data/websocket";
import { normalizeConfig, startPolling, stopPolling } from "./state";
import { createLocalize } from "../shared/localize";
import {
  closeContextMenu,
  createContextMenuController,
  openContextMenu,
} from "../interaction/context-menu-state";
import {
  clearSelectedNode,
  createSelectionState,
  selectNode,
  setHoveredEdge,
  setHoveredNode,
} from "../interaction/selection";
import { createFilterState, enableFilter, toggleFilter } from "../interaction/filter-state";

import { networkVisibleNodes, parseNetworkFilter } from "../interaction/network-filter";
import {
  applyTransform,
  bindViewportInteractions,
  createDefaultViewportHandlers,
  createDefaultViewportState,
} from "../interaction/viewport";
import { CARD_STYLES, GLOBAL_STYLES } from "../ui/styles";
import { assignVlanColors, generateVlanStyles } from "../ui/vlan-colors";
import type { CardConfig, Edge, Hass, MapPayload, UnsubscribeFunc } from "./types";
import type { IconName } from "../ui/icons";

function normalizeCardHeight(value: CardConfig["card_height"]): string | null {
  if (value === undefined || value === null) return null;
  const raw = typeof value === "number" ? `${value}` : value.trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) {
    return `${raw}px`;
  }
  return raw;
}

function parseCardHeightPx(value: CardConfig["card_height"]): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") return value;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(\d+(?:\.\d+)?)px$/);
  if (match) {
    return Number.parseFloat(match[1]);
  }
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Number.parseFloat(trimmed);
  }
  return null;
}

export class UnifiNetworkMapCard extends HTMLElement {
  private get _payload(): MapPayload | undefined {
    return this._config?.deduplicate_links === true
      ? deduplicatedPayload(this._rawPayload)
      : this._rawPayload;
  }
  private set _payload(value: MapPayload | undefined) {
    this._rawPayload = value;
  }
  static getLayoutOptions() {
    return { grid_columns: 4, grid_rows: 3, grid_min_columns: 2, grid_min_rows: 2 };
  }

  getCardSize() {
    const heightPx = parseCardHeightPx(this._config?.card_height);
    if (heightPx) {
      return Math.max(1, Math.ceil(heightPx / 50));
    }
    return 4;
  }

  static getConfigElement() {
    return document.createElement("unifi-network-map-editor");
  }

  static getStubConfig() {
    return { entry_id: "", theme: "unifi" };
  }

  setConfig(config: CardConfig) {
    const prevEntryId = this._config?.entry_id;
    const prevDeviceConnections = JSON.stringify(this._config?.device_connections ?? {});
    this._config = normalizeConfig(config);
    const nextEntryId = this._config?.entry_id;
    const entryChanged = prevEntryId !== nextEntryId;
    const connectionsChanged =
      prevDeviceConnections !== JSON.stringify(this._config.device_connections ?? {});
    if (entryChanged) {
      this._payload = undefined;
      this._deviceRoles = {};
      this._ispInfo = null;
      this._viewportState = createDefaultViewportState();
      this._lastDataUrl = undefined;
      // Everything below belongs to the previous controller; keeping it
      // would render site A's map, selection, and errors against site B.
      this._svgContent = undefined;
      this._lastSvgUrl = undefined;
      this._error = undefined;
      this._selection = createSelectionState();
      this._filterState = createFilterState();
      this._activeTab = "overview";
    }
    if (entryChanged || connectionsChanged) {
      this._stopWebSocketSubscription();
      this._stopStatusPolling();
      if (this.isConnected) void this._startWebSocketSubscription();
    }
    this._render();
  }

  set hass(hass: Hass) {
    const hadHass = this._hass !== undefined;
    const prevToken = this._hass?.auth?.data?.access_token;
    const newToken = hass?.auth?.data?.access_token;
    this._hass = hass;
    this._localize = createLocalize(hass);

    // Only re-render when:
    // 1. hass is set for the first time (allows _loadSvg to check auth)
    // 2. auth token actually changed (e.g., undefined -> valid, or token refresh)
    // This prevents DOM replacement on every HA state update
    if (!hadHass || prevToken !== newToken) {
      this._render();
    } else {
      this._updateIspStatsPanel();
    }
  }
  private _updateIspStatsPanel() {
    if (this._selection.selectedNode !== ISP_NODE_ID || this._activeTab !== "stats") return;
    const signature = JSON.stringify(this._getIspStats());
    if (signature !== this._ispStatsSignature) {
      this._ispStatsSignature = signature;
      this._updateSelectionOnly();
    }
  }

  connectedCallback() {
    this._render();
    this._startWebSocketSubscription();
  }

  disconnectedCallback() {
    this._cancelCameraAnimation();
    this._stopRoleStyleObserver();
    this._stopWebSocketSubscription();
    this._stopStatusPolling();
    this._clearLoadingOverlay();
    this._removeEntityModal();
    this._removeContextMenu();
    this._removePortModal();
  }

  private _startStatusPolling() {
    if (this._wsSubscribed) {
      return;
    }
    this._statusPollInterval = startPolling(this._statusPollInterval, 30000, () => {
      this._refreshPayload();
    });
  }

  private _stopStatusPolling() {
    this._statusPollInterval = stopPolling(this._statusPollInterval);
  }

  private async _startWebSocketSubscription() {
    if (!this._config?.entry_id || !this._hass) {
      this._startStatusPolling();
      return;
    }

    const entryId = this._config.entry_id;
    const subscriptionVersion = ++this._wsSubscriptionVersion;
    const result = await subscribeMapUpdates(
      this._hass,
      entryId,
      (payload) => {
        if (
          subscriptionVersion !== this._wsSubscriptionVersion ||
          entryId !== this._config?.entry_id
        )
          return;
        // The manual refresh loads an atomic SVG/payload pair. Do not rewire the old SVG with an intermediate push.
        if (this._forceRefreshing) return;
        this._payload = payload;
        this._lastDataUrl = this._config?.data_url;
        this._applyPayloadUpdate();
      },
      this._config.device_connections,
    );

    if (subscriptionVersion !== this._wsSubscriptionVersion || entryId !== this._config?.entry_id) {
      if (result.subscribed) {
        result.unsubscribe();
      }
      return;
    }

    if (result.subscribed) {
      this._wsSubscribed = true;
      this._wsUnsubscribe = result.unsubscribe;
      this._stopStatusPolling();
    } else {
      this._wsSubscribed = false;
      this._startStatusPolling();
    }
  }

  private _stopWebSocketSubscription() {
    this._wsSubscriptionVersion += 1;
    if (this._wsUnsubscribe) {
      this._wsUnsubscribe();
      this._wsUnsubscribe = undefined;
    }
    this._wsSubscribed = false;
  }

  private _refreshPayload() {
    this._lastDataUrl = undefined;
    this._loadPayload();
  }

  private _config?: CardConfig;
  private _hass?: Hass;
  private _lastSvgUrl?: string;
  private _lastDataUrl?: string;
  private _svgContent?: string;
  private _themeBackground?: string;
  private _rawPayload?: MapPayload;
  private _deviceRoles: DeviceRoles = {};
  private _ispInfo: IspInfo | null = null;
  private _ispStatsSignature?: string;
  private _roleStyleFrame: number | null = null;
  private _roleStyleTimeout?: ReturnType<typeof setTimeout>;
  private _roleStyleObserver: ResizeObserver | null = null;
  private _roleStyleSvg: SVGElement | null = null;
  private _cameraFrame: number | null = null;
  private _cameraTarget: ViewTransform | null = null;
  private _forceRefreshing = false;
  private _error?: string;
  private _loading = false;
  private _dataLoading = false;
  private _localize = createLocalize();
  private _showLoadingOverlay = false;
  private _loadingOverlayTimeout?: ReturnType<typeof setTimeout>;
  private _viewportState = createDefaultViewportState();
  private _selection = createSelectionState();
  private _svgAbortController?: AbortController;
  private _payloadAbortController?: AbortController;
  private _activeTab: "overview" | "stats" | "actions" = "overview";
  private _statusPollInterval?: number;
  private _entityModal = createEntityModalController();
  private _contextMenu = createContextMenuController();
  private _portModal = createPortModalController();
  private _filterState: Record<MapRole, boolean> = createFilterState();
  private _wsUnsubscribe?: UnsubscribeFunc;
  private _wsSubscribed = false;
  private _wsSubscriptionVersion = 0;
  private _svgRequestId = 0;
  private _payloadRequestId = 0;

  private _getAuthToken(): string | undefined {
    return this._hass?.auth?.data?.access_token;
  }

  private async _fetchWithAuth<T>(
    url: string,
    signal: AbortSignal,
    parseResponse: (response: Response) => Promise<T>,
    cache?: RequestCache,
  ): Promise<{ data: T } | { error: string } | { aborted: true }> {
    const hassFetch = this._hass?.fetchWithAuth?.bind(this._hass);
    return fetchWithAuth(url, this._getAuthToken(), signal, parseResponse, hassFetch, cache);
  }

  private _render() {
    this._cancelCameraAnimation();
    this._stopRoleStyleObserver();
    const theme = this._config?.theme ?? "dark";
    const svgTheme = this._config?.svg_theme ?? "unifi";
    if (!this._config) {
      this._renderMissingConfig(theme, svgTheme);
      return;
    }
    if (!this._config.svg_url) {
      this._renderPreviewCard(theme, svgTheme);
      return;
    }

    const token = this._getAuthToken();
    this._clearMissingAuthError(token);
    this._viewportState.activePointers.clear();
    this._viewportState.isPanning = false;
    this._viewportState.panStart = null;
    this._viewportState.pressedNode = null;
    this._viewportState.pinchStartDistance = null;
    this._viewportState.pinchStartScale = null;
    this._viewportState.pinchLastCenter = null;
    this._setCardBody(this._renderBody(), theme, svgTheme);

    if (!this._canFinishRender(token)) {
      return;
    }
    this._finalizeRender();
  }

  private _setCardBody(body: string, theme: string, svgTheme: string) {
    const card = document.createElement("ha-card");
    card.dataset.theme = theme;
    card.dataset.svgTheme = svgTheme;
    this._applyCardHeight(card);
    card.innerHTML = sanitizeHtml(body);
    this.replaceChildren(card);
  }

  private _renderMissingConfig(theme: string, svgTheme: string): void {
    this._setCardBody(
      `<div style="padding:16px;">${this._localize("card.error.missing_config")}</div>`,
      theme,
      svgTheme,
    );
  }

  private _renderPreviewCard(theme: string, svgTheme: string): void {
    this._setCardBody(this._renderPreview(), theme, svgTheme);
  }

  private _clearMissingAuthError(token?: string): void {
    if (token && this._error === MISSING_AUTH_ERROR) {
      this._error = undefined;
    }
  }

  private _renderBody(): string {
    if (this._error) {
      return this._renderError();
    }
    if (this._svgContent) {
      return this._renderLayout();
    }
    return this._renderLoading();
  }

  private _canFinishRender(token?: string): boolean {
    return !(!token && this._error === MISSING_AUTH_ERROR);
  }

  private _finalizeRender(): void {
    this._ensureStyles();
    this._wireRetry();
    this._loadSvg();
    this._loadPayload();
    this._wireInteractions();
  }

  private _applyCardHeight(card: HTMLElement) {
    if (this.closest("hui-card-edit-mode")) {
      this.style.height = "100%";
      card.style.height = "100%";
      return;
    }
    const height = normalizeCardHeight(this._config?.card_height);
    if (!height) {
      card.style.removeProperty("height");
      return;
    }
    card.style.height = height;
  }

  private async _loadSvg() {
    if (!this._shouldLoadSvg()) {
      return;
    }
    if (!this._ensureAuthForSvg()) {
      return;
    }
    const request = this._beginSvgRequest();
    if (!request) {
      return;
    }
    this._prepareSvgLoadingOverlay(request.isRefresh);
    const result = await loadSvg(
      this._fetchWithAuth.bind(this),
      request.url,
      request.controller.signal,
    );
    this._completeSvgRequest(request.id, result, request.url);
  }

  private _completeSvgRequest(
    requestId: number,
    result: AuthFetchResult<SvgLoadResult>,
    url: string,
  ): void {
    if (requestId !== this._svgRequestId) {
      // Superseded: the newer request owns the loading flag.
      return;
    }
    if ("aborted" in result) {
      this._loading = false;
      this._clearLoadingOverlay();
      void this._loadSvg();
      return;
    }
    this._finalizeSvgRequest(result, url);
  }

  private async _loadPayload() {
    if (!this._shouldLoadPayload()) {
      return;
    }
    const request = this._beginPayloadRequest();
    if (!request) {
      return;
    }
    this._preparePayloadLoadingOverlay(request.isRefresh);
    const result = await loadPayload<MapPayload>(
      this._fetchWithAuth.bind(this),
      request.url,
      request.controller.signal,
    );
    this._completePayloadRequest(request.id, result, request.url);
  }

  private _completePayloadRequest(
    requestId: number,
    result: AuthFetchResult<MapPayload>,
    url: string,
  ): void {
    if (requestId !== this._payloadRequestId) {
      // Superseded: the newer request owns the loading flag.
      return;
    }
    if ("aborted" in result) {
      this._dataLoading = false;
      this._clearLoadingOverlay();
      void this._loadPayload();
      return;
    }
    this._finalizePayloadRequest(result, url);
  }

  private _scheduleLoadingOverlay(): void {
    if (this._loadingOverlayTimeout) return;
    this._loadingOverlayTimeout = setTimeout(() => {
      if (this._isLoading()) {
        this._showLoadingOverlay = true;
        this._render();
      }
    }, 2000);
  }

  private _clearLoadingOverlay(): void {
    if (this._loadingOverlayTimeout) {
      clearTimeout(this._loadingOverlayTimeout);
      this._loadingOverlayTimeout = undefined;
    }
    if (!this._isLoading()) {
      this._showLoadingOverlay = false;
    }
  }

  private _shouldLoadSvg(): boolean {
    if (!this._config?.svg_url || !this._hass) {
      return false;
    }
    return !(this._forceRefreshing || this._loading || this._config.svg_url === this._lastSvgUrl);
  }

  private _ensureAuthForSvg(): boolean {
    if (this._getAuthToken()) {
      return true;
    }
    this._error = MISSING_AUTH_ERROR;
    this._render();
    return false;
  }

  private _beginSvgRequest(): {
    id: number;
    url: string;
    controller: AbortController;
    isRefresh: boolean;
  } | null {
    const url = this._config?.svg_url;
    if (!url) {
      return null;
    }
    this._svgAbortController?.abort();
    const controller = new AbortController();
    this._svgAbortController = controller;
    this._loading = true;
    return { id: ++this._svgRequestId, url, controller, isRefresh: !!this._svgContent };
  }

  private _prepareSvgLoadingOverlay(isRefresh: boolean): void {
    if (!isRefresh) {
      this._showLoadingOverlay = true;
      this._render();
      return;
    }
    this._scheduleLoadingOverlay();
  }

  private _finalizeSvgRequest(result: AuthFetchResult<SvgLoadResult>, url: string): void {
    if ("error" in result && result.error) {
      this._error = `Failed to load SVG (${result.error})`;
    } else if ("data" in result) {
      this._svgContent = result.data.svg ?? "";
      this._themeBackground = result.data.background ?? undefined;
      this._error = undefined;
    }
    this._lastSvgUrl = url;
    this._loading = false;
    this._clearLoadingOverlay();
    this._render();
  }

  private _shouldLoadPayload(): boolean {
    if (!this._config?.data_url || !this._hass) {
      return false;
    }
    if (this._forceRefreshing || this._dataLoading || this._config.data_url === this._lastDataUrl) {
      return false;
    }
    return !!this._getAuthToken();
  }

  private _beginPayloadRequest(): {
    id: number;
    url: string;
    controller: AbortController;
    isRefresh: boolean;
  } | null {
    const url = this._config?.data_url;
    if (!url) {
      return null;
    }
    this._payloadAbortController?.abort();
    const controller = new AbortController();
    this._payloadAbortController = controller;
    this._dataLoading = true;
    return { id: ++this._payloadRequestId, url, controller, isRefresh: !!this._payload };
  }

  private _preparePayloadLoadingOverlay(isRefresh: boolean): void {
    if (!isRefresh) {
      this._scheduleLoadingOverlay();
    }
  }

  private _finalizePayloadRequest(result: AuthFetchResult<MapPayload>, url: string): void {
    if ("error" in result && result.error) {
      this._error = `Failed to load payload (${result.error})`;
    } else if ("data" in result) {
      this._payload = result.data;
    }
    this._lastDataUrl = url;
    this._dataLoading = false;
    this._clearLoadingOverlay();
    this._applyPayloadUpdate();
  }

  private _applyPayloadUpdate(): void {
    // Payload-only updates (WebSocket pushes, payload polls) refresh
    // annotations, filters, and the panel in place. Rebuilding the DOM
    // would discard pan/zoom state and panel scroll position.
    const svg = this.querySelector(".unifi-network-map__viewport svg") as SVGElement | null;
    if (this._error || !this._svgContent || !svg) {
      this._render();
      return;
    }
    this._wireInteractions();
    this._updateSelectionOnly();
  }

  private _renderPreview(): string {
    return `
      <div class="unifi-network-map__preview">
        <img src="/unifi-network-map/card-preview.svg" alt="${this._localize("card.preview.alt")}" />
      </div>
    `;
  }

  private _renderLoading(): string {
    return `
      <div class="unifi-network-map__loading">
        <div class="unifi-network-map__spinner" role="progressbar" aria-label="${this._localize("card.loading.aria")}"></div>
        <div class="unifi-network-map__loading-text">${this._localize("card.loading.map")}</div>
      </div>
    `;
  }

  private _renderError(): string {
    return `
      <div class="unifi-network-map__error">
        <div class="unifi-network-map__error-text">${escapeHtml(this._formatErrorMessage(this._error))}</div>
        <button type="button" class="unifi-network-map__retry" data-action="retry">${this._localize("card.error.retry")}</button>
      </div>
    `;
  }

  private _formatErrorMessage(error?: string): string {
    if (!error) {
      return this._localize("card.error.unknown");
    }
    if (error === MISSING_AUTH_ERROR) {
      return this._localize("card.error.missing_auth");
    }
    const svgMatch = error.match(/^Failed to load SVG \((.+)\)$/);
    if (svgMatch) {
      return this._localize("card.error.load_svg", { error: svgMatch[1] });
    }
    const payloadMatch = error.match(/^Failed to load payload \((.+)\)$/);
    if (payloadMatch) {
      return this._localize("card.error.load_payload", { error: payloadMatch[1] });
    }
    return error;
  }

  private _renderLayout(): string {
    const safeSvg = this._svgContent ? sanitizeSvg(this._svgContent) : "";
    const viewportStyle = this._themeBackground ? `background: ${this._themeBackground}` : "";
    return `
      <div class="unifi-network-map__layout">
        <div class="unifi-network-map__viewport" style="${viewportStyle}">
          <div class="unifi-network-map__controls">
            <button type="button" data-action="zoom-in" title="${this._localize("card.controls.zoom_in")}">+</button>
            <button type="button" data-action="zoom-out" title="${this._localize("card.controls.zoom_out")}">-</button>
            <button type="button" data-action="reset" title="${this._localize("card.controls.reset_view")}">${this._localize("card.controls.reset")}</button>
          </div>
          ${this._renderLoadingOverlay()}
          ${safeSvg}
          <div class="unifi-network-map__status-layer"></div>
          <div class="unifi-network-map__tooltip" hidden></div>
          <div class="filter-bar-container"></div>
        </div>
        <div class="unifi-network-map__panel">
          ${this._renderPanelContent()}
        </div>
      </div>
    `;
  }

  private _injectFilterBar(viewport: HTMLElement): void {
    const container = viewport.querySelector(".filter-bar-container");
    if (!container) return;

    const counts = visibleRoleCounts(this._networkFilteredNodeTypes());
    const theme = this._config?.theme ?? "dark";

    const labels = this._getFilterLabels();
    const filterBar = this._getFilterBar(container);

    for (const type of this._filterDeviceTypes()) {
      const count = counts[type] ?? 0;
      // Keep all eight controls available even if a role currently has no devices.
      const button = this._getFilterButton(filterBar, type);
      this._updateFilterButton(button, {
        type,
        count,
        theme,
        label: labels[type],
      });
    }
  }

  private _renderLoadingOverlay(): string {
    if (!this._showLoadingOverlay || !this._isLoading()) {
      return "";
    }
    return `
      <div class="unifi-network-map__loading-overlay">
        <div class="unifi-network-map__spinner"></div>
        <div class="unifi-network-map__loading-text">${this._localize("card.loading.refresh")}</div>
      </div>
    `;
  }

  private _isLoading(): boolean {
    return this._loading || this._dataLoading;
  }

  private _wireRetry() {
    const retryButton = this.querySelector('[data-action="retry"]') as HTMLButtonElement | null;
    if (!retryButton) return;
    retryButton.onclick = (event) => {
      event.preventDefault();
      this._retryLoad();
    };
  }

  private _retryLoad() {
    this._error = undefined;
    this._lastSvgUrl = undefined;
    this._lastDataUrl = undefined;
    this._svgAbortController?.abort();
    this._payloadAbortController?.abort();
    this._showLoadingOverlay = true;
    this._loadSvg();
    this._loadPayload();
    this._render();
  }
  private _clearMapHover() {
    setHoveredNode(this._selection, null);
    setHoveredEdge(this._selection, null);
    const tooltip = this.querySelector<HTMLElement>(".unifi-network-map__tooltip");
    if (tooltip) hideTooltip(tooltip);
  }
  private _getIspStats() {
    const stats: Record<string, string> = Object.create(null);
    const configured = this._config?.isp_stats ?? {};
    const mapped = new Set(Object.values(configured));
    const related = this._payload?.related_entities?.[this._ispInfo?.gateway ?? ""] ?? [];
    for (const entity of related) this._addRelatedWanStat(stats, entity, mapped);
    this._addConfiguredWanStats(stats, configured);
    return stats;
  }
  private _addConfiguredWanStats(
    stats: Record<string, string>,
    configured: Record<string, string>,
  ) {
    for (const [label, id] of Object.entries(configured)) {
      if (typeof id !== "string") continue;
      const state = this._hass?.states?.[id];
      stats[label] = state
        ? [state.state, state.attributes?.unit_of_measurement]
            .filter((v) => v != null && v !== "")
            .join(" ")
        : "Unavailable";
    }
  }
  private _addRelatedWanStat(
    stats: Record<string, string>,
    entity: RelatedEntity,
    explicitlyMapped: Set<string>,
  ) {
    const id = entity.entity_id;
    if (typeof id !== "string" || !/^(sensor|binary_sensor)\./.test(id) || explicitlyMapped.has(id))
      return;
    const label = String(entity.friendly_name ?? id);
    const terms = `${id} ${label}`.replace(/[_-]/g, " ");
    if (!/\b(?:wan\d*|internet|isp)\b/i.test(terms)) return;
    this._addSensorValue(stats, label, id, entity.state);
  }
  private _addSensorValue(
    stats: Record<string, string>,
    label: string,
    id: string,
    fallback: string | null,
  ) {
    const state = this._hass?.states?.[id];
    const value = state?.state ?? fallback;
    if (value != null)
      stats[label] = [value, state?.attributes?.unit_of_measurement]
        .filter((v) => v != null && v !== "")
        .join(" ");
  }

  private _updateSelectionOnly(): void {
    // Update panel content without replacing the entire DOM
    const panel = this.querySelector(".unifi-network-map__panel") as HTMLElement | null;

    if (panel) {
      panel.innerHTML = sanitizeHtml(this._renderPanelContent());
      panel.onclick = (event) => this._onPanelClick(event);
    }
    const svg = this.querySelector(".unifi-network-map__viewport svg") as SVGElement | null;
    if (svg) {
      this._highlightSelectedNode(svg);
    }
  }

  private _renderPanelContent(): string {
    return renderPanelContent(
      {
        payload: this._payload,
        selectedNode: this._selection.selectedNode,
        activeTab: this._activeTab,
        roles: this._deviceRoles,
        ispInfo: this._ispInfo,
        ispStats: this._getIspStats(),
        forceRefreshing: !!this._forceRefreshing,
        visibleNodes: this._networkVisibleNodes() ?? undefined,
      },
      this._panelHelpers(),
    );
  }

  private _panelHelpers() {
    const theme = this._config?.theme ?? "dark";
    return {
      escapeHtml,
      getNodeTypeIcon: (nodeType: string) => this._getNodeTypeIcon(nodeType),
      getIcon: (name: IconName) => this._getIcon(name),
      getDomainIcon: (domain: string) => domainIcon(domain, theme),
      getStatusBadgeHtml: (state: "online" | "offline" | "unknown") =>
        this._getStatusBadgeHtml(state),
      formatLastChanged: (value: string | null | undefined) => this._formatLastChanged(value),
      localize: this._localize,
    };
  }

  private _filterDeviceTypes(): readonly MapRole[] {
    return MAP_ROLES;
  }

  private _getFilterLabels(): Record<MapRole, string> {
    return ROLE_PLURALS;
  }

  private _getFilterBar(container: Element): HTMLDivElement {
    let filterBar = container.querySelector(".filter-bar") as HTMLDivElement | null;
    if (!filterBar) {
      filterBar = document.createElement("div");
      filterBar.className = "filter-bar";
      container.appendChild(filterBar);
    }
    return filterBar;
  }

  private _getFilterButton(filterBar: Element, type: MapRole): HTMLButtonElement {
    let button = filterBar.querySelector(
      `button[data-filter-type="${type}"]`,
    ) as HTMLButtonElement | null;
    if (!button) {
      button = document.createElement("button");
      button.type = "button";
      button.dataset.filterType = type;
      button.innerHTML = `<span class="filter-button__icon"></span><span class="filter-button__count"></span>`;
      button.onclick = (event) => this._onFilterButtonClick(event, type);
      filterBar.appendChild(button);
    }
    return button;
  }

  private _onFilterButtonClick(event: MouseEvent, type: MapRole) {
    event.preventDefault();
    event.stopPropagation();
    this._filterState = toggleFilter(this._filterState, type);
    if (
      !this._filterState[type] &&
      this._deviceRoles[this._selection.selectedNode ?? ""] === type
    ) {
      clearSelectedNode(this._selection);
      this._activeTab = "overview";
    }
    this._clearMapHover();
    this._updateFilterDisplay();
    this._updateSelectionOnly();
  }

  private _updateFilterButton(
    button: HTMLButtonElement,
    data: { type: MapRole; count: number; theme: IconTheme; label: string },
  ) {
    const active = this._filterState[data.type];
    const titleKey = active ? "card.filter.hide" : "card.filter.show";
    const icon = nodeTypeIcon(data.type, data.theme);

    button.className = `filter-button ${active ? "filter-button--active" : "filter-button--inactive"}`;
    button.title = this._localize(titleKey, { label: data.label });
    button.setAttribute("aria-label", button.title);
    button.setAttribute("aria-pressed", String(active));
    button.style.setProperty("--role-color", ROLE_COLORS[data.type]);

    const iconSpan = button.querySelector(".filter-button__icon") as HTMLElement | null;
    if (iconSpan) {
      iconSpan.innerHTML = icon;
    }
    const countSpan = button.querySelector(".filter-button__count") as HTMLElement | null;
    if (countSpan) {
      countSpan.textContent = String(data.count);
    }
  }

  private _getNodeTypeIcon(nodeType: string): string {
    const theme = this._config?.theme ?? "dark";
    return nodeTypeIcon(nodeType, theme);
  }

  private _getIcon(name: IconName): string {
    const theme = this._config?.theme ?? "dark";
    return iconMarkup(name, theme);
  }

  private _getStatusBadgeHtml(state: "online" | "offline" | "unknown"): string {
    const labels: Record<string, string> = {
      online: this._localize("panel.status.online"),
      offline: this._localize("panel.status.offline"),
      unknown: this._localize("panel.status.unknown"),
    };
    return `<span class="status-badge status-badge--${state}">${labels[state]}</span>`;
  }

  private _formatLastChanged(isoString: string | null | undefined): string {
    if (!isoString) return this._localize("card.time.unknown");
    try {
      const date = new Date(isoString);
      const now = new Date();
      const diffMs = now.getTime() - date.getTime();
      const diffMin = Math.floor(diffMs / 60000);
      if (diffMin < 1) return this._localize("card.time.just_now");
      if (diffMin < 60) return this._localize("card.time.minutes_ago", { count: diffMin });
      const diffHours = Math.floor(diffMin / 60);
      if (diffHours < 24) return this._localize("card.time.hours_ago", { count: diffHours });
      const diffDays = Math.floor(diffHours / 24);
      return this._localize("card.time.days_ago", { count: diffDays });
    } catch {
      return this._localize("card.time.unknown");
    }
  }

  private _ensureStyles() {
    if (this.querySelector("style[data-unifi-network-map]")) {
      return;
    }
    const style = document.createElement("style");
    style.dataset.unifiNetworkMap = "true";
    style.textContent = CARD_STYLES;
    this.appendChild(style);
    this._ensureGlobalStyles();
  }

  private _ensureGlobalStyles() {
    if (document.head.querySelector("style[data-unifi-network-map-global]")) {
      return;
    }
    const style = document.createElement("style");
    style.dataset.unifiNetworkMapGlobal = "true";
    style.textContent = GLOBAL_STYLES;
    document.head.appendChild(style);
  }

  private _applyVlanColors(): void {
    this._removeVlanStyles();

    if (!this._payload?.node_vlans || !this._payload?.vlan_info) {
      return;
    }

    const theme = this._config?.theme ?? "dark";
    const colorMap = assignVlanColors(this._payload.vlan_info, theme);
    const css = generateVlanStyles(this._payload.node_vlans, colorMap);

    if (!css) {
      return;
    }

    const style = document.createElement("style");
    style.dataset.unifiNetworkMapVlan = "true";
    style.textContent = css;
    this.appendChild(style);
  }

  private _removeVlanStyles(): void {
    const existing = this.querySelector("style[data-unifi-network-map-vlan]");
    if (existing) {
      existing.remove();
    }
  }

  private _wireInteractions() {
    const viewport = this.querySelector(".unifi-network-map__viewport") as HTMLElement | null;
    const svg = viewport?.querySelector("svg") as SVGElement | null;
    const tooltip = viewport?.querySelector(".unifi-network-map__tooltip") as HTMLElement | null;
    const panel = this.querySelector(".unifi-network-map__panel") as HTMLElement | null;
    if (!viewport || !svg || !tooltip) {
      return;
    }
    this._ensureStyles();
    viewport.dataset.iconEffects = this._config?.icon_effects === false ? "off" : "on";
    applyTransform(svg, this._viewportState.viewTransform, this._viewportState.isPanning);
    this._prepareArtwork(svg);
    this._highlightSelectedNode(svg);
    this._wireControls(svg);
    this._bindViewport(viewport, svg, tooltip);
    this._applyVlanColors();
    this._injectFilterBar(viewport);
    this._applyFilters(svg);

    if (panel) this._updateSelectionOnly();
  }
  private _prepareArtwork(svg: SVGElement) {
    if (this._config?.deduplicate_links === true) deduplicateSvgLinks(svg);
    this._annotateSvg(svg);
    renderIspTile(svg, this._config?.isp_icon, this._config?.isp_name);
    alignShallowTileBases(svg);
    applyDeviceTileHeights(svg, this._payload, this._config?.device_tile_heights);
    applyDeviceIcons(svg, this._payload, this._config?.device_icons);
    this._readIspInfo(svg);
    this._deviceRoles = getDeviceRoles(this._payload, this._config, svg);
    if (this._selection.selectedNode && !this._deviceRoles[this._selection.selectedNode]) {
      clearSelectedNode(this._selection);
      this._activeTab = "overview";
    }
    this._applyRoleStyles(svg);
    this._scheduleRoleStyles(svg);
    // Port captions are direct siblings of the raised platform. The device
    // name is a separate node-label, and edge port tooltips use separate data.
    svg
      .querySelectorAll("[data-node-id] > polygon.label-tile ~ text:not(.node-label)")
      .forEach((text) => {
        if (text.querySelector("tspan")) text.remove();
      });
  }
  private _readIspInfo(svg: SVGElement) {
    const isp = svg.querySelector(`[data-node-id="${ISP_NODE_ID}"]`);
    this._ispInfo = isp
      ? {
          name: isp.getAttribute("aria-label") || "ISP",
          lines: JSON.parse(isp.getAttribute("data-isp-lines") || "[]"),
          gateway: isp.getAttribute("data-isp-gateway"),
        }
      : null;
  }
  private _applyRoleStyles(svg: SVGElement) {
    if (
      !svg.isConnected ||
      !svg.getBoundingClientRect().width ||
      !svg.getBoundingClientRect().height
    )
      return;
    applyDeviceRoles(svg, this._deviceRoles);
    applyTileBorders(svg, this._deviceRoles);
    applyRoleLinkColors(
      svg,
      this._payload,
      this._deviceRoles,
      this._config?.color_links_by_role === true,
    );
  }
  private _stopRoleStyleObserver() {
    this._roleStyleObserver?.disconnect();
    this._roleStyleObserver = null;
    this._roleStyleSvg = null;
    if (this._roleStyleFrame != null) cancelAnimationFrame(this._roleStyleFrame);
    this._roleStyleFrame = null;
    clearTimeout(this._roleStyleTimeout);
  }
  private _scheduleRoleStyles(svg: SVGElement) {
    const current = () =>
      this.isConnected && this.querySelector(".unifi-network-map__viewport > svg") === svg;
    if (this._roleStyleSvg !== svg) {
      this._stopRoleStyleObserver();
      this._roleStyleSvg = svg;
      if (typeof ResizeObserver !== "undefined") {
        this._roleStyleObserver = new ResizeObserver(() => {
          if (current()) this._applyRoleStyles(svg);
        });
        this._roleStyleObserver.observe(svg);
      }
      // A delayed pass covers theme and custom CSS arriving after the first layout.
      this._roleStyleTimeout = setTimeout(() => {
        if (current()) this._applyRoleStyles(svg);
      }, 350);
    }
    if (this._roleStyleFrame != null) cancelAnimationFrame(this._roleStyleFrame);
    this._roleStyleFrame = requestAnimationFrame(() => {
      this._roleStyleFrame = requestAnimationFrame(() => {
        this._roleStyleFrame = null;
        if (current()) this._applyRoleStyles(svg);
      });
    });
  }

  private _annotateSvg(svg: SVGElement): void {
    removeSvgTitles(svg);
    this._annotateEdges(svg);
  }

  private _bindViewport(viewport: HTMLElement, svg: SVGElement, tooltip: HTMLElement): void {
    const options = this._viewportOptions();
    const callbacks = this._viewportCallbacks();
    bindViewportInteractions({
      viewport,
      svg,
      state: this._viewportState,
      options,
      handlers: createDefaultViewportHandlers(
        this._payload?.edges,
        (name) => this._getIcon(name),
        this._localize,
        {
          ...this._payload?.node_names,
          ...(this._ispInfo ? { [ISP_NODE_ID]: this._ispInfo.name } : {}),
        },
      ),
      callbacks,
      bindings: {
        tooltip,
        controls: viewport.querySelector(".unifi-network-map__controls") as HTMLElement | null,
      },
    });
  }

  private _updateFilterDisplay(): void {
    const viewport = this.querySelector(".unifi-network-map__viewport") as HTMLElement | null;
    const svg = viewport?.querySelector("svg") as SVGElement | null;

    if (svg) {
      this._applyFilters(svg);
    }

    if (viewport) {
      this._injectFilterBar(viewport);
    }
  }

  /** Nodes left by the card's vlan_filter / ssid_filter; null when none is set. */
  private _networkVisibleNodes(): Set<string> | null {
    const filter = this._config ? parseNetworkFilter(this._config) : null;
    if (!filter || !this._payload) return null;
    const roles = this._deviceRoles;
    const networkTypes = Object.fromEntries(
      Object.entries(roles)
        .filter(([id]) => id !== ISP_NODE_ID)
        .map(([id, role]) => [
          id,
          role === "wired_client" || role === "wireless_client" ? "client" : role,
        ]),
    );
    const visible = networkVisibleNodes({ ...this._payload, node_types: networkTypes }, filter);
    if (roles[ISP_NODE_ID]) visible.add(ISP_NODE_ID);
    return visible;
  }

  private _networkFilteredNodeTypes(): DeviceRoles {
    const roles = this._deviceRoles;
    const visible = this._networkVisibleNodes();
    return visible
      ? Object.fromEntries(Object.entries(roles).filter(([id]) => visible.has(id)))
      : roles;
  }

  private _applyFilters(svg: SVGElement): void {
    const roles = this._deviceRoles;
    const networkVisible = this._networkVisibleNodes();
    const hiddenNodes = new Set<string>();
    for (const [nodeId, role] of Object.entries(roles)) {
      const visible =
        this._filterState[role] && (networkVisible === null || networkVisible.has(nodeId));
      if (!visible) hiddenNodes.add(nodeId);
      findByDataNodeId(svg, nodeId)?.classList.toggle("node--filtered", !visible);
    }

    this._applyEdgeFilters(svg, hiddenNodes);
    svg
      .querySelector("[data-isp-link]")
      ?.classList.toggle(
        "edge--filtered",
        hiddenNodes.has(ISP_NODE_ID) || hiddenNodes.has(this._ispInfo?.gateway ?? ""),
      );
  }

  private _applyEdgeFilters(svg: SVGElement, hiddenNodes: Set<string>): void {
    const edgePaths = svg.querySelectorAll("path[data-edge-left][data-edge-right]");
    const filteredEdges = new Set<string>();

    for (const path of edgePaths) {
      const left = path.getAttribute("data-edge-left");
      const right = path.getAttribute("data-edge-right");
      if (!left || !right) continue;

      const shouldHide = hiddenNodes.has(left) || hiddenNodes.has(right);
      path.classList.toggle("edge--filtered", shouldHide);

      if (shouldHide) {
        filteredEdges.add(edgeKey(left, right));
      }

      // Also hide the hitbox if present
      const hitbox = path.nextElementSibling;
      if (hitbox?.getAttribute("data-edge-hitbox")) {
        hitbox.classList.toggle("edge--filtered", shouldHide);
      }
    }

    this._applyEdgeLabelFilters(svg, filteredEdges);
  }

  private _applyEdgeLabelFilters(svg: SVGElement, filteredEdges: Set<string>): void {
    // Filter edge labels that have data-edge-left/right attributes
    const labeledElements = svg.querySelectorAll("[data-edge-left][data-edge-right]:not(path)");
    for (const el of labeledElements) {
      const left = el.getAttribute("data-edge-left");
      const right = el.getAttribute("data-edge-right");
      if (!left || !right) continue;
      const shouldHide = filteredEdges.has(edgeKey(left, right));
      el.classList.toggle("edge--filtered", shouldHide);
    }

    // Filter mermaid edge labels (class="edgeLabel")
    const edgeLabels = svg.querySelectorAll(".edgeLabel");
    for (const label of edgeLabels) {
      const left = label.getAttribute("data-edge-left");
      const right = label.getAttribute("data-edge-right");
      if (left && right) {
        const shouldHide = filteredEdges.has(edgeKey(left, right));
        label.classList.toggle("edge--filtered", shouldHide);
      }
    }
  }

  private _onPanelClick(event: MouseEvent) {
    const target = event.target as HTMLElement;
    if (target.closest('[data-action="force-refresh"]')) {
      event.preventDefault();
      event.stopPropagation();
      void this._forceRefreshMap();
      return;
    }

    if (this._handleTabClick(target, event)) return;
    if (this._handleBackClick(target, event)) return;
    if (this._handleCopyClick(target, event)) return;
    if (this._handleNavigateDeviceClick(target, event)) return;
    if (this._handleViewPortsClick(target, event)) return;
    this._handleEntityClick(target, event);
  }
  private async _forceRefreshMap() {
    const config = this._config;
    if (!this._canRefresh(config) || !this._hass?.callService) return;
    const entryId = config.entry_id;
    this._forceRefreshing = true;
    this._updateSelectionOnly();
    const controller = new AbortController();
    const sameConfig = () => this._matchesMap(config);
    const current = () => sameConfig() && this.isConnected;
    try {
      // Call the backend action, not just the cached HTTP endpoints.
      await this._hass.callService("unifi_network_map", "refresh", { entry_id: entryId });
      if (!current()) return;
      this._cancelMapRequests();
      const pair = await this._loadFreshPair(config.svg_url, config.data_url, controller.signal);
      if (!current()) return;
      this._installFreshPair(pair, config, current);
      showToast("Map Refreshed", "success", this.querySelector(".unifi-network-map__viewport"));
    } catch (error) {
      if (current()) this._showRefreshError(error);
    } finally {
      controller.abort();
      this._forceRefreshing = false;
      this._finishRefresh(sameConfig());
    }
  }
  private _canRefresh(
    config?: CardConfig,
  ): config is CardConfig & { svg_url: string; data_url: string; entry_id: string } {
    return !this._forceRefreshing && !!config?.entry_id && !!config.svg_url && !!config.data_url;
  }
  private _finishRefresh(sameConfig: boolean) {
    if (this.isConnected) {
      this._updateSelectionOnly();
      if (!sameConfig) {
        void this._loadSvg();
        void this._loadPayload();
      }
    }
  }
  private _matchesMap(config: CardConfig) {
    return (
      this._config?.entry_id === config.entry_id &&
      this._config?.svg_url === config.svg_url &&
      this._config?.data_url === config.data_url
    );
  }
  private _showRefreshError(error: unknown) {
    console.warn("UniFi Network Map: force refresh failed", error);
    showToast(
      "Map refresh failed: " + (error instanceof Error ? error.message : String(error)),
      "error",
      this.querySelector(".unifi-network-map__viewport"),
    );
  }
  private _cancelMapRequests() {
    // Invalidate outstanding frontend requests so stale responses cannot win.
    ++this._svgRequestId;
    ++this._payloadRequestId;
    this._svgAbortController?.abort();
    this._payloadAbortController?.abort();
    this._loading = false;
    this._dataLoading = false;
    this._clearLoadingOverlay();
  }
  private async _loadFreshPair(svgUrl: string, dataUrl: string, signal: AbortSignal) {
    const fetchFresh: FetchWithAuth = (url, signal, parse) =>
      this._fetchWithAuth(url, signal, parse, "no-store");
    const [svgResult, payloadResult] = await Promise.all([
      loadSvg(fetchFresh, svgUrl, signal),
      loadPayload<MapPayload>(fetchFresh, dataUrl, signal),
    ]);
    if (
      !("data" in svgResult) ||
      !svgResult.data.svg ||
      !("data" in payloadResult) ||
      !payloadResult.data
    ) {
      throw new Error(
        ("error" in svgResult && svgResult.error) ||
          ("error" in payloadResult && payloadResult.error) ||
          "Map data unavailable",
      );
    }
    return { art: svgResult.data, payload: payloadResult.data };
  }
  private _installFreshPair(
    pair: { art: SvgLoadResult; payload: MapPayload },
    config: CardConfig,
    current: () => boolean,
  ) {
    // Update only the map artwork, keeping the existing, styled viewport and card.
    // Prepare the replacement before committing the response, with the same sanitizers as the initial render.
    const viewport = this.querySelector<HTMLElement>(".unifi-network-map__viewport");
    const oldSvg = viewport?.querySelector<SVGSVGElement>(":scope > svg");
    const canUpdateInPlace = !!(
      viewport &&
      oldSvg &&
      viewport.querySelector(".unifi-network-map__tooltip")
    );
    let nextSvg = null;
    if (canUpdateInPlace && (pair.art.svg !== this._svgContent || this._error)) {
      const template = document.createElement("template");
      template.innerHTML = sanitizeHtml(sanitizeSvg(pair.art.svg));
      nextSvg = template.content.querySelector("svg");
      if (!nextSvg) throw new Error("Invalid topology SVG");
    }
    this._svgContent = pair.art.svg;
    this._themeBackground = pair.art.background ?? undefined;
    this._payload = pair.payload;
    this._lastSvgUrl = config.svg_url;
    this._lastDataUrl = config.data_url;
    this._error = undefined;
    if (canUpdateInPlace) {
      this._replaceMapArtwork(viewport, oldSvg, nextSvg, current);
    } else {
      this._render();
    }
  }
  private _replaceMapArtwork(
    viewport: HTMLElement,
    oldSvg: SVGSVGElement,
    nextSvg: SVGSVGElement | null,
    current: () => boolean,
  ) {
    // Retain the current camera (including any pan/zoom during the request).
    // A new SVG has its own base viewBox; the existing transform is applied to it.
    const camera = { ...this._viewportState.viewTransform };
    this._cancelCameraAnimation();
    this._viewportState = createDefaultViewportState();
    this._viewportState.viewTransform = camera;
    this._clearMapHover();
    if (nextSvg) oldSvg.replaceWith(nextSvg);
    viewport.style.background = this._themeBackground || "";
    this._wireInteractions();
    // A second pass after layout handles SVG styling that only becomes available
    // once the new artwork is attached. Reuse the latest camera, not a stale snapshot.
    const renderedSvg = nextSvg || oldSvg;
    requestAnimationFrame(() => {
      if (!current() || viewport.querySelector(":scope > svg") !== renderedSvg) return;
      this._applyRoleStyles(renderedSvg);
      this._highlightSelectedNode(renderedSvg);
    });
  }

  private _handleViewPortsClick(target: HTMLElement, event: MouseEvent): boolean {
    const button = target.closest('[data-action="view-ports"]') as HTMLElement | null;
    if (!button) return false;

    event.preventDefault();
    const nodeId = button.getAttribute("data-node-name");
    if (nodeId) {
      this._showPortModal(nodeId);
    }
    return true;
  }

  private _handleTabClick(target: HTMLElement, event: MouseEvent): boolean {
    const tab = target.closest("[data-tab]") as HTMLElement | null;
    if (!tab) return false;

    event.preventDefault();
    const tabName = tab.getAttribute("data-tab") as "overview" | "stats" | "actions";
    if (tabName && tabName !== this._activeTab) {
      this._activeTab = tabName;
      this._updateSelectionOnly();
    }
    return true;
  }

  private _handleBackClick(target: HTMLElement, event: MouseEvent): boolean {
    const backButton = target.closest('[data-action="back"]') as HTMLElement | null;
    if (!backButton) return false;

    event.preventDefault();
    clearSelectedNode(this._selection);
    this._activeTab = "overview";
    this._clearMapHover();
    this._updateSelectionOnly();
    return true;
  }

  private _handleCopyClick(target: HTMLElement, event: MouseEvent): boolean {
    const copyButton = target.closest('[data-action="copy"]') as HTMLElement | null;
    if (!copyButton) return false;

    event.preventDefault();
    const value = copyButton.getAttribute("data-copy-value");
    if (value) {
      navigator.clipboard.writeText(value).then(() => {
        const textEl = copyButton.querySelector(".action-button__text");
        if (textEl) {
          const original = textEl.textContent;
          textEl.textContent = this._localize("toast.copied");
          setTimeout(() => {
            textEl.textContent = original;
          }, 1500);
        }
      });
    }
    return true;
  }

  private _handleNavigateDeviceClick(target: HTMLElement, event: MouseEvent): boolean {
    const link = target.closest("[data-navigate-device]") as HTMLElement | null;
    if (!link) return false;

    event.preventDefault();
    const deviceName = link.getAttribute("data-navigate-device");
    if (deviceName) {
      this._navigateToDevice(deviceName);
    }
    return true;
  }

  private _handleEntityClick(target: HTMLElement, event: MouseEvent): boolean {
    const entityButton = target.closest("[data-entity-id]") as HTMLElement | null;
    if (!entityButton) return false;

    event.preventDefault();
    if (this._selection.selectedNode) {
      this._showEntityModal(this._selection.selectedNode);
    }
    return true;
  }

  private _showEntityModal(nodeId: string): void {
    openEntityModal({
      controller: this._entityModal,
      nodeId,
      payload: this._payload,
      theme: this._config?.theme ?? "dark",
      getNodeTypeIcon: (nodeType: string) => this._getNodeTypeIcon(nodeType),
      formatLastChanged: (value: string | null | undefined) => this._formatLastChanged(value),
      localize: this._localize,
      onEntityDetails: (entityId) => this._openEntityDetails(entityId),
    });
  }

  private _openEntityDetails(entityId: string): void {
    this._removeEntityModal();
    window.setTimeout(() => {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          bubbles: true,
          composed: true,
          detail: { entityId },
        }),
      );
    }, 0);
  }

  private _removeEntityModal(): void {
    closeEntityModal(this._entityModal);
  }

  private _showContextMenu(): void {
    if (!this._contextMenu.menu) {
      return;
    }

    openContextMenu({
      controller: this._contextMenu,
      menu: this._contextMenu.menu,
      renderMenu: (nodeId) => this._renderContextMenu(nodeId),
      onAction: (action, nodeId, mac, ip) => this._handleContextMenuAction(action, nodeId, mac, ip),
    });
  }

  private _renderContextMenu(nodeId: string): string {
    return renderContextMenu({
      nodeId,
      payload: this._payload,
      roles: this._deviceRoles,
      theme: this._config?.theme ?? "dark",
      getNodeTypeIcon: (nodeType: string) => this._getNodeTypeIcon(nodeType),
      getIcon: (name) => this._getIcon(name),
      localize: this._localize,
    });
  }

  private _handleContextMenuAction(
    action: string,
    nodeId: string,
    mac: string | null,
    ip: string | null,
  ): void {
    switch (action) {
      case "details":
        this._removeContextMenu();
        this._showEntityModal(nodeId);
        break;

      case "copy-mac":
        if (mac) {
          navigator.clipboard.writeText(mac).then(() => {
            this._showCopyFeedback(this._localize("toast.copy_mac"));
          });
        }
        this._removeContextMenu();
        break;
      case "copy-ip":
        if (ip) {
          navigator.clipboard.writeText(ip).then(() => {
            this._showCopyFeedback(this._localize("toast.copy_ip"));
          });
        }
        this._removeContextMenu();
        break;

      case "restart":
        this._handleRestartDevice(nodeId);
        this._removeContextMenu();
        break;

      case "view-ports":
        this._removeContextMenu();
        this._showPortModal(nodeId);
        break;

      default:
        this._removeContextMenu();
    }
  }

  private _showPortModal(nodeId: string): void {
    openPortModal({
      controller: this._portModal,
      nodeId,
      payload: this._payload,
      theme: this._config?.theme ?? "dark",
      getNodeTypeIcon: (nodeType: string) => this._getNodeTypeIcon(nodeType),
      localize: this._localize,
      onClose: () => this._removePortModal(),
      onDeviceClick: (deviceName) => {
        this._removePortModal();
        this._navigateToDevice(deviceName);
      },
    });
  }

  private _navigateToDevice(deviceName: string): void {
    const deviceType = this._deviceRoles?.[deviceName];
    if (deviceType) {
      const newFilterState = enableFilter(this._filterState, deviceType);
      if (newFilterState !== this._filterState) {
        this._filterState = newFilterState;
        this._updateFilterDisplay();
      }
    }
    selectNode(this._selection, deviceName);
    this._activeTab = "overview";
    this._clearMapHover();
    this._updateSelectionOnly();
  }

  private _removePortModal(): void {
    closePortModal(this._portModal);
  }

  private _showCopyFeedback(message: string): void {
    showToast(message, "success");
  }

  private _handleRestartDevice(nodeId: string): void {
    const restartEntityId = this._findRestartButtonEntity(nodeId);

    if (!restartEntityId) {
      this._showActionError(this._localize("toast.no_entity"));
      return;
    }

    this.dispatchEvent(
      new CustomEvent("hass-action", {
        bubbles: true,
        composed: true,
        detail: {
          action: "call-service",
          service: "button.press",
          target: { entity_id: restartEntityId },
        },
      }),
    );

    this._showActionFeedback(this._localize("toast.restart_sent"));
  }

  private _findRestartButtonEntity(nodeId: string): string | null {
    const related = this._payload?.related_entities?.[nodeId] ?? [];
    const restartButton = related.find(
      (entity) => entity.domain === "button" && entity.entity_id.endsWith("_restart"),
    );
    return restartButton?.entity_id ?? null;
  }

  private _showActionFeedback(message: string): void {
    showToast(message, "info");
  }

  private _showActionError(message: string): void {
    showToast(message, "error");
  }

  private _removeContextMenu(): void {
    closeContextMenu(this._contextMenu);
  }
  private _cancelCameraAnimation() {
    if (this._cameraFrame != null) cancelAnimationFrame(this._cameraFrame);
    this._cameraFrame = null;
    this._cameraTarget = null;
  }
  private _animateCamera(svg: SVGElement, target: ViewTransform, callbacks: ViewportCallbacks) {
    this._cancelCameraAnimation();
    const state = this._viewportState;
    const start = { ...state.viewTransform };
    const commit = (value: ViewTransform) => {
      state.viewTransform = value;
      callbacks.onUpdateTransform(value);
      applyTransform(svg, value, state.isPanning);
    };
    if (
      this._config?.animate_view_controls === false ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
      state.activePointers.size ||
      (["x", "y", "scale"] as const).every((k) => start[k] === target[k])
    ) {
      commit(target);
      return;
    }
    this._cameraTarget = target;
    const began = performance.now();
    const frame = (now: number) => {
      if (
        !svg.isConnected ||
        this._viewportState !== state ||
        this.querySelector(".unifi-network-map__viewport > svg") !== svg
      ) {
        this._cancelCameraAnimation();
        return;
      }
      const t = Math.min(1, Math.max(0, (now - began) / 300));
      const eased = t * t * (3 - 2 * t);
      commit(
        t === 1
          ? { ...target }
          : {
              x: start.x + (target.x - start.x) * eased,
              y: start.y + (target.y - start.y) * eased,
              scale: start.scale + (target.scale - start.scale) * eased,
            },
      );
      if (t < 1) this._cameraFrame = requestAnimationFrame(frame);
      else {
        this._cameraFrame = null;
        this._cameraTarget = null;
      }
    };
    this._cameraFrame = requestAnimationFrame(frame);
  }
  private _zoomByControl(
    svg: SVGElement,
    factor: number,
    options: ViewportOptions,
    callbacks: ViewportCallbacks,
  ) {
    const current = this._viewportState;
    // Accumulate rapid clicks against the pending target, not the in-flight frame.
    const desired = Math.min(
      options.maxZoomScale,
      Math.max(
        options.minZoomScale,
        (this._cameraTarget?.scale ?? current.viewTransform.scale) * factor,
      ),
    );
    const target = { ...current, viewTransform: { ...current.viewTransform } };
    const rect = svg.getBoundingClientRect();
    const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    applyZoomAtPoint(svg, desired, target, callbacks, center, center, false);
    this._animateCamera(svg, target.viewTransform, callbacks);
  }

  private _wireControls(svg: SVGElement) {
    const zoomIn = this.querySelector('[data-action="zoom-in"]') as HTMLButtonElement | null;
    const zoomOut = this.querySelector('[data-action="zoom-out"]') as HTMLButtonElement | null;
    const reset = this.querySelector('[data-action="reset"]') as HTMLButtonElement | null;
    const options = this._viewportOptions();
    const callbacks = this._viewportCallbacks();
    if (zoomIn) {
      zoomIn.onclick = (event) => {
        event.preventDefault();
        this._zoomByControl(svg, CONTROL_ZOOM_FACTOR, options, callbacks);
      };
    }
    if (zoomOut) {
      zoomOut.onclick = (event) => {
        event.preventDefault();
        this._zoomByControl(svg, 1 / CONTROL_ZOOM_FACTOR, options, callbacks);
      };
    }
    if (reset) {
      reset.onclick = (event) => {
        event.preventDefault();
        this._animateCamera(svg, { x: 0, y: 0, scale: 1 }, callbacks);
      };
    }
  }

  private _viewportOptions() {
    return {
      minPanMovementThreshold: MIN_PAN_MOVEMENT_THRESHOLD,
      zoomIncrement: ZOOM_INCREMENT,
      minZoomScale: MIN_ZOOM_SCALE,
      maxZoomScale: MAX_ZOOM_SCALE,
      tooltipOffsetPx: TOOLTIP_OFFSET_PX,
    };
  }

  private _viewportCallbacks() {
    return {
      onNodeSelected: (nodeId: string) => {
        if (!this._deviceRoles?.[nodeId]) return;
        selectNode(this._selection, nodeId);
        this._activeTab = "overview";
        this._clearMapHover();
        this._updateSelectionOnly();
      },
      onHoverEdge: (edge: Edge | null) => {
        setHoveredEdge(this._selection, edge);
      },
      onHoverNode: (nodeId: string | null) => {
        setHoveredNode(this._selection, nodeId);
      },
      onOpenContextMenu: (x: number, y: number, nodeId: string) => {
        if (nodeId === ISP_NODE_ID) {
          this._navigateToDevice(nodeId);
          return;
        }
        this._removeContextMenu();
        this._contextMenu.menu = { nodeId, x, y };
        this._showContextMenu();
      },
      onCancelCameraAnimation: () => this._cancelCameraAnimation(),
      onUpdateTransform: (transform: { x: number; y: number; scale: number }) => {
        this._viewportState.viewTransform = transform;
      },
    };
  }

  private _highlightSelectedNode(svg: SVGElement) {
    highlightSelectedNode(svg, this._selection.selectedNode);
  }

  private _annotateEdges(svg: SVGElement): void {
    if (!this._payload?.edges) return;
    annotateEdges(svg, this._payload.edges);
  }
}
