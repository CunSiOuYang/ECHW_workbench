"""电路 WCCA Agent 入口。

用法:
  python main.py analyze --json samples/example_extraction.json  # 只跑 WCCA(不需要 API)
  python main.py extract --image 原理图.png --out extraction.json # 视觉识别(需要 API)
  python main.py run --image 原理图.png                           # 完整流水线(需要 API)

WCCA 参数可在命令行覆盖,如:
  python main.py analyze --json ... --temp-min -55 --temp-max 125 --r-tol 0.005
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

# 嵌入式 Python(._pth 模式)sys.path 不含脚本目录,手动补上引擎根
sys.path.insert(0, str(Path(__file__).resolve().parent))

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

from src.config import get_settings
from src.joint import resolve_supply, supply_graph
from src.models import Extraction
from src.report import render
from src.wcca_engine import run as wcca_run


def _apply_overrides(cfg, args) -> None:
    cfg.allow_reference = getattr(args, "qualified", False)
    cfg.strict = getattr(args, "strict", False) or cfg.allow_reference
    cfg.parameter_reference = getattr(args, "parameter_reference", "") or ""
    condition_sources = getattr(args, "condition_sources", None)
    if condition_sources is not None:
        cfg.condition_sources = json.loads(condition_sources)
        if not isinstance(cfg.condition_sources, dict):
            raise ValueError("Condition sources must be an object")
    for arg_name, attr in [("temp_min", "temp_min"), ("temp_max", "temp_max"),
                           ("r_tol", "r_tol"), ("tcr", "r_tcr_ppm"),
                           ("aging", "r_aging"), ("load", "load_current_a")]:
        val = getattr(args, arg_name, None)
        if val is not None:
            setattr(cfg, attr, val)
            cfg.explicit_parameters.add(attr)


def _write_results_json(report_path: str, results: dict, model: dict | None = None, settings: dict | None = None) -> str:
    """在报告旁输出机器可读 .wcca.json,供 Electron 叠加视图消费
    (TP 电压范围 / 误差来源 / 警告)。"""
    p = Path(report_path).with_suffix(".json")
    payload = {bid: [asdict(r) for r in tp_list] for bid, tp_list in results.items()}
    issues = getattr(results, "issues", [])
    payload["_issues"] = [asdict(issue) for issue in issues]
    ideal_outputs = getattr(results, "ideal_outputs", {})
    if ideal_outputs:
        payload["_ideal_outputs"] = ideal_outputs
    rail_outputs = getattr(results, "rail_outputs", {})
    if rail_outputs:
        payload["_rail_outputs"] = rail_outputs
    payload["_analysis_status"] = "partial" if ideal_outputs else "unavailable" if not (rail_outputs or any(results.values())) else "partial" if issues else "complete"
    payload["_supply_graph"] = getattr(results, "supply_graph", None)
    if model is not None:
        payload["_model"] = model
    if settings is not None:
        payload["_settings"] = settings
    p.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return str(p)


def cmd_analyze(args) -> None:
    settings = get_settings()
    _apply_overrides(settings.wcca, args)
    extraction = Extraction.load(args.json)
    results = wcca_run(extraction, settings.wcca, allow_partial_branches=args.partial_branches)
    out = args.out or str(Path(args.json).parent / "wcca.md")
    model = json.loads(Path(args.json).read_text(encoding="utf-8"))
    _write_results_json(out, results, model, {
        "mode": "automatic" if settings.wcca.allow_reference else "strict" if settings.wcca.strict else "exploratory",
        "temp_min": settings.wcca.temp_min, "temp_max": settings.wcca.temp_max,
        "r_tol": settings.wcca.r_tol, "tcr_ppm": settings.wcca.r_tcr_ppm,
        "aging": settings.wcca.r_aging, "load_current_a": settings.wcca.load_current_a,
        "reference": settings.wcca.parameter_reference,
        "explicit": sorted(settings.wcca.explicit_parameters),
        "condition_sources": settings.wcca.condition_sources,
    })
    if getattr(args, "results_only", False):
        print(json.dumps({"result": "complete", "mode": "automatic" if settings.wcca.allow_reference else "strict" if settings.wcca.strict else "exploratory",
                          "issues": len(results.issues)}, ensure_ascii=False))
        return
    report = render(extraction, results, settings.wcca)
    Path(out).write_text(report, encoding="utf-8")
    print(report)
    print(f"报告已保存: {out}")


def cmd_supply_graph(_args) -> None:
    extraction = Extraction.from_dict(json.load(sys.stdin.buffer))
    inputs, _ = resolve_supply(extraction, allow_unresolved=True)
    print(json.dumps(supply_graph(inputs), ensure_ascii=False))


def cmd_extract(args) -> None:
    from src.vision_extract import extract_from_image

    settings = get_settings()
    data = extract_from_image(settings, args.image)
    out = args.out or str(Path(args.image).with_suffix(".extraction.json"))
    Path(out).write_text(
        __import__("json").dumps(data, ensure_ascii=False, indent=2),
        encoding="utf-8")
    print(f"提取结果已保存: {out}(请人工核对后再用于 analyze)")


def cmd_run(args) -> None:
    from src.vision_extract import extract_from_image

    settings = get_settings()
    _apply_overrides(settings.wcca, args)
    data = extract_from_image(settings, args.image)
    extraction = Extraction.load(
        _save_temp(data, args.image))
    results = wcca_run(extraction, settings.wcca)
    report = render(extraction, results, settings.wcca)
    out = args.out or str(Path(args.image).with_suffix(".wcca.md"))
    Path(out).write_text(report, encoding="utf-8")
    _write_results_json(out, results)
    print(report)
    print(f"报告已保存: {out}")


def _save_temp(data: dict, image: str) -> str:
    path = str(Path(image).with_suffix(".extraction.json"))
    Path(path).write_text(
        __import__("json").dumps(data, ensure_ascii=False, indent=2),
        encoding="utf-8")
    print(f"提取结果已保存: {path}")
    return path


def main() -> None:
    parser = argparse.ArgumentParser(description="电路 WCCA Agent")
    sub = parser.add_subparsers(dest="cmd", required=True)

    def add_wcca_args(p):
        p.add_argument("--temp-min", type=float)
        p.add_argument("--temp-max", type=float)
        p.add_argument("--r-tol", type=float, help="电阻初始误差,如 0.01")
        p.add_argument("--tcr", type=float, help="电阻 TCR,ppm/°C")
        p.add_argument("--aging", type=float, help="电阻老化,如 0.001")
        p.add_argument("--load", type=float, help="负载电流(A)")
        p.add_argument("--strict", action="store_true", help="拒绝缺少来源的器件估值")
        p.add_argument("--qualified", action="store_true", help="有据结果优先，已引用资料的参考估算单独标注")
        p.add_argument("--parameter-reference", default="", help="工况与批量参数的项目依据")
        p.add_argument("--condition-sources", help="JSON encoded scoped condition sources")
        p.add_argument("--results-only", action="store_true", help="只保存本轮计算数据，不生成正式报告")
        p.add_argument("--out")

    p_an = sub.add_parser("analyze", help="对已提取的 JSON 做 WCCA")
    p_an.add_argument("--json", required=True)
    p_an.add_argument("--partial-branches", action="store_true", help="只阻断供电关系待确认或冲突的支路，继续计算独立支路")
    add_wcca_args(p_an)
    p_an.set_defaults(fn=cmd_analyze)

    p_graph = sub.add_parser("supply-graph", help="从标准输入读取模型，只校验供电关系，不计算电压或写文件")
    p_graph.set_defaults(fn=cmd_supply_graph)

    p_ex = sub.add_parser("extract", help="视觉识别原理图 → JSON")
    p_ex.add_argument("--image", required=True)
    p_ex.add_argument("--out")
    p_ex.set_defaults(fn=cmd_extract)

    p_run = sub.add_parser("run", help="识别 + WCCA 完整流水线")
    p_run.add_argument("--image", required=True)
    add_wcca_args(p_run)
    p_run.set_defaults(fn=cmd_run)

    args = parser.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
