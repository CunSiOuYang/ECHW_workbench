"""电阻最坏情况模型:初始误差 + 温漂(TCR) + 老化。

EVA(极端值):各项偏差同向叠加取乘积极值
RSS(统计):各项独立偏差按均方根合成
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from .config import WCCADefaults
from .models import AnalysisUnavailable, Component, source_covers_conditions, verified_condition, parameter_unavailable, reference_source_reason


@dataclass
class ResistorExtremes:
    nominal: float
    r_min: float          # EVA 最小值
    r_max: float          # EVA 最大值
    rel_rss: float        # RSS 相对偏差(σ)
    shifts: dict[str, float]  # 各误差源的相对偏移量,用于报告分解


def resistor_extremes(comp: Component, cfg: WCCADefaults) -> ResistorExtremes:
    if comp.value is None:
        raise parameter_unavailable(comp, "value", comp.value, cfg.temp_min, cfg.temp_max)
    if cfg.strict:
        for key, fallback in [("value", None), ("tol", "r_tol"), ("tcr_ppm", "r_tcr_ppm"), ("aging", "r_aging")]:
            value = getattr(comp, key)
            rule = {"tol": "rTol", "tcr_ppm": "tcr", "aging": "aging"}.get(key)
            has_rule = bool(cfg.parameter_reference) if cfg.condition_sources is None else bool(rule) and verified_condition(
                cfg.condition_sources.get("resistors"), {rule: getattr(cfg, fallback)} if fallback else {})
            if value is None and fallback and fallback in cfg.explicit_parameters and has_rule:
                continue
            if value is None or not source_covers_conditions(comp.parameter_sources.get(key), comp.part, cfg.temp_min, cfg.temp_max):
                reference = reference_source_reason(comp.parameter_sources.get(key), comp.part, key) if cfg.allow_reference and value is not None else ""
                if not reference:
                    raise parameter_unavailable(comp, key, value, cfg.temp_min, cfg.temp_max, source=comp.parameter_sources.get(key))
                cfg.reference_notes.append(f"{comp.ref} / {key}: {reference}")
        if cfg.condition_sources is None and not cfg.parameter_reference:
            raise AnalysisUnavailable("unverified_parameters", "分析温度工况缺少项目依据",
                                      scope="project", parameter_keys=["temp_min", "temp_max", "parameter_reference"])
    tol = comp.tol if comp.tol is not None else cfg.r_tol
    tcr = comp.tcr_ppm if comp.tcr_ppm is not None else cfg.r_tcr_ppm
    aging = comp.aging if comp.aging is not None else cfg.r_aging
    if not all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
               for value in [comp.value, tol, tcr, aging]) or comp.value <= 0 or not 0 <= tol < 1 or tcr < 0 or not 0 <= aging < 1:
        raise AnalysisUnavailable("invalid_parameters", f"电阻 {comp.ref} 参数范围无效", component_ref=comp.ref)

    temp_shift = tcr * cfg.delta_t / 1e6  # ppm → 相对值
    shifts = {"初始误差": tol, "温漂": temp_shift, "老化": aging}

    r = comp.value
    r_max = r * (1 + tol) * (1 + temp_shift) * (1 + aging)
    r_min = r * (1 - tol) * (1 - temp_shift) * (1 - aging)

    rel_rss = math.sqrt(tol**2 + temp_shift**2 + aging**2)
    return ResistorExtremes(
        nominal=r, r_min=r_min, r_max=r_max, rel_rss=rel_rss, shifts=shifts
    )
