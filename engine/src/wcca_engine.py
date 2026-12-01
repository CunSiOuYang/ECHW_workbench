"""WCCA 引擎:按电源树的级联顺序执行各模块的拓扑计算。

级联关系:上游模块的输出范围(RailRange)会作为下游模块的输入,
例如 Buck 输出的 6.3V 范围会传给电荷泵,LDO 的输入。
"""
from __future__ import annotations

import json
import math
from dataclasses import replace
from pathlib import Path

from . import topologies as topo
from .config import WCCADefaults
from .joint import prepare_power_tree, supply_graph
from .models import (AnalysisIssue, AnalysisResults, AnalysisUnavailable, CircuitBlock, Extraction, RailRange,
                     TPResult, TestPoint, local_pdf_evidence, verified_source, verified_condition)

KB_PATH = Path(__file__).resolve().parent / "kb.json"
_IDEAL_PASS = {
    "input_protection_filter": "假定二极管保持正向导通，忽略正向压降和正、回流绕组的直流压降",
    "output_emi_filter": "假定供电及回流路径导通，忽略正、回流绕组的直流压降",
}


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
    if block.topology == topo.FIXED_ISOLATED_DC_DC and block.load_current_a is not None:
        return None
    if "load_current_a" in cfg.explicit_parameters and (bool(cfg.parameter_reference) if cfg.condition_sources is None
            else verified_condition(cfg.condition_sources.get("load"), {"load": cfg.load_current_a})):
        return cfg.load_current_a
    return None


def _check_output_rating(block: CircuitBlock, cfg: WCCADefaults) -> None:
    if block.topology not in {"buck_adj", "ldo_fixed", "charge_pump_inverter", topo.FIXED_ISOLATED_DC_DC}:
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
                (source.get("origin") != "local_pdf" or source.get("condition_scope") == "rating_only" and
                 local_pdf_evidence(source, component.part, "iout_max_a")) and
                (block.load_current_a is not None or "load_current_a" in cfg.explicit_parameters) and load_a > rating):
            raise AnalysisUnavailable("output_current_rating_exceeded",
                f"项目负载 {load_a:g} A 超过 {component.ref} 资料标明的输出电流额定 {rating:g} A；不提供该支路的稳压输出范围",
                scope="module", component_ref=component.ref, parameter_keys=["load_current_a", "iout_max_a"],
                severity="risk", parameter_diagnostics=[{"key": "iout_max_a", "value": rating,
                    "state": "operating_limit", "source": source, "checks": [{
                        "code": "load_exceeds_rating", "message": "实际负载超过器件额定输出能力",
                        "actual": load_a, "documented": rating, "unit": "A"}]}])


