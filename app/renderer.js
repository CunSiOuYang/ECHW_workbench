// 渲染进程:页面交互逻辑
const $ = (id) => document.getElementById(id);

const state = {
  imagePath: null, jsonPath: null, systemState: "unknown", uiReady: false,
  statusSequence: 0,
};

// ---------- 日志 ----------
function appendLog(text) {
  for (const id of ["log", "waiting-log"]) {
    const output = $(id);
    output.textContent += text;
    output.scrollTop = output.scrollHeight;
  }
}
window.wcca.onLog(appendLog);
function log(msg) {
  appendLog(msg + "\n");
}

// ---------- API 配置 ----------
$("btn-env").onclick = async () => {
  const panel = $("env-panel");
  panel.classList.toggle("hidden");
  if (!panel.classList.contains("hidden")) {
    $("env-text").value = await window.wcca.readEnv();
  }
};
$("btn-save-env").onclick = async () => {
  await window.wcca.writeEnv($("env-text").value);
  $("env-status").textContent = "已保存 .env";
};

// ---------- ① 选择图片 ----------
$("btn-pick-image").onclick = async () => {
  const p = await window.wcca.pickFile([
    { name: "原理图", extensions: ["png", "jpg", "jpeg", "bmp"] },
  ]);
  if (!p) return;
  state.imagePath = p;
  $("image-path").textContent = p;
  const img = $("image-preview");
  img.src = "file:///" + p.replace(/\\/g, "/");
  img.classList.remove("hidden");
  $("btn-extract").disabled = false;
  $("btn-run-full").disabled = false;
  $("btn-copilot").disabled = false;
};

// ---------- 交给 Copilot(人工回环,免 API) ----------
$("btn-copilot").onclick = () => withBusy($("btn-copilot"), async () => {
  const r = await window.wcca.sendToCopilot(state.imagePath);
  if (r.status) handleStatus(r.status);

  // 内容寻址命中:此图分析过,直接调档秒回
  if (r.alreadyDone) {
    log(`> 此图已分析过(指纹 ${r.fingerprint}),${r.fromLibrary ? "从 library 调档" : "直接调档"} ✓`);
    await loadJson(r.existingJson);
    log(`> 如需重新计算,直接点「运行 WCCA 分析」即可`);
    return;
  }

  log(`> 已放入 copilot_inbox: ${r.imageName} (指纹 ${r.fingerprint})`);

  log("> 已连接,任务已提交;处理进度会自动更新,无需重新连接");
});

// 连接门禁只看连接状态;已连接时执行任务不退出主界面。
function switchView(connected) {
  const changed = state.uiReady !== connected;
  state.uiReady = connected;
  document.body.classList.toggle("backend-waiting", !connected);
  document.querySelectorAll("[data-backend-ui]").forEach((el) => {
    el.inert = !connected;
  });
  if (changed) {
    log(connected ? "[系统] 本次连接已确认 ✅ 进入主界面"
      : "[系统] 连接已中断 🔒 等待后端重新连接...");
  }
}

// ---------- 系统状态更新 ----------
function handleStatus(status) {
  if (status.sequence && status.sequence < state.statusSequence) return;
  if (status.sequence) state.statusSequence = status.sequence;
  state.systemState = status.system_state;
  const badge = $("system-status");
  const connected = status.connection_state === "connected";
  switchView(connected);
  $("waiting-message").textContent = status.message || "等待 Copilot 连接确认...";
  $("waiting-title").textContent = status.connection_state === "error"
    ? "连接检查失败,请查看日志"
    : status.connection_state === "confirming"
    ? "等待 Copilot 确认本次启动,暂不可操作…"
    : "正在连接 Copilot 后端,连接确认前暂不可操作…";

  switch (connected ? status.system_state : status.connection_state) {
    case "ready":
      badge.textContent = "🟢 就绪";
      badge.className = "status-badge status-ready";
      if (status.backlog_count > 0) {
        badge.textContent = `🟢 就绪 (积压 ${status.backlog_count})`;
      }
      break;
    case "connecting":
      badge.textContent = "🟡 正在连接...";
      badge.className = "status-badge status-starting";
      break;
    case "confirming":
      badge.textContent = "🟡 Copilot 确认中...";
      badge.className = "status-badge status-starting";
      break;
    case "processing_backlog":
      badge.textContent = `🟠 已连接 · 处理积压 ${status.backlog_count || 0}`;
      badge.className = "status-badge status-busy";
      break;
    case "extracting":
      badge.textContent = "🔵 已连接 · 处理中";
      badge.className = "status-badge status-busy";
      break;
    case "error":
      badge.textContent = connected ? "🔴 任务出错" : "🔴 连接检查失败";
      badge.className = "status-badge status-error";
      break;
    default:
      badge.textContent = "⚪ 未连接";
      badge.className = "status-badge status-unknown";
  }

  // 更新日志(同样消息不重复刷)
  if (status.message && status.message !== state.lastStatusMsg) {
    state.lastStatusMsg = status.message;
    log(`[系统] ${status.message}`);
  }
}

window.wcca.onStatusUpdate(handleStatus);

window.addEventListener("DOMContentLoaded", async () => {
  switchView(false);
  try {
    handleStatus(await window.wcca.readStatus());
  } catch (error) {
    handleStatus({
      connection_state: "error", system_state: "error",
      message: `读取连接状态失败: ${error.message}`,
    });
  }
});

