"""Resolve power inputs once for both topology inspection and WCCA."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict, dataclass, field
import math
from pathlib import PureWindowsPath
from typing import Literal

from .models import CircuitBlock, Extraction, RailRange
from .topologies import FIXED_ISOLATED_DC_DC


@dataclass
class SupplyInput:
    status: Literal["connected", "external", "unknown", "pending", "conflict", "cycle"]
    upstream: str = ""
    cross_page: bool = False
    candidates: list[str] = field(default_factory=list)
    nominal: float | None = None
    tolerance: float | None = None
    trial: bool = False
    blocked: bool | None = None


def supply_graph(inputs: dict[str, SupplyInput]) -> dict:
    return {"schema_version": 1, "inputs": {bid: asdict(item) for bid, item in inputs.items()}}


def _number(value, label, positive=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{label}: expected a finite number")
    if positive and value <= 0:
        raise ValueError(f"{label}: must be positive")
    return value


def _needs_paired_supply(source: CircuitBlock, target: CircuitBlock) -> bool:
    return FIXED_ISOLATED_DC_DC in (source.topology, target.topology)


def _paired_supply(link: dict, source: CircuitBlock, target: CircuitBlock) -> bool:
    proof = link.get("return_evidence")
    return (isinstance(proof, str) and bool(proof.strip()) and source.source_id == target.source_id and
            source.board_id == target.board_id and source.output_net == target.input_net and
            link["from"].get("source_id") == source.source_id and link["to"].get("source_id") == target.source_id)


def _validated_links(extraction: Extraction, blocks: dict[str, CircuitBlock]):
    if extraction.schema_version != 2 or len(extraction.sources) < 2:
        raise ValueError("Joint extraction requires schema_version 2 and at least two sources")
    sources = {}
    for source in extraction.sources:
        sid = source.get("id")
        if not isinstance(sid, str) or not sid or sid in sources:
            raise ValueError("Source IDs must be nonempty and unique")
        file = source.get("file", "")
        p = PureWindowsPath(file)
        if not file or p.is_absolute() or p.drive or ".." in p.parts:
            raise ValueError(f"Source {sid}: file must be relative to the archive")
        _number(source.get("width"), f"{sid}.width", True)
        _number(source.get("height"), f"{sid}.height", True)
        sources[sid] = source

    def location(loc, label):
        sid = loc.get("source_id")
        if sid not in sources:
            raise ValueError(f"{label}: unknown source {sid}")
        box = loc.get("bbox")
        if box is None:
            return
        if not isinstance(box, list) or len(box) != 4:
            raise ValueError(f"{label}: bbox must be [x,y,width,height] or null")
        x, y, w, h = [_number(n, f"{label}.bbox") for n in box]
        if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > sources[sid]["width"] or y + h > sources[sid]["height"]:
            raise ValueError(f"{label}: bbox exceeds original image bounds")

    occurrences = set()
    for block in extraction.blocks:
        if block.source_id not in sources:
            raise ValueError(f"Invalid/duplicate block ID or source: {block.id}")
        if not block.input_net or not block.output_net:
            raise ValueError(f"Block {block.id}: input_net/output_net required")
        tp_ids = set()
        for item in [*block.components, *block.test_points]:
            ref = item.ref if hasattr(item, "ref") else item.id
            if not isinstance(ref, str) or not ref:
                raise ValueError(f"Block {block.id}: component/TP reference required")
            if hasattr(item, "id"):
                if item.id in tp_ids:
                    raise ValueError(f"Block {block.id}: duplicate TP {item.id}")
                tp_ids.add(item.id)
            primary = {"source_id": item.source_id or block.source_id, "bbox": item.bbox}
            for loc in [primary, *item.locations]:
                location(loc, ref)
                key = (loc["source_id"], ref)
                if key in occurrences:
                    raise ValueError(f"Duplicate occurrence {key}; model repeated symbols once using locations")
                occurrences.add(key)

    confirmed: dict[str, list[tuple[str, bool]]] = {}
    pending: dict[str, list[str]] = {}
    ids = set()
    rejected = set()
    for link in extraction.connections:
        lid = link.get("id")
        if not lid or lid in ids:
            raise ValueError("Connection IDs must be nonempty and unique")
        ids.add(lid)
        if link.get("status") not in ("pending", "confirmed", "rejected"):
            raise ValueError(f"Connection {lid}: invalid status")
        if link.get("kind") not in ("net_name", "connector", "cross_reference"):
            raise ValueError(f"Connection {lid}: invalid kind")
        if not isinstance(link.get("evidence"), str) or not link["evidence"].strip():
            raise ValueError(f"Connection {lid}: visible evidence is required")
        ends = []
        for side, attr in (("from", "output_net"), ("to", "input_net")):
            end = link.get(side, {})
            block = blocks.get(end.get("block_id"))
            if not block or end.get("net") != getattr(block, attr):
                raise ValueError(f"Connection {lid}: {side} endpoint does not match block {attr}")
            location(end, f"{lid}.{side}")
            if link["kind"] == "connector" and (not end.get("ref") or
                    end.get("pin") is None or not str(end.get("pin", "")).strip()):
                raise ValueError(f"Connection {lid}: connector reference and pin required")
            ends.append(block)
        if ends[0].id == ends[1].id:
            raise ValueError(f"Connection {lid}: self connection")
        if link["status"] == "pending":
            pending.setdefault(ends[1].id, []).append(ends[0].id)
        elif link["status"] == "confirmed":
            if _needs_paired_supply(*ends) and not _paired_supply(link, *ends):
                pending.setdefault(ends[1].id, []).append(ends[0].id)
            else:
                cross_page = ends[0].source_id != ends[1].source_id or link["from"]["source_id"] != link["to"]["source_id"]
                confirmed.setdefault(ends[1].id, []).append((ends[0].id, cross_page))
        elif link["status"] == "rejected":
            rejected.add((ends[0].id, ends[1].id))
    return confirmed, pending, rejected


def resolve_supply(extraction: Extraction, *, allow_unresolved: bool = False,
                   trial_ids: frozenset[str] = frozenset(), trial_links: tuple[tuple[str, str], ...] = ()
                   ) -> tuple[dict[str, SupplyInput], dict[str, RailRange]]:
    joint = bool(extraction.sources) or extraction.schema_version != 1
    blocks = {block.id: block for block in extraction.blocks}
    if len(blocks) != len(extraction.blocks) or any(not block_id for block_id in blocks):
        raise ValueError("Invalid or duplicate block IDs")
    confirmed, pending, rejected = _validated_links(extraction, blocks) if joint else ({}, {}, set())
    if not joint:
        for link in extraction.connections:
            fr, to = link.get("from", {}), link.get("to", {})
            source, target = blocks.get(fr.get("block_id")), blocks.get(to.get("block_id"))
            if not source or not target or source is target or not _needs_paired_supply(source, target):
                continue
            if link.get("status") == "rejected":
                rejected.add((source.id, target.id))
            elif (link.get("status") == "confirmed" and fr.get("net") == source.output_net and
                  to.get("net") == target.input_net and _paired_supply(link, source, target)):
                confirmed.setdefault(target.id, []).append((source.id, False))
            else:
                pending.setdefault(target.id, []).append(source.id)
    for source, target in trial_links:
        if (source, target) not in rejected:
            confirmed.setdefault(target, []).append((source, False))

    producers: dict[tuple[str, str], list[str]] = {}
    for block in blocks.values():
        if block.output_net:
            producers.setdefault((block.source_id if joint else "", block.output_net), []).append(block.id)
    entries: dict[str, list[dict]] = {}
    for entry in extraction.external_inputs if joint or extraction.parameter_workflow else []:
        bid = entry.get("block_id")
        if bid not in blocks:
            raise ValueError(f"Invalid external input: {bid}")
        entries.setdefault(bid, []).append(entry)
    common = None
    if not joint and extraction.vin_nom is not None:
        common = {"nominal": extraction.vin_nom, "tolerance": extraction.vin_tol}
        _external_values(common, "Global input", allow_unresolved=False)

    inputs: dict[str, SupplyInput] = {}
    external = {}
    for bid, block in blocks.items():
        explicit = confirmed.get(bid, [])
        if bid in pending:
            inputs[bid] = SupplyInput("pending", candidates=list(dict.fromkeys([*pending[bid], *(source for source, _ in explicit)])))
            continue
        # A matching net name only implies a connection on the same sheet.
        local = [source for source in producers.get((block.source_id if joint else "", block.input_net), [])
                 if source != bid and source not in trial_ids and bid not in trial_ids and (source, bid) not in rejected]
        if not explicit and any(_needs_paired_supply(blocks[source], block) for source in local):
            inputs[bid] = SupplyInput("pending", candidates=local)
            continue
        choices = explicit or [(source, False) for source in local]
        saved = entries.get(bid, [])
        if len(choices) > 1 or len(saved) > 1 or choices and saved:
            inputs[bid] = SupplyInput("conflict", candidates=list(dict.fromkeys(source for source, _ in choices)))
        elif choices:
            source, cross_page = choices[0]
            inputs[bid] = SupplyInput("connected", upstream=source, cross_page=cross_page)
        else:
            entry = saved[0] if saved else None if bid in trial_ids else common
            if entry is None:
                inputs[bid] = SupplyInput("unknown")
                continue
            nom, tol = _external_values(entry, bid, allow_unresolved=allow_unresolved)
            source = entry.get("source")
            inputs[bid] = SupplyInput("external" if nom is not None else "unknown", nominal=nom, tolerance=tol,
                                      trial=isinstance(source, dict) and source.get("kind") == "proposal")
            if nom is not None and tol is not None:
                external[bid] = RailRange(f"input:{bid}", nom, nom - abs(nom) * tol, nom + abs(nom) * tol)

    # Mark the cycle itself, not every branch that depends on it.
    visited: set[str] = set()
    for bid in inputs:
        path: dict[str, int] = {}
        current = bid
        while current and current not in visited:
            if current in path:
                for member in list(path)[path[current]:]:
                    inputs[member] = SupplyInput("cycle", candidates=[inputs[member].upstream])
                break
            path[current] = len(path)
            current = inputs[current].upstream
        visited.update(path)
    return inputs, external


def _external_values(entry: dict, bid: str, *, allow_unresolved: bool) -> tuple[float | None, float | None]:
    nom = entry.get("nominal")
    tol = entry.get("tolerance")
    if nom is not None or not allow_unresolved:
        nom = _number(nom, f"{bid}.nominal")
        if nom == 0:
            raise ValueError(f"{bid}: external nominal must be nonzero")
    if tol is not None or not allow_unresolved:
        tol = _number(tol, f"{bid}.tolerance")
        if not 0 <= tol < 1:
            raise ValueError(f"{bid}: external tolerance must be in [0,1)")
    return nom, tol


def prepare_power_tree(extraction: Extraction, *, allow_missing_inputs: bool, allow_unresolved: bool,
                       allow_partial_branches: bool = False, trial_ids: frozenset[str] = frozenset(),
                       trial_links: tuple[tuple[str, str], ...] = ()):
    inputs, external = resolve_supply(extraction, allow_unresolved=allow_unresolved or allow_partial_branches,
                                      trial_ids=trial_ids, trial_links=trial_links)
    for bid, item in inputs.items():
        if item.status == "pending" and not (allow_unresolved or allow_partial_branches):
            raise ValueError(f"Block {bid}: unconfirmed supply connection; confirm or reject it before WCCA")
        if item.status == "conflict" and not allow_partial_branches:
            raise ValueError(f"Block {bid}: ambiguous local power net, multiple input producers or conflicting external inputs")
        if item.status == "cycle" and not allow_partial_branches:
            raise ValueError(f"Block {bid}: power tree contains a cycle")
        if not allow_missing_inputs and item.status != "connected" and bid not in external:
            raise ValueError(f"Block {bid}: disconnected/unconfirmed input; specify external_inputs or a confirmed connection")
    parents = {bid: item.upstream for bid, item in inputs.items() if item.status == "connected"}
    ordered = []
    remaining = {block.id: block for block in extraction.blocks}
    while remaining:
        ready = [bid for bid in remaining if bid not in parents or parents[bid] not in remaining]
        if not ready:
            raise ValueError("Power tree contains a cycle")
        for bid in ready:
            original = remaining.pop(bid)
            block = deepcopy(original)
            block.input_net = f"output:{parents[bid]}" if bid in parents else f"input:{bid}"
            block.output_net = f"output:{bid}"
            for tp, old in zip(block.test_points, original.test_points):
                if old.net == original.output_net:
                    tp.net = block.output_net
            ordered.append(block)
    return ordered, external, parents, inputs


def prepare(extraction: Extraction, *, allow_missing_inputs: bool = False, allow_unresolved: bool = False):
    if extraction.schema_version != 2 or len(extraction.sources) < 2:
        raise ValueError("Joint extraction requires schema_version 2 and at least two sources")
    ordered, external, parents, _ = prepare_power_tree(
        extraction, allow_missing_inputs=allow_missing_inputs, allow_unresolved=allow_unresolved)
    return ordered, external, parents
