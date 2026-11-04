---
name: circuit-wcca-loop
description: 启动电路 WCCA 分析工作流。当用户说「开始」「开始监听」「启动 WCCA」「circuit wcca」或要分析电路原理图 TP 点电压误差时使用。负责启动 WCCA 软件、激活 data/copilot_inbox 监听器(闹钟+心跳)、处理积压请求,使软件内「交给 Copilot 处理」按钮无感工作。
---

# 电路 WCCA 工作流启动器(交付版)

用户说出启动口令后,**按顺序执行以下全部步骤**,完成后用一段话向用户报告状态。

## 软件路径(部署时由作者填写)

- 软件根目录:`c:\KBData\agent_dev`(安装后实际路径,如 `C:\Tools\WCCA-Agent`)
- Electron 软件目录:`c:\KBData\agent_dev\app`
- 引擎目录:`c:\KBData\agent_dev\engine`
- 数据根目录:`c:\KBData\agent_dev\data`
- 交接目录:`data\copilot_inbox`(入)/ `data\copilot_outbox`(出)
- 心跳文件:`data\copilot_inbox\.listener_alive`
- 协议细节:`data\copilot_inbox\README.md`(处理请求前必读)

## 第 0 步:读取协议,不要伪造就绪

先读 `data\copilot_inbox\README.md`。Electron 每次启动会写入新的
`.connection.json`;只有真正运行的监听器应答本次 `session_id` 后才解锁。
旧的 `ready`、心跳、监听器自动回执、VS Code 进程或信任设置都不能代表
Copilot 已实际处理本次启动。每次重开软件必须由 Copilot 确认一次。
不得提前手动写 `ready`,也不得重置已经建立的连接身份。

**生命周期检查优先于后续所有步骤**:
自动启动消息或后台通知携带的编号必须匹配当前请求,且 `state` 为 `open`。
用 `owner_pid` 查询实际进程,其创建时间必须与 `owner_started_at` 按毫秒一致。
若收到 `STOPPED:`、编号被替换、请求已关闭或进程身份不匹配,直接结束;
不要重开软件、写确认、删除待办或重挂监听。只有用户明确再次发启动口令时,
才允许为新一轮使用启动软件。

## 第 1 步:启动 Electron 软件(若未运行)

核对本软件窗口或当前请求的所属进程,不能仅凭存在任意 `electron.exe` 判断。
用户主动启动且本软件未运行时,先启动软件(必须 detach):

```powershell
cd c:\KBData\agent_dev\app; npm start
# powershell 工具参数:mode=async, detach=true
```

## 第 2 步:统计 inbox 积压,暂不处理

检查 `data\copilot_inbox\*.request.json`,先统计数量。
启动确认完成前或软件已关闭时不领取任务;不因关闭删除待办。
实际提取等待第 3 步返回 `TRIGGER:` 后按协议处理。

## 第 2.5 步:由 Copilot 实际处理本次启动确认

软件启动后,用工具读取 `data\copilot_inbox\.connection.json`,核对
`protocol_version: 2`、当前 `session_id`、`state: open` 和所属进程身份,
检查安装/数据路径,并实际运行:

```powershell
& "c:\KBData\agent_dev\python\python.exe" "c:\KBData\agent_dev\engine\main.py" --help
```

检查成功后才由你写 `data\copilot_inbox\.copilot-confirmation.json`:

```json
{
  "protocol_version": 2,
  "session_id": "<刚读取的本次编号>",
  "confirmed_by": "copilot",
  "confirmed_at": "<检查完成时的当前 UTC ISO 时间>"
}
```

写入前再次核对启动编号、`open` 状态和进程身份;不允许用旧编号/时间或让监听器自动生成
这份确认。随后立即执行第 3 步。仅确认但未挂监听器仍不算就绪。

## 第 3 步:运行真实监听器,由脚本完成最终就绪与握手

使用软件附带脚本,不要复制旧版内联循环。后台工具参数 `mode=async`,
不要 detach。脚本负责锁、心跳、当前启动应答、任务状态和超时离线:
运行前再次检查软件仍存活;不要在软件启动之前预挂监听器。

```powershell
& "c:\KBData\agent_dev\app\scripts\listen-copilot.ps1" -Inbox "c:\KBData\agent_dev\data\copilot_inbox"
```

验证最终回执 `stage: ready`,且请求、Copilot 确认和最终回执的 `session_id`
全部一致,心跳正在刷新,再报告连接成功。`awaiting_copilot` 回执不算成功。
若脚本提示已有监听器,不要重复挂。
若返回 `STOPPED:`,只报告停止,不得自动重挂或重新启动软件。
启动前已存在的请求同样必须处理,不能按创建时间跳过积压。

## 第 4 步:向用户报告

简明告知:软件状态(已启动/已在运行)、积压处理数量、监听器已激活,
以及用户接下来只需在软件里「选择图片 → 交给 Copilot 处理」,约 20 秒自动出结果。

## 监听器被触发后(系统通知唤醒你时)

1. 用 `read_powershell` 读取输出和 `SESSION:` 编号,先执行第 0 步生命周期检查:
   - `STOPPED:`:监听已正常退出,到此结束,不要重新启动任何东西。
   - `STARTUP:`:这是新启动确认,不是图纸。执行第 2.5 步,再执行第 3 步。
   - `TRIGGER:`:按协议处理图纸;脚本已写 `extracting`,连接没有断开。
   若通知延迟到达,而同一编号已由 Copilot 确认、最终回执为 `ready` 且监听器
   仍在岗,只核对现状,不要重复确认或重复挂载。
2. 图纸处理中如需更新进度,保留 `vscode_side.listener_id` 等字段。
3. 每处理下一项之前检查软件仍存活且会话未变;进度更新保留连接身份。
   若中途关闭,可保存当前项结果,其余待办保留,不继续领取或刷新心跳。
4. 仅在同一会话仍 `open` 且所属进程存活时回第 3 步重挂;否则结束。
   同次软件运行无需重复启动确认,也不要提前手动刷 `ready`。

## 工作原则

- WCCA 数值计算一律调用 `python engine\main.py analyze --json <文件>`(或用软件内
  「运行 WCCA 分析」按钮),不要手算
- 读图提取用视觉能力直接做,JSON 严格符合 schema,禁止推测图中不存在的内容
- 用户编辑过 JSON 后重新分析,尊重用户修改,不要"纠正"回去
