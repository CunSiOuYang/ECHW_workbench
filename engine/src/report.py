"""WCCA 报告生成(Markdown)。"""
from __future__ import annotations

from .config import WCCADefaults
from .models import CircuitBlock, Extraction, TPResult


def render(extraction: Extraction, results: dict[str, list[TPResult]],
           cfg: WCCADefaults) -> str:
    lines: list[str] = []
    w = lines.append

    w("# WCCA 最坏情况电路分析报告\n")
    w(f"- 输入图样:{extraction.source_image or '(未标注)'}")
    w(f"- 分析温度范围:{cfg.temp_min}°C ~ {cfg.temp_max}°C(ΔT={cfg.delta_t:.0f}°C)")
    w(f"- 电阻模型:初始 ±{cfg.r_tol * 100:.2f}% / "
      f"TCR {cfg.r_tcr_ppm:.0f}ppm/°C / 老化 ±{cfg.r_aging * 100:.2f}%")
    if extraction.vin_nom:
        w(f"- 系统输入:{extraction.vin_nom}V ±{extraction.vin_tol * 100:.0f}%")
    w("- 合成方法:EVA(极端值)+ RSS(均方根)\n")

    block_map = {b.id: b for b in extraction.blocks}
    all_warnings: list[str] = []

    for bid, tp_results in results.items():
        block = block_map[bid]
        w(f"\n## 模块 {bid}:{block.name}\n")
        w("| TP | 网络 | 标称(V) | EVA min(V) | EVA max(V) | EVA误差 | "
          "RSS min(V) | RSS max(V) |")
        w("|----|------|---------|-----------|-----------|---------|"
          "-----------|-----------|")
        for r in tp_results:
            w(f"| {r.tp_id} | {r.net} | {r.nominal:.3f} | {r.eva_min:.3f} | "
              f"{r.eva_max:.3f} | ±{r.eva_err_pct:.2f}% | "
              f"{r.rss_min:.3f} | {r.rss_max:.3f} |")
        for r in tp_results:
            if r.contributors:
                w(f"\n**{r.tp_id} 误差来源:**")
                for c in r.contributors:
                    w(f"- {c}")
            for warn in r.warnings:
                all_warnings.append(f"[{r.tp_id}] {warn}")
            if r.warnings:
                w(f"\n> ⚠️ " + ";".join(r.warnings))

    if all_warnings:
        w("\n## ⚠️ 风险项汇总\n")
        for warn in all_warnings:
            w(f"- {warn}")

    w("\n---\n*标注 assumed 的参数为工程估值,请按实际器件规格书核对后更新 kb.json。*")
    return "\n".join(lines) + "\n"
