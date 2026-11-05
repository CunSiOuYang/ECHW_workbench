# Copilot 收件箱协议

本文件夹(`data/copilot_inbox`)是 Electron 应用 ↔ Copilot 的交接点,
替代视觉 API 的人工回环模式。软件数据根为 `data/`,协议中所有
`copilot_inbox/`、`copilot_outbox/`、`library/` 路径均相对 `data/`。

## 内容寻址(2026-11-03 起,替代旧时间戳命名)

- 每张图以其内容的 **SHA256 前 12 位**作为指纹 `<fp>`,全链路同名:
  `copilot_inbox/<fp>.png` + `<fp>.request.json` → `copilot_outbox/<fp>/`
- **同一张图永远对应同一份档案**:重复提交由 Electron 侧直接调档,不会进入 inbox
- 档案目录结构(每图一个文件夹):
  ```
  copilot_outbox/<fp>/
    original.png      ← 原图(Electron 从 inbox 自动复制,Copilot 不用管)
    extraction.json   ← Copilot 写这里(先 mkdir)
    wcca.md / wcca.json  ← 分析产物(引擎生成)
  ```
- 归档:确认有价值的图从 `copilot_outbox/<fp>/` 整体移动到 `library/<fp>/`
  (界面「⭐ 归档」按钮)。outbox 是工作台,library 是长期资产

## 流程

1. Electron 应用把待识别原理图以 `<fp>.png` 复制到本目录,并生成 `<fp>.request.json`
2. Copilot 会话里的后台监听器(闹钟)发现新请求后退出,系统通知唤醒 Copilot
3. Copilot 读取图片,按下面的 schema 输出提取结果到
   `copilot_outbox/<fp>/extraction.json`(**先创建目录**),删除已处理的
   inbox 文件(`<fp>.png` 和 `<fp>.request.json`),然后**重新挂监听器并刷新心跳**
4. Electron 监听 outbox,`<fp>/extraction.json` 出现即自动加载,
   用户核对后点"运行 WCCA 分析"

## 启动握手与任务状态

- Electron 每次启动生成新的 `session_id`,以 `protocol_version: 2` 写入
  `.connection.json`。旧的 `ready`、心跳、已运行的监听器均不能解锁本次启动。
  请求同时包含 `state: open`、`owner_pid` 和 `owner_started_at`。
  PID 与进程创建时间必须同时匹配,不能把 PID 被复用后的其他进程当成软件。
- Copilot 会话必须运行软件附带的 `app/scripts/listen-copilot.ps1`。
  脚本发现未经 Copilot 确认的新启动时,只写 `stage: awaiting_copilot` 的
  接收回执,输出 `STARTUP: <.connection.json 路径>` 并退出唤醒 Copilot。
  **这个自动回执绝不代表就绪。**
- Copilot 必须实际读取本次请求、核对安装/数据路径并验证嵌入式引擎可运行
  (`python/python.exe engine/main.py --help`),检查通过后由 Copilot 写入
  `.copilot-confirmation.json`:
  ```json
  {
    "protocol_version": 2,
    "session_id": "<本次启动编号>",
    "confirmed_by": "copilot",
    "confirmed_at": "<检查完成时的当前 UTC ISO 时间>"
  }
  ```
  该确认不得由监听脚本自动生成,也不得复用上次编号或时间。
- Copilot 随后重新挂监听脚本。脚本只有核对本次确认后才写 `ready` 和
  `stage: ready` 的最终回执,并将确认时间关联进 `copilot_confirmed_at`。
  Electron 同时核对本次 Copilot 确认、最终回执、监听器身份与心跳,才进入
  主界面。只有确认记录但未重新挂载监听器也不能解锁。
  心跳仍使用 ISO 时间戳,有效期 10 分钟;处理长批次时每页结束刷新一次。
- 启动 5 秒仍无应答时,Electron 通过 VS Code 官方 `code chat --mode agent`
  命令请求激活用户级 skill。该命令不会绕过登录、企业策略或工具审批;
  打开 VS Code/修改信任设置本身不等于连接成功。失败原因显示在日志页。
  已有监听器输出 `STARTUP` 时不再重复启动另一段 Copilot 对话。
- **连接状态与任务状态独立**:任务提交后,连接仍是 `connected`,任务变成
  `queued/processing`,主界面保持可见,顶部显示“已连接 · 处理中”。
  只有未握手/连接中断/连接检查失败才隐藏主界面,连 API 配置和 PDF 模态
  也一并隐藏并禁止键盘交互。
