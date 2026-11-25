"""拓扑注册表:每种电源拓扑对应一个确定性的 WCCA 计算函数。

Agent 中 LLM 的职责是"把图纸翻译成 (topology, params)",
这里的每个函数是纯数学计算,不含任何 LLM 调用,保证结果可复现、可审计。
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field

from .config import WCCADefaults
from .models import AnalysisUnavailable, Component, RailRange, TPResult, verified_source, source_covers_conditions, parameter_unavailable, reference_source_reason
from .resistor import resistor_extremes


@dataclass
class AnalysisContext:
    cfg: WCCADefaults
    kb: dict                       # 器件参数知识库(kb.json)
    rails: dict[str, RailRange] = field(default_factory=dict)  # 已算出的电源网络
    vin_nom: float | None = None
    vin_tol: float = 0.10

    def rail_of(self, net: str) -> RailRange | None:
        return self.rails.get(net)

    def input_range(self, net: str) -> RailRange:
        """取某输入网络的电压范围:优先用上游已计算结果,否则按输入容差估计。"""
        r = self.rail_of(net)
        if r:
            return r
        nom = abs(self.vin_nom or 0.0) or 1.0
        sign = -1.0 if net.strip().startswith("-") else 1.0
        nom *= sign
        return RailRange(net, nom, nom * (1 - self.vin_tol), nom * (1 + self.vin_tol))


def _kb_entry(ctx: AnalysisContext, component: Component, required: tuple[str, ...],
              load_a: float | None = None, input_rail: RailRange | None = None) -> dict:
    entry = None
    for key, entry in ctx.kb.items():
        if key.startswith("_"):
            continue
        exact = component.part.strip().upper() in [key.strip().upper(),
            *[str(alias).strip().upper() for alias in entry.get("aliases", [])]]
        if exact or not ctx.cfg.strict and key.upper() in component.part.upper():
            break
    else:
        entry = None
    if entry is None and not all(component.parameters.get(key) is not None for key in required):
        missing = next(key for key in required if component.parameters.get(key) is None)
        raise parameter_unavailable(component, missing, None, ctx.cfg.temp_min, ctx.cfg.temp_max, load_a, input_rail)
    result = dict(entry or {})
    result["confidence"] = dict(result.get("confidence", {}))
    for key in required:
        overridden = component.parameters.get(key) is not None
        value = component.parameters[key] if overridden else result.get(key)
        source = component.parameter_sources.get(key) if overridden else result.get("sources", {}).get(key)
        load_sensitive = key in {"acc_total", "dropout_max_v", "rout_min_ohm", "rout_max_ohm", "vf_min", "vf_max"}
        if ctx.cfg.strict and (value is None or not source_covers_conditions(source, component.part,
            ctx.cfg.temp_min, ctx.cfg.temp_max, load_a, input_rail, load_sensitive, component.role == "regulator")):
            reference = reference_source_reason(source, component.part, key, load_a, input_rail) if ctx.cfg.allow_reference and value is not None else ""
            if not reference:
                raise parameter_unavailable(component, key, value, ctx.cfg.temp_min, ctx.cfg.temp_max,
                                            load_a, input_rail, load_sensitive, component.role == "regulator", source=source)
            ctx.cfg.reference_notes.append(f"{component.ref} / {key}: {reference}")
        if value is not None:
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
                raise AnalysisUnavailable("invalid_parameters", f"器件 {component.ref} 的 {key} 必须是有限数值",
                                          component_ref=component.ref, parameter_keys=[key])
            if key not in {"vout_nom", "vf_min", "vf_max"} and value < 0:
                raise AnalysisUnavailable("invalid_parameters", f"器件 {component.ref} 的 {key} 不得为负数",
                                          component_ref=component.ref, parameter_keys=[key])
            if key in {"vref_nom", "vref_min", "vref_max"} and value <= 0 or key == "vout_nom" and value == 0:
                raise AnalysisUnavailable("invalid_parameters", f"器件 {component.ref} 的 {key} 范围无效",
                                          component_ref=component.ref, parameter_keys=[key])
            result[key] = value
            if overridden:
                result["confidence"][key] = source.get("kind", "verified") if verified_source(source) else "assumed"
    if any(key.startswith("vref_") and component.parameters.get(key) is not None for key in required):
        result["confidence"]["vref"] = "verified_inputs" if all(verified_source(
            component.parameter_sources.get(key) if component.parameters.get(key) is not None
            else result.get("sources", {}).get(key)) for key in required if key.startswith("vref_")) else "assumed"
    for low, high in [("vref_min", "vref_max"), ("rout_min_ohm", "rout_max_ohm"), ("vf_min", "vf_max")]:
        if low in result and high in result and result[low] > result[high]:
            raise AnalysisUnavailable("invalid_parameters", f"器件 {component.ref} 的上下限顺序无效",
                                      component_ref=component.ref, parameter_keys=[low, high])
    if "acc_total" in result and not 0 <= result["acc_total"] < 1:
        raise AnalysisUnavailable("invalid_parameters", f"器件 {component.ref} 的精度范围无效",
                                  component_ref=component.ref, parameter_keys=["acc_total"])
    return result


def _find(block_components: list[Component], role: str) -> Component:
    for c in block_components:
        if c.role == role:
            if c.parameters.get("fitted") is False:
                raise AnalysisUnavailable("not_fitted", f"必需器件 {c.ref} 标为不装，当前拓扑不完整",
                                          component_ref=c.ref, parameter_keys=["fitted"])
            return c
    raise AnalysisUnavailable("missing_parameters", f"拓扑缺少角色为 '{role}' 的器件", scope="model")


def _fmt_pct(x: float) -> str:
    return f"±{x * 100:.3f}%"


# ---------- 1. 可调 Buck(LM2675-ADJ 类):Vout = Vref × (1 + Rtop/Rbot) ----------

def buck_adj(components: list[Component], tps, ctx: AnalysisContext,
             load_a: float, input_rail: RailRange | None = None) -> list[TPResult]:
    ic = _kb_entry(ctx, _find(components, "regulator"), ("vref_nom", "vref_min", "vref_max", "ifb_max_a"), load_a, input_rail)
    r_top = resistor_extremes(_find(components, "fb_top"), ctx.cfg)
    r_bot = resistor_extremes(_find(components, "fb_bottom"), ctx.cfg)
    ifb = ic.get("ifb_max_a", 0.0)

    vref_nom = ic["vref_nom"]
    k_nom = r_top.nominal / r_bot.nominal
    v_nom = vref_nom * (1 + k_nom)

    # EVA:所有参数同时取最不利组合;FB 偏置电流在 Rtop 上产生附加误差
    v_max = ic["vref_max"] * (1 + r_top.r_max / r_bot.r_min) + ifb * r_top.r_max
    v_min = ic["vref_min"] * (1 + r_top.r_min / r_bot.r_max) - ifb * r_top.r_min

    # RSS:按灵敏度加权合成  dV/V = dVref/Vref + (k/(1+k))·(dRt/Rt - dRb/Rb)
    rel_vref = (ic["vref_max"] - vref_nom) / vref_nom
    w = k_nom / (1 + k_nom)
    rel_ifb = ifb * r_top.nominal / v_nom if v_nom else 0.0
    rel_rss = math.sqrt(rel_vref**2 + (w * r_top.rel_rss) ** 2
                        + (w * r_bot.rel_rss) ** 2 + rel_ifb**2)

    contributors = [
        f"Vref 基准容差 {_fmt_pct(rel_vref)}(来源:{ic.get('confidence', {}).get('vref', 'datasheet')})",
        f"反馈上电阻偏差 {_fmt_pct(r_top.rel_rss)}(权重 {w:.3f})",
        f"反馈下电阻偏差 {_fmt_pct(r_bot.rel_rss)}(权重 {w:.3f})",
        f"FB 偏置电流影响 {_fmt_pct(rel_ifb)}",
    ]
    results = []
    for tp in tps:
        results.append(TPResult(
            tp_id=tp.id, net=tp.net, nominal=round(v_nom, 4),
            eva_min=round(v_min, 4), eva_max=round(v_max, 4),
            rss_min=round(v_nom * (1 - rel_rss), 4),
            rss_max=round(v_nom * (1 + rel_rss), 4),
            contributors=contributors,
        ))
    return results


# ---------- 2. 固定输出 LDO(MIC5209 / LM2990 类):精度全包络 ----------

def ldo_fixed(components: list[Component], tps, ctx: AnalysisContext,
              load_a: float, input_rail: RailRange) -> list[TPResult]:
    ic = _kb_entry(ctx, _find(components, "regulator"), ("vout_nom", "acc_total", "dropout_max_v"), load_a, input_rail)
    v_nom = ic["vout_nom"]
    acc = ic["acc_total"]

    v_min = v_nom * (1 - acc)
    v_max = v_nom * (1 + acc)
    # 负压 LDO:数值 min/max 要按绝对值展开后排序
    lo, hi = min(v_min, v_max), max(v_min, v_max)

    # 压差裕量检查:最不利输入下仍须满足 |Vin| - |Vout| >= 压差
    # 注意负压轨:幅度最小的那端才是裕量最紧的
    warnings = []
    dropout = ic.get("dropout_max_v")
    if dropout is not None:
        worst_mag = min(abs(input_rail.v_min), abs(input_rail.v_max))
        headroom = worst_mag - abs(v_nom)
        if headroom < dropout:
            warnings.append(
                f"压差裕量不足:输入幅度最低 |{worst_mag:.3f}V|,"
                f"裕量 {headroom:.3f}V < 压差 {dropout}V,输出可能跌落"
            )
    results = []
    for tp in tps:
        results.append(TPResult(
            tp_id=tp.id, net=tp.net, nominal=round(v_nom, 4),
            eva_min=round(lo, 4), eva_max=round(hi, 4),
            rss_min=round(lo, 4), rss_max=round(hi, 4),  # 单项误差时 RSS=EVA
            contributors=[f"输出总精度 {_fmt_pct(acc)}(含线性/负载/温度,来源:"
                          f"{ic.get('confidence', {}).get('acc_total', 'datasheet')})"],
            warnings=list(warnings),
        ))
    return results


# ---------- 3. 电荷泵反相(ADM660 类):Vout ≈ -(Vin - I·Rout) ----------

def charge_pump_inverter(components: list[Component], tps, ctx: AnalysisContext,
                         load_a: float, input_rail: RailRange) -> list[TPResult]:
    ic = _kb_entry(ctx, _find(components, "regulator"), ("rout_min_ohm", "rout_max_ohm"), load_a, input_rail)
    rout_max = ic.get("rout_max_ohm", 0.0)
    rout_min = ic.get("rout_min_ohm", 0.0)

    vin = input_rail
    mag_nom = abs(vin.nominal) - load_a * (rout_min + rout_max) / 2
    mag_min = abs(vin.v_min) - load_a * rout_max   # 输入最低 + 内阻最高 → 输出幅度最小
    mag_max = abs(vin.v_max) - load_a * rout_min
    if mag_min < 0:
        mag_min = 0.0

    results = []
    for tp in tps:
        results.append(TPResult(
            tp_id=tp.id, net=tp.net, nominal=round(-mag_nom, 4),
            eva_min=round(-mag_max, 4), eva_max=round(-mag_min, 4),
            rss_min=round(-mag_max, 4), rss_max=round(-mag_min, 4),
            contributors=[
                f"输入电压范围 {vin.v_min:.3f}V ~ {vin.v_max:.3f}V(级联自上游)",
                f"电荷泵内阻 {rout_min}~{rout_max}Ω × 负载 {load_a}A"
                f"(来源:{ic.get('confidence', {}).get('rout_max_ohm', 'assumed')})",
            ],
        ))
    return results


# ---------- 4. 输入防反二极管(MURS120 类):Vtp = Vin - Vf ----------

def diode_drop(components: list[Component], tps, ctx: AnalysisContext,
               load_a: float, input_rail: RailRange) -> list[TPResult]:
    d = _kb_entry(ctx, _find(components, "input_diode"), ("vf_min", "vf_max"), load_a, input_rail)
    vf_min, vf_max = d.get("vf_min", 0.3), d.get("vf_max", 0.9)
    vf_nom = (vf_min + vf_max) / 2
    results = []
    for tp in tps:
        results.append(TPResult(
            tp_id=tp.id, net=tp.net,
            nominal=round(input_rail.nominal - vf_nom, 4),
            eva_min=round(input_rail.v_min - vf_max, 4),
            eva_max=round(input_rail.v_max - vf_min, 4),
            rss_min=round(input_rail.v_min - vf_max, 4),
            rss_max=round(input_rail.v_max - vf_min, 4),
            contributors=[f"Vf 范围 {vf_min}~{vf_max}V"
                          f"(来源:{d.get('confidence', {}).get('vf_max', 'assumed')})"],
        ))
    return results


# ---------- 5. 0Ω 串阻/磁珠(TP 前后压降) ----------

def series_zero_ohm(components: list[Component], tps, ctx: AnalysisContext,
                    load_a: float, upstream: TPResult) -> list[TPResult]:
    r = _find(components, "series_element")
    if ctx.cfg.strict and (r.parameters.get("dcr_ohm") is None or not source_covers_conditions(
            r.parameter_sources.get("dcr_ohm"), r.part, ctx.cfg.temp_min, ctx.cfg.temp_max, load_a, requires_load=True)):
        reference = reference_source_reason(r.parameter_sources.get("dcr_ohm"), r.part, "dcr_ohm", load_a) if ctx.cfg.allow_reference and r.parameters.get("dcr_ohm") is not None else ""
        if not reference:
            raise parameter_unavailable(r, "dcr_ohm", r.parameters.get("dcr_ohm"), ctx.cfg.temp_min, ctx.cfg.temp_max,
                            load_a, requires_load=True, source=r.parameter_sources.get("dcr_ohm"))
        ctx.cfg.reference_notes.append(f"{r.ref} / dcr_ohm: {reference}")
    r_actual = r.parameters.get("dcr_ohm", r.value if r.value else 0.05)
    if not isinstance(r_actual, (int, float)) or not math.isfinite(r_actual) or r_actual < 0:
        raise AnalysisUnavailable("invalid_parameters", f"串联器件 {r.ref} 的实际电阻无效",
                      component_ref=r.ref, parameter_keys=["dcr_ohm"])
    drop = load_a * r_actual
    results = []
    for tp in tps:
        results.append(TPResult(
            tp_id=tp.id, net=tp.net,
            nominal=round(upstream.nominal - drop, 4),
            eva_min=round(upstream.eva_min - drop, 4),
            eva_max=round(upstream.eva_max, 4),
            rss_min=round(upstream.rss_min - drop, 4),
            rss_max=round(upstream.rss_max, 4),
            contributors=[f"串阻 {r.ref} 压降 {drop * 1000:.2f}mV @ {load_a}A"],
        ))
    return results
