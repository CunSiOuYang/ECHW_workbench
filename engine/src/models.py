"""数据结构定义:原理图提取结果 与 WCCA 计算结果。"""
from __future__ import annotations

import json
import math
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
    fixed_dc_dc: dict | None = None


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
    ideal_pass_trial: dict | None = None
    operating_input_limits: list[dict] = field(default_factory=list)

    # ---------- 序列化 ----------
    def save(self, path: str | Path) -> None:
        Path(path).write_text(
            json.dumps(asdict(self), ensure_ascii=False, indent=2), encoding="utf-8"
        )

    @staticmethod
    def load(path: str | Path) -> "Extraction":
        return Extraction.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))

    @staticmethod
    def from_dict(data: dict) -> "Extraction":
        blocks = []
        for entry in data.get("blocks", []):
            b = dict(entry)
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
            ideal_pass_trial=data.get("ideal_pass_trial"),
            operating_input_limits=data.get("operating_input_limits", []),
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
    scope: str = "component"
    component_ref: str = ""
    parameter_keys: list[str] = field(default_factory=list)
    parameter_diagnostics: list[dict] = field(default_factory=list)
    severity: str = "unassessed"


class AnalysisResults(dict[str, list["TPResult"]]):
    def __init__(self):
        super().__init__()
        self.issues: list[AnalysisIssue] = []
        self.supply_graph: dict = {}
        self.ideal_outputs: dict = {}
        self.rail_outputs: dict = {}


class AnalysisUnavailable(ValueError):
    def __init__(self, code: str, reason: str, *, scope: str = "component",
                 component_ref: str = "", parameter_keys: list[str] | None = None,
                 parameter_diagnostics: list[dict] | None = None, severity: str = "unassessed"):
        super().__init__(reason)
        self.code = code
        self.scope = scope
        self.component_ref = component_ref
        self.parameter_keys = list(parameter_keys or [])
        self.parameter_diagnostics = list(parameter_diagnostics or [])
        self.severity = severity


def verified_source(source: dict | None) -> bool:
    if not isinstance(source, dict) or not source.get("reference") or source.get("verified") is False:
        return False
    if source.get("confidence") in {"assumed", "typical", "estimated", "unverified"} or source.get("limit_type") == "typical":
        return False
    if source.get("kind") == "manual":
        return source.get("verified") is True
    return source.get("kind") in {"schematic", "bom", "datasheet", "project"}


def verified_condition(source: dict | None, values: dict) -> bool:
    if not verified_source(source) or source.get("verified") is not True or not isinstance(source.get("values"), dict):
        return False
    for key, value in values.items():
        saved = source["values"].get(key)
        if any(isinstance(item, bool) or not isinstance(item, (int, float)) or not math.isfinite(item)
               for item in [saved, value]) or saved != value:
            return False
    return True


def local_pdf_evidence(source: dict, part: str, key: str | None) -> bool:
    digest = source.get("document_sha256")
    page, quote = source.get("page"), source.get("quote")
    return (source.get("kind") == "datasheet" and source.get("verified") is True and
            source.get("limit_type") == "guaranteed" and
            isinstance(digest, str) and len(digest) == 64 and all(char in "0123456789abcdef" for char in digest) and
            type(page) is int and page > 0 and isinstance(quote, str) and bool(quote.strip()) and
            (key is None or key == source.get("parameter_key")) and bool(part.strip()) and
            str(source.get("matched_part", "")).strip().upper() == part.strip().upper())


def source_validation_issues(source: dict | None, part: str, temp_min: float, temp_max: float,
                            load_a: float | None = None, input_rail=None,
                            requires_load: bool = False, requires_input: bool = False, *,
                            key: str | None = None) -> list[dict]:
    if not isinstance(source, dict):
        return [{"code": "source_missing", "message": "未记录该数值的资料来源"}]
    issues = []
    if not source.get("reference"):
        issues.append({"code": "reference_missing", "message": "未记录资料名称或引用位置"})
    if source.get("verified") is False or source.get("kind") == "manual" and source.get("verified") is not True:
        issues.append({"code": "confirmation_missing", "message": "该数值的来源尚未确认"})
    if source.get("kind") not in {"manual", "schematic", "bom", "datasheet", "project"}:
        issues.append({"code": "source_unverified", "message": "来源仍是候选、假设或未识别的来源类型"})
    if source.get("confidence") in {"assumed", "typical", "estimated", "unverified"} or source.get("limit_type") == "typical":
        issues.append({"code": "not_guaranteed", "message": "资料中的数值为典型值、估计值或未核实值，不是已确认保证值"})
    origin = source.get("origin")
    if origin not in {"online", "review", "local_pdf"}:
        return issues
    if origin == "local_pdf" and not local_pdf_evidence(source, part, key):
        issues.append({"code": "local_evidence_invalid", "message": "本地规格书缺少可追溯页码、对应字段或确认的型号和保证原文"})
    if source.get("limit_type") != "guaranteed":
        issues.append({"code": "guarantee_missing", "message": "所记录资料未提供已核实的保证值"})
    if source.get("condition_scope") != ("project_conditions" if origin == "review" else "full_operating_range"):
        issues.append({"code": "envelope_unverified", "message": "资料尚未核实为覆盖当前全部工况的保证规格"})
    if str(source.get("matched_part", "")).strip().upper() != part.strip().upper():
        issues.append({"code": "part_mismatch", "message": "资料对应型号与当前器件型号不一致",
                       "actual": part, "documented": source.get("matched_part", "")})
    finite = lambda value: isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    minimum, maximum = source.get("temp_min"), source.get("temp_max")
    if not all(finite(value) for value in [minimum, maximum, temp_min, temp_max]) or not minimum <= temp_min <= temp_max <= maximum:
        issues.append({"code": "temperature_uncovered", "message": "资料未覆盖当前分析温度范围",
                       "actual": [temp_min, temp_max], "documented": [minimum, maximum], "unit": "C"})
    if requires_load or origin == "local_pdf" and "load_min_a" in source:
        low, high = source.get("load_min_a"), source.get("load_max_a")
        if not all(finite(value) for value in [low, high, load_a]) or not low <= load_a <= high:
            issues.append({"code": "load_uncovered", "message": "资料未覆盖当前负载电流",
                           "actual": load_a, "documented": [low, high], "unit": "A"})
    if requires_input:
        low, high = source.get("vin_min_v"), source.get("vin_max_v")
        if input_rail is None or not all(finite(value) for value in [low, high, input_rail.v_min, input_rail.v_max]) or not low <= input_rail.v_min <= input_rail.v_max <= high:
            issues.append({"code": "input_uncovered", "message": "资料未覆盖当前输入电压范围",
                           "actual": [input_rail.v_min, input_rail.v_max] if input_rail else None,
                           "documented": [low, high], "unit": "V"})
    return issues


