"""WCCA 引擎:按电源树的级联顺序执行各模块的拓扑计算。

级联关系:上游模块的输出范围(RailRange)会作为下游模块的输入,
例如 Buck 输出的 6.3V 范围会传给电荷泵,LDO 的输入。
"""
from __future__ import annotations

import json
import math
from copy import deepcopy
from pathlib import Path

from . import topologies as topo
from .config import WCCADefaults
from .models import AnalysisIssue, AnalysisResults, AnalysisUnavailable, CircuitBlock, Extraction, RailRange, TPResult, TestPoint, verified_source, verified_condition

KB_PATH = Path(__file__).resolve().parent / "kb.json"


def load_kb() -> dict:
    return json.loads(KB_PATH.read_text(encoding="utf-8"))


def _has_role(block: CircuitBlock, role: str) -> bool:
    return any(c.role == role for c in block.components)


def _sourced_load(block: CircuitBlock, cfg: WCCADefaults) -> float | None:
    source = block.parameter_sources.get("load_current_a")
    module_verified = verified_source(source) if cfg.condition_sources is None else verified_condition(
        source, {"load": block.load_current_a})
    if block.load_current_a is not None and module_verified:
        return block.load_current_a
    if "load_current_a" in cfg.explicit_parameters and (bool(cfg.parameter_reference) if cfg.condition_sources is None
            else verified_condition(cfg.condition_sources.get("load"), {"load": cfg.load_current_a})):
        return cfg.load_current_a
    return None


def _check_output_rating(block: CircuitBlock, cfg: WCCADefaults) -> None:
    if block.topology not in {"buck_adj", "ldo_fixed", "charge_pump_inverter"}:
        return
    load_a = _sourced_load(block, cfg)
    if isinstance(load_a, bool) or not isinstance(load_a, (int, float)) or not math.isfinite(load_a) or load_a < 0:
        return
    for component in block.components:
        rating = component.parameters.get("iout_max_a")
        source = component.parameter_sources.get("iout_max_a")
        if (component.role == "regulator" and component.parameters.get("fitted") is not False and
                component.parameters.get("device_kind") in {None, block.topology} and
                isinstance(rating, (int, float)) and
                not isinstance(rating, bool) and math.isfinite(rating) and rating > 0 and
                verified_source(source) and source.get("spec_kind") == "rated_limit" and
                source.get("limit_type") == "guaranteed" and
                (source.get("origin") != "online" or source.get("official") is True and
                 source.get("verified") is True and str(source.get("url", "")).startswith("https://") and
                 all(source.get(field) for field in ["revision", "page", "quote"]) and
                 str(source.get("matched_part", "")).strip().upper() == component.part.strip().upper()) and
                (block.load_current_a is not None or "load_current_a" in cfg.explicit_parameters) and load_a > rating):
            raise AnalysisUnavailable("output_current_rating_exceeded",
                f"项目负载 {load_a:g} A 超过 {component.ref} 资料标明的输出电流额定 {rating:g} A；不提供该支路的稳压输出范围",
                scope="module", component_ref=component.ref, parameter_keys=["load_current_a", "iout_max_a"],
                severity="risk", parameter_diagnostics=[{"key": "iout_max_a", "value": rating,
                    "state": "operating_limit", "source": source, "checks": [{
                        "code": "load_exceeds_rating", "message": "实际负载超过器件额定输出能力",
                        "actual": load_a, "documented": rating, "unit": "A"}]}])