- 完成批次后重新运行监听脚本,由脚本写 `ready` 并完成应答。禁止在重新挂
  监听器之前手动写 `ready`。同一次软件运行中的后续分析任务无需重复启动
  确认;每次重开软件则必须由 Copilot 再处理一次启动请求。
  多个软件实例或监听器不得同时操作此协议目录。

## 关闭软件与监听器生命周期

- 正常关闭最后一个窗口或退出应用时,Electron 在退出前将本次请求标记为
  `state: closed`,写入 `closed_at`,标记 `stopped` 并清除心跳。
- 监听器每轮检查本次会话和所属进程,下一轮检查即退出(默认间隔 2 秒)并释放锁。
  软件异常退出、未能写关闭标记时,也会通过 PID 与创建时间发现所属进程已消失。
- 监听器输出 `STOPPED:` 代表正常停止,不代表新任务。`STARTUP:`、`TRIGGER:`
  和 `STOPPED:` 同时带有 `SESSION:` 编号;延迟通知必须核对这个编号。
  关闭或替换的旧会话不能清除新会话的心跳,也不能自动重开软件或重新挂监听。
- Copilot 在写启动确认、处理下一项请求、重新挂监听器之前,都必须重新核对
  当前会话仍为 `open` 且所属进程身份一致。自动启动消息到达时若软件已关闭,
  直接结束,不能把它当成用户要求重新启动。
- 关闭软件不会删除档案或未处理请求。不强杀已经开始的分析;当前项可保存结果,
  剩余请求保留,不继续领取新项或重挂。下次启动并确认后再处理积压。

## 监听器激活口令

用户在 Copilot 聊天中说「**开始监听**」时,Copilot 应:
1. 确认本次软件进程仍存活,完成 Copilot 启动确认;此后才能处理待办请求,
   包括监听器启动之前已经存在的请求。
2. 通过后台 PowerShell 运行 `app/scripts/listen-copilot.ps1 -Inbox <本目录>`。
   脚本负责锁、握手、心跳和任务状态;启动确认输出 `STARTUP:`,图纸任务输出
   `TRIGGER:`,两者均退出唤醒 Copilot,不能混为图纸提取请求。
   处理期间不能把 `extracting` 当成连接断开。软件已关闭时只会输出 `STOPPED`,
   不得重新挂载或继续刷新心跳。
3. 默认轮询间隔 2 秒,总超时 8 小时;超时会明确标记离线,不得残留假就绪。

## 输出 schema(与 engine/src/models.py 的 Extraction 一致)

```json
{
  "source_image": "图片文件名",
  "vin_nom": 24.0,
  "vin_tol": 0.10,
  "blocks": [
    {
      "id": "B1", "name": "功能描述",
      "topology": "buck_adj|ldo_fixed|charge_pump_inverter",
      "input_net": "+24V", "output_net": "+6.3V",
      "components": [
        {"ref": "U7", "part": "LM2675M-ADJ", "value": null, "role": "regulator", "bbox": [100, 100, 120, 150]},
        {"ref": "R2", "part": "", "value": 4220, "role": "fb_top", "bbox": [300, 100, 24, 48]}
      ],
      "test_points": [{"id": "TP2", "net": "+6.3V", "bbox": [350, 70, 24, 44]}]
    }
  ]
}
```

## 规则

- `role` 取值:`regulator` / `fb_top`(反馈上分压电阻) / `fb_bottom` /
  `input_diode` / `series_element`(0Ω串阻) / `""`
- 电阻 `value` 单位:欧姆(4.99K → 4990)
- 上述 `bbox` 数字仅为格式示例,实际提取必须按当前原图定位。
- 每个已识别器件和测试点必须提供 `bbox: [x, y, width, height]`,单位为原图像素,
  坐标基于档案中的 `original.png` 实际尺寸,不是预览图或缩放后的尺寸。
  叠加视图只绘制有 `bbox` 的条目;提交前检查坐标非负、宽高为正且边界不超出原图。
  无法定位时填 `null` 并明确告知用户,禁止猜测坐标或静默省略全部边界框。
- `topology`:可调 buck = `buck_adj`;固定 LDO = `ldo_fixed`;
  电荷泵反相(ADM660 类)= `charge_pump_inverter`
- 级联顺序:模块 A 的 output_net 是模块 B 的 input_net 时,A 排前面
- **只提取图中明确可见的内容,禁止推测**;看不清的 value 填 null
- 处理完成后,把本目录下对应的图片和 request.json 删除
