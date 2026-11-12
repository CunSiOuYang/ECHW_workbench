---
name: circuit-wcca-loop
description: 开启WCCA、开启 WCCA、开始监听、启动 WCCA 或处理 WCCA 原理图交接时使用。正常启动只调用固定会话入口,不做源码排查;图纸处理按交接协议执行。
---

# WCCA 启动与交接

本文件为开发工作区入口;安装版由交付安装器从 skill-dist 自动生成实际路径。
部署前提已确定:VS Code 已安装并登录 Copilot,企业策略与交付验证环境一致。
监听由 Electron 托管,不在 VS Code 中另开 `npm start` 或后台 PS1 监听。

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

正常启动不读取源码、不跑测试、不盘点进程、不读取完整图纸 Schema、不反复调用检查工具。
应用已经运行则复用。工具调用使用 `mode=sync`,不创建后台终端。成功只给一句状态和下一步。
脚本承担路径、版本、进程身份、引擎和握手检查;AI 不重复手工编排这些检查。

## 自动交接消息

自动消息必须携带 session_id。先运行下列同步检查,不能用 Prepare 代替:

```powershell
& 'c:\KBData\agent_dev\app\scripts\wcca-session.ps1' -Mode Inspect -SessionId '<消息中的 session_id>'
```

- 返回 `STOPPED`:立即结束,不启动应用、不确认、不继续处理、不重挂监听。
- 启动确认消息:检查通过后由你显式 Confirm,方法同上。
- 图纸请求:按返回 `data_root` 读取 `copilot_inbox/README.md` 和本次 request。
  联合请求必须读取全部 sources,只产生一份联合 extraction;结果按协议写入对应 outbox。
  每处理下一张及写结果前检查会话仍有效、原请求仍存在。取消后不再写结果。
- 完成后只删除本次仍有效的请求和协议要求的单图副本。不要删除联合 sources、源 PDF、已存档结果。
  软件检测请求完成后自动重挂监听,不另运行 `listen-copilot.ps1`,不手写 ready/心跳。
- 长任务在 10 分钟内给出进度并完成交接;过期会明确离线,不可伪造心跳续期。

WCCA 数值必须调用 Python 引擎或软件分析入口,不手算、不编造输入或参数。
用户修改的 JSON 必须保留。连接确认不等于输入和器件参数已经完整。