def analyze_block(block: CircuitBlock, ctx: topo.AnalysisContext) -> tuple[list[TPResult], list[tuple[TestPoint, AnalysisUnavailable | KeyError]]]:
    cfg = ctx.cfg
    isolated = block.topology == topo.FIXED_ISOLATED_DC_DC
    load_a = block.load_current_a if block.load_current_a is not None else cfg.load_current_a
    if isinstance(load_a, bool) or not isinstance(load_a, (int, float)) or not math.isfinite(load_a) or load_a < 0:
        raise AnalysisUnavailable("invalid_parameters", f"模块 {block.id} 的负载电流必须是非负有限数值",
                                  scope="module", parameter_keys=["load_current_a"])
    online_load = (cfg.condition_sources is not None or cfg.allow_reference) and any(source and source.get("origin") == "online"
        for component in block.components for source in component.parameter_sources.values())
    local_load = any(source and source.get("origin") == "local_pdf" and "load_min_a" in source
                     for component in block.components for source in component.parameter_sources.values())
    if not isolated and (local_load or cfg.strict and (block.topology == "charge_pump_inverter" or _has_role(block, "series_element") or online_load)):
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
    elif isolated:
        explicit_temperature = {"temp_min", "temp_max"}.issubset(cfg.explicit_parameters)
        temperature_verified = explicit_temperature and (bool(cfg.parameter_reference) if cfg.condition_sources is None else
            verified_condition(cfg.condition_sources.get("temperature"), {"tempMin": cfg.temp_min, "tempMax": cfg.temp_max}))
        main = topo.isolated_dc_dc_fixed(block.components, out_tps, ctx, input_rail,
                                         block.fixed_dc_dc, _sourced_load(block, cfg), temperature_verified)
    else:
        raise AnalysisUnavailable("unsupported_model",
            f"模块 {block.id} 的拓扑 '{block.topology}' 未注册,"
            f"可用: buck_adj / ldo_fixed / charge_pump_inverter / {topo.FIXED_ISOLATED_DC_DC}", scope="model"
        )
    def record_assumptions(points: list[TPResult]) -> list[str]:
        notes = list(dict.fromkeys([*input_rail.assumptions, *cfg.reference_notes]))
        for point in points:
            point.assumptions = notes.copy()
            if notes:
                point.quality = "reference"
        return notes

    assumptions = record_assumptions(main)
    if main:
        ctx.rails[block.output_net] = RailRange(
            net=block.output_net,
            nominal=main[0].nominal,
            v_min=main[0].eva_min,
            v_max=main[0].eva_max,
            assumptions=assumptions,
        )
    results = [] if synthetic_output else main.copy()
    failed: list[tuple[TestPoint, AnalysisUnavailable | KeyError]] = []
    primary_notes = len(cfg.reference_notes)
    for tp in aux_tps:
        try:
            if _has_role(block, "input_diode"):
                output = topo.diode_drop(block.components, [tp], ctx, load_a, input_rail)
            elif _has_role(block, "series_element") and main:
                output = topo.series_zero_ohm(block.components, [tp], ctx, load_a, main[0])
            else:
                raise AnalysisUnavailable("unsupported_test_point", f"TP {tp.id} 没有关联到适用的计算模型")
            record_assumptions(output)
            results.extend(output)
        except (AnalysisUnavailable, KeyError) as error:
            failed.append((tp, error))
        finally:
            del cfg.reference_notes[primary_notes:]
    return results, failed


def _issue(block: CircuitBlock, upstream: str, error: AnalysisUnavailable | KeyError,
           point: TestPoint | None = None) -> AnalysisIssue:
    known = isinstance(error, AnalysisUnavailable)
    return AnalysisIssue(
        block_id=block.id, source_id=(point.source_id if point else "") or block.source_id,
        code=error.code if known else "missing_parameters",
        reason=str(error) if known else f"器件参数缺少字段: {error.args[0]}",
        input_net=block.input_net, upstream_block_id=upstream,
        test_points=[point.id] if point else [tp.id for tp in block.test_points],
        scope="test_point" if point else error.scope if known else "component",
        component_ref=error.component_ref if known else "",
        parameter_keys=error.parameter_keys if known else [str(error.args[0])],
        parameter_diagnostics=error.parameter_diagnostics if known else [],
        severity=error.severity if known else "unassessed",
    )


def _trial_note(source: dict | None, values: dict) -> str:
    if not isinstance(source, dict) or source.get("kind") != "proposal" or source.get("origin") != "assessment-trial":
        return ""
    reference = source.get("reference")
    if (not isinstance(reference, str) or not reference.startswith("首轮试算：") or source.get("values") != values):
        return ""
    return reference


