"""视觉提取:整图自动识别 → 结构化 JSON(Extraction)。

流程:大图切块放大 → 视觉模型逐块识别 → 文本模型归并去重。
LLM 只做"翻译",不做任何数值计算。
"""
from __future__ import annotations

import base64
import io
import json
import re
from pathlib import Path

from .config import Settings

EXTRACT_PROMPT = """你是电路原理图识别助手。分析这张原理图(可能是整图的一个局部切块),提取电源相关电路信息。

严格只输出 JSON(不要 markdown 代码围栏),schema:
{
  "blocks": [
    {
      "id": "B1", "name": "功能描述",
      "topology": "buck_adj|ldo_fixed|charge_pump_inverter|unknown",
      "input_net": "+24V", "output_net": "+6.3V",
      "components": [
        {"ref": "U7", "part": "LM2675M-ADJ", "value": null, "role": "regulator", "bbox": [x, y, w, h]},
        {"ref": "R2", "part": "", "value": 4220, "role": "fb_top", "bbox": [x, y, w, h]}
      ],
      "test_points": [{"id": "TP2", "net": "+6.3V", "bbox": [x, y, w, h]}]
    }
  ],
  "vin": {"net": "+24V", "nominal": 24.0}
}

规则:
- topology 判定:可调 buck(有反馈分压电阻)= buck_adj;固定输出 LDO = ldo_fixed;电荷泵反相(如 ADM660)= charge_pump_inverter;判不出 = "unknown"
- role 取值:regulator / fb_top(反馈上分压电阻) / fb_bottom / input_diode / series_element(0Ω串阻或磁珠) / ""
- 电阻 value 单位为欧姆(4.99K → 4990)
- **bbox 是器件/测试点在图中的边界框**,格式 [x, y, width, height],单位是像素,基于你看到的切块图像
- 只提取图中明确可见的内容,禁止推测;看不清的在 value 填 null
- 本切块中没有电源电路时输出 {"blocks": []}"""

MERGE_PROMPT = """下面是对同一张原理图多个切块分别识别的 JSON 结果。请归并为一份:
- 合并相同模块(同一 regulator 位号即同一模块),器件/测试点按位号去重
- 冲突时保留信息更完整的
- 拓扑级联:模块 A 的 output_net 是模块 B 的 input_net 时,A 排在前面
- 系统输入电压取 vin 字段

严格只输出归并后的 JSON,schema 同输入。"""


def _tile_image(image_path: str, max_side: int = 1400,
                overlap: float = 0.15) -> list[dict]:
    """大图切成带重叠的块并放大,返回 [{data, x_offset, y_offset, scale}, ...]。
    小图直接返回原图(偏移为0,缩放为1)。"""
    from PIL import Image

    img = Image.open(image_path).convert("RGB")
    w, h = img.size
    if max(w, h) <= max_side:
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return [{"data": buf.getvalue(), "x_offset": 0, "y_offset": 0, "scale": 1.0}]

    cols = max(1, round(w / max_side))
    rows = max(1, round(h / max_side))
    tiles = []
    for r in range(rows):
        for c in range(cols):
            x0 = max(0, int(c * w / cols - w * overlap / cols))
            y0 = max(0, int(r * h / rows - h * overlap / rows))
            x1 = min(w, int((c + 1) * w / cols + w * overlap / cols))
            y1 = min(h, int((r + 1) * h / rows + h * overlap / rows))
            tile = img.crop((x0, y0, x1, y1))
            # 放大 2 倍,所以 scale = 0.5(切块坐标 → 原图坐标)
            tile_resized = tile.resize((tile.width * 2, tile.height * 2),
                                       Image.LANCZOS)
            buf = io.BytesIO()
            tile_resized.save(buf, format="PNG")
            tiles.append({
                "data": buf.getvalue(),
                "x_offset": x0,
                "y_offset": y0,
                "scale": 0.5  # 切块被放大2倍,坐标要除以2
            })
    return tiles


def _extract_json(text: str) -> dict:
    """从模型回复中提取 JSON(容忍围栏和前后杂文本)。"""
    m = re.search(r"\{.*\}", text, re.DOTALL)
    if not m:
        raise ValueError(f"模型回复中未找到 JSON:\n{text[:500]}")
    return json.loads(m.group(0))


def _vision_call(settings: Settings, tile_info: dict) -> dict:
    b64 = base64.b64encode(tile_info["data"]).decode()
    resp = settings.vision.client().chat.completions.create(
        model=settings.vision.model,
        messages=[{
            "role": "user",
            "content": [
                {"type": "text", "text": EXTRACT_PROMPT},
                {"type": "image_url",
                 "image_url": {"url": f"data:image/png;base64,{b64}"}},
            ],
        }],
        temperature=0,
    )
    result = _extract_json(resp.choices[0].message.content)
    # 把 bbox 从切块坐标系转换到原图坐标系
    result["_tile_info"] = tile_info
    return result


def _transform_bbox(obj: dict, tile_info: dict) -> None:
    """递归把 bbox 从切块坐标转换到原图坐标。"""
    if isinstance(obj, dict):
        if "bbox" in obj and isinstance(obj["bbox"], list) and len(obj["bbox"]) == 4:
            x, y, w, h = obj["bbox"]
            # 切块被放大2倍,先除以2回到切块原始尺寸,再加偏移
            obj["bbox"] = [
                x * tile_info["scale"] + tile_info["x_offset"],
                y * tile_info["scale"] + tile_info["y_offset"],
                w * tile_info["scale"],
                h * tile_info["scale"]
            ]
        for v in obj.values():
            _transform_bbox(v, tile_info)
    elif isinstance(obj, list):
        for item in obj:
            _transform_bbox(item, tile_info)


def _merge(settings: Settings, partials: list[dict]) -> dict:
    nonempty = [p for p in partials if p.get("blocks")]
    if not nonempty:
        raise RuntimeError("视觉模型未从图中识别出任何电源模块")

    # 先转换所有 bbox 到原图坐标系
    for p in nonempty:
        if "_tile_info" in p:
            _transform_bbox(p, p["_tile_info"])
            del p["_tile_info"]  # 删除临时字段

    if len(nonempty) == 1:
        return nonempty[0]
    resp = settings.text.client().chat.completions.create(
        model=settings.text.model,
        messages=[{"role": "user", "content":
                   MERGE_PROMPT + "\n\n" + json.dumps(nonempty, ensure_ascii=False)}],
        temperature=0,
    )
    return _extract_json(resp.choices[0].message.content)


def extract_from_image(settings: Settings, image_path: str) -> dict:
    tiles = _tile_image(image_path)
    print(f"图像切分为 {len(tiles)} 块,逐块识别中…")
    partials = [_vision_call(settings, t) for t in tiles]
    merged = _merge(settings, partials)
    merged["source_image"] = Path(image_path).name
    return merged
