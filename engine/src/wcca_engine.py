"""WCCA 引擎:按电源树的级联顺序执行各模块的拓扑计算。

级联关系:上游模块的输出范围(RailRange)会作为下游模块的输入,
例如 Buck 输出的 6.3V 范围会传给电荷泵,LDO 的输入。
"""
from __future__ import annotations

import json
from pathlib import Path

from . import topologies as topo
from .config import WCCADefaults
from .models import CircuitBlock, Extraction, RailRange, TPResult

KB_PATH = Path(__file__).resolve().parent / "kb.json"


def load_kb() -> dict:
    return json.loads(KB_PATH.read_text(encoding="utf-8"))


def _has_role(block: CircuitBlock, role: str) -> bool:
    return any(c.role == role for c in block.components)


def analyze_block(block: CircuitBlock, ctx: topo.AnalysisContext) -> list[TPResult]:
    cfg = ctx.cfg
    load_a = block.load_current_a or cfg.load_current_a
    input_rail = ctx.input_range(block.input_net)

    # 输出网络上的 TP 走主拓扑;其余 TP 按附属元件(二极管/串阻)处理
    out_tps = [t for t in block.test_points if t.net == block.output_net]
    aux_tps = [t for t in block.test_points if t.net != block.output_net]

    results: list[TPResult] = []
    main: list[TPResult] = []

    if block.topology == "buck_adj":
        main = topo.buck_adj(block.components, out_tps, ctx, load_a)
    elif block.topology == "ldo_fixed":
        main = topo.ldo_fixed(block.components, out_tps, ctx, load_a, input_rail)
    elif block.topology == "charge_pump_inverter":
        main = topo.charge_pump_inverter(
            block.components, out_tps, ctx, load_a, input_rail
        )
    else:
        raise ValueError(
            f"模块 {block.id} 的拓扑 '{block.topology}' 未注册,"
            f"可用: buck_adj / ldo_fixed / charge_pump_inverter"
        )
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
            results.append(TPResult(
                tp_id=tp.id, net=tp.net, nominal=0,
                eva_min=0, eva_max=0, rss_min=0, rss_max=0,
                warnings=[f"TP {tp.id} 无法关联到计算模型,需人工处理"],
            ))

    # 注册输出电源网络,供下游级联
    if main:
        ctx.rails[block.output_net] = RailRange(
            net=block.output_net,
            nominal=main[0].nominal,
            v_min=main[0].eva_min,
            v_max=main[0].eva_max,
        )
    return results


def run(extraction: Extraction, cfg: WCCADefaults,
        kb: dict | None = None) -> dict[str, list[TPResult]]:
    ctx = topo.AnalysisContext(
        cfg=cfg,
        kb=kb or load_kb(),
        vin_nom=extraction.vin_nom,
        vin_tol=extraction.vin_tol,
    )
    return {b.id: analyze_block(b, ctx) for b in extraction.blocks}