def analyze_block(block: CircuitBlock, ctx: topo.AnalysisContext) -> list[TPResult]:
    cfg = ctx.cfg
    load_a = block.load_current_a if block.load_current_a is not None else cfg.load_current_a
    if isinstance(load_a, bool) or not isinstance(load_a, (int, float)) or not math.isfinite(load_a) or load_a < 0:
        raise AnalysisUnavailable("invalid_parameters", f"模块 {block.id} 的负载电流必须是非负有限数值",
                                  scope="module", parameter_keys=["load_current_a"])
    online_load = (cfg.condition_sources is not None or cfg.allow_reference) and any(source and source.get("origin") == "online"
        for component in block.components for source in component.parameter_sources.values())
    if cfg.strict and (block.topology == "charge_pump_inverter" or _has_role(block, "series_element") or online_load):
        sourced = _sourced_load(block, cfg)
        if sourced is None:
            raise AnalysisUnavailable("unverified_parameters", f"模块 {block.id} 缺少有依据的负载电流，请补充模块依据或显式项目负载规则",
                                      scope="module", parameter_keys=["load_current_a"])
        load_a = sourced
    _check_output_rating(block, cfg)
    input_rail = ctx.input_range(block.input_net)
    for component in block.components:
        if component.role == "regulator" and component.parameters.get("device_kind") not in {None, block.topology}:
            raise AnalysisUnavailable("unsupported_model", f"器件 {component.ref} 类型与模块拓扑不符，请重新核对电路模型",
                                      scope="model", component_ref=component.ref)
    # 输出网络上的 TP 走主拓扑;其余 TP 按附属元件(二极管/串阻)处理
    out_tps = [t for t in block.test_points if t.net == block.output_net]
    aux_tps = [t for t in block.test_points if t.net != block.output_net]

    results: list[TPResult] = []
    main: list[TPResult] = []
    synthetic_output = not out_tps
    if synthetic_output:
        out_tps = [TestPoint(id="__output__", net=block.output_net)]

    if block.topology == "buck_adj":
        main = topo.buck_adj(block.components, out_tps, ctx, load_a, input_rail)
    elif block.topology == "ldo_fixed":
        main = topo.ldo_fixed(block.components, out_tps, ctx, load_a, input_rail)
    elif block.topology == "charge_pump_inverter":
        main = topo.charge_pump_inverter(
            block.components, out_tps, ctx, load_a, input_rail
        )
    else:
        raise AnalysisUnavailable("unsupported_model",
            f"模块 {block.id} 的拓扑 '{block.topology}' 未注册,"
            f"可用: buck_adj / ldo_fixed / charge_pump_inverter", scope="model"
        )
    if not synthetic_output:
        results.extend(main)

    for tp in aux_tps:
        if _has_role(block, "input_diode"):
            results.extend(
                topo.diode_drop(block.components, [tp], ctx, load_a, input_rail)
            )
        elif _has_role(block, "series_element") and main:
            results.extend(
                topo.series_zero_ohm(block.components, [tp], ctx, load_a, main[0])
            )
        else:
            raise AnalysisUnavailable("unsupported_model", f"TP {tp.id} 无法关联到计算模型,需人工处理", scope="model")

    # 注册输出电源网络,供下游级联
    if main:
        assumptions = list(dict.fromkeys([*input_rail.assumptions, *ctx.cfg.reference_notes]))
        ctx.rails[block.output_net] = RailRange(
            net=block.output_net,
            nominal=main[0].nominal,
            v_min=main[0].eva_min,
            v_max=main[0].eva_max,
            assumptions=assumptions,
        )
    return results


def _prepare_single(extraction: Extraction, *, allow_unresolved: bool = False):
    originals = {block.id: block for block in extraction.blocks}
    if len(originals) != len(extraction.blocks):
        raise ValueError("Duplicate block IDs")
    parents = {}
    for block in extraction.blocks:
        matches = [upstream.id for upstream in extraction.blocks
                   if upstream.id != block.id and upstream.output_net == block.input_net]
        if len(matches) > 1:
            raise ValueError(f"Block {block.id}: ambiguous local power net")
        if matches:
            parents[block.id] = matches[0]
    external = {}
    for entry in extraction.external_inputs if extraction.parameter_workflow else []:
        if allow_unresolved and entry.get("block_id") in originals and (entry.get("nominal") is None or entry.get("tolerance") is None):
            continue
        if entry.get("block_id") not in originals or not isinstance(entry.get("nominal"), (int, float)) or entry["nominal"] == 0 or not math.isfinite(entry["nominal"]):
            raise ValueError("Invalid external input voltage")
        tolerance = entry.get("tolerance")
        if not isinstance(tolerance, (int, float)) or not 0 <= tolerance < 1:
            raise ValueError("Invalid external input tolerance")
        nominal = entry["nominal"]
        margin = abs(nominal) * tolerance
        external[entry["block_id"]] = RailRange(f"input:{entry['block_id']}", nominal, nominal - margin, nominal + margin)
    if extraction.vin_nom is not None:
        if (isinstance(extraction.vin_nom, bool) or not math.isfinite(extraction.vin_nom)
                or extraction.vin_nom == 0 or not 0 <= extraction.vin_tol < 1):
            raise ValueError("Invalid external input voltage or tolerance")
        for block in extraction.blocks:
            if block.id not in parents and block.id not in external:
                margin = abs(extraction.vin_nom) * extraction.vin_tol
                external[block.id] = RailRange(f"input:{block.id}", extraction.vin_nom,
                                             extraction.vin_nom - margin, extraction.vin_nom + margin)
    remaining = dict(originals)
    blocks = []
    while remaining:
        ready = [bid for bid in remaining if bid not in parents or parents[bid] not in remaining]
        if not ready:
            raise ValueError("Power tree contains a cycle")
        for bid in ready:
            original = remaining.pop(bid)
            block = deepcopy(original)
            block.input_net = f"output:{parents[bid]}" if bid in parents else f"input:{bid}"
            block.output_net = f"output:{bid}"
            for tp, original_tp in zip(block.test_points, original.test_points):
                if original_tp.net == original.output_net:
                    tp.net = block.output_net
            blocks.append(block)
    return blocks, external, parents


def _trial_note(source: dict | None, values: dict) -> str:
    if not isinstance(source, dict) or source.get("kind") != "proposal" or source.get("origin") != "assessment-trial":
        return ""
    reference = source.get("reference")
    if (not isinstance(reference, str) or not reference.startswith("首轮试算：") or source.get("values") != values):
        return ""
    return reference


