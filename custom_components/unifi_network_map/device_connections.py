"""Parse and apply manually configured device parent connections."""

from __future__ import annotations

import re
from collections import deque
from collections.abc import Mapping
from copy import deepcopy
from dataclasses import dataclass
from typing import Any

import yaml
from unifi_topology import Edge

from .const import LOGGER

_MAC_PATTERN = re.compile(
    r"(?:[0-9a-f]{2}[:-]?){6}|[0-9a-f]{12}|[0-9a-f]{4}(?:\.[0-9a-f]{4}){2}",
    re.IGNORECASE,
)


class DeviceConnectionsError(ValueError):
    """Raised when manual device connection settings are malformed."""


@dataclass(frozen=True)
class DeviceConnection:
    parent: str
    port: str | None = None
    peer_port: str | None = None


def parse_device_connections(value: object) -> dict[str, DeviceConnection]:
    """Read child-to-parent or parent-to-port-to-child YAML."""
    parsed = _parse_yaml_value(value)
    entries = _connection_entries(parsed)
    connections: dict[str, DeviceConnection] = {}
    for device, details in entries.items():
        device_name = _required_device_name(device)
        if _is_child_to_parent_entry(details):
            connection = _parse_connection(device_name, details)
            _add_connection(
                connections, device_name, connection.parent, connection.port
            )
            continue
        _add_port_children(connections, device_name, details)
    return connections


def _required_device_name(value: object) -> str:
    if not isinstance(value, str) or not value.strip():
        raise DeviceConnectionsError("Each device needs a name or MAC address")
    return value.strip()


def _is_child_to_parent_entry(value: object) -> bool:
    return isinstance(value, str) or (
        isinstance(value, Mapping) and "parent" in value
    )


def _add_port_children(
    connections: dict[str, DeviceConnection],
    parent: str,
    value: object,
) -> None:
    if not isinstance(value, Mapping):
        raise DeviceConnectionsError(
            f"Connections for {parent!r} must map ports to devices"
        )
    for port, child in value.items():
        port_name = _required_device_name(port)
        child_name = _required_device_name(child)
        _add_connection(connections, child_name, parent, port_name)


def _add_connection(
    connections: dict[str, DeviceConnection],
    child: str,
    parent: str,
    port: str | None,
) -> None:
    existing = _find_connection(connections, child)
    if existing is not None:
        existing_child, connection = existing
        if _identifier_key(connection.parent) != _identifier_key(parent):
            raise DeviceConnectionsError(
                f"Device {child!r} is assigned to multiple parents"
            )
        connections[existing_child] = _merge_parent_port(
            existing_child, connection, port
        )
        return
    reverse = _find_reverse_connection(connections, child, parent)
    if reverse is not None:
        existing_child, connection = reverse
        connections[existing_child] = _merge_peer_port(
            existing_child, connection, port
        )
        return
    connections[child] = DeviceConnection(parent=parent, port=port)


def _find_connection(
    connections: Mapping[str, DeviceConnection], child: str
) -> tuple[str, DeviceConnection] | None:
    child_key = _identifier_key(child)
    return next(
        (
            (existing_child, connection)
            for existing_child, connection in connections.items()
            if _identifier_key(existing_child) == child_key
        ),
        None,
    )


def _find_reverse_connection(
    connections: Mapping[str, DeviceConnection], child: str, parent: str
) -> tuple[str, DeviceConnection] | None:
    child_key = _identifier_key(child)
    parent_key = _identifier_key(parent)
    return next(
        (
            (existing_child, connection)
            for existing_child, connection in connections.items()
            if _identifier_key(existing_child) == parent_key
            and _identifier_key(connection.parent) == child_key
        ),
        None,
    )


def _merge_parent_port(
    child: str, connection: DeviceConnection, port: str | None
) -> DeviceConnection:
    if port and connection.port and port != connection.port:
        raise DeviceConnectionsError(
            f"Conflicting port labels for connection to {child!r}"
        )
    return DeviceConnection(
        parent=connection.parent,
        port=connection.port or port,
        peer_port=connection.peer_port,
    )


