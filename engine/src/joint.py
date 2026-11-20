"""Validate explicit sheet connections before building a deterministic power tree."""
from __future__ import annotations

from copy import deepcopy
import math
from pathlib import PureWindowsPath

from .models import Extraction, RailRange


def _number(value, label, positive=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{label}: expected a finite number")
    if positive and value <= 0:
        raise ValueError(f"{label}: must be positive")
    return value


def prepare(extraction: Extraction, *, allow_missing_inputs: bool = False, allow_unresolved: bool = False):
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

    blocks = {}
    if not extraction.blocks:
        raise ValueError("No supported power blocks identified in this joint extraction")
    occurrences = set()
    for block in extraction.blocks:
        if not block.id or block.id in blocks or block.source_id not in sources:
            raise ValueError(f"Invalid/duplicate block ID or source: {block.id}")
        if not block.input_net or not block.output_net:
            raise ValueError(f"Block {block.id}: input_net/output_net required")
        blocks[block.id] = block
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

    parents = {}
    ids = set()
    rejected = set()
    pending = set()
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
            if not allow_unresolved:
                raise ValueError(f"Connection {lid} is unconfirmed; confirm or reject it before WCCA")
            pending.add(ends[1].id)
        if link["status"] == "confirmed":
            if ends[1].id in parents:
                raise ValueError(f"Block {ends[1].id}: multiple input producers")
            parents[ends[1].id] = ends[0].id
        elif link["status"] == "rejected":
            rejected.add((ends[0].id, ends[1].id))

    # Only same-sheet net names may imply a connection. Cross-sheet names require evidence.
    for block in extraction.blocks:
        if block.id in parents or block.id in pending:
            continue
        matches = [b.id for b in extraction.blocks if b.id != block.id and
                   b.source_id == block.source_id and b.output_net == block.input_net and
                   (b.id, block.id) not in rejected]
        if len(matches) > 1:
            raise ValueError(f"Block {block.id}: ambiguous local power net")
        if matches:
            parents[block.id] = matches[0]

    external = {}
    for entry in extraction.external_inputs:
        bid = entry.get("block_id")
        if bid not in blocks or bid in external or bid in parents:
            raise ValueError(f"Invalid/duplicate external input: {bid}")
        if allow_unresolved and (entry.get("nominal") is None or entry.get("tolerance") is None):
            continue
        nom = _number(entry.get("nominal"), f"{bid}.nominal")
        tol = _number(entry.get("tolerance"), f"{bid}.tolerance")
        if nom == 0 or not 0 <= tol < 1:
            raise ValueError(f"{bid}: external nominal must be nonzero and tolerance in [0,1)")
        external[bid] = RailRange(f"input:{bid}", nom, nom - abs(nom) * tol, nom + abs(nom) * tol)

    ordered = []
    remaining = dict(blocks)
    while remaining:
        ready = [bid for bid in remaining if bid not in parents or parents[bid] not in remaining]
        if not ready:
            raise ValueError("Joint power tree contains a cycle")
        for bid in ready:
            original = remaining.pop(bid)
            block = deepcopy(original)
            block.input_net = f"output:{parents[bid]}" if bid in parents else f"input:{bid}"
            block.output_net = f"output:{bid}"
            if bid not in parents and bid not in external and not allow_missing_inputs:
                raise ValueError(f"Block {bid}: disconnected/unconfirmed input; specify external_inputs or a confirmed connection")
            for tp, old in zip(block.test_points, original.test_points):
                if old.net == original.output_net:
                    tp.net = block.output_net
            ordered.append(block)
    return ordered, external, parents