window.wcca.onOutboxJson(async (p) => {
  log(`✓ 收到 Copilot 结果: ${p}`);
  await loadJson(p);
});

// ---------- 演示模式(启动参数 --demo) ----------
window.wcca.onLoadJson(async (p) => {
  log(`> 演示模式:加载 ${p}`);
  await loadJson(p); // loadJson 已含叠加视图同步
});

// 外部(命令行/自动化)跑完 WCCA,wcca.json 出现即叠回图上
window.wcca.onWccaResults(async (p) => {
  // 只对当前加载的档案生效
  if (!state.jsonPath) return;
  const curDir = state.jsonPath.replace(/[\\/][^\\/]+$/, "");
  if (!p.startsWith(curDir)) return;
  await loadWccaResults(p);
});
window.wcca.onShowReport(async (p) => {
  log(`✓ 演示:WCCA 报告已生成 ${p}`);
  await showReport(p);
});

// ---------- 提取 ----------
$("btn-extract").onclick = () => withBusy($("btn-extract"), async () => {
  log(`> 视觉提取: ${state.imagePath}`);
  const r = await window.wcca.extract(state.imagePath);
  if (r.jsonPath) await loadJson(r.jsonPath);
  log(r.code === 0 ? "✓ 提取完成,请核对 JSON" : `✗ 提取失败(code=${r.code})`);
});

// ---------- 一键全流程 ----------
$("btn-run-full").onclick = () => withBusy($("btn-run-full"), async () => {
  log(`> 一键流水线: ${state.imagePath}`);
  const r = await window.wcca.runFull(state.imagePath, collectParams());
  if (r.jsonPath) await loadJson(r.jsonPath);
  if (r.reportPath) await showReport(r.reportPath);
  log(r.code === 0 ? "✓ 完成" : `✗ 失败(code=${r.code})`);
});

// ---------- ② extraction.json 编辑 ----------
$("btn-pick-json").onclick = async () => {
  const p = await window.wcca.pickFile([
    { name: "提取结果", extensions: ["json"] },
  ]);
  if (p) await loadJson(p);
};

async function loadJson(p) {
  state.jsonPath = p;
  $("json-path").textContent = p;
  const content = await window.wcca.readFile(p);
  if (state.jsonPath !== p) return;
  $("json-text").value = content;
  $("btn-save-json").disabled = false;
  $("btn-analyze").disabled = false;

  // 空结果智能提示:blocks 为空时直接告知用户,无需点"分析"才发现
  try {
    const data = JSON.parse(content);
    if (data.blocks && data.blocks.length === 0 && data.analysis_note) {
      log(`ℹ️ 本图无电源电路可分析`);
      log(`   ${data.analysis_note}`);
      $("btn-analyze").disabled = true;  // 空结果禁用分析按钮
      $("json-status").textContent = "⚠️ 非电源图纸";
      $("json-status").style.color = "#d97706";
      // 报告区同步显示说明
      $("report").innerHTML = `
        <div style="padding:20px;background:#fef3c7;border-radius:6px;border-left:4px solid #d97706">
          <h3 style="margin-top:0;color:#92400e">📋 本图不适用 WCCA 分析</h3>
          <p style="color:#78350f;line-height:1.6">${data.analysis_note}</p>
        </div>`;
    } else {
      $("json-status").textContent = `✓ 识别到 ${data.blocks?.length || 0} 个模块`;
      $("json-status").style.color = "#059669";
      $("btn-analyze").disabled = false;
    }
  } catch (e) {
    // JSON 解析失败时不阻断,保持原有行为
  }

  // 自动同步到叠加视图(无需手动加载)
  await loadOverlayFromJson(p, content);
}

// 从 JSON 路径自动加载叠加视图
async function loadOverlayFromJson(jsonPath, jsonContent) {
  try {
    overlay.data = JSON.parse(jsonContent);
    await tryLoadSiblingResults(jsonPath);
    if (state.jsonPath !== jsonPath) return;

    // 推导原图路径:档案结构(同目录 original.png)优先,兼容旧命名
    const dir = jsonPath.replace(/[\\/][^\\/]+$/, "");
    const imgCandidates = [...new Set([
      dir + "/original.png",
      jsonPath.replace(/\.extraction\.json$/, ".original.png"),
    ])];
    overlay.imgPath = null;
    for (const c of imgCandidates) {
      const exists = await window.wcca.fileExists(c);
      if (state.jsonPath !== jsonPath) return;
      if (exists) { overlay.imgPath = c; break; }
    }
    if (!overlay.imgPath) {
      log(`> 叠加视图:未找到原图`);
      $("overlay-status").textContent = "无原图";
      return;
    }

    // 加载图片(用规范化 file:// 协议,Windows 路径需要特殊处理)
    log(`> 叠加视图:尝试加载 ${overlay.imgPath}`);
    const img = new Image();
    overlay.img = img;
    // Windows 路径转 file:// URL:c:\path → file:///c:/path
    const fileUrl = "file:///" + overlay.imgPath.replace(/\\/g, "/");
    log(`> 叠加视图:file URL = ${fileUrl}`);
    img.onload = () => {
      if (state.jsonPath !== jsonPath || overlay.img !== img) return;
      log(`> 叠加视图:图片加载成功 ${overlay.img.width}x${overlay.img.height}`);
      overlay.canvas.width = overlay.img.width;
      overlay.canvas.height = overlay.img.height;
      extractComponents();
      drawOverlay();
      $("overlay-status").textContent = `${overlay.components.length} 个器件`;
      log(`> 叠加视图:已绘制 ${overlay.components.length} 个器件`);
    };
    img.onerror = () => {
      if (state.jsonPath !== jsonPath || overlay.img !== img) return;
      log(`> 叠加视图:图片加载失败,尝试 base64 方案...`);
      // 降级:base64 方案
      loadImageAsBase64(overlay.imgPath);
    };
    img.src = fileUrl;
  } catch (e) {
    if (state.jsonPath !== jsonPath) return;
    log(`> 叠加视图加载失败: ${e.message}`);
  }
}