def _merge_peer_port(
    child: str, connection: DeviceConnection, port: str | None
) -> DeviceConnection:
    if port and connection.peer_port and port != connection.peer_port:
        raise DeviceConnectionsError(
            f"Conflicting port labels for connection to {child!r}"
        )
    return DeviceConnection(
        parent=connection.parent,
        port=connection.port,
        peer_port=connection.peer_port or port,
    )


def _parse_yaml_value(value: object) -> object:
    if isinstance(value, Mapping):
        return value
    if value is None or value == "":
        return {}
    if not isinstance(value, str):
        raise DeviceConnectionsError("Device connections must be YAML text")
    try:
        return yaml.safe_load(value)
    except yaml.YAMLError as err:
        raise DeviceConnectionsError("Invalid device connection YAML") from err


def _connection_entries(value: object) -> Mapping[object, object]:
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise DeviceConnectionsError(
            "Device connections must be a mapping"
        )
    if "device_connections" in value:
        if len(value) != 1:
            raise DeviceConnectionsError("Unexpected top-level YAML fields")
        value = value.get("device_connections")
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise DeviceConnectionsError(
            "device_connections must be a mapping"
        )
    return value


def _parse_connection(child: object, value: object) -> DeviceConnection:
    if not isinstance(child, str) or not child.strip():
        raise DeviceConnectionsError("Each device needs a name or MAC address")
    if isinstance(value, str) and value.strip():
        return DeviceConnection(value.strip())
    if not isinstance(value, Mapping):
        raise DeviceConnectionsError(
            f"Connection for {child!r} must be a mapping"
        )
    if set(value) - {"parent", "port"}:
        raise DeviceConnectionsError(f"Unknown connection field for {child!r}")
    parent = value.get("parent")
    if not isinstance(parent, str) or not parent.strip():
        raise DeviceConnectionsError(
            f"Connection for {child!r} needs a parent"
        )
    port_value = value.get("port")
    if port_value is not None and not isinstance(port_value, str):
        raise DeviceConnectionsError(f"Port label for {child!r} must be text")
    port = port_value.strip() if isinstance(port_value, str) else None
    return DeviceConnection(parent.strip(), port or None)


def apply_device_connections(
    edges: list[Edge],
    node_types: Mapping[str, str],
    node_names: Mapping[str, str],
    automatic_uplinks: Mapping[str, str],
    connections: Mapping[str, DeviceConnection],
) -> tuple[list[Edge], dict[str, str]]:
    """Replace configured device uplinks and return child-to-parent MACs."""
    result = list(edges)
    manual_uplinks: dict[str, str] = {}
    for child_name, connection in connections.items():
        nodes = _resolve_connection_nodes(
            child_name, connection, node_types, node_names
        )
        if nodes is None:
            continue
        child, parent = nodes
        if not _can_apply_connection(
            child, parent, automatic_uplinks, manual_uplinks
        ):
            continue
        updated_edges = _replace_uplink(
            result, child, parent, automatic_uplinks, connection
        )
        if updated_edges is None:
            LOGGER.warning(
                "renderer manual_connection_skipped"
                " reason=cycle child=%s parent=%s",
                child,
                parent,
            )
            continue
        result = updated_edges
        manual_uplinks[child] = parent
    return result, manual_uplinks


def _resolve_connection_nodes(
    child_name: str,
    connection: DeviceConnection,
    node_types: Mapping[str, str],
    node_names: Mapping[str, str],
) -> tuple[str, str] | None:
    child = _resolve_node_id(child_name, node_types, node_names)
    parent = _resolve_node_id(connection.parent, node_types, node_names)
    if child is None or parent is None:
        LOGGER.debug("renderer manual_connection_skipped reason=node_missing")
        return None
    return child, parent