def source_covers_conditions(source: dict | None, part: str, temp_min: float, temp_max: float,
                             load_a: float | None = None, input_rail=None,
                             requires_load: bool = False, requires_input: bool = False, *,
                             key: str | None = None) -> bool:
    return not source_validation_issues(source, part, temp_min, temp_max, load_a, input_rail, requires_load, requires_input, key=key)


def reference_source_reason(source: dict | None, part: str, key: str,
                            load_a: float | None = None, input_rail=None) -> str:
    if not isinstance(source, dict):
        return ""
    if source.get("origin") == "user-edit" and source.get("kind") == "proposal":
        return "工程师调整值未经资料验证，仅作参考估算"
    if (source.get("origin") != "online" or source.get("official") is not True or
            str(source.get("matched_part", "")).strip().upper() != part.strip().upper() or
            source.get("kind") != "datasheet" or source.get("limit_type") not in {"typical", "guaranteed"} or
            not str(source.get("url", "")).startswith("https://") or
            not all(source.get(field) for field in ["reference", "revision", "page", "quote"])):
        return ""
    finite = lambda value: isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    maximum_load = source.get("load_max_a")
    if finite(maximum_load) and finite(load_a) and load_a > maximum_load:
        return ""
    if input_rail is not None and key != "dropout_max_v":
        low, high = source.get("vin_min_v"), source.get("vin_max_v")
        if finite(low) and input_rail.v_min < low or finite(high) and input_rail.v_max > high:
            return ""
    method = "使用资料中的典型值" if source.get("limit_type") == "typical" else "使用资料中特定测试条件的数值"
    if key == "dropout_max_v" and finite(maximum_load) and finite(load_a) and load_a < maximum_load:
        method += f"，以 {maximum_load:g} A 测试点压差作较小负载 {load_a:g} A 的保守参考"
    return method + "；未获得本次完整工况保证，不作为验证通过结论"


def parameter_unavailable(component: Component, key: str, value, temp_min: float, temp_max: float,
                          load_a: float | None = None, input_rail=None,
                          requires_load: bool = False, requires_input: bool = False,
                          source: dict | None = None) -> AnalysisUnavailable:
    checks = []
    name = "实际直流电阻" if key == "dcr_ohm" else key
    if value is None:
        state = "value_missing"
        reason = f"器件 {component.ref} 的 {name} 尚未填写数值"
    elif isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        state = "value_invalid"
        reason = f"器件 {component.ref} 的 {name} 不是有效的有限数值"
    else:
        checks = source_validation_issues(source, component.part, temp_min, temp_max,
                                          load_a, input_rail, requires_load, requires_input, key=key)
        applicability = {"part_mismatch", "temperature_uncovered", "load_uncovered", "input_uncovered"}
        state = "source_inapplicable" if any(check["code"] in applicability for check in checks) else "source_unverified"
        reason = f"器件 {component.ref} 的 {name} 已填写 {value}，" + ("资料适用性待核对" if state == "source_inapplicable" else "来源待核实")
    diagnostic = {"key": key, "state": state, "value": value if state != "value_invalid" else None,
                  "source": source, "checks": checks, "conditions": {"temp_min": temp_min, "temp_max": temp_max,
                  "load_a": load_a, "input_min_v": input_rail.v_min if input_rail else None,
                  "input_max_v": input_rail.v_max if input_rail else None}}
    return AnalysisUnavailable("missing_parameters" if state == "value_missing" else "invalid_parameters" if state == "value_invalid" else "unverified_parameters",
        reason, component_ref=component.ref, parameter_keys=[key], parameter_diagnostics=[diagnostic])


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
    quality: str = "supported"
    assumptions: list[str] = field(default_factory=list)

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
    assumptions: list[str] = field(default_factory=list)