def run(extraction: Extraction, cfg: WCCADefaults,
        kb: dict | None = None) -> AnalysisResults:
    if not all(math.isfinite(value) for value in [cfg.temp_min, cfg.temp_max, cfg.ref_temp]) or cfg.temp_min > cfg.temp_max:
        raise ValueError("分析温度范围无效")
    ctx = topo.AnalysisContext(
        cfg=cfg,
        kb=kb or load_kb(),
        vin_nom=extraction.vin_nom,
        vin_tol=extraction.vin_tol,
    )
    joint = bool(extraction.sources) or extraction.schema_version != 1
    if joint:
        from .joint import prepare
        blocks, external, parents = prepare(extraction, allow_missing_inputs=True, allow_unresolved=cfg.allow_reference)
    else:
        blocks, external, parents = _prepare_single(extraction, allow_unresolved=cfg.allow_reference)
    pending_inputs = {link["to"]["block_id"] for link in extraction.connections if link.get("status") == "pending"} if joint else set()
    ctx.rails.update({rail.net: rail for rail in external.values()})
    originals = {b.id: b for b in extraction.blocks}
    results = AnalysisResults()
    for block in blocks:
        cfg.reference_notes.clear()
        original = originals[block.id]
        upstream = parents.get(block.id, "")
        try:
            _check_output_rating(block, cfg)
            if block.id in pending_inputs:
                raise AnalysisUnavailable("unconfirmed_connection", "跨页供电关系待确认；该支路及其下游暂不计算", scope="input")
            if upstream and block.input_net not in ctx.rails:
                raise AnalysisUnavailable("upstream_unavailable", f"上游模块 {upstream} 无有效输出，当前模块及其下游无法计算", scope="upstream")
            if not upstream and block.id not in external:
                raise AnalysisUnavailable("missing_input", f"输入 {original.input_net} 缺少已确认的上游连接或有依据的外部电压范围；当前提取模型信息不足，不能据此断言全部原图均未包含", scope="input")
            if cfg.strict and not upstream:
                supplied = next((entry for entry in extraction.external_inputs if entry.get("block_id") == block.id), None)
                reference = supplied.get("reference") if supplied else extraction.input_reference
                source_valid = bool(reference) if cfg.condition_sources is None else supplied is not None and verified_condition(
                    supplied.get("source"), {"nominal": supplied.get("nominal"), "tolerance": supplied.get("tolerance")})
                trial = _trial_note(supplied.get("source"), {"nominal": supplied.get("nominal"), "tolerance": supplied.get("tolerance")}) \
                    if cfg.allow_reference and supplied else ""
                if not source_valid and not trial:
                    raise AnalysisUnavailable("unverified_parameters", f"模块 {block.id} 的外部电源范围缺少原图、项目或验证依据", scope="input")
                if trial and not source_valid:
                    cfg.reference_notes.append(trial)
            if cfg.strict and cfg.condition_sources is not None and block.topology in {"buck_adj", "ldo_fixed", "charge_pump_inverter"}:
                source = cfg.condition_sources.get("temperature")
                values = {"tempMin": cfg.temp_min, "tempMax": cfg.temp_max}
                explicit = {"temp_min", "temp_max"}.issubset(cfg.explicit_parameters)
                trial = _trial_note(source, values) if cfg.allow_reference and explicit else ""
                if not explicit or not verified_condition(source, values) and not trial:
                    raise AnalysisUnavailable("unverified_parameters", "分析温度范围及其来源尚未确认",
                                              scope="project", parameter_keys=["temp_min", "temp_max", "temperature_source"])
                if trial:
                    cfg.reference_notes.append(trial)
            tp_results = analyze_block(block, ctx)
        except (AnalysisUnavailable, KeyError) as error:
            code = error.code if isinstance(error, AnalysisUnavailable) else "missing_parameters"
            reason = str(error) if isinstance(error, AnalysisUnavailable) else f"器件参数缺少字段: {error.args[0]}"
            results.issues.append(AnalysisIssue(
                block_id=block.id, source_id=original.source_id, code=code,
                reason=reason, input_net=original.input_net,
                test_points=[tp.id for tp in original.test_points], upstream_block_id=upstream,
                scope=error.scope if isinstance(error, AnalysisUnavailable) else "component",
                component_ref=error.component_ref if isinstance(error, AnalysisUnavailable) else "",
                parameter_keys=error.parameter_keys if isinstance(error, AnalysisUnavailable) else [str(error.args[0])],
                parameter_diagnostics=error.parameter_diagnostics if isinstance(error, AnalysisUnavailable) else [],
                severity=error.severity if isinstance(error, AnalysisUnavailable) else "unassessed",
            ))
            results[block.id] = []
            ctx.rails.pop(block.output_net, None)
            continue
        tps = {tp.id: tp for tp in original.test_points}
        for result in tp_results:
            result.assumptions = list(dict.fromkeys([*ctx.input_range(block.input_net).assumptions, *cfg.reference_notes]))
            if result.assumptions:
                result.quality = "reference"
            result.net = tps[result.tp_id].net
            if joint:
                result.source_id = tps[result.tp_id].source_id or original.source_id
                result.block_id = block.id
            if block.id in parents:
                result.contributors.append(f"上游级联: {parents[block.id]} → {block.id}")
        results[block.id] = tp_results
    return results
