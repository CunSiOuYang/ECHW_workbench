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
交付环境已约定安装并登录 Copilot 的 VS Code,企业策略与验证环境一致。
启动使用 [统一入口](app/scripts/wcca-session.ps1),由脚本完成路径、身份和引擎检查,
Copilot 显式确认后由 Electron 自行托管监听,不在 VS Code 中遗留后台监听终端。
用户级 Skill 由安装器自动生成实际路径,不再要求客户手动替换路径。

### Windows 发行构建

```powershell
npm --prefix .\app run pack
npm --prefix .\app run dist
```

构建使用固定版本 electron-builder 和已安装的 Electron,要求软件根目录包含
完整嵌入式 `python/`。产物位于 `app/dist/`;NSIS 按当前用户安装,安装/卸载钩子
调用 [集成脚本](app/scripts/install-integration.ps1) 管理用户级 Skill 和运行入口登记。
默认安装版数据目录为 `%APPDATA%\WCCA-Agent\data`,程序目录不承担可写用户数据。
`WCCA_DATA` 仍可显式指定数据位置;源码开发默认保留仓库 `data/`。

安装包仅包含引擎、运行时、脚本、分发 Skill、初始器件库和交接协议,
不包含当前工作台、图纸柜、请求、源图纸、API 配置或历史报告。
卸载不删除用户数据;已有非本产品管理的同名 Skill 不会被静默覆盖。
当前构建配置用于未签名验收包,正式发布还需签名及干净目标环境的安装/升级/卸载验收。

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
监听生命周期的重复验收从仓库根目录运行:

```powershell
$env:WCCA_LIFECYCLE_CYCLES = "10"
$env:WCCA_HANDOFF_ROUNDS = "2"
node --test --test-name-pattern="owns listener handoffs" .\app\test\ui-connection.test.js
Remove-Item Env:WCCA_LIFECYCLE_CYCLES, Env:WCCA_HANDOFF_ROUNDS -ErrorAction SilentlyContinue
```

该用例使用正式 Confirm 入口、真实 Electron 和 PS1,检查每次关闭后的自有监听 PID、
心跳、文件监听及定时器是否回收,并记录应用主进程私有内存。CLI 激活在夹具中截获,
避免回归测试真的打开新的 Copilot 对话;真实 Copilot 接管仍需在目标环境做发行验收。
不能用这些指标代替整个 VS Code 的内存/CPU测量,也不能把本机通过等同于跨电脑认证。

2026-11-11 发行门槛:解包构建与内容白名单检查通过;NSIS 编译工具下载返回 403,
尚未产出完成编译的安装器。完整 UI 回归仍有既有的原理图滚动位置恢复断言失败,
不能将当前验收构建标记为全回归通过或正式可发布。

联合电路引擎回归测试(含无 TP 上游、跨图级联、缺项及下游阻断、歧义/环路拒绝):

```powershell
python -m unittest discover -s .\engine\tests -v
```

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
- 从已有 Copilot 对话启动使用 `--copilot-managed`,由当前对话完成确认,
  不会在等待期间再次调用 VS Code。直接打开软件由托管监听的 STARTUP 事件激活 Copilot。
- PS1 以非交互子进程由 Electron 启动和回收;图纸请求通过有界交接状态处理,
  完成后自动恢复监听。外部监听仅通过 `--external-listener` 用于兼容诊断。
- 确认后进入空白主界面:不自动加载历史图片、提取 JSON 或报告,不提供“继续上次”按钮。
- 已保存的工作台和图纸柜资料不会删除,需要时在“图纸柜”中手动打开。
- 正常初始化本地器件库,新任务返回结果后仍会自动显示;处理中保持主界面。
- 关闭软件同时停用监听并清除心跳,监听进程在下一轮检查退出(默认约 2 秒)。
  异常退出也会按进程身份停止;延迟通知不会把已关闭的软件或监听器重新拉起。
  正常关闭会自动取消所有未完成的收件箱请求;异常退出遗留的请求在下次启动时清理,
  不再自动恢复。已经保存的档案、原始图片/PDF、PDF 页缓存与器件库不删除,
  也不会强杀已经开始的 Python 分析。
