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
        local = bool(source and source.get("origin") == "local_pdf")
        if (ctx.cfg.strict or local) and (value is None or not source_covers_conditions(source, component.part,
            ctx.cfg.temp_min, ctx.cfg.temp_max, load_a, input_rail, load_sensitive, component.role == "regulator", key=key)):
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


FIXED_ISOLATED_DC_DC = "isolated_dc_dc_fixed"
_FIXED_OUTPUT_KEYS = ("vout_min_v", "vout_max_v")
_FIXED_ENABLE = {"no_pin", "open", "input_return", "input_positive"}
_FIXED_OUTPUT_MODES = {"default", "select_low", "select_high"}
_ENVELOPE_BOUNDS = ("vin_min_v", "vin_max_v", "load_min_a", "load_max_a", "temp_min", "temp_max")


def _finite(value) -> bool:
    return type(value) in (int, float) and math.isfinite(value)


def isolated_dc_dc_fixed(components: list[Component], tps, ctx: AnalysisContext,
                         input_rail: RailRange, setup: dict | None, load_a: float | None,
                         temperature_verified: bool) -> list[TPResult]:
    regulator = _find(components, "regulator")
    if not isinstance(setup, dict) or setup.get("paired_ports") is not True:
        raise AnalysisUnavailable("isolated_ports_unconfirmed", "隔离 DC/DC 的输入或输出回流尚未成对确认",
                                  scope="model", component_ref=regulator.ref)
    part = regulator.part.strip().upper()
    if not part or str(setup.get("part", "")).strip().upper() != part:
        raise AnalysisUnavailable("isolated_part_unconfirmed", "器件型号与原图端口、控制证据尚未匹配",
                                  scope="model", component_ref=regulator.ref, parameter_keys=["part"])
    if setup.get("enable_wiring") not in _FIXED_ENABLE:
        raise AnalysisUnavailable("isolated_enable_unconfirmed", "ON/OFF 由外部电路驱动或接法未确认；不能保证本工况内开启",
                                  scope="model", component_ref=regulator.ref)
    if setup.get("output_mode") not in _FIXED_OUTPUT_MODES:
        raise AnalysisUnavailable("isolated_output_setting_unconfirmed", "未确认固定输出设置、默认调压及本地采样接法",
                                  scope="model", component_ref=regulator.ref)

    cfg = ctx.cfg
    values = regulator.parameters
    sources = regulator.parameter_sources

    def unavailable(key, message, *, code="envelope_unverified", state="source_unverified",
                    actual=None, documented=None, unit=""):
        error = parameter_unavailable(regulator, key, values.get(key), cfg.temp_min, cfg.temp_max,
                                      load_a, input_rail, True, True, source=sources.get(key))
        if values.get(key) is not None and _finite(values[key]):
            detail = error.parameter_diagnostics[0]
            detail["state"] = state
            detail["checks"] = [{"code": code, "message": message, "actual": actual, "documented": documented, "unit": unit}]
            error.args = (f"器件 {regulator.ref}：{message}",)
        return error

    for key in ("vout_nom", *_FIXED_OUTPUT_KEYS):
        value = values.get(key)
        if value is None or not _finite(value):
            raise parameter_unavailable(regulator, key, value, cfg.temp_min, cfg.temp_max,
                                        load_a, input_rail, source=sources.get(key))
    nominal, minimum, maximum = (values[key] for key in ("vout_nom", *_FIXED_OUTPUT_KEYS))
    if not 0 < minimum <= nominal <= maximum:
        raise AnalysisUnavailable("invalid_parameters", "固定 DC/DC 输出须满足 0 < 下限 ≤ 标称 ≤ 上限",
                                  component_ref=regulator.ref, parameter_keys=["vout_nom", *_FIXED_OUTPUT_KEYS])
    if not verified_source(sources.get("vout_nom")):
        raise unavailable("vout_nom", "输出标称值缺少原图、BOM 或规格书依据")
    nominal_source = sources["vout_nom"]
    if nominal_source.get("origin") == "online" and (
        nominal_source.get("official") is not True or nominal_source.get("spec_kind") != "nominal_rating" or
        str(nominal_source.get("matched_part", "")).strip().upper() != part or
        nominal_source.get("output_mode") != setup["output_mode"]
    ):
        raise unavailable("vout_nom", "标称值不是本型号和本图输出设置对应的原厂规格")

    for key in _FIXED_OUTPUT_KEYS:
        source = sources.get(key)
        if not (verified_source(source) and source.get("verified") is True and source.get("origin") == "online" and
                source.get("official") is True and source.get("limit_type") == "guaranteed" and
                source.get("spec_kind") == "fixed_output_envelope" and
                source.get("condition_scope") in {"full_operating_range", "bounded_operating_range"} and
                source.get("model_kind") == FIXED_ISOLATED_DC_DC and str(source.get("url", "")).startswith("https://") and
                type(source.get("page")) is int and source["page"] > 0 and
                all(isinstance(source.get(field), str) and source[field].strip() for field in ("revision", "quote")) and
                str(source.get("matched_part", "")).strip().upper() == part and
                source.get("temperature_basis") == "ambient" and
                all(_finite(source.get(field)) for field in _ENVELOPE_BOUNDS) and
                0 < source["vin_min_v"] <= source["vin_max_v"] and
                0 <= source["load_min_a"] <= source["load_max_a"] and
                -273.15 <= source["temp_min"] <= source["temp_max"]):
            raise unavailable(key, "需要同一精确料号、覆盖输入/负载/环境温度的原厂稳压输出保证限值；典型值、测试点或壳温限值不能代用")
        if source.get("enable_wiring") != setup["enable_wiring"] or source.get("output_mode") != setup["output_mode"]:
            raise unavailable(key, "原厂保证的开启接法或输出设定与本图不一致",
                              code="configuration_uncovered", state="source_inapplicable")
    lower, upper = (sources[key] for key in _FIXED_OUTPUT_KEYS)
    if any(lower.get(key) != upper.get(key) for key in ("url", "revision", "manufacturer", *_ENVELOPE_BOUNDS)):
        raise unavailable("vout_max_v", "输出上下限未引用同一份原厂资料的同一保证工况，不能拼接")
    if not (0 < input_rail.v_min <= input_rail.v_max and
            lower["vin_min_v"] - 1e-9 <= input_rail.v_min and input_rail.v_max <= lower["vin_max_v"] + 1e-9):
        raise unavailable("vout_min_v", "原厂稳压输出限值不覆盖本次完整输入范围",
                          code="input_uncovered", state="source_inapplicable",
                          actual=[input_rail.v_min, input_rail.v_max],
                          documented=[lower["vin_min_v"], lower["vin_max_v"]], unit="V")
    if not temperature_verified:
        raise AnalysisUnavailable("unverified_parameters", "固定隔离 DC/DC 需要有依据的实际环境温度范围",
                                  scope="project", parameter_keys=["temp_min", "temp_max", "temperature_source"])
    if not lower["temp_min"] <= cfg.temp_min <= cfg.temp_max <= lower["temp_max"]:
        raise unavailable("vout_min_v", "原厂稳压输出限值不覆盖本次环境温度范围",
                          code="temperature_uncovered", state="source_inapplicable",
                          actual=[cfg.temp_min, cfg.temp_max], documented=[lower["temp_min"], lower["temp_max"]], unit="C")
    if not _finite(load_a) or load_a < 0:
        raise AnalysisUnavailable("unverified_parameters", "固定隔离 DC/DC 需要有依据的模块实际负载",
                                  scope="module", component_ref=regulator.ref, parameter_keys=["load_current_a"])
    if not lower["load_min_a"] <= load_a <= lower["load_max_a"]:
        raise unavailable("vout_min_v", "原厂稳压输出限值不覆盖本次实际负载",
                          code="load_uncovered", state="source_inapplicable",
                          actual=load_a, documented=[lower["load_min_a"], lower["load_max_a"]], unit="A")

    if not cfg.strict:
        cfg.reference_notes.append("探索性分析；即使器件规格有保证，也不能作为正式最坏情况通过判定")
    contributors = ["原厂稳态直流输出上下限；不含启动瞬态、纹波或统计 RSS",
                    *dict.fromkeys([lower["reference"], upper["reference"]])]
    # There is no independent statistical error model for the vendor envelope.
    return [TPResult(tp_id=tp.id, net=tp.net, nominal=nominal, eva_min=minimum, eva_max=maximum,
                     rss_min=minimum, rss_max=maximum, contributors=contributors.copy()) for tp in tps]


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