// 降级方案:base64 加载(用于 file:// 失败的情况)
async function loadImageAsBase64(imgPath) {
  try {
    const base64 = await window.wcca.readFileBase64(imgPath);
    if (overlay.imgPath !== imgPath) return;
    log(`> 叠加视图:base64 长度 ${base64.length}`);
    const img = new Image();
    overlay.img = img;
    img.onload = () => {
      if (overlay.img !== img) return;
      log(`> 叠加视图:base64 图片加载成功 ${overlay.img.width}x${overlay.img.height}`);
      overlay.canvas.width = overlay.img.width;
      overlay.canvas.height = overlay.img.height;
      extractComponents();
      drawOverlay();
      $("overlay-status").textContent = `${overlay.components.length} 个器件`;
    };
    img.onerror = () => {
      if (overlay.img !== img) return;
      log(`> 叠加视图:base64 也失败了`);
      $("overlay-status").textContent = "加载失败";
    };
    img.src = "data:image/png;base64," + base64;
  } catch (e) {
    if (overlay.imgPath !== imgPath) return;
    log(`> 叠加视图:base64 读取失败 ${e.message}`);
    $("overlay-status").textContent = "读取失败";
  }
}

// 移除旧的手动加载按钮事件(已改为自动)
// 保留缩放控制
$("btn-zoom-in").onclick = () => { overlay.scale *= 1.2; applyZoom(); };
$("btn-zoom-out").onclick = () => { overlay.scale /= 1.2; applyZoom(); };
$("btn-zoom-reset").onclick = () => { overlay.scale = 1.0; applyZoom(); };

// 归档:当前图纸档案 工作台 → library
$("btn-archive").onclick = async () => {
  if (!state.jsonPath) { $("overlay-status").textContent = "先加载图纸"; return; }
  const fp = state.jsonPath.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
  const r = await window.wcca.archiveToLibrary(fp);
  log(`> ${r.msg}`);
  $("overlay-status").textContent = r.msg;
};

function applyZoom() {
  overlay.canvas.style.transform = `scale(${overlay.scale})`;
  overlay.canvas.style.transformOrigin = "top left";
}

$("btn-save-json").onclick = async () => {
  try {
    JSON.parse($("json-text").value);
  } catch (e) {
    $("json-status").textContent = "JSON 格式错误: " + e.message;
    return;
  }
  await window.wcca.writeFile(state.jsonPath, $("json-text").value);
  $("json-status").textContent = "已保存";
};

// ---------- ③ WCCA 分析 ----------
$("btn-analyze").onclick = () => withBusy($("btn-analyze"), async () => {
  await $("btn-save-json").onclick(); // 先保存编辑
  log(`> WCCA 分析: ${state.jsonPath}`);
  const r = await window.wcca.analyze(state.jsonPath, collectParams());
  if (r.reportPath) await showReport(r.reportPath);
  log(r.code === 0 ? "✓ 分析完成" : `✗ 分析失败(code=${r.code})`);
});

function collectParams() {
  return {
    tempMin: $("p-temp-min").value,
    tempMax: $("p-temp-max").value,
    rTol: $("p-rtol").value,
    tcr: $("p-tcr").value,
    aging: $("p-aging").value,
    load: $("p-load").value,
  };
}

// ---------- 报告展示 ----------
async function showReport(p) {
  const jsonPath = state.jsonPath;
  const md = await window.wcca.readFile(p);
  if (state.jsonPath !== jsonPath) return;
  $("report").innerHTML = mdToHtml(md);
  // xxx.wcca.md → xxx.wcca.json;档案结构 wcca.md → wcca.json,两种命名通吃
  await loadWccaResults(p.replace(/\.md$/, ".json"));
}

// 解析 .wcca.json 到 overlay.results(tp_id -> 结果)
function applyResultsJson(raw) {
  const data = JSON.parse(raw);
  overlay.results = {};
  for (const list of Object.values(data.results || data)) {
    if (!Array.isArray(list)) continue;
    for (const r of list) if (r.tp_id) overlay.results[r.tp_id] = r;
  }
  return Object.keys(overlay.results).length;
}

