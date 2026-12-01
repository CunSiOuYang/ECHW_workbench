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
    source_names = {s["id"]: s.get("name", s["file"]) for s in extraction.sources}
    if extraction.sources:
        w("- 联合图纸:" + ", ".join(f"{s['id']} ({source_names[s['id']]}; {s['file']})"
                                for s in extraction.sources))
        w("\n## 跨图连接核对\n")
        for link in extraction.connections:
            w(f"- {link['id']} [{link['status']}]: "
              f"{link['from']['block_id']} / {link['from']['net']} → "
              f"{link['to']['block_id']} / {link['to']['net']}; "
              f"{link['kind']}: {link['evidence']}")
    w(f"- 分析温度范围:{cfg.temp_min}°C ~ {cfg.temp_max}°C(ΔT={cfg.delta_t:.0f}°C)")
    w(f"- 电阻模型:初始 ±{cfg.r_tol * 100:.2f}% / "
      f"TCR {cfg.r_tcr_ppm:.0f}ppm/°C / 老化 ±{cfg.r_aging * 100:.2f}%")
    if extraction.vin_nom:
        w(f"- 系统输入:{extraction.vin_nom}V ±{extraction.vin_tol * 100:.0f}%")
    w("- 合成方法:EVA(极端值)+ RSS(均方根)\n")
    if extraction.analysis_note:
        w("\n## 提取说明与分析边界\n")
        w(extraction.analysis_note)

    block_map = {b.id: b for b in extraction.blocks}
    ideal_outputs = getattr(results, "ideal_outputs", {})
    if ideal_outputs:
        w("\n## 理想直通试算（非正式 WCCA 结果）")
        for output in ideal_outputs.values():
            w(f"- {output['net']}：{output['min_v']:g}～{output['max_v']:g} V")
            for note in output["assumptions"]:
                w(f"  - {note}")
    rail_outputs = getattr(results, "rail_outputs", {})
    if rail_outputs:
        w("\n## 固定隔离 DC/DC 模块稳态输出（非测试点）")
        for bid, output in rail_outputs.items():
            w(f"- {block_map[bid].name} / {output['net']}：{output['min_v']:g}～{output['max_v']:g} V")
            for note in output["assumptions"]:
                w(f"  - {note}")
    all_warnings: list[str] = []
    issues = getattr(results, "issues", [])
    unavailable = {issue.block_id for issue in issues if issue.scope != "test_point"}
    if issues:
        w("\n## 缺项与不可计算项\n")
        w("本报告为不完整分析：仅信息充分且不依赖缺项的支路提供数值；以下项目未生成电压结果，不能视为通过。")
        w("缺项依据是当前提取模型或器件参数库，不自动代表已核查所有原图且图中没有。")
        for issue in issues:
            if not issue.block_id:
                w(f"- 本次图纸 [{issue.code}]；{issue.reason}")
                continue
            block = block_map.get(issue.block_id)
            source = source_names.get(issue.source_id, issue.source_id)
            w(f"- {issue.block_id} ({block.name if block else '直通试算阶段'}) [{issue.code}]；原图: {source}；"
              f"受影响 TP: {', '.join(issue.test_points) or '无 TP，影响下游供电'}；{issue.reason}")

    for bid, tp_results in results.items():
        if bid in unavailable:
            continue
        block = block_map[bid]
        w(f"\n## 模块 {bid}:{block.name}\n")
        if extraction.sources:
            w(f"- 所在原图: {block.source_id} ({source_names[block.source_id]})")
            for r in tp_results:
                for note in r.assumptions:
                    w(f"- {r.tp_id} 试算条件：{note}")
                w(f"- TP 来源: {r.tp_id} → {r.source_id} ({source_names[r.source_id]}; 模块 {bid})")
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
