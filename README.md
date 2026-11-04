# 电路 WCCA Agent(渐进式 v1)

输入电源原理图截图,自动识别功能模块,对每个 TP(测试点)做最坏情况电路分析(WCCA),
输出各 TP 电压的标称值 / EVA(极端值)/ RSS(均方根)误差范围及风险项。

## 架构

```
原理图图片 ──► 视觉识别(LLM, 切块放大) ──► extraction.json(可人工核对)
                                              │
                                              ▼
                                    WCCA 引擎(纯 Python,确定性计算)
                                    ├─ 电阻模型:初始误差+温漂+老化
                                    ├─ 拓扑注册表:buck_adj / ldo_fixed /
                                    │   charge_pump_inverter / 二极管 / 0Ω串阻
                                    ├─ 器件知识库 kb.json(datasheet 参数)
                                    └─ 级联:上游输出范围 = 下游输入范围
                                              │
                                              ▼
                                        WCCA 报告(Markdown)
```

设计原则:**LLM 只负责"读图翻译",所有数值计算都是确定性代码**,结果可复现、可审计。

## 快速开始

源码运行环境:Windows、Node.js 20+、Python 3.10+。
交付软件使用随包嵌入式 Python;源码仓库不包含该运行时二进制。

```powershell
Set-Location .\app
npm ci
npm start
```

如需使用交付版 skill,先将嵌入式 Python 放到软件根目录的 `python\` 下,
确保 `python\python.exe` 存在。直接运行源码时 Electron 也支持系统 `python`,
或通过 `WCCA_PYTHON` 指定解释器路径。
将 [skill 模板](skill-dist/circuit-wcca-loop/SKILL.md) 中的 `%WCCA_HOME%`
替换为实际安装路径,安装到用户级 skill 目录。自动启动仍受 VS Code 登录、
工具审批和企业策略约束。

以下引擎命令均从仓库根目录执行。

### 1. 不做识别,直接体验 WCCA(无需 API key)

```powershell
python .\engine\main.py analyze --json .\engine\samples\example_extraction.json
```

该样例是合成的单路 LDO,不包含真实用户原理图或项目数据。
离线分析仅使用 Python 标准库。

### 2. 视觉识别(需要配置 .env)

```powershell
python -m pip install -r .\requirements.txt
Copy-Item .\.env.example .\data\.env
# 编辑 data\.env,仅在本机填写 API 配置
python .\engine\main.py extract --image 原理图.png
python .\engine\main.py analyze --json 原理图.extraction.json
python .\engine\main.py run --image 原理图.png
```

### 3. 自定义 WCCA 参数

```powershell
python .\engine\main.py analyze --json ... --temp-min -55 --temp-max 125 `
    --r-tol 0.005 --tcr 50 --aging 0.0005 --load 0.1
```

## 接入不同的 LLM API

所有 LLM 调用走 **OpenAI 兼容接口**,改 `.env` 即可换服务商:

| 服务商 | BASE_URL | 视觉模型示例 |
|--------|----------|-------------|
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-vl-max` |
| 智谱 | `https://open.bigmodel.cn/api/paas/v4` | `glm-4v` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o` |
| DeepSeek(文本) | `https://api.deepseek.com/v1` | `deepseek-chat` |

## 目录

- `engine/main.py` — CLI 入口(extract / analyze / run)
- `engine/src/config.py` — API 与 WCCA 默认参数
- `engine/src/models.py` — 数据结构(提取结果 / 计算结果)
- `engine/src/resistor.py` — 电阻最坏情况模型
- `engine/src/topologies.py` — 拓扑 WCCA 计算函数
- `engine/src/kb.json` — 器件参数基线(`assumed` 标注的需人工核对)
- `engine/src/vision_extract.py` — 图像切块 + 视觉识别 + 归并
- `engine/src/wcca_engine.py` — 级联分析引擎
- `engine/src/report.py` — Markdown 报告
- `engine/samples/example_extraction.json` — 可公开的合成输入
- `app/` — Electron 界面、PDF 导入、图纸柜和回归测试
- `data/components_db.json` — 通用器件知识库基线
- `skill-dist/` — 用户级 skill 分发模板

## 测试与仓库范围

```powershell
Set-Location .\app
npm test
```

界面测试在独立临时数据目录运行,使用合成图片,不会修改用户图纸库。
仓库不包含真实图纸/PDF、提取档案、报告、索引、密钥、本机 VS Code 权限配置、
下载的嵌入式 Python、`node_modules` 或诊断实验目录。这些本地文件不会因提交而删除。
PDF.js 的第三方许可保留在 [许可文件](app/vendor/LICENSE.pdfjs-dist.txt) 中。

## 免 API 模式:Copilot 人工回环

没有 API key 也能用视觉提取:Electron 里点「🤖 交给 Copilot 处理」,
图片和请求会放入 `data/copilot_inbox/`;用户级 skill 的监听器唤醒 Copilot 处理,
提取结果写入 `data/copilot_outbox/` 后 Electron 自动加载。协议见
[收件箱协议](data/copilot_inbox/README.md)。

### 桌面软件启动行为

- 每次启动先等待 Copilot 实际确认本次启动,确认完成前只显示连接日志。
- 确认后进入空白主界面:不自动加载历史图片、提取 JSON 或报告,不提供“继续上次”按钮。
- 已保存的工作台和图纸柜资料不会删除,需要时在“图纸柜”中手动打开。
- 正常初始化本地器件库,新任务返回结果后仍会自动显示;处理中保持主界面。
- 关闭软件同时停用监听并清除心跳,监听进程在下一轮检查退出(默认约 2 秒)。
  异常退出也会按进程身份停止;延迟通知不会把已关闭的软件或监听器重新拉起。
  档案与未处理请求保留,不会强杀已经开始的分析。
- 显式使用 `--demo` 参数时仍按指定文件演示,不属于普通启动。

### 图纸柜删除

- 工作台和图纸柜卡片均有“删除”按钮;点击不会打开图纸,而是弹出二次确认。
  默认选项是取消。“永久删除”不进入系统回收站,无法在软件中撤销。
- 仅删除所选位置的该套档案(原图副本、提取 JSON、报告及结果),同步更新索引。
  最初导入的图片/PDF、PDF 页缓存、其他页档案和共享知识库不删除。
- 删除当前打开的档案后,清空对应提取结果、报告和叠加视图,避免继续写入已删除路径。
  若另一位置还存有同指纹档案,只保留那份档案的索引。
- 待提取任务或引擎分析未完成时禁止删除;错误会明确显示,不默默忽略。

## 当前限制(后续迭代方向)

- 拓扑类型目前支持 4 种,新拓扑需在 `topologies.py` 注册
- 视觉识别准确率依赖图片清晰度;模糊截图建议先人工核对 extraction.json
- BOM 输出、更多 TP 类型(分压/基准源等)待后续版本