- 显式使用 `--demo` 参数时仍按指定文件演示,不属于普通启动。
- 界面日志最多保留末尾 200000 字符;生命周期错误日志最多两份,每份 256 KiB。

### 原理图问题联动

- 缺项和不可计算项按模块列在报告与叠加页的问题列表中,同一模块不重复列出预检与引擎错误。
- 点击问题可切换到实际来源图并高亮模块框;点击问题框或相关器件/TP,会反向定位问题条目。
- 右侧连接端点与 TP 点击后保持选项高亮和图上定位框;同页不重载图片,跨页保留目标页缩放、右栏滚动和焦点,连接确认选项不变。
- 选中框和问题条目闪动约 3 秒后停止,点击空白处或修改模型会清除选中;重复结果通知不会中断当前选择。
- 问题框只汇总真实器件/TP 定位。没有坐标的问题仍保留并标注,不生成虚构图框;单图和多图共用此交互。
- 聚焦验证:`node --test --test-name-pattern="links analysis issues" app/test/ui-connection.test.js`,不包含另行搁置的滚动位置恢复场景。

### 图纸柜删除

- 工作台和图纸柜卡片均有“删除”按钮;点击不会打开图纸,而是弹出二次确认。
  默认选项是取消。“永久删除”不进入系统回收站,无法在软件中撤销。
- 仅删除所选位置的该套档案(原图副本、提取 JSON、报告及结果),同步更新索引。
  最初导入的图片/PDF、PDF 页缓存、其他页档案和共享知识库不删除。
- 删除当前打开的档案后,清空对应提取结果、报告和叠加视图,避免继续写入已删除路径。
  若另一位置还存有同指纹档案,只保留那份档案的索引。
- 待提取任务或引擎分析未完成时禁止删除;错误会明确显示,不默默忽略。

### 图片与 PDF 切换

- 主流程预览以最后一次选择为准;取消文件选择不会改变当前预览。
- 导入 PDF 后清除旧图片预览,在分拣窗口选择分析页并提交后,
  显示第一张选中页的高清预览(多页按页码顺序),不会显示未选中的第 1 页。
- PDF 使用分拣窗口提交,主流程中的单张图片提取按钮暂时禁用,
  避免误提交上一次选择的图片;重新选择图片后恢复。
- 从 PDF 切回图片时关闭旧分拣窗口,旧 PDF 的异步加载不会覆盖新选择。

### 收件箱与关闭时取消

- 只有点击主界面“交给 Copilot”才会创建请求。图片/PDF 的选择、PDF 渲染及弹窗确认
  都不创建分析请求;无需分析时可以直接离开,不会形成新的积压。
- 一张图片是一项单图请求;多图片或同一 PDF 的多页联合提交是一项联合请求,
  例如 14 页联合任务只计 1 项,不是 14 项。
- “积压”是已提交但尚未完成/清理的请求数,不等于文件页数,也不表示 Python 正在运算。
  旧版逐页提交、处理被中断、旧版本关闭后保留队列等情况会留下积压。
- 关闭后自动取消请求及收件箱内生成的单图副本,不递归删除任何档案或源文件。
  下次需要分析时须重新选择并提交;同内容已完成的档案仍可复用。

### 多图片联合电源分析 (v2)

- “选择图片”支持多选;两张及以上作为一套电路提交给 Copilot,而非逐图独立分析。
  缩略图可切换预览。单图提取/API 一键入口保持原行为,联合任务使用 Copilot 入口。
- 全部原图保存在同一档案的 `sources/`,`task.json` 保存图片身份与实际像素尺寸。
  内容相同的图片去重,同一套图片重复提交复用任务或档案;不同选择顺序不产生新档案。
- 联合 JSON 为 schema_version 2,包含 sources、blocks、connections 和 external_inputs;
  格式与识别规则见 [收件箱协议](data/copilot_inbox/README.md)。
- 叠加页逐图显示器件和 TP;每张图独立记忆缩放/查看位置。
  同一器件跨页重复出现用 locations 保存多个位置,只计算一次。
- 跨图连接同时支持网络名、连接器/引脚及跨页引用,显示证据与两端跳转。
  初始待确认;用户确认或拒绝后保存 JSON,再运行联合 WCCA。
  根模块须声明真实外部输入;同名跨图网络不自动合并,歧义/断链/环路不返回假数值。