// 分析完成后:结果叠回图上(TP 电压徽章/风险红框/hover 误差分解)
// 入参为 wcca.json 结果文件路径
async function loadWccaResults(resultsJsonPath) {
  try {
    const jsonPath = state.jsonPath;
    const raw = await window.wcca.readFile(resultsJsonPath);
    if (state.jsonPath !== jsonPath) return;
    const n = applyResultsJson(raw);
    const warns = Object.values(overlay.results).filter(r => r.warnings?.length).length;
    log(`> 分析结果已叠回图上: ${n} 个 TP${warns ? `,⚠️ ${warns} 个风险项` : ""}`);
    if (overlay.img) drawOverlay();
  } catch (e) {
    log(`> 结果叠加跳过(无数值 JSON): ${e.message}`);
  }
}

// 加载图纸时:若旁边已有分析结果则一并恢复(如应用重启后)
async function tryLoadSiblingResults(jsonPath) {
  const dir = jsonPath.replace(/[\\/][^\\/]+$/, "");
  const candidates = [...new Set([
    dir + "/wcca.json",  // 档案结构:同目录
    jsonPath.replace(/\.extraction\.json$/, ".wcca.json"),
    jsonPath.replace(/\.json$/, ".wcca.json"),
  ])];
  for (const c of candidates) {
    if (!(await window.wcca.fileExists(c))) continue;
    try {
      const raw = await window.wcca.readFile(c);
      if (state.jsonPath !== jsonPath) return;
      const n = applyResultsJson(raw);
      log(`> 已恢复分析结果叠加: ${n} 个 TP`);
      return;
    } catch { /* 尝试下一个候选路径 */ }
  }
  if (state.jsonPath === jsonPath) overlay.results = {}; // 新图无结果,清空防旧数据污染
}

// 极简 Markdown 渲染(标题/表格/列表/加粗/引用),够用即可
function mdToHtml(md) {
  const esc = (s) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const inline = (s) =>
    esc(s)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/`(.+?)`/g, "<code>$1</code>");
  const lines = md.split("\n");
  let html = "", inTable = false, inList = false;
  const closeBlocks = () => {
    if (inTable) { html += "</table>"; inTable = false; }
    if (inList) { html += "</ul>"; inList = false; }
  };
  for (const line of lines) {
    if (/^\|.*\|$/.test(line.trim())) {
      if (/^\|[\s:-]+\|$/.test(line.trim().replace(/\|[^|]*\|/g, "|"))) continue;
      const cells = line.trim().slice(1, -1).split("|").map((c) => inline(c.trim()));
      if (!inTable) { closeBlocks(); html += "<table>"; inTable = true;
        html += "<tr>" + cells.map((c) => `<th>${c}</th>`).join("") + "</tr>";
      } else {
        html += "<tr>" + cells.map((c) => `<td>${c}</td>`).join("") + "</tr>";
      }
      continue;
    }
    if (line.startsWith("- ")) {
      if (!inList) { closeBlocks(); html += "<ul>"; inList = true; }
      html += `<li>${inline(line.slice(2))}</li>`;
      continue;
    }
    closeBlocks();
    if (line.startsWith("### ")) html += `<h3>${inline(line.slice(4))}</h3>`;
    else if (line.startsWith("## ")) html += `<h2>${inline(line.slice(3))}</h2>`;
    else if (line.startsWith("# ")) html += `<h1>${inline(line.slice(2))}</h1>`;
    else if (line.startsWith("> ")) html += `<blockquote>${inline(line.slice(2))}</blockquote>`;
    else if (line.trim() === "---") html += "<hr />";
    else if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  closeBlocks();
  return html;
}

// ---------- 工具 ----------
async function withBusy(btn, fn) {
  btn.disabled = true;
  try {
    await fn();
  } catch (error) {
    log(`✗ ${error.message}`);
  } finally {
    btn.disabled = false;
  }
}

// ---------- 标签页切换 ----------
document.querySelectorAll(".tab").forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    tab.classList.add("active");
    $(`tab-${tab.dataset.tab}`).classList.add("active");
  };
});

// ---------- 原理图叠加显示 ----------
const overlay = {
  canvas: $("overlay-canvas"),
  ctx: null,
  img: null,
  imgPath: null,
  data: null,
  kb: {},           // 器件知识库(components_db.json)
  results: {},      // tp_id -> WCCA 结果(.wcca.json)
  blinkOn: true,    // 风险框闪烁相位
  hoverComp: null,  // 当前悬停器件(闪烁重绘时保持 hover 卡片)
  scale: 1.0,
  offsetX: 0,
  offsetY: 0,
  components: []
};

async function initOverlay() {
  overlay.ctx = overlay.canvas.getContext("2d");
  overlay.canvas.addEventListener("mousemove", onOverlayHover);
  overlay.canvas.addEventListener("mouseleave", () => {
    overlay.hoverComp = null;
    $("overlay-status").textContent = overlay.data ?
      `${overlay.components.length} 个器件` : "未加载";
    drawOverlay();
  });
  // 风险框告警闪烁:500ms 切换相位,仅当图上存在风险项时重绘
  setInterval(() => {
    if (!overlay.img) return;
    const hasRisk = overlay.components.some(
      c => overlay.results?.[c.ref]?.warnings?.length);
    if (!hasRisk) return;
    overlay.blinkOn = !overlay.blinkOn;
    drawOverlay(overlay.hoverComp);
  }, 500);
  // 加载器件知识库(Phase 2);KB 就绪后若已有图纸则重算重绘
  try {
    const txt = await window.wcca.readComponentsDb();
    overlay.kb = txt ? JSON.parse(txt) : {};
    const n = Object.keys(overlay.kb).filter(k => !k.startsWith("_")).length;
    log(`> 器件知识库已加载: ${n} 个型号`);
  } catch (e) {
    overlay.kb = {};
    log(`> 器件知识库加载失败: ${e.message}`);
  }
  if (overlay.data) { extractComponents(); drawOverlay(); }
}

