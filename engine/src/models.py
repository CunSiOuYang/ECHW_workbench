"""数据结构定义:原理图提取结果 与 WCCA 计算结果。"""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from pathlib import Path


# ---------- 原理图提取(视觉模型的输出,也是 WCCA 的输入) ----------

@dataclass
class Component:
    ref: str                    # 位号,如 R2 / U7
    part: str = ""              # 型号,如 LM2675M-ADJ(阻容件可为空)
    value: float | None = None  # 数值(欧姆/法拉/亨利),分立器件用
    role: str = ""              # 在拓扑中的角色,如 fb_top / fb_bottom / regulator
    bbox: list[float] | None = None  # 边界框 [x, y, w, h],供叠加显示用

    # 电阻专用可覆盖参数(不填则用全局默认)
    tol: float | None = None
    tcr_ppm: float | None = None
    aging: float | None = None
    source_id: str = ""
    locations: list[dict] = field(default_factory=list)
    parameters: dict = field(default_factory=dict)
    parameter_sources: dict = field(default_factory=dict)
    board_id: str = ""


@dataclass
class TestPoint:
    id: str                     # TP2
    net: str                    # +6.3V
    bbox: list[float] | None = None  # 边界框 [x, y, w, h],供叠加显示用
    source_id: str = ""
    locations: list[dict] = field(default_factory=list)


@dataclass
class CircuitBlock:
    id: str
    name: str
    topology: str = ""          # buck_adj / ldo_fixed / charge_pump_inverter / ...
    input_net: str = ""
    output_net: str = ""
    load_current_a: float | None = None
    components: list[Component] = field(default_factory=list)
    test_points: list[TestPoint] = field(default_factory=list)
    source_id: str = ""
    board_id: str = ""
    parameter_sources: dict = field(default_factory=dict)


@dataclass
class Extraction:
    """一整张原理图的结构化提取结果。"""

    source_image: str = ""
    vin_nom: float | None = None   # 系统输入电压标称值
    vin_tol: float = 0.10          # 系统输入电压容差,默认 ±10%
    blocks: list[CircuitBlock] = field(default_factory=list)
    schema_version: int = 1
    sources: list[dict] = field(default_factory=list)
    connections: list[dict] = field(default_factory=list)
    external_inputs: list[dict] = field(default_factory=list)
    analysis_note: str = ""
    input_reference: str = ""
    parameter_workflow: bool = False

    # ---------- 序列化 ----------
    def save(self, path: str | Path) -> None:
        Path(path).write_text(
            json.dumps(asdict(self), ensure_ascii=False, indent=2), encoding="utf-8"
        )

    @staticmethod
    def load(path: str | Path) -> "Extraction":
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        blocks = []
        for b in data.get("blocks", []):
            comps = [Component(**c) for c in b.pop("components", [])]
            tps = [TestPoint(**t) for t in b.pop("test_points", [])]
            blocks.append(CircuitBlock(**b, components=comps, test_points=tps))
        return Extraction(
            source_image=data.get("source_image", ""),
            vin_nom=data.get("vin_nom"),
            vin_tol=data.get("vin_tol", 0.10),
            blocks=blocks,
            schema_version=data.get("schema_version", 1),
            sources=data.get("sources", []),
            connections=data.get("connections", []),
            external_inputs=data.get("external_inputs", []),
            analysis_note=data.get("analysis_note", ""),
            input_reference=data.get("input_reference", ""),
            parameter_workflow=data.get("parameter_workflow", False),
        )


# ---------- WCCA 计算结果 ----------

@dataclass
class AnalysisIssue:
    block_id: str
    source_id: str
    code: str
    reason: str
    input_net: str
    test_points: list[str] = field(default_factory=list)
    upstream_block_id: str = ""


class AnalysisResults(dict[str, list["TPResult"]]):
    def __init__(self):
        super().__init__()
        self.issues: list[AnalysisIssue] = []


class AnalysisUnavailable(ValueError):
    def __init__(self, code: str, reason: str):
        super().__init__(reason)
        self.code = code


def verified_source(source: dict | None) -> bool:
    if not isinstance(source, dict) or not source.get("reference") or source.get("verified") is False:
        return False
    if source.get("confidence") in {"assumed", "typical", "estimated", "unverified"} or source.get("limit_type") == "typical":
        return False
    if source.get("kind") == "manual":
        return source.get("verified") is True
    return source.get("kind") in {"schematic", "bom", "datasheet", "project"}


@dataclass
class TPResult:
    tp_id: str
    net: str
    nominal: float
    eva_min: float
    eva_max: float
    rss_min: float
    rss_max: float
    unit: str = "V"
    contributors: list[str] = field(default_factory=list)  # 误差来源分解
    warnings: list[str] = field(default_factory=list)      # 如裕量不足
    source_id: str = ""
    block_id: str = ""

    @property
    def eva_err_pct(self) -> float:
        worst = max(abs(self.eva_max - self.nominal), abs(self.nominal - self.eva_min))
        return worst / abs(self.nominal) * 100 if self.nominal else 0.0


@dataclass
class RailRange:
    """某电源网络的电压范围,用于级联(下游模块的输入取自上游结果)。"""

    net: str
    nominal: float
    v_min: float
    v_max: float
