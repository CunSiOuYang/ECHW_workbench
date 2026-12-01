// 渲染进程:页面交互逻辑
const $ = (id) => document.getElementById(id);

const state = {
  imagePath: null, jsonPath: null, systemState: "unknown", uiReady: false, latestStatus: null,
  statusSequence: 0,
  sourceSequence: 0,
  imagePaths: [], activeTask: null, savedJson: "",
  imageActions: false,
  previewSources: [], previewTask: null, previewSourceId: null, awaitingSubmit: false,
  pdfSelection: null,
  sourcePurposes: {},
  additionalSources: [],
};

// ---------- 日志 ----------
function appendLog(text) {
  for (const id of ["log", "waiting-log"]) {
    const output = $(id);
    output.textContent = (output.textContent + text).slice(-200000);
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
function updateSourcePreview(imagePath, label, imageActions) {
  state.imageActions = imageActions;
  state.imagePath = imageActions ? imagePath : null;
  $("image-path").textContent = label;
  const img = $("image-preview");
  if (imagePath) {
    img.src = "file:///" + imagePath.replace(/\\/g, "/");
    img.classList.remove("hidden");
  } else {
    img.removeAttribute("src");
    img.classList.add("hidden");
  }
  const joint = imageActions && state.imagePaths.length > 1;
  const pdfCount = state.pdfSelection?.pageNos.length || 0;
  $("btn-extract").disabled = !imageActions || joint;
  $("btn-run-full").disabled = !imageActions || joint;
  $("btn-copilot").disabled = !imageActions && !pdfCount;
  $("btn-copilot").textContent = window.WorkflowUI?.enabled ? "识图并准备资料" : "开始 WCCA 分析";
}

$("btn-pick-image").onclick = () => withBusy($("btn-pick-image"), async () => {
  await selectImages(await window.wcca.pickImages());
});

async function selectImages(paths) {
  if (!paths.length) return;
  if (window.WorkflowUI?.enabled && !await window.WorkflowUI.prepareNavigation()) return;
  if (!window.WorkflowUI?.enabled && state.jsonPath && $("json-text").value !== state.savedJson &&
      !(await window.wcca.confirmDiscard())) return;
  resetAnalysisView();
  state.sourceSequence++;
  state.imagePaths = paths;
  state.activeTask = null;
  state.awaitingSubmit = true;
  state.previewSources = [];
  state.previewTask = null;
  state.previewSourceId = null;
  state.pdfSelection = null;
  state.sourcePurposes = {};
  state.additionalSources = [];
  const previousDoc = replacePdfDocument(null);
  $("pdf-modal").style.display = "none";
  $("btn-pdf-pages").classList.add("hidden");
  $("pdf-render-status").textContent = "";
  updateSourcePreview(paths[0], paths.length > 1 ? `已选择 ${paths.length} 张图 · ${paths[0]}` : paths[0], true);
  renderSourceList();
  if (previousDoc) await previousDoc.destroy();
}

$("btn-import-schematic").onclick = async () => {
  const launchers = ["btn-import-schematic", "btn-new-schematic", "btn-replace-schematic"].map($);
  if (launchers.some(button => button.disabled)) return;
  launchers.forEach(button => { button.disabled = true; });
  window.WorkflowUI?.clearError();
  try {
    const files = await window.wcca.pickImages(true);
    if (!files.length) return;
    const pdf = files.find(file => /\.pdf$/i.test(file));
    if (pdf && files.length !== 1) throw new Error("请选一份 PDF，或同时选多张图片。需要搭配的 BOM 可在“导入选项”中添加。");
    if (pdf) await selectPdf(pdf);
    else await selectImages(files);
  } catch (error) {
    window.WorkflowUI?.showError(error);
  } finally {
    launchers.forEach(button => { button.disabled = false; });
  }
};

function renderSourceList() {
  $("source-list").replaceChildren();
  const archived = state.previewSources.length > 0;
  const sources = [...(archived ? state.previewSources : state.imagePaths.map(p =>
    ({ id: p, imagePath: p, name: p.split(/[\\/]/).pop() }))),
    ...(window.WorkflowUI?.enabled && state.awaitingSubmit ? state.additionalSources : [])];
  const pdf = sources.some(source => source.pdf);
  $("source-hint").textContent = pdf
    ? state.awaitingSubmit ? `已确认 ${sources.length} 页，尚未提交。`
    : sources.length > 1
      ? `本次选择 ${sources.length} 页，作为同一套电路联合分析；点击缩略图与叠加视图同步切换。`
      : "本次为 PDF 单页分析。"
    : state.imagePaths.length > 1 && !archived
    ? "这些图片作为同一套电路联合提取;跨图连接核对后再运行 WCCA。API 单图入口暂不用于联合任务。" : "";
  if (sources.length < 2 && !window.WorkflowUI?.enabled) return;
  for (const source of sources) {
    const button = document.createElement("button");
    button.className = (archived ? source.id === state.previewSourceId
      : source.imagePath === state.imagePath) ? "active" : "ghost";
    button.dataset.sourceId = source.id;
    button.title = source.name;
    const img = document.createElement("img");
    const thumbnail = source.pdf?.doc_fp === pdfState.docFp
      ? pdfState.pages.find(page => page.no === source.pdf.page_no)?.thumbnail : null;
    img.src = thumbnail || "file:///" + source.imagePath.replace(/\\/g, "/");
    img.loading = "lazy";
    img.decoding = "async";
    const followed = source.pdf?.upstream_reference;
    if (followed) button.title = `由 PDF 第 ${followed.from_page_no} 页追查：${followed.reference}`;
    button.append(img, document.createTextNode(`${source.name}${followed ? " · 自动补看" : ""}`));
    button.onclick = () => {
      if (archived && state.jsonPath && overlay.jsonPath === state.jsonPath &&
          state.previewTask === state.jsonPath.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop() &&
          overlay.data?.sources?.some(s => s.id === source.id)) {
        selectOverlaySource(source.id).catch(error => log(`> 切换原图失败: ${error.message}`));
        return;
      }
      state.previewSourceId = source.id;
      updateSourcePreview(source.imagePath, archived ? source.name
        : `已选择 ${state.imagePaths.length} 张图 · ${source.imagePath}`, !archived);
      renderSourceList();
    };
    if (window.WorkflowUI?.enabled && state.awaitingSubmit) {
      const row = document.createElement("div");
      row.className = "source-purpose";
      const purpose = document.createElement("select");
      const key = source.pdf ? `${source.pdf.doc_fp}:${source.pdf.page_no}` : source.imagePath;
      purpose.setAttribute("aria-label", `${source.name} 用途`);
      purpose.add(new Option("分析电路图", "circuit"));
      purpose.add(new Option("BOM 物料表", "bom"));
      purpose.add(new Option("不使用", "ignore"));
      purpose.value = state.sourcePurposes[key] || source.purpose || "circuit";
      purpose.onchange = () => {
        state.sourcePurposes[key] = purpose.value;
        window.WorkflowUI.renderImportStep();
      };
      row.append(button, purpose);
      $("source-list").appendChild(row);
    } else $("source-list").appendChild(button);
  }
  window.WorkflowUI?.renderImportStep();
}

// ---------- 交给 Copilot(人工回环,免 API) ----------
$("btn-copilot").onclick = () => withBusy($("btn-copilot"), async () => {
  const sequence = state.sourceSequence;
  if (window.WorkflowUI?.enabled) {
    await window.WorkflowUI.submitSources(sequence);
    return;
  }
  if (state.pdfSelection) {
    await submitSelectedPdf(sequence);
    return;
  }
  if (state.imagePaths.length > 1) {
    const r = await window.wcca.sendJointToCopilot([...state.imagePaths], window.WorkflowUI?.enabled
      ? state.imagePaths.map(image => state.sourcePurposes[image] || "circuit") : undefined);
    handleStatus(r.status);
    log(`> 联合任务 ${r.fingerprint}: ${r.sources.length} 张原图,${r.alreadyDone ? "已有档案" : r.alreadyQueued ? "已在队列中" : "已提交"}`);
    if (sequence !== state.sourceSequence) return;
    state.activeTask = r.fingerprint;
    state.awaitingSubmit = false;
    if (r.alreadyDone) await loadJson(r.existingJson);
    return;
  }
  if (window.WorkflowUI?.enabled && state.sourcePurposes[state.imagePath] === "bom") throw new Error("请同时选择需要分析的电路图");
  const r = await window.wcca.sendToCopilot(state.imagePath);
  if (r.status) handleStatus(r.status);
  if (sequence !== state.sourceSequence) return;
  state.activeTask = r.fingerprint;
  state.awaitingSubmit = false;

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
  state.latestStatus = status;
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
      badge.textContent = status.task_state === "queued" || status.progress?.stage === "awaiting_acceptance"
        ? "🔵 已连接 · 等待接手" : "🔵 已连接 · 处理中";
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
  window.WorkflowUI?.renderImportStep();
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

async function handleOutboxJson(p) {
  const fp = p.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
  if (state.awaitingSubmit || (state.activeTask && fp !== state.activeTask)) {
    log("> 其他任务已完成,可在图纸柜打开;保留当前选择和分析任务");
    return;
  }
  if (state.jsonPath === p) {
    const sequence = state.sourceSequence;
    const content = await window.wcca.readFile(p);
    if (sequence !== state.sourceSequence || state.jsonPath !== p || state.awaitingSubmit) return;
    // Saving the current JSON also triggers fs.watch; do not reload our own unchanged content.
    if (content === state.savedJson) return;
    if ($("json-text").value !== state.savedJson) {
      log("> 当前 JSON 有未保存修改,保留编辑内容;新结果已落盘");
      return;
    }
  }
  log(`✓ 收到 Copilot 结果: ${p}`);
  await loadJson(p, { submitted: true });
}
window.wcca.onOutboxJson(p => handleOutboxJson(p).catch(error =>
  log(`> 读取提取结果失败: ${error.message}`)));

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

async function loadJson(p, { submitted = false } = {}) {
  if (window.WorkflowUI?.enabled && state.jsonPath !== p && !await window.WorkflowUI.prepareNavigation()) return false;
  if (!window.WorkflowUI?.enabled && state.jsonPath && state.jsonPath !== p && $("json-text").value !== state.savedJson) {
    if (!(await window.wcca.confirmDiscard())) return false;
  }
  const fp = p.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
  if (state.pdfSelection && (state.awaitingSubmit || state.previewTask !== fp)) {
    state.pdfSelection = null;
  }
  state.jsonPath = p;
  state.savedJson = "";
  state.activeTask = p.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
  state.awaitingSubmit = false;
  $("json-path").textContent = p;
  $("report").innerHTML = '<p class="muted">报告生成后显示在这里</p>';
  const content = await window.wcca.readFile(p);
  if (state.jsonPath !== p) return;
  $("json-text").value = content;
  state.savedJson = content;
  $("btn-save-json").disabled = false;
  $("btn-analyze").disabled = false;

  // 空结果智能提示:blocks 为空时直接告知用户,无需点"分析"才发现
  try {
    const data = JSON.parse(content);
    if (Array.isArray(data.blocks) && data.blocks.length === 0) {
      log("ℹ️ 本次识图未建立受支持的电源模块，不代表原图没有电源电路");
      if (data.analysis_note) log(`   ${data.analysis_note}`);
      $("btn-analyze").disabled = true;  // 空结果禁用分析按钮
      $("json-status").textContent = "⚠️ 未建立电源模型";
      $("json-status").style.color = "#d97706";
      // 报告区同步显示说明
      $("report").innerHTML = `
        <div style="padding:20px;background:#fef3c7;border-radius:6px;border-left:4px solid #d97706">
          <h3 style="margin-top:0;color:#92400e">📋 本次没有可计算的电源模型</h3>
          <p style="color:#78350f;line-height:1.6"></p>
        </div>`;
      $("report").querySelector("p").textContent = data.analysis_note || "请核对电源电路所在页及引擎支持的拓扑。";
    } else {
      $("json-status").textContent = `✓ 识别到 ${data.blocks?.length || 0} 个模块`;
      $("json-status").style.color = "#059669";
      $("btn-analyze").disabled = false;
    }
  } catch (e) {
    // JSON 解析失败时不阻断,保持原有行为
  }

  // 自动同步到叠加视图(无需手动加载)
  await loadOverlayFromJson(p, content, submitted);
  return true;
}

// 从 JSON 路径自动加载叠加视图
async function loadOverlayFromJson(jsonPath, jsonContent, submitted = false) {
  try {
    const data = JSON.parse(jsonContent);
    const keepLocationSelection = overlay.jsonPath === jsonPath &&
      JSON.stringify(overlay.data) === JSON.stringify(data);
    overlay.data = data;
    overlay.results = {};
    overlay.issues = {};
    overlay.pointIssues.clear();
    overlay.resultMode = null;
    overlay.blockIssues = {};
    overlay.issueFrames = [];
    clearIssueSelection();
    if (!keepLocationSelection) clearLocationSelection();
    const sameArchive = overlay.jsonPath === jsonPath;
    overlay.jsonPath = jsonPath;
    const fp = jsonPath.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
    const preferredId = sameArchive ? overlay.sourceId
      : state.previewTask === fp ? state.previewSourceId : null;
    const currentSource = overlay.data.sources?.find(s => s.id === preferredId);
    overlay.sourceId = currentSource?.id || overlay.data.sources?.[0]?.id || "";
    if (!sameArchive) {
      overlay.views = {};
      overlay.fit = true;
      overlay.scale = 1;
    }
    $("overlay-sheets").replaceChildren();
    $("joint-connections").replaceChildren();
    $("joint-tps").replaceChildren();
    const resultsPath = window.WorkflowUI?.enabled ? null : await tryLoadSiblingResults(jsonPath);
    if (state.jsonPath !== jsonPath) return;
    if (resultsPath && (overlay.data.sources?.length || overlay.data.blocks?.length)) {
      const reportPath = resultsPath.replace(/\.json$/, ".md");
      if (await window.wcca.fileExists(reportPath)) {
        const report = await window.wcca.readFile(reportPath);
        if (state.jsonPath !== jsonPath) return;
        $("report").innerHTML = mdToHtml(report);
      }
    } else if (overlay.data.sources?.length && overlay.data.blocks?.length) {
      $("report").textContent = "联合模型尚无匹配的 WCCA 报告，请核对连接后运行分析。";
    }

    // 推导原图路径:档案结构(同目录 original.png)优先,兼容旧命名
    const dir = jsonPath.replace(/[\\/][^\\/]+$/, "");
    const imgCandidates = overlay.data.sources?.length
      ? [sourceImagePath(dir, currentSource || overlay.data.sources[0])]
      : [...new Set([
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
      overlay.img = null;
      overlay.canvas.width = overlay.canvas.height = 0;
      if (window.WorkflowUI?.enabled) await window.WorkflowUI.openArchive(jsonPath, submitted);
      return;
    }
    renderJointControls();
    if (overlay.data.sources?.length) {
      state.previewSources = overlay.data.sources.map(source =>
        ({ ...source, imagePath: sourceImagePath(dir, source) }));
      state.previewTask = fp;
      state.previewSourceId = overlay.sourceId;
      updateSourcePreview(overlay.imgPath, (currentSource || overlay.data.sources[0]).name || overlay.sourceId, false);
    } else {
      const pdfSource = state.previewTask === fp && state.previewSources.find(source => source.pdf);
      if (pdfSource) {
        state.previewSources = [{ ...pdfSource, imagePath: overlay.imgPath }];
        state.previewSourceId = pdfSource.id;
        updateSourcePreview(overlay.imgPath, pdfSource.name, false);
      } else if (state.previewSources.length) {
        state.previewSources = [];
        state.previewTask = null;
        state.previewSourceId = null;
        updateSourcePreview(overlay.imgPath, overlay.data.source_image || overlay.imgPath, false);
      }
    }
    renderSourceList();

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
      if (overlay.fit) fitOverlay();
      else applyZoom();
      extractComponents();
      drawOverlay();
      $("overlay-status").textContent = `${overlay.components.length} 个器件`;
      renderJointControls();
      log(`> 叠加视图:已绘制 ${overlay.components.length} 个器件`);
      window.WorkflowUI?.drawComparison();
    };
    img.onerror = () => {
      if (state.jsonPath !== jsonPath || overlay.img !== img) return;
      log(`> 叠加视图:图片加载失败,尝试 base64 方案...`);
      // 降级:base64 方案
      loadImageAsBase64(overlay.imgPath);
    };
    img.src = fileUrl;
    if (window.WorkflowUI?.enabled) await window.WorkflowUI.openArchive(jsonPath, submitted);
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
      if (overlay.fit) fitOverlay();
      else applyZoom();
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
$("btn-zoom-in").onclick = () => zoomOverlay(1.2);
$("btn-zoom-out").onclick = () => zoomOverlay(1 / 1.2);
$("btn-zoom-reset").onclick = () => { overlay.fit = true; fitOverlay(); };
$("btn-zoom-actual").onclick = () => {
  overlay.fit = false;
  overlay.scale = 1;
  applyZoom();
};
$("btn-overlay-details").onclick = () => {
  overlay.detailsVisible = !overlay.detailsVisible;
  updateOverlayPanels();
};

// 归档:当前图纸档案 工作台 → library
$("btn-archive").onclick = async () => {
  if (!state.jsonPath) { $("overlay-status").textContent = "先加载图纸"; return; }
  if (window.WorkflowUI?.enabled && !await window.WorkflowUI.prepareNavigation()) return;
  if (!window.WorkflowUI?.enabled && $("json-text").value !== state.savedJson) {
    $("overlay-status").textContent = "请先保存 JSON 修改再归档";
    return;
  }
  const fp = state.jsonPath.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
  const r = await window.wcca.archiveToLibrary(fp);
  log(`> ${r.msg}`);
  $("overlay-status").textContent = r.msg;
  if (r.ok) {
    const archived = await window.wcca.openArchive(fp, "library");
    if (archived) await loadJson(archived);
  }
};

function applyZoom() {
  overlay.canvas.style.transform = "none";
  overlay.canvas.style.width = `${overlay.canvas.width * overlay.scale}px`;
  overlay.canvas.style.height = `${overlay.canvas.height * overlay.scale}px`;
  if (window.WorkflowUI?.supplyOverlay(overlay)?.nodes.size) drawOverlay(overlay.hoverComp);
  window.WorkflowUI?.drawComparison();
}

function fitOverlay() {
  if (!overlay.fit || !overlay.img?.complete || !overlay.img.naturalWidth) return;
  const wrapper = document.querySelector(".overlay-canvas-wrapper");
  if (!wrapper.clientWidth || !wrapper.clientHeight) return;
  const style = getComputedStyle(wrapper);
  const width = wrapper.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 2;
  const height = wrapper.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) - 2;
  overlay.scale = Math.min(1, Math.max(1, width) / overlay.canvas.width,
    Math.max(1, height) / overlay.canvas.height);
  applyZoom();
  wrapper.scrollLeft = 0;
  wrapper.scrollTop = 0;
}

function zoomOverlay(factor) {
  const wrapper = document.querySelector(".overlay-canvas-wrapper");
  const centerX = (wrapper.scrollLeft + wrapper.clientWidth / 2) / overlay.scale;
  const centerY = (wrapper.scrollTop + wrapper.clientHeight / 2) / overlay.scale;
  overlay.fit = false;
  overlay.scale *= factor;
  applyZoom();
  wrapper.scrollLeft = centerX * overlay.scale - wrapper.clientWidth / 2;
  wrapper.scrollTop = centerY * overlay.scale - wrapper.clientHeight / 2;
}

function updateOverlayPanels() {
  const hasDetails = !!overlay.data?.blocks?.length || Boolean(window.WorkflowUI?.enabled && overlay.data?.inventory?.length);
  const visible = hasDetails && overlay.detailsVisible;
  $("overlay-workspace").classList.toggle("details-hidden", !visible);
  $("overlay-inspector").classList.toggle("hidden", !visible);
  $("btn-overlay-details").disabled = !hasDetails;
  $("btn-overlay-details").setAttribute("aria-expanded", String(visible));
  $("btn-overlay-details").textContent = window.WorkflowUI?.enabled
    ? visible ? "隐藏图纸详情" : "显示图纸详情"
    : visible ? "隐藏连接/TP" : "显示连接/TP";
}

$("btn-save-json").onclick = async () => {
  try {
    JSON.parse($("json-text").value);
  } catch (e) {
    $("json-status").textContent = "JSON 格式错误: " + e.message;
    return false;
  }
  await window.wcca.writeFile(state.jsonPath, $("json-text").value);
  state.savedJson = $("json-text").value;
  $("json-status").textContent = "已保存";
  await loadOverlayFromJson(state.jsonPath, state.savedJson);
  return true;
};

// ---------- ③ WCCA 分析 ----------
$("btn-analyze").onclick = () => withBusy($("btn-analyze"), async () => {
  if (!(await $("btn-save-json").onclick())) return;
  if (overlay.data?.sources?.length && $("btn-analyze").disabled) {
    log(`> ${$("btn-analyze").title || "联合模型尚未满足计算条件"}`);
    return;
  }
  log(`> WCCA 分析: ${state.jsonPath}`);
  const r = await window.wcca.analyze(state.jsonPath, collectParams());
  if (r.reportPath) await showReport(r.reportPath);
  log(r.code === 0 ? Object.keys(overlay.issues || {}).length
    ? "分析完成，存在缺项或不可计算项，请查看报告" : "✓ 分析完成"
    : `✗ 分析失败(code=${r.code})`);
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
  if ((overlay.data?.sources?.length || overlay.data?.schema_version === 2) &&
      JSON.stringify(data._model) !== JSON.stringify(overlay.data)) {
    throw new Error("联合结果与当前提取模型不一致,请重新运行 WCCA");
  }
  const selectedIssue = overlay.issues[overlay.selectedIssueBlockId];
  overlay.results = {};
  const indexed = ComponentWorkspace.assessmentIssueIndex(data._issues);
  overlay.issues = indexed.blocks;
  overlay.pointIssues = indexed.points;
  if (!selectedIssue || JSON.stringify(selectedIssue) !== JSON.stringify(overlay.issues[overlay.selectedIssueBlockId])) {
    clearIssueSelection();
  }
  for (const list of Object.values(data.results || data)) {
    if (!Array.isArray(list)) continue;
    for (const r of list) if (r.tp_id) overlay.results[r.block_id ? `${r.block_id}:${r.tp_id}` : r.tp_id] = r;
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
    renderJointControls();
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
    if (c === jsonPath) continue;
    if (!(await window.wcca.fileExists(c))) continue;
    try {
      const raw = await window.wcca.readFile(c);
      if (state.jsonPath !== jsonPath) return;
      const n = applyResultsJson(raw);
      log(`> 已恢复分析结果叠加: ${n} 个 TP`);
      return c;
    } catch (error) {
      if (overlay.data?.sources?.length) log(`> 未恢复旧联合结果: ${error.message}`);
    }
  }
  if (state.jsonPath === jsonPath) {
    overlay.results = {};
    overlay.issues = {};
    overlay.pointIssues.clear();
  }
  return null;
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
  let html = "", inTable = false, inList = false, detailsDepth = 0;
  const closeBlocks = () => {
    if (inTable) { html += "</table>"; inTable = false; }
    if (inList) { html += "</ul>"; inList = false; }
  };
  for (const line of lines) {
    if (/^\|.*\|$/.test(line.trim())) {
      if (/^\|(?:\s*:?-+:?\s*\|)+$/.test(line.trim())) continue;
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
    const detailsSummary = /^<summary>(.*)<\/summary>$/.exec(line.trim());
    if (line.trim() === "<details>") { html += "<details>"; detailsDepth++; }
    else if (detailsDepth && line.trim() === "</details>") { html += "</details>"; detailsDepth--; }
    else if (detailsDepth && detailsSummary) html += `<summary>${inline(detailsSummary[1])}</summary>`;
    else if (line.startsWith("### ")) html += `<h3>${inline(line.slice(4))}</h3>`;
    else if (line.startsWith("## ")) html += `<h2>${inline(line.slice(3))}</h2>`;
    else if (line.startsWith("# ")) html += `<h1>${inline(line.slice(2))}</h1>`;
    else if (line.startsWith("> ")) html += `<blockquote>${inline(line.slice(2))}</blockquote>`;
    else if (line.trim() === "---") html += "<hr />";
    else if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  closeBlocks();
  while (detailsDepth-- > 0) html += "</details>";
  return html;
}

// ---------- 工具 ----------
async function withBusy(btn, fn) {
  btn.disabled = true;
  btn.setAttribute("aria-busy", "true");
  if (btn.id === "btn-copilot") window.WorkflowUI?.clearError();
  try {
    await fn();
  } catch (error) {
    if (window.WorkflowUI?.enabled && ["btn-copilot", "btn-pick-image", "btn-pick-pdf", "pdf-confirm"].includes(btn.id)) {
      window.WorkflowUI.showError(error);
    } else log(`✗ ${error.message}`);
  } finally {
    btn.disabled = false;
    btn.removeAttribute("aria-busy");
    if (["btn-copilot", "btn-extract", "btn-run-full"].includes(btn.id)) {
      btn.disabled = btn.id === "btn-copilot" ? !state.imageActions && !state.pdfSelection
        : !state.imageActions || state.imagePaths.length > 1;
    }
    if (btn.id === "btn-analyze" && overlay.data?.sources?.length) {
      renderJointControls();
    }
    if (btn.id === "pdf-confirm") updatePdfSelection();
    window.WorkflowUI?.renderImportStep();
  }
}

// ---------- 标签页切换 ----------
document.querySelectorAll(".tab").forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
    const target = window.WorkflowUI?.enabled && tab.dataset.tab === "overlay"
      ? document.querySelector('.tab[data-tab="flow"]') : tab;
    target.classList.add("active");
    $(`tab-${target.dataset.tab}`).classList.add("active");
    if (tab.dataset.tab === "overlay" && overlay.fit) requestAnimationFrame(fitOverlay);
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
  issues: {},
  pointIssues: new Map(),
  blockIssues: {}, issueFrames: [], selectedIssueBlockId: "", flashUntil: 0,
  selectedLocation: null,
  sourceId: "", views: {}, jsonPath: null, fit: true, detailsVisible: true,
  blinkOn: true,    // 风险框闪烁相位
  flashBlockId: "", // 当前需要闪烁高亮的问题块
  hoverComp: null,  // 当前悬停器件(闪烁重绘时保持 hover 卡片)
  scale: 1.0,
  offsetX: 0,
  offsetY: 0,
  components: []
};

async function initOverlay() {
  overlay.ctx = overlay.canvas.getContext("2d");
  const resizeObserver = new ResizeObserver(() => {
    if (overlay.fit) fitOverlay();
  });
  resizeObserver.observe(document.querySelector(".overlay-canvas-wrapper"));
  overlay.canvas.addEventListener("mousemove", onOverlayHover);
  overlay.canvas.addEventListener("click", async event => {
    const target = overlayTargetAt(event);
    if (window.WorkflowUI?.enabled && target) return window.WorkflowUI.openOverlayTarget(target, event);
    const component = target?.component;
    const issueBlockId = overlay.blockIssues[component?.blockId] ? component.blockId : target?.frame?.blockId;
    if (issueBlockId) {
      selectIssueBlock(issueBlockId, false, { openDiagnostic: false });
    }
    else if (component?.connectionTarget) jumpToLocation(component.connectionTarget);
    else {
      clearIssueSelection();
      clearLocationSelection();
      if (!target) window.WorkflowUI?.clearSupplyOverlay();
      drawOverlay(component);
    }
  });
  overlay.canvas.addEventListener("mouseleave", () => {
    overlay.hoverComp = null;
    overlay.canvas.style.cursor = "";
    $("overlay-status").textContent = overlay.data ?
      `${overlay.components.length} 个器件` : "未加载";
    drawOverlay();
  });
  // 风险框告警闪烁:500ms 切换相位,仅当图上存在风险项时重绘
  setInterval(() => {
    if (!overlay.img) return;
    const now = Date.now();
    const expired = overlay.flashBlockId && now >= overlay.flashUntil;
    if (expired) {
      overlay.flashBlockId = "";
      overlay.flashUntil = 0;
      updateIssueSelection();
    }
    const focus = overlay.selectedLocation?.assessmentFocus || overlay.selectedLocation?.moduleFocus;
    const focusExpired = focus?.flashUntil && now >= focus.flashUntil;
    if (focusExpired) focus.flashUntil = 0;
    const activeView = window.WorkflowUI?.enabled ? $("tab-flow") : $("tab-overlay");
    if (!activeView.classList.contains("active")) return;
    const showIssues = !overlay.layers || overlay.layers.unavailable;
    const focusVisible = focus?.flashUntil && overlay.selectedLocation.source_id === overlay.sourceId;
    const animate = !window.matchMedia("(prefers-reduced-motion: reduce)").matches &&
      (focusVisible || showIssues && (overlay.components.some(component => overlay.flashBlockId && component.blockId === overlay.flashBlockId ||
          overlayMarkerStatus(component, overlay).risk) ||
        overlay.issueFrames.some(frame => frame.blockId === overlay.flashBlockId ||
          overlay.blockIssues[frame.blockId]?.severity === "risk")));
    if (!animate && overlay.blinkOn && !expired && !focusExpired) return;
    overlay.blinkOn = animate ? !overlay.blinkOn : true;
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

function collectOverlayComponents(data, sourceId) {
  const components = [];
  if (!data?.blocks) return components;
  const physicalKey = component => JSON.stringify([component.board_id,
    window.ComponentWorkspace?.canonicalRef(component.ref) || component.ref]);
  const owners = new Map();
  const pointPlacements = new Set();
  const placementKey = marker => JSON.stringify([physicalKey(marker), marker.source_id, marker.bbox]);
  for (const block of data.blocks) {
    for (const comp of block.components || []) {
      const owner = { ref: comp.ref, board_id: comp.board_id || block.board_id || data.source_image || "board",
        part: comp.part || "", role: comp.role || "", blockId: block.id, blockName: block.name,
        kbEntry: kbLookup(comp.part), resultKey: "" };
      owners.set(physicalKey(owner), owner);
      for (const loc of itemLocations(comp, block, data, sourceId)) {
        if (loc.bbox && comp.ref) {
          components.push({ ...owner, source_id: loc.source_id || "", bbox: loc.bbox });
        }
      }
    }
  }
  for (const point of ComponentWorkspace.drawingTestPoints(data)) {
    const owner = { ref: point.id, board_id: point.board_id, part: "TP", net: point.net, reference_net: point.reference_net,
      binding: point.binding,
      role: "testpoint", blockId: point.blockId, blockName: point.blockName, kbEntry: null, resultKey: point.resultKey };
    for (const loc of itemLocations(point, point, data, sourceId)) {
      if (!validOverlayBox(loc.bbox)) continue;
      const marker = { ...owner, source_id: loc.source_id || "", bbox: loc.bbox };
      pointPlacements.add(placementKey(marker));
      components.push(marker);
    }
  }
  for (const link of data.connections || []) {
    for (const [side, other] of [["from", "to"], ["to", "from"]]) {
      const end = link[side];
      if (end.source_id === sourceId && end.bbox) {
        components.push({
          ref: link.id, part: `↗ ${link[other].block_id}`, bbox: end.bbox,
          board_id: data.blocks.find(block => block.id === end.block_id)?.board_id || data.source_image || "",
          source_id: end.source_id,
          role: "connection", blockName: link.status, kbEntry: null,
          blockId: end.block_id,
          connectionTarget: link[other], connectionEvidence: link.evidence,
          connectionStatus: link.status,
        });
      }
    }
  }
  for (const component of data.inventory || []) {
    for (const location of itemLocations(component, { source_id: component.source_id }, data, sourceId)) {
      if (!component.ref || !location.bbox) continue;
      const marker = { ref: component.ref, board_id: component.board_id || data.source_image || "board",
        source_id: location.source_id || "", bbox: location.bbox };
      if (pointPlacements.has(placementKey(marker))) continue;
      const owner = owners.get(physicalKey(marker));
      components.push({ ...marker, part: owner?.part || component.part || "", bbox: location.bbox,
        role: owner?.role || component.role || "inventory", blockId: owner?.blockId || "", net: owner?.net || component.net,
        blockName: owner?.blockName || "器件清单", kbEntry: owner?.kbEntry || kbLookup(component.part),
        resultKey: owner?.resultKey || "" });
    }
  }
  const locations = new Map();
  for (const component of components) {
    const key = JSON.stringify([["connection", "testpoint"].includes(component.role) ? component.role : "component",
      physicalKey(component), component.source_id, component.bbox]);
    if (!locations.has(key)) locations.set(key, component);
  }
  return Array.from(locations.values());
}

function extractComponents() {
  overlay.components = collectOverlayComponents(overlay.data, overlay.sourceId);
  updateIssueFrames();
}

function itemLocations(item, block, data = overlay.data, sourceId = overlay.sourceId) {
  const primary = { source_id: item.source_id || block.source_id || "", bbox: item.bbox };
  const locations = [primary, ...(item.locations || [])];
  return data?.sources?.length && sourceId !== null
    ? locations.filter(loc => loc.source_id === sourceId) : locations;
}

function validOverlayBox(bbox) {
  return Array.isArray(bbox) && bbox.length === 4 && bbox.every(Number.isFinite) && bbox[2] > 0 && bbox[3] > 0;
}

function blockIssueLocations(block, data = overlay.data) {
  const groups = new Map();
  for (const item of [block, ...(block.components || []), ...(block.test_points || [])]) {
    for (const location of itemLocations(item, block, data, null)) {
      const bbox = location.bbox;
      if (!validOverlayBox(bbox)) continue;
      if (!groups.has(location.source_id)) groups.set(location.source_id, []);
      groups.get(location.source_id).push(bbox);
    }
  }
  return Array.from(groups, ([sourceId, boxes]) => {
    const source = data?.sources?.find(item => item.id === sourceId);
    const left = Math.max(0, Math.min(...boxes.map(box => box[0])) - 8);
    const top = Math.max(0, Math.min(...boxes.map(box => box[1])) - 8);
    const right = Math.min(source?.width || Infinity, Math.max(...boxes.map(box => box[0] + box[2])) + 8);
    const bottom = Math.min(source?.height || Infinity, Math.max(...boxes.map(box => box[1] + box[3])) + 8);
    return { blockId: block.id, source_id: sourceId, bbox: [left, top, right - left, bottom - top] };
  });
}

function assessmentItemLocation(item, block, data = overlay.data) {
  const sources = new Set((data.sources || []).map(source => source.id));
  const usable = loc => validOverlayBox(loc.bbox) && (!sources.size || sources.has(loc.source_id));
  const preferred = locations => locations.find(loc => loc.source_id === item.source_id) ||
    locations.find(loc => loc.source_id === overlay.sourceId) || locations[0];
  const subject = item.tp_id ? block.test_points?.find(point => point.id === item.tp_id)
    : item.component_ref && block.components?.find(comp =>
      ComponentWorkspace.canonicalRef(comp.ref) === ComponentWorkspace.canonicalRef(item.component_ref));
  if (subject) {
    const ref = subject.ref || subject.id;
    const locations = itemLocations(subject, block, data, null).filter(usable);
    if (!locations.length) {
      const board = subject.board_id || block.board_id || data.source_image || "board";
      for (const marker of data.inventory || []) {
        if ((marker.board_id || data.source_image || "board") !== board ||
            ComponentWorkspace.canonicalRef(marker.ref) !== ComponentWorkspace.canonicalRef(ref)) continue;
        locations.push(...itemLocations(marker, {}, data, null).filter(usable));
      }
    }
    const location = preferred(locations);
    if (location) return { ...location, ref };
  }
  return preferred(blockIssueLocations(block, data).filter(usable));
}

function updateIssueFrames() {
  overlay.issueFrames = (overlay.data?.blocks || []).filter(block => overlay.blockIssues[block.id])
    .flatMap(block => blockIssueLocations(block)).filter(location => !overlay.data.sources?.length || location.source_id === overlay.sourceId);
}

function updateIssueSelection() {
  for (const id of ["joint-issues", "report-issues"]) {
    for (const button of $(id).querySelectorAll("[data-issue-block]")) {
      const selected = button.dataset.issueBlock === overlay.selectedIssueBlockId;
      button.setAttribute("aria-pressed", String(selected));
      button.classList.toggle("issue-flashing", selected && button.dataset.issueBlock === overlay.flashBlockId);
    }
  }
}

function clearIssueSelection() {
  overlay.selectedIssueBlockId = "";
  overlay.flashBlockId = "";
  overlay.flashUntil = 0;
  overlay.blinkOn = true;
  updateIssueSelection();
}

function updateLocationSelection() {
  for (const id of ["joint-connections", "joint-tps", "report-tps", "schematic-module-list", "schematic-device-list", "schematic-tp-list"]) {
    for (const button of $(id).querySelectorAll("[data-location-key]")) {
      const selected = button.dataset.locationKey === overlay.selectedLocation?.key;
      button.setAttribute("aria-pressed", String(selected));
      button.classList.toggle("location-selected", selected);
    }
  }
}

function clearLocationSelection() {
  overlay.selectedLocation = null;
  updateLocationSelection();
}

function focusOverlayLocation(location) {
  if (!location?.bbox) return;
  const wrapper = document.querySelector(".overlay-canvas-wrapper");
  const highlight = location.assessmentFocus || location.moduleFocus;
  if (highlight && highlight !== (overlay.selectedLocation?.assessmentFocus || overlay.selectedLocation?.moduleFocus)) return;
  if (highlight || location.supplyFocus) {
    const [left, top, width, height] = location.bbox;
    wrapper.scrollLeft = Math.max(0, (left + width / 2) * overlay.scale - wrapper.clientWidth / 2);
    wrapper.scrollTop = Math.max(0, (top + height / 2) * overlay.scale - wrapper.clientHeight / 2);
    wrapper.scrollIntoView({ block: "nearest" });
    if (highlight) {
      highlight.flashUntil = Date.now() + 3000;
      overlay.blinkOn = true;
    }
    return;
  }
  overlay.hoverComp = overlay.components.find(component =>
    (!location.blockId || component.blockId === location.blockId) &&
    JSON.stringify(component.bbox) === JSON.stringify(location.bbox)) || null;
  wrapper.scrollLeft = Math.max(0, location.bbox[0] * overlay.scale - 80);
  wrapper.scrollTop = Math.max(0, location.bbox[1] * overlay.scale - 80);
}

function selectIssueBlock(blockId, navigate = true, { revealMessage = true, openDiagnostic = true } = {}) {
  const issue = overlay.blockIssues[blockId];
  const block = overlay.data?.blocks?.find(item => item.id === blockId);
  if (!issue || !block) return;
  clearLocationSelection();
  overlay.selectedIssueBlockId = blockId;
  overlay.flashBlockId = blockId;
  overlay.flashUntil = Date.now() + 3000;
  overlay.blinkOn = true;
  overlay.detailsVisible = true;
  updateOverlayPanels();
  updateIssueSelection();
  $("overlay-status").textContent = `${blockId} · ${window.WorkflowUI?.enabled ? window.WorkflowUI.issueText(issue) : issue.reason}`;
  if (navigate) {
    const locations = blockIssueLocations(block);
    const location = locations.find(item => item.source_id === overlay.sourceId) || locations[0] ||
      { blockId, source_id: block.source_id || overlay.sourceId };
    jumpToLocation(location);
  } else {
    if (revealMessage) {
      const message = Array.from($("joint-issues").querySelectorAll("[data-issue-block]")).find(item => item.dataset.issueBlock === blockId);
      message?.scrollIntoView({ block: "nearest", inline: "nearest" });
      message?.focus({ preventScroll: true });
    }
    drawOverlay();
  }
  if (openDiagnostic && window.WorkflowUI?.enabled) void window.WorkflowUI.openModule(blockId);
}

function sourceImagePath(dir, source) {
  if (typeof source.file !== "string" || !source.file ||
      /(^[\\/]|:|(^|[\\/])\.\.([\\/]|$))/.test(source.file)) {
    throw new Error(`原图 ${source.id} 的档案相对路径无效`);
  }
  return dir + "\\" + source.file.replace(/\//g, "\\");
}

async function selectOverlaySource(sourceId, focus = null) {
  const source = overlay.data?.sources?.find(s => s.id === sourceId);
  if (!source || !state.jsonPath) return;
  const wrapper = document.querySelector(".overlay-canvas-wrapper");
  const jsonPath = state.jsonPath;
  const dir = jsonPath.replace(/[\\/][^\\/]+$/, "");
  const imgPath = sourceImagePath(dir, source);
  if (overlay.sourceId === sourceId && overlay.imgPath === imgPath && overlay.img?.complete) {
    focusOverlayLocation(focus);
    drawOverlay(overlay.hoverComp);
    return;
  }
  overlay.views[overlay.sourceId] = {
    scale: overlay.scale, left: wrapper.scrollLeft, top: wrapper.scrollTop, fit: overlay.fit,
  };
  overlay.sourceId = sourceId;
  overlay.imgPath = imgPath;
  overlay.hoverComp = null;
  overlay.components = [];
  overlay.scale = overlay.views[sourceId]?.scale || 1;
  overlay.fit = overlay.views[sourceId]?.fit ?? true;
  overlay.ctx.clearRect(0, 0, overlay.canvas.width, overlay.canvas.height);
  const img = new Image();
  overlay.img = img;
  img.onload = () => {
    if (overlay.img !== img || state.jsonPath !== jsonPath) return;
    overlay.canvas.width = img.width;
    overlay.canvas.height = img.height;
    extractComponents();
    if (overlay.fit) fitOverlay();
    else {
      applyZoom();
      wrapper.scrollLeft = overlay.views[sourceId]?.left || 0;
      wrapper.scrollTop = overlay.views[sourceId]?.top || 0;
    }
    focusOverlayLocation(focus);
    drawOverlay(overlay.hoverComp);
    $("overlay-status").textContent = `${source.name || source.id} · ${overlay.components.length} 个标记`;
    window.WorkflowUI?.drawComparison();
  };
  img.onerror = () => {
    if (overlay.img !== img || state.jsonPath !== jsonPath) return;
    log(`> 原图读取失败: ${imgPath}`);
    $("overlay-status").textContent = "原图读取失败";
  };
  img.src = "file:///" + imgPath.replace(/\\/g, "/");
  state.previewSourceId = source.id;
  updateSourcePreview(imgPath, source.name || source.id, false);
  renderSourceList();
  renderJointControls();
}

function jumpToLocation(loc, selectionKey = null) {
  if (selectionKey) {
    overlay.selectedLocation = { ...loc, key: selectionKey,
      source_id: loc.source_id || overlay.sourceId, blockId: loc.blockId || loc.block_id };
    updateLocationSelection();
  }
  if (!loc.bbox) log("> 此位置没有可确认的定位框,仅跳转到所属原图");
  document.querySelector('.tab[data-tab="overlay"]').click();
  if (!overlay.data?.sources?.length) {
    focusOverlayLocation(loc);
    drawOverlay(overlay.hoverComp);
    return;
  }
  selectOverlaySource(loc.source_id, loc).catch(error => log(`> 跳转失败: ${error.message}`));
}

function collectOverlayIssues(data, issues = {}, graph = null) {
  const issueMap = { ...issues };
  const externalInputs = new Set((data?.external_inputs || []).map(entry => entry.block_id));
  const confirmedInputs = new Set((data?.connections || []).filter(link => link.status === "confirmed").map(link => link.to.block_id));
  const singleInput = !data?.sources?.length && typeof data?.vin_nom === "number" &&
    Number.isFinite(data.vin_nom) && data.vin_nom !== 0;
  for (const block of data?.blocks || []) {
    if (issueMap[block.id]) continue;
    const route = graph?.inputs?.[block.id];
    if (route) {
      const text = { pending: "跨页供电连接待确认", conflict: "存在多个供电来源或与外部电源配置冲突",
        cycle: "供电关系存在环路", unknown: "缺少供电来源" }[route.status];
      if (text) issueMap[block.id] = { block_id: block.id, code: route.status === "pending" ? "unconfirmed_connection" :
        route.status === "unknown" ? "missing_input" : "invalid_supply_topology", scope: "input", reason: text };
      continue;
    }
    const upstream = (data.blocks || []).some(candidate => candidate.id !== block.id &&
      candidate.source_id === block.source_id && candidate.output_net === block.input_net);
    if (!singleInput && !externalInputs.has(block.id) && !confirmedInputs.has(block.id) && !upstream && !issueMap[block.id]) {
      issueMap[block.id] = { block_id: block.id, code: "missing_input",
        reason: `输入 ${block.input_net} 缺少供电来源，将列为缺项，不生成该模块及依赖支路的电压；可补齐上游连接，或在 external_inputs 声明有依据的输入电压及容差` };
    }
  }
  return issueMap;
}

function renderJointControls() {
  const sources = overlay.data?.sources || [];
  const inspector = $("overlay-inspector");
  const inspectorScroll = { top: inspector.scrollTop, left: inspector.scrollLeft };
  const activeElement = document.activeElement;
  const focusedPanelId = activeElement?.closest("#joint-connections, #joint-tps, #report-tps")?.id;
  const focusedLocationKey = activeElement?.dataset.locationKey;
  const focusedConnectionId = activeElement?.dataset.connectionId;
  $("overlay-sheets").replaceChildren();
  $("joint-connections").replaceChildren();
  $("joint-issues").replaceChildren();
  $("report-issues").replaceChildren();
  $("joint-tps").replaceChildren();
  $("report-tps").replaceChildren();
  $("btn-analyze").title = "";
  updateOverlayPanels();
  if (!overlay.data?.blocks) return;
  for (const source of sources) {
    const button = document.createElement("button");
    button.className = source.id === overlay.sourceId ? "active" : "ghost";
    button.textContent = source.name || source.id;
    button.onclick = () => selectOverlaySource(source.id).catch(error => log(`> 切换原图失败: ${error.message}`));
    $("overlay-sheets").appendChild(button);
  }
  const title = document.createElement("p");
  title.textContent = window.WorkflowUI?.enabled
    ? "跨页供电：选择“确认”或“拒绝”，选择会自动保存。"
    : "跨图连接：确认依据后选择“确认”或“拒绝”，保存 JSON 后运行 WCCA。断开输入须在 external_inputs 声明真实外部电源及容差。";
  if (overlay.data.connections?.length) $("joint-connections").appendChild(title);
  let pending = false;
  for (const link of overlay.data.connections || []) {
    pending ||= link.status === "pending";
    const row = document.createElement("div");
    row.className = "joint-row";
    const text = document.createElement("span");
    text.textContent = `${link.id} · ${link.kind} · ${link.evidence}`;
    row.appendChild(text);
    for (const [side, label] of [["from", "上游"], ["to", "下游"]]) {
      const end = link[side];
      const button = document.createElement("button");
      button.className = "ghost";
      const selectionKey = JSON.stringify(["connection", link.id, side]);
      button.dataset.locationKey = selectionKey;
      const sourceName = sources.find(s => s.id === end.source_id)?.name || end.source_id;
      button.textContent = `${label}: ${sourceName} · ${end.block_id} / ${end.net}${end.ref ? ` / ${end.ref}:${end.pin || ""}` : ""}`;
      button.onclick = () => {
        clearIssueSelection();
        jumpToLocation(end, selectionKey);
      };
      row.appendChild(button);
    }
    const select = document.createElement("select");
    select.dataset.connectionId = link.id;
    select.setAttribute("aria-label", `连接 ${link.id} 确认状态`);
    for (const [value, label] of [["pending", "待确认"], ["confirmed", "确认"], ["rejected", "拒绝"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      select.appendChild(option);
    }
    select.value = link.status;
    select.onchange = () => {
      if (window.WorkflowUI?.enabled) {
        void window.WorkflowUI.saveChoices({ connections: { [link.id]: select.value } });
        return;
      }
      try {
        const data = JSON.parse($("json-text").value);
        const connection = data.connections.find(c => c.id === link.id);
        if (!connection) throw new Error("当前编辑内容中未找到连接");
        connection.status = select.value;
        $("json-text").value = JSON.stringify(data, null, 2);
        invalidateJointResults(data);
        $("json-status").textContent = "连接状态已修改,请保存";
      } catch (error) {
        log(`> 连接核对失败: ${error.message}`);
        $("json-status").textContent = error.message;
      }
    };
    row.appendChild(select);
    $("joint-connections").appendChild(row);
  }
  const externalInputs = new Set((overlay.data.external_inputs || []).map(entry => entry.block_id));
  const confirmedInputs = new Set((overlay.data.connections || []).filter(link => link.status === "confirmed").map(link => link.to.block_id));
  const parentMap = new Map();
  for (const link of overlay.data.connections || []) {
    if (link.status === "confirmed") parentMap.set(link.to.block_id, link.from.block_id);
  }
  const modern = window.WorkflowUI?.enabled;
  for (const block of modern ? [] : overlay.data.blocks || []) {
    if (parentMap.has(block.id)) continue;
    const upstream = (overlay.data.blocks || []).find(candidate => candidate.id !== block.id &&
      candidate.source_id === block.source_id && candidate.output_net === block.input_net);
    if (upstream) parentMap.set(block.id, upstream.id);
  }
  if (!sources.length && typeof overlay.data.vin_nom === "number" && Number.isFinite(overlay.data.vin_nom) && overlay.data.vin_nom !== 0) {
    for (const block of overlay.data.blocks || []) if (!parentMap.has(block.id)) externalInputs.add(block.id);
  }
  const graph = modern && window.WorkflowUI.checkedSupplyGraph(overlay.data);
  const issueMap = collectOverlayIssues(overlay.data, overlay.issues, graph);
  const availability = new Map();
  const visiting = new Set();
  const hasIssue = id => Boolean(issueMap[id]);
  const resolveAvailability = id => {
    if (visiting.has(id)) return false;
    if (availability.has(id)) return availability.get(id);
    if (externalInputs.has(id) || confirmedInputs.has(id)) {
      availability.set(id, !hasIssue(id));
      return availability.get(id);
    }
    const upstream = parentMap.get(id);
    if (!upstream) {
      availability.set(id, false);
      return false;
    }
    visiting.add(id);
    const available = resolveAvailability(upstream) && !hasIssue(id);
    visiting.delete(id);
    availability.set(id, available);
    return available;
  };
  for (const block of modern ? [] : overlay.data.blocks || []) resolveAvailability(block.id);

  const disconnected = (modern ? [] : overlay.data.blocks || []).filter(block => {
    if (externalInputs.has(block.id)) return false;
    if (confirmedInputs.has(block.id)) return false;
    return !parentMap.has(block.id);
  });
  for (const block of disconnected) {
    if (!issueMap[block.id]) issueMap[block.id] = {
      block_id: block.id, code: "missing_input",
      reason: `输入 ${block.input_net} 缺少供电来源，将列为缺项，不生成该模块及依赖支路的电压；可补齐上游连接，或在 external_inputs 声明有依据的输入电压及容差`,
    };
  }
  overlay.blockIssues = issueMap;
  if (!issueMap[overlay.selectedIssueBlockId]) clearIssueSelection();
  updateIssueFrames();
  $("btn-analyze").disabled = pending || !(overlay.data.blocks || []).length;
  const blockerMessage = pending ? "联合 WCCA 暂不可运行：跨图连接待确认" : "";
  $("btn-analyze").title = blockerMessage;
  if (blockerMessage) {
    const warning = document.createElement("p");
    warning.textContent = blockerMessage;
    warning.classList.add("issue-warning");
    $("joint-connections").appendChild(warning);
  }
  $("overlay-status").textContent = blockerMessage || (Object.keys(issueMap).length
    ? `${Object.keys(issueMap).length} 个模块存在缺项或不可计算项`
    : modern ? "暂无已记录的供电问题" : "请保存修改并运行 WCCA，由引擎校验供电与器件参数");
  const unlocated = (overlay.data.blocks || []).flatMap(block =>
    [...(block.components || []), ...(block.test_points || [])]).filter(item => !item.bbox).length;
  if (unlocated) {
    const warning = document.createElement("p");
    warning.textContent = `${unlocated} 个器件/TP 没有主定位框,不能在原图绘制该位置;请核对 JSON。`;
    warning.classList.add("issue-warning");
    $("joint-connections").appendChild(warning);
  }
  for (const block of overlay.data.blocks || []) {
    for (const tp of block.test_points || []) {
      const result = overlay.results[`${block.id}:${tp.id}`];
      const pointIssue = overlay.pointIssues.get(JSON.stringify([block.id, tp.id]));
      const issue = pointIssue || issueMap[block.id];
      const resolved = Boolean(result) || !pointIssue && availability.get(block.id);
      const locations = [{ source_id: tp.source_id || block.source_id, bbox: tp.bbox }, ...(tp.locations || [])];
      for (const loc of locations) {
        const button = document.createElement("button");
        button.className = "ghost";
        const selectionKey = JSON.stringify(["tp", block.id, tp.id, loc.source_id || "", loc.bbox || null]);
        button.dataset.locationKey = selectionKey;
        if (window.WorkflowUI?.enabled && issue) button.dataset.issueScope = ComponentWorkspace.issueScope(issue);
        const sourceName = sources.find(s => s.id === loc.source_id)?.name || loc.source_id || (sources.length ? "未定位页面" : "当前图纸");
        button.textContent = `${block.id} / ${tp.id} · ${sourceName} · ${result
          ? `${result.quality === "reference" ? "参考估算 " : ""}${result.eva_min.toFixed(3)}~${result.eva_max.toFixed(3)} V`
          : issue ? `无法计算：${window.WorkflowUI?.enabled ? window.WorkflowUI.issueText(issue) : issue.reason}` : "未分析"}`;
        button.classList.add(resolved && !result?.warnings?.length ? "tp-good" : "tp-bad");
        button.onclick = () => {
          if (!pointIssue && issue) selectIssueBlock(block.id, false, { revealMessage: false });
          else clearIssueSelection();
          jumpToLocation({ ...loc, blockId: block.id }, selectionKey);
        };
        $("joint-tps").appendChild(button);
        const reportButton = button.cloneNode(true);
        reportButton.onclick = button.onclick;
        $("report-tps").appendChild(reportButton);
      }
    }
  }
  if (window.WorkflowUI?.enabled) {
    const rootCount = window.WorkflowUI.renderIssueGroups(issueMap);
    if (rootCount && !blockerMessage) $("overlay-status").textContent = `${rootCount} 个根因 · 影响 ${Object.keys(issueMap).length} 个模块`;
  }
  for (const blockId of window.WorkflowUI?.enabled ? [] : Object.keys(issueMap)) {
    const issue = issueMap[blockId];
    const block = (overlay.data.blocks || []).find(item => item.id === blockId);
    if (!block) continue;
    const locations = blockIssueLocations(block);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "issue-link";
    button.dataset.issueBlock = blockId;
    button.textContent = `${blockId}（${block.name || blockId}） · ${issue.reason}${locations.length ? "" : "（无定位坐标）"}`;
    button.onclick = () => selectIssueBlock(blockId);
    $("joint-issues").appendChild(button);
    const reportButton = button.cloneNode(true);
    reportButton.onclick = button.onclick;
    $("report-issues").appendChild(reportButton);
  }
  updateIssueSelection();
  updateLocationSelection();
  if (focusedPanelId) {
    const panel = $(focusedPanelId);
    const focusTarget = focusedLocationKey
      ? Array.from(panel.querySelectorAll("[data-location-key]")).find(button => button.dataset.locationKey === focusedLocationKey)
      : Array.from(panel.querySelectorAll("[data-connection-id]")).find(select => select.dataset.connectionId === focusedConnectionId);
    focusTarget?.focus({ preventScroll: true });
  }
  inspector.scrollTop = inspectorScroll.top;
  inspector.scrollLeft = inspectorScroll.left;
}

function invalidateJointResults(data) {
  overlay.data = data;
  overlay.results = {};
  overlay.issues = {};
  overlay.pointIssues.clear();
  clearIssueSelection();
  clearLocationSelection();
  $("report").textContent = "联合模型已修改,请保存并重新运行 WCCA。";
  extractComponents();
  renderJointControls();
  drawOverlay();
}

$("json-text").addEventListener("input", () => {
  if (!overlay.data?.sources?.length) return;
  try {
    invalidateJointResults(JSON.parse($("json-text").value));
    $("json-status").textContent = "未保存";
  } catch (error) {
    overlay.results = {};
    overlay.issues = {};
    overlay.pointIssues.clear();
    overlay.blockIssues = {};
    overlay.issueFrames = [];
    clearIssueSelection();
    clearLocationSelection();
    $("btn-analyze").disabled = true;
    $("json-status").textContent = `JSON 格式错误: ${error.message}`;
    drawOverlay();
  }
});

function overlayMarkerStatus(component, view) {
  const result = view.results?.[component.resultKey || component.ref];
  const blockIssue = view.blockIssues[component.blockId];
  const issue = component.role !== "connection" && blockIssue?.component_ref &&
    ComponentWorkspace.canonicalRef(blockIssue.component_ref) === ComponentWorkspace.canonicalRef(component.ref) ? blockIssue : null;
  const risk = issue?.severity === "risk" || Boolean(result?.warnings?.length &&
    ComponentWorkspace.resultLabel(result, view.resultMode) !== "方案试算");
  return { result, issue, risk };
}

function overlayMarkerFlags(component, view = overlay, { result, issue } = overlayMarkerStatus(component, view)) {
  const difference = view.layers?.parameters && window.WorkflowUI?.enabled ? window.WorkflowUI.comparison() : null;
  const id = JSON.stringify([component.board_id, window.ComponentWorkspace?.canonicalRef(component.ref) || component.ref]);
  return { knowledge: component.role !== "testpoint" && component.role !== "connection",
    unavailable: Boolean(result?.warnings?.length || component.role === "connection" && component.connectionStatus === "pending" || issue),
    parameters: Boolean(difference?.parameters.has(id)), results: view.layers?.parameters
      ? Boolean(difference?.results.has(JSON.stringify([component.blockId, component.ref])) ||
        difference?.states.has(component.blockId) && ["regulator", "testpoint"].includes(component.role))
      : Boolean(result) };
}

function overlayMarkerVisible(component, view = overlay, flags = overlayMarkerFlags(component, view)) {
  if (!view.layers) return true;
  return Object.keys(view.layers).some(layer => view.layers[layer] && flags[layer]);
}

function overlayIssueColor(issue) {
  if (issue?.severity === "risk") return "#dc2626";
  if (!window.WorkflowUI?.enabled) return "#dc2626";
  return ComponentWorkspace.issueScope(issue) === "upstream" ? "#64748b" : "#b45309";
}

function overlayTargetAt(event, view = overlay) {
  const bounds = view.canvas.getBoundingClientRect();
  if (!bounds.width || !bounds.height) return null;
  const x = (event.clientX - bounds.left) * view.canvas.width / bounds.width;
  const y = (event.clientY - bounds.top) * view.canvas.height / bounds.height;
  const contains = ([left, top, width, height]) => x >= left && x <= left + width && y >= top && y <= top + height;
  const smallest = boxes => boxes.filter(box => contains(box.bbox))
    .sort((a, b) => a.bbox[2] * a.bbox[3] - b.bbox[2] * b.bbox[3])[0];
  const supply = view.supplyHits?.findLast(item => contains(item.bbox));
  if (supply) return supply;
  const device = smallest(view.components.filter(component => component.role !== "connection"));
  if (device) return { component: device };
  const annotation = view.layers && (view.annotationHits || []).findLast(item => contains(item.bbox));
  if (annotation) return annotation;
  const endpoint = smallest(view.components.filter(component => component.role === "connection"));
  if (endpoint) return { component: endpoint };
  const frame = (!view.layers || view.layers.unavailable) && smallest(view.issueFrames);
  return frame ? { frame } : null;
}

function drawOverlay(hoverComp = null, view = overlay) {
  if (!view.img?.complete || !view.img.naturalWidth || !view.ctx) return;
  const ctx = view.ctx;
  ctx.clearRect(0, 0, view.canvas.width, view.canvas.height);
  ctx.drawImage(view.img, 0, 0);
  view.annotationHits = [];
  view.supplyHits = [];
  const showIssues = !view.layers || view.layers.unavailable;
  const locatedRiskBlocks = new Set();

  for (const comp of view.components) {
    const status = overlayMarkerStatus(comp, view);
    const flags = overlayMarkerFlags(comp, view, status);
    const persistent = overlayMarkerVisible(comp, view, flags);
    if (!persistent && hoverComp !== comp) continue;
    const [x, y, w, h] = comp.bbox;
    const isHover = hoverComp === comp;
    const isIssueBlock = showIssues && view.flashBlockId && comp.blockId === view.flashBlockId;
    const issue = showIssues && (view.layers ? status.issue : view.blockIssues[comp.blockId]);
    const hasRisk = showIssues && status.risk;
    if (showIssues && status.issue?.severity === "risk") locatedRiskBlocks.add(comp.blockId);

    // 知识库状态:绿=已收录/TP,黄=有型号未收录,灰=无型号;红色专属风险项
    let color = comp.part === "TP" ? "#10b981"
      : !comp.part ? "#94a3b8"
      : comp.kbEntry ? "#10b981" : "#f59e0b";
    if (view.layers) color = isHover ? "#2563eb" : "#475569";
    if (view.layers?.parameters && flags.parameters) color = "#2563eb";
    if (view.layers?.parameters && flags.results) color = "#0f766e";
    if (comp.role === "connection") color = comp.connectionStatus === "confirmed"
      ? "#2563eb" : comp.connectionStatus === "rejected" ? "#94a3b8" : "#d97706";
    const res = status.result;
    if (hasRisk) color = "#dc2626";
    else if (issue) color = overlayIssueColor(issue);

    // 风险只闪动边框；位号和电压始终可读。
    const blinkOff = !hasRisk && !isHover && isIssueBlock && !view.blinkOn;
    if (!blinkOff) {
      ctx.strokeStyle = color;
      ctx.lineWidth = hasRisk ? Math.max(3, 2 / view.scale) : isIssueBlock ? 3 : 2;
      ctx.setLineDash(issue && window.WorkflowUI?.enabled && ComponentWorkspace.issueScope(issue) === "upstream" ? [6, 4] : []);
      ctx.globalAlpha = hasRisk && !view.blinkOn ? 0.35 : 1;
      ctx.strokeRect(x, y, w, h);
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);

      const number = view.layers?.parameters ? window.WorkflowUI.changeNumber(comp) : 0;
      const label = (number ? `${number}. ` : "") + (!persistent || comp.part === "TP" || issue ? comp.ref
        : `${comp.ref}${comp.part ? ": " + comp.part : ""}`) + (hasRisk || isIssueBlock && !window.WorkflowUI?.enabled ? " ⚠️" : "");
      ctx.font = "12px sans-serif";
      const metrics = ctx.measureText(label);
      ctx.fillStyle = color;
      const labelTop = Math.max(0, y - 18);
      ctx.fillRect(x, labelTop, metrics.width + 8, 18);
      if (persistent) view.annotationHits.push({ component: comp, bbox: [x, labelTop, metrics.width + 8, 18] });

      // 标签文字
      ctx.fillStyle = "#fff";
      ctx.fillText(label, x + 4, labelTop + 13);
      if (view.layers?.parameters && flags.parameters) {
        ctx.fillStyle = "#2563eb"; ctx.fillRect(x, y, Math.min(8, w), Math.min(8, h));
      }
      if (view.layers?.parameters && flags.results) {
        ctx.fillStyle = "#0f766e"; ctx.fillRect(x + Math.max(0, w - 8), y, Math.min(8, w), Math.min(8, h));
      }
    }

    // TP 电压范围徽章(WCCA 结果叠回图上)
    if (persistent && res && (!view.layers || view.layers.results)) {
      const label = ComponentWorkspace.resultLabel(res, view.resultMode);
      const estimate = label === "方案试算" ? "试算 " : label === "参考估算" ? "参考 " : "";
      const range = `${estimate}${res.eva_min.toFixed(2)}~${res.eva_max.toFixed(2)}V`;
      ctx.font = "10px sans-serif";
      const rw = ctx.measureText(range).width + 8;
      ctx.fillStyle = hasRisk ? "rgba(220,38,38,0.9)" : "rgba(15,23,42,0.85)";
      ctx.fillRect(x, y + h + 3, rw, 14);
      view.annotationHits.push({ component: comp, bbox: [x, y + h + 3, rw, 14] });
      ctx.fillStyle = "#fff";
      ctx.fillText(range, x + 4, y + h + 13);
    }

  }
  for (const frame of showIssues ? view.issueFrames : []) {
    const [left, top, width, height] = frame.bbox;
    const selected = frame.blockId === view.selectedIssueBlockId;
    const issue = view.blockIssues[frame.blockId];
    const riskFallback = issue?.severity === "risk" && !locatedRiskBlocks.has(frame.blockId);
    const dimmed = (frame.blockId === view.flashBlockId || riskFallback) && !view.blinkOn;
    ctx.save();
    const color = overlayIssueColor(issue);
    ctx.globalAlpha = dimmed ? 0.45 : 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = selected ? 3 : 2;
    ctx.setLineDash(window.WorkflowUI?.enabled && ComponentWorkspace.issueScope(issue) === "upstream" ? [6, 4] : []);
    ctx.strokeRect(left, top, width, height);
    ctx.setLineDash([]);
    ctx.font = "12px sans-serif";
    const label = view.layers ? `${issue?.severity === "risk" ? "风险" : "未评估"} · ${frame.blockId}` : frame.blockId;
    const labelWidth = ctx.measureText(label).width + 8;
    const labelLeft = Math.max(0, Math.min(left, view.canvas.width - labelWidth));
    const labelTop = top + height + 19 <= view.canvas.height
      ? top + height + 3 : Math.max(0, top - 18);
    ctx.fillStyle = color;
    ctx.fillRect(labelLeft, labelTop, labelWidth, 16);
    view.annotationHits.push({ frame, bbox: [labelLeft, labelTop, labelWidth, 16] });
    ctx.fillStyle = "#fff";
    ctx.fillText(label, labelLeft + 4, labelTop + 12);
    ctx.restore();
  }
  const supply = window.WorkflowUI?.supplyOverlay(view);
  if (supply?.nodes.size) drawSupplyOverlay(view, supply);
  const selectedLocation = view.selectedLocation;
  if (selectedLocation?.bbox && (!view.data.sources?.length || selectedLocation.source_id === view.sourceId)) {
    if (selectedLocation.assessmentFocus || selectedLocation.moduleFocus) drawSelectedFocus(view, selectedLocation);
    else {
      const [left, top, width, height] = selectedLocation.bbox;
      ctx.save();
      ctx.strokeStyle = "#2563eb";
      ctx.lineWidth = 3;
      ctx.strokeRect(Math.max(0, left - 4), Math.max(0, top - 4), width + 8, height + 8);
      ctx.restore();
    }
  }
  if (view === overlay && hoverComp && !window.WorkflowUI?.enabled) drawHoverDetails(hoverComp);
  if (view === overlay && window.WorkflowUI?.enabled) window.WorkflowUI.drawConnector();
}

function supplyRoute(boxes, canvasSize, obstacles, unit) {
  let best = null;
  for (const axis of [0, 1]) {
    const far = axis + 2;
    const other = 1 - axis;
    const start = boxes[0];
    const low = Math.min(...boxes.map(box => box[axis]));
    const high = Math.max(...boxes.map(box => box[far]));
    const lanes = [low - 20 * unit, high + 20 * unit, (low + high) / 2];
    for (const box of boxes.slice(1)) {
      if (start[far] < box[axis]) lanes.push((start[far] + box[axis]) / 2);
      if (box[far] < start[axis]) lanes.push((box[far] + start[axis]) / 2);
    }
    for (const lane of new Set(lanes)) {
      if (lane < 5 * unit || lane > canvasSize[axis] - 5 * unit ||
          boxes.some(box => lane > box[axis] - 2 * unit && lane < box[far] + 2 * unit)) continue;
      const xy = (a, b) => axis ? [b, a] : [a, b];
      const ports = boxes.map(box => {
        const along = (box[other] + box[other + 2]) / 2;
        const end = lane < box[axis] ? box[axis] : box[far];
        return { along, onLane: xy(lane, along), onBox: xy(end, along) };
      });
      const alongs = ports.map(port => port.along);
      const from = xy(lane, Math.min(...alongs)), to = xy(lane, Math.max(...alongs));
      const segments = [[from, to], ...ports.map(port => [port.onLane, port.onBox])];
      let penalty = 0;
      for (let i = 0; i < segments.length; i++) {
        const [[x1, y1], [x2, y2]] = segments[i];
        if (x1 === x2 && y1 === y2) continue;
        for (const box of obstacles) {
          if (box === boxes[i - 1]) continue;
          const [left, top, right, bottom] = box;
          if (Math.max(x1, x2) > left && Math.min(x1, x2) < right &&
              Math.max(y1, y2) > top && Math.min(y1, y2) < bottom) penalty++;
        }
      }
      const length = segments.reduce((total, [[x1, y1], [x2, y2]]) => total + Math.abs(x2 - x1) + Math.abs(y2 - y1), 0);
      const cost = length + penalty * (canvasSize[0] + canvasSize[1]);
      if (!best || cost < best.cost) best = { ports, from, to, cost };
    }
  }
  return best;
}

function drawSupplyOverlay(view, { nodes, edges, jumps }) {
  const { ctx, canvas, scale } = view;
  const unit = 1 / scale;
  const blue = "#1d4ed8", gray = "#64748b";
  const outline = ([x, y, w, h], gap) => [Math.max(1, x - gap), Math.max(1, y - gap),
    Math.min(canvas.width - 1, x + w + gap), Math.min(canvas.height - 1, y + h + gap)];
  const boxes = new Map([...nodes].map(([id, node]) => [id, outline(node.bbox, (node.current || node.focused ? 5 : 3) * unit)]));
  const obstacles = [...boxes.values(), ...view.components.filter(item => validOverlayBox(item.bbox))
    .map(item => outline(item.bbox, 0))];
  const groups = new Map();
  for (const edge of edges) {
    const key = JSON.stringify([edge.from, edge.net]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(edge);
  }
  const tags = [];
  ctx.save();
  ctx.lineJoin = "round";
  const stroke = (points, blocked, width = 2) => {
    ctx.beginPath();
    points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
    ctx.strokeStyle = "#fff"; ctx.lineWidth = (width + 2) * unit; ctx.setLineDash([]); ctx.stroke();
    ctx.strokeStyle = blocked ? gray : blue; ctx.lineWidth = width * unit;
    ctx.setLineDash(blocked ? [5 * unit, 4 * unit] : []); ctx.stroke();
    ctx.setLineDash([]);
  };
  for (const group of groups.values()) {
    const { from, net } = group[0];
    const route = supplyRoute([boxes.get(from), ...group.map(edge => boxes.get(edge.to))], [canvas.width, canvas.height], obstacles, unit);
    if (!route) continue;
    const [origin, ...branches] = route.ports;
    const blocked = group.every(edge => edge.blocked);
    stroke([origin.onBox, origin.onLane], blocked);
    stroke([route.from, route.to], blocked);
    for (const [i, port] of branches.entries()) {
      const dimmed = group[i].blocked;
      stroke([port.onLane, port.onBox], dimmed);
      const [x, y] = port.onBox;
      const dx = Math.sign(x - port.onLane[0]) * unit, dy = Math.sign(y - port.onLane[1]) * unit;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - dx * 8 + dy * 4, y - dy * 8 - dx * 4);
      ctx.lineTo(x - dx * 8 - dy * 4, y - dy * 8 + dx * 4);
      ctx.fillStyle = dimmed ? gray : blue; ctx.fill();
    }
    tags.push({ text: `${net}${blocked ? " · 受阻" : ""}`, x: origin.onLane[0] + 5 * unit,
      y: origin.onLane[1] + 4 * unit, color: blocked ? gray : blue });
  }
  const jumpRows = new Map();
  for (const { id, label, blocked, locate } of jumps) {
    const [left, top, right, bottom] = boxes.get(id);
    const row = jumpRows.get(id) || 0;
    jumpRows.set(id, row + 1);
    const steps = (row + 1) * 19 * unit;
    tags.push({ text: `${label} ↗`, x: right + 5 * unit,
      y: bottom + steps < canvas.height ? bottom + steps - 16 * unit : top - steps,
      color: blocked ? gray : blue, locate });
  }
  for (const [id, node] of nodes) {
    const [left, top, right, bottom] = boxes.get(id);
    const strong = node.current || node.focused;
    const color = node.status === "risk" ? "#dc2626" : node.status === "blocked" ? gray : blue;
    stroke([[left, top], [right, top], [right, bottom], [left, bottom], [left, top]], node.status === "blocked", strong ? 3 : 2);
    if (color !== blue && node.status !== "blocked") {
      ctx.strokeStyle = color; ctx.lineWidth = (strong ? 3 : 2) * unit;
      ctx.strokeRect(left, top, right - left, bottom - top);
    }
    const suffix = node.status === "blocked" ? " · 受阻" : node.status === "risk" ? " · 风险" : "";
    tags.push({ text: (node.hasDeviceBox ? node.label : `${node.label} 支路`) + suffix,
      x: left, y: top >= 19 * unit ? top - 19 * unit : bottom + 3 * unit, color, strong });
  }
  // Cross-page tags are drawn last so their hit areas match the visible link.
  for (const { text, x, y, color, strong, locate } of tags.sort((a, b) => Boolean(a.locate) - Boolean(b.locate))) {
    ctx.font = `${strong ? "bold " : ""}${11 * unit}px sans-serif`;
    const width = Math.min(ctx.measureText(text).width + 10 * unit, canvas.width);
    const height = 16 * unit;
    const left = Math.max(0, Math.min(x, canvas.width - width));
    const top = Math.max(0, Math.min(y, canvas.height - height));
    ctx.fillStyle = strong || locate ? color : "#fff";
    ctx.fillRect(left, top, width, height);
    ctx.fillStyle = strong || locate ? "#fff" : color;
    if (width > 10 * unit) ctx.fillText(text, left + 5 * unit, top + 12 * unit, width - 10 * unit);
    if (locate) view.supplyHits.push({ supplyJump: locate, bbox: [left, top, width, height] });
  }
  ctx.restore();
}

function drawSelectedFocus(view, location) {
  const { ctx, canvas, scale } = view;
  const [x, y, w, h] = location.bbox;
  const { label, risk, flashUntil } = location.assessmentFocus || location.moduleFocus;
  // Use screen-sized strokes and text even when the source canvas is fitted to a small viewport.
  const unit = 1 / scale;
  const left = Math.max(4 * unit, x - 7 * unit);
  const top = Math.max(4 * unit, y - 7 * unit);
  const right = Math.min(canvas.width - 4 * unit, x + w + 7 * unit);
  const bottom = Math.min(canvas.height - 4 * unit, y + h + 7 * unit);
  const color = location.moduleFocus ? "#2563eb" : risk ? "#dc2626" : "#b45309";
  ctx.save();
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 8 * unit;
  ctx.strokeRect(left, top, right - left, bottom - top);
  ctx.strokeStyle = color;
  ctx.lineWidth = 4 * unit;
  ctx.globalAlpha = flashUntil && !view.blinkOn ? 0.38 : 1;
  ctx.strokeRect(left, top, right - left, bottom - top);
  ctx.globalAlpha = 1;
  ctx.font = `bold ${13 * unit}px sans-serif`;
  const labelWidth = Math.min(ctx.measureText(label).width + 12 * unit, canvas.width);
  const labelLeft = Math.min(left, canvas.width - labelWidth);
  const labelTop = top >= 24 * unit ? top - 24 * unit : Math.max(0, Math.min(bottom + 4 * unit, canvas.height - 20 * unit));
  ctx.fillStyle = color;
  ctx.fillRect(labelLeft, labelTop, labelWidth, 20 * unit);
  ctx.fillStyle = "#fff";
  if (labelWidth > 12 * unit) ctx.fillText(label, labelLeft + 6 * unit, labelTop + 14 * unit, labelWidth - 12 * unit);
  ctx.restore();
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
  if (comp.connectionTarget) {
    lines.push(`连接 ${comp.connectionStatus}: ${comp.connectionEvidence}`);
    lines.push(`点击跳转 ${comp.connectionTarget.source_id} / ${comp.connectionTarget.net}`);
  }
  const res = overlay.results?.[comp.resultKey || comp.ref];
  if (res) {
    lines.push(`标称 ${res.nominal.toFixed(3)}V | EVA ${res.eva_min.toFixed(3)}~${res.eva_max.toFixed(3)}V`);
    if (res.quality === "reference") lines.push("参考估算：非全工况保证，不作为验证通过结论", ...(res.assumptions || []));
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
  const target = overlayTargetAt(e);
  const found = target?.component || null;
  overlay.canvas.style.cursor = target ? "pointer" : "";
  if (overlay.hoverComp === found) return;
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

// ---------- 图纸库(标签页 3) ----------
let libraryRenderVersion = 0;
let drawingLibrary = null;
const libraryDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

async function renderLibrary() {
  const version = ++libraryRenderVersion;
  try {
    const catalog = await window.wcca.listDrawingLibrary();
    if (version !== libraryRenderVersion) return;
    drawingLibrary = catalog;
    $("lib-results").textContent = "";
    paintLibrary();
  } catch (error) {
    if (version !== libraryRenderVersion) return;
    drawingLibrary = null;
    $("lib-grid").replaceChildren();
    $("lib-stats").textContent = "";
    $("lib-results").textContent = `无法读取图纸库：${error.message}`;
    log($("lib-results").textContent);
  }
}

function archiveAssessmentLabel(assessment) {
  if (assessment.kind === "recognized") return "仅识图 · 未评估";
  if (assessment.kind === "report-only") return "有旧版报告 · 无可核对的摘要";
  if (assessment.kind === "unavailable") return "档案状态无法核对";
  return `${assessment.stale ? "上次评估" : "已评估"} · ${assessment.risks} 项风险 · ${assessment.unassessed} 项未评估`;
}

function paintLibrary() {
  if (!drawingLibrary) return;
  const { drawings, archiveCount } = drawingLibrary;
  const query = $("lib-search").value.trim().toLowerCase();
  const matches = query ? drawings.filter(drawing =>
    [drawing.name, ...drawing.aliases].some(name => name.toLowerCase().includes(query))) : drawings;
  $("lib-stats").textContent = query ? `找到 ${matches.length} / ${drawings.length} 份原图`
    : `${drawings.length} 份原图 · ${archiveCount} 个识图档案`;
  const grid = $("lib-grid");
  const open = new Set(Array.from(grid.querySelectorAll(".lib-drawing[open]"), row => row.dataset.drawingId));
  grid.replaceChildren();
  if (!matches.length) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = query ? "没有匹配的原文件名。" : "暂无档案。识图结果保存后会自动出现在这里。";
    grid.appendChild(empty);
  }
  for (const drawing of matches) {
    const entry = document.createElement("details");
    entry.className = "lib-drawing"; entry.dataset.drawingId = drawing.id; entry.open = open.has(drawing.id);
    entry.innerHTML = `<summary><strong class="lib-drawing-title"></strong><span class="lib-drawing-meta"></span></summary><ul class="lib-archives"></ul>`;
    entry.querySelector(".lib-drawing-title").textContent = drawing.name;
    entry.querySelector(".lib-drawing-meta").textContent =
      `${drawing.archives.length} 条识图记录${drawing.mtime ? ` · 最近 ${libraryDate.format(drawing.mtime)}` : ""}`;
    const list = entry.querySelector(".lib-archives");
    for (const archive of drawing.archives) {
      const row = document.createElement("li");
      row.className = "lib-archive"; row.dataset.archive = archive.key;
      row.innerHTML = `<div class="lib-archive-main"><strong class="lib-scope"></strong>
        <div class="lib-archive-meta"><span class="lib-assessment"></span><span class="lib-archive-date"></span></div></div>
        <div class="lib-archive-actions">
          <button class="lib-open ghost" type="button">打开档案</button>
          <button class="lib-delete ghost" type="button">删除这条</button>
        </div>`;
      row.querySelector(".lib-scope").textContent = archive.scope;
      const assessment = row.querySelector(".lib-assessment");
      assessment.textContent = archiveAssessmentLabel(archive.assessment);
      assessment.classList.toggle("risk", archive.assessment.risks > 0);
      if (archive.mtime) row.querySelector(".lib-archive-date").textContent = ` · ${libraryDate.format(archive.mtime)}`;
      const openButton = row.querySelector(".lib-open");
      openButton.setAttribute("aria-label", `打开档案：${drawing.name} · ${archive.scope}`);
      openButton.onclick = () => openArchiveCard(archive);
      const remove = row.querySelector(".lib-delete");
      remove.setAttribute("aria-label", `永久删除这条档案：${drawing.name} · ${archive.scope}`);
      remove.onclick = () => deleteArchiveCard(archive, remove);
      list.appendChild(row);
    }
    grid.appendChild(entry);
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
  state.pdfSelection = null;
  updateSourcePreview(null, "", false);
  state.previewSources = [];
  state.previewTask = null;
  state.previewSourceId = null;
  state.imagePaths = [];
  resetAnalysisView();
  renderSourceList();
}

function resetAnalysisView() {
  window.WorkflowUI?.reset();
  state.jsonPath = null;
  state.savedJson = "";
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
    img: null, imgPath: null, data: null, results: {}, issues: {}, pointIssues: new Map(), components: [],
    blockIssues: {}, issueFrames: [], selectedIssueBlockId: "", flashUntil: 0,
    selectedLocation: null, resultMode: null, annotationHits: [],
    hoverComp: null, flashBlockId: "", scale: 1, blinkOn: true,
    sourceId: "", views: {}, jsonPath: null,
    fit: true,
  });
  $("overlay-sheets").replaceChildren();
  $("joint-connections").replaceChildren();
  $("joint-issues").replaceChildren();
  $("report-issues").replaceChildren();
  $("joint-tps").replaceChildren();
  $("report-tps").replaceChildren();
  state.activeTask = null;
  overlay.canvas.width = 300;
  overlay.canvas.height = 150;
  applyZoom();
  updateOverlayPanels();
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
    const message = "已永久删除所选档案。";
    log(`> ${message}`);
    $("lib-results").textContent = message;
  } catch (error) {
    const message = `删除失败：${error.message}`;
    log(message);
    $("lib-results").textContent = message;
  } finally {
    button.disabled = false;
  }
}

async function openArchiveCard(c) {
  try {
    const p = await window.wcca.openArchive(c.fp, c.where);
    if (!p) throw new Error("档案不存在，可能已移动。请刷新图纸库。");
    if (!(await loadJson(p))) return;
    document.querySelector('.tab[data-tab="overlay"]').click();
    log(`> 已从图纸库载入: ${c.fp}`);
  } catch (error) {
    $("lib-results").textContent = `打不开档案：${error.message}`;
    log($("lib-results").textContent);
  }
}

// 器件检索
let searchTimer = null;
let searchVersion = 0;
$("lib-search").addEventListener("input", paintLibrary);
$("lib-device-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runArchiveSearch, 300);
});
async function runArchiveSearch() {
  const version = ++searchVersion;
  const input = $("lib-device-search");
  const q = input.value.trim();
  const box = $("lib-device-results");
  if (!q) { box.replaceChildren(); return; }
  try {
    const hits = await window.wcca.searchArchives(q);
    if (version !== searchVersion || q !== input.value.trim()) return;
    box.textContent = hits.length ? `「${q}」命中 ${hits.length} 条档案：` : `「${q}」未找到匹配的器件。`;
    for (const h of hits) {
      const drawing = drawingLibrary?.drawings.find(entry => entry.archives.some(a => a.fp === h.fp && a.where === h.where));
      const scope = drawing?.archives.find(a => a.fp === h.fp && a.where === h.where)?.scope;
      const item = document.createElement("button");
      item.type = "button"; item.className = "ghost lib-device-hit";
      item.textContent = `${drawing?.name || "识图档案"}${scope ? ` · ${scope}` : ""}：${h.matches.join("、")}`;
      item.onclick = () => openArchiveCard(h);
      box.appendChild(item);
    }
  } catch (error) {
    if (version !== searchVersion || q !== input.value.trim()) return;
    box.textContent = `器件检索失败：${error.message}`;
    log(box.textContent);
  }
}

$("btn-lib-refresh").onclick = renderLibrary;
$("btn-lib-scan").onclick = async () => {
  const button = $("btn-lib-scan");
  const status = $("lib-scan-status");
  button.disabled = true;
  status.textContent = "扫描中…";
  try {
    const r = await window.wcca.scanFolder();
    status.textContent = r
      ? `扫描 ${r.scanned} 张图片 · 新登记 ${r.added} 张 · 已登记 ${r.known} 张${r.truncated ? "（已达上限）" : ""}。没有新增识图档案。`
      : "";
  } catch (error) {
    status.textContent = `扫描失败：${error.message}`;
    log(status.textContent);
  } finally { button.disabled = false; }
};

document.querySelector('.tab[data-tab="library"]').addEventListener("click", renderLibrary);

// ---------- PDF 整本导入(页级指纹 + 分拣) ----------
let pdfState = { docFp: null, path: null, doc: null, pages: [] };
const pdfHintCache = new Map();
const pdfTextBudget = () => ({ remaining: 1200 });

async function readLocalPdfHints(page, docFp, pageNo, budget) {
  const key = `${docFp}:${pageNo}`;
  const saved = pdfHintCache.get(key);
  if (saved) return saved;
  const startedAt = performance.now();
  let text;
  try { text = await PdfEvidence.readPage(page, Math.min(200, budget.remaining), pdfjsLib); }
  catch (failure) {
    log(`> PDF 第 ${pageNo} 页本地文字读取失败，保留读图：${failure.message}`);
    text = { reason: "read_error" };
  }
  budget.remaining -= performance.now() - startedAt;
  const hints = { doc_fp: docFp, page_no: pageNo, text };
  if (text.reason !== "read_limit" && text.reason !== "read_error") {
    pdfHintCache.set(key, hints);
    if (pdfHintCache.size > 64) pdfHintCache.delete(pdfHintCache.keys().next().value);
  }
  return hints;
}

function cancelPdfWork(work) {
  if (!work) return;
  work.cancelled = true;
  work.task?.cancel();
}

function replacePdfDocument(path) {
  const previous = pdfState;
  cancelPdfWork(previous.thumbnails);
  cancelPdfWork(previous.preparing);
  pdfState = { docFp: null, path, doc: null, pages: [], startedAt: performance.now() };
  return previous.doc;
}

$("btn-pick-pdf").onclick = () => withBusy($("btn-pick-pdf"), async () => {
  const p = await window.wcca.pickFile([
    { name: "原理图 PDF", extensions: ["pdf"] }]);
  await selectPdf(p);
});

async function selectPdf(p) {
  if (!p) return;
  if (window.WorkflowUI?.enabled && !await window.WorkflowUI.prepareNavigation()) return;
  if (!window.WorkflowUI?.enabled && state.jsonPath && $("json-text").value !== state.savedJson &&
      !(await window.wcca.confirmDiscard())) return;
  resetAnalysisView();
  const sequence = ++state.sourceSequence;
  state.imagePaths = [];
  state.activeTask = null;
  state.awaitingSubmit = true;
  state.previewSources = [];
  state.previewTask = null;
  state.previewSourceId = null;
  state.pdfSelection = null;
  state.sourcePurposes = {};
  state.additionalSources = [];
  const previousDoc = replacePdfDocument(p);
  $("pdf-modal").style.display = "none";
  $("btn-pdf-pages").classList.add("hidden");
  $("pdf-progress").textContent = "";
  $("pdf-render-status").textContent = "正在读取 PDF…";
  updateSourcePreview(null, p, false);
  renderSourceList();
  log(`> 导入 PDF: ${p}`);
  try {
    if (previousDoc) await previousDoc.destroy();
    const info = await window.wcca.pdfOpen(p);
    if (sequence !== state.sourceSequence) return;
    pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
    const data = Uint8Array.from(atob(info.base64), (c) => c.charCodeAt(0));
    const doc = await pdfjsLib.getDocument({ data }).promise;
    if (sequence !== state.sourceSequence) {
      await doc.destroy();
      return;
    }
    pdfState.docFp = info.docFp;
    pdfState.doc = doc;
    const n = doc.numPages;
    const analyzed = new Set(info.analyzedPages || []);
    pdfState.pages = Array.from({ length: n }, (_, i) =>
      ({ no: i + 1, selected: true, analyzed: analyzed.has(i + 1), hiSaved: false }));
    log(`> PDF 共 ${n} 页(指纹 ${info.docFp}),正在渲染预览...`);
    $("btn-pdf-pages").classList.remove("hidden");
    openPdfModal();
    window.WorkflowUI?.renderImportStep();
  } catch (error) {
    if (sequence === state.sourceSequence) $("pdf-render-status").textContent = `PDF 导入失败: ${error.message}`;
    throw error;
  }
}

function openPdfModal() {
  $("pdf-page-options").open = false;
  $("pdf-modal").style.display = "flex";
  $("pdf-title").textContent =
    `PDF 分拣:${pdfState.path.split("\\").pop()}(共 ${pdfState.pages.length} 页)`;
  const grid = $("pdf-grid");
  grid.innerHTML = "";
  for (const pg of pdfState.pages) {
    const entry = document.createElement("div");
    const card = document.createElement("div");
    card.id = `pdf-card-${pg.no}`;
    card.setAttribute("role", "checkbox");
    card.tabIndex = 0;
    card.setAttribute("aria-label", `第 ${pg.no} 页`);
    card.style.cssText = "border:2px solid #cbd5e1;border-radius:8px;padding:6px;cursor:pointer;background:#fff";
    card.innerHTML = `
      <canvas style="width:100%;background:#f8fafc"></canvas>
      <div style="display:flex;justify-content:space-between;font-size:12px;padding-top:4px">
        <span>第 ${pg.no} 页</span><span class="pdf-badge muted">…</span>
      </div>`;
    entry.appendChild(card);
    if (window.WorkflowUI?.enabled) {
      const exclusion = document.createElement("button");
      exclusion.id = `pdf-exclusion-${pg.no}`;
      exclusion.type = "button";
      exclusion.className = "ghost pdf-exclusion";
      exclusion.setAttribute("aria-label", `不自动补看第 ${pg.no} 页`);
      exclusion.onclick = () => {
        if (pdfState.preparing) return;
        pg.excluded = !pg.excluded;
        if (pg.excluded) pg.selected = false;
        updatePdfSelection();
      };
      entry.appendChild(exclusion);
    }
    card.onclick = () => {
      if (pdfState.preparing || pg.excluded) return;
      pg.selected = !pg.selected;
      updatePdfSelection();
    };
    card.onkeydown = event => {
      if (event.target === card && (event.key === " " || event.key === "Enter")) {
        event.preventDefault();
        card.click();
      }
    };
    grid.appendChild(entry);
    updatePdfBadge(pg, card);
  }
  updatePdfSelection();
  startPdfThumbnails();
}

function updatePdfSelection() {
  const selected = pdfState.pages.filter(page => page.selected);
  const preparing = pdfState.preparing;
  for (const pg of pdfState.pages) {
    const card = $(`pdf-card-${pg.no}`);
    if (!card) continue;
    card.style.borderColor = pg.selected ? "#2563eb" : "#e2e8f0";
    card.style.opacity = pg.selected ? "1" : "0.45";
    card.setAttribute("aria-checked", String(pg.selected));
    card.setAttribute("aria-disabled", String(Boolean(preparing || pg.excluded)));
    card.title = pg.excluded ? "已排除，可在「更多选页设置」中恢复" : "";
    const exclusion = $(`pdf-exclusion-${pg.no}`);
    if (exclusion) {
      exclusion.disabled = Boolean(preparing);
      exclusion.textContent = pg.excluded ? "允许补看" : "不补看";
      exclusion.setAttribute("aria-pressed", String(Boolean(pg.excluded)));
    }
  }
  const previewFailed = selected.some(page => page.previewError);
  const retry = selected.some(page => page.error);
  const excluded = pdfState.pages.filter(page => page.excluded).length;
  $("pdf-selection").textContent = `已选 ${selected.length} 页${excluded ? ` · 排除 ${excluded} 页` : ""}${previewFailed ? " · 含预览渲染失败页，请取消该页或重新导入"
    : retry ? " · 高清准备失败，可重试或取消该页" : ""}`;
  const hasPreview = pdfState.pages.some(page => page.thumbnail);
  $("pdf-confirm").textContent = preparing ? "正在准备高清页…" : `${retry ? "重试准备" : "确定选择"}（${selected.length} 页）`;
  $("pdf-confirm").disabled = Boolean(preparing) || !selected.length || !hasPreview || previewFailed;
  $("pdf-select-all").disabled = $("pdf-select-none").disabled = Boolean(preparing);
}

function updatePdfBadge(pg, card = $(`pdf-card-${pg.no}`)) {
  const badge = card?.querySelector(".pdf-badge");
  if (!badge) return;
  const failure = pg.previewError || pg.error;
  badge.textContent = failure ? "渲染失败" : pg.analyzed ? "✓ 已有单页结果"
    : pg.hiSaved ? "高清已就绪" : pg.thumbnail ? "待分析" : "等待预览";
  badge.style.color = failure ? "#dc2626" : pg.analyzed || pg.hiSaved ? "#059669" : "#64748b";
  badge.title = failure || (pg.analyzed ? "可继续选中参与本次联合分析；单页结果不会替代跨页连接识别" : "");
}

const pdfWorkCurrent = (context, work) => context === pdfState && !work.cancelled;

async function renderPdfCanvas(page, canvas, viewport, work) {
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const task = page.render({ canvasContext: canvas.getContext("2d"), viewport });
  work.task = task;
  try { await task.promise; }
  finally { work.task = null; }
}

async function renderPdfThumbnail(context, pg, page, work) {
  const canvas = $(`pdf-card-${pg.no}`).querySelector("canvas");
  const size = page.getViewport({ scale: 1 });
  await renderPdfCanvas(page, canvas, page.getViewport({ scale: 160 / size.height }), work);
  if (!pdfWorkCurrent(context, work)) return;
  pg.thumbnail = canvas.toDataURL("image/png");
  if (!context.firstThumbnail) {
    context.firstThumbnail = true;
    log(`[耗时] PDF 首张缩略图：${Math.round(performance.now() - context.startedAt)} ms（${context.pages.length} 页文档）`);
  }
  updatePdfBadge(pg);
}

function startPdfThumbnails() {
  const context = pdfState;
  if (!context.doc || context.thumbnails || context.preparing || $("pdf-modal").style.display !== "flex" ||
      !context.pages.some(pg => !pg.thumbnail && !pg.previewError)) return;
  const work = context.thumbnails = {};
  work.promise = (async () => {
    try {
      for (const pg of context.pages) {
        if (!pdfWorkCurrent(context, work)) break;
        if (pg.thumbnail || pg.previewError) continue;
        const status = `正在生成 PDF 缩略图 · 第 ${pg.no}/${context.pages.length} 页`;
        $("pdf-progress").textContent = $("pdf-render-status").textContent = status;
        let page;
        try {
          page = await context.doc.getPage(pg.no);
          if (!pdfWorkCurrent(context, work)) break;
          await renderPdfThumbnail(context, pg, page, work);
        } catch (failure) {
          if (!pdfWorkCurrent(context, work)) break;
          pg.previewError = failure.message;
          updatePdfBadge(pg);
          log(`> PDF 第 ${pg.no} 页预览渲染失败：${failure.message}`);
        } finally { page?.cleanup(); }
        if (pdfWorkCurrent(context, work)) updatePdfSelection();
      }
      if (!pdfWorkCurrent(context, work)) return;
      const failures = context.pages.filter(pg => pg.previewError).length;
      const status = failures ? `PDF 缩略图就绪，${failures} 页预览失败。` : `PDF 缩略图就绪（${context.pages.length} 页）`;
      $("pdf-progress").textContent = $("pdf-render-status").textContent = status;
    } finally {
      if (context.thumbnails === work) context.thumbnails = null;
      if (context === pdfState && work.cancelled) startPdfThumbnails();
    }
  })();
  void work.promise.catch(failure => {
    if (pdfWorkCurrent(context, work)) $("pdf-render-status").textContent = `PDF 预览失败：${failure.message}`;
    log(`> PDF 预览失败：${failure.message}`);
  });
}

async function preparePdfPage(context, pg, work, budget, { thumbnail = true } = {}) {
  let page, hi;
  try {
    page = await context.doc.getPage(pg.no);
    if (!pdfWorkCurrent(context, work)) return;
    if (thumbnail && !pg.thumbnail) await renderPdfThumbnail(context, pg, page, work);
    if (!pdfWorkCurrent(context, work)) return;
    const viewport = page.getViewport({ scale: 2.0 });
    const size = { width: Math.floor(viewport.width), height: Math.floor(viewport.height) };
    const cached = await window.wcca.pdfReusePage(context.docFp, pg.no, size);
    if (!pdfWorkCurrent(context, work)) return;
    let saved = cached;
    if (!saved) {
      hi = document.createElement("canvas");
      await renderPdfCanvas(page, hi, viewport, work);
      if (!pdfWorkCurrent(context, work)) return;
      saved = await window.wcca.pdfSavePage(context.docFp, pg.no, hi.toDataURL("image/png").split(",")[1], context.path, size);
    }
    if (!pdfWorkCurrent(context, work)) return;
    const localHint = window.WorkflowUI?.enabled ? await readLocalPdfHints(page, context.docFp, pg.no, budget) : undefined;
    if (!pdfWorkCurrent(context, work)) return;
    Object.assign(pg, saved, { hiSaved: true, localHint });
    return cached ? "cached" : "rendered";
  } finally {
    if (hi) hi.width = hi.height = 0;
    page?.cleanup();
  }
}

async function preparePdfUpstream(selection, sources, currentSelection) {
  const context = pdfState;
  if (!selection || selection.docFp !== context.docFp || !context.doc) return { additions: [], unresolved: [] };
  const selected = sources.filter(source => source.purpose === "circuit" && source.pdf?.doc_fp === context.docFp);
  if (!selected.some(source => source.localHint?.text?.upstream?.references.length)) return { additions: [], unresolved: [] };
  if (context.preparing) throw new Error("PDF 页正在准备，请完成后再提交");
  const included = new Set(selected.map(source => source.pdf.page_no));
  const excluded = new Set(selection.excludedPageNos || []);
  const available = context.pages.filter(pg => !excluded.has(pg.no) &&
    !["ignore", "bom"].includes(state.sourcePurposes[`${context.docFp}:${pg.no}`]));
  const work = context.preparing = {};
  const thumbnailWork = context.thumbnails;
  cancelPdfWork(thumbnailWork);
  updatePdfSelection();
  const additions = [], unresolved = [];
  const current = () => currentSelection() && pdfWorkCurrent(context, work);
  const contents = new Map(selected.map(source => [source.pdf.page_no, source.localHint?.text || {}]));
  const budget = { remaining: 2200 };
  const status = $("pdf-render-status");
  status.textContent = "正在同一份 PDF 内查找上游页…";
  let timer, timedOut = false;
  const lookup = async () => {
    await thumbnailWork?.promise;
    for (const pg of available) {
      if (!current() || budget.remaining <= 0) return;
      if (contents.has(pg.no)) continue;
      let page;
      try {
        page = await context.doc.getPage(pg.no);
        if (!current()) return;
        const { text } = await readLocalPdfHints(page, context.docFp, pg.no, budget);
        if (!current()) return;
        contents.set(pg.no, text);
      } catch (failure) {
        if (!current()) return;
        if (budget.remaining > 0) log(`[PDF 追溯] 第 ${pg.no} 页无法核对页签：${failure.message}`);
        return;
      } finally { page?.cleanup(); }
    }
    if (!current()) return;
    if ([...contents.values()].some(text => ["read_limit", "read_error"].includes(text.reason))) {
      log("[PDF 追溯] 有页签未能读取，保留本次起始页，未猜测目标页。");
      return;
    }
    const plan = PdfEvidence.upstreamPagePlan(included, contents, Math.min(8, 500 - sources.length));
    unresolved.push(...plan.unresolved);
    const reasons = { ambiguous: "有多个相同页签", unavailable: "在允许的 PDF 页内找不到目标页",
      not_circuit: "目标页不是可确认的电路页", limit: "已达到自动补看上限" };
    for (const item of plan.unresolved) log(`[PDF 追溯] 第 ${item.from} 页「${item.reference}」：${reasons[item.reason]}。`);
    const name = context.path.split(/[\\/]/).pop();
    for (const item of plan.additions) {
      if (!current()) return;
      if (!included.has(item.from)) continue;
      const pg = context.pages[item.page - 1];
      try {
        if (!pg.hiSaved) await preparePdfPage(context, pg, work, budget, { thumbnail: false });
        if (!current()) return;
        included.add(pg.no);
        additions.push({ imagePath: pg.imagePath, name: `${name} · 第 ${pg.no} 页`, purpose: "circuit",
          pdf: { doc_fp: context.docFp, name, page_no: pg.no,
            upstream_reference: { from_page_no: item.from, reference: item.reference } },
          localHint: pg.localHint });
        log(`[PDF 追溯] 第 ${item.from} 页「${item.reference}」→ 自动补看第 ${pg.no} 页；连线仍需原图核实。`);
      } catch (failure) {
        if (current()) {
          unresolved.push({ from: item.from, reference: item.reference, reason: "prepare_failed" });
          log(`[PDF 追溯] 第 ${pg.no} 页高清准备失败，未添加该页：${failure.message}`);
        }
      }
    }
  };
  try {
    await Promise.race([lookup(), new Promise(resolve => {
      timer = setTimeout(() => { timedOut = true; cancelPdfWork(work); resolve(); }, 6500);
    })]);
    if (timedOut) log("[PDF 追溯] 自动补看时间已用完，继续使用已准备的页。");
    if (!currentSelection() || (!timedOut && !current())) return null;
    if (budget.remaining <= 0 && !additions.length) log("[PDF 追溯] 页签查找达到读取限额，不猜测缺页。");
    status.textContent = additions.length
      ? `自动补看 PDF 第 ${additions.map(source => source.pdf.page_no).join("、")} 页`
      : "未自动补看 PDF 页，保留所选范围";
    return { additions, unresolved: unresolved.filter(item => included.has(item.from)) };
  } finally {
    clearTimeout(timer);
    if (context.preparing === work) context.preparing = null;
    if (context === pdfState) {
      updatePdfSelection();
      startPdfThumbnails();
    }
  }
}

$("pdf-select-all").onclick = () => {
  if (pdfState.preparing) return;
  pdfState.pages.forEach(page => { page.selected = !page.excluded; });
  updatePdfSelection();
};
$("pdf-select-none").onclick = () => {
  if (pdfState.preparing) return;
  pdfState.pages.forEach(page => { page.selected = false; });
  updatePdfSelection();
};
$("pdf-close").onclick = () => {
  cancelPdfWork(pdfState.preparing);
  cancelPdfWork(pdfState.thumbnails);
  if (state.pdfSelection?.docFp === pdfState.docFp) {
    const confirmed = new Set(state.pdfSelection.pageNos);
    const excluded = new Set(state.pdfSelection.excludedPageNos);
    pdfState.pages.forEach(page => { page.selected = confirmed.has(page.no); page.excluded = excluded.has(page.no); });
    updatePdfSelection();
  }
  $("pdf-modal").style.display = "none";
  $("pdf-render-status").textContent = state.pdfSelection?.docFp === pdfState.docFp
    ? `已确认 ${state.pdfSelection.pageNos.length} 页` : "预览已暂停，可重新选页";
};
$("btn-pdf-pages").onclick = () => {
  $("pdf-page-options").open = false;
  $("pdf-modal").style.display = "flex";
  updatePdfSelection();
  startPdfThumbnails();
};

$("pdf-confirm").onclick = async () => {
  if ($("pdf-confirm").disabled || pdfState.preparing || !pdfState.doc) return;
  const context = pdfState;
  const { docFp, path, pages } = context;
  const selected = pages.filter(pg => pg.selected);
  const nos = selected.map(p => p.no);
  const excludedPageNos = pages.filter(pg => pg.excluded).map(pg => pg.no);
  const sameSelection = state.pdfSelection?.docFp === docFp &&
    JSON.stringify(state.pdfSelection.pageNos) === JSON.stringify(nos) &&
    JSON.stringify(state.pdfSelection.excludedPageNos || []) === JSON.stringify(excludedPageNos);
  if (sameSelection) {
    $("pdf-close").onclick();
    return;
  }
  const work = context.preparing = {};
  const thumbnailWork = context.thumbnails;
  cancelPdfWork(thumbnailWork);
  updatePdfSelection();
  let rendered = 0, reused = 0, current;
  try {
    await thumbnailWork?.promise;
    if (!pdfWorkCurrent(context, work)) return;
    if (state.jsonPath && $("json-text").value !== state.savedJson &&
        !(await window.wcca.confirmDiscard())) return;
    if (!pdfWorkCurrent(context, work)) return;
    const startedAt = performance.now();
    const textBudget = pdfTextBudget();
    for (const [index, pg] of selected.entries()) {
      current = pg;
      pg.error = "";
      const status = `正在准备所选高清页 ${index + 1}/${selected.length} · 第 ${pg.no} 页`;
      $("pdf-progress").textContent = $("pdf-render-status").textContent = status;
      const result = pg.hiSaved ? "cached" : await preparePdfPage(context, pg, work, textBudget);
      if (!pdfWorkCurrent(context, work)) return;
      if (result === "cached") reused++;
      else if (result === "rendered") rendered++;
      updatePdfBadge(pg);
    }
    current = null;
    const preferredPage = state.previewSources.find(source => source.id === state.previewSourceId)?.pdf?.page_no;
    resetAnalysisView();
    state.pdfSelection = { docFp, path, pageNos: nos, excludedPageNos };
    state.awaitingSubmit = true;
    state.previewTask = null;
    const name = path.split(/[\\/]/).pop();
    state.previewSources = selected.map(page => ({
      id: `${docFp}:${page.no}`, imagePath: page.imagePath,
      name: `${name} · 第 ${page.no} 页`,
      pdf: { doc_fp: docFp, name, page_no: page.no },
      localHint: page.localHint,
    }));
    const preview = state.previewSources.find(source => source.pdf.page_no === preferredPage) || state.previewSources[0];
    state.previewSourceId = preview.id;
    $("pdf-modal").style.display = "none";
    $("pdf-render-status").textContent = `所选 ${nos.length} 页高清已就绪`;
    updateSourcePreview(preview.imagePath, preview.name, false);
    renderSourceList();
    log(`[耗时] PDF 选中页高清准备：${Math.round(performance.now() - startedAt)} ms（新渲染 ${rendered} 页，复用 ${reused} 页）`);
    log(`> 已确认 PDF ${nos.length} 页，尚未提交；请点击“识图并准备资料”`);
  } catch (failure) {
    if (!pdfWorkCurrent(context, work)) return;
    if (current) { current.error = failure.message; updatePdfBadge(current); }
    const message = `PDF ${current ? `第 ${current.no} 页` : ""}高清准备失败：${failure.message}`;
    $("pdf-progress").textContent = $("pdf-render-status").textContent = message;
    log(`> ${message}`);
  } finally {
    context.preparing = null;
    if (context === pdfState) {
      updatePdfSelection();
      startPdfThumbnails();
    }
  }
};

async function submitSelectedPdf(sequence) {
  const selection = state.pdfSelection;
  if (!selection) throw new Error("请先确认 PDF 选页");
  const r = await window.wcca.pdfSendPages(selection.docFp, selection.pageNos, window.WorkflowUI?.enabled
    ? selection.pageNos.map(no => state.sourcePurposes[`${selection.docFp}:${no}`] || "circuit") : undefined);
  if (sequence !== state.sourceSequence || selection !== state.pdfSelection) return;
  const preferredPage = state.previewSources.find(source => source.id === state.previewSourceId)?.pdf?.page_no;
  state.activeTask = r.fingerprint;
  state.awaitingSubmit = false;
  state.previewTask = r.fingerprint;
  state.previewSources = r.mode === "joint" ? r.sources.map(source =>
    ({ ...source, imagePath: sourceImagePath(r.archiveDir, source) })) : [{
      id: "S" + r.fingerprint, imagePath: r.imagePath, name: r.name,
      pdf: { doc_fp: selection.docFp, page_no: r.pageNo },
    }];
  const preview = state.previewSources.find(source => source.pdf.page_no === preferredPage) || state.previewSources[0];
  state.previewSourceId = preview.id;
  updateSourcePreview(preview.imagePath, preview.name, false);
  renderSourceList();
  handleStatus(r.status);
  log(`> PDF ${r.mode === "joint" ? `联合任务（${selection.pageNos.length} 页）` : `第 ${r.pageNo} 页`}: ${
    r.alreadyDone ? "已有档案，正在加载" : r.alreadyQueued ? "已在队列中" : "已提交"}`);
  if (r.mode === "joint") log("> 所选页将共同识别跨页供电连接，核对并保存后运行联合 WCCA");
  const jsonPath = r.existingJson || (r.archiveDir ? r.archiveDir + "\\extraction.json" : null);
  if (jsonPath && (r.alreadyDone || await window.wcca.fileExists(jsonPath)) &&
      sequence === state.sourceSequence && selection === state.pdfSelection) {
    await loadJson(jsonPath);
  }
}