// 知识库查询:精确匹配 → 包含匹配(图中型号可能带料号前缀)
function kbLookup(part) {
  if (!part) return null;
  if (overlay.kb[part]) return overlay.kb[part];
  const keys = Object.keys(overlay.kb).filter(k => !k.startsWith("_"));
  const hit = keys.find(k => part.includes(k));
  return hit ? overlay.kb[hit] : null;
}

function extractComponents() {
  overlay.components = [];
  if (!overlay.data?.blocks) return;
  for (const block of overlay.data.blocks) {
    for (const comp of block.components || []) {
      if (comp.bbox && comp.ref) {
        overlay.components.push({
          ref: comp.ref,
          part: comp.part || "",
          bbox: comp.bbox,
          role: comp.role || "",
          blockName: block.name,
          kbEntry: kbLookup(comp.part)
        });
      }
    }
    for (const tp of block.test_points || []) {
      if (tp.bbox && tp.id) {
        overlay.components.push({
          ref: tp.id,
          part: "TP",
          bbox: tp.bbox,
          role: "testpoint",
          blockName: block.name,
          kbEntry: null
        });
      }
    }
  }
}

function drawOverlay(hoverComp = null) {
  if (!overlay.img || !overlay.ctx) return;
  const ctx = overlay.ctx;
  ctx.clearRect(0, 0, overlay.canvas.width, overlay.canvas.height);
  ctx.drawImage(overlay.img, 0, 0);

  for (const comp of overlay.components) {
    const [x, y, w, h] = comp.bbox;
    const isHover = hoverComp === comp;

    // 知识库状态:绿=已收录/TP,黄=有型号未收录,灰=无型号;红色专属风险项
    let color = comp.part === "TP" ? "#10b981"
      : !comp.part ? "#94a3b8"
      : comp.kbEntry ? "#10b981" : "#f59e0b";
    const res = overlay.results?.[comp.ref];
    const hasWarn = res?.warnings?.length > 0;
    if (hasWarn) color = "#dc2626"; // 分析有风险项:红框加粗

    // 风险项闪烁:熄灭相位跳过边框和标签(电压徽章常亮保证可读)
    const blinkOff = hasWarn && !overlay.blinkOn;
    if (!blinkOff) {
      ctx.strokeStyle = color;
      ctx.lineWidth = isHover || hasWarn ? 3 : 2;
      ctx.strokeRect(x, y, w, h);

      // 标签背景(TP 只显示位号;风险项加 ⚠️)
      const label = (comp.part === "TP" ? comp.ref
        : `${comp.ref}${comp.part ? ": " + comp.part : ""}`) + (hasWarn ? " ⚠️" : "");
      ctx.font = "12px sans-serif";
      const metrics = ctx.measureText(label);
      ctx.fillStyle = color;
      ctx.fillRect(x, y - 18, metrics.width + 8, 18);

      // 标签文字
      ctx.fillStyle = "#fff";
      ctx.fillText(label, x + 4, y - 5);
    }

    // TP 电压范围徽章(WCCA 结果叠回图上)
    if (res) {
      const range = `${res.eva_min.toFixed(2)}~${res.eva_max.toFixed(2)}V`;
      ctx.font = "10px sans-serif";
      const rw = ctx.measureText(range).width + 8;
      ctx.fillStyle = hasWarn ? "rgba(220,38,38,0.9)" : "rgba(15,23,42,0.85)";
      ctx.fillRect(x, y + h + 3, rw, 14);
      ctx.fillStyle = "#fff";
      ctx.fillText(range, x + 4, y + h + 13);
    }

    // hover:引脚投影 + 信息卡(Phase 2)
    if (isHover) drawHoverDetails(comp);
  }
}

