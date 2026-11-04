# 电路 WCCA Agent — Copilot 会话操作手册

## 启动口令:「开始」「开始监听」「启动 WCCA」

激活 `.github/skills/circuit-wcca-loop` skill,按其 SKILL.md 执行:
启动 Electron 软件 → 处理 inbox 积压 → 挂监听器。所有细节以该 skill 为准。

## 项目结构速览(交付布局)

- `engine/` — Python 引擎:main.py(CLI: extract/analyze/run)、src/、samples/
- `python/` — 嵌入式 Python(免安装,随软件分发)
- `app/` — Electron 桌面界面
- `data/` — 用户数据(可写):copilot_inbox/ copilot_outbox/ library/ components_db.json
- 离线验证:`python engine/main.py analyze --json engine/samples/example_extraction.json`
  (从仓库根目录运行时引擎根为 engine/,或 cd engine 后 python main.py ...)

## 工作原则

- WCCA 数值计算**必须**用 Python 引擎(`main.py analyze`),不要自己手算电压误差
- 读图识别用视觉能力直接做,提取 JSON 必须严格符合 schema
- 用户修改 JSON 后重新分析,尊重用户的修改,不要"纠正"回去