def _can_apply_connection(
    child: str,
    parent: str,
    automatic_uplinks: Mapping[str, str],
    manual_uplinks: Mapping[str, str],
) -> bool:
    if child == parent or child in manual_uplinks:
        LOGGER.warning(
            "renderer manual_connection_skipped reason=invalid_child child=%s",
            child,
        )
        return False
    if _would_create_parent_cycle(
        child, parent, automatic_uplinks, manual_uplinks
    ):
        LOGGER.warning(
            "renderer manual_connection_skipped reason=cycle child=%s parent=%s",
            child,
            parent,
        )
        return False
    return True


def _replace_uplink(
    edges: list[Edge],
    child: str,
    parent: str,
    automatic_uplinks: Mapping[str, str],
    connection: DeviceConnection,
) -> list[Edge] | None:
    manual_pair = _edge_key(child, parent)
    old_parent = _parent_from_map(child, automatic_uplinks)
    retained = _remove_uplink_edges(edges, child, parent, old_parent)
    if _has_path(retained, child, parent):
        return None
    existing = _find_edge(edges, manual_pair)
    retained.append(_manual_edge(child, parent, connection, existing))
    return retained


def _remove_uplink_edges(
    edges: list[Edge], child: str, parent: str, old_parent: str | None
) -> list[Edge]:
    removed_pairs = {_edge_key(child, parent)}
    if old_parent:
        removed_pairs.add(_edge_key(child, old_parent))
    return [
        edge
        for edge in edges
        if _edge_key(edge.left, edge.right) not in removed_pairs
    ]


def _find_edge(edges: list[Edge], pair: tuple[str, str]) -> Edge | None:
    return next(
        (edge for edge in edges if _edge_key(edge.left, edge.right) == pair),
        None,
    )


def _parent_from_map(
    child: str, parent_map: Mapping[str, str]
) -> str | None:
    child_key = _identifier_key(child)
    return next(
        (
            parent
            for device, parent in parent_map.items()
            if _identifier_key(device) == child_key
        ),
        None,
    )


def _would_create_parent_cycle(
    child: str,
    parent: str,
    automatic_uplinks: Mapping[str, str],
    manual_uplinks: Mapping[str, str],
) -> bool:
    child_key = _identifier_key(child)
    visited: set[str] = set()
    current = parent
    while current:
        current_key = _identifier_key(current)
        if current_key == child_key or current_key in visited:
            return True
        visited.add(current_key)
        current = _parent_from_map(current, manual_uplinks) or _parent_from_map(
            current, automatic_uplinks
        )
    return False


def _manual_edge(
    child: str,
    parent: str,
    connection: DeviceConnection,
    existing: Edge | None,
) -> Edge:
    label = _connection_label(connection)
    if existing is not None:
        return Edge(
            left=existing.left,
            right=existing.right,
            label=label or existing.label,
            poe=existing.poe,
            wireless=existing.wireless,
            speed=existing.speed,
            channel=existing.channel,
            connection=getattr(existing, "connection", None),
        )
    return Edge(
        left=parent,
        right=child,
        label=label,
        poe=False,
        wireless=False,
        speed=None,
        channel=None,
    )


def _connection_label(connection: DeviceConnection) -> str | None:
    if connection.port and connection.peer_port:
        return f"{connection.port} ↔ {connection.peer_port}"
    return connection.port or connection.peer_port


def _resolve_node_id(
    identifier: str,
    node_types: Mapping[str, str],
    node_names: Mapping[str, str],
) -> str | None:
    node_ids = {_identifier_key(node_id): node_id for node_id in node_types}
    if node_id := node_ids.get(_identifier_key(identifier)):
        return node_id
    return _unique_name_match(identifier, node_types, node_names)


def _unique_name_match(
    identifier: str,
    node_types: Mapping[str, str],
    node_names: Mapping[str, str],
) -> str | None:
    matches = [
        node_id
        for node_id, name in node_names.items()
        if name.strip().casefold() == identifier.strip().casefold()
        and node_id in node_types
    ]
    return matches[0] if len(matches) == 1 else None


