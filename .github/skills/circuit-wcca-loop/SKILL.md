---
name: circuit-wcca-loop
description: 开启WCCA、开启 WCCA、开始监听、启动 WCCA 或处理 WCCA 原理图交接时使用。正常启动只调用固定会话入口,不做源码排查;图纸处理按交接协议执行。
---

# WCCA 启动与交接

本文件为开发工作区入口;安装版由交付安装器从 skill-dist 自动生成实际路径。
部署前提已确定:VS Code 已安装并登录 Copilot,企业策略与交付验证环境一致。
原理图监听和心跳由 Electron 托管,不在 VS Code 中另开 `npm start` 或 `listen-copilot.ps1`。
当前对话只持有一个有界 Watch 通知等待器,禁止使用 `code chat` 创建另一对话。

## 用户主动说开启WCCA

1. 用同步终端工具运行:
   ```powershell
   & 'c:\KBData\agent_dev\app\scripts\wcca-session.ps1' -Mode Prepare
   ```
2. 只判读 JSON:`READY`/`PROCESSING` 直接报告现状;`CONFIRM_REQUIRED`/`AWAITING_LISTENER` 在检查结果为 `engine_health: PASS` 后,由你显式运行:
   ```powershell
   & 'c:\KBData\agent_dev\app\scripts\wcca-session.ps1' -Mode Confirm -SessionId '<本次 session_id>' -CopilotConfirmed
   ```
3. 只有返回 `READY`/`PROCESSING` 才报告连接成功。`ERROR` 才读取相关日志排查;`OFFLINE` 用同次会话的 Confirm 显式重连。没有自动重试循环。
4. 在当前对话用异步终端工具挂一次只读通知器:
  ```powershell
  & 'c:\KBData\agent_dev\app\scripts\wcca-session.ps1' -Mode Watch -SessionId '<本次 session_id>'
  ```
  工具参数 `mode=async`,这是唯一允许的通知等待器,不是另一个心跳监听器。
  保存返回的终端 ID 后结束本轮启动,不要轮询、sleep 或继续保持 AI 推理。
  `ALREADY_WATCHING` 说明已有等待器,不再创建;通知器返回后由工具完成通知唤醒本对话。

正常启动不读取源码、不跑测试、不盘点进程、不读取完整图纸 Schema、不反复调用检查工具。
应用已经运行则复用。Prepare/Confirm 使用 `mode=sync`,只有 Watch 使用 `mode=async`。
Watch 最长 8 小时,收到一项任务即退出;软件关闭、所属进程消失或会话被替换也立即退出。
成功只给一句状态和下一步。
脚本承担路径、版本、进程身份、引擎和握手检查;AI 不重复手工编排这些检查。

## 自动交接消息

通知只来自本对话已挂的 Watch。输出为 ASCII 安全 JSON,解析后中文路径完整还原,
不经 VS Code CLI stdin 临时附件。`TRIGGER` 包含 session_id、request_id、dispatch_id 和 request_file;
按这些字段处理下面的图纸协议。`STOPPED` 直接结束;`WAIT_TIMEOUT` 报告监听到期,不自动重开软件。
收到工具完成通知后,先读取并保存这次 JSON,再用 `kill_terminal` 关闭本次 Watch 的终端 ID,
避免留下空终端。只关闭自己保存的通知终端,不能终止软件启动终端或其他用户终端。
`ALREADY_WATCHING`、`STOPPED`、`WAIT_TIMEOUT` 同样释放本次通知终端,不循环新建。
自动消息必须携带 session_id。先运行下列同步检查,不能用 Prepare 代替:

```powershell
& 'c:\KBData\agent_dev\app\scripts\wcca-session.ps1' -Mode Inspect -SessionId '<消息中的 session_id>'
```

- 返回 `STOPPED`:立即结束,不启动应用、不确认、不继续处理、不重挂监听。
- 启动确认消息:检查通过后由你显式 Confirm,方法同上。
- 图纸请求:按返回 `installation_root` 读取 `data/copilot_inbox/README.md` 中随软件发布的协议;
  本次 request、原图和输出则使用返回的 `data_root`,不使用数据目录中可能过时的协议副本。
  使用消息中本次 session_id、RequestId、DispatchId 显式认领:
  `wcca-session.ps1 -Mode Claim -SessionId <session> -RequestId <fp> -DispatchId <dispatch>`。
  只有 CLAIMED 才读图,保存返回 claim_id;ALREADY_CLAIMED/STOPPED 立即结束,不重复识别。
  每读完一个实际来源,同步调用同一入口
  `-Mode Progress -SessionId <session> -RequestId <fp> -DispatchId <dispatch> -ClaimId <claim> -Stage source_complete -SourceId <source.id>`。
  单图来源 ID 为 single。关联 BOM、建立模型、发布产物前分别报告 linking_bom、building_model、publishing。
  失败报告 error 并提供真实原因,不写假页数/假百分比,不伪造心跳。图纸任务不重复 Prepare/Confirm。
  按 sources[].purpose 区分电路图和 BOM;先保存有来源的 bom.json,再原子发布 extraction.json。
  为所有识别电气器件输出独立 inventory 定位,计算 blocks 只包含受支持模型所需器件。
  不从经验自动补参数,内部料号不等于制造商型号,多单元器件和不同板卡不得误合并。
  联合请求必须读取全部 sources,只产生一份联合 extraction;结果按协议写入对应 outbox。
  每处理下一张及写结果前检查会话仍有效、原请求仍存在。取消后不再写结果。
- 完成后只删除本次仍有效的请求和协议要求的单图副本。不要删除联合 sources、源 PDF、已存档结果。
  软件检测请求完成后自动重挂自身监听;确认原会话仍有效后,在本对话再次挂一个 Watch 等待下一项。
  不另运行 `listen-copilot.ps1`,不手写 ready/心跳,不调用 `code chat`。
- 已显式接管的任务没有处理时长上限。只要原软件会话、进程身份及请求仍有效,持续处理并报告真实进度。
  软件关闭、进程消失、请求取消、会话替换或助手报告 error 才停止,不因十分钟到期而中断。
  两分钟未接管仍会明确报错;Watch 的八小时闲置等待上限不限制已接管任务的处理时长。

WCCA 数值必须调用 Python 引擎或软件分析入口,不手算、不编造输入或参数。
用户修改的 JSON 必须保留。连接确认不等于输入和器件参数已经完整。