def _activate_ideal_pass(extraction: Extraction, cfg: WCCADefaults):
    plan = extraction.ideal_pass_trial
    if plan is None or not extraction.parameter_workflow or cfg.strict and not cfg.allow_reference:
        return extraction, frozenset(), ()
    if not isinstance(plan, dict) or not all(isinstance(plan.get(key), list) for key in ("stages", "links", "inputs")):
        raise ValueError("理想直通试算配置格式无效")
    blocks = {block.id: block for block in extraction.blocks}
    added: dict[str, CircuitBlock] = {}
    for entry in plan["stages"]:
        if not isinstance(entry, dict) or not all(isinstance(entry.get(key), str) and entry[key].strip()
                                                   for key in ("id", "name", "source_id", "topology", "input_net", "output_net")):
            raise ValueError("理想直通试算缺少原图阶段或端点")
        bid = entry["id"]
        if bid.startswith("_") or bid in blocks or bid in added or entry["topology"] not in _IDEAL_PASS or \
                entry["input_net"].strip().casefold() == entry["output_net"].strip().casefold():
            raise ValueError(f"阶段 {bid} 不能用作理想直通试算")
        added[bid] = CircuitBlock(**{key: entry[key] for key in
            ("id", "name", "topology", "source_id", "input_net", "output_net")}, board_id=entry.get("board_id") or "")
    members = {**blocks, **added}
    links: set[tuple[str, str]] = set()
    for link in plan["links"]:
        if not isinstance(link, dict) or not all(isinstance(link.get(key), str) and link[key].strip() for key in ("from", "to")) or \
                not any(isinstance(link.get(key), str) and link[key].strip() for key in ("reference_net", "return_evidence")):
            raise ValueError("理想直通的下游连接缺少已核对的参考端")
        fr, to = link["from"], link["to"]
        if fr not in members or to not in members or fr == to or not (fr in added or to in added):
            raise ValueError("理想直通的连接端点无效")
        a, b = members[fr], members[to]
        if a.source_id != b.source_id or (a.board_id or "") != (b.board_id or "") or a.output_net != b.input_net:
            raise ValueError("理想直通不能用未验证的跨图或同名网络来供电")
        links.add((fr, to))
    for entry in plan["inputs"]:
        if not isinstance(entry, dict) or not isinstance(entry.get("block_id"), str) or entry["block_id"] not in added:
            raise ValueError("理想直通试算的入口不属于已选择的阶段")
    requested = replace(extraction, blocks=[*extraction.blocks, *added.values()],
                        external_inputs=[*extraction.external_inputs, *plan["inputs"]])
    return requested, frozenset(added), tuple(sorted(links))