// hover 详情:按 CAD 符号布局把引脚名投影到框两侧,并显示信息卡
function drawHoverDetails(comp) {
  const ctx = overlay.ctx;
  const [x, y, w, h] = comp.bbox;
  const entry = comp.kbEntry;

  // ① 引脚投影
  if (entry?.symbol_pins?.length) {
    const left = entry.symbol_pins.filter(p => p.side !== "right");
    const right = entry.symbol_pins.filter(p => p.side === "right");
    ctx.font = "10px sans-serif";
    const drawSide = (list, isLeft) => {
      list.forEach((p, i) => {
        const py = y + ((i + 1) / (list.length + 1)) * h;
        ctx.strokeStyle = "#2563eb";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(isLeft ? x - 8 : x + w, py);
        ctx.lineTo(isLeft ? x : x + w + 8, py);
        ctx.stroke();
        ctx.fillStyle = "#1e40af";
        ctx.textAlign = isLeft ? "right" : "left";
        ctx.fillText(`${p.num}·${p.name}`, isLeft ? x - 11 : x + w + 11, py + 3);
      });
    };
    drawSide(left, true);
    drawSide(right, false);
    ctx.textAlign = "left";
  }

  // ② 信息卡(贴框下沿,越界则翻到上方/左移;有电压徽章时再下移避让)
  const lines = [];
  const res = overlay.results?.[comp.ref];
  if (res) {
    lines.push(`标称 ${res.nominal.toFixed(3)}V | EVA ${res.eva_min.toFixed(3)}~${res.eva_max.toFixed(3)}V`);
    lines.push(`RSS ${res.rss_min.toFixed(3)}~${res.rss_max.toFixed(3)}V`);
    for (const c of (res.contributors || []).slice(0, 5)) lines.push(`• ${c}`);
    for (const w of res.warnings || []) lines.push(`⚠️ ${w}`);
  } else if (entry) {
    lines.push(`${entry.package || ""} ${entry.desc || ""}`.trim());
    const host = (entry.datasheet || "").match(/^https?:\/\/([^/]+)/);
    if (host) lines.push(`📄 ${host[1]}`);
  } else if (comp.part && comp.part !== "TP") {
    lines.push("知识库未收录(可补充 components_db.json)");
  }
  if (comp.role && comp.role !== "testpoint") lines.push(`role: ${comp.role}`);
  if (!lines.length) return;

  ctx.font = "11px sans-serif";
  const lineH = 15;
  const width = Math.max(...lines.map(l => ctx.measureText(l).width)) + 10;
  const boxH = lines.length * lineH + 8;
  let boxX = Math.min(x, overlay.canvas.width - width);
  let boxY = y + h + 4 + (res ? 16 : 0);
  if (boxY + boxH > overlay.canvas.height) boxY = y - boxH - 4;
  ctx.fillStyle = "rgba(37, 99, 235, 0.92)";
  ctx.fillRect(boxX, boxY, width, boxH);
  ctx.fillStyle = "#fff";
  lines.forEach((l, i) => ctx.fillText(l, boxX + 5, boxY + 13 + i * lineH));
}

function onOverlayHover(e) {
  const rect = overlay.canvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) / overlay.scale;
  const y = (e.clientY - rect.top) / overlay.scale;

  let found = null;
  for (const comp of overlay.components) {
    const [cx, cy, cw, ch] = comp.bbox;
    if (x >= cx && x <= cx + cw && y >= cy && y <= cy + ch) {
      found = comp;
      break;
    }
  }
  overlay.hoverComp = found; // 记录悬停,闪烁重绘时保持卡片

  if (found) {
    $("overlay-status").textContent = found.kbEntry
      ? `${found.ref}: ${found.part} — ${found.kbEntry.desc || ""}`
      : `${found.ref}: ${found.part || "未知"} (${found.blockName})`;
    drawOverlay(found);
  } else {
    $("overlay-status").textContent = `${overlay.components.length} 个器件`;
    drawOverlay();
  }
}

// 页面加载完成后初始化
window.addEventListener("DOMContentLoaded", initOverlay);

// ---------- 图纸柜(标签页 3) ----------
let libraryRenderVersion = 0;

async function renderLibrary() {
  const version = ++libraryRenderVersion;
  const [cards, stats] = await Promise.all([
    window.wcca.listArchives(), window.wcca.indexStats()]);
  if (version !== libraryRenderVersion) return;
  $("lib-stats").textContent =
    `索引共 ${stats.total} 张(已分析 ${stats.analyzed} / 仅登记 ${stats.indexed})`;
  const grid = $("lib-grid");
  grid.innerHTML = "";
  if (!cards.length) {
    grid.innerHTML = `<p class="muted" style="padding:20px">暂无档案。分析过的图纸会自动出现在这里。</p>`;
    return;
  }
  for (const c of cards) {
    const el = document.createElement("div");
    el.className = "lib-card" + (c.riskCount ? " risk" : "");
    el.innerHTML = `
      <div class="lib-thumb-placeholder">🖼️</div>
      <div class="lib-info">
        <div class="lib-card-heading">
          <div class="lib-fp">${c.fp}</div>
          <button class="lib-delete" type="button" title="永久删除此档案" aria-label="永久删除档案 ${c.fp}">删除</button>
        </div>
        <div>${c.compCount} 器件 · ${c.tpCount} TP</div>
        <div class="lib-badges">
          <span class="lib-badge where-${c.where}">${c.where === "library" ? "📚 图纸柜" : "🔧 工作台"}</span>
          ${c.riskCount ? `<span class="lib-badge risk">⚠️ ${c.riskCount} 风险</span>`
                        : `<span class="lib-badge ok">✓ 无风险</span>`}
        </div>
      </div>`;
    el.onclick = () => openArchiveCard(c);
    el.querySelector(".lib-delete").onclick = async (event) => {
      event.stopPropagation();
      await deleteArchiveCard(c, event.currentTarget);
    };
    grid.appendChild(el);
    if (c.hasImage) fillThumb(el, c); // 异步填缩略图
  }
}