def _identifier_key(value: str) -> str:
    normalized = value.strip().lower()
    if _MAC_PATTERN.fullmatch(normalized):
        return re.sub(r"[:.\-]", "", normalized)
    return normalized


def _edge_key(left: str, right: str) -> tuple[str, str]:
    left_key = _identifier_key(left)
    right_key = _identifier_key(right)
    return (
        (left_key, right_key)
        if left_key <= right_key
        else (right_key, left_key)
    )


def _has_path(edges: list[Edge], start: str, destination: str) -> bool:
    neighbors = _build_neighbors(edges)
    return _breadth_first_path_exists(
        neighbors, _identifier_key(start), _identifier_key(destination)
    )


def _build_neighbors(edges: list[Edge]) -> dict[str, set[str]]:
    neighbors: dict[str, set[str]] = {}
    for edge in edges:
        left = _identifier_key(edge.left)
        right = _identifier_key(edge.right)
        neighbors.setdefault(left, set()).add(right)
        neighbors.setdefault(right, set()).add(left)
    return neighbors


def _breadth_first_path_exists(
    neighbors: Mapping[str, set[str]], start: str, destination: str
) -> bool:
    pending = deque([start])
    visited = {start}
    while pending:
        current = pending.popleft()
        if current == destination:
            return True
        for neighbor in neighbors.get(current, set()) - visited:
            visited.add(neighbor)
            pending.append(neighbor)
    return False


def apply_manual_uplinks_to_payload(
    payload: dict[str, Any], manual_uplinks: Mapping[str, str]
) -> None:
    """Keep device detail uplinks consistent with the rendered topology."""
    for child, parent in manual_uplinks.items():
        _set_detail_parent(
            payload.get("device_details"), child, parent, "uplink_device"
        )
        _set_detail_parent(
            payload.get("client_details"), child, parent, "connected_to_mac"
        )


def _set_detail_parent(
    details: object, child: str, parent: str, field: str
) -> None:
    if not isinstance(details, dict):
        return
    detail = details.get(child)
    if isinstance(detail, dict):
        detail[field] = parent


def apply_device_connections_to_payload(
    source_payload: dict[str, Any],
    connections: Mapping[str, DeviceConnection],
) -> dict[str, Any]:
    """Return a payload with card-level device connection overrides applied."""
    if not connections:
        return source_payload
    node_types = _payload_string_map(source_payload.get("node_types"))
    node_names = _payload_string_map(source_payload.get("node_names"))
    raw_edges = source_payload.get("edges")
    edges = _payload_edges(raw_edges)
    automatic_uplinks = _payload_automatic_uplinks(source_payload)
    edges, manual_uplinks = apply_device_connections(
        edges, node_types, node_names, automatic_uplinks, connections
    )
    if not manual_uplinks:
        return source_payload
    payload = deepcopy(source_payload)
    payload["edges"] = _replace_payload_edges(
        raw_edges, edges, manual_uplinks, automatic_uplinks
    )
    apply_manual_uplinks_to_payload(payload, manual_uplinks)
    return payload


def _payload_string_map(value: object) -> dict[str, str]:
    if not isinstance(value, Mapping):
        return {}
    return {
        str(key): item for key, item in value.items() if isinstance(item, str)
    }


def _payload_edges(value: object) -> list[Edge]:
    if not isinstance(value, list):
        return []
    return [
        _payload_edge(edge)
        for edge in value
        if isinstance(edge, Mapping)
        and isinstance(edge.get("left"), str)
        and isinstance(edge.get("right"), str)
    ]


