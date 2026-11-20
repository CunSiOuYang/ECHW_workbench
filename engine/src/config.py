"""全局配置:LLM API 接入(OpenAI 兼容协议)+ WCCA 默认参数。

所有 LLM 调用走 OpenAI 兼容接口,换服务商只需改 .env 里的
BASE_URL / API_KEY / MODEL,代码零改动。
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
# 交付布局中 .env 属用户配置,放 data/;开发期兼容 engine/ 同级
_DATA_ENV = ROOT.parent / "data" / ".env"


def _load_dotenv() -> None:
    """极简 .env 解析,避免额外依赖;已存在的环境变量优先。"""
    env_file = _DATA_ENV if _DATA_ENV.exists() else ROOT / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip())


@dataclass
class LLMConfig:
    base_url: str
    api_key: str
    model: str

    def client(self):
        from openai import OpenAI

        if not self.api_key or "填你的key" in self.api_key:
            raise RuntimeError(
                f"模型 {self.model} 的 API key 未配置,请编辑 {ROOT / '.env'}"
            )
        return OpenAI(base_url=self.base_url, api_key=self.api_key)


@dataclass
class WCCADefaults:
    """WCCA 全局默认参数,均可被命令行/提取JSON中的设置覆盖。"""

    temp_min: float = -40.0       # °C
    temp_max: float = 85.0        # °C
    ref_temp: float = 25.0        # 标称参考温度
    r_tol: float = 0.01           # 电阻初始误差 ±1%
    r_tcr_ppm: float = 100.0      # 电阻温度系数 ppm/°C
    r_aging: float = 0.001        # 电阻老化漂移 ±0.1%
    load_current_a: float = 0.02  # 默认负载电流(电荷泵/走线压降估算用)
    strict: bool = False
    allow_reference: bool = False
    reference_notes: list[str] = field(default_factory=list, repr=False)
    parameter_reference: str = ""
    explicit_parameters: set[str] = field(default_factory=set)
    condition_sources: dict | None = None

    @property
    def delta_t(self) -> float:
        """相对标称温度的最大偏移,用于温漂计算。"""
        return max(
            abs(self.temp_max - self.ref_temp), abs(self.temp_min - self.ref_temp)
        )


@dataclass
class Settings:
    vision: LLMConfig = field(init=False)
    text: LLMConfig = field(init=False)
    wcca: WCCADefaults = field(default_factory=WCCADefaults)

    def __post_init__(self) -> None:
        _load_dotenv()
        self.vision = LLMConfig(
            base_url=os.environ.get("VISION_BASE_URL", ""),
            api_key=os.environ.get("VISION_API_KEY", ""),
            model=os.environ.get("VISION_MODEL", ""),
        )
        self.text = LLMConfig(
            base_url=os.environ.get("TEXT_BASE_URL", ""),
            api_key=os.environ.get("TEXT_API_KEY", ""),
            model=os.environ.get("TEXT_MODEL", ""),
        )


def get_settings() -> Settings:
    return Settings()