def run(extraction: Extraction, cfg: WCCADefaults,
        kb: dict | None = None, *, allow_partial_branches: bool = False) -> AnalysisResults:
    if not all(math.isfinite(value) for value in [cfg.temp_min, cfg.temp_max, cfg.ref_temp]) or cfg.temp_min > cfg.temp_max:
        raise ValueError("分析温度范围无效")
    extraction, ideal_ids, ideal_links = _activate_ideal_pass(extraction, cfg)
    ctx = topo.AnalysisContext(
        cfg=cfg,
        kb=kb or load_kb(),
        vin_nom=extraction.vin_nom,
        vin_tol=extraction.vin_tol,
    )
    joint = bool(extraction.sources) or extraction.schema_version != 1
    blocks, external, parents, inputs = prepare_power_tree(
        extraction, allow_missing_inputs=True, allow_unresolved=cfg.allow_reference,
        allow_partial_branches=allow_partial_branches, trial_ids=ideal_ids, trial_links=ideal_links)
    ctx.rails.update({rail.net: rail for rail in external.values()})
    originals = {b.id: b for b in extraction.blocks}
    limits: dict[str, tuple[float, float, str]] = {}
    if not isinstance(extraction.operating_input_limits, list):
        raise ValueError("已核对的器件输入工作范围记录无效")
    for item in extraction.operating_input_limits:
        if not isinstance(item, dict):
            raise ValueError("已核对的器件输入工作范围记录无效")
        bid, low, high, reference = (item.get(key) for key in ("block_id", "min_v", "max_v", "reference"))
        if not isinstance(bid, str) or bid not in originals or bid in limits or bid in ideal_ids or \
                not isinstance(reference, str) or not reference.strip() or \
                any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in (low, high)) or low > high:
            raise ValueError("已核对的器件输入工作范围记录无效")
        limits[bid] = (low, high, reference)
    results = AnalysisResults()
    if not blocks:
        results.issues.append(AnalysisIssue(
            block_id="", source_id="", code="no_supported_power_blocks",
            reason="本次识别未找到引擎支持的电源模块，不能据此断定原图没有电源电路。",
            input_net="", scope="model",
        ))
    for block in blocks:
        cfg.reference_notes.clear()
        original = originals[block.id]
        upstream = parents.get(block.id, "")
        if upstream:
            inputs[block.id].blocked = block.input_net not in ctx.rails
        try:
            _check_output_rating(block, cfg)
            if inputs[block.id].status == "pending":
                raise AnalysisUnavailable("unconfirmed_connection", "跨页供电关系待确认；该支路及其下游暂不计算", scope="input")
            if inputs[block.id].status in {"conflict", "cycle"}:
                state = inputs[block.id].status
                reason = "输入供电来源有冲突" if state == "conflict" else "供电关系存在环路"
                raise AnalysisUnavailable(f"supply_{state}", f"{reason}；该支路及其下游暂不计算", scope="input")
            if inputs[block.id].blocked:
                raise AnalysisUnavailable("upstream_unavailable", f"上游模块 {upstream} 无有效输出，当前模块及其下游无法计算", scope="upstream")
            if not upstream and block.id not in external:
                raise AnalysisUnavailable("missing_input", f"输入 {original.input_net} 缺少已确认的上游连接或有依据的外部电压范围；当前提取模型信息不足，不能据此断言全部原图均未包含", scope="input")
            if (cfg.strict or block.topology == topo.FIXED_ISOLATED_DC_DC) and not upstream:
                supplied = next((entry for entry in extraction.external_inputs if entry.get("block_id") == block.id), None)
                reference = supplied.get("reference") if supplied else extraction.input_reference
                source_valid = bool(reference) if cfg.condition_sources is None else supplied is not None and verified_condition(
                    supplied.get("source"), {"nominal": supplied.get("nominal"), "tolerance": supplied.get("tolerance")})
                trial = _trial_note(supplied.get("source"), {"nominal": supplied.get("nominal"), "tolerance": supplied.get("tolerance")}) \
                    if (cfg.allow_reference or not cfg.strict) and supplied else ""
                if not source_valid and not trial:
                    raise AnalysisUnavailable("unverified_parameters", f"模块 {block.id} 的外部电源范围缺少原图、项目或验证依据", scope="input")
                if trial and not source_valid:
                    cfg.reference_notes.append(trial)
            if block.id in limits:
                rail = ctx.input_range(block.input_net)
                low, high, reference = limits[block.id]
                if rail.v_min < low - 1e-9 or rail.v_max > high + 1e-9:
                    trial_range = not cfg.strict or bool(rail.assumptions or cfg.reference_notes)
                    raise AnalysisUnavailable("operating_input_range_exceeded",
                        f"{'试算' if trial_range else ''}输入 {rail.v_min:g}～{rail.v_max:g} V 超出器件工作范围 "
                        f"{low:g}～{high:g} V（{reference}）；不提供整段稳压输出",
                        scope="input", severity="unassessed" if trial_range else "risk")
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
            if block.id in ideal_ids:
                rail = ctx.input_range(block.input_net)
                if block.topology == "input_protection_filter" and rail.v_min <= 0:
                    raise AnalysisUnavailable("ideal_pass_polarity", "输入范围未保持正向，不能按串联二极管导通试算", scope="input")
                note = f"理想直通试算：{original.name}；仅稳态，{_IDEAL_PASS[block.topology]}；不用于最坏情况通过判定"
                assumptions = list(dict.fromkeys([*rail.assumptions, *cfg.reference_notes, note]))
                ctx.rails[block.output_net] = RailRange(block.output_net, rail.nominal, rail.v_min, rail.v_max, assumptions)
                results.ideal_outputs[block.id] = {
                    "net": original.output_net, "source_id": original.source_id,
                    "nominal": rail.nominal, "min_v": rail.v_min, "max_v": rail.v_max, "assumptions": assumptions,
                }
                continue
            tp_results, failed_points = analyze_block(block, ctx)
            if block.topology == topo.FIXED_ISOLATED_DC_DC:
                rail = ctx.rails[block.output_net]
                results.rail_outputs[block.id] = {
                    "net": original.output_net, "source_id": original.source_id,
                    "nominal": rail.nominal, "min_v": rail.v_min, "max_v": rail.v_max,
                    "assumptions": rail.assumptions,
                }
        except (AnalysisUnavailable, KeyError) as error:
            results.issues.append(_issue(original, upstream, error))
            results[block.id] = []
            ctx.rails.pop(block.output_net, None)
            continue
        tps = {tp.id: tp for tp in original.test_points}
        results.issues.extend(_issue(original, upstream, error, tps[point.id]) for point, error in failed_points)
        for result in tp_results:
            result.net = tps[result.tp_id].net
            if joint:
                result.source_id = tps[result.tp_id].source_id or original.source_id
                result.block_id = block.id
            if block.id in parents:
                result.contributors.append(f"上游级联: {parents[block.id]} → {block.id}")
        results[block.id] = tp_results
    results.supply_graph = supply_graph(inputs)
    return results