function clearDeletedArchive(result) {
  const normalize = (p) => p?.replace(/\\/g, "/").toLowerCase();
  const insideArchive = (p) => normalize(p)?.startsWith(normalize(result.archiveDir) + "/");
  if (insideArchive(state.imagePath)) {
    state.imagePath = null;
    $("image-path").textContent = "";
    $("image-preview").removeAttribute("src");
    $("image-preview").classList.add("hidden");
    for (const id of ["btn-extract", "btn-run-full", "btn-copilot"]) $(id).disabled = true;
  }
  if (normalize(state.jsonPath) !== normalize(result.jsonPath)) return;
  state.jsonPath = null;
  $("json-path").textContent = "";
  $("json-text").value = "";
  $("json-status").textContent = "";
  $("json-status").style.color = "";
  $("btn-save-json").disabled = true;
  $("btn-analyze").disabled = true;
  $("report").innerHTML = '<p class="muted">报告生成后显示在这里</p>';
  if (overlay.img) {
    overlay.img.onload = null;
    overlay.img.onerror = null;
  }
  Object.assign(overlay, {
    img: null, imgPath: null, data: null, results: {}, components: [],
    hoverComp: null, scale: 1, blinkOn: true,
  });
  overlay.canvas.width = 300;
  overlay.canvas.height = 150;
  applyZoom();
  $("overlay-status").textContent = "等待分析流程加载图纸...";
}

async function deleteArchiveCard(card, button) {
  button.disabled = true;
  try {
    const result = await window.wcca.deleteArchive(card.fp, card.where);
    if (!result.deleted) return;
    clearDeletedArchive(result);
    await renderLibrary();
    await runArchiveSearch();
    if (!result.ok) throw new Error(result.error);
    const message = `已永久删除档案 ${card.fp}`;
    log(`> ${message}`);
    if (!$("lib-search").value.trim()) $("lib-results").textContent = message;
  } catch (error) {
    const message = `✗ 删除失败: ${error.message}`;
    log(message);
    $("lib-results").textContent = message;
  } finally {
    button.disabled = false;
  }
}

async function fillThumb(el, c) {
  try {
    const root = c.where === "library" ? "library" : "copilot_outbox";
    // 通过档案 JSON 路径推导原图,复用 readFileBase64
    const jsonPath = await window.wcca.openArchive(c.fp, c.where);
    if (!jsonPath) return;
    const imgPath = jsonPath.replace(/[\\/]extraction\.json$/, "\\original.png");
    const b64 = await window.wcca.readFileBase64(imgPath);
    const img = document.createElement("img");
    img.className = "lib-thumb";
    img.src = "data:image/png;base64," + b64;
    el.replaceChild(img, el.firstChild);
  } catch { /* 缩略图失败保留占位 */ }
}

async function openArchiveCard(c) {
  const p = await window.wcca.openArchive(c.fp, c.where);
  if (!p) { log(`> 档案 ${c.fp} 打不开`); return; }
  await loadJson(p); // loadJson 自动同步叠加视图
  document.querySelector('.tab[data-tab="overlay"]').click();
  log(`> 已从${c.where === "library" ? "图纸柜" : "工作台"}载入: ${c.fp}`);
}

// 器件检索
let searchTimer = null;
let searchVersion = 0;
$("lib-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runArchiveSearch, 300);
});
async function runArchiveSearch() {
  const version = ++searchVersion;
  const q = $("lib-search").value.trim();
  const box = $("lib-results");
  if (!q) { box.textContent = ""; return; }
  const hits = await window.wcca.searchArchives(q);
  if (version !== searchVersion || q !== $("lib-search").value.trim()) return;
  if (!hits.length) { box.textContent = `「${q}」:所有已分析图纸中未找到`; return; }
  box.innerHTML = "";
  const head = document.createElement("div");
  head.textContent = `「${q}」命中 ${hits.length} 张图纸:`;
  box.appendChild(head);
  for (const h of hits) {
    const item = document.createElement("div");
    item.style.cssText = "cursor:pointer;color:#2563eb;padding:2px 0";
    item.textContent = `  ${h.fp} (${h.where === "library" ? "图纸柜" : "工作台"}) — ${h.matches.join(", ")}`;
    item.onclick = () => openArchiveCard(h);
    box.appendChild(item);
  }
}

$("btn-lib-refresh").onclick = renderLibrary;
$("btn-lib-scan").onclick = async () => {
  $("lib-stats").textContent = "扫描中...";
  const r = await window.wcca.scanFolder();
  if (!r) { renderLibrary(); return; }
  log(`> 扫描完成: ${r.scanned} 张图片,新登记 ${r.added},已存在 ${r.known}${r.truncated ? "(已达 5000 上限截断)" : ""}`);
  renderLibrary();
};

// 每次切到图纸柜自动刷新
document.querySelector('.tab[data-tab="library"]').addEventListener("click", renderLibrary);

// ---------- PDF 整本导入(页级指纹 + 分拣) ----------
const pdfState = { docFp: null, path: null, doc: null, pages: [] };
// pages[i] = { no, selected, analyzed, pageFp, hiSaved }

$("btn-pick-pdf").onclick = () => withBusy($("btn-pick-pdf"), async () => {
  const p = await window.wcca.pickFile([
    { name: "原理图 PDF", extensions: ["pdf"] }]);
  if (!p) return;
  log(`> 导入 PDF: ${p}`);
  const info = await window.wcca.pdfOpen(p);
  pdfState.docFp = info.docFp;
  pdfState.path = p;
  pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
  const data = Uint8Array.from(atob(info.base64), (c) => c.charCodeAt(0));
  pdfState.doc = await pdfjsLib.getDocument({ data }).promise;
  const n = pdfState.doc.numPages;
  pdfState.pages = Array.from({ length: n }, (_, i) =>
    ({ no: i + 1, selected: true, analyzed: false, pageFp: null, hiSaved: false }));
  log(`> PDF 共 ${n} 页(指纹 ${info.docFp}),正在渲染预览...`);
  openPdfModal();
});

