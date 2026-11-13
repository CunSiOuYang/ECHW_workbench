"""电阻最坏情况模型:初始误差 + 温漂(TCR) + 老化。

EVA(极端值):各项偏差同向叠加取乘积极值
RSS(统计):各项独立偏差按均方根合成
"""
from __future__ import annotations

import math
from dataclasses import dataclass

from .config import WCCADefaults
from .models import AnalysisUnavailable, Component, verified_source


@dataclass
class ResistorExtremes:
    nominal: float
    r_min: float          # EVA 最小值
    r_max: float          # EVA 最大值
    rel_rss: float        # RSS 相对偏差(σ)
    shifts: dict[str, float]  # 各误差源的相对偏移量,用于报告分解


def resistor_extremes(comp: Component, cfg: WCCADefaults) -> ResistorExtremes:
    if comp.value is None:
        raise AnalysisUnavailable("missing_parameters", f"电阻 {comp.ref} 缺少阻值")
    if cfg.strict:
        for key, fallback in [("value", None), ("tol", "r_tol"), ("tcr_ppm", "r_tcr_ppm"), ("aging", "r_aging")]:
            value = getattr(comp, key)
            if value is None and fallback and fallback in cfg.explicit_parameters and cfg.parameter_reference:
                continue
            if value is None or not verified_source(comp.parameter_sources.get(key)):
                raise AnalysisUnavailable("unverified_parameters", f"电阻 {comp.ref} 的 {key} 缺少有依据的参数；不使用经验默认值")
        if not cfg.parameter_reference:
            raise AnalysisUnavailable("unverified_parameters", "分析温度工况缺少项目依据")
    tol = comp.tol if comp.tol is not None else cfg.r_tol
    tcr = comp.tcr_ppm if comp.tcr_ppm is not None else cfg.r_tcr_ppm
    aging = comp.aging if comp.aging is not None else cfg.r_aging
    if not all(math.isfinite(value) for value in [comp.value, tol, tcr, aging]) or comp.value <= 0 or not 0 <= tol < 1 or tcr < 0 or not 0 <= aging < 1:
        raise AnalysisUnavailable("invalid_parameters", f"电阻 {comp.ref} 参数范围无效")

    temp_shift = tcr * cfg.delta_t / 1e6  # ppm → 相对值
    shifts = {"初始误差": tol, "温漂": temp_shift, "老化": aging}

    r = comp.value
    r_max = r * (1 + tol) * (1 + temp_shift) * (1 + aging)
    r_min = r * (1 - tol) * (1 - temp_shift) * (1 - aging)

    rel_rss = math.sqrt(tol**2 + temp_shift**2 + aging**2)
    return ResistorExtremes(
        nominal=r, r_min=r_min, r_max=r_max, rel_rss=rel_rss, shifts=shifts
    )