def _payload_edge(value: Mapping[object, object]) -> Edge:
    label = value.get("label")
    poe = value.get("poe")
    wireless = value.get("wireless")
    speed = value.get("speed")
    channel = value.get("channel")
    return Edge(
        left=str(value.get("left", "")),
        right=str(value.get("right", "")),
        label=label if isinstance(label, str) else None,
        poe=poe if isinstance(poe, bool) else False,
        wireless=wireless if isinstance(wireless, bool) else False,
        speed=speed if isinstance(speed, int) else None,
        channel=channel if isinstance(channel, int) else None,
    )


def _payload_automatic_uplinks(payload: Mapping[str, Any]) -> dict[str, str]:
    uplinks: dict[str, str] = {}
    _add_payload_uplinks(
        uplinks, payload.get("device_details"), "uplink_device"
    )
    _add_payload_uplinks(
        uplinks, payload.get("client_details"), "connected_to_mac"
    )
    return uplinks


def _add_payload_uplinks(
    uplinks: dict[str, str], details: object, parent_field: str
) -> None:
    if not isinstance(details, Mapping):
        return
    for child, detail in details.items():
        if not isinstance(child, str) or not isinstance(detail, Mapping):
            continue
        parent = detail.get(parent_field)
        if isinstance(parent, str) and parent:
            uplinks.setdefault(child, parent)


def _replace_payload_edges(
    raw_edges: object,
    updated_edges: list[Edge],
    manual_uplinks: Mapping[str, str],
    automatic_uplinks: Mapping[str, str],
) -> list[object]:
    removed_pairs = _overridden_edge_pairs(manual_uplinks, automatic_uplinks)
    original_by_pair = _original_payload_edges_by_pair(raw_edges)
    result = _retain_unmodified_payload_edges(raw_edges, removed_pairs)
    updated_by_pair = {
        _edge_key(edge.left, edge.right): edge for edge in updated_edges
    }
    for child, parent in manual_uplinks.items():
        pair = _edge_key(child, parent)
        edge = updated_by_pair.get(pair)
        if edge is not None:
            result.append(_edge_to_payload(edge, original_by_pair.get(pair)))
    return result


def _overridden_edge_pairs(
    manual_uplinks: Mapping[str, str], automatic_uplinks: Mapping[str, str]
) -> set[tuple[str, str]]:
    pairs: set[tuple[str, str]] = set()
    for child, parent in manual_uplinks.items():
        pairs.add(_edge_key(child, parent))
        old_parent = _parent_from_map(child, automatic_uplinks)
        if old_parent:
            pairs.add(_edge_key(child, old_parent))
    return pairs


def _original_payload_edges_by_pair(
    value: object,
) -> dict[tuple[str, str], Mapping[object, object]]:
    if not isinstance(value, list):
        return {}
    return {
        _edge_key(str(edge["left"]), str(edge["right"])): edge
        for edge in value
        if isinstance(edge, Mapping)
        and isinstance(edge.get("left"), str)
        and isinstance(edge.get("right"), str)
    }


def _retain_unmodified_payload_edges(
    value: object, removed_pairs: set[tuple[str, str]]
) -> list[object]:
    if not isinstance(value, list):
        return []
    return [
        edge
        for edge in value
        if not _payload_edge_is_overridden(edge, removed_pairs)
    ]


def _payload_edge_is_overridden(
    edge: object, removed_pairs: set[tuple[str, str]]
) -> bool:
    return (
        isinstance(edge, Mapping)
        and isinstance(edge.get("left"), str)
        and isinstance(edge.get("right"), str)
        and _edge_key(edge["left"], edge["right"]) in removed_pairs
    )


def _edge_to_payload(
    edge: Edge, source: Mapping[object, object] | None
) -> dict[str, Any]:
    payload = (
        {str(key): value for key, value in source.items()}
        if source is not None
        else {}
    )
    payload.update(
        {
            "left": edge.left,
            "right": edge.right,
            "label": edge.label,
            "poe": edge.poe,
            "wireless": edge.wireless,
            "speed": edge.speed,
            "channel": edge.channel,
            "connection": payload.get("connection"),
        }
    )
    return payload