function openPdfModal() {
  $("pdf-modal").style.display = "flex";
  $("pdf-title").textContent =
    `PDF 分拣:${pdfState.path.split("\\").pop()}(共 ${pdfState.pages.length} 页)`;
  const grid = $("pdf-grid");
  grid.innerHTML = "";
  for (const pg of pdfState.pages) {
    const card = document.createElement("div");
    card.id = `pdf-card-${pg.no}`;
    card.style.cssText = "border:2px solid #cbd5e1;border-radius:8px;padding:6px;cursor:pointer;background:#fff";
    card.innerHTML = `
      <canvas style="width:100%;background:#f8fafc"></canvas>
      <div style="display:flex;justify-content:space-between;font-size:12px;padding-top:4px">
        <span>第 ${pg.no} 页</span><span class="pdf-badge muted">…</span>
      </div>`;
    card.onclick = () => {
      pg.selected = !pg.selected;
      card.style.borderColor = pg.selected ? "#2563eb" : "#e2e8f0";
      card.style.opacity = pg.selected ? "1" : "0.45";
    };
    grid.appendChild(card);
  }
  renderAllPages(); // 后台逐页:缩略图 + 高清落盘 + 查已分析
}

// 逐页串行渲染:先缩略图显示,再高清 PNG 落盘算指纹,已分析的亮徽标
async function renderAllPages() {
  let done = 0;
  for (const pg of pdfState.pages) {
    const card = $(`pdf-card-${pg.no}`);
    if (!card) return; // 模态已关
    try {
      const page = await pdfState.doc.getPage(pg.no);
      // ① 缩略图
      const vp0 = page.getViewport({ scale: 1.0 });
      const thumbScale = 160 / vp0.height;
      const canvas = card.querySelector("canvas");
      const ctx = canvas.getContext("2d");
      const vpT = page.getViewport({ scale: thumbScale });
      canvas.width = vpT.width; canvas.height = vpT.height;
      await page.render({ canvasContext: ctx, viewport: vpT }).promise;
      // ② 高清落盘(分析用,2x)
      const hi = document.createElement("canvas");
      const vpH = page.getViewport({ scale: 2.0 });
      hi.width = vpH.width; hi.height = vpH.height;
      await page.render({ canvasContext: hi.getContext("2d"), viewport: vpH }).promise;
      const b64 = hi.toDataURL("image/png").split(",")[1];
      const r = await window.wcca.pdfSavePage(
        pdfState.docFp, pg.no, b64, pdfState.path);
      pg.pageFp = r.pageFp; pg.analyzed = r.analyzed; pg.hiSaved = true;
      const badge = card.querySelector(".pdf-badge");
      if (r.analyzed) {
        badge.textContent = "✓ 已分析"; badge.style.color = "#059669";
        pg.selected = false;
        card.style.borderColor = "#e2e8f0"; card.style.opacity = "0.45";
      } else {
        badge.textContent = "待分析"; badge.style.color = "#d97706";
      }
      pg.selected = !r.analyzed;
      card.style.borderColor = pg.selected ? "#2563eb" : "#e2e8f0";
      card.style.opacity = pg.selected ? "1" : "0.45";
    } catch (e) {
      const badge = card.querySelector(".pdf-badge");
      if (badge) { badge.textContent = "渲染失败"; badge.style.color = "#dc2626"; }
    }
    $("pdf-progress").textContent = `渲染 ${++done}/${pdfState.pages.length}`;
  }
  log(`> PDF 预览完成:${pdfState.pages.filter(p => p.analyzed).length} 页已分析过(自动不勾选)`);
}

$("pdf-select-all").onclick = () => pdfState.pages.forEach((p, i) => {
  p.selected = true;
  const c = $(`pdf-card-${p.no}`);
  if (c) { c.style.borderColor = "#2563eb"; c.style.opacity = "1"; }
});
$("pdf-select-none").onclick = () => pdfState.pages.forEach((p) => {
  p.selected = false;
  const c = $(`pdf-card-${p.no}`);
  if (c) { c.style.borderColor = "#e2e8f0"; c.style.opacity = "0.45"; }
});
$("pdf-close").onclick = () => { $("pdf-modal").style.display = "none"; };

$("pdf-send").onclick = () => withBusy($("pdf-send"), async () => {
  // 等未完成的页渲完
  const wait = pdfState.pages.filter(p => p.selected && !p.hiSaved);
  if (wait.length) { $("pdf-progress").textContent = "等待渲染完成..."; return; }
  const nos = pdfState.pages.filter(p => p.selected).map(p => p.no);
  if (!nos.length) { $("pdf-progress").textContent = "未选中任何页"; return; }
  const r = await window.wcca.pdfSendPages(pdfState.docFp, nos);
  handleStatus(r.status);
  log(`> 已送 ${r.sent.length} 页进 inbox${r.skipped.length ? `,${r.skipped.length} 页已分析直接调档` : ""}`);
  log("> 已连接,正在逐页处理;主界面保持可见,结果陆续出现在图纸柜");
  $("pdf-modal").style.display = "none";
});