- Python 引擎按供电树排序,即使上游无 TP 也会传递输出范围。
  报告标出 TP 来源与连接依据,叠加页和报告下方的 TP 按钮跳转到对应原图。
- 单图和联合分析均支持缺项报告:输入未知、器件参数缺失或拓扑不支持时,
  记录模块、所属原图、受影响 TP 和原因;独立完整支路继续计算,依赖缺项的下游不生成数值。
  即使全部模块均无法计算,也生成明确的不完整报告,不以 0V 冒充结果。
  结果 JSON 的 `_issues` 保存缺项,`_analysis_status` 为 `complete`、`partial` 或 `unavailable`。
  提取模型缺信息不等于图纸没有;只有实际核查全部提交原图后才能声明资料未提供,
  可用 `analysis_note` 记录核查范围和分析边界,报告会保留该说明。
- 待确认连接、重复供电来源、供电环路及无效定位仍属于校验错误,不会静默生成数值。
- 模型编辑立即清除旧数值徽章,旧结果与模型不匹配时不能恢复。
  切换档案前提醒未保存修改;联合任务返回时其他任务结果不抢占当前界面。
- 保存当前 JSON 引起的文件监视回执不会重新加载相同内容,
  避免清空报告、重置当前页或干扰已确认的 PDF 选择。
- 整套档案作为一个图纸柜条目,归档/删除包含全部原图副本,不删除导入的原始文件。
- 当前不做跨图拼接或新增电路拓扑;PDF 多页可直接走下述联合流程,无需先手工导出。

### 单个 PDF 多页联合分析 (v2)

- 一次导入一个 PDF,在分拣窗口选择相关页面。选择一页时保留单页分析;
  两页及以上作为**一个联合任务**处理,支持不连续页(如第 2、5 页)。
- 弹窗仅有“确定选择”和“取消”,不直接提交任务。确认后关闭弹窗,
  主界面显示所选页预览及单页/联合 Copilot 按钮,由用户明确点击才入队。
  “修改 PDF 选页”可重新打开弹窗;取消修改保留上一次确认的选择。
- 页卡默认选中,可全选/全不选或点击、按空格/Enter 切换。
  渲染完成不会覆盖用户的勾选;所选页渲染失败或未完成时禁止提交。
- 已有单页结果只作为提示,不自动取消勾选。联合任务必须包含全部选中页,
  不会用旧单页结果替代联合识别。相同 PDF 与相同选页组合复用整套任务/档案。
- 联合原图保留 PDF 名称、文档指纹、原始页码和实际像素尺寸;
  即使两个页面像素相同,也保留各自的页身份和图上定位。
- 提交后保留所选页缩略图;结果返回时保留当前查看页。
  主预览、叠加页签、跨页连接及 TP 跳转同步切换,报告标注 PDF 名称与原始页码。
- PDF 渲染在窗口切到后台或最小化后仍继续;主界面和弹窗均显示渲染进度/错误,
  与提交后等待 Copilot 识别的状态分开。缩略图复用低分辨率缓存,
  每页高清渲染后及时释放临时画布,切换导入来源时销毁旧 PDF 文档。
- 连接确认、模型编辑后重算、整套归档/删除沿用多图片联合工作流。
  重新打开档案恢复匹配模型的报告;单页命中已有档案时会实际加载结果,不只是跳过。
- 当前不支持一次多选 PDF 文件,也不提供跨 PDF 文件或 PDF/图片混合联合选择。

### 原理图叠加视图

- 原图使用独立、固定可用高度的视口;页签横向滚动,长连接说明和 TP 列表在侧栏内滚动,
  不再将主画布挤成细条。可通过“显示/隐藏连接/TP”收起侧栏。
- 首次打开适应画布,支持“适应画布”、1:1 和缩放;缩放同步改变实际布局尺寸,
  横向、纵向滚动条都能到达原图边界。每页分别记忆缩放与滚动位置。

## 当前限制(后续迭代方向)

- 拓扑类型目前支持 4 种,新拓扑需在 `topologies.py` 注册
- 视觉识别准确率依赖图片清晰度;模糊截图建议先人工核对 extraction.json
- BOM 输出、更多 TP 类型(分压/基准源等)待后续版本
