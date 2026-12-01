/* global CalculationRoute, ComponentWorkspace, state, overlay, $, log, drawOverlay, extractComponents, collectOverlayComponents, collectOverlayIssues, blockIssueLocations, assessmentItemLocation, itemLocations, validOverlayBox, renderJointControls, applyResultsJson, jumpToLocation, updateOverlayPanels, selectIssueBlock, clearIssueSelection, clearLocationSelection */
(function () {
  const api = ComponentWorkspace;
  const workflow = { enabled: false, workspace: null, file: null, currentId: null,
    previousId: null, panelId: null, panelReadonly: false, panelWorkspace: null, pinned: false, busy: false,
    failure: "", comparison: null, selectedDifference: null, backendStatus: null,
    moduleId: null, moduleRunId: null, moduleReadonly: false, conditionEditor: null, conditionNotice: "",
    panelTarget: null, panelMarker: null, panelRun: null, panelBefore: false, researchFocus: null, evidenceEditing: false, documents: [], projectEditing: false,
    automatic: null, preparing: null, pendingPreparation: null, preparationNotice: "", reusedRecognition: false,
    delivery: null, legacy: null, viewedReport: null };
  const hints = {
    "p-temp-min": "分析温度下限。当前影响电阻温漂；不代表所有芯片温度特性均已建模。正式分析需要工况依据。",
    "p-temp-max": "分析温度上限。与参考温度共同确定电阻温漂范围，当前主要用于 Buck 反馈电阻。",
    "p-rtol": "电阻容差比例，例如 0.01 表示 1%。仅作为缺少单独容差时的显式批量规则，不覆盖器件已有规格。",
    "p-tcr": "单位 ppm/°C。当前主要用于 Buck 反馈电阻。没有器件依据时，正式模式不会自动采用经验值。",
    "p-aging": "电阻老化漂移比例，例如 0.001 表示 0.1%。应对应项目寿命、工况和验证依据。",
    "p-load": "单位 A。当前主要影响电荷泵和串联元件压降，不会自动重新建模所有稳压器负载特性。",
  };
  const icons = () => window.lucide?.createIcons();
  const latestSnapshot = () => api.latestAssessmentSnapshot(workflow.workspace);
  const savedSnapshot = () => latestSnapshot() || workflow.legacy?.snapshot;
  const findSnapshot = id => id === "legacy" ? workflow.legacy?.snapshot
    : workflow.workspace?.check?.id === id ? workflow.workspace?.check
      : workflow.workspace?.runs.find(run => run.id === id) || workflow.workspace?.checks?.find(check => check.id === id);
  const currentSnapshot = () => findSnapshot(workflow.currentId);
  const comparableSnapshot = () => workflow.currentId === "legacy" ? null : currentSnapshot();
  const previousSnapshot = () => {
    const previous = findSnapshot(workflow.previousId);
    return previous?.kind === "legacy" || previous?.id === workflow.currentId ? null : previous;
  };
  const snapshotRevision = snapshot => api.assessmentRevision(workflow.workspace, snapshot);
  const historicalSnapshot = (snapshot = currentSnapshot()) => Boolean(snapshot && snapshot.id !== latestSnapshot()?.id);
  const staleSnapshot = snapshot => Boolean(snapshot && !historicalSnapshot(snapshot) &&
    (workflow.workspace.revision !== snapshotRevision(snapshot) || !api.sameSettings(settingsFromForm(), snapshot.settings)));
  let comparisonView = null;
  let supplySelection = null;
  let supplyCleared = 0;
  let listedModules = null;
  let catalogFile = null;
  let syncPanelFieldNotes = null;
  let syncPanelPowerCheck = null;
  let routeView = null;
  let routeComparisonFocus = null;
  const inspectedGraphs = new WeakMap();
  const supplyLinkState = { pending: "供电连接待确认", conflict: "供电来源有冲突", cycle: "供电关系存在环路",
    unknown: "供电来源未记录", connected: "未能核对上游模块" };
  const drawingStageLabels = { unsupported_topology: "缺计算模型", unconfirmed_connection: "供电关系待确认",
    conflicting_model: "结构有冲突", insufficient_evidence: "模型证据不足", observed_only: "仅结构记录" };
  function checkedSupplyGraph(model, snapshot = currentSnapshot()) {
    if (!model) return null;
    const recorded = snapshot?.extraction === model && snapshot.results?._supply_graph;
    return recorded?.schema_version === 1 ? recorded : inspectedGraphs.get(model)?.graph;
  }

  function inspectSupplyGraph(model) {
    const existing = inspectedGraphs.get(model);
    if (existing) return existing.promise;
    const entry = {};
    entry.promise = window.wcca.inspectSupplyGraph(workflow.file, model).then(graph => {
      entry.graph = graph;
      return graph;
    }, failure => {
      inspectedGraphs.delete(model);
      throw failure;
    });
    inspectedGraphs.set(model, entry);
    return entry.promise;
  }

  function comparison() {
    let previous = previousSnapshot();
    const current = comparableSnapshot();
    if (!current) { workflow.comparison = null; return null; }
    const pending = !previous && staleSnapshot(current);
    if (!previous && pending) previous = current;
    if (!previous) { workflow.comparison = null; return null; }
    const form = pending ? settingsFromForm() : null;
    const signature = pending ? JSON.stringify([workflow.workspace.revision, form]) : "";
    if (workflow.comparison?.previous === previous && workflow.comparison?.savedCurrent === current &&
        workflow.comparison?.signature === signature) return workflow.comparison;
    const draft = pending ? { ...api.beginRun(workflow.workspace, form), number: current.number,
      results: current.results, id: current.id } : current;
    const changes = api.compareRuns(workflow.workspace, previous, draft);
    if (pending) { changes.results = []; changes.diagnostics = []; }
    const parameters = new Map(changes.parameters.map(change => [change.id, change]));
    const results = new Map(changes.results.filter(change => change.tp_id)
      .map(change => [JSON.stringify([change.block_id, change.tp_id]), change]));
    const stateChanges = [...changes.results.filter(change => !change.before || !change.after), ...changes.diagnostics];
    const states = new Map(stateChanges.map(change => [change.block_id, change]));
    const overlayChanges = [...changes.results, ...changes.diagnostics];
    workflow.comparison = { previous, current: draft, savedCurrent: current, signature, pending,
      changes, parameters, results, states, overlayChanges };
    workflow.selectedDifference = null;
    return workflow.comparison;
  }
  function selectedChange(component) {
    const difference = comparison();
    if (!difference) return null;
    const id = JSON.stringify([component.board_id, api.canonicalRef(component.ref)]);
    if (overlay.layers?.parameters && difference.parameters.has(id)) return { type: "parameters", id };
    const resultId = JSON.stringify([component.blockId, component.ref]);
    if (overlay.layers?.results && difference.results.has(resultId)) return { type: "results", id: resultId };
    const state = difference.states.get(component.blockId);
    return overlay.layers?.results && state ? { type: "results", id: state.id } : null;
  }

  function changeNumber(component) {
    const selected = selectedChange(component);
    const difference = comparison();
    if (!selected || !difference) return 0;
    const parameters = difference.changes.parameters;
    return selected.type === "parameters" ? parameters.findIndex(change => change.id === selected.id) + 1
      : parameters.length + difference.overlayChanges.findIndex(change => change.id === selected.id) + 1;
  }

  function changeMarker(model, selected, change = null) {
    const markers = collectOverlayComponents(model, overlay.sourceId);
    if (selected.type === "parameters") return markers.find(component =>
      JSON.stringify([component.board_id, api.canonicalRef(component.ref)]) === selected.id);
    const block = markers.filter(component => component.blockId === change?.block_id);
    return change?.kind === "diagnostic"
      ? block.find(component => component.role === "regulator") || block.find(component => component.role === "testpoint")
      : block.find(component => component.role === "testpoint" && component.ref === change?.tp_id);
  }

  function changeValue(value, unit = "") {
    if (value === null || value === undefined || value === "") return "未提供";
    if (typeof value === "boolean") return value ? "是" : "否";
    if (typeof value === "object") {
      if (Object.hasOwn(value, "nominal")) return `${value.nominal} V / 容差 ${value.tolerance ?? "未提供"}`;
      return JSON.stringify(value);
    }
    return `${typeof value === "number" ? Number(value.toPrecision(8)) : value}${unit ? " " + unit : ""}`;
  }

  function differenceField(field) {
    if (field.key === "conditionSources") return `${field.label}已更新`;
    if (field.key.startsWith("load.")) {
      return `${field.label}：${changeValue(field.before?.value, "A")} → ${changeValue(field.after?.value, "A")}`;
    }
    return `${field.label}：${changeValue(field.before, field.unit)} → ${changeValue(field.after, field.unit)}`;
  }

  const diagnosticLines = change => [
    ...change.removed.map(item => `本次未再报告的${item.category}：${item.line}`),
    ...change.added.map(item => `本次报告的${item.category}：${item.line}`),
  ];

  function voltageLabel(point, mode) {
    if (!point) return "未算出电压";
    const unit = point.unit || "V";
    const details = [];
    if (Number.isFinite(point.nominal)) details.push(`标称 ${changeValue(point.nominal, unit)}`);
    for (const [label, low, high] of [["EVA", point.eva_min, point.eva_max], ["RSS", point.rss_min, point.rss_max]]) {
      if (Number.isFinite(low) && Number.isFinite(high)) details.push(`${label} ${changeValue(low)}～${changeValue(high, unit)}`);
    }
    return [api.resultLabel(point, mode), ...details].join(" · ");
  }

  function recordLabel(snapshot) {
    if (snapshot.number) return `第 ${snapshot.number} 轮`;
    if (snapshot.history_order) return `检查记录 ${snapshot.history_order}`;
    const position = api.assessmentSnapshots(workflow.workspace).findIndex(record => record.id === snapshot.id);
    return position < 0 ? "检查记录" : `检查记录 ${position + 1}`;
  }

  function renderComparisonSummary(difference) {
    const summary = $("comparison-summary");
    summary.hidden = !difference;
    if (!difference) { delete summary.dataset.pair; return; }
    const { previous, savedCurrent, changes } = difference;
    const pair = `${previous.id}:${savedCurrent.id}`;
    if (summary.dataset.pair === pair) return;
    summary.dataset.pair = pair;
    summary.open = true;
    const inputs = new Map(changes.settings.map(field => [field.key, differenceField(field)]));
    for (const device of changes.parameters) for (const field of device.fields) {
      if (field.key.startsWith("settings.")) continue;
      const scoped = /^(input|load|connections)\.(.+)$/.exec(field.key);
      const block = scoped && savedCurrent.extraction.blocks.find(block => block.id === scoped[2]);
      const label = block ? api.moduleLabel(block) : device.ref;
      inputs.set(scoped ? field.key : JSON.stringify([device.id, field.key]), `${label} · ${differenceField(field)}`);
    }
    const beforeIdeal = new Map(api.idealPassResults(previous).map(item => [item.stage_id, item]));
    const afterIdeal = new Map(api.idealPassResults(savedCurrent).map(item => [item.stage_id, item]));
    const idealLines = [];
    const describeIdeal = item => item ? `${item.min_v}～${item.max_v} V（试算）` : "无试算结果";
    for (const id of new Set([...beforeIdeal.keys(), ...afterIdeal.keys()])) {
      const before = beforeIdeal.get(id), after = afterIdeal.get(id);
      if (!api.sameData(before, after)) idealLines.push(`${(after || before).net}：${describeIdeal(before)} → ${describeIdeal(after)}`);
    }
    const hasIdeal = beforeIdeal.size || afterIdeal.size;
    const beforeRails = new Map(api.modeledRailResults(previous).map(item => [item.stage_id, item]));
    const afterRails = new Map(api.modeledRailResults(savedCurrent).map(item => [item.stage_id, item]));
    const railLines = [];
    const describeRail = (rail, mode) => rail ? `${rail.min_v}～${rail.max_v} V（${api.resultLabel(rail, mode)}）` : "无结果";
    for (const id of new Set([...beforeRails.keys(), ...afterRails.keys()])) {
      const before = beforeRails.get(id), after = afterRails.get(id);
      if (!api.sameData(before, after)) railLines.push(`${(after || before).net}：${describeRail(before, previous.settings.mode)} → ${describeRail(after, savedCurrent.settings.mode)}`);
    }
    const hasRails = beforeRails.size || afterRails.size;
    const hasOtherResults = hasIdeal || hasRails;
    const voltageStatus = !changes.beforePoints && !changes.afterPoints ? hasOtherResults ? "两次均无 TP 电压结果" : "两次均未算出电压"
      : !changes.beforePoints ? hasOtherResults ? "旧记录无 TP 电压结果" : "旧记录未算出电压"
        : !changes.afterPoints ? hasOtherResults ? "新记录无 TP 电压结果" : "新记录未算出电压"
        : changes.results.length ? `${changes.results.length} 个测试点电压结果有变化` : "已计算的电压结果无变化";
    $("comparison-summary-title").textContent =
      `${recordLabel(previous)} → ${recordLabel(savedCurrent)} · ${inputs.size} 项输入变化 · ${changes.diagnostics.length} 处风险或缺项变化 · ${voltageStatus}${
        hasIdeal ? ` · ${idealLines.length} 个理想直通输出变化` : ""}${hasRails ? ` · ${railLines.length} 个隔离电源输出变化` : ""}`;
    const content = $("comparison-summary-content");
    content.replaceChildren();
    const section = (title, lines, fallback) => {
      const group = document.createElement("section");
      const heading = document.createElement("h4"); heading.textContent = title; group.appendChild(heading);
      if (lines.length) {
        const list = document.createElement("ul");
        for (const line of lines) {
          const row = document.createElement("li"); row.textContent = line; list.appendChild(row);
        }
        group.appendChild(list);
      } else {
        const note = document.createElement("p"); note.textContent = fallback; group.appendChild(note);
      }
      content.appendChild(group);
    };
    section("参数与工况", [...inputs.values()], "本次没有记录到输入变化");
    section("风险与缺项", changes.diagnostics.flatMap(diagnosticLines), "本次没有记录到风险或缺项变化");
    section("电压结果", changes.results.map(change => `${change.tp_id}：${voltageLabel(change.before, previous.settings.mode)} → ${voltageLabel(change.after, savedCurrent.settings.mode)}`), voltageStatus);
    if (hasIdeal) section("理想直通试算", idealLines, "理想直通试算结果无变化");
    if (hasRails) section("隔离电源模块输出", railLines, "模块输出无变化");
  }

  function drawConnector() {
    const line = $("comparison-change-connector");
    const detail = $("comparison-change-detail");
    if (!line || !detail) return;
    line.classList.add("hidden"); detail.classList.add("hidden");
    const difference = comparison();
    const selected = workflow.selectedDifference;
    if (!difference || !selected || !overlay.layers?.[selected.type]) return;
    const change = selected.type === "parameters" ? difference.parameters.get(selected.id)
      : difference.overlayChanges.find(item => item.id === selected.id);
    if (!change) return;
    const before = changeMarker(difference.previous.extraction, selected, change);
    const after = changeMarker(difference.current.extraction, selected, change);
    detail.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = `${change.ref || change.tp_id || change.label || change.block_id} · ${recordLabel(difference.previous)} → ${difference.pending ? "当前输入" : recordLabel(difference.savedCurrent)}`;
    detail.appendChild(title);
    const actions = document.createElement("div"); actions.className = "comparison-change-actions";
    for (const [side, marker, icon, label] of [["before", before, "history", "查看旧版属性"], ["after", after, "square-pen", "查看新版属性"]]) {
      if (!marker || ["testpoint", "connection"].includes(marker.role)) continue;
      const button = document.createElement("button"); button.type = "button"; button.className = "icon-button ghost";
      button.title = label; button.setAttribute("aria-label", label); button.dataset.differenceProperties = side;
      button.innerHTML = `<i data-lucide="${icon}"></i>`;
      button.onclick = event => openComponent(marker, event, side === "before" ? difference.previous : false);
      actions.appendChild(button);
    }
    detail.appendChild(actions);
    icons();
    const addLine = text => { const row = document.createElement("p"); row.textContent = text; detail.appendChild(row); };
    if (selected.type === "parameters") {
      for (const field of change.fields) addLine(differenceField(field));
      const hasVoltage = snapshot => change.block_ids.some(id => snapshot.results[id]?.length);
      if (difference.pending) addLine("参数已修改，待重新分析；没有新的计算结果");
      else if (!change.fields.some(field => field.engine)) addLine("未参与当前计算模型");
      else if (!hasVoltage(difference.previous) && !hasVoltage(difference.current)) addLine("两次均未算出电压");
      else if (!hasVoltage(difference.current)) addLine("新记录未算出电压");
      else if (!difference.changes.results.some(item => change.block_ids.includes(item.block_id))) addLine("已计算的电压结果无变化");
      for (const issue of difference.changes.diagnostics.filter(issue => change.block_ids.includes(issue.block_id))) {
        for (const message of diagnosticLines(issue)) addLine(message);
      }
    } else if (change.kind === "diagnostic") {
      for (const message of diagnosticLines(change)) addLine(message);
    } else {
      addLine("旧：" + voltageLabel(change.before, difference.previous.settings.mode));
      addLine("新：" + voltageLabel(change.after, difference.current.settings.mode));
    }
    detail.classList.remove("hidden");
    detail.style.left = ""; detail.style.transform = ""; detail.style.maxWidth = "";
    const surface = $("overlay-workspace").getBoundingClientRect();
    const panel = $("component-popover");
    if (!panel.classList.contains("hidden")) {
      const bounds = panel.getBoundingClientRect();
      const information = detail.getBoundingClientRect();
      if (information.right > bounds.left && information.left < bounds.right &&
          information.bottom > bounds.top && information.top < bounds.bottom) {
        detail.style.left = "12px"; detail.style.transform = "none";
        detail.style.maxWidth = Math.max(100, Math.min(390, bounds.left - surface.left - 24)) + "px";
      }
    }
    if (!workflow.previousId) return;
    if (!before || !after) { addLine(!before ? "旧轮次当前页无对应定位" : "新轮次当前页无对应定位"); return; }
    const endpoint = (canvas, marker, right) => {
      const bounds = canvas.getBoundingClientRect();
      const clip = canvas.parentElement.getBoundingClientRect();
      const [left, top, width, height] = marker.bbox;
      const x = bounds.left + (left + (right ? width : 0)) * overlay.scale;
      const y = bounds.top + (top + height / 2) * overlay.scale;
      if (x < clip.left || x > clip.right || y < clip.top || y > clip.bottom) return null;
      return { x: x - surface.left, y: y - surface.top };
    };
    const start = endpoint($("comparison-canvas"), before, true);
    const end = endpoint(overlay.canvas, after, false);
    if ([start, end].some(point => !point || point.x < 0 || point.y < 0 || point.x > surface.width || point.y > surface.height)) return;
    const middle = (start.x + end.x) / 2;
    line.setAttribute("viewBox", `0 0 ${surface.width} ${surface.height}`);
    line.querySelector("path").setAttribute("d", `M ${start.x} ${start.y} C ${middle} ${start.y}, ${middle} ${end.y}, ${end.x} ${end.y}`);
    line.classList.remove("hidden");
  }

  function selectDifference(component) {
    const selected = selectedChange(component);
    workflow.selectedDifference = selected;
    if (selected) {
      if (window.matchMedia("(max-width: 900px)").matches && overlay.detailsVisible) {
        overlay.detailsVisible = false; updateOverlayPanels();
      }
      const difference = comparison();
      const change = difference.overlayChanges.find(item => item.id === selected.id);
      const marker = changeMarker(difference.current.extraction, selected, change) || changeMarker(difference.previous.extraction, selected, change);
      if (marker) for (const wrapper of document.querySelectorAll(".overlay-canvas-wrapper,.comparison-canvas-wrapper")) {
        wrapper.scrollLeft = Math.max(0, marker.bbox[0] * overlay.scale - wrapper.clientWidth / 2 + marker.bbox[2] * overlay.scale / 2);
        wrapper.scrollTop = Math.max(0, marker.bbox[1] * overlay.scale - wrapper.clientHeight / 2 + marker.bbox[3] * overlay.scale / 2);
      }
    }
    drawConnector();
  }

  const clearError = () => { $("workbench-error").hidden = true; };
  const error = value => {
    const message = value.message || String(value);
    $("workflow-status").textContent = message;
    $("workbench-error").textContent = message; $("workbench-error").hidden = false;
    log(message);
  };
  const markStep = step => {
    for (const item of $("workbench-steps").children) {
      if (item.dataset.step === step) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
  };
  const taskProgress = (status, id) => id && status?.progress?.request_id === id ? status.progress : null;
  const awaitsTakeover = progress => !progress || progress.stage === "awaiting_acceptance";

  function taskProgressText(progress) {
    const message = awaitsTakeover(progress) ? "任务已提交，尚未收到 Copilot 接手确认。"
      : progress.message || "Copilot 已接手，正在处理本次任务。";
    const updated = Date.parse(progress?.updated_at);
    return Number.isFinite(updated) ? `${new Date(updated).toLocaleTimeString("zh-CN", { hour12: false })} · ${message}` : message;
  }

  function renderImportStep() {
    if (!workflow.enabled) return;
    const submitted = !state.awaitingSubmit && Boolean(state.activeTask);
    const hasPdfPages = Boolean(state.pdfSelection?.pageNos.length);
    const selected = state.awaitingSubmit && (hasPdfPages || state.imagePaths.length > 0);
    const selectingPages = state.awaitingSubmit && !hasPdfPages && !state.imagePaths.length &&
      !$("btn-pdf-pages").classList.contains("hidden");
    $("btn-new-schematic").hidden = !workflow.workspace && !submitted && !selectingPages;
    if (workflow.workspace) return;
    const status = state.latestStatus;
    const progress = submitted ? taskProgress(status, state.activeTask) : null;
    const failed = progress && status.task_state === "error";
    const sources = [...(hasPdfPages ? state.previewSources : state.imagePaths.map(imagePath => ({ imagePath }))),
      ...state.additionalSources];
    const circuits = sources.filter(source => {
      const key = source.pdf ? `${source.pdf.doc_fp}:${source.pdf.page_no}` : source.imagePath;
      return (state.sourcePurposes[key] || source.purpose || "circuit") === "circuit";
    }).length;
    const title = submitted ? failed ? "图纸识别未完成"
      : awaitsTakeover(progress) ? "等待 Copilot 接手" : "正在识别图纸"
      : selected ? sources.length === 1 ? `已选：${sources[0].name || sources[0].imagePath.split(/[\\/]/).pop()}` : "图纸已选好"
      : selectingPages ? "请选择要分析的 PDF 页" : "导入原理图";
    const message = submitted ? failed ? status.message || "识别失败，可重试本次图纸。"
      : "识别后自动查一轮必要资料，等你点「开始分析」才计算。"
      : selected ? circuits ? `已选 ${circuits} 张电路图，可以提交识图。`
        : "请在导入选项中至少保留一张电路图。"
      : selectingPages ? "确认页码后，回到这里提交识图。"
      : "选择图片或 PDF。软件先识图和准备资料，再由你决定何时计算。";
    $("workbench-import-title").textContent = title;
    $("workbench-import-message").textContent = message;
    const activity = $("workbench-recognition-progress");
    const detail = submitted && !failed ? taskProgressText(progress) : "";
    if (activity.textContent !== detail) activity.textContent = detail;
    activity.hidden = !detail;
    $("btn-import-schematic").hidden = submitted || selected || selectingPages;
    $("btn-choose-pdf-pages").hidden = !selectingPages;
    $("btn-copilot").classList.toggle("hidden", !selected);
    const submitting = $("btn-copilot").getAttribute("aria-busy") === "true";
    const preparingBom = $("btn-add-bom").getAttribute("aria-busy") === "true";
    $("btn-copilot").disabled = !selected || !circuits || submitting || preparingBom;
    $("btn-retry-recognition").classList.toggle("hidden", !failed);
    $("workbench-source-options").hidden = !selected;
    markStep(submitted ? "analysis" : "import");
  }
  const setBusy = value => {
    workflow.busy = value;
    updateAnalysisActions();
    $("component-save").disabled = value || workflow.panelReadonly;
    for (const input of $("component-fields").querySelectorAll("input[data-property],select[data-property]")) input.disabled = value || workflow.panelReadonly;
    $("current-round").disabled = value;
    $("previous-round").disabled = value;
    updateSchematicTitle();
    renderConditionOverview();
    renderDelivery();
  };

  function researchState() {
    const job = workflow.workspace?.enrichment?.job;
    if (job?.status === "skipped") return "skipped";
    if (job?.status !== "queued") return "";
    const status = workflow.backendStatus || state.latestStatus;
    if (status?.task_state === "error" && status.progress?.request_id === job.id) return "error";
    if (status && (status.connection_state !== "connected" || status.session_id && job.session_id !== status.session_id)) return "ended";
    return "queued";
  }

  const preparing = () => Boolean(workflow.preparing) || researchState() === "queued";
  function updateAnalysisActions() {
    const disabled = !workflow.workspace || workflow.busy || workflow.automatic?.phase === "running" || preparing();
    $("btn-auto-assess").disabled = $("btn-reanalyze").disabled = disabled;
    $("btn-auto-assess").textContent = waitingForConditions() ? "继续分析"
      : latestSnapshot() && (!workflow.reusedRecognition || workflow.currentId) ? "重新分析" : "开始分析";
    $("btn-calculation-route").hidden = !workflow.workspace;
    $("btn-calculation-route").disabled = workflow.busy || workflow.automatic?.phase === "running";
    $("calculation-route-analyze").disabled = disabled || historicalSnapshot();
  }

  function settingsFromForm() {
    return api.conditionSettings(workflow.workspace || {}, { tempMin: $("p-temp-min").value, tempMax: $("p-temp-max").value,
      rTol: $("p-rtol").value, tcr: $("p-tcr").value, aging: $("p-aging").value, load: $("p-load").value,
      mode: $("analysis-mode").value, reference: $("parameter-reference").value.trim() });
  }

  function applyDraft() {
    if (!workflow.workspace) return;
    overlay.data = api.effectiveExtraction(workflow.workspace);
    $("json-text").value = JSON.stringify(overlay.data, null, 2);
    extractComponents();
    renderJointControls();
    renderSearch();
    drawOverlay();
    refreshRounds();
  }

  function updateSchematicTitle() {
    const snapshot = currentSnapshot();
    const saved = snapshot?.kind === "legacy" ? "旧版归档结果"
      : snapshot ? `${recordLabel(snapshot)}${snapshot.kind === "check" ? " · 无电压结果" : "结果"}`
        : workflow.reusedRecognition ? "本次尚未计算" : "尚无计算结果";
    $("schematic-title").textContent = historicalSnapshot(snapshot) ? `${saved} · 历史只读`
      : `当前输入 · ${workflow.busy ? "暂不可改" : "可编辑"} · ${saved}${staleSnapshot(snapshot) ? "（输入已修改，待重算）" : ""}`;
  }

  function renderModuleBrowser() {
    const model = workflow.workspace ? overlay.data : null;
    if (model === listedModules) return;
    listedModules = model;
    const modules = $("schematic-module-list"), devices = $("schematic-device-list"), points = $("schematic-tp-list");
    const expanded = new Set(catalogFile === workflow.file
      ? Array.from(devices.querySelectorAll("details[open]"), branch => branch.dataset.deviceBranch)
      : []);
    catalogFile = workflow.file;
    modules.replaceChildren(); devices.replaceChildren(); points.replaceChildren();
    for (const id of ["schematic-modules", "schematic-devices", "schematic-test-points"]) {
      if (!model) { $(id).hidden = true; $(id).open = false; }
    }
    if (!model) return;
    const sources = new Map((model.sources || []).map(source => [source.id, source]));
    const pageName = id => {
      const source = sources.get(id);
      return source?.pdf?.page_no ? `第 ${source.pdf.page_no} 页` : source?.name || (!sources.size ? "当前图纸" : id);
    };
    const paragraph = (list, value, className = "muted") => {
      const line = document.createElement("p"); line.className = className;
      line.textContent = value; list.appendChild(line);
    };
    const locate = (list, label, detail, locations, preferred, key, allowPage = false, point = null) => {
      const valid = locations.filter(location => validOverlayBox(location.bbox) &&
        (!sources.size || sources.has(location.source_id)));
      const first = valid.find(location => location.source_id === preferred) || valid[0];
      const button = document.createElement("button");
      button.type = "button"; button.className = "ghost"; button.dataset.locationKey = JSON.stringify(key);
      button.setAttribute("aria-pressed", String(overlay.selectedLocation?.key === button.dataset.locationKey));
      button.textContent = [label, detail, first || preferred ? pageName(first?.source_id || preferred) : "",
        first ? "" : allowPage && sources.has(preferred) ? "仅定位图页" : "无定位坐标"].filter(Boolean).join(" · ");
      button.disabled = (!first && !(allowPage && sources.has(preferred))) || !overlay.imgPath;
      button.onclick = event => {
        if (overlay.data !== model) return;
        const location = preferred ? first : valid.find(item => item.source_id === overlay.sourceId) || first;
        const focus = location ? { ...location, moduleFocus: { label, flashUntil: 0 } } : { source_id: preferred };
        if (point) return openComponent({ ...point, ...location, role: "testpoint", ref: point.id }, event, false,
          { locator: { focus, key: button.dataset.locationKey } });
        clearIssueSelection();
        clearSupplyOverlay();
        jumpToLocation(focus, button.dataset.locationKey);
      };
      list.appendChild(button);
      return button;
    };
    const blocks = model.blocks || [], structure = model.drawing_structure || {};
    const stages = [...blocks, ...(structure.stages || [])];
    const stageName = new Map(stages.map(stage => [stage.id, stage.status ? stage.name || stage.id : api.moduleLabel(stage)]));
    const stageStatus = drawingStageLabels;
    const incoming = new Map();
    for (const link of structure.connections || []) {
      if (!stageName.has(link.from) || !stageName.has(link.to)) continue;
      if (!incoming.has(link.to)) incoming.set(link.to, []);
      incoming.get(link.to).push(link);
    }
    const gaps = structure.page_notices || [];
    $("schematic-modules").hidden = !stages.length && !gaps.length;
    if ($("schematic-modules").hidden) $("schematic-modules").open = false;
    $("schematic-module-count").textContent = `模块（${stages.length}）${gaps.length ? " · 上游页提示" : ""}`;
    const pageReasons = { unavailable: "引用上游页未纳入", ambiguous: "上游页签有歧义", not_circuit: "未确认目标为电路页",
      limit: "已达补看上限", prepare_failed: "上游页准备失败" };
    for (const note of gaps) paragraph(modules, `第 ${note.page_no} 页 · ${pageReasons[note.reason]}：${note.reference}`, "diagnostic-pending");
    for (const stage of stages) {
      const label = stageName.get(stage.id);
      const row = document.createElement("section");
      const locations = stage.status ? itemLocations(stage, stage, model, null) : blockIssueLocations(stage, model);
      locate(row, label, stageStatus[stage.status], locations, stage.source_id, ["module", stage.id], true)
        .dataset.locateModule = stage.id;
      for (const link of incoming.get(stage.id) || []) {
        const parent = structure.stages?.find(item => item.id === link.from);
        paragraph(row, `上游：${stageName.get(link.from)} → ${label} · ${
          link.status === "observed" ? (stageStatus[parent?.status] ? `图上有连接依据，前级${stageStatus[parent.status]}` : "图上有连接依据，仅供定位")
            : "连线待确认"}`);
      }
      if (stage.status && stage.input_net && stage.output_net) paragraph(row, `${stage.input_net} → ${stage.output_net} · 不参与计算`);
      modules.appendChild(row);
    }

    const catalog = api.drawingDevices(model, historicalSnapshot() ? null : workflow.workspace.bom);
    $("schematic-devices").hidden = false;
    $("schematic-device-count").textContent = `器件（${catalog.length}）`;
    paragraph(devices, catalog.length ? "展开分组，点击位号定位。只统计已识别器件和 BOM 项。" : "本次归档没有已识别器件或 BOM 项。");
    const addBranch = (parent, key, label, count) => {
      const branch = document.createElement("details");
      branch.className = "schematic-device-branch";
      branch.dataset.deviceBranch = JSON.stringify(key);
      branch.open = expanded.has(branch.dataset.deviceBranch);
      const title = document.createElement("summary");
      title.textContent = `${label}（${count}）`;
      const children = document.createElement("div");
      children.className = "schematic-device-branch-items";
      branch.append(title, children);
      parent.appendChild(branch);
      return children;
    };
    const areas = new Map();
    const areaLabels = { ...api.drawingAreas, shared: "跨功能区", unassigned: "归属待确认", bom_only: "仅 BOM 记录" };
    const referenceCounts = new Map();
    for (const device of catalog) {
      referenceCounts.set(device.ref, (referenceCounts.get(device.ref) || 0) + 1);
      const area = device.bomOnly ? "bom_only" : device.areas.length > 1 ? "shared" : device.areas[0] || "unassigned";
      if (!areas.has(area)) areas.set(area, new Map());
      const categories = areas.get(area);
      if (!categories.has(device.kind)) categories.set(device.kind, []);
      categories.get(device.kind).push(device);
    }
    for (const [area, label] of Object.entries(areaLabels)) {
      const categories = areas.get(area);
      if (!categories) continue;
      const count = Array.from(categories.values()).reduce((total, rows) => total + rows.length, 0);
      const section = addBranch(devices, [area], label, count);
      for (const [kind, rows] of categories) {
        const items = addBranch(section, [area, kind], kind, rows.length);
        for (const device of rows.sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }))) {
          const part = device.members.find(member => member.component.part)?.component.part;
          const info = [referenceCounts.get(device.ref) > 1 ? device.board : "", part,
            area === "shared" ? device.areas.map(id => areaLabels[id]).join("、") : "",
            device.bomOnly ? "原图未定位" : ""].filter(Boolean).join(" · ");
          locate(items, device.ref, info, device.locations, "", ["catalog-device", device.id]).dataset.locateDevice = device.ref;
        }
      }
    }
    const testPoints = api.drawingTestPoints(model);
    $("schematic-test-points").hidden = false;
    $("schematic-tp-count").textContent = `TP（${testPoints.length}）`;
    if (!testPoints.length) paragraph(points, "本次归档没有已识别的原图测试点。");
    for (const point of testPoints) {
      const extra = [point.net ? `网络 ${point.net}` : "网络待确认", point.reference_net ? `参考 ${point.reference_net}` : "未记录参考地",
        point.blockId ? "" : "未纳入计算模型"].filter(Boolean).join(" · ");
      locate(points, point.id, extra, itemLocations(point, point, model, null), point.source_id,
        ["catalog-tp", point.board_id, point.source_id, point.id, point.blockId, point.bbox || null], true, point).dataset.locateTp = point.id;
    }
  }

  function setOverlayDisplay(value, remember = true) {
    $("overlay-display").value = value;
    overlay.layers = { knowledge: value === "all", unavailable: value === "all" || value === "focus",
      parameters: value === "changes", results: value !== "none" };
    $("overlay-display-hint").textContent = value === "none" ? "已隐藏常驻标注；仍可点击已定位的器件和测试点。"
      : value === "changes" ? "只标出可定位的变化；点开详情可看旧值与新值。"
      : "风险与未评估分别标注。点图上器件或测试点查看详情。";
    if (remember && value !== "changes") {
      try { localStorage.setItem("wcca-overlay-display", value); } catch {}
    }
    overlay.hoverComp = null;
    workflow.selectedDifference = null;
    drawOverlay(); drawComparison();
  }

  function refreshRounds() {
    const records = api.assessmentSnapshots(workflow.workspace);
    const current = comparableSnapshot();
    const others = current ? records.filter(record => record.id !== current.id) : [];
    if (workflow.previousId && !others.some(record => record.id === workflow.previousId)) workflow.previousId = null;
    for (const [id, selected] of [["current-round", workflow.currentId], ["previous-round", workflow.previousId]]) {
      const select = $(id);
      select.replaceChildren();
      if (id === "previous-round") select.add(new Option("不对比", ""));
      else if (workflow.reusedRecognition && !selected && records.length) {
        const draft = new Option("当前输入（未显示结果）", "");
        draft.disabled = true;
        select.add(draft);
      }
      for (const record of id === "current-round" ? records : others) {
        const label = record.kind === "check"
          ? `${recordLabel(record)} · ${record.id === latestSnapshot()?.id ? "当前检查" : "历史检查"} · 无电压结果`
          : `${recordLabel(record)} · ${record.settings.mode === "automatic" ? "自动评估" : record.settings.mode === "strict" ? "正式" : "试算"}`;
        select.add(new Option(label, record.id));
      }
      if (id === "current-round" && workflow.legacy?.snapshot) {
        if (!latestSnapshot()) select.add(new Option("当前输入", ""));
        select.add(new Option("旧版归档 · 只读", "legacy"));
      }
      select.value = selected || "";
      select.disabled = workflow.busy || (id === "previous-round" ? !others.length : !records.length && !workflow.legacy?.snapshot);
    }
    $("history-comparison-hint").textContent = records.length < 2
      ? "至少需要两条不同的评估记录。修改输入后重新评估或仅计算一次，只有风险或缺项也可对比。"
      : !current ? "请选择一条评估记录，再选对比记录。旧版归档报告单独查看。" : "选择另一条记录，查看参数、风险与缺项、电压的变化。";
    const snapshot = currentSnapshot();
    $("btn-generate-report").disabled = workflow.busy || !(snapshot?.kind === "legacy" ? workflow.legacy.reportPath : snapshot);
    updateAnalysisActions();
    const run = current;
    const stale = staleSnapshot(snapshot);
    if (snapshot?.kind === "legacy") $("workflow-status").textContent = "旧版归档 · 只读，不计入分析轮次";
    else if (snapshot?.kind === "check") $("workflow-status").textContent = stale
      ? "检查后参数已修改，待重新分析（先检查条件）" : "已保存检查记录 · 无电压结果，可与其他记录对比";
    else if (run) $("workflow-status").textContent = stale
      ? `第 ${run.number} 轮结果 · 参数已修改，待重新分析`
      : `第 ${run.number} 轮 · ${run.results._analysis_status === "complete" ? "计算完成" : run.results._analysis_status === "unavailable"
        ? "不可计算：请补充有据参数或受支持的电路模型" : "存在缺项或不可计算项"}`;
    else $("workflow-status").textContent = workflow.reusedRecognition ? "已复用识图 · 待开始分析" : "待首次分析";
    const previous = run && previousSnapshot();
    $("comparison-pane").classList.toggle("hidden", !previous);
    $("overlay-workspace").classList.toggle("comparing", Boolean(previous));
    updateSchematicTitle();
    renderModuleBrowser();
    const display = $("overlay-display");
    const changes = comparison();
    const hasChanges = Boolean(changes && (changes.changes.parameters.length || changes.overlayChanges.length));
    const choice = display.querySelector('option[value="changes"]');
    choice.disabled = choice.hidden = !hasChanges;
    if (!hasChanges && display.value === "changes") setOverlayDisplay("focus", false);
    if (previous) {
      $("comparison-title").textContent = `${recordLabel(previous)} · 历史只读${previous.kind === "check" ? " · 无电压结果" : ""}`;
    }
    renderComparisonSummary(previous && changes);
    if (workflow.failure) $("workflow-status").textContent = `本轮失败，上一轮结果保留：${workflow.failure}`;
    renderSupplyInputs();
    renderConditionOverview();
    renderModule();
    renderDelivery();
    renderCalculationRoute();
    if (!$("component-popover").classList.contains("hidden")) syncPanelFieldNotes?.();
    if (!$("component-popover").classList.contains("hidden")) syncPanelPowerCheck?.();
  }

  function showRun(id) {
    const run = findSnapshot(id);
    if (!run) return;
    closeModule();
    supplySelection = null;
    workflow.currentId = id;
    overlay.hoverComp = null;
    clearLocationSelection();
    overlay.resultMode = run.settings.mode;
    overlay.data = run.extraction;
    applyResultsJson(JSON.stringify(run.results));
    extractComponents();
    renderJointControls();
    renderSearch();
    drawOverlay();
    refreshRounds();
    renderResearch();
    drawComparison();
  }

  function showLatest() {
    if (latestSnapshot()) { showRun(latestSnapshot().id); return; }
    closeModule();
    supplySelection = null;
    workflow.currentId = null;
    overlay.resultMode = null;
    overlay.results = {};
    overlay.issues = {};
    overlay.pointIssues.clear();
    clearIssueSelection();
    clearLocationSelection();
    applyDraft();
    renderResearch();
  }

  async function showSavedResult() {
    const file = workflow.file;
    if (!await savePanel() || workflow.file !== file || workflow.busy || workflow.automatic?.phase === "running") return;
    const saved = savedSnapshot();
    if (!saved) return;
    hideComponent();
    showRun(saved.id);
  }

  async function analyze(initial = false, automatic = false) {
    const file = workflow.file;
    if (!workflow.workspace || workflow.busy || preparing() || !routeReadyToAnalyze() ||
        !automatic && workflow.automatic?.phase === "running") return;
    if (!await savePanel() || workflow.file !== file || workflow.busy || preparing()) return;
    if (currentSnapshot()?.kind === "legacy") showLatest();
    const intent = automatic ? workflow.automatic : null;
    if (!automatic) workflow.automatic = null;
    const settings = settingsFromForm();
    clearError();
    setBusy(true);
    workflow.failure = "";
    $("workflow-status").textContent = "正在检查条件并计算可用支路，已有结果保留";
    log(`[检查] ${initial === true ? "首次检查" : "检查当前输入"}；调用 Python 校验条件、来源并计算可用支路`);
    try {
      const response = await window.wcca.analyzeWorkspace(file, workflow.workspace.revision, settings, automatic);
      if (workflow.file !== file || state.jsonPath !== file || automatic &&
          (workflow.automatic !== intent || intent?.phase === "paused")) return;
      if (automatic) {
        intent.preview = response;
        log(`[检查] ${response.results._issues?.length || 0} 项诊断；预览不写入历史`);
        return response;
      }
      const previousId = latestSnapshot()?.id;
      const workspace = response;
      workflow.workspace = workspace;
      workflow.delivery = null;
      showRun(latestSnapshot().id);
      const completed = latestSnapshot();
      const points = Object.entries(completed.results).filter(([id, value]) => !id.startsWith("_") && Array.isArray(value))
        .reduce((count, [, value]) => count + value.length, 0);
      log(completed.id === previousId ? "[检查] 输入与结果相同，保留既有评估记录"
        : completed.kind === "check"
        ? `[检查] ${completed.results._issues?.length || 0} 项风险或缺项；已保存可对比的检查记录，未生成电压`
        : `[计算] 第 ${completed.number} 轮完成：${points} 个 TP 数值、${completed.results._issues?.length || 0} 项缺项或不可计算项；快照已保存`);
      $("component-popover").classList.add("hidden");
      return completed;
    } catch (failure) { workflow.failure = failure.message; log(`[计算] 本轮失败，上一轮结果保留：${failure.message}`); error(failure); }
    finally { setBusy(false); refreshRounds(); }
  }

  function hasPendingEdits() {
    return workflow.projectEditing || workflow.conditionEditor || workflow.evidenceEditing ||
      Array.from($("component-fields").querySelectorAll("[data-property]")).some(input =>
        !$("component-popover").classList.contains("hidden") &&
        (input.value !== input.dataset.original || input.dataset.reset === "true"));
  }

  function assessmentLocator(item, block, model, risk) {
    const location = assessmentItemLocation(item, block, model);
    if (!location) return null;
    return {
      focus: { ...location, blockId: block.id,
        assessmentFocus: { risk, label: location.ref || block.output_net || block.id, flashUntil: 0 } },
      key: JSON.stringify(["assessment", block.id, location.ref || "", location.source_id]),
    };
  }

  function renderDelivery() {
    const container = $("assessment-delivery");
    const preview = assessmentPreview();
    const snapshot = preview || currentSnapshot();
    const phase = workflow.automatic?.phase;
    const historical = !preview && historicalSnapshot(snapshot);
    const visible = snapshot && (preview || historical || !workflow.busy && phase !== "running");
    container.classList.toggle("hidden", !visible);
    if (!visible) {
      if (!snapshot) container.replaceChildren();
      return;
    }
    const viewKey = JSON.stringify([workflow.file, Boolean(preview), snapshot.id]);
    const expanded = new Set(container.dataset.assessmentView === viewKey
      ? Array.from(container.querySelectorAll("details[data-assessment-overflow][open]"), item => item.dataset.assessmentOverflow) : []);
    container.dataset.assessmentView = viewKey;
    container.replaceChildren();
    const stale = !historical && (snapshotRevision(snapshot) !== workflow.workspace.revision ||
      !api.sameSettings(snapshot.settings, settingsFromForm()));
    const summary = workflow.delivery?.snapshot_id === snapshot.id ? workflow.delivery.summary : api.assessmentSummary(snapshot);
    const heading = document.createElement("h3");
    heading.textContent = preview ? "本轮预览 · 尚未交付" : snapshot.kind === "legacy" ? "旧版归档 · 风险与结果"
      : stale ? "上次结果 · 未按新输入重算" : "风险与结果";
    container.appendChild(heading);
    const counts = document.createElement("p"); counts.className = "assessment-counts";
    const results = summary.supported.length + summary.reference.length;
    counts.textContent = `风险 ${summary.risks.length} 项 · 电压结果 ${results} 个${
      summary.reference.length ? `（${summary.reference.length} 个参考估算）` : ""} · 未评估 ${summary.unassessed.length} 项${
        summary.idealPass?.length ? ` · ${summary.idealPass.length} 个理想直通输出` : ""}${
        summary.modeledRails?.length ? ` · ${summary.modeledRails.length} 个隔离电源模块输出` : ""}`;
    container.appendChild(counts);
    for (const input of CalculationRoute.recordedBoundaries(snapshot.extraction)) {
      const notice = document.createElement("p"); notice.className = "muted";
      notice.textContent = `局部输入：${input.point}，${input.min_v}～${input.max_v} V。该范围由用户提供；${input.skipped.join("、")}仍未评估。`;
      container.appendChild(notice);
    }
    for (const output of [...(summary.idealPass || []), ...(summary.modeledRails || [])]) {
      const notice = document.createElement("p"); notice.className = "muted";
      const locate = document.createElement("button"); locate.type = "button"; locate.className = "assessment-location";
      locate.textContent = output.net;
      locate.onclick = async () => {
        if (!routeOpen()) await openCalculationRoute();
        selectRouteNode(JSON.stringify(["output", output.stage_id]));
      };
      const basis = output.quality ? api.resultLabel(output, snapshot.settings?.mode) : "理想直通试算（非正式结果）";
      notice.append(locate, `：${output.min_v}～${output.max_v} V · ${basis}`);
      container.appendChild(notice);
    }
    if (preview && results) {
      const points = document.createElement("details");
      const title = document.createElement("summary"); title.textContent = "查看已算出的 TP（预览）";
      const list = document.createElement("ul"); list.className = "assessment-preview-points";
      for (const item of [...summary.supported, ...summary.reference]) {
        const row = document.createElement("li");
        row.textContent = `${item.location}：${item.voltage_range}${item.trial ? "（试算）" : item.quality === "reference" ? "（参考）" : ""}`;
        list.appendChild(row);
      }
      points.append(title, list); container.appendChild(points);
    }
    const recognition = snapshot.extraction?.recognition;
    if (recognition && recognition.status !== "accepted") {
      const notice = document.createElement("p");
      notice.textContent = recognition.status === "partial"
        ? `部分识别：采用 ${snapshot.extraction.blocks.length} 个模块；仍有图纸、供电或 BOM 证据未确认。`
        : "识图未确认：本次没有足够证据建立电源模块，不代表原图没有电源电路。";
      container.appendChild(notice);
    }
    const canFill = currentConditionAssessment() === snapshot;
    const conditionKey = item => canFill && item.project_condition_key;
    const model = snapshot.extraction;
    const supply = api.projectSupply(model, snapshot.results._supply_graph);
    const blocks = new Map((model.blocks || []).map(block => [block.id, block]));
    const sources = new Set((model.sources || []).map(source => source.id));
    const makeList = (items, category) => {
      const list = document.createElement("ul");
      list.dataset.assessmentCategory = category;
      const risk = category === "risks";
      for (const item of items) {
        const row = document.createElement("li");
        const key = !risk && conditionKey(item);
        const block = blocks.get(item.block_id);
        const tpId = item.tp_id || (item.scope === "test_point" && item.test_points?.length === 1 ? item.test_points[0] : "");
        const point = tpId && block?.test_points?.find(point => point.id === tpId);
        const subject = tpId ? { ...item, tp_id: tpId } : item;
        const stage = !risk && supply.stages.get(item.stage_id);
        const stageLocation = stage && (itemLocations(stage, stage, model, null).find(loc =>
          validOverlayBox(loc.bbox) && (!sources.size || sources.has(loc.source_id))) || api.supplyInputAnchor(model, stage));
        const inlet = !risk && supply.entries.find(entry => entry.id === item.power_entry_id);
        const target = !risk && supply.stages.get(item.inlet_target_id);
        const locateTarget = target && api.supplyInputAnchor(model, target);
        const locator = overlay.imgPath && block && (point || preview) ? assessmentLocator(subject, block, model, risk) : null;
        const sourceId = stage?.source_id || item.source_id || block?.source_id;
        const pageOnly = overlay.imgPath && sources.has(sourceId);
        const readonly = historical ? snapshot : false;
        let activate, tooltip = "在图上定位并查看原因";
        if (key) {
          activate = () => openBlockingConditions(key);
          tooltip = "填写本轮所缺的项目条件";
        } else if (overlay.imgPath && stageLocation) {
          activate = () => locateDrawingEvidence(stageLocation, stage.name || stage.id, ["assessment-stage", stage.id]);
        } else if (pageOnly && validOverlayBox(item.bbox)) {
          activate = () => locateDrawingEvidence({ source_id: sourceId, bbox: item.bbox }, item.title,
            ["assessment-bom", sourceId, item.bbox]);
          tooltip = "定位原件 BOM 行";
        } else if (overlay.imgPath && inlet) {
          activate = () => locatePowerEntry(inlet);
        } else if (overlay.imgPath && locateTarget) {
          activate = () => locateSupplyInput(model, target);
        } else if (point && locator?.focus.ref) {
          activate = () => openComponent({ ...point, role: "testpoint", ref: tpId, blockId: block.id,
            board_id: point.board_id || block.board_id, source_id: locator.focus.source_id, bbox: locator.focus.bbox },
          null, readonly, { locator });
          tooltip = "定位并打开测试点";
        } else if (block && !preview) {
          activate = () => openModule(block.id, null, readonly, true, { item: subject, risk });
          tooltip = "在图上定位并打开模块诊断";
        } else if (locator) {
          activate = () => { clearIssueSelection(); clearSupplyOverlay(); jumpToLocation(locator.focus, locator.key); };
        } else if (pageOnly) {
          activate = () => locateDrawingEvidence({ source_id: sourceId }, item.location, ["assessment-page", sourceId]);
          tooltip = "仅定位到记录的图页";
        }
        if (activate) {
          const locate = document.createElement("button"); locate.type = "button"; locate.className = "assessment-location";
          locate.textContent = item.location;
          locate.title = tooltip;
          if (key) locate.dataset.projectConditionResult = key;
          locate.onclick = async () => {
            try { await activate(); } catch (failure) { error(failure); }
          };
          row.append(locate);
        } else row.append(item.location);
        row.append(`：${item.title}${item.observation && item.observation !== item.title ? ` · ${item.observation}` : ""}`);
        list.appendChild(row);
      }
      return list;
    };
    const unassessed = [...summary.unassessed.filter(conditionKey), ...summary.unassessed.filter(item => !conditionKey(item))];
    for (const [category, label, items, limit] of [
      ["risks", "风险", summary.risks, 3], ["unassessed", "未评估项", unassessed, 2],
    ]) {
      if (!items.length) continue;
      const group = document.createElement("section"); group.dataset.assessmentGroup = category;
      const title = document.createElement("h4"); title.textContent = label;
      group.append(title, makeList(items.slice(0, limit), category));
      const rest = items.slice(limit);
      if (rest.length) {
        const overflow = document.createElement("details"); overflow.dataset.assessmentOverflow = category;
        overflow.open = expanded.has(category);
        const toggle = document.createElement("summary");
        const updateLabel = () => {
          toggle.textContent = overflow.open ? `收起其余${label}` : `展开全部${label}（还有 ${rest.length} 项）`;
        };
        updateLabel();
        overflow.ontoggle = updateLabel;
        overflow.append(toggle, makeList(rest, category));
        group.appendChild(overflow);
      }
      container.appendChild(group);
    }
  }

  async function prepareAssessment() {
    if (!workflow.workspace?.baseline.blocks.length || savedSnapshot() || workflow.workspace.enrichment?.job || workflow.preparing) return;
    const file = workflow.file;
    const before = workflow.workspace;
    const token = workflow.preparing = { file };
    refreshRounds();
    try {
      const workspace = await window.wcca.researchWorkspace(file, before.revision, researchConditions(true), false, { preparation: true });
      if (workflow.preparing !== token || workflow.file !== file) return;
      if (workflow.workspace === before) workflow.workspace = workspace;
      applyDraft(); renderResearch();
    } catch (failure) {
      if (workflow.preparing !== token || workflow.file !== file) return;
      workflow.preparationNotice = `未完成联网准备：${failure.message}。仍可按现有资料开始分析。`;
      log(`[资料准备] ${failure.message}`);
    } finally {
      if (workflow.preparing === token) {
        workflow.preparing = null;
        refreshRounds();
      }
    }
  }

  const previewMatches = snapshot => snapshot && snapshot.revision === workflow.workspace?.revision &&
    api.sameSettings(snapshot.settings, settingsFromForm());
  const waitingForConditions = () => workflow.automatic?.phase === "needs-input";
  const assessmentPreview = () => !historicalSnapshot() && waitingForConditions() && previewMatches(workflow.automatic.preview)
    ? workflow.automatic.preview : null;
  const currentConditionAssessment = () => {
    const snapshot = currentSnapshot();
    return assessmentPreview() || (snapshot && !historicalSnapshot(snapshot) && !staleSnapshot(snapshot) ? snapshot : null);
  };

  async function startAssessment({ finish = false, resume = false } = {}) {
    const file = workflow.file;
    if (!workflow.workspace || workflow.busy || preparing() || !routeReadyToAnalyze() || workflow.automatic?.phase === "running" ||
        !await savePanel() || workflow.file !== file || workflow.busy || preparing() || workflow.automatic?.phase === "running") return;
    clearError();
    if (historicalSnapshot()) showLatest();
    const intent = resume && waitingForConditions() ? workflow.automatic : { preview: null };
    workflow.automatic = intent;
    intent.phase = "running";
    refreshRounds();
    const current = () => workflow.automatic === intent && workflow.file === file && state.jsonPath === file;
    try {
      const snapshot = previewMatches(intent.preview) ? intent.preview : await analyze(true, true);
      if (!current()) return;
      if (!previewMatches(snapshot) || hasPendingEdits()) throw new Error(workflow.failure || "输入或条件已变化，未交付旧预览，请重新分析。");
      if (!finish && api.blockingProjectConditions(snapshot).length) {
        intent.phase = "needs-input";
        return;
      }
      const { workspace, ...delivery } = await window.wcca.deliverWorkspace(file, snapshot.id);
      if (!current()) return;
      workflow.workspace = workspace;
      workflow.delivery = delivery;
      intent.preview = null;
      intent.phase = "delivered";
      if (workflow.currentId !== delivery.snapshot_id) showRun(delivery.snapshot_id);
      hideComponent();
      log(`[分析] 已交付：有据 ${delivery.summary.supported.length}、参考 ${delivery.summary.reference.length}、风险 ${delivery.summary.risks.length}、未评估 ${delivery.summary.unassessed.length}`);
    } catch (failure) {
      if (current()) { intent.phase = "paused"; intent.message = failure.message; error(failure); }
    } finally {
      if (current()) refreshRounds();
    }
  }

  function sourceText(property) {
    if (property.conflict) return "来源冲突，待确认";
    if (property.value === null) return "未提供";
    const labels = { schematic: "原图", bom: "BOM", user: "工程师调整", manual: "已核实调整", proposal: "方案假设", datasheet: "规格书" };
    return `${property.source?.verified === false ? "未核实记录" : labels[property.source?.kind] || "待核实来源"}${property.source?.reference ? " · " + property.source.reference : ""}`;
  }

  function researchConditions(includeLimits = false) {
    const settings = settingsFromForm();
    const number = value => value === "" ? null : Number(value);
    const temperature = { tempMin: number(settings.tempMin), tempMax: number(settings.tempMax) };
    const confirmed = api.conditionConfirmed(settings.conditionSources.temperature, temperature);
    const rule = key => api.conditionConfirmed(settings.conditionSources.resistors, { [key]: number(settings[key]) }) ? number(settings[key]) : null;
    return { temp_min: confirmed ? temperature.tempMin : null, temp_max: confirmed ? temperature.tempMax : null,
      assessment_mode: settings.mode,
      include_operating_limits: includeLimits,
      reference: confirmed ? settings.conditionSources.temperature.reference : "",
      load_current_a: api.conditionConfirmed(settings.conditionSources.load, { load: number(settings.load) }) ? number(settings.load) : null,
      bulk: { tol: rule("rTol"), tcr_ppm: rule("tcr"), aging: rule("aging") } };
  }

  function renderResearch() {
    const job = workflow.workspace?.enrichment?.job;
    const historical = historicalSnapshot();
    $("btn-parameter-research").disabled = !workflow.workspace || workflow.busy || historical;
    const groups = job?.groups || [];
    const applied = groups.filter(group => group.adopted).length + (job?.cached || 0);
    const pending = groups.filter(group => group.status === "pending" && !group.adopted && !group.stale).length;
    const missing = groups.filter(group => group.status === "missing").length;
    const remaining = groups.reduce((count, group) => count + (group.missing?.length || 0), 0);
    const abandoned = job?.status === "queued" && workflow.backendStatus?.session_id && job.session_id !== workflow.backendStatus.session_id;
    const failed = job?.status === "queued" && workflow.backendStatus?.task_state === "error" && workflow.backendStatus.progress?.request_id === job.id;
    const text = !job ? "未查询" : abandoned ? "上次联网查询已结束，可重新查找缺项" : failed ? "联网查询未完成：" + workflow.backendStatus.message : job.status === "queued" ? `联网补参等待处理：${job.total} 组`
      : `已采用 ${applied} 组 · 待确认 ${pending} 组 · 未找到 ${missing} 组 · 仍缺 ${remaining} 项${job.notice ? " · " + job.notice : ""}`;
    $("parameter-research-status").textContent = text;
    $("research-job-status").textContent = text;
    const focus = workflow.researchFocus;
    const matchesFocus = group => focus && (focus.device_id ? group.query.targets.includes(focus.device_id)
      : group.query.refs.some(ref => api.canonicalRef(ref) === api.canonicalRef(focus.component_ref))) &&
      (!focus.key || group.query.missing.includes(focus.key));
    const hasFocusedGroups = groups.some(matchesFocus);
    const pendingFocus = job?.status === "queued" && job.pending_groups?.some(query =>
      (focus?.device_id ? query.targets.includes(focus.device_id) : query.refs.includes(focus?.component_ref)) &&
      (!focus?.key || query.missing.includes(focus.key)));
    const focused = $("research-focus"); focused.replaceChildren(); focused.classList.toggle("hidden", !focus);
    if (focus) {
      const label = document.createElement("span");       label.textContent = `${focus.component_ref} · ${focus.label}${pendingFocus ? " · 正在查询当前范围" : hasFocusedGroups ? "" : " · 当前结果未包含该项，可重新查找"}`;
      const clear = document.createElement("button"); clear.type = "button"; clear.className = "ghost"; clear.textContent = "显示全部建议";
      clear.onclick = () => { workflow.researchFocus = null; renderResearch(); };
      focused.append(label, clear);
    }
    $("research-groups").replaceChildren();
    for (const group of groups) {
      const row = document.createElement("section"); row.className = "research-group";
      row.hidden = hasFocusedGroups && !matchesFocus(group);
      const label = document.createElement("label"); const check = document.createElement("input"); check.type = "checkbox";
      check.dataset.researchGroup = group.id; check.disabled = group.adopted || group.stale || !group.candidates.length || job.status === "queued";
      label.append(check, `${group.query.refs.join(", ")} · ${group.stale ? "参数或工况已变化，建议仅供参考" : group.adopted
        ? "引用数据已导入，可靠性由引擎判定" : group.status === "missing" ? "本次未找到足够资料" : "器件型号存在歧义，请集中选择"}`);
      row.appendChild(label);
      const select = document.createElement("select"); select.dataset.researchCandidate = group.id;
      group.candidates.forEach((candidate, index) => select.add(new Option(`${candidate.manufacturer} / ${candidate.part} / ${candidate.package || "封装待确认"}`, String(index))));
      if (group.selected_candidate !== null && group.selected_candidate !== undefined) select.value = String(group.selected_candidate);
      select.disabled = check.disabled; row.appendChild(select);
      const renderCandidate = () => {
        row.querySelectorAll("p,button").forEach(element => element.remove());
        const candidate = group.candidates[Number(select.value)];
        if (candidate) for (const [key, parameter] of Object.entries(candidate.parameters)) {
          const field = group.query.required.find(field => field.key === key);
          const text = document.createElement("p"); text.textContent = `${field.label}：${parameter.value} ${field.unit} · ${parameter.source.verified ? group.adopted ? "有保证依据" : "候选保证值，型号待选择" : "参考数据（不代表完整工况保证）"}`;
          row.appendChild(text);
          const source = document.createElement("button"); source.type = "button"; source.className = "ghost";
          source.textContent = "查看规格书"; source.title = parameter.source.reference;
          source.onclick = () => window.wcca.openResearchSource(workflow.file, group.id, Number(select.value), key).catch(error);
          row.appendChild(source);
        }
        if (candidate?.reasons.length) {
          const reasons = group.adopted ? candidate.reasons.filter(reason => !["型号或厂家需要确认", "封装需要确认"].includes(reason)) : candidate.reasons;
          if (reasons.length) { const reason = document.createElement("p"); reason.textContent = reasons.join("；"); row.appendChild(reason); }
        }
        if (group.missing?.length) { const missing = document.createElement("p"); missing.textContent = "仍缺少：" + group.missing.map(key => group.query.required.find(field => field.key === key)?.label || key).join("、"); row.appendChild(missing); }
        if (group.notes) { const note = document.createElement("p"); note.textContent = group.notes; row.appendChild(note); }
        if (!group.adopted || group.missing?.length || group.stale) {
          const retry = document.createElement("button"); retry.type = "button"; retry.className = "ghost";
          retry.textContent = "只重查此组缺项"; retry.dataset.researchRetryGroup = group.id;
          retry.disabled = workflow.busy || historical || job.status === "queued" && !failed && !abandoned;
          retry.onclick = () => requestResearch(true, false, workflow.researchFocus, { group_ids: [group.id] });
          row.appendChild(retry);
        }
      };
      select.onchange = renderCandidate; renderCandidate();
      $("research-groups").appendChild(row);
    }
    $("research-adopt").disabled = !pending || workflow.busy || historical || job?.status === "queued";
    $("research-retry").textContent = focus ? "只重查当前器件/字段" : "仅重试缺失或失败项";
    $("research-retry").disabled = workflow.busy || historical || job?.status === "queued" && !failed && !abandoned;
    renderDocuments();
    icons();
  }

  function renderDocuments() {
    const container = $("research-documents"); container.replaceChildren();
    const labels = { queued: "等待读取", connecting: "连接资料网站", downloading: "正在下载", parsing: "正在解析 PDF",
      cached: "已复用缓存", complete: "资料已就绪", failed: "资料读取失败", cancelled: "已取消本次资料读取" };
    const bytes = value => value === null || value === undefined ? "未知大小" : value >= 1024 * 1024
      ? (value / (1024 * 1024)).toFixed(2) + " MB" : (value / 1024).toFixed(1) + " KB";
    for (const documentStatus of workflow.documents) {
      if (documentStatus.request_id !== workflow.workspace?.enrichment?.job?.id) continue;
      const row = document.createElement("section"); row.className = "document-transfer"; row.dataset.documentId = documentStatus.document_id;
      const title = document.createElement("strong"); title.textContent = documentStatus.name || "规格书";
      const state = document.createElement("p"); state.textContent = `${labels[documentStatus.stage] || documentStatus.stage} · ${bytes(documentStatus.received)} / ${bytes(documentStatus.total)} · ${Math.floor((documentStatus.elapsed_ms || 0) / 1000)} 秒`;
      const address = document.createElement("small"); address.textContent = documentStatus.url || "";
      row.append(title, state, address);
      if (documentStatus.message && ["failed", "cancelled"].includes(documentStatus.stage)) {
        const message = document.createElement("p"); message.className = "issue-warning"; message.textContent = documentStatus.message; row.appendChild(message);
      }
      const active = ["queued", "connecting", "downloading", "parsing"].includes(documentStatus.stage);
      if (active || documentStatus.retryable) {
        const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
        button.innerHTML = `<i data-lucide="${active ? "x" : "refresh-cw"}"></i>`;
        button.appendChild(document.createTextNode(active ? "取消本次下载" : "重试下载"));
        button.onclick = async () => {
          try {
            const documents = await (active ? window.wcca.cancelWorkspaceDocument : window.wcca.retryWorkspaceDocument)(workflow.file, documentStatus.document_id);
            workflow.documents = documents; renderDocuments();
          } catch (failure) { $("research-error").textContent = failure.message; }
        };
        row.appendChild(button);
      }
      container.appendChild(row);
    }
    icons();
  }

  async function requestResearch(force = false, show = false, focus = null, selection = null) {
    const file = workflow.file;
    if (!workflow.workspace || workflow.busy || workflow.preparing || workflow.automatic?.phase === "running" ||
        !await savePanel() || workflow.file !== file) return;
    if (historicalSnapshot()) { error(new Error("历史轮次只读，请切回当前检查或最新轮次补参")); return; }
    try {
      workflow.researchFocus = focus;
      const before = workflow.workspace;
      const scope = selection || (focus?.device_id
        ? { device_id: focus.device_id, ...(focus.key ? { key: focus.key } : {}) }
        : force ? { failed_only: true } : {});
      const includeLimits = Boolean(scope.failed_only && before.enrichment?.job?.scope?.preparation);
      const workspace = await window.wcca.researchWorkspace(file, before.revision, researchConditions(includeLimits), force, scope);
      if (workflow.file !== file) return;
      if (workflow.workspace === before) workflow.workspace = workspace;
      workflow.preparationNotice = "";
      applyDraft(); renderResearch();
      if (show && !$("parameter-research-dialog").open) $("parameter-research-dialog").showModal();
      return workspace;
    } catch (failure) {
      if (show) error(failure); else log(`[补参] ${failure.message}`);
      $("research-error").textContent = failure.message;
    }
  }

  async function skipResearch() {
    const before = workflow.workspace;
    const file = workflow.file;
    if (!before || !["queued", "error"].includes(researchState()) || workflow.preparing) return;
    const token = workflow.preparing = { file };
    updateAnalysisActions();
    try {
      const workspace = await window.wcca.skipWorkspaceResearch(file, before.enrichment.job.id);
      if (workflow.preparing === token && workflow.workspace === before) workflow.workspace = workspace;
    } catch (failure) { if (workflow.preparing === token) error(failure); }
    finally {
      if (workflow.preparing === token) {
        workflow.preparing = null;
        refreshRounds(); renderResearch();
      }
    }
  }

  async function showLocalDatasheet(device) {
    const file = workflow.file;
    if (!file || workflow.busy || workflow.automatic?.phase === "running" || !await savePanel() || workflow.file !== file) return;
    const dialog = $("local-datasheet-dialog");
    const status = $("local-datasheet-status");
    const warning = $("local-datasheet-error");
    const attach = $("local-datasheet-attach");
    const open = $("local-datasheet-open");
    const adopt = $("local-datasheet-adopt");
    const list = $("local-datasheet-rows");
    let attachment, base, locked = false;
    const current = () => dialog.open && workflow.file === file;
    const checked = () => Array.from(list.querySelectorAll("input:checked")).map(input => Number(input.value));
    const updateButtons = () => { attach.disabled = open.disabled = locked; adopt.disabled = locked || !checked().length; };
    function render() {
      base = workflow.workspace;
      attachment = base.enrichment?.local_datasheets?.[device.id];
      const fields = api.properties(base, device.id);
      const part = fields.find(field => field.key === "part");
      const kind = fields.find(field => field.key === "kind")?.value;
      const manufacturer = fields.find(field => field.key === "manufacturer");
      const norm = value => String(value || "").trim().toUpperCase();
      const matches = attachment?.part && attachment.part === norm(part?.value) && !part?.conflict &&
        attachment.manufacturer === norm(manufacturer?.value) && !manufacturer?.conflict && attachment.kind === kind;
      $("local-datasheet-title").textContent = `${device.ref} · 本地规格书`;
      open.hidden = !attachment;
      list.replaceChildren();
      status.textContent = attachment ? `${attachment.name} · ${attachment.pages} 页${attachment.notice ? `。${attachment.notice}` : ""}`
        : "还未添加规格书。只提取能从文字层明确对应型号的规格行。";
      for (const row of attachment?.rows || []) {
        const field = fields.find(field => field.key === row.key);
        const label = document.createElement("label");
        label.className = "local-datasheet-row";
        const input = document.createElement("input");
        input.type = "checkbox"; input.value = row.id;
        const reason = row.reason || (!matches ? "当前型号、厂家或计算模型已变化"
          : field?.value != null || base.enrichment?.reset_fields?.[device.id]?.includes(row.key) ? "保留已有数值或已重置项" : "");
        input.disabled = Boolean(reason);
        input.onchange = updateButtons;
        const text = document.createElement("span");
        const title = document.createElement("strong");
        title.textContent = `第 ${row.page} 页 · ${field?.label || row.key}：${row.original}`;
        const quote = document.createElement("small");
        quote.textContent = `${row.identity_quote === row.quote ? "" : `${row.identity_quote} · `}${row.quote}`;
        const proof = document.createElement("small");
        proof.textContent = reason || (row.source.spec_kind === "rated_limit"
          ? "明确额定值；不代表此负载下保证稳压" : "保证规格；分析时还会复核实际工况");
        text.append(title, quote, proof); label.append(input, text); list.appendChild(label);
      }
      updateButtons();
    }
    const submit = async operation => {
      if (locked || !current()) return;
      locked = true; warning.textContent = ""; updateButtons();
      try {
        const before = workflow.workspace;
        const workspace = await operation();
        if (!workspace || workflow.file !== file) return;
        if (workflow.workspace !== before) {
          const reloaded = await window.wcca.openWorkspace(file);
          if (workflow.file !== file) return;
          if (reloaded.workspace.revision >= workflow.workspace.revision) workflow.workspace = reloaded.workspace;
        } else workflow.workspace = workspace;
        applyDraft(); renderPanel(); renderResearch();
        if (current()) render();
      } catch (failure) {
        if (current()) warning.textContent = failure.message;
        else error(failure);
      } finally { locked = false; updateButtons(); }
    };
    attach.onclick = () => submit(() => {
      if (base.revision !== workflow.workspace.revision) render();
      return window.wcca.attachLocalDatasheet(file, base.revision, device.id);
    });
    adopt.onclick = () => submit(() => window.wcca.approveLocalDatasheet(file, base.revision, device.id, attachment.digest, checked()));
    open.onclick = () => window.wcca.openLocalDatasheet(file, device.id, attachment.digest).catch(failure => { warning.textContent = failure.message; });
    dialog.oncancel = event => { if (locked) event.preventDefault(); };
    dialog.querySelector("form").onsubmit = event => { if (locked) event.preventDefault(); };
    warning.textContent = "";
    render();
    dialog.showModal();
  }

  function renderPanel(activateSupply = false) {
    syncPanelFieldNotes = null;
    syncPanelPowerCheck = null;
    const workspace = workflow.panelWorkspace || workflow.workspace;
    const marker = workflow.panelMarker;
    if (!workspace || !marker) return;
    const device = workflow.panelId && api.components(workspace).find(item => item.id === workflow.panelId);
    const body = $("component-fields");
    $("component-title").textContent = marker.role === "testpoint" ? `测试点 ${marker.ref}`
      : marker.role === "connection" ? "跨页供电连接" : device?.ref || marker.ref;
    body.replaceChildren();
    $("component-error").textContent = "";
    $("component-save-status").textContent = "";
    $("component-save").parentElement.hidden = false;
    $("component-save").parentElement.classList.remove("hidden");
    $("component-popover").classList.remove("evidence-mode");
    const fields = device ? api.calculationProperties(workspace, device.id) : [];
    $("component-round").textContent = workflow.panelReadonly ? "历史只读" : fields.length
      ? workflow.busy ? "当前输入 · 暂不可改" : "当前输入 · 可编辑" : "仅查看";
    const footer = $("component-save").parentElement;
    footer.classList.toggle("hidden", workflow.panelReadonly || !fields.length);
    const para = (text, className = "component-detail-status", container = body) => {
      const row = document.createElement("p"); row.className = className; row.textContent = text; container.appendChild(row);
    };
    const snapshot = workflow.panelReadonly ? workflow.panelRun : currentSnapshot();
    const stale = !workflow.panelReadonly && staleSnapshot(snapshot);
    const preview = !workflow.panelReadonly && assessmentPreview();
    const diagnosisSnapshot = preview || snapshot;
    const diagnosisStale = !preview && stale;
    const fieldNotes = new Map();
    const fieldLabels = { risk: ["本轮风险", "上次风险"], value_invalid: ["数值无效", "上次数值无效"],
      value_missing: ["缺项", "上次缺项"], assembly_incomplete: ["装配待核对", "上次装配待核对"],
      source_inapplicable: ["资料不适用", "上次资料不适用"], source_unverified: ["来源待核实", "上次来源待核实"] };
    const record = (key, status, message) => {
      if (!Object.hasOwn(fieldLabels, status) || !fields.some(field => field.key === key)) return;
      const entry = fieldNotes.get(key) || { states: new Set(), notes: new Set() };
      entry.states.add(status);
      if (message) entry.notes.add(message);
      fieldNotes.set(key, entry);
    };
    const locations = device?.locations || [];
    const sourceId = marker.source_id || locations[0]?.source_id;
    const source = (snapshot?.extraction || overlay.data)?.sources?.find(item => item.id === sourceId);
    const context = [marker.board_id || device?.board, source?.name || (source?.pdf?.page_no ? `PDF 第 ${source.pdf.page_no} 页` : sourceId)].filter(Boolean);
    if (context.length) para(context.join(" · "), "muted component-detail-status");
    if (stale) para(`图上仍是${snapshot.number ? `第 ${snapshot.number} 轮` : "上次检查"}结果 · 待重算`, "diagnostic-pending component-detail-status");
    const observedStage = marker.role !== "testpoint" && renderSupplyCard(body, marker, device, snapshot, stale, activateSupply);
    if (marker.role === "testpoint") {
      const result = resultForMarker(diagnosisSnapshot, marker);
      const indexed = api.assessmentIssueIndex(diagnosisSnapshot?.results?._issues);
      const issue = marker.blockId
        ? indexed.points.get(JSON.stringify([marker.blockId, marker.ref])) || indexed.blocks[marker.blockId] : null;
      if (marker.net) para(`网络：${marker.net}`);
      if (marker.reference_net) para(`参考地：${marker.reference_net}`);
      if (preview) para("本轮预览 · 尚未交付", "diagnostic-pending component-detail-status");
      if (result) {
        para(`${api.resultLabel(result, diagnosisSnapshot.settings.mode)} · ${changeValue(result.eva_min)}～${changeValue(result.eva_max)} V`);
        for (const warning of result.warnings || []) para(warning, "issue-warning");
      } else para(issue ? `${diagnosisStale ? "上次" : ""}${issue.severity === "risk" ? "已发现风险" : "未评估"}：${issueText(issue, diagnosisSnapshot)}`
        : marker.blockId ? "当前未生成该测试点的电压结果" : "已识别，未纳入本次计算");
      renderSupplyCard(body, marker, device, snapshot, stale, activateSupply);
      if (marker.blockId) {
        const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
        button.textContent = "查看所属支路"; button.onclick = () => openModule(marker.blockId, null, workflow.panelReadonly ? snapshot : false);
        body.appendChild(button);
      }
    } else if (marker.role === "connection") {
      para({ confirmed: "已确认连接", rejected: "已排除此连接", pending: "跨页供电关系待确认" }[marker.connectionStatus] || "未记录连接状态");
      if (marker.connectionEvidence) para(marker.connectionEvidence);
      if (marker.connectionTarget?.source_id) {
        const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
        button.textContent = "定位另一端"; button.onclick = () => jumpToLocation(marker.connectionTarget);
        body.appendChild(button);
      }
    } else {
      if (!fields.length) para(observedStage ? `已识别供电结构；输出未评估（${drawingStageLabels[observedStage.status] || "模型待核对"}）`
        : marker.blockId ? "已识别，当前计算模型未使用此器件参数" : "已识别，未纳入本次计算");
      if (!marker.bbox && !locations.length) para("未定位到图纸");
      const memberBlocks = new Set(device?.members.map(member => member.block_id) || []);
      for (const issue of diagnosisSnapshot?.results?._issues || []) {
        if (issue.scope === "test_point" && !issue.component_ref) continue;
        if (issue.block_id !== marker.blockId && !memberBlocks.has(issue.block_id)) continue;
        const diagnostics = parameterDetails(issue, diagnosisSnapshot);
        const ref = api.canonicalRef(issue.component_ref || diagnostics[0]?.component_ref);
        if (ref && ref !== api.canonicalRef(marker.ref)) continue;
        const risk = issue.severity === "risk";
        const atPoint = issue.scope === "test_point" && issue.test_points?.length ? `${issue.test_points.join("、")}：` : "";
        para(`${risk ? (diagnosisStale ? "上次发现风险" : "已发现风险") : diagnosisStale ? "上次未评估" : "未评估"}：${atPoint}${
          diagnostics.length ? diagnostics.map(detail => detail.summary).join("；") : issue.reason}`);
        if (!device || !memberBlocks.has(issue.block_id)) continue;
        if (risk && ref === device.ref) {
          for (const key of new Set([...(issue.parameter_keys || []), ...(issue.parameter_diagnostics || []).map(detail => detail.key)])) {
            const detail = issue.parameter_diagnostics?.find(item => item.key === key);
            record(key, "risk", atPoint + ((detail?.checks || []).map(api.checkDescription).filter(Boolean).join("；") || issue.reason));
          }
        } else if (!risk) {
          if (issue.code === "not_fitted" && ref === device.ref && issue.parameter_keys?.includes("fitted"))
            record("fitted", "assembly_incomplete", issue.reason);
          for (const detail of diagnostics.filter(detail => detail.device_id === device.id)) {
            record(detail.key, detail.state, atPoint + detail.explanation);
          }
        }
      }
      if (!device) para(`型号：${marker.part || "未识别"}`);
    }
    const markedRows = document.createElement("div");
    if (fieldNotes.size) body.appendChild(markedRows);
    renderPanelChanges(marker, device?.id);
    if (!device) return;
    const updateMarkedFields = [];
    const syncMarkedFields = syncPanelFieldNotes = () => {
      const outdated = !workflow.panelReadonly &&
        ((preview ? !previewMatches(preview) : staleSnapshot(diagnosisSnapshot)) || hasPendingEdits());
      for (const update of updateMarkedFields) update(outdated);
    };
    const markField = (row, title, property, control) => {
      const entry = fieldNotes.get(property.key);
      if (!entry) return;
      const status = Object.keys(fieldLabels).find(state => entry.states.has(state));
      const risk = status === "risk";
      row.classList.add(risk ? "component-property-risk" : "component-property-gap");
      row.dataset.parameterDiagnosis = status;
      const badge = document.createElement("span");
      badge.className = risk ? "component-risk-badge" : "component-gap-badge";
      title.prepend(badge, " ");
      const note = document.createElement("small");
      note.id = `component-field-note-${property.key}`;
      note.className = risk ? "component-risk-note" : "component-gap-note";
      row.appendChild(note);
      control?.setAttribute("aria-describedby", note.id);
      updateMarkedFields.push(outdated => {
        row.dataset.parameterDiagnosisStatus = outdated ? "stale" : "current";
        badge.textContent = `! ${fieldLabels[status][Number(outdated)]}`;
        note.textContent = `${outdated ? risk ? "上次检查：" : "上次检查（待重算）：" : "本轮检查："}${[...entry.notes].join("；")}`;
        if (!outdated && ["value_missing", "value_invalid"].includes(status)) control?.setAttribute("aria-invalid", "true");
        else control?.removeAttribute("aria-invalid");
      });
    };
    const advanced = document.createElement("details"); advanced.className = "component-advanced";
    const advancedTitle = document.createElement("summary"); advancedTitle.textContent = "来源与高级参数";
    advanced.appendChild(advancedTitle);
    if (workflow.panelTarget) {
      const notice = document.createElement("p"); notice.className = "parameter-summary";
      const diagnosis = findSnapshot(workflow.panelTarget.run_id);
      notice.textContent = diagnosis && diagnosis.revision !== workflow.workspace.revision
        ? "参数或资料已更新，待重新分析核对"
        : workflow.panelTarget.action === "source" ? "当前数值保留，适用资料待补充" : workflow.panelTarget.summary;
      $("component-fields").appendChild(notice);
    }
    const metadata = document.createElement("div"); metadata.className = "component-metadata";
    const knownFields = api.properties(workspace, device.id);
    const metadataKeys = ["part", "manufacturer", "part_number", "package", ...(!fields.length ? ["value", "tol", "tcr_ppm", "fitted"] : [])];
    for (const property of knownFields.filter(property => metadataKeys.includes(property.key))) {
      if (property.value === null) continue;
      const row = document.createElement("p"); row.textContent = `${property.label}：${property.value} · ${sourceText(property)}`;
      metadata.appendChild(row);
    }
    if (!knownFields.some(property => property.key === "part" && property.value !== null)) para("型号：未识别", "muted", metadata);
    $("component-fields").appendChild(metadata);
    if (workflow.panelReadonly) {
      const values = document.createElement("div"); values.className = "component-readonly-values";
      for (const property of fields.filter(item => fieldNotes.has(item.key) || item.engine && item.key !== "part")) {
        const row = document.createElement("p");
        row.dataset.readonlyProperty = property.key;
        const title = document.createElement("span");
        title.textContent = `${property.label}：${changeValue(property.value, property.unit)}`;
        row.appendChild(title);
        markField(row, title, property);
        (fieldNotes.has(property.key) ? markedRows : values).appendChild(row);
      }
      body.appendChild(values);
      syncMarkedFields();
      if (!workflow.busy && api.calculationProperties(workflow.workspace, device.id).length) {
        const edit = document.createElement("button"); edit.type = "button"; edit.className = "ghost";
        edit.textContent = "去当前输入修改"; edit.dataset.editCurrentDevice = "true";
        edit.onclick = event => {
          if (latestSnapshot()) showRun(latestSnapshot().id);
          void openComponent({ ...marker, deviceId: device.id }, event);
        };
        body.appendChild(edit);
      }
      if (workflow.panelTarget?.action === "source") renderEvidencePanel(device, body);
      return;
    }
    const datasheet = document.createElement("button"); datasheet.type = "button"; datasheet.className = "ghost";
    datasheet.dataset.localDatasheetDevice = device.id;
    datasheet.textContent = workspace.enrichment?.local_datasheets?.[device.id] ? "查看本地规格书…" : "添加本地规格书…";
    datasheet.disabled = workflow.busy || workflow.automatic?.phase === "running";
    datasheet.onclick = () => showLocalDatasheet(device);
    body.appendChild(datasheet);
    if (fields.length) {
      const research = document.createElement("button"); research.type = "button"; research.className = "ghost";
      research.textContent = "只查本器件缺项"; research.dataset.researchDevice = device.id;
      const job = workflow.workspace.enrichment?.job;
      const ended = workflow.backendStatus?.session_id && job?.session_id !== workflow.backendStatus.session_id;
      const failed = workflow.backendStatus?.task_state === "error" && workflow.backendStatus.progress?.request_id === job?.id;
      research.disabled = workflow.panelReadonly || workflow.busy || job?.status === "queued" && !ended && !failed;
      research.onclick = () => requestResearch(true, true, { device_id: device.id, component_ref: device.ref, label: "全部缺项" });
      $("component-fields").appendChild(research);
    }
    for (const property of fields) {
      const row = document.createElement("div");
      row.className = "component-property";
      if (workflow.panelTarget?.key === property.key) {
        row.classList.add("parameter-target"); row.dataset.parameterTarget = property.key;
      }
      const label = document.createElement("label");
      const title = document.createElement("span");
      title.textContent = `${property.label}${property.unit ? ` (${property.unit})` : ""}`;
      const input = ["boolean", "choice"].includes(property.type) ? document.createElement("select") : document.createElement("input");
      input.dataset.property = property.key;
      if (property.type === "boolean") {
        input.add(new Option("未提供", "")); input.add(new Option("是", "true")); input.add(new Option("否", "false"));
      } else if (property.type === "choice") {
        for (const [value, label] of Object.entries(property.choices)) input.add(new Option(label, value));
      } else input.type = property.type === "number" ? "number" : "text";
      if (property.type === "number") input.step = "any";
      input.value = property.value === null ? "" : String(property.value);
      input.placeholder = property.officialOnly ? "等待原厂保证规格" : "未提供";
      input.disabled = workflow.panelReadonly || workflow.busy || Boolean(property.officialOnly);
      input.dataset.original = input.value;
      input.dataset.baseline = property.baseline === null ? "" : String(property.baseline);
      label.append(title, input);
      const reset = document.createElement("button");
      reset.type = "button"; reset.className = "icon-button ghost";
      reset.dataset.resetFor = property.key;
      reset.setAttribute("aria-label", `恢复 ${property.label} 最初识别值`);
      reset.title = "恢复最初识别值";
      reset.innerHTML = '<i data-lucide="rotate-ccw"></i>';
      reset.hidden = !property.modified || workflow.panelReadonly;
      input.oninput = () => {
        reset.hidden = workflow.panelReadonly || input.value === input.dataset.baseline;
        syncMarkedFields();
      };
      reset.onclick = () => {
        input.value = input.dataset.baseline; input.dataset.reset = "true"; reset.hidden = true;
        syncMarkedFields();
      };
      const source = document.createElement("small");
      source.className = property.conflict ? "issue-warning" : "muted";
      source.textContent = `${property.effect === "numeric" ? "数值参数" : "模型条件"} · ${sourceText(property)}`;
      const rule = researchConditions().bulk[property.key];
      if (property.value === null && !property.conflict && Number.isFinite(rule)) {
        source.textContent = `电阻共用规格：${rule} ${property.unit} · ${workflow.workspace.conditions?.resistors?.source.reference || ""}`;
      }
      const technical = ["kind", "reference", "verified", "iout_max_a"].includes(property.key) || property.key === "fitted" && property.value !== false;
      const marked = fieldNotes.has(property.key);
      row.append(label, reset);
      markField(row, title, property, input);
      if (technical && !marked) row.appendChild(source);
      else {
        const record = document.createElement("p"); record.className = "component-source-record";
        record.textContent = `${property.label} · ${source.textContent}`; advanced.appendChild(record);
      }
      (marked ? markedRows : technical ? advanced : body).appendChild(row);
    }
    syncMarkedFields();
    if (workflow.panelTarget?.action === "source") renderEvidencePanel(device, advanced);
    if (advanced.children.length > 1) $("component-fields").appendChild(advanced);
    $("component-save").disabled = workflow.panelReadonly || workflow.busy || !fields.length;
    icons();
  }

  function renderPowerInputCheck(parent, decision) {
    if (!decision) return;
    const { check, stage } = decision;
    const section = document.createElement("section");
    section.className = "component-supply-row"; section.dataset.powerInputStatus = decision.status;
    const line = (text, className = "") => {
      const row = document.createElement("p"); row.textContent = text; row.className = className; section.appendChild(row);
    };
    const input = stage.anchors?.find(anchor => anchor.kind === "input") ||
      decision.check.input?.signal;
    if (check.input?.status === "confirmed")
      line(`输入端已确认：${input?.pin || stage.input_net} 对 ${check.input.reference.pin}`);
    const limit = check.input_limit;
    if (limit?.status === "confirmed")
      line(`工作输入 ${limit.min_v}～${limit.max_v} V · ${limit.source.reference}`, "muted");
    if (decision.origin) line(`电压来源：${decision.origin}`, "muted");
    line(decision.message, decision.status === "out_of_range" && !decision.trial ? "issue-warning"
      : decision.status === "in_range" ? "muted" : "diagnostic-pending");
    parent.appendChild(section);
  }

  function renderSupplyCard(body, marker, device, snapshot, stale, activate) {
    const previous = supplySelection;
    const selectionEpoch = supplyCleared;
    supplySelection = null;
    const model = workflow.panelReadonly ? snapshot?.extraction : overlay.data;
    if (!model || marker.role === "connection") return;
    const matchingSnapshot = model === snapshot?.extraction ? snapshot : null;
    const point = marker.role === "testpoint";
    const ref = api.canonicalRef(marker.ref);
    const board = marker.board_id || device?.board;
    const boardOf = (item, block) => item?.board_id || block.board_id || model.source_image || "board";
    const owners = (model.blocks || []).filter(block => point
      ? block.id === marker.blockId && block.test_points?.some(tp => tp.id === marker.ref)
      : block.components?.some(component => api.canonicalRef(component.ref) === ref && (!board || boardOf(component, block) === board)));
    const block = owners.find(item => item.id === marker.blockId) || (owners.length === 1 ? owners[0] : null);
    const card = document.createElement("section");
    card.className = "component-supply-flow";
    card.setAttribute("aria-label", "供电影响链");
    const title = document.createElement("h3"); title.textContent = "供电影响链";
    card.appendChild(title);
    body.appendChild(card);
    const note = (text, className = "muted") => {
      const row = document.createElement("p"); row.className = className; row.textContent = text; card.appendChild(row);
      return row;
    };
    const observed = !block && !point ? api.drawingStageForDevice(model, ref, marker.source_id || device?.locations[0]?.source_id, board) : null;
    if (block || observed) {
      const details = document.createElement("div");
      card.appendChild(details);
      const id = (block || observed).id;
      const update = () => {
        details.replaceChildren();
        const run = workflow.panelReadonly ? snapshot : currentConditionAssessment();
        const current = run?.extraction || (workflow.panelReadonly ? model : api.effectiveExtraction(workflow.workspace));
        renderPowerInputCheck(details, api.powerInputChecks(current, run, run?.settings?.mode || settingsFromForm().mode).get(id));
      };
      if (!point) syncPanelPowerCheck = update;
      update();
    }
    if (observed) {
      const stageName = stage => stage.status ? stage.name || stage.id : api.moduleLabel(stage);
      const supply = api.projectSupply(model);
      const links = (model.drawing_structure?.connections || []).filter(link => link.status === "observed" &&
        (link.from === observed.id || link.to === observed.id) && supply.stages.has(link.from) && supply.stages.has(link.to));
      note("图上供电关系（此模块输出未评估）", "muted");
      for (const link of links) note(`${stageName(supply.stages.get(link.from))} → ${stageName(supply.stages.get(link.to))}${
        link.return_evidence ? " · 供电与回流已核对" : " · 仅供电走向已记录"}`);
      return observed;
    }
    if (!block && !point) {
      note(owners.length > 1 ? "关联多条供电支路，当前图上无法确定所属支路。" : "未关联供电支路。");
      return;
    }
    const paint = graph => {
      if (point) {
        const trace = api.testPointFlow(model, marker, matchingSnapshot?.results, graph);
        if (trace) renderTestPointImpact(card, model, trace, matchingSnapshot, marker, stale);
        else note("该 TP 尚未绑定到有据可查的供电网络，不按同名测点或网络猜测影响关系。");
        if (!trace || !block || trace.stage.id !== block.id || trace.port !== "output") return;
      }
      const flow = api.supplyFlow(model, block.id, matchingSnapshot?.results, matchingSnapshot?.settings?.mode, graph);
      if (!flow) { if (!point) note("引擎没有记录该模块的供电关系，不画箭头。"); return; }
      renderSupplyDetails(card, note, { model, block, flow, marker, ref, boardOf, snapshot: matchingSnapshot,
        snapshotId: snapshot?.id, stale: stale && Boolean(matchingSnapshot),
        activate: activate && selectionEpoch === supplyCleared, previous: selectionEpoch === supplyCleared ? previous : null });
    };
    const graph = checkedSupplyGraph(model, matchingSnapshot);
    if (graph) { paint(graph); return; }
    if (point && (!block && !marker.binding || !model.blocks?.length)) { paint(null); return; }
    if (!activate && $("component-popover").classList.contains("hidden")) return;
    const status = note("正在本地核对供电关系…");
    const file = workflow.file;
    const active = () => card.isConnected && workflow.file === file && workflow.panelMarker === marker &&
      !$("component-popover").classList.contains("hidden") &&
      model === (workflow.panelReadonly ? workflow.panelRun?.extraction : overlay.data);
    void inspectSupplyGraph(model).then(graph => {
      if (!active()) return;
      status.remove();
      paint(graph);
      if (model === overlay.data) renderJointControls();
      drawOverlay();
      drawComparison();
    }, failure => {
      if (active()) {
        status.textContent = `未能核对计算供电关系，不画计算箭头。${failure.message}`;
        if (point) paint(null);
      }
    });
  }

  function renderTestPointImpact(card, model, trace, snapshot, marker, stale) {
    const label = stage => stage.status ? stage.name || stage.id : api.moduleLabel(stage);
    const sources = new Map((model.sources || []).map(source => [source.id, source]));
    const line = (parent, text, tag = "p") => {
      const row = document.createElement(tag); row.textContent = text; parent.appendChild(row); return row;
    };
    line(card, `测在 ${label(trace.stage)} 的${trace.port === "input" ? "输入" : "输出"}${marker.net ? ` · ${marker.net}` : ""}`);
    line(card, "影响的是被测网络的供电依赖，同网络的并列 TP 不互为上下游。").className = "muted";
    const section = (name, direction) => {
      const row = document.createElement("div"); row.className = "component-supply-row"; row.dataset.tpDirection = direction;
      line(row, name, "strong");
      const list = document.createElement("ul"); row.appendChild(list); card.appendChild(row);
      return list;
    };
    const upstream = section("谁影响它", "upstream");
    const downstream = section("它影响谁", "downstream");
    const usable = location => validOverlayBox(location.bbox) && (!sources.size || sources.has(location.source_id));
    const stepRow = (list, item) => {
      const round = stale ? "上次" : "本轮";
      const stateLabel = item.status === "pending" ? "连线待确认"
        : item.blocked ? list === upstream ? `${round}：${label(item.viaStage)} 因该级无有效输出而受阻`
          : `${round}${stale ? "" : "确实"}受上游阻塞`
          : item.status === "observed" ? "仅图上有连接依据，未用于计算" : "已确认供电依赖";
      const info = [item.depth > 1 ? `第 ${item.depth} 层` : item.depth ? "直接" : "使用该输入", stateLabel,
        drawingStageLabels[item.stage.status], item.points?.length ? item.points.map(point => point.id).join("、") : ""].filter(Boolean);
      const row = document.createElement("li");
      row.dataset.tpStage = item.id; row.dataset.tpPathState = item.status;
      const boxes = blockIssueLocations(item.stage, model).filter(usable);
      const destination = boxes.find(loc => loc.source_id === item.stage.source_id) || boxes[0];
      if (destination && overlay.imgPath) {
        const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
        const source = sources.get(destination.source_id);
        button.textContent = [label(item.stage), source?.pdf?.page_no ? `第 ${source.pdf.page_no} 页` : source?.name].filter(Boolean).join(" · ");
        const file = workflow.file;
        button.onclick = () => {
          if (workflow.file !== file || workflow.panelMarker !== marker) return;
          clearIssueSelection(); clearSupplyOverlay();
          jumpToLocation({ ...destination, moduleFocus: { label: label(item.stage), flashUntil: 0 } },
            JSON.stringify(["tp-path", marker.ref, item.id]));
        };
        row.appendChild(button);
      } else line(row, label(item.stage), "span");
      line(row, info.join(" · "));
      if (item.issue && item.status !== "pending") line(row, `${trace.recorded && !stale ? "本轮" : "记录中"}：${item.issue.reason}`).className = "muted";
      list.appendChild(row);
    };
    if (trace.port === "output") {
      const reason = drawingStageLabels[trace.stage.status] || "被测输出所属模型";
      line(upstream, `${label(trace.stage)} · ${reason}`, "li");
    }
    for (const item of trace.upstream) stepRow(upstream, item);
    for (const item of trace.external) {
      const nominal = Number.isFinite(item.route.nominal) ? ` ${changeValue(item.route.nominal)} V` : "";
      const range = Number.isFinite(item.route.tolerance) ? ` ±${changeValue(item.route.tolerance * 100)}%` : "";
      line(upstream, `${item.route.trial ? "试算输入" : "已记录外部供电"}${nominal}${range} → ${label(item.stage)}`, "li");
    }
    if (trace.localIssue) line(upstream, trace.localIssue.reason, "li");
    if (!trace.upstream.length && !trace.external.length && !trace.localIssue) line(upstream, "未记录更前级的供电来源。", "li");
    for (const item of trace.downstream) stepRow(downstream, item);
    if (!trace.downstream.length) line(downstream, "当前图中未记录该网络可追踪的下游。", "li");
    const result = resultForMarker(snapshot, marker);
    if (result?.contributors?.length) {
      const detail = document.createElement("details");
      line(detail, stale ? "上轮计算采用的因素" : "本轮计算采用的因素", "summary");
      for (const contributor of result.contributors) line(detail, contributor);
      card.appendChild(detail);
    }
  }

  function renderSupplyDetails(card, note, { model, block, flow, marker, ref, boardOf, snapshot, snapshotId, stale, activate, previous }) {
    const incoming = flow.inputs.flatMap(input => input.edge ? [input.edge] : []);
    const edges = [...incoming, ...flow.outputs.flatMap(output => output.downstream)];
    const modeled = new Map([[block.id, flow.current]]);
    for (const edge of edges) {
      modeled.set(edge.from.block.id, edge.from); modeled.set(edge.to.block.id, edge.to);
    }
    const regulator = block => {
      const matches = block.components?.filter(component => component.role === "regulator") || [];
      return matches.length === 1 ? matches[0] : null;
    };
    const sourceById = new Map((model.sources || []).map(source => [source.id, source]));
    const usable = item => validOverlayBox(item.bbox) && (!sourceById.size || sourceById.has(item.source_id));
    const nodes = new Map([...modeled].map(([id, node]) => {
      const subject = regulator(node.block);
      const locationsOf = item => itemLocations(item, node.block, model, null).filter(usable);
      let locs = subject ? locationsOf(subject) : [];
      if (subject && !locs.length) {
        const key = api.canonicalRef(subject.ref);
        const board = boardOf(subject, node.block);
        locs = (model.inventory || []).filter(item => boardOf(item, {}) === board && api.canonicalRef(item.ref) === key)
          .flatMap(item => itemLocations(item, {}, model, null).filter(usable));
      }
      const hasDeviceBox = locs.length > 0;
      const locations = (hasDeviceBox ? locs : blockIssueLocations(node.block, model).filter(usable))
        .map(item => ({ ...item, source_id: sourceById.size ? item.source_id : "", blockId: id }));
      const rail = node.block.output_net || node.block.name || id;
      return [id, { ...node, rail, label: subject?.ref || node.block.name || rail, locations, hasDeviceBox }];
    }));
    const current = nodes.get(block.id);
    const selected = {
      file: workflow.file, snapshotId, before: workflow.panelBefore, marker, blockId: block.id,
      visible: activate || Boolean(previous?.visible && previous.marker === marker && previous.snapshotId === snapshotId),
      focus: previous?.marker === marker ? previous.focus : null, nodes, edges, sourceById, pages: new Map(),
    };
    supplySelection = selected;
    if (marker.role === "testpoint") return;
    if (api.canonicalRef(regulator(block)?.ref) !== ref) {
      note(`所属支路：${current.label} · ${current.rail}（不是器件引脚连线）`);
    }
    const place = (node, preferred = overlay.sourceId) =>
      node.locations.find(item => item.source_id === preferred) ||
      node.locations.find(item => item.source_id === node.block.source_id) || node.locations[0];
    const pageName = location => {
      const source = location && sourceById.get(location.source_id);
      return source?.pdf?.page_no ? `第 ${source.pdf.page_no} 页` : source?.name || location?.source_id || "";
    };
    const section = (label, net) => {
      const row = document.createElement("div"); row.className = "component-supply-row";
      const name = document.createElement("strong"); name.textContent = label;
      const list = document.createElement("ul");
      if (net) list.dataset.supplyNet = net;
      row.append(name, list); card.appendChild(row);
      return list;
    };
    const add = (list, text) => {
      const entry = document.createElement("li"); entry.textContent = text; list.appendChild(entry); return entry;
    };
    const target = (list, node, text, preferred) => {
      const loc = place(node, preferred);
      const page = loc && loc.source_id !== marker.source_id ? pageName(loc) : "";
      const entry = add(list, "");
      if (!loc) entry.append(node.label, ` · ${text} · 图纸位置未记录`);
      else {
        const button = document.createElement("button");
        button.type = "button"; button.className = "ghost component-supply-link";
        button.dataset.supplyTarget = node.block.id;
        button.textContent = node.label;
        button.title = `${node.hasDeviceBox ? "定位器件" : "定位所属支路"}${page ? ` · ${page}` : ""}`;
        button.onclick = () => locateSupplyNode(selected, node.block.id, loc.source_id);
        entry.append(button, ` · ${text}${page ? ` · ${page}` : ""}`);
      }
    };
    const supplyState = node => {
      if (node.status === "risk") return "已发现风险";
      if (node.status === "blocked") return "受上游阻塞";
      if (node.status === "unassessed") return "未评估";
      if (node.voltage) return `${api.resultLabel(node.voltage, snapshot?.settings?.mode)} ${changeValue(node.voltage.eva_min)}～${changeValue(node.voltage.eva_max)} V`;
      return node.status === "unrecorded" ? "未记录输出电压" : "尚无计算结果";
    };
    for (const input of flow.inputs) {
      const list = section("输入来源", input.net);
      if (input.edge) {
        const from = nodes.get(input.edge.from.block.id);
        const net = input.net === from.rail ? from.rail : `${from.rail} → ${input.net}`;
        target(list, from, `${net} · ${supplyState(from)}`, input.edge.crossPage ? from.block.source_id : overlay.sourceId);
      } else if (input.status === "external") {
        const tolerance = input.tolerance == null ? " · 容差未记录" : ` ±${changeValue(input.tolerance * 100)}%`;
        const trial = input.trial ? " · 试算条件" : "";
        add(list, `${input.net ? `${input.net} · ` : ""}外部供电：设定 ${changeValue(input.nominal)} V${tolerance}${trial}`);
      } else add(list, `${input.net ? `${input.net} · ` : ""}${supplyLinkState[input.status]}`);
    }
    if (!flow.outputs.length) add(section("输出去向"), "未记录输出网络");
    for (const output of flow.outputs) {
      const list = section("输出去向", output.net);
      add(list, `网络：${output.net}${output.downstream.length ? "" : " · 未记录已确认的直接下游"}`);
      for (const edge of output.downstream) {
        const to = nodes.get(edge.to.block.id);
        target(list, to, `${to.rail} 支路${edge.blocked ? " · 受上游阻塞" : ""}`, edge.crossPage ? to.block.source_id : overlay.sourceId);
      }
      if (output.unresolved.length) add(list, "另有未确定的下游关系，未画箭头。");
    }
    const blocked = flow.outputs.flatMap(output => output.downstream.filter(edge => edge.blocked)
      .map(edge => nodes.get(edge.to.block.id).label));
    const impact = current.issue && !current.voltage ? `${supplyState(current)}，无有效输出结果` : supplyState(current);
    note(`${stale ? "上次结果" : "分析结果"}：${impact}${blocked.length ? `；${blocked.join("、")} 受上游阻塞` : ""}。`,
      current.status === "risk" ? "component-supply-risk" : "muted");
  }

  function locateSupplyNode(selection, id, preferred) {
    if (selection !== supplySelection || workflow.file !== selection.file || $("component-popover").classList.contains("hidden")) return;
    const node = selection.nodes.get(id);
    const location = node.locations.find(item => item.source_id === preferred) || node.locations[0];
    if (!location) return;
    selection.visible = true;
    selection.focus = id;
    jumpToLocation({ ...location, supplyFocus: true });
    drawComparison();
  }

  function supplyOverlay(view) {
    const selection = supplySelection;
    if (!selection?.visible || selection.file !== workflow.file || $("component-popover").classList.contains("hidden")) return null;
    const before = view.canvas === $("comparison-canvas");
    if (before !== selection.before || (before ? view.run?.id : workflow.currentId || undefined) !== selection.snapshotId) return null;
    const page = view.sourceId;
    const existing = selection.pages.get(page);
    if (existing && existing.focus === selection.focus) return existing.trace;
    const onPage = new Map();
    for (const [id, node] of selection.nodes) {
      const locations = node.locations.filter(item => item.source_id === page);
      const exact = id === selection.blockId && locations.find(item => JSON.stringify(item.bbox) === JSON.stringify(selection.marker.bbox));
      const location = exact || locations[0];
      if (location) onPage.set(id, { ...node, bbox: location.bbox, current: id === selection.blockId, focused: id === selection.focus });
    }
    const edges = [], jumps = [];
    for (const edge of selection.edges) {
      const a = edge.from.block.id, b = edge.to.block.id;
      if (!edge.crossPage && onPage.has(a) && onPage.has(b)) {
        edges.push({ from: a, to: b, net: edge.net, blocked: edge.blocked });
        continue;
      }
      for (const [id, peer, label] of [[a, b, "下游"], [b, a, "上游"]]) {
        if (!onPage.has(id)) continue;
        const node = selection.nodes.get(peer);
        const location = node.locations.find(item => item.source_id !== page && item.source_id === node.block.source_id) ||
          node.locations.find(item => item.source_id !== page);
        if (!location) continue;
        const source = selection.sourceById.get(location.source_id);
        const pageLabel = source?.pdf?.page_no ? `第 ${source.pdf.page_no} 页` : source?.name || location.source_id;
        jumps.push({ id, label: `${label} ${node.label} · ${pageLabel}${edge.blocked ? " · 受阻" : ""}`, blocked: edge.blocked,
          locate: () => locateSupplyNode(selection, peer, location.source_id) });
      }
    }
    const trace = { nodes: onPage, edges, jumps };
    selection.pages.set(page, { focus: selection.focus, trace });
    return trace;
  }

  function clearSupplyOverlay() {
    supplyCleared++;
    if (!supplySelection?.visible) return;
    supplySelection.visible = false;
    drawOverlay(overlay.hoverComp);
    drawComparison();
  }

  function resultForMarker(snapshot, marker) {
    return snapshot?.results?.[marker.blockId]?.find(point => point.tp_id === marker.ref);
  }

  function renderPanelChanges(marker, id) {
    const difference = comparison();
    if (!difference) return;
    const changes = difference.parameters.get(id)?.fields || [];
    const result = difference.results.get(JSON.stringify([marker.blockId, marker.ref]));
    const diagnostic = difference.changes.diagnostics.find(change => change.block_id === marker.blockId);
    if (!changes.length && !result && !diagnostic) return;
    const detail = document.createElement("details"); detail.className = "component-value-changes"; detail.open = true;
    const title = document.createElement("summary"); title.textContent = difference.pending ? "已保存 → 当前输入（待重算）" : "历史 → 所选结果";
    detail.appendChild(title);
    for (const field of changes) {
      const row = document.createElement("p"); row.textContent = differenceField(field);
      detail.appendChild(row);
    }
    if (result) {
      const row = document.createElement("p"); row.textContent = `电压：${voltageLabel(result.before, difference.previous.settings.mode)} → ${voltageLabel(result.after, difference.current.settings.mode)}`;
      detail.appendChild(row);
    }
    if (diagnostic) for (const line of diagnosticLines(diagnostic)) {
      const row = document.createElement("p"); row.textContent = line; detail.appendChild(row);
    }
    if (workflow.previousId && selectedChange(marker)) {
      const locate = document.createElement("button"); locate.type = "button"; locate.className = "ghost";
      locate.textContent = "在图上对照"; locate.onclick = () => selectDifference(marker);
      detail.appendChild(locate);
    }
    $("component-fields").appendChild(detail);
  }

  async function savePanel() {
    if (workflow.projectEditing) {
      $("analysis-conditions-error").textContent = "请先应用或取消分析条件";
      return false;
    }
    if (workflow.evidenceEditing) {
      const message = $("component-fields").querySelector("[data-evidence-error]");
      if (message) message.textContent = "请先确认或取消当前来源核实";
      return false;
    }
    if (workflow.conditionEditor) {
      const message = $("module-diagnostic-body").querySelector("[data-condition-error]");
      if (message) message.textContent = "请先保存或取消当前条件修改";
      return false;
    }
    if (!workflow.enabled || !workflow.panelId || workflow.panelReadonly || $("component-popover").classList.contains("hidden")) return true;
    const edits = [];
    try {
      const definitions = api.properties(workflow.workspace, workflow.panelId);
      for (const input of $("component-fields").querySelectorAll("[data-property]")) {
        if (input.value === input.dataset.original && input.dataset.reset !== "true") continue;
        const definition = definitions.find(item => item.key === input.dataset.property);
        const reset = input.dataset.reset === "true" && input.value === input.dataset.baseline;
        const value = input.value === "" ? null : definition.type === "number" ? Number(input.value)
          : definition.type === "boolean" ? input.value === "true" : input.value;
        edits.push({ id: workflow.panelId, key: definition.key, reset, value });
      }
      if (!edits.length) return true;
      const revision = workflow.workspace.revision;
      workflow.workspace = await window.wcca.saveWorkspace(workflow.file, workflow.workspace.revision, edits);
      applyDraft();
      renderPanel();
      $("component-save-status").textContent = workflow.workspace.revision === revision ? "参数未变化，保留当前结果" : "已保存 · 待重新计算";
      return true;
    } catch (failure) { $("component-error").textContent = failure.message; return false; }
  }

  function parameterDetails(issue, run = currentSnapshot()) {
    if (!workflow.workspace) return [];
    const workspace = run ? { ...workflow.workspace, baseline: run.extraction, bom: { rows: [] }, overrides: {}, enrichment: {} } : workflow.workspace;
    return api.parameterDiagnostics(workspace, issue).map(detail => ({ ...detail, run_id: run?.id, run_number: run?.number }));
  }

  function issueText(issue, run = currentSnapshot()) {
    const details = parameterDetails(issue, run);
    return details.length ? details.map(detail => detail.summary).join("；") : issue.reason;
  }

  async function openParameter(detail, event, readonly = false) {
    await openComponent({ ref: detail.component_ref, blockId: detail.block_id }, event, readonly, detail);
  }

  function renderEvidencePanel(device, container = null) {
    const detail = workflow.panelTarget;
    const body = container || $("component-fields");
    const section = document.createElement("section"); section.className = "parameter-evidence";
    section.dataset.parameterEvidence = detail.key;
    const add = (title, value) => {
      const row = document.createElement("p"); const label = document.createElement("strong"); label.textContent = title + "：";
      row.append(label, document.createTextNode(value)); section.appendChild(row);
    };
    add("当轮数值", detail.value === null || detail.value === undefined ? "旧轮次未记录数值快照" : changeValue(detail.value, detail.unit));
    add("待处理事项", detail.state === "source_inapplicable" ? "资料适用性核对；数值保持不变" : "来源核实；数值保持不变");
    add("已记录来源", detail.source?.reference || "未记录资料名称或引用位置");
    if (detail.source?.url) add("资料地址", detail.source.url);
    if (detail.source?.revision || detail.source?.page) add("版本 / 页码", `${detail.source.revision || "未记录版本"} / ${detail.source.page || "未记录页码"}`);
    if (detail.source?.quote) add("资料摘录", detail.source.quote);
    const heading = document.createElement("h3"); heading.textContent = "未通过的核实项目"; section.appendChild(heading);
    for (const check of detail.checks) {
      add("核实项", check.message);
      if (Object.hasOwn(check, "actual")) add("本轮条件", changeValue(check.actual, check.unit));
      if (Object.hasOwn(check, "documented")) add("资料覆盖", changeValue(check.documented, check.unit));
    }
    const allowed = ["confirmation_missing", "source_missing", "reference_missing", "source_unverified"];
    const run = findSnapshot(detail.run_id);
    if (!workflow.panelReadonly && !detail.legacy && detail.state === "source_unverified" &&
        snapshotRevision(run) === workflow.workspace.revision && detail.checks.length && detail.checks.every(check => allowed.includes(check.code))) {
      const form = document.createElement("form"); form.className = "parameter-review-form"; form.dataset.evidenceReview = detail.key;
      const title = document.createElement("h3"); title.textContent = "确认本项来源"; form.appendChild(title);
      const label = document.createElement("label"); label.textContent = "资料名称及引用位置";
      const reference = document.createElement("input"); reference.type = "text"; reference.required = true; reference.maxLength = 2000;
      reference.dataset.evidenceReference = detail.key; reference.value = detail.source?.reference || "";
      label.appendChild(reference); form.appendChild(label);
      const agreement = document.createElement("label"); agreement.className = "condition-confirmation";
      const guaranteed = document.createElement("input"); guaranteed.type = "checkbox"; guaranteed.required = true; guaranteed.dataset.evidenceGuaranteed = "true";
      const text = document.createElement("span"); text.textContent = "已核对该器件、本项数值及本轮工况，确认为保证规格";
      agreement.append(guaranteed, text); form.appendChild(agreement);
      const error = document.createElement("p"); error.className = "issue-warning"; error.dataset.evidenceError = "true"; error.setAttribute("role", "alert");
      const actions = document.createElement("div"); actions.className = "diagnostic-actions";
      const save = document.createElement("button"); save.type = "submit"; save.innerHTML = '<i data-lucide="check"></i>确认来源，保留原值';
      const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "ghost"; cancel.textContent = "取消核实";
      cancel.onclick = () => { workflow.evidenceEditing = false; renderPanel(); };
      actions.append(save, cancel); form.append(error, actions);
      reference.oninput = () => { guaranteed.checked = false; workflow.evidenceEditing = true; };
      guaranteed.onchange = () => { workflow.evidenceEditing = guaranteed.checked || reference.value !== (detail.source?.reference || ""); };
      form.onsubmit = async event => {
        event.preventDefault();
        if (!form.reportValidity()) return;
        save.disabled = true;
        try {
          const file = workflow.file;
          const workspace = await window.wcca.saveWorkspace(file, workflow.workspace.revision, [], { parameterReview: {
            run_id: detail.run_id, device_id: device.id, key: detail.key, reference: reference.value.trim(), guaranteed: guaranteed.checked } });
          if (workflow.file !== file) return;
          workflow.workspace = workspace; workflow.evidenceEditing = false;
          applyDraft();
          await openModule(detail.block_id);
          workflow.conditionNotice = "本项来源已确认，原数值未改动；待重新分析";
          renderModule();
        } catch (failure) { error.textContent = failure.message; save.disabled = false; }
      };
      section.appendChild(form);
    }
    const actions = document.createElement("div"); actions.className = "diagnostic-actions";
    const research = document.createElement("button"); research.type = "button";
    research.innerHTML = '<i data-lucide="search"></i>查找匹配资料'; research.dataset.parameterResearch = detail.key;
    research.disabled = workflow.panelReadonly || workflow.busy;
    research.onclick = () => requestResearch(false, true, detail);
    const properties = document.createElement("button"); properties.type = "button"; properties.className = "ghost";
    properties.innerHTML = '<i data-lucide="list"></i>查看器件全部属性';
    properties.onclick = event => openComponent({ ref: device.ref, blockId: detail.block_id }, event,
      workflow.panelReadonly ? findSnapshot(detail.run_id) : false);
    const back = document.createElement("button"); back.type = "button"; back.className = "ghost";
    back.innerHTML = '<i data-lucide="arrow-left"></i>返回模块';
    back.onclick = () => openModule(detail.block_id, null, workflow.panelReadonly ? findSnapshot(detail.run_id) : false);
    actions.appendChild(research);
    if (!container) actions.append(properties, back);
    section.appendChild(actions); body.appendChild(section);
    if (!container) $("component-save").disabled = true;
    icons();
  }

  async function openComponent(marker, event, readonly = false, target = null) {
    const clickedCanvas = event?.currentTarget === overlay.canvas;
    const clickedComparison = event?.currentTarget === $("comparison-canvas");
    if (!workflow.enabled || !workflow.workspace || !await savePanel()) return;
    const run = typeof readonly === "object" ? readonly : currentSnapshot();
    workflow.panelReadonly = Boolean(readonly) || historicalSnapshot(run);
    workflow.panelWorkspace = workflow.panelReadonly && run
      ? { ...workflow.workspace, overrides: run.overrides || {}, enrichment: run.enrichment || {} } : null;
    const candidates = ["testpoint", "connection"].includes(marker.role) ? [] : api.components(workflow.panelWorkspace || workflow.workspace)
      .filter(item => marker.deviceId ? item.id === marker.deviceId
        : item.ref === api.canonicalRef(marker.ref) && (!marker.board_id || item.board === marker.board_id) &&
          (!marker.blockId || item.members.some(member => member.block_id === marker.blockId)));
    const device = candidates.length === 1 ? candidates[0] : null;
    closeModule();
    supplySelection = null;
    workflow.panelId = device?.id || null;
    workflow.panelMarker = marker;
    workflow.panelRun = run;
    workflow.panelBefore = clickedComparison || Boolean(typeof readonly === "object" && run?.id &&
      run.id === workflow.previousId && run.id !== workflow.currentId);
    workflow.panelTarget = target;
    workflow.evidenceEditing = false;
    workflow.selectedDifference = null;
    if (target?.locator) {
      clearIssueSelection(); clearSupplyOverlay();
      jumpToLocation(target.locator.focus, target.locator.key);
    } else if (!workflow.panelReadonly) {
      const location = marker.bbox ? marker : device?.locations.find(item => item.source_id === overlay.sourceId) || device?.locations[0];
      if (location) {
        const key = JSON.stringify(["device", device?.id || marker.ref, location.source_id]);
        if (clickedCanvas) {
          overlay.selectedLocation = { ...location, key, deviceFocus: true, source_id: location.source_id || overlay.sourceId };
          updateLocationSelection();
          drawOverlay();
        } else jumpToLocation({ ...location, deviceFocus: true, blockId: marker.blockId || marker.block_id }, key);
      }
    }
    renderPanel(true);
    const panel = $("component-popover");
    panel.classList.remove("hidden");
    if (workflow.pinned) constrainPanel();
    else {
      const left = Number.isFinite(event?.clientX) ? event.clientX + 16 : window.innerWidth - panel.offsetWidth - 16;
      const top = Number.isFinite(event?.clientY) ? event.clientY + 12 : 80;
      constrainPanel(left, top, true);
    }
    if (target?.action === "value") {
      const input = Array.from($("component-fields").querySelectorAll("[data-property]")).find(field => field.dataset.property === target.key);
      input?.closest(".component-property")?.scrollIntoView({ block: "nearest" });
      if (!input?.disabled) input?.focus({ preventScroll: true });
    }
    drawOverlay(overlay.hoverComp);
    drawComparison();
  }

  async function openOverlayTarget(target, event, run = false) {
    if (target.supplyJump) { target.supplyJump(); return; }
    if (target.component) return openComponent(target.component, event, run);
    if (!target.frame) return;
    const blockId = target.frame.blockId;
    await openModule(blockId, event, run);
    if (!run && workflow.moduleId === blockId) selectIssueBlock(blockId, false, { openDiagnostic: false });
  }

  function hideComponent() {
    $("component-popover").classList.add("hidden");
    workflow.selectedDifference = null;
    if (overlay.selectedLocation?.deviceFocus) clearLocationSelection();
    supplySelection = null;
    drawOverlay(overlay.hoverComp);
    drawComparison();
  }

  function constrainPanel(left, top, fitFullCard = false) {
    const panel = $("component-popover");
    if (panel.classList.contains("hidden")) return;
    if (fitFullCard) panel.style.removeProperty("--component-panel-room");
    const bounds = panel.getBoundingClientRect();
    const height = fitFullCard ? bounds.height : Math.min(bounds.height, 120);
    const x = Math.max(12, Math.min(left ?? bounds.left, window.innerWidth - bounds.width - 12));
    const y = Math.max(12, Math.min(top ?? bounds.top, window.innerHeight - height - 12));
    panel.style.left = x + "px";
    panel.style.top = y + "px";
    panel.style.setProperty("--component-panel-room", Math.max(0, window.innerHeight - y - 12) + "px");
  }

  function bindComponentPanelPosition() {
    const panel = $("component-popover");
    const header = panel.querySelector(".component-popover-header");
    const pin = $("component-pin");
    let drag = null;

    function finishDrag(pointerId) {
      if (!drag || drag.pointerId !== pointerId) return;
      drag = null;
      panel.classList.remove("dragging");
      if (header.hasPointerCapture(pointerId)) header.releasePointerCapture(pointerId);
      drawConnector();
    }

    header.addEventListener("pointerdown", event => {
      if (workflow.pinned || drag || !event.isPrimary || event.button !== 0 || event.target.closest("button")) return;
      const { left, top } = panel.getBoundingClientRect();
      header.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, x: event.clientX - left, y: event.clientY - top };
      panel.classList.add("dragging");
      event.preventDefault();
    });
    // Keep dragging if the browser retargets a move to the drawing canvas.
    window.addEventListener("pointermove", event => {
      if (drag?.pointerId !== event.pointerId) return;
      if (panel.classList.contains("hidden") || event.pointerType === "mouse" && !(event.buttons & 1)) {
        finishDrag(event.pointerId);
        return;
      }
      constrainPanel(event.clientX - drag.x, event.clientY - drag.y);
    }, true);
    for (const type of ["pointerup", "pointercancel"]) {
      window.addEventListener(type, event => finishDrag(event.pointerId), true);
    }
    header.addEventListener("lostpointercapture", event => finishDrag(event.pointerId));
    window.addEventListener("blur", () => finishDrag(drag?.pointerId));
    pin.onclick = () => {
      workflow.pinned = !workflow.pinned;
      finishDrag(drag?.pointerId);
      panel.classList.toggle("pinned", workflow.pinned);
      pin.setAttribute("aria-pressed", String(workflow.pinned));
      pin.title = workflow.pinned ? "取消钉住" : "钉住当前位置";
      header.title = workflow.pinned ? "已钉住当前位置，取消钉住后可拖动" : "拖动标题栏移动属性卡";
    };
  }

  function renderSearch() {
    if (!workflow.workspace) return;
    const query = $("bom-search").value.trim().toLowerCase();
    const matches = api.components(workflow.workspace).filter(device => {
      const values = api.properties(workflow.workspace, device.id).map(property => property.value).join(" ");
      return `${device.ref} ${device.members.map(member => member.component.ref).join(" ")} ${values}`.toLowerCase().includes(query);
    });
    $("component-search-results").replaceChildren();
    for (const device of matches.slice(0, 100)) {
      const button = document.createElement("button");
      button.className = "ghost component-result";
      button.dataset.componentId = device.id;
      const fields = api.properties(workflow.workspace, device.id);
      button.textContent = `${device.ref} · ${fields.find(property => property.key === "part_number")?.value || fields.find(property => property.key === "part")?.value || "未提供型号"}${matches.some(other => other !== device && other.ref === device.ref) ? ` · ${device.board}` : ""}${device.locations.length ? "" : " · 未定位"}`;
      button.onclick = async event => {
        await openComponent({ ref: device.ref, deviceId: device.id, board_id: device.board }, event);
      };
      $("component-search-results").appendChild(button);
    }
  }

  function renderSupplyInputs() {
    const container = $("workflow-supply-inputs");
    container.replaceChildren();
    if (!workflow.workspace) return;
    const historical = historicalSnapshot();
    const model = historical ? currentSnapshot().extraction : api.effectiveExtraction(workflow.workspace);
    const graph = historical || !staleSnapshot() ? checkedSupplyGraph(overlay.data) : null;
    const details = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "已有输入配置";
    details.appendChild(summary);
    for (const block of model.blocks || []) {
      const previous = model.external_inputs?.find(entry => entry.block_id === block.id);
      if (!previous) continue;
      if (api.inputConfiguration(model, block.id, graph).upstream) continue;
      const row = document.createElement("p"); row.textContent = `${block.id} · ${block.input_net} 网络 · 采用 ${previous.nominal} V`;
      const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
      button.textContent = "查看配置"; button.dataset.inputBlock = block.id;
      button.onclick = () => openModule(block.id, null, false, true);
      details.append(row, button);
    }
    if (details.children.length > 1) container.appendChild(details);
  }

  const scopeLabels = { project: "项目工况", input: "模块输入", module: "模块工况", component: "器件参数", upstream: "上游阻塞", model: "模型待核对" };

  function closeModule() {
    workflow.moduleId = null; workflow.moduleRunId = null;
    workflow.conditionEditor = null; workflow.conditionNotice = "";
    $("module-diagnostic").classList.add("hidden");
    if (overlay.selectedLocation?.assessmentFocus) {
      clearLocationSelection();
      drawOverlay(overlay.hoverComp);
    }
  }

  function renderIssueGroups(issueMap) {
    const diagnosis = api.moduleDiagnostics(overlay.data, { ...currentSnapshot()?.results, _issues: Object.values(issueMap) });
    for (const target of [$("joint-issues"), $("report-issues")]) {
      target.replaceChildren();
      for (const group of diagnosis.groups) {
        const row = document.createElement("div"); row.className = "diagnostic-issue-group";
        row.dataset.diagnosticRoot = group.id;
        const rootId = group.root_block_ids.find(id => diagnosis.byBlock[id]) || group.affected_block_ids[0];
        const button = document.createElement("button"); button.type = "button"; button.className = "issue-link";
        button.dataset.issueBlock = rootId; button.dataset.issueScope = group.scope;
        button.textContent = `${scopeLabels[group.scope]} · ${issueText(group.root_issue)} · 影响 ${group.affected_block_ids.length} 个模块`;
        button.onclick = () => selectIssueBlock(rootId);
        row.appendChild(button);
        const details = document.createElement("details");
        details.open = group.affected_block_ids.includes(overlay.selectedIssueBlockId);
        const summary = document.createElement("summary"); summary.textContent = `受影响模块（${group.affected_block_ids.length}）`;
        details.appendChild(summary);
        const affected = document.createElement("div"); affected.className = "diagnostic-affected";
        for (const id of group.affected_block_ids) {
          const item = document.createElement("button"); item.type = "button"; item.className = "ghost";
          item.dataset.issueBlock = id;
          item.textContent = `${id} · ${diagnosis.byBlock[id].scope === "upstream" ? "受上游阻塞" : scopeLabels[diagnosis.byBlock[id].scope]}`;
          item.onclick = () => selectIssueBlock(id);
          affected.appendChild(item);
        }
        details.appendChild(affected); row.appendChild(details); target.appendChild(row);
      }
    }
    return diagnosis.groups.length;
  }

  const conditionFields = { temperature: [["tempMin", "温度下限 C"], ["tempMax", "温度上限 C"]],
    input: [["nominal", "输入标称电压 V"], ["tolerance", "输入容差比例"]],
    moduleLoad: [["load", "模块负载电流 A"]], load: [["load", "共用负载电流 A"]],
    resistors: [["rTol", "共用容差比例"], ["tcr", "共用温漂 ppm/C"], ["aging", "共用老化漂移比例"]] };
  const conditionTitles = { temperature: "分析温度", input: "输入电源", moduleLoad: "模块负载", load: "共用负载", resistors: "电阻共用规格" };

  function conditionValues(settings, type) {
    return Object.fromEntries(conditionFields[type].map(([key]) => [key,
      settings[key] === "" || settings[key] === null || settings[key] === undefined ? null : Number(settings[key])]));
  }

  function sourceLabel(source, values, legacy = "") {
    if (!source) return legacy ? "旧记录，待核对" : "待确认";
    if (source.kind === "proposal") return "试算假设";
    const label = { project: "项目资料", manual: "工程师指定", schematic: "原图", bom: "BOM", datasheet: "规格书" }[source.kind] || "待核对来源";
    return `${label} · ${api.conditionConfirmed(source, values) ? "已确认" : "待确认"}`;
  }

  function locateDrawingEvidence(location, label, key) {
    clearIssueSelection();
    clearSupplyOverlay();
    jumpToLocation(location.bbox ? { ...location, moduleFocus: { label, flashUntil: 0 } } : location, JSON.stringify(key));
    if (!location.bbox) document.querySelector(".overlay-canvas-wrapper").scrollIntoView({ block: "nearest" });
  }

  function locatePowerEntry(entry) {
    if (!overlay.imgPath || !validOverlayBox(entry?.bbox)) return;
    locateDrawingEvidence({ source_id: entry.source_id, bbox: entry.bbox }, entry.ref, ["power-entry", entry.id]);
  }

  function locateSupplyInput(model, stage) {
    const anchor = api.supplyInputAnchor(model, stage);
    if (anchor) locatePowerEntry({ ...anchor, ref: stage.input_net, id: `target:${stage.id}` });
  }

  function conditionInput(parent, key, label, { type = "number", value } = {}) {
    const row = document.createElement("label"); row.textContent = label;
    const field = document.createElement("input"); field.type = type; field.value = value ?? "";
    if (type === "number") field.step = "any"; else field.maxLength = 2000;
    field.dataset.analysisField = key; row.appendChild(field); parent.appendChild(row);
    return field;
  }

  function blockingConditionFields(form, tasks, includeBasis = false) {
    const collectors = [];
    const empty = (...fields) => fields.every(field => !field.value && !field.validity.badInput);
    for (const task of tasks) {
      const row = document.createElement("section"); row.className = "analysis-condition-row";
      row.dataset.blockingProjectCondition = task.key;
      const heading = document.createElement("strong"); heading.textContent = task.title; row.appendChild(heading);
      const fields = document.createElement("div"); fields.className = "grid"; row.appendChild(fields); form.appendChild(row);
      if (task.type === "powerEntry") {
        const entry = task.entry;
        row.dataset.analysisPowerEntry = entry.id;
        const basis = document.createElement("p"); basis.className = "muted";
        basis.textContent = `图上入口：${entry.ref} · ${entry.net} 对 ${entry.reference_net}`;
        row.insertBefore(basis, fields);
        const min = conditionInput(fields, `${task.key}.min`, "最低电压 V");
        const max = conditionInput(fields, `${task.key}.max`, "最高电压 V");
        const reference = conditionInput(fields, `${task.key}.reference`, "供电范围依据", { type: "text" });
        reference.dataset.powerEntryReference = entry.id;
        collectors.push(choices => {
          if (empty(min, max, reference)) return;
          const range = { min_v: min.valueAsNumber, max_v: max.valueAsNumber, reference: reference.value.trim() };
          if (!api.supplyRange(range) || !range.reference) throw new Error(`${entry.ref}：请填写有效的电压上下限和依据，或三项都留空。`);
          choices.powerEntries[entry.id] = range;
        });
      } else if (task.type === "temperature") {
        const lo = conditionInput(fields, "tempMin", "温度下限 °C", { value: task.values.tempMin });
        const hi = conditionInput(fields, "tempMax", "温度上限 °C", { value: task.values.tempMax });
        const reference = includeBasis && conditionInput(fields, "temperature.reference", "项目温度依据", { type: "text" });
        collectors.push(choices => {
          if (empty(lo, hi) && !reference?.value) return;
          if (includeBasis && !reference.value.trim()) throw new Error("请填写工作温度范围及依据，或留空。");
          choices.conditions.temperature = { values: { tempMin: lo.valueAsNumber, tempMax: hi.valueAsNumber },
            source: { kind: "manual", verified: true, reference: reference ? reference.value.trim() : "工程师指定项目工况" } };
        });
      } else {
        const id = task.block_ids[0];
        const load = conditionInput(fields, `load.${id}`, "实际负载电流 A");
        const reference = includeBasis && conditionInput(fields, `load.${id}.reference`, "实际负载依据", { type: "text" });
        collectors.push(choices => {
          if (empty(load) && !reference?.value) return;
          if (includeBasis && !reference.value.trim()) throw new Error("请填写实际负载电流及依据，或留空。");
          choices.loads[id] = { value: load.valueAsNumber, source: { kind: "manual", verified: true,
            reference: reference ? reference.value.trim() : "工程师指定项目工况" } };
        });
      }
    }
    return () => {
      const choices = { powerEntries: {}, conditions: {}, loads: {} };
      for (const collect of collectors) collect(choices);
      return choices;
    };
  }

  const routeLabels = { model: "软件暂不会算这段", wiring: "图纸或接线待核对", condition: "缺实际工况", input_limit: "输入工作范围",
    spec: "缺适用规格", upstream: "等待上游", inspect: "需核对诊断", risk: "已发现风险" };
  const routeMessage = text => { $("calculation-route-message").textContent = text; };
  const narrowRoute = () => window.matchMedia("(max-width: 900px)").matches;
  const routeOpen = () => !$("calculation-route-panel").hidden;
  const routeHasDrafts = () => Boolean(routeView?.drafts.size);

  function updateRouteDock() {
    const surface = $("schematic-and-route");
    const compare = Boolean(previousSnapshot() && comparableSnapshot());
    const below = compare || narrowRoute();
    surface.classList.toggle("route-open", routeOpen());
    surface.classList.toggle("route-below", below);
    surface.classList.toggle("route-compare", compare);
    $("calculation-route-splitter").hidden = !routeOpen();
    $("calculation-route-splitter").setAttribute("aria-orientation", below ? "horizontal" : "vertical");
    $("btn-calculation-route").setAttribute("aria-expanded", String(routeOpen()));
    $("btn-calculation-route").textContent = routeOpen() ? "收起计算路线" : compare ? "查看路线差异" : "查看计算路线";
    $("calculation-route-title").textContent = compare ? "计算路线差异" : "计算路线";
    $("calculation-route-analyze").hidden = compare || historicalSnapshot();
    $("calculation-route-discard").hidden = compare || !routeHasDrafts();
  }

  function discardRouteInput() {
    routeView.drafts.clear();
    routeMessage("");
    renderCalculationRoute(true);
  }

  function routeReadyToAnalyze() {
    if (!routeHasDrafts() && !routeView?.saving) return true;
    const note = "计算路线中有未保存的输入。请先保存，或选择「放弃未保存输入」。";
    if (routeOpen()) routeMessage(note); else error(new Error(note));
    return false;
  }

  function closeCalculationRoute() {
    if (routeView?.saving) return false;
    $("calculation-route-panel").hidden = true;
    routeComparisonFocus = null;
    updateRouteDock();
    drawComparison();
    return true;
  }

  async function openCalculationRoute() {
    if (routeOpen()) { closeCalculationRoute(); return; }
    const file = workflow.file;
    if (!file || workflow.busy || !await savePanel() || workflow.file !== file) return;
    if (routeView?.file !== file) routeView = { file, target: "", node: "", drafts: new Map(), inspected: new Map() };
    routeMessage("");
    $("calculation-route-panel").hidden = false;
    overlay.detailsVisible = false;
    updateOverlayPanels();
    updateRouteDock();
    renderCalculationRoute(true);
  }

  function selectRouteNode(id, { locate = false } = {}) {
    if (!routeView?.route?.nodes.has(id) || routeView.saving) return;
    routeView.node = id;
    for (const button of $("calculation-route-panel").querySelectorAll("[data-route-node]"))
      button.setAttribute("aria-pressed", String(button.dataset.routeNode === id));
    const button = [...$("calculation-route-graph").querySelectorAll("[data-route-node]")].find(item => item.dataset.routeNode === id);
    if (button) {
      const viewport = $("calculation-route-graph");
      if (button.offsetLeft < viewport.scrollLeft) viewport.scrollLeft = button.offsetLeft;
      else if (button.offsetLeft + button.offsetWidth > viewport.scrollLeft + viewport.clientWidth)
        viewport.scrollLeft = button.offsetLeft + button.offsetWidth - viewport.clientWidth;
      if (button.offsetTop < viewport.scrollTop) viewport.scrollTop = button.offsetTop;
      else if (button.offsetTop + button.offsetHeight > viewport.scrollTop + viewport.clientHeight)
        viewport.scrollTop = button.offsetTop + button.offsetHeight - viewport.clientHeight;
    }
    routeMessage("");
    const route = routeView.route, node = route.nodes.get(id);
    renderRouteDetail(route, node);
    if (locate && route.pair) locateRouteNode(route, node);
  }

  function renderCalculationRoute(force = false) {
    const view = routeView;
    updateRouteDock();
    if (!routeOpen() || view?.file !== workflow.file || !workflow.workspace || view.saving) return;
    const saved = currentSnapshot(), current = currentConditionAssessment();
    const historical = historicalSnapshot(saved);
    const prev = comparableSnapshot() && previousSnapshot();
    const snapshot = prev ? saved : current || (historical ? saved : null);
    const settings = prev || historical ? snapshot.settings : settingsFromForm();
    const stamp = JSON.stringify([workflow.workspace.revision, snapshot?.id, prev?.id, historical, settings, preparing()]);
    if (!force && view.stamp === stamp) return;
    view.stamp = stamp;
    const model = snapshot?.extraction || api.effectiveExtraction(workflow.workspace);
    const make = (model, run, params, canEdit) => CalculationRoute.workbenchGraph(
      CalculationRoute.build(workflow.workspace, model, run, view.target, canEdit, params.mode), workflow.workspace, params);
    let route = make(model, snapshot, settings, !prev && Boolean(current) && !preparing());
    if (prev) route = CalculationRoute.compareRoutes(make(prev.extraction, prev, prev.settings, false), route);
    view.route = route;
    if (!route.goal) view.target = "";
    if (!route.nodes.has(view.node)) view.node = (route.goal?.port === "input" && route.focus) ||
      route.first[0]?.id || route.focus || route.roots[0] || "";
    const select = $("calculation-route-target");
    select.replaceChildren(new Option("整板总览", ""));
    const points = document.createElement("optgroup"); points.label = "原图测试点";
    const ports = document.createElement("optgroup"); ports.label = "模块输入与输出";
    for (const goal of route.goals) (goal.point ? points : ports).append(new Option(goal.label, goal.id));
    for (const group of [points, ports]) if (group.children.length) select.append(group);
    select.value = view.target;
    $("calculation-route-summary").textContent = [
      prev ? `${recordLabel(prev)} → ${recordLabel(saved)} · 两轮只读` : historical ? "历史只读" : snapshot === assessmentPreview() && snapshot ? "本轮预览" : snapshot ? "本轮诊断"
        : saved || waitingForConditions() ? "待重新分析 · 只显示可核对的图纸结构" : "尚未分析 · 只显示图纸结构",
      prev ? `${route.changed} 个节点状态或输入变化` : route.first.length ? `${route.first.length} 个首要卡点`
        : snapshot ? "本轮未报告此范围的卡点" : "卡点待本轮分析确认",
    ].join(" · ");
    $("calculation-route-legend").textContent = prev ? "按两轮各自保存的证据对比，不显示当前未重算的输入。"
      : "蓝框是所选路线，琥珀色是卡点。亮色箭头表示对应依赖可用；虚线表示待用或仅有图上连线。";
    renderRouteBlockers(route);
    const inputs = $("calculation-route-inputs");
    inputs.replaceChildren();
    inputs.hidden = Boolean(prev);
    if (!prev) for (const node of route.nodes.values()) {
      if (!node.voltage || node.inputFrom || node.voltage.readonly || route.goal && !route.path.has(node.id)) continue;
      const button = document.createElement("button");
      button.type = "button"; button.className = "ghost"; button.dataset.routeNode = node.id;
      button.textContent = node.label; button.title = node.display;
      button.setAttribute("aria-pressed", String(view.node === node.id));
      button.onclick = () => selectRouteNode(node.id);
      inputs.append(button);
    }
    if (!inputs.children.length) inputs.hidden = true;
    renderRouteGraph(route);
    renderRouteDetail(route, route.nodes.get(view.node));
  }

  function routeIssueText(node, issue) {
    if (issue.kind === "model" && !node.supported && node.stage?.input_net && node.stage.output_net) {
      return `软件暂不能从 ${node.stage.input_net} 推出 ${node.stage.output_net} 的电压范围。只填这一段之前的电压也无法继续。`;
    }
    return `${routeLabels[issue.kind]}：${issue.message}`;
  }

  function renderRouteBlockers(route) {
    const list = $("calculation-route-blockers");
    list.replaceChildren();
    list.hidden = Boolean(route.pair || !route.first.length);
    if (list.hidden) return;
    const heading = document.createElement("h3");
    heading.textContent = route.goal ? "当前目标的首要卡点" : "各支路的首要卡点";
    const items = document.createElement("ul");
    for (const node of route.first) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button"; button.className = "ghost"; button.dataset.routeNode = node.id;
      button.textContent = node.label;
      button.setAttribute("aria-pressed", String(routeView.node === node.id));
      button.onclick = () => selectRouteNode(node.id);
      const issue = node.concerns.find(item => ["wiring", "input_limit"].includes(item.kind)) ||
        node.concerns.find(item => item.kind !== "risk") || node.concerns[0];
      row.append(button, ` ${routeIssueText(node, issue)}`);
      items.append(row);
    }
    list.append(heading, items);
  }

  function renderRouteGraph(route) {
    const viewport = $("calculation-route-graph");
    viewport.replaceChildren();
    if (!route.nodes.size) { viewport.textContent = "档案未记录可定位的供电路径。"; return; }
    const width = 168, height = route.pair ? 83 : 88, column = 212, row = height + 18, padding = 12;
    const scroll = [viewport.scrollLeft, viewport.scrollTop];
    const ordered = [], stack = route.roots.map(id => ({ id, depth: 0 })).reverse();
    let rows = 0, depthMax = 0;
    const extra = new Map();
    for (const edge of route.extra) {
      if (!extra.has(edge.to)) extra.set(edge.to, []);
      extra.get(edge.to).push(edge.id);
    }
    const lanes = new Map();
    while (stack.length) {
      const step = stack.pop();
      const children = route.children.get(step.id);
      ordered.push(step);
      depthMax = Math.max(depthMax, step.depth);
      if (!children.length) step.row = rows++;
      const prereqs = extra.get(step.id) || [];
      if (prereqs.length) {
        lanes.set(step.id, prereqs.map(id => ({ id, row: rows++, depth: Math.max(0, step.depth - 1) })));
        if (step.depth === 0) step.depth = 1;
        depthMax = Math.max(depthMax, step.depth);
      }
      for (let i = children.length - 1; i >= 0; i--) stack.push({ id: children[i].id, depth: step.depth + 1 });
    }
    const positions = new Map(ordered.map(step => [step.id, step]));
    for (const step of [...ordered].reverse()) {
      const children = route.children.get(step.id);
      if (children.length) step.row = (positions.get(children[0].id).row + positions.get(children.at(-1).id).row) / 2;
      step.x = step.depth * column + padding; step.y = step.row * row + padding;
    }
    for (const entries of lanes.values()) for (const step of entries) {
      step.x = step.depth * column + padding; step.y = step.row * row + padding;
      positions.set(step.id, step); ordered.push(step);
    }
    const canvas = document.createElement("div"); canvas.className = "calculation-route-canvas";
    const canvasWidth = depthMax * column + width + 2 * padding;
    const canvasHeight = (rows - 1) * row + height + 2 * padding;
    canvas.style.width = `${canvasWidth}px`; canvas.style.height = `${canvasHeight}px`;
    const graphic = name => document.createElementNS("http://www.w3.org/2000/svg", name);
    const wires = graphic("svg");
    wires.setAttribute("width", canvasWidth); wires.setAttribute("height", canvasHeight);
    wires.setAttribute("aria-hidden", "true");
    for (const { id, to, ready, priorOnly } of [...route.parents.values(), ...route.extra, ...(route.priorEdges || [])]) {
      const from = positions.get(id), end = positions.get(to);
      if (!from || !end) continue;
      const x = from.x + width, y = from.y + height / 2, mid = (x + end.x) / 2, ey = end.y + height / 2;
      const wire = graphic("path");
      const forward = end.x > x;
      wire.setAttribute("d", forward ? `M${x} ${y}H${mid}V${ey}H${end.x - 3}m-5 -3 5 3 -5 3`
        : `M${x} ${y}H${Math.max(x, end.x + width) + 10}V${ey}H${end.x + width + 3}m5 -3 -5 3 5 3`);
      wire.setAttribute("class", `calculation-route-wire ${ready ? "usable" : "waiting"}${route.path.has(to) ? " active" : ""}${priorOnly ? " prior-only" : ""}`);
      wire.dataset.from = id; wire.dataset.to = to;
      wires.append(wire);
    }
    canvas.append(wires);
    const first = new Set(route.first.map(node => node.id));
    for (const { id, x, y } of ordered) {
      const node = route.nodes.get(id);
      const button = document.createElement("button");
      button.type = "button"; button.className = "calculation-route-node";
      button.dataset.routeNode = id;
      button.dataset.routePath = String(route.path.has(id));
      button.dataset.routeBlocking = String(node.blocking);
      button.dataset.routeFirst = String(first.has(id));
      button.dataset.tone = node.tone || "waiting";
      button.setAttribute("aria-pressed", String(routeView.node === id));
      Object.assign(button.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` });
      const label = document.createElement("strong"); label.textContent = node.label;
      const status = document.createElement("small");
      const kind = routeLabels[node.concerns[0]?.kind];
      const blocker = !route.pair && (first.has(id) ? "首要卡点" : node.blocking ? "卡点" : "");
      status.textContent = route.pair ? node.change : node.display || (node.blockedBy ? kind ? `等待前级 · ${kind}` : "等待前级"
        : kind || (node.type === "entry" ? node.location.range ? "已有供电依据" : "图上入口 · 范围未记录"
          : node.hasResult ? node.localInput ? "已有局部结果" : "已有电压结果"
            : node.localInput ? "有局部输入依据" : node.supported ? "模型已有" : "所选端点"));
      button.title = [node.label, blocker, status.textContent].filter(Boolean).join(" · ");
      button.append(label);
      if (blocker) {
        const badge = document.createElement("span");
        badge.className = "calculation-route-blocker"; badge.textContent = blocker;
        button.append(badge);
      }
      button.append(status);
      button.onclick = () => selectRouteNode(id, { locate: true });
      canvas.append(button);
    }
    viewport.append(canvas);
    const selected = routeView.graphSelected !== routeView.node && positions.get(routeView.node);
    routeView.graphSelected = routeView.node;
    if (selected) {
      viewport.scrollLeft = Math.max(0, selected.x + width + padding - viewport.clientWidth);
      viewport.scrollTop = Math.max(0, selected.y + height + padding - viewport.clientHeight);
    } else [viewport.scrollLeft, viewport.scrollTop] = scroll;
  }

  function routeSpecFields(form, specs) {
    const rows = specs.filter(spec => spec.quick).slice(0, 20).map(spec => {
      const section = document.createElement("section"); section.className = "calculation-route-spec";
      const heading = document.createElement("strong"); heading.textContent = `${spec.component_ref}（${spec.part}）· ${spec.label}`;
      const description = document.createElement("p"); description.className = "muted";
      const { temp_min, temp_max, input_min_v, input_max_v, load_a } = spec.conditions;
      description.textContent = [
        `本轮 ${temp_min}～${temp_max} °C`,
        Number.isFinite(input_min_v) && Number.isFinite(input_max_v) ? `输入 ${input_min_v}～${input_max_v} V` : "",
        Number.isFinite(load_a) ? `负载 ${load_a} A` : "",
      ].filter(Boolean).join(" · ");
      section.append(heading, description);
      const value = conditionInput(section, `spec.${spec.key}`, `数值${spec.unit ? `（${spec.unit}）` : ""}`, { value: spec.value });
      if (spec.unit === "比例") value.placeholder = "例如 1% 填 0.01";
      const original = value.value;
      const reference = conditionInput(section, `spec.${spec.key}.reference`, "资料和引用位置", { type: "text" });
      const label = document.createElement("label"), confirm = document.createElement("input"); confirm.type = "checkbox";
      label.append(confirm, "已核对型号，并确认这是覆盖上述工况的保证规格（非典型值）");
      section.append(label); form.append(section);
      return () => value.value === original && !value.validity.badInput && !reference.value.trim() && !confirm.checked ? null
        : { issue_index: spec.issue_index, device_id: spec.device_id, key: spec.key, value: value.valueAsNumber,
          reference: reference.value.trim(), guaranteed: confirm.checked };
    });
    return () => rows.map(collect => collect()).filter(Boolean);
  }

  function routeVoltageFields(form, voltage) {
    if (!voltage) return () => null;
    form.dataset.routeVoltage = voltage.id;
    const fields = document.createElement("div"); fields.className = "grid"; form.append(fields);
    const min = conditionInput(fields, "routeVoltage.min", "最低电压 V", { value: voltage.range?.min_v });
    const max = conditionInput(fields, "routeVoltage.max", "最高电压 V", { value: voltage.range?.max_v });
    const reference = conditionInput(form, "routeVoltage.reference", "依据及覆盖工况（选填）",
      { type: "text", value: voltage.range?.source?.kind !== "proposal" ? voltage.range?.source?.reference : "" });
    reference.placeholder = "仅填写确认覆盖本轮工况的资料；不填时按用户给定值试算";
    return () => {
      if ([min, max, reference].every(field => !field.value && !field.validity.badInput)) return { id: voltage.id, range: null };
      return { id: voltage.id, range: { min_v: min.valueAsNumber, max_v: max.valueAsNumber, reference: reference.value.trim() } };
    };
  }

  function routeLocation(route, node) {
    if (!node) return null;
    if (node.inputFrom && validOverlayBox(node.voltage?.location?.bbox)) return node.voltage.location;
    if (validOverlayBox(node.location?.bbox)) return node.location;
    if (!node.stage || node.type === "output") return null;
    return blockIssueLocations(node.stage, route.model)[0] || api.supplyInputAnchor(route.model, node.stage);
  }

  function locateRouteNode(route, node) {
    if (!overlay.imgPath) return;
    if (!route.pair) {
      const location = routeLocation(route, node);
      if (location) locateDrawingEvidence(location, node.label, ["route", node.id]);
      return;
    }
    const { before, after } = route.pair;
    const left = routeLocation(before, before.nodes.get(node.id));
    const right = routeLocation(after, after.nodes.get(node.id));
    const location = right || left;
    if (!location) return;
    const samePage = !right || right.source_id === left?.source_id;
    routeComparisonFocus = left && samePage ? { id: before.snapshot.id, location: {
      ...left, moduleFocus: { label: node.label, flashUntil: 0 },
    } } : null;
    clearIssueSelection();
    clearSupplyOverlay();
    if (!right) clearLocationSelection();
    jumpToLocation(right ? { ...right, moduleFocus: { label: node.label, flashUntil: 0 } }
      : { source_id: location.source_id }, right ? JSON.stringify(["route-comparison", node.id]) : null);
    drawComparison();
    if (!left || !right || !samePage)
      routeMessage(`仅${right ? "右" : "左"}侧有本页定位依据，另一侧不高亮。`);
  }

  function renderRouteDetail(route, node) {
    const panel = $("calculation-route-detail");
    panel.replaceChildren();
    const heading = document.createElement("h3"); heading.textContent = "这一关 · 下一步"; panel.append(heading);
    const note = (text, className = "") => {
      const line = document.createElement("p"); line.className = className; line.textContent = text; panel.append(line);
    };
    const action = (label, callback) => {
      const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
      button.textContent = label; button.onclick = callback; panel.append(button);
    };
    if (!node) {
      for (const issue of route.global) note(issue.reason);
      if (!route.global.length) note("尚未形成可用于展示的供电路径。");
      return;
    }
    const title = document.createElement("strong"); title.textContent = node.label; panel.append(title);
    if (route.pair) {
      for (const [label, state] of [["旧轮", node.before], ["新轮", node.after]]) {
        note(`${label}：${state?.status || "未记录"}`);
        if (state?.inputCheck) note(`${label} · ${state.inputCheck.message}`, "muted");
        if (state?.idealPass?.selected) note(`${label}：${state.idealPass.enabled ? "已选理想直通试算" : "正式模式未采用理想直通"}`, "muted");
        if (node.inputFrom && state?.range) note(`该模块单独给定：${state.range.min_v}～${state.range.max_v} V`, "muted");
        if (state?.range?.source?.reference && state.range.source.kind !== "proposal") note(state.range.source.reference, "muted");
        for (const [tp, minimum, maximum, , kind] of state?.outputs || [])
          note(`${tp}：${minimum}～${maximum} V · ${kind}`, "muted");
        for (const detail of state?.issues || []) note(detail.message, "muted");
      }
      if (routeLocation(route.pair.before, route.pair.before.nodes.get(node.id)) ||
          routeLocation(route.pair.after, route.pair.after.nodes.get(node.id))) action("在两轮图上定位", () => locateRouteNode(route, node));
      return;
    }
    if (node.signal && !node.label.includes(node.signal)) note(`相关网络：${node.signal}`, "muted");
    if (node.type === "output") {
      note(node.display);
      const producer = route.nodes.get(node.producer);
      action(`查看上游：${producer.label}`, () => selectRouteNode(producer.id));
      if (node.idealPass) renderIdealPassChoice(route, node, panel);
    }
    const voltage = node.voltage;
    if (voltage) {
      if (node.inputFrom) {
        const output = route.nodes.get(node.inputFrom);
        note(`上游供电：${output.label}。共用电压在上游输出查看；这里的单独给定只用于这个模块。`, "muted");
        action("查看共用输出", () => selectRouteNode(output.id));
      } else {
        note(`只填这个位置：${voltage.point}。`, "calculation-route-first");
        note(voltage.feeds.length ? "只用于图上明确的对应模块。没有依据也可保存和试算，不能作为有据分析的供电条件。"
          : "只登记这个输入，不自动传过尚未支持或已明确连接的电路，也不代表软件算出它。", "muted");
      }
    }
    if (route.first.some(item => item.id === node.id)) note("当前路线首要卡点", "calculation-route-first");
    if (node.blockedBy) note(`从板卡入口计算时，先卡在 ${route.nodes.get(node.blockedBy).label}。`, "calculation-route-first");
    renderPowerInputCheck(panel, node.inputCheck || (route.goal?.port === "input" && node.id === route.focus
      ? route.nodes.get(`stage:${route.goal.stage.id}`)?.inputCheck : null));
    for (const issue of node.concerns) if (issue.kind !== "input_limit") note(routeIssueText(node, issue));
    if (!node.concerns.length && node.type !== "output") note(node.hasResult ? "本轮已有电压结果。"
      : node.type === "entry" ? "接线来自原图。只在下游可计算且确实缺这个入口范围时才请求。"
        : "未报告这个环节的独立卡点，不等于已经评估通过。", "muted");
    if (voltage?.range) note(node.inputFrom ? `单独给定：${node.inputDisplay}` : node.display);
    if (node.type === "stage" && node.localInput?.skipped.length)
      note(`${node.localInput.skipped.join("、")}仍未评估；本轮可单独使用给定的模块输入。`, "muted");

    const { affected, next } = CalculationRoute.impact(route, node);
    const labels = nodes => [...new Set(nodes.map(item => item.label))];
    const brief = items => items.slice(0, 4).join("、") + (items.length > 4 ? `等 ${items.length} 处` : "");
    if (node.blocking) {
      const onPath = route.goal && route.path.has(node.id);
      const steps = onPath ? affected.filter(item => route.path.has(item.id)) : affected;
      const pending = onPath ? next.filter(item => route.path.has(item.id)) : next;
      const side = onPath ? next.filter(item => !route.path.has(item.id)) : [];
      if (steps.length) note(`解除本步且资料齐备后，可推进至：${brief(labels(steps))}。`);
      else if (node.signal) note(`解除本步后，可重新检查 ${node.signal}。`);
      if (pending.length) note(`${onPath ? "当前目标还需处理" : "之后仍有独立卡点"}：${brief(labels(pending))}。`, "muted");
      if (side.length) note(`旁支另有卡点（不阻断当前目标）：${brief(labels(side))}。`, "muted");
    }
    if (overlay.imgPath && routeLocation(route, node)) action("定位原图", () => locateRouteNode(route, node));
    for (const { id } of route.children.get(node.id) || []) {
      const next = route.nodes.get(id);
      if (next.type === "output") action(`查看输出 ${next.signal}`, () => selectRouteNode(id));
      else if (next.voltage && !next.voltage.readonly) action(next.inputFrom ? `查看 ${next.label}（可单独给定输入）`
        : `查看 ${next.label}`, () => selectRouteNode(id));
    }
    const canEdit = route.editable && !node.blockedBy && node.type === "prerequisite";
    const canSetVoltage = voltage && !voltage.readonly && !historicalSnapshot() && !workflow.busy && !preparing();
    const specs = canEdit ? node.specs : [];
    const spec = specs[0];
    if (spec) {
      note("优先使用原图或适用的资料；手头已有规格时可直接录入，不必附 PDF。", "muted");
      action("只查这项资料", () => { if (closeCalculationRoute()) void requestResearch(true, true, spec); });
      const device = api.components(workflow.workspace).find(item => item.id === spec.device_id);
      if (device) action("附本地 PDF", () => { if (closeCalculationRoute()) void showLocalDatasheet(device); });
    }
    const form = document.createElement("form");
    const readConditions = blockingConditionFields(form, canEdit ? node.conditions : [], true);
    const localVoltage = canSetVoltage && node.inputFrom ? document.createElement("details") : null;
    if (localVoltage) {
      localVoltage.className = "calculation-route-local";
      localVoltage.open = Boolean(voltage.range || routeView.drafts.has(node.id));
      const title = document.createElement("summary"); title.textContent = "为此模块单独给定输入（选填）";
      const point = document.createElement("p"); point.textContent = `只填这个位置：${voltage.point}。不回填上游，也不传给旁支。`;
      localVoltage.append(title, point);
      form.append(localVoltage);
    }
    const readVoltage = routeVoltageFields(localVoltage || form, canSetVoltage ? voltage : null);
    const quick = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "手头有适用规格，直接录入";
    quick.append(summary);
    const readSpecs = routeSpecFields(quick, specs);
    if (quick.children.length > 1) form.append(quick);
    else if (spec) note("快速录入需要明确的器件型号和本轮适用工况；缺乏依据时可留空。", "muted");
    if (!form.children.length) return;
    const save = document.createElement("button");
    save.type = "submit"; save.textContent = "保存输入（不计算）";
    save.dataset.routeSave = ""; save.disabled = !routeView.drafts.has(node.id);
    form.append(save); panel.append(form);
    const view = routeView, revision = workflow.workspace.revision;
    const fields = [...form.querySelectorAll("input")];
    const values = () => fields.map(field => field.type === "checkbox" ? field.checked : field.value);
    const draft = view.drafts.get(node.id);
    const initial = values();
    if (draft && fields.length === draft.length) fields.forEach((field, index) => {
      if (field.type === "checkbox") field.checked = draft[index];
      else field.value = draft[index];
    });
    form.oninput = () => {
      const entered = values();
      if (api.sameData(initial, entered) && !fields.some(field => field.validity.badInput)) view.drafts.delete(node.id);
      else view.drafts.set(node.id, entered);
      save.disabled = view.saving || !view.drafts.has(node.id);
      $("calculation-route-discard").hidden = !routeHasDrafts();
      routeMessage("");
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!view.drafts.has(node.id) || view.saving || !form.reportValidity()) return;
      try {
        if (workflow.file !== view.file || workflow.workspace.revision !== revision || historicalSnapshot() || previousSnapshot() ||
            !canSetVoltage && currentConditionAssessment() !== route.snapshot || preparing())
          throw new Error("资料或输入已变化，请放弃这次输入后重新查看当前卡点。");
        const choices = readConditions(), items = readSpecs(), input = readVoltage();
        if (items.length) choices.routeParameters = { run_id: route.snapshot.id, items };
        if (input) choices.routeVoltage = input;
        if (!Object.values(choices).some(group => Object.keys(group).length)) {
          view.drafts.delete(node.id); renderCalculationRoute(true);
          return;
        }
        view.saving = true; save.disabled = true;
        $("calculation-route-discard").disabled = true;
        const updated = await window.wcca.saveWorkspace(view.file, revision, [], choices);
        if (routeView !== view || workflow.file !== view.file) return;
        if (workflow.workspace.revision <= updated.revision) workflow.workspace = updated;
        for (const [type, condition] of Object.entries(choices.conditions)) applyConditionValues(type, condition.values);
        view.drafts.delete(node.id);
        view.saving = false;
        routeMessage("输入已保存。节点位置不变，结果要等你显式开始分析。");
        applyDraft(); renderResearch(); renderCalculationRoute(true);
      } catch (failure) { routeMessage(failure.message); }
      finally {
        view.saving = false; save.disabled = !view.drafts.has(node.id);
        $("calculation-route-discard").disabled = false;
      }
    };
  }

  function renderIdealPassChoice(route, node, panel) {
    const ideal = node.idealPass;
    const group = document.createElement("div"); group.className = "calculation-route-local";
    const description = document.createElement("p");
    description.textContent = `仅用于已确认供电及回流通路持续导通${ideal.forward ? "、串联二极管保持正向导通" : ""}的稳态范围。${ideal.ignored}。不作为最坏情况或验证通过的结果。`;
    const label = document.createElement("label"); label.className = "condition-confirmation";
    const choice = document.createElement("input"); choice.type = "checkbox"; choice.checked = ideal.selected;
    choice.dataset.idealPass = node.stage.id;
    choice.disabled = historicalSnapshot() || workflow.busy || preparing();
    label.append(choice, "按上述条件启用理想直通试算");
    group.append(description, label);
    if ((route.snapshot?.settings.mode || settingsFromForm().mode) === "strict") {
      const note = document.createElement("p");
      note.textContent = "正式分析不采用该选项；在自动评估或方案试算中才会使用。";
      group.append(note);
    }
    for (const assumption of ideal.output?.assumptions || []) {
      const note = document.createElement("p"); note.className = "muted"; note.textContent = assumption; group.append(note);
    }
    panel.append(group);
    const view = routeView, revision = workflow.workspace.revision;
    choice.onchange = async () => {
      if (view.route !== route || view.saving || workflow.busy || preparing() || historicalSnapshot() || previousSnapshot()) {
        choice.checked = ideal.selected;
        return;
      }
      view.saving = true; choice.disabled = true;
      try {
        const updated = await window.wcca.saveWorkspace(view.file, revision, [], {
          idealPassThrough: { id: node.stage.id, enabled: choice.checked },
        });
        if (routeView !== view || workflow.file !== view.file) return;
        if (workflow.workspace.revision <= updated.revision) workflow.workspace = updated;
        view.saving = false;
        routeMessage("选择已保存，尚未计算。请在需要时手动分析。");
        applyDraft();
      } catch (failure) {
        choice.checked = ideal.selected;
        routeMessage(failure.message);
      } finally {
        view.saving = false; choice.disabled = false;
      }
    };
  }

  async function openBlockingConditions(key = null) {
    const file = workflow.file;
    const dialog = $("analysis-conditions-dialog");
    if (dialog.open || workflow.busy || workflow.automatic?.phase === "running" ||
        !await savePanel() || workflow.file !== file) return;
    const tasks = api.blockingProjectConditions(currentConditionAssessment()).filter(task => !key || task.key === key);
    if (!tasks.length) { error(new Error("当前没有需要填写的项目条件，分析结果或输入可能已变化。")); return; }
    const revision = workflow.workspace.revision;
    const resume = Boolean(assessmentPreview());
    const form = $("analysis-conditions-form");
    form.replaceChildren();
    const text = document.createElement("p"); text.className = "muted";
    text.textContent = "只列出本轮确实缺少的实际工况。没有数据可留空，按现有资料出结果。";
    form.appendChild(text);
    const readChoices = blockingConditionFields(form, tasks);
    const warning = document.createElement("p");
    warning.id = "analysis-conditions-error"; warning.className = "issue-warning"; warning.setAttribute("role", "alert");
    const actions = document.createElement("div"); actions.className = "row";
    const save = document.createElement("button"); save.type = "submit"; save.dataset.analysisApply = "";
    save.textContent = resume ? "保存并继续" : "保存条件";
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "ghost";
    cancel.textContent = "稍后填写";
    const close = () => { if (!save.disabled) { workflow.projectEditing = false; dialog.close(); } };
    cancel.onclick = $("analysis-conditions-close").onclick = close;
    dialog.oncancel = event => { event.preventDefault(); close(); };
    actions.append(save, cancel); form.append(warning, actions);
    for (const input of form.querySelectorAll("input")) input.oninput = () => { workflow.projectEditing = true; warning.textContent = ""; };
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled || !form.reportValidity()) return;
      try {
        if (workflow.file !== file || workflow.workspace.revision !== revision || !currentConditionAssessment())
          throw new Error("输入或结果已变化，请关闭后重新打开项目条件。");
        const choices = readChoices();
        save.disabled = true;
        const updated = await window.wcca.saveWorkspace(file, revision, [], choices);
        if (workflow.file !== file) return;
        workflow.workspace = updated;
        for (const [type, condition] of Object.entries(choices.conditions)) applyConditionValues(type, condition.values);
        workflow.projectEditing = false; dialog.close();
        if (updated.revision !== revision) workflow.conditionNotice = "分析条件已保存，待重算";
        applyDraft(); renderResearch();
        if (resume && updated.revision !== revision) await startAssessment({ resume: true });
      } catch (failure) { warning.textContent = failure.message; }
      finally { save.disabled = false; }
    };
    dialog.showModal();
    if (tasks[0].entry) locatePowerEntry(tasks[0].entry);
    form.querySelector("input")?.focus({ preventScroll: true });
  }

  function renderConditionOverview() {
    const container = $("condition-overview");
    if (!workflow.workspace) { container.replaceChildren(); delete container.dataset.view; return; }
    const historical = historicalSnapshot();
    const snapshot = currentSnapshot();
    const settings = historical ? snapshot.settings : settingsFromForm();
    $("btn-module-conditions").disabled = workflow.busy;
    for (const [type, id] of [["temperature", "temperature-source-status"], ["resistors", "resistor-source-status"], ["load", "load-source-status"]]) {
      const values = conditionValues(settings, type);
      $(id).textContent = sourceLabel(settings.conditionSources?.[type], values, settings.reference);
    }
    $("legacy-condition-note").hidden = !settings.reference;
    $("legacy-condition-note-text").textContent = settings.reference || "";
    const job = workflow.workspace.enrichment?.job;
    const lookupState = researchState();
    const phase = workflow.automatic?.phase;
    const showConditions = !historical && settings.mode === "automatic";
    const model = historical ? null : api.effectiveExtraction(workflow.workspace);
    const trial = showConditions && api.assessmentTrial(workflow.workspace, settings, model);
    const supply = model ? api.projectSupply(model) : null;
    const required = !historical ? api.blockingProjectConditions(currentConditionAssessment()) : [];
    const conditions = [];
    if (showConditions) {
      const { tempMin, tempMax } = trial?.temperature?.values || settings;
      if (tempMin !== "" && tempMax !== "") {
        const label = trial?.temperature ? "（试算）" : api.conditionConfirmed(settings.conditionSources.temperature,
          { tempMin: Number(tempMin), tempMax: Number(tempMax) }) ? "" : "（待确认）";
        conditions.push(`${tempMin}～${tempMax} °C${label}`);
      }
      const inputs = [...new Set([...(trial?.inputs || []), ...(model.external_inputs || []).filter(input =>
        api.conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }))]
        .map(input => `${input.nominal} V ±${Number((input.tolerance * 100).toPrecision(8))}%${input.source.kind === "proposal" ? "（试算）" : ""}`))];
      if (inputs.length) conditions.push(`输入 ${inputs.slice(0, 2).join("、")}${inputs.length > 2 ? " 等" : ""}`);
    }
    const needsConnection = !historical && (overlay.data?.connections || []).some(link => link.status === "pending");
    const running = !historical && (workflow.busy || phase === "running");
    const lookingUp = !historical && lookupState === "queued";
    const inProgress = running || !historical && preparing();
    const lookupProgress = lookingUp ? taskProgress(state.latestStatus, job.id) : null;
    const activity = lookingUp ? taskProgressText(lookupProgress) : "";
    const canReport = !$("btn-generate-report").disabled;
    const stale = !historical && staleSnapshot(snapshot);
    const outcome = snapshot && (historical || !inProgress && !stale && !waitingForConditions());
    const trackedSupply = model && (Array.isArray(model.power_entries) || Boolean(model.drawing_structure?.stages?.length));
    markStep(historical || outcome ? "result" : "analysis");
    let stage = "analysis", title = "待开始分析", action = "automatic";
    let message = workflow.reusedRecognition
      ? "已复用识图和已保存的资料，本次尚未计算。"
      : "可选：在器件面板添加本地规格书。不补资料也能开始，有据的支路照常计算。";
    let secondary = "";
    const retryLookup = ["ended", "error"].includes(lookupState) || Boolean(workflow.preparationNotice);
    if (running) {
      stage = "checking"; title = "正在计算可用支路"; action = "";
      message = "资料不足的支路会单独列出。";
    } else if (historical) {
      stage = "history"; title = "正在查看历史结果"; action = "latest";
      message = snapshot.kind === "legacy" ? "已恢复旧版归档，只读，不会覆盖当前输入。" : "历史结果只读，不会覆盖当前输入。";
    } else if (inProgress) {
      stage = "research"; action = "";
      title = lookingUp && awaitsTakeover(lookupProgress) ? "等待 Copilot 接手资料查询" : "正在准备器件资料";
      message = "可以继续查看图纸。资料准备不会开始计算。";
      if (lookingUp && !workflow.preparing) secondary = "skip";
    } else if (waitingForConditions()) {
      stage = "conditions"; title = "本轮已检查，可补条件或直接出结果";
      action = required.length ? "conditions" : "resume"; secondary = "finish";
      message = "只补本轮确实缺少的实际工况。不补也能交付已算结果及未评估原因。";
    } else if (stale) {
      title = "输入已更新，待重算"; message = "保留上次结果，点击「重新分析」才会计算。";
    } else if (phase === "paused") {
      title = "分析未完成"; message = workflow.automatic.message;
    } else if (outcome) {
      stage = snapshot.results._analysis_status || "delivered"; title = "分析结果已保存";
      if (snapshot.results._issues?.some(issue => issue.code === "no_supported_power_blocks")) {
        stage = "no-supported-blocks"; title = "未识别到受支持的电源模块";
      }
      message = "下方列出已算结果、风险和未评估原因。";
      action = canReport ? "report" : "automatic";
      if (required.length) secondary = "conditions";
    }
    const legacy = workflow.legacy;
    const lookupError = lookupState === "error" && (workflow.backendStatus || state.latestStatus)?.message;
    const notice = retryLookup ? workflow.preparationNotice || `${lookupError || "上次联网查询未完成"}；仍可按现有资料分析。`
      : lookupState === "skipped" ? "已跳过本轮联网查询。"
      : job?.stale ? "联网候选已返回，但查询期间参数有变化，没有自动采用。" : "";
    const suggestions = !inProgress && !historical && job?.groups?.some(group => group.status === "pending" && !group.stale);
    const savedReportAction = canReport && snapshot?.kind !== "legacy" && !inProgress && action !== "report";
    const canShowSaved = workflow.reusedRecognition && !snapshot && !inProgress && !waitingForConditions() && Boolean(savedSnapshot());
    const uncertain = trackedSupply ? supply.uncertain.find(stage => !supply.parents.has(stage.id)) || supply.uncertain[0] : null;
    const blockedStage = supply?.entries.flatMap(entry => entry.targets).find(stage => stage.status === "unsupported_topology");
    const attention = running || historical ? "" : [
      uncertain ? `供电来源待确认：${uncertain.input_net}。缺图纸证据，不填写接线或电压。` : "",
      blockedStage ? `${blockedStage.name || blockedStage.id} 缺计算模型，本轮不要求补这段的入口电压。` : "",
    ].filter(Boolean).join(" ");
    const view = JSON.stringify([stage, title, message, notice, activity, conditions, attention, uncertain?.id, needsConnection,
      required.map(task => task.title), action, secondary,
      inProgress, historical, retryLookup, suggestions, snapshot?.id, workflow.file, legacy?.reportPath, legacy?.notice, savedReportAction, canShowSaved]);
    if (container.dataset.view === view) return;
    container.dataset.view = view;
    container.replaceChildren();
    const section = document.createElement("section"); section.className = "workflow-next-step";
    section.dataset.workflowStage = stage;
    const copy = document.createElement("div");
    const heading = document.createElement("strong"); heading.textContent = title; copy.appendChild(heading);
    if (message) { const row = document.createElement("p"); row.textContent = message; copy.appendChild(row); }
    if (required.length && !inProgress) {
      const row = document.createElement("p"); row.dataset.blockingConditions = "";
      row.textContent = `本轮缺少：${required.slice(0, 2).map(task => task.title).join("、")}${required.length > 2 ? `等 ${required.length} 项` : ""}`;
      copy.appendChild(row);
    }
    if (notice && !historical) { const row = document.createElement("p"); row.textContent = notice; copy.appendChild(row); }
    if (legacy?.notice) { const row = document.createElement("p"); row.textContent = legacy.notice; copy.appendChild(row); }
    if (activity) {
      const row = document.createElement("p");
      row.id = "workbench-research-progress"; row.className = "workbench-task-progress";
      row.textContent = activity; copy.appendChild(row);
    }
    if (attention) {
      const row = document.createElement("p"); row.className = "workbench-condition-summary"; row.dataset.projectSupplyNotice = "";
      row.textContent = attention;
      copy.appendChild(row);
    }
    if (conditions.length) {
      const row = document.createElement("p"); row.className = "workbench-condition-summary";
      row.textContent = `工况：${conditions.join(" · ")}`;
      copy.appendChild(row);
    }
    if (needsConnection && !running) {
      const row = document.createElement("p"); row.className = "workbench-condition-summary";
      row.textContent = "有支路缺少已证实的供电连接，暂不计算相应支路。";
      copy.appendChild(row);
    }
    section.appendChild(copy);
    const actions = {
      conditions: ["补充所缺条件", () => openBlockingConditions()],
      resume: ["继续分析", () => startAssessment({ resume: true })],
      automatic: [snapshot ? "重新分析" : "开始分析", () => startAssessment()],
      finish: ["按现有资料出结果", () => startAssessment({ finish: true, resume: true })],
      skip: ["跳过本轮联网查询", skipResearch],
      retry: ["重试联网查询", () => requestResearch(true, true)],
      suggestions: ["查看联网建议", () => { renderResearch(); $("parameter-research-dialog").showModal(); }],
      "saved-result": ["查看上次结果", showSavedResult],
      report: ["查看评估报告", () => $("btn-generate-report").click()],
      "original-report": ["查看原归档报告", () => openReport("legacy")],
      latest: [latestSnapshot() ? "返回最新结果" : "切回当前输入", showLatest],
    };
    const addAction = (action, secondary = false) => {
      const button = document.createElement("button"); button.type = "button";
      if (secondary) button.className = "ghost";
      button.textContent = actions[action][0];
      button.dataset.workflowAction = action;
      button.onclick = () => { clearError(); return actions[action][1](); };
      button.disabled = workflow.busy;
      section.appendChild(button);
    };
    if (actions[action]) addAction(action);
    if (canShowSaved) addAction("saved-result", true);
    if (secondary) addAction(secondary, true);
    if (!historical && !inProgress && retryLookup) addAction("retry", true);
    else if (suggestions) addAction("suggestions", true);
    if (savedReportAction) addAction("report", true);
    if (legacy?.reportPath && action !== "original-report") addAction("original-report", true);
    container.appendChild(section);
  }

  function startConditionEditor(type) {
    if (workflow.busy || workflow.moduleReadonly) return;
    void openAnalysisConditions({ focus: type, blockId: workflow.moduleId });
  }

  function conditionHelp(key, hint) {
    const help = document.createElement("button");
    help.type = "button"; help.className = "parameter-help icon-button ghost";
    help.setAttribute("aria-label", "参数用途说明");
    help.innerHTML = '<i data-lucide="circle-help"></i>';
    const tooltip = document.createElement("span");
    tooltip.className = "parameter-tooltip"; tooltip.setAttribute("role", "tooltip"); tooltip.textContent = hint;
    tooltip.id = `${key}-help`; help.setAttribute("aria-describedby", tooltip.id);
    help.addEventListener("mouseenter", () => {
      const bounds = help.getBoundingClientRect(); tooltip.style.position = "fixed"; tooltip.style.right = "auto";
      tooltip.style.left = Math.max(12, Math.min(bounds.left, window.innerWidth - 272)) + "px";
      tooltip.style.top = Math.max(12, Math.min(bounds.bottom + 5, window.innerHeight - Math.max(120, tooltip.offsetHeight) - 12)) + "px";
    });
    help.appendChild(tooltip);
    return help;
  }

  function loadConditionRisks(run, blockId) {
    if (!run) return [];
    const sharedLoad = conditionValues(run.settings, "load").load;
    return (run.results?._issues || []).flatMap(issue => {
      if (issue.severity !== "risk" || issue.code !== "output_current_rating_exceeded" ||
          blockId && issue.block_id !== blockId) return [];
      const check = issue.parameter_diagnostics?.find(parameter => parameter.key === "iout_max_a")?.checks
        ?.find(item => item.code === "load_exceeds_rating");
      const block = run.extraction.blocks.find(block => block.id === issue.block_id);
      if (!block || !Number.isFinite(check?.actual) || !Number.isFinite(check.documented)) return [];
      const separate = api.conditionConfirmed(block.parameter_sources?.load_current_a, { load: block.load_current_a });
      if (!separate && !api.conditionConfirmed(run.settings.conditionSources?.load, { load: sharedLoad })) return [];
      if ((separate ? block.load_current_a : sharedLoad) !== check.actual) return [];
      return [{ field: separate ? `load.${block.id}` : "load",
        message: `${api.moduleLabel(block)}：${api.checkDescription(check)}` }];
    });
  }

  async function openAnalysisConditions({ focus = null, blockId = null, entryId = null, snapshot = null } = {}) {
    const file = workflow.file;
    if (!workflow.workspace || workflow.busy || $("analysis-conditions-dialog").open ||
        !await savePanel() || workflow.file !== file) return;
    const revision = workflow.workspace.revision;
    const historical = Boolean(snapshot) || historicalSnapshot();
    const run = snapshot || assessmentPreview() || currentSnapshot();
    const model = historical ? run.extraction : api.effectiveExtraction(workflow.workspace);
    const settings = historical ? run.settings : settingsFromForm();
    const trial = historical ? run?.trial : api.assessmentTrial(workflow.workspace, settings, model);
    const graph = checkedSupplyGraph(model, run) || (!historical && snapshotRevision(run) === workflow.workspace.revision
      ? checkedSupplyGraph(run.extraction, run) : null);
    const supply = api.projectSupply(model, graph);
    const trackedSupply = Array.isArray(model.power_entries) || Boolean(model.drawing_structure?.stages?.length);
    const currentIssues = run && (historical || run === currentSnapshot() && !staleSnapshot(run) || previewMatches(run))
      ? run.results?._issues || [] : [];
    const testedLoads = new Set(currentIssues.filter(issue => issue.scope === "module" && issue.severity !== "risk" &&
      issue.parameter_keys?.includes("load_current_a")).map(issue => issue.block_id));
    const testedTemperature = currentIssues.some(issue => issue.scope === "project" && (!blockId || issue.block_id === blockId));
    const form = $("analysis-conditions-form"); form.replaceChildren();
    const inputRows = [];
    const entryRows = [];
    const loadRows = [];
    const fields = Object.create(null);
    const warnings = [];
    const riskFields = new Map();
    const todosByMode = new Map();
    const numeric = input => input.value === "" ? null : Number(input.value);
    const entered = input => input.value !== "" || input.validity.badInput;
    const invalid = (input, allowed) => !Number.isFinite(numeric(input)) || !allowed(numeric(input));
    const unchanged = (...inputs) => inputs.every(input => input.value === input.defaultValue);
    const warn = (parent, message, show, input = null) => {
      const warning = document.createElement("small");
      warning.id = `analysis-condition-warning-${warnings.length + 1}`;
      warning.className = "analysis-condition-warning";
      warning.textContent = message;
      parent.appendChild(warning);
      warnings.push(() => {
        warning.hidden = !show();
        if (input) {
          if (warning.hidden) {
            input.removeAttribute("aria-invalid");
            input.removeAttribute("aria-describedby");
          } else {
            input.setAttribute("aria-invalid", "true");
            input.setAttribute("aria-describedby", warning.id);
          }
        }
      });
    };
    const warnField = (input, message, show) => warn(input.parentElement, message, show, input);
    const addHeading = (text, parent = form) => { const heading = document.createElement("h3"); heading.textContent = text; parent.appendChild(heading); };
    const addInput = (key, label, value, parent = form, suggestion = null) => {
      const row = document.createElement("label"); row.textContent = label;
      const input = document.createElement("input"); input.type = "number"; input.step = "any";
      input.value = value ?? ""; input.placeholder = suggestion == null ? "未设置" : `试算 ${suggestion}`;
      input.defaultValue = input.value;
      input.dataset.analysisField = key; input.disabled = historical;
      input.oninput = () => { workflow.projectEditing = true; };
      row.appendChild(input);
      const hint = hints[{
        tempMin: "p-temp-min", tempMax: "p-temp-max", load: "p-load", rTol: "p-rtol", tcr: "p-tcr", aging: "p-aging",
      }[key]];
      if (hint) {
        row.classList.add("analysis-field-help");
        row.appendChild(conditionHelp(key, hint));
      }
      parent.appendChild(row); fields[key] = input; return input;
    };
    const options = document.createElement("details");
    const optionsTitle = document.createElement("summary"); optionsTitle.textContent = "分析方式与备注"; options.appendChild(optionsTitle);
    const modeRow = document.createElement("label"); modeRow.textContent = "分析模式";
    const mode = document.createElement("select"); mode.dataset.analysisMode = "true";
    mode.add(new Option("自动评估（参考估算单独标注）", "automatic"));
    mode.add(new Option("正式分析", "strict")); mode.add(new Option("方案试算（含假设）", "exploratory"));
    mode.value = settings.mode; mode.disabled = historical; mode.onchange = () => { workflow.projectEditing = true; };
    modeRow.appendChild(mode); options.appendChild(modeRow);
    const needs = (type, id = blockId) => {
      if (historical) return false;
      if (!todosByMode.has(mode.value)) {
        todosByMode.set(mode.value, api.conditionTodos(workflow.workspace, { ...settings, mode: mode.value }));
      }
      return todosByMode.get(mode.value).some(todo => todo.type === type && (!id || todo.block_ids.includes(id)));
    };
    const selected = model.blocks?.find(block => block.id === blockId);
    if (selected) {
      const context = document.createElement("p"); context.className = "muted";
      context.textContent = `当前模块：${api.moduleLabel(selected)}`;
      form.appendChild(context);
    }
    if (supply.entries.length) {
      addHeading("外部供电入口");
      for (const entry of supply.entries) {
        const row = document.createElement("section"); row.className = "analysis-condition-row";
        row.dataset.analysisPowerEntry = entry.id;
        const title = document.createElement("strong"); title.textContent = entry.label;
        const locate = document.createElement("button"); locate.type = "button"; locate.className = "ghost";
        locate.textContent = "定位入口"; locate.onclick = () => locatePowerEntry(entry);
        locate.disabled = !overlay.imgPath;
        const header = document.createElement("div"); header.className = "row"; header.append(title, locate);
        if (entry.manual_evidence) {
          const description = document.createElement("p"); description.className = "muted";
          description.textContent = `人工核对 · 供电脚 ${entry.pin} / 回流脚 ${entry.return_pin} · ${
            [...new Set(Object.values(entry.manual_evidence))].join("；")}`;
          header.appendChild(description);
          if (!historical) {
            const undo = document.createElement("button"); undo.type = "button"; undo.className = "ghost";
            undo.textContent = "撤销人工核对";
            undo.dataset.removeInlet = entry.id;
            undo.onclick = async () => {
              const status = $("analysis-conditions-error");
              if (workflow.projectEditing) { status.textContent = "请先保存或取消其他条件修改。"; return; }
              undo.disabled = true;
              try {
                if (workflow.file !== file || workflow.workspace.revision !== revision) throw new Error("资料或条件已更新，请重新打开项目条件。");
                const updated = await window.wcca.saveWorkspace(file, revision, [], { removePowerEntryBinding: entry.id });
                if (workflow.file !== file) return;
                workflow.workspace = updated; $("analysis-conditions-dialog").close(); applyDraft(); renderResearch();
              } catch (failure) { status.textContent = failure.message; }
              finally { undo.disabled = false; }
            };
            header.appendChild(undo);
          }
        }
        const state = document.createElement("p"); state.className = "muted";
        const limitations = entry.targets.filter(stage => stage.status).map(stage => stage.name || stage.id);
        state.textContent = (entry.range ? `已记录：${entry.range.min_v}～${entry.range.max_v} V。` : "")
          + (limitations.length ? ` ${limitations.join("、")} 缺计算模型，入口电压不能代替前级。` : " 同一入口只登记一次，有据的直接支路可共用。")
          + (entry.overridden.length ? ` 保留 ${entry.overridden.map(id => api.moduleLabel(model.blocks.find(block => block.id === id))).join("、")} 已指定的独立输入。` : "");
        row.append(header, state);
        if (!entry.direct.length || entry.range?.source?.kind === "schematic") {
          if (entry.range?.source?.reference) {
            const note = document.createElement("small"); note.textContent = entry.range.source.reference; row.appendChild(note);
          }
          form.appendChild(row);
          continue;
        }
        const values = document.createElement("div"); values.className = "grid";
        const min = addInput(`power.${entry.id}.min`, "最低电压 V", entry.range?.min_v, values);
        const max = addInput(`power.${entry.id}.max`, "最高电压 V", entry.range?.max_v, values);
        const source = document.createElement("label"); source.textContent = "项目依据";
        const reference = document.createElement("input"); reference.maxLength = 2000; reference.disabled = historical;
        reference.value = entry.range?.source?.reference || ""; reference.defaultValue = reference.value;
        reference.dataset.powerEntryReference = entry.id;
        reference.placeholder = "例如：供电接口规范中的范围";
        reference.oninput = () => { workflow.projectEditing = true; };
        source.appendChild(reference); values.appendChild(source); row.appendChild(values);
        const hasValue = () => entered(min) || entered(max);
        const valid = () => api.supplyRange({ min_v: numeric(min), max_v: numeric(max) });
        warnField(min, "填写同极性且不含 0 V 的有效上下限。", () => !historical && hasValue() && !valid());
        warnField(max, "填写同极性且不含 0 V 的有效上下限。", () => !historical && hasValue() && !valid());
        warnField(reference, "填写项目资料或测量依据。", () => !historical && hasValue() && !reference.value.trim());
        form.appendChild(row); entryRows.push({ entry, min, max, reference });
      }
    }
    addHeading("项目共用条件");
    if (trial || settings.mode === "automatic" && !historical) {
      const help = document.createElement("p"); help.className = "muted";
      help.textContent = historical ? "本轮曾采用标注的试算工况。"
        : "只有标有「试算」的条件可按建议留空。未知的供电范围和实际负载不自动填；试算不会写入项目条件。";
      form.appendChild(help);
    }
    const grid = document.createElement("div"); grid.className = "grid"; form.appendChild(grid);
    for (const [key, label] of [["tempMin", "温度下限 C"], ["tempMax", "温度上限 C"], ["load", "共用负载 A"]]) {
      const field = addInput(key, label, historical ? trial?.temperature?.values[key] ?? settings[key] : settings[key], grid, trial?.temperature?.values[key]);
      if (key !== "load" && settings.conditionSources?.temperature?.kind === "schematic") field.disabled = true;
    }
    const temperatureNeedsInput = () => needs("temperature") && (!trackedSupply || testedTemperature) &&
      !(mode.value === "automatic" && trial?.temperature && unchanged(fields.tempMin, fields.tempMax));
    const temperatureReversed = () => Number.isFinite(numeric(fields.tempMin)) && Number.isFinite(numeric(fields.tempMax)) &&
      numeric(fields.tempMin) > numeric(fields.tempMax);
    const badTempMin = () => invalid(fields.tempMin, value => value >= -273.15) || temperatureReversed();
    const badTempMax = () => invalid(fields.tempMax, value => value >= -273.15) || temperatureReversed();
    const checkTemperature = () => !historical && (temperatureNeedsInput() || entered(fields.tempMin) || entered(fields.tempMax));
    warnField(fields.tempMin, "待补：填写有效的温度下限。", () => checkTemperature() && badTempMin());
    warnField(fields.tempMax, "待补：填写有效的温度上限。", () => checkTemperature() && badTempMax());
    warn(form, "温度数值已填，来源待确认。核对后可在「分析方式与备注」中记录依据。",
      () => temperatureNeedsInput() && !badTempMin() && !badTempMax() && unchanged(fields.tempMin, fields.tempMax));
    const supplemental = document.createElement("details");
    supplemental.className = "analysis-independent-supply";
    const supplementalTitle = document.createElement("summary"); supplementalTitle.textContent = "有独立依据时设置模块输入";
    supplemental.appendChild(supplementalTitle);
    const savedInputs = new Map((model.external_inputs || []).map(input => [input.block_id, input]));
    let inputHeading = false;
    for (const block of model.blocks || []) {
      const current = api.inputConfiguration(model, block.id, graph);
      if (current.upstream) continue;
      const entry = supply.byTarget.get(block.id);
      const savedInput = savedInputs.get(block.id);
      if (entry && (!savedInput || savedInput.source?.origin === "power_entry" ||
          !historical && !Object.hasOwn(workflow.workspace.inputChoices || {}, block.id))) continue;
      const unconfirmed = !savedInput && (supply.pending.has(block.id) || supply.parents.has(block.id) || api.requiresEvidencedInlet(model));
      const container = unconfirmed ? supplemental : form;
      if (!inputHeading && container === form) { addHeading("模块外部供电"); inputHeading = true; }
      const row = document.createElement("section"); row.className = "analysis-condition-row"; row.dataset.analysisInput = block.id;
      const title = document.createElement("strong"); title.textContent = block.input_net || block.name || block.id; row.appendChild(title);
      if (unconfirmed) {
        const note = document.createElement("p"); note.className = "muted";
        note.textContent = "仅在有该节点的独立电压依据时填写；不要重复填入整机入口的电压。";
        row.appendChild(note);
      }
      const values = document.createElement("div"); values.className = "grid"; row.appendChild(values);
      const estimate = trial?.inputs.find(input => input.block_id === block.id);
      const nominal = addInput("input." + block.id + ".nominal", "标称电压 V", current.nominal, values, estimate?.nominal);
      const tolerance = addInput("input." + block.id + ".tolerance", "容差比例", current.tolerance, values, estimate?.tolerance);
      const selectable = !["pending", "conflict", "cycle"].includes(graph?.inputs?.[block.id]?.status) &&
        !unconfirmed && !model.connections?.some(link => link.to.block_id === block.id && link.status === "pending");
      const supplyNeedsInput = () => (!blockId || block.id === blockId) && selectable && needs("input", block.id) &&
        !(mode.value === "automatic" && estimate && unchanged(nominal, tolerance));
      const checkInput = () => !historical && (supplyNeedsInput() || entered(nominal) || entered(tolerance));
      const badNominal = () => invalid(nominal, value => value !== 0);
      const badTolerance = () => invalid(tolerance, value => value >= 0 && value < 1);
      warnField(nominal, "待补：填写有效的标称输入电压（非零）。", () => checkInput() && badNominal());
      warnField(tolerance, "待补：填写有效的输入容差比例（0 到小于 1）。", () => checkInput() && badTolerance());
      warn(row, "输入数值已填，来源待确认。核对后可在「分析方式与备注」中记录依据。",
        () => supplyNeedsInput() && !badNominal() && !badTolerance() && unchanged(nominal, tolerance));
      if (estimate) {
        const label = document.createElement("small"); label.className = "muted";
        label.textContent = `试算：${estimate.nominal} V ±${Number((estimate.tolerance * 100).toPrecision(8))}%`;
        row.appendChild(label);
      }
      const mismatch = document.createElement("label"); mismatch.className = "condition-confirmation diagnostic-pending";
      const acknowledge = document.createElement("input"); acknowledge.type = "checkbox"; acknowledge.disabled = historical;
      acknowledge.checked = current.source?.network_mismatch_acknowledged === true;
      const text = document.createElement("span"); mismatch.append(acknowledge, text); row.appendChild(mismatch);
      const update = () => {
        const conflict = nominal.value !== "" && current.label_voltage !== null && Number(nominal.value) !== current.label_voltage;
        mismatch.hidden = !conflict; acknowledge.required = conflict;
        text.textContent = `网络标注 ${block.input_net}，确认采用 ${nominal.value} V`;
      };
      nominal.oninput = () => { workflow.projectEditing = true; acknowledge.checked = false; update(); };
      acknowledge.onchange = () => { workflow.projectEditing = true; };
      update(); container.appendChild(row); inputRows.push({ block, current, nominal, tolerance, acknowledge });
    }
    if (supplemental.children.length > 1) form.appendChild(supplemental);
    const exceptions = document.createElement("details"); exceptions.className = "analysis-module-exceptions";
    const exceptionTitle = document.createElement("summary"); exceptionTitle.textContent = "模块负载例外"; exceptions.appendChild(exceptionTitle);
    for (const block of model.blocks || []) {
      const row = document.createElement("div"); row.className = "analysis-condition-row";
      const label = document.createElement("label"); label.className = "condition-confirmation";
      const separate = document.createElement("input"); separate.type = "checkbox"; separate.disabled = historical;
      separate.checked = typeof block.load_current_a === "number"; separate.dataset.analysisLoad = block.id;
      separate.defaultChecked = separate.checked;
      const name = document.createElement("span"); name.textContent = block.output_net || block.name || block.id; label.append(separate, name); row.appendChild(label);
      const input = addInput("load." + block.id, "单独负载 A", block.load_current_a, row); input.disabled = historical || !separate.checked;
      separate.onchange = () => { input.disabled = !separate.checked; workflow.projectEditing = true; };
      exceptions.appendChild(row); loadRows.push({ block, separate, input });
    }
    const needsLoad = row => !historical && (!blockId || row.block.id === blockId) &&
      (trackedSupply ? testedLoads.has(row.block.id) : api.needsSourcedLoad(row.block, mode.value));
    const badLoad = input => invalid(input, value => value >= 0);
    const needsSharedLoad = () => loadRows.some(row => !row.separate.checked && needsLoad(row));
    const confirmedSharedLoad = () => api.conditionConfirmed(settings.conditionSources?.load, { load: numeric(fields.load) });
    warnField(fields.load, "待补：填写有效的共用负载，也可设置模块单独负载。", () =>
      !historical && (needsSharedLoad() || entered(fields.load)) && badLoad(fields.load));
    warn(grid, "共用负载数值已填，来源待确认。核对后可在「分析方式与备注」中记录依据。",
      () => needsSharedLoad() && !badLoad(fields.load) && unchanged(fields.load) && !confirmedSharedLoad());
    for (const row of loadRows) {
      const selectedLoad = () => !historical && row.separate.checked &&
        (!blockId || row.block.id === blockId || !unchanged(row.input) || row.separate.checked !== row.separate.defaultChecked);
      warnField(row.input, "待补：填写此模块的有效负载（不小于 0）。", () => selectedLoad() && badLoad(row.input));
      warn(row.input.parentElement.parentElement, "模块负载数值已填，来源待确认。",
        () => row.separate.checked && needsLoad(row) && !confirmedSharedLoad() && !badLoad(row.input) &&
          unchanged(row.input) && !api.conditionConfirmed(row.block.parameter_sources?.load_current_a, { load: numeric(row.input) }));
    }
    for (const { field, message } of loadConditionRisks(run, blockId)) {
      const input = fields[field];
      if (!input) continue;
      if (!riskFields.has(input)) {
        const note = document.createElement("small");
        note.id = `analysis-condition-risk-${riskFields.size + 1}`;
        note.className = "analysis-condition-warning";
        input.parentElement.appendChild(note);
        riskFields.set(input, { note, messages: new Set() });
      }
      riskFields.get(input).messages.add(message);
    }
    form.appendChild(exceptions);
    const advanced = document.createElement("details"); advanced.className = "analysis-shared-resistors";
    const advancedTitle = document.createElement("summary"); advancedTitle.textContent = "电阻共用规格"; advanced.appendChild(advancedTitle);
    const resistorGrid = document.createElement("div"); resistorGrid.className = "grid"; advanced.appendChild(resistorGrid);
    for (const [key, label] of [["rTol", "容差比例"], ["tcr", "温漂 ppm/C"], ["aging", "老化漂移比例"]]) {
      const input = addInput(key, label, settings[key], resistorGrid);
      warnField(input, key === "tcr" ? "填写不小于 0 的温漂系数。" : "填写 0 到小于 1 的比例。",
        () => !historical && entered(input) && invalid(input, value => value >= 0 && (key === "tcr" || value < 1)));
    }
    form.appendChild(advanced);
    const noteLabel = document.createElement("label"); noteLabel.textContent = "项目资料或说明（可选）";
    const note = document.createElement("input"); note.type = "text"; note.maxLength = 2000; note.disabled = historical;
    note.dataset.analysisReference = "true"; note.oninput = () => { workflow.projectEditing = true; };
    noteLabel.appendChild(note); options.appendChild(noteLabel); form.appendChild(options);
    const trialRow = document.createElement("label"); trialRow.className = "condition-confirmation";
    const trialEdit = document.createElement("input"); trialEdit.type = "checkbox"; trialEdit.disabled = historical;
    trialEdit.dataset.analysisTrial = "true";
    trialRow.append(trialEdit, "把本次修改的温度与供电作为试算假设（不作为实际工况）");
    trialRow.hidden = historical || settings.mode !== "automatic";
    mode.addEventListener("change", () => { trialRow.hidden = mode.value !== "automatic"; });
    form.appendChild(trialRow);
    const error = document.createElement("p"); error.id = "analysis-conditions-error"; error.className = "issue-warning"; error.setAttribute("role", "alert"); form.appendChild(error);
    const actions = document.createElement("div"); actions.className = "row";
    const save = document.createElement("button"); save.type = "submit"; save.disabled = historical; save.dataset.analysisApply = "true";
    const resume = !historical && waitingForConditions();
    save.innerHTML = `<i data-lucide="check"></i>${resume ? "保存并继续" : "保存条件"}`;
    const recompute = document.createElement("button"); recompute.type = "submit"; recompute.className = "ghost";
    recompute.dataset.analysisRecompute = "true"; recompute.textContent = "保存并重算";
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "ghost"; cancel.textContent = historical ? "关闭" : "取消";
    const close = () => { workflow.projectEditing = false; $("analysis-conditions-dialog").close(); };
    cancel.onclick = close; $("analysis-conditions-close").onclick = close;
    $("analysis-conditions-dialog").oncancel = event => { event.preventDefault(); close(); };
    actions.append(save);
    if (!historical && !resume && latestSnapshot() && !preparing()) actions.append(recompute);
    actions.append(cancel); form.appendChild(actions);
    form.onsubmit = async event => {
      event.preventDefault(); if (!form.reportValidity() || historical || save.disabled) return;
      save.disabled = recompute.disabled = true;
      try {
        if (workflow.file !== file || workflow.workspace.revision !== revision) throw new Error("资料或参数已更新，请关闭后重新打开项目条件。");
        const source = (previous, values, canTrial = false) => {
          if (previous?.values && api.sameData(previous.values, values) &&
              (!note.value.trim() || note.value.trim() === previous.reference)) return previous;
          const assumed = mode.value === "exploratory" || canTrial && mode.value === "automatic" && trialEdit.checked;
          return { kind: assumed ? "proposal" : "manual", verified: !assumed,
            reference: note.value.trim() || (assumed ? "方案试算条件" : "工程师指定分析条件") };
        };
        const choices = { conditions: {}, inputs: {}, loads: {}, powerEntries: {} };
        for (const { entry, min, max, reference } of entryRows) {
          if (unchanged(min, max, reference) && !min.validity.badInput && !max.validity.badInput) continue;
          const label = entry.ref;
          if (!entered(min) && !entered(max)) {
            if (workflow.workspace.powerEntryRanges?.[entry.id]) choices.powerEntries[entry.id] = null;
            continue;
          }
          const range = { min_v: numeric(min), max_v: numeric(max), reference: reference.value.trim() };
          if (!api.supplyRange(range) || !range.reference) throw new Error(`${label}：请填写有效的供电上下限和项目依据，或将两个数值留空`);
          choices.powerEntries[entry.id] = range;
        }
        for (const type of ["temperature", "load", "resistors"]) {
          if (type === "temperature" && fields.tempMin.disabled) continue;
          const values = Object.fromEntries(conditionFields[type].filter(([key]) => fields[key].value !== "").map(([key]) => [key, Number(fields[key].value)]));
          if (Object.keys(values).length) choices.conditions[type] = { values, source: source(workflow.workspace.conditions?.[type]?.source, values, type === "temperature") };
        }
        for (const row of inputRows) {
          if (row.nominal.value === "" && row.tolerance.value === "") continue;
          const values = { nominal: numeric(row.nominal), tolerance: numeric(row.tolerance) };
          if (values.nominal === row.current.nominal && values.tolerance === row.current.tolerance &&
              row.acknowledge.checked === Boolean(row.current.source?.network_mismatch_acknowledged) && !note.value.trim()) continue;
          const proof = { ...source(row.current.source, values, true), network_mismatch_acknowledged: row.acknowledge.checked };
          choices.inputs[row.block.id] = { ...values, reference: proof.reference, source: proof };
        }
        for (const row of loadRows) {
          if (row.separate.checked) {
            const value = numeric(row.input);
            choices.loads[row.block.id] = { value, source: source(row.block.parameter_sources?.load_current_a, { load: value }) };
          } else if (row.block.load_current_a !== null && row.block.load_current_a !== undefined) choices.loads[row.block.id] = null;
        }
        const modeChanged = mode.value !== $("analysis-mode").value;
        const workspace = await window.wcca.saveWorkspace(file, revision, [], choices);
        if (workflow.file !== file) return;
        workflow.workspace = workspace;
        for (const [type, condition] of Object.entries(choices.conditions)) applyConditionValues(type, condition.values);
        $("analysis-mode").value = mode.value;
        const moduleId = workflow.moduleId;
        workflow.projectEditing = false; closeModule(); applyDraft(); renderResearch();
        $("analysis-conditions-dialog").close();
        const message = workspace.revision === revision && !modeChanged
          ? "分析条件未变化，保留当前结果" : latestSnapshot() ? "分析条件已保存，待重算" : "分析条件已保存，待开始分析";
        $("workflow-status").textContent = message;
        if (moduleId) { await openModule(moduleId); workflow.conditionNotice = message; renderModule(); }
        if (resume || event.submitter === recompute) await startAssessment({ resume, finish: !resume });
      } catch (failure) { error.textContent = failure.message; save.disabled = recompute.disabled = false; }
    };
    const updateWarnings = () => {
      warnings.forEach(update => update());
      const stale = !historical && (staleSnapshot(run) || workflow.projectEditing);
      for (const [input, { note, messages }] of riskFields) {
        input.dataset.analysisRisk = stale ? "stale" : "current";
        note.textContent = `${stale ? "上次风险（待重算）" : "本轮风险"}：${[...messages].join("；")}`;
        const descriptions = new Set(input.getAttribute("aria-describedby")?.split(" ") || []);
        descriptions.add(note.id);
        input.setAttribute("aria-describedby", [...descriptions].join(" "));
      }
    };
    updateWarnings();
    for (const input of form.querySelectorAll("input, select")) {
      input.addEventListener("input", updateWarnings);
      input.addEventListener("change", updateWarnings);
    }
    if ((focus === "moduleLoad" && !riskFields.has(fields.load)) ||
        [...riskFields.keys()].some(input => exceptions.contains(input))) exceptions.open = true;
    if (focus === "resistors") advanced.open = true;
    $("analysis-conditions-dialog").showModal();
    const entryRow = entryRows.find(row => row.entry.id === entryId);
    if (entryRow) {
      locatePowerEntry(entryRow.entry);
      entryRow.min.closest("section")?.scrollIntoView({ block: "nearest" });
      if (!historical) entryRow.min.focus({ preventScroll: true });
    }
    if (!historical && !entryRow) {
      const supply = inputRows.find(row => row.block.id === blockId);
      const moduleLoad = loadRows.find(row => row.block.id === blockId);
      const preferred = focus === "input" && supply ? [supply.nominal, supply.tolerance]
        : focus === "temperature" ? [fields.tempMin, fields.tempMax]
        : focus === "moduleLoad" && moduleLoad ? [moduleLoad.input, moduleLoad.separate] : [];
      const marked = input => !input.disabled && input.getAttribute("aria-invalid") === "true";
      const risky = (!focus || focus === "moduleLoad") && [...riskFields.keys()].find(input => !input.disabled);
      const target = risky || preferred.find(marked) || form.querySelector('input[aria-invalid="true"]:not(:disabled)') ||
        preferred.find(input => !input.disabled);
      if (target) {
        const details = target.closest("details");
        if (details) details.open = true;
        target.focus();
      }
    }
    icons();
  }

  function renderConditionEditor(body, block, model) {
    const type = workflow.conditionEditor;
    const fields = conditionFields[type];
    const settings = settingsFromForm();
    const input = api.inputConfiguration(model, block.id, checkedSupplyGraph(model));
    const connections = type === "input" ? (model.connections || []).filter(link => link.to.block_id === block.id) : [];
    const entry = type === "input" ? { values: { nominal: input.nominal, tolerance: input.tolerance }, source: input.source }
      : type === "moduleLoad" ? { values: { load: block.load_current_a }, source: block.parameter_sources?.load_current_a }
      : { values: Object.fromEntries(fields.map(([key]) => [key, settings[key]])), source: workflow.workspace.conditions?.[type]?.source };
    const form = document.createElement("form"); form.className = "condition-editor"; form.dataset.conditionEditor = type;
    const heading = document.createElement("h3"); heading.textContent = conditionTitles[type]; form.appendChild(heading);
    const scope = document.createElement("p"); scope.className = "muted";
    scope.textContent = ["temperature", "resistors", "load"].includes(type) ? "作用范围：当前项目共用" : `作用范围：${block.id}`;
    form.appendChild(scope);
    let supplyChoice = null;
    let connectionConfirmation = null;
    if (connections.length) {
      const row = document.createElement("label"); row.textContent = "供电来源";
      supplyChoice = document.createElement("select"); supplyChoice.dataset.conditionSupply = "true";
      supplyChoice.add(new Option("外部电源", "external"));
      for (const link of connections) supplyChoice.add(new Option(`${link.from.block_id} / ${link.from.net}`, link.id));
      supplyChoice.value = connections.find(link => link.status === "confirmed" && link.from.block_id === input.upstream)?.id || "external";
      row.appendChild(supplyChoice); form.appendChild(row);
      const evidence = document.createElement("p"); evidence.className = "muted"; evidence.dataset.connectionEvidence = "true"; form.appendChild(evidence);
      const confirmation = document.createElement("label"); confirmation.className = "condition-confirmation";
      connectionConfirmation = document.createElement("input"); connectionConfirmation.type = "checkbox"; connectionConfirmation.required = true;
      connectionConfirmation.dataset.conditionConnection = "true";
      const text = document.createElement("span"); text.textContent = "确认采用所选供电来源，并停用其他候选连接";
      confirmation.append(connectionConfirmation, text); form.appendChild(confirmation);
    }
    if (["moduleLoad", "load"].includes(type)) {
      const row = document.createElement("label"); row.textContent = "应用范围";
      const select = document.createElement("select"); select.dataset.conditionScope = "load";
      select.add(new Option(`仅 ${block.id}`, "moduleLoad")); select.add(new Option("项目共用缺省负载", "load")); select.value = type;
      select.onchange = () => { workflow.conditionEditor = select.value; form.remove(); renderModule(); };
      row.appendChild(select); form.appendChild(row);
    }
    const inputs = {};
    for (const [key, label] of fields) {
      const row = document.createElement("label"); row.textContent = label;
      const field = document.createElement("input"); field.type = "number"; field.step = "any";
      field.dataset.conditionField = key; field.value = entry.values[key] ?? ""; field.placeholder = "未填写";
      field.required = type !== "resistors"; inputs[key] = field; row.appendChild(field); form.appendChild(row);
    }
    const sourceRow = document.createElement("label"); sourceRow.textContent = "条件来源";
    const sourceKind = document.createElement("select"); sourceKind.dataset.conditionSource = "kind";
    for (const [value, label] of [["", "请选择来源"], ["project", "项目资料"], ["manual", "工程师指定"], ["proposal", "试算假设"]]) sourceKind.add(new Option(label, value));
    sourceKind.value = ["project", "manual", "proposal"].includes(entry.source?.kind) ? entry.source.kind : "";
    sourceKind.required = true; sourceRow.appendChild(sourceKind); form.appendChild(sourceRow);
    const referenceRow = document.createElement("label");
    const referenceLabel = document.createElement("span"); const reference = document.createElement("input");
    reference.type = "text"; reference.maxLength = 2000; reference.dataset.conditionSource = "reference";
    reference.value = entry.source?.reference || (type === "input" ? input.reference : "");
    referenceRow.append(referenceLabel, reference); form.appendChild(referenceRow);
    const confirmation = document.createElement("label"); confirmation.className = "condition-confirmation";
    const confirmed = document.createElement("input"); confirmed.type = "checkbox"; confirmed.dataset.conditionSource = "verified";
    const initialValues = Object.fromEntries(fields.map(([key]) => [key, inputs[key].value === "" ? null : Number(inputs[key].value)]));
    confirmed.checked = api.conditionConfirmed(entry.source, initialValues);
    const confirmationText = document.createElement("span"); confirmation.append(confirmed, confirmationText); form.appendChild(confirmation);
    const mismatch = document.createElement("label"); mismatch.className = "condition-confirmation diagnostic-pending";
    const acknowledge = document.createElement("input"); acknowledge.type = "checkbox"; acknowledge.dataset.conditionMismatch = "true";
    acknowledge.checked = entry.source?.network_mismatch_acknowledged === true;
    const mismatchText = document.createElement("span"); mismatch.append(acknowledge, mismatchText); form.appendChild(mismatch);
    const errorMessage = document.createElement("p"); errorMessage.dataset.conditionError = "true"; errorMessage.className = "issue-warning"; errorMessage.setAttribute("role", "alert");
    form.appendChild(errorMessage);
    const updateSource = () => {
      const linked = Boolean(supplyChoice && supplyChoice.value !== "external");
      for (const field of Object.values(inputs)) field.disabled = linked;
      sourceKind.disabled = linked; reference.disabled = linked;
      if (supplyChoice) form.querySelector("[data-connection-evidence]").textContent = linked
        ? connections.find(link => link.id === supplyChoice.value)?.evidence || "未提供连接依据" : "供电来源：独立外部电源";
      referenceLabel.textContent = sourceKind.value === "project" ? "文档及位置" : sourceKind.value === "manual" ? "指定说明（可选）"
        : sourceKind.value === "proposal" ? "假设说明（可选）" : "来源说明（可选）";
      reference.required = !linked && sourceKind.value === "project";
      confirmed.disabled = linked || !sourceKind.value || sourceKind.value === "proposal";
      if (confirmed.disabled) confirmed.checked = false;
      confirmationText.textContent = sourceKind.value === "project" ? "已核对资料与适用范围" : sourceKind.value === "proposal" ? "仅作为试算假设" : "确认采用这些数值";
      const different = !linked && type === "input" && inputs.nominal.value !== "" && input.label_voltage !== null && Number(inputs.nominal.value) !== input.label_voltage;
      mismatch.hidden = !different; acknowledge.required = different;
      mismatchText.textContent = different ? `网络标注 ${block.input_net}，采用 ${inputs.nominal.value} V；确认保留这一差异` : "";
    };
    for (const field of Object.values(inputs)) field.oninput = () => { confirmed.checked = false; acknowledge.checked = false; updateSource(); };
    sourceKind.onchange = () => { confirmed.checked = false; updateSource(); };
    if (supplyChoice) supplyChoice.onchange = () => { connectionConfirmation.checked = false; confirmed.checked = false; updateSource(); };
    reference.oninput = () => { confirmed.checked = false; };
    const actions = document.createElement("div"); actions.className = "diagnostic-actions";
    const save = document.createElement("button"); save.type = "submit"; save.innerHTML = '<i data-lucide="check"></i>保存条件';
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "ghost"; cancel.innerHTML = '<i data-lucide="x"></i>取消';
    cancel.onclick = () => { workflow.conditionEditor = null; renderModule(); };
    actions.append(save, cancel); form.appendChild(actions);
    form.onsubmit = async event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      save.disabled = true;
      try {
        const values = Object.fromEntries(fields.filter(([key]) => inputs[key].value !== "").map(([key]) => [key, Number(inputs[key].value)]));
        const source = { kind: sourceKind.value, reference: reference.value.trim(), verified: confirmed.checked,
          network_mismatch_acknowledged: !mismatch.hidden && acknowledge.checked };
        const linked = Boolean(supplyChoice && supplyChoice.value !== "external");
        const choices = linked ? { inputs: { [block.id]: null } } : type === "input" ? { inputs: { [block.id]: { nominal: values.nominal, tolerance: values.tolerance,
          reference: source.reference || (source.kind === "manual" ? "工程师指定" : "试算假设"), source } } }
          : type === "moduleLoad" ? { loads: { [block.id]: { value: values.load, source } } }
          : { conditions: { [type]: { values, source } } };
        if (connections.length) choices.connections = Object.fromEntries(connections.map(link =>
          [link.id, link.id === supplyChoice.value ? "confirmed" : "rejected"]));
        const file = workflow.file;
        const revision = workflow.workspace.revision;
        const workspace = await window.wcca.saveWorkspace(file, workflow.workspace.revision, [], choices);
        if (workflow.file !== file) return;
        workflow.workspace = workspace;
        if (!["input", "moduleLoad"].includes(type)) applyConditionValues(type, workspace.conditions[type].values);
        workflow.conditionEditor = null;
        workflow.conditionNotice = workspace.revision === revision ? "条件未变化，保留当前结果" : linked ? "供电连接已保存，待重新分析" : source.kind === "proposal"
          ? "已保存为试算假设；正式条件仍待确认" : source.verified ? "条件已保存，待重新分析" : "条件已保存，来源仍待确认；待重新分析";
        applyDraft(); renderModule();
      } catch (failure) { errorMessage.textContent = failure.message; save.disabled = false; }
    };
    updateSource(); body.appendChild(form); icons();
  }

  function applyConditionValues(type, values) {
    const ids = { tempMin: "p-temp-min", tempMax: "p-temp-max", rTol: "p-rtol", tcr: "p-tcr", aging: "p-aging", load: "p-load" };
    for (const [key] of conditionFields[type] || []) $(ids[key]).value = values[key] ?? "";
  }

  function renderModule() {
    if (!workflow.moduleId || !workflow.workspace) return;
    const body = $("module-diagnostic-body");
    if (workflow.conditionEditor && body.querySelector("[data-condition-editor]")?.dataset.conditionEditor === workflow.conditionEditor) return;
    const run = findSnapshot(workflow.moduleRunId) || currentSnapshot();
    const model = run?.extraction || overlay.data;
    const results = run?.results || { _issues: Object.values(overlay.blockIssues) };
    const diagnosis = api.moduleDiagnostics(model, results);
    const detail = diagnosis.byBlock[workflow.moduleId];
    if (!detail) { closeModule(); return; }
    const readonly = workflow.moduleReadonly || historicalSnapshot(run);
    const pending = !readonly && run && (workflow.workspace.revision !== snapshotRevision(run) ||
      !api.sameSettings(settingsFromForm(), run.settings));
    const group = diagnosis.groups.find(item => item.id === detail.group_id);
    $("module-diagnostic-title").textContent = `${detail.block.id} · ${detail.block.name || "模块诊断"}`;
    $("module-diagnostic-round").textContent = run
      ? `${run.kind === "legacy" ? "旧版归档" : recordLabel(run)}${readonly ? " · 历史只读" : " · 当轮诊断"}${run.kind === "check" ? " · 无电压结果" : ""}`
      : "待首次分析";
    body.replaceChildren();
    let destination = body;
    const paragraph = (text, className = "") => {
      const row = document.createElement("p"); row.textContent = text; row.className = className; destination.appendChild(row); return row;
    };
    const heading = text => { const title = document.createElement("h3"); title.textContent = text; destination.appendChild(title); };
    const action = (label, icon, callback, disabled = false) => {
      const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
      button.innerHTML = `<i data-lucide="${icon}"></i>`; button.appendChild(document.createTextNode(label));
      button.disabled = disabled; button.onclick = callback; return button;
    };
    const statuses = { blocked: "受上游阻塞", unavailable: "缺少分析条件或模型", risk: "已计算，存在风险", ready: "本轮已完成计算", pending: "尚未分析" };
    const selector = document.createElement("select"); selector.setAttribute("aria-label", "选择模块"); selector.dataset.moduleSelector = "true";
    for (const block of model.blocks || []) selector.add(new Option(`${block.id} · ${block.name || block.output_net || ""}`, block.id));
    selector.value = detail.block.id; selector.onchange = () => openModule(selector.value, null, readonly ? run : false, true);
    body.appendChild(selector);
    paragraph(`${detail.block.input_net || "输入未确认"} 网络 > ${detail.block.name || detail.block.topology} > ${detail.block.output_net || "输出未确认"} 网络`, "module-power-flow");
    paragraph(workflow.conditionEditor && !readonly ? "正在编辑条件，尚未保存" : statuses[detail.status],
      workflow.conditionEditor && !readonly ? "diagnostic-pending" : `diagnostic-state diagnostic-state-${detail.status}`);
    if (pending) paragraph("参数已修改；以上为已保存轮次结果，待重新分析", "diagnostic-pending");
    if (workflow.conditionNotice) paragraph(workflow.conditionNotice, "diagnostic-pending");
    const configurationModel = readonly ? model : api.effectiveExtraction(workflow.workspace);
    const configurationBlock = configurationModel.blocks.find(block => block.id === detail.block.id);
    if (workflow.conditionEditor && !readonly) { renderConditionEditor(body, configurationBlock, configurationModel); return; }
    const summary = api.analysisSummary(readonly ? { ...workflow.workspace, baseline: run.extraction, conditions: run.conditions || {},
      inputChoices: {}, loadChoices: {}, overrides: {}, enrichment: {}, bom: { rows: [] } } : workflow.workspace, run, readonly ? run.settings : settingsFromForm());
    const riskLoad = loadConditionRisks(run, detail.block.id).length > 0;
    const missingConditions = api.blockingProjectConditions(currentConditionAssessment()).filter(task => task.block_ids.includes(detail.block.id));
    for (const risk of detail.issues.filter(issue => issue.severity === "risk")) {
      paragraph(`${pending ? "上次风险：" : ""}${risk.reason}`, "issue-warning");
    }
    if (missingConditions.length || riskLoad) {
      const button = action(riskLoad || readonly ? "查看分析条件" : "补充所缺条件", "settings-2",
        () => riskLoad || readonly ? openAnalysisConditions({ focus: "moduleLoad", blockId: detail.block.id, snapshot: readonly ? run : null })
          : openBlockingConditions(missingConditions[0].key), workflow.busy);
      button.dataset.analysisConditions = "true"; body.appendChild(button);
    }
    const owned = summary.groups.find(group => group.affected_block_ids.includes(detail.block.id));
    if (owned) {
      paragraph(owned.title, "module-task-state");
      for (const check of owned.checks.slice(0, 2)) paragraph(api.checkDescription(check), "muted");
      if (owned.scope !== "model") paragraph("系统负责查找与计算；找不到足够依据时会列为未评估，不需要你逐参数确认。", "muted");
      if (owned.scope !== "model") {
        const button = action(owned.searching ? "查看资料进度" : "只查相关器件资料", "search",
          () => requestResearch(!owned.searching, true, owned.parameters[0] || null), workflow.busy || readonly);
        body.appendChild(button);
        if (!readonly && settingsFromForm().mode === "strict") {
          const trial = action("按现有参数试算", "flask-conical", () => {
            $("analysis-mode").value = "exploratory";
            void analyze();
          }, workflow.busy);
          trial.dataset.analysisTrial = "true"; body.appendChild(trial);
        }
      }
    }
    for (const point of results[detail.block.id] || []) paragraph(`${point.tp_id}：${point.quality === "reference" ? "参考估算 " : ""}${changeValue(point.eva_min)} ~ ${changeValue(point.eva_max)} ${point.unit || "V"}`);
    const quick = document.createElement("div"); quick.className = "diagnostic-devices";
    for (const component of detail.block.components || []) {
      const button = action(component.ref, "square-pen", event => openComponent({ ...component, blockId: detail.block.id }, event, readonly ? run : false));
      button.dataset.componentQuick = component.ref; quick.appendChild(button);
    }
    body.appendChild(quick);
    const diagnostics = document.createElement("details"); diagnostics.className = "module-diagnostic-details";
    const diagnosticTitle = document.createElement("summary"); diagnosticTitle.textContent = "计算与来源明细";
    diagnostics.appendChild(diagnosticTitle); body.appendChild(diagnostics); destination = diagnostics;
    for (const task of readonly ? [] : missingConditions) {
      const button = action(task.title, "settings-2", () => openBlockingConditions(task.key), workflow.busy);
      button.dataset.diagnosticAction = { temperature: "project", powerEntry: "input", moduleLoad: "load" }[task.type];
      destination.appendChild(button);
    }
    const properties = document.createElement("dl");
    for (const [label, value] of [["输入网络", detail.block.input_net], ["输出网络", detail.block.output_net], ["计算模型", detail.block.topology]]) {
      const term = document.createElement("dt"); term.textContent = label;
      const valueElement = document.createElement("dd"); valueElement.textContent = value || "未确认"; properties.append(term, valueElement);
    }
    destination.appendChild(properties);
    if (detail.root_issue) {
      heading(detail.scope === "upstream" ? "阻塞根因" : pending ? "已保存轮次问题" : "当前根因");
      paragraph(`${scopeLabels[api.issueScope(detail.root_issue)]} · ${issueText(detail.root_issue, run)}`);
      const actions = document.createElement("div"); actions.className = "diagnostic-actions";
      const disabled = workflow.busy || readonly;
      if (detail.scope === "upstream") {
        const root = action("定位根因", "locate-fixed", () => openModule(detail.root_block_id, null, readonly ? run : false, true), !detail.root_resolved);
        root.dataset.diagnosticAction = "root"; actions.appendChild(root);
        heading("依赖链");
        const chain = document.createElement("div"); chain.className = "diagnostic-chain";
        for (const [index, id] of detail.chain.entries()) {
          if (index) chain.appendChild(document.createTextNode(" > "));
          const button = action(id, "circuit-board", () => openModule(id, null, readonly ? run : false, true), !diagnosis.byBlock[id]);
          chain.appendChild(button);
        }
        destination.appendChild(chain);
      } else if (detail.scope === "project") {
        const settings = run?.settings || settingsFromForm();
        paragraph(`温度：${settings.tempMin || "未显式填写"} ~ ${settings.tempMax || "未显式填写"} C`);
        paragraph(`温度来源：${sourceLabel(settings.conditionSources?.temperature, conditionValues(settings, "temperature"), settings.reference)}`);
      } else if (detail.scope === "input") {
        paragraph("上游和入口优先由图纸证据确定；不按下游网名补输入。", "muted");
      } else if (detail.scope === "module") {
        paragraph(`提取负载：${detail.block.load_current_a ?? "未提供"} A`);
        paragraph(`项目负载规则：${run?.settings.load || "未显式填写"} A`);
      } else if (detail.scope === "component") {
        const parameters = detail.issues.flatMap(issue => parameterDetails(issue, run));
        for (const parameter of parameters) {
          paragraph(parameter.value === null || parameter.value === undefined ? parameter.action === "value" ? "当轮数值：未填写" : "旧轮次未记录数值快照"
            : `当轮数值：${changeValue(parameter.value, parameter.unit)}`);
          for (const check of parameter.checks) paragraph(check.message, "muted");
          const button = action(readonly ? `查看${parameter.label}` : parameter.action_label, parameter.action === "value" ? "square-pen" : "file-search",
            event => openParameter(parameter, event, readonly ? run : false), workflow.busy);
          button.dataset.parameterAction = parameter.action; button.dataset.parameterKey = parameter.key; actions.appendChild(button);
        }
        if (!parameters.length) {
          const button = action("联网补参", "search", () => { closeModule(); void requestResearch(false, true); }, disabled);
          button.dataset.diagnosticAction = "research"; actions.appendChild(button);
        }
      } else if (detail.scope === "model") {
        paragraph("支持模型：可调 Buck、固定输出 LDO、反相电荷泵");
        paragraph("模型状态：待核对；补齐参数不会自动注册新的拓扑");
      }
      destination.appendChild(actions);
    }
    if (detail.scope === "upstream") {
      heading("本模块独立问题");
      const local = detail.issues.filter(issue => api.issueScope(issue) !== "upstream");
      if (local.length) for (const issue of local) paragraph(issueText(issue, run));
      else paragraph("本轮因上游阻塞而未校验");
    }
    for (const point of results[detail.block.id] || []) for (const warning of point.warnings || []) paragraph(`${point.tp_id} · ${warning}`, "issue-warning");
    if (group) {
      heading(`影响范围 · ${group.affected_block_ids.length} 个模块`);
      const affected = document.createElement("div"); affected.className = "diagnostic-chain";
      for (const id of group.affected_block_ids) affected.appendChild(action(id, "circuit-board", () => openModule(id, null, readonly ? run : false, true)));
      destination.appendChild(affected);
    }
    const configurations = document.createElement("details"); configurations.className = "module-configurations";
    const configurationTitle = document.createElement("summary"); configurationTitle.textContent = "已有配置"; configurations.appendChild(configurationTitle);
    const settings = readonly ? run.settings : settingsFromForm();
    const input = api.inputConfiguration(configurationModel, detail.block.id, checkedSupplyGraph(configurationModel, run));
    const configurationRow = (title, text, type, source, values, legacy = "") => {
      const row = document.createElement("div"); row.className = "module-configuration-row";
      const description = document.createElement("p"); description.textContent = `${title}：${text} · ${sourceLabel(source, values, legacy)}`;
      row.appendChild(description);
      if (source?.reference) { const reference = document.createElement("small"); reference.textContent = source.reference; row.appendChild(reference); }
      if (type) {
        const button = action("修改", "square-pen", () => startConditionEditor(type), readonly || workflow.busy);
        button.title = `修改${title}`; button.dataset.conditionEdit = type; row.appendChild(button);
      }
      configurations.appendChild(row);
    };
    configurationRow("分析温度", settings.tempMin !== "" && settings.tempMax !== "" ? `${settings.tempMin} ~ ${settings.tempMax} C` : "未填写", "temperature",
      settings.conditionSources?.temperature, conditionValues(settings, "temperature"), settings.reference);
    if (input.upstream) {
      const row = document.createElement("p"); row.textContent = `输入电源：来自上游 ${input.upstream}`; configurations.appendChild(row);
      if (configurationModel.connections?.some(link => link.to.block_id === detail.block.id)) {
        const button = action("修改供电来源", "plug-zap", () => startConditionEditor("input"), readonly || workflow.busy);
        button.dataset.conditionEdit = "input"; configurations.appendChild(button);
      }
    } else {
      configurationRow("输入电源", input.nominal === null ? "未填写" : `${input.nominal} V / 容差 ${input.tolerance ?? "未提供"}`, "input", input.source,
        { nominal: input.nominal, tolerance: input.tolerance }, input.reference);
      if (input.mismatch) {
        const warning = document.createElement("p"); warning.className = "diagnostic-pending"; warning.dataset.inputMismatch = "true";
        warning.textContent = `网络标注 ${detail.block.input_net} 与采用值 ${input.nominal} V 不一致，${input.source?.network_mismatch_acknowledged &&
          api.conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }) ? "已确认保留差异" : "待核对"}`;
        configurations.appendChild(warning);
      }
    }
    configurationRow("模块负载", configurationBlock.load_current_a === null || configurationBlock.load_current_a === undefined ? "未单独设置" : `${configurationBlock.load_current_a} A`,
      "moduleLoad", configurationBlock.parameter_sources?.load_current_a, { load: configurationBlock.load_current_a });
    configurationRow("共用负载", settings.load === "" ? "未设置" : `${settings.load} A`, "load", settings.conditionSources?.load, conditionValues(settings, "load"), settings.reference);
    configurationRow("电阻共用规格", "容差 / 温漂 / 老化", "resistors", settings.conditionSources?.resistors,
      Object.fromEntries(["rTol", "tcr", "aging"].filter(key => settings[key] !== "").map(key => [key, Number(settings[key])])), settings.reference);
    if (settings.reference) { const legacy = document.createElement("p"); legacy.textContent = `旧版共用备注（未分配）：${settings.reference}`; configurations.appendChild(legacy); }
    destination.appendChild(configurations);
    heading("模块器件");
    const devices = document.createElement("div"); devices.className = "diagnostic-devices";
    const componentRef = detail.issues[0]?.component_ref || detail.issues[0]?.reason?.match(/^(?:器件|电阻|串联器件|必需器件) ([A-Za-z]+\d+[A-Za-z]?)/)?.[1];
    const parameterTargets = detail.issues.flatMap(issue => parameterDetails(issue, run));
    for (const component of detail.block.components || []) {
      const target = parameterTargets.find(parameter => api.canonicalRef(parameter.component_ref) === api.canonicalRef(component.ref));
      const status = target ? target.action === "value" ? target.state === "value_missing" ? "数值待补充" : "数值待修正"
        : target.state === "source_inapplicable" ? "适用性待核对" : "来源待核实" : "待核对";
      const button = action(`${component.ref}${component.ref === componentRef ? " · " + status : ""}`, target?.action === "source" ? "file-search" : "square-pen",
        event => target ? openParameter(target, event, readonly ? run : false)
          : openComponent({ ...component, blockId: detail.block.id, board_id: component.board_id || detail.block.board_id }, event, readonly ? run : false));
      button.dataset.diagnosticComponent = component.ref; devices.appendChild(button);
    }
    destination.appendChild(devices); icons();
  }

  async function openModule(blockId, event, readonly = false, navigate = false, assessment = null) {
    if (!workflow.enabled || !workflow.workspace || !await savePanel()) return;
    const run = typeof readonly === "object" && readonly ? readonly : currentSnapshot();
    const model = run?.extraction || overlay.data;
    const block = model?.blocks?.find(item => item.id === blockId);
    if (!block) return;
    workflow.moduleId = blockId; workflow.moduleRunId = run?.id || null;
    workflow.conditionEditor = null; workflow.conditionNotice = "";
    workflow.moduleReadonly = Boolean(readonly) || historicalSnapshot(run);
    $("component-popover").classList.add("hidden");
    clearSupplyOverlay();
    if (overlay.selectedLocation?.assessmentFocus) {
      clearLocationSelection();
      drawOverlay(overlay.hoverComp);
    }
    workflow.selectedDifference = null; drawConnector();
    if (window.matchMedia("(max-width: 900px)").matches && overlay.detailsVisible) {
      overlay.detailsVisible = false; updateOverlayPanels();
    }
    if (navigate) {
      if (assessment) {
        const { item, risk } = assessment;
        const locator = overlay.imgPath && assessmentLocator(item, block, model, risk);
        if (!locator) {
          const sourceId = [item.source_id, block.source_id].find(id => model.sources?.some(source => source.id === id));
          if (overlay.imgPath && sourceId) {
            locateDrawingEvidence({ source_id: sourceId }, blockId, ["assessment-page", sourceId]);
            workflow.conditionNotice = "没有可用的图纸定位坐标，已打开所属图页。";
          } else workflow.conditionNotice = "没有可用的图纸定位坐标，可在此查看诊断。";
        } else {
          if (!locator.focus.ref && (item.component_ref || item.tp_id)) workflow.conditionNotice = "未记录该位号的坐标，已定位所属支路。";
          clearIssueSelection();
          jumpToLocation(locator.focus, locator.key);
        }
      } else if (run?.id === currentSnapshot()?.id && overlay.blockIssues[blockId]) selectIssueBlock(blockId, true, { openDiagnostic: false });
      else {
        const locations = blockIssueLocations(block, model);
        const location = locations.find(item => item.source_id === overlay.sourceId) || locations[0];
        if (location) jumpToLocation(location);
      }
    }
    renderModule();
    $("module-diagnostic").classList.remove("hidden");
    $("module-diagnostic-title").focus({ preventScroll: true });
  }

  function drawComparison() {
    comparisonView = null;
    if (!comparableSnapshot() || !workflow.enabled || !workflow.workspace || !overlay.img?.complete) return;
    const previous = previousSnapshot();
    if (!previous) return;
    const canvas = $("comparison-canvas");
    canvas.width = overlay.img.naturalWidth; canvas.height = overlay.img.naturalHeight;
    const issues = api.assessmentIssueIndex(previous.results._issues).blocks;
    const blockIssues = collectOverlayIssues(previous.extraction, issues, checkedSupplyGraph(previous.extraction, previous));
    const results = {};
    for (const list of Object.values(previous.results.results || previous.results)) {
      if (!Array.isArray(list)) continue;
      for (const point of list) if (point.tp_id) results[point.block_id ? `${point.block_id}:${point.tp_id}` : point.tp_id] = point;
    }
    const view = { ...overlay, data: previous.extraction, canvas, ctx: canvas.getContext("2d"),
      run: previous, hoverComp: null, resultMode: previous.settings.mode,
      components: collectOverlayComponents(previous.extraction, overlay.sourceId), results, blockIssues,
      issueFrames: (previous.extraction.blocks || []).filter(block => blockIssues[block.id])
        .flatMap(block => blockIssueLocations(block, previous.extraction))
        .filter(location => !previous.extraction.sources?.length || location.source_id === overlay.sourceId),
      selectedLocation: routeComparisonFocus?.id === previous.id ? routeComparisonFocus.location : null,
      selectedIssueBlockId: "", flashBlockId: "", blinkOn: true };
    comparisonView = view;
    drawOverlay(null, view);
    canvas.style.width = canvas.width * overlay.scale + "px";
    canvas.style.height = canvas.height * overlay.scale + "px";
    drawConnector();
  }

  async function openArchive(file, submitted = false) {
    if (!workflow.enabled) return;
    const [{ workspace, legacy }, documents] = await Promise.all([
      window.wcca.openWorkspace(file), window.wcca.readWorkspaceDocuments(file),
    ]);
    if (state.jsonPath !== file) return;
    if (routeView?.file !== file) {
      $("calculation-route-panel").hidden = true;
      routeView = null;
      routeComparisonFocus = null;
    }
    const fingerprint = file.replace(/[\\/][^\\/]+$/, "").split(/[\\/]/).pop();
    const pending = workflow.pendingPreparation;
    const preparation = submitted && pending?.fingerprint === fingerprint && pending.sequence === state.sourceSequence ? pending : null;
    if (preparation) workflow.pendingPreparation = null;
    workflow.reusedRecognition = Boolean(preparation?.reused);
    workflow.automatic = null; workflow.preparing = null; workflow.preparationNotice = ""; workflow.delivery = null;
    $("schematic-modules").open = false;
    $("schematic-devices").open = false;
    $("schematic-test-points").open = false;
    supplySelection = null;
    $("component-popover").classList.add("hidden");
    overlay.detailsVisible = false;
    clearError();
    workflow.file = file; workflow.workspace = workspace;
    workflow.documents = documents;
    workflow.legacy = legacy;
    closeModule();
    workflow.failure = "";
    workflow.panelId = null; workflow.panelWorkspace = null;
    document.body.classList.add("has-workspace");
    overlay.data = api.effectiveExtraction(workspace);
    workflow.currentId = workflow.reusedRecognition ? null : savedSnapshot()?.id || null;
    workflow.previousId = null;
    const settings = latestSnapshot()?.settings;
    const preferredMode = $("analysis-mode").value || "automatic";
    for (const [id, key] of [["p-temp-min", "tempMin"], ["p-temp-max", "tempMax"], ["p-rtol", "rTol"],
      ["p-tcr", "tcr"], ["p-aging", "aging"], ["p-load", "load"], ["analysis-mode", "mode"], ["parameter-reference", "reference"]]) {
      $(id).value = settings?.[key] ?? (key === "mode" ? preferredMode : "");
    }
    for (const [type, entry] of Object.entries(workspace.conditions || {})) applyConditionValues(type, entry.values);
    if (workflow.currentId) showRun(workflow.currentId);
    else { applyDraft(); renderResearch(); }
    renderImportStep();
    if (preparation) await prepareAssessment();
  }

  async function openReport(snapshotId) {
    try {
      const file = workflow.file;
      const report = workflow.delivery?.snapshot_id === snapshotId ? workflow.delivery
        : await window.wcca.reportWorkspace(file, snapshotId);
      if (workflow.file !== file) return;
      workflow.viewedReport = { file, snapshotId };
      $("generated-report-path").textContent = report.path || "已保存结果的预览（未写入档案）";
      $("generated-report-path").title = report.path || "";
      $("generated-report-content").innerHTML =
        (report.notice ? mdToHtml(`> ${report.notice}\n\n`) : "") + mdToHtml(report.content);
      $("generated-report").showModal();
    } catch (failure) { error(failure); }
  }

  async function saveChoices(choices) {
    try {
      if (historicalSnapshot()) throw new Error("历史轮次只读，请切回当前检查或最新轮次调整");
      const file = workflow.file;
      if (workflow.busy || workflow.automatic?.phase === "running" || !await savePanel() || workflow.file !== file) return;
      const workspace = await window.wcca.saveWorkspace(file, workflow.workspace.revision, [], choices);
      if (workflow.file !== file) return;
      workflow.workspace = workspace;
      if (choices.connections &&
          !api.effectiveExtraction(workflow.workspace).connections?.some(link => link.status === "pending")) overlay.detailsVisible = false;
      applyDraft();
    } catch (failure) { error(failure); }
  }

  async function prepareNavigation() {
    if (!workflow.enabled) return true;
    if (workflow.busy || workflow.automatic?.phase === "running") {
      error(new Error("本轮正在计算，请完成后再切换档案")); return false;
    }
    return routeReadyToAnalyze() && savePanel();
  }

  function reset() {
    if (!workflow.enabled) return;
    $("calculation-route-panel").hidden = true;
    $("btn-calculation-route").hidden = true;
    routeView = null;
    routeComparisonFocus = null;
    updateRouteDock();
    workflow.workspace = null; workflow.file = null; workflow.currentId = null; workflow.previousId = null; workflow.panelId = null;
    renderModuleBrowser();
    workflow.comparison = null; workflow.selectedDifference = null; drawConnector();
    workflow.automatic = null; workflow.preparing = null; workflow.pendingPreparation = null; workflow.preparationNotice = "";
    workflow.reusedRecognition = false;
    workflow.delivery = null; workflow.legacy = null;
    supplySelection = null;
    comparisonView = null; workflow.panelMarker = null; workflow.panelRun = null;
    $("assessment-delivery").classList.add("hidden");
    $("assessment-delivery").replaceChildren();
    delete $("assessment-delivery").dataset.assessmentView;
    closeModule();
    $("component-popover").classList.add("hidden");
    document.body.classList.remove("has-workspace");
    $("workbench-source-options").open = false;
    $("workbench-tools").open = false;
    overlay.detailsVisible = false;
    clearError();
  }

  async function submitSources(sequence) {
    if ($("btn-add-bom").getAttribute("aria-busy") === "true") throw new Error("BOM 正在准备，请完成后再提交");
    const selection = state.pdfSelection;
    const additional = state.additionalSources;
    const purposes = JSON.stringify(state.sourcePurposes);
    const current = () => sequence === state.sourceSequence && state.pdfSelection === selection &&
      state.additionalSources === additional && JSON.stringify(state.sourcePurposes) === purposes;
    const base = selection ? state.previewSources : state.imagePaths.map(imagePath => ({
      imagePath, name: imagePath.split(/[\\/]/).pop() }));
    const sources = [...base, ...additional].map(source => {
      const key = source.pdf ? `${source.pdf.doc_fp}:${source.pdf.page_no}` : source.imagePath;
      return { imagePath: source.imagePath, name: source.name, pdf: source.pdf, localHint: source.localHint,
        purpose: state.sourcePurposes[key] || source.purpose || "circuit" };
    }).filter(source => source.purpose !== "ignore");
    const upstream = await preparePdfUpstream(selection, sources, current);
    if (!upstream || !current()) {
      if (sequence === state.sourceSequence) log("[PDF 追溯] 选页准备已取消或范围已更改，本次未提交。");
      return;
    }
    const notices = new Map();
    for (const { from, reference, reason } of upstream.unresolved) {
      if (!notices.has(from)) notices.set(from, []);
      const pageNotices = notices.get(from);
      if (!pageNotices.some(item => item.reference === reference && item.reason === reason)) pageNotices.push({ reference, reason });
    }
    const submitted = [...sources, ...upstream.additions].map(source => {
      const pageNotices = source.purpose === "circuit" && source.pdf?.doc_fp === selection?.docFp
        ? notices.get(source.pdf?.page_no) : null;
      return pageNotices?.length
        ? { ...source, pdf: { ...source.pdf, upstream_unresolved: pageNotices.slice(0, 32) } } : source;
    });
    const result = await window.wcca.sendSourcesToCopilot(submitted);
    if (!current()) return;
    state.activeTask = result.fingerprint; state.awaitingSubmit = false;
    workflow.pendingPreparation = { fingerprint: result.fingerprint, sequence, reused: result.alreadyDone === true };
    $("workbench-source-options").open = false;
    if (result.status) handleStatus(result.status);
    if (result.alreadyDone) {
      log("[识别] 已复用识图档案，未重新提交识图");
      await loadJson(result.existingJson, { submitted: true });
    } else {
      $("workflow-status").textContent = "识别已提交，等待电路和 BOM 结果";
      const hints = result.pdf_hints_summary;
      if (hints) log(`[PDF 预处理] ${hints.usable}/${hints.pages} 页有可用文本线索，提取 ${hints.bomRows} 条 BOM 行；按原图核对，不自动采用参数`);
      log(`[识别] 已提交 ${submitted.filter(source => source.purpose === "circuit").length} 张电路图、${submitted.filter(source => source.purpose === "bom").length} 张 BOM；等待实际接管`);
    }
    renderImportStep();
  }

  async function addBom() {
    try {
      if (workflow.workspace) throw new Error("当前任务已有识别基线；请先选择新电路图后再添加 BOM");
      if (!state.pdfSelection && !state.imagePaths.length) throw new Error("请先选择电路图，再添加关联的 BOM");
      const sequence = state.sourceSequence;
      const selection = state.pdfSelection;
      const current = () => state.sourceSequence === sequence && state.pdfSelection === selection && !workflow.workspace && state.awaitingSubmit;
      const file = await window.wcca.pickFile([{ name: "BOM PDF 或图片", extensions: ["pdf", "png", "jpg", "jpeg", "bmp"] }]);
      if (!file || !current()) return;
      const name = file.split(/[\\/]/).pop();
      const sources = [];
      if (/\.pdf$/i.test(file)) {
        const info = await window.wcca.pdfOpen(file);
        if (!current()) return;
        pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
        const doc = await pdfjsLib.getDocument({ data: Uint8Array.from(atob(info.base64), value => value.charCodeAt(0)) }).promise;
        const budget = pdfTextBudget();
        try {
          for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
            if (!current()) return;
            $("workflow-status").textContent = `准备 BOM 第 ${pageNo}/${doc.numPages} 页`;
            const page = await doc.getPage(pageNo);
            const canvas = document.createElement("canvas");
            try {
              if (!current()) return;
              const base = page.getViewport({ scale: 1 });
              const viewport = page.getViewport({ scale: Math.min(2400 / base.width, 2400 / base.height, 3) });
              canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
              await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
              if (!current()) return;
              const saved = await window.wcca.pdfSavePage(info.docFp, pageNo, canvas.toDataURL("image/png").split(",")[1], file);
              if (!current()) return;
              const localHint = await readLocalPdfHints(page, info.docFp, pageNo, budget);
              if (!current()) return;
              sources.push({ imagePath: saved.imagePath, name: `${name} · 第 ${pageNo} 页`,
                purpose: "bom", pdf: { doc_fp: info.docFp, page_no: pageNo, name }, localHint });
            } finally { canvas.width = canvas.height = 0; page.cleanup(); }
          }
        } finally { await doc.destroy(); }
      } else sources.push({ imagePath: file, name, purpose: "bom" });
      if (!current()) return;
      state.additionalSources.push(...sources);
      renderSourceList();
      $("workflow-status").textContent = `已添加 ${state.additionalSources.length} 张 BOM 来源`;
    } catch (failure) { error(failure); }
  }

  window.WorkflowUI = { get enabled() { return workflow.enabled; }, get state() { return workflow; }, comparison,
    selectDifference, drawConnector, changeNumber, issueText, supplyOverlay, clearSupplyOverlay, checkedSupplyGraph,
    openArchive, openComponent, openOverlayTarget, openModule, renderIssueGroups, saveChoices, drawComparison, reset, analyze, submitSources, prepareNavigation,
    renderImportStep, clearError, showError: error };
  window.wcca.workflowInfo().then(info => {
    workflow.enabled = !info.legacy;
    document.body.classList.toggle("legacy-workflow", info.legacy);
    if (!workflow.enabled) return;
    $("schematic-and-route").append(document.querySelector("#tab-overlay .overlay-container"),
      $("calculation-route-splitter"), $("calculation-route-panel"));
    overlay.detailsVisible = false;
    updateOverlayPanels();
    $("workbench-source-actions").append($("btn-add-bom"), $("btn-pdf-pages"), $("image-path"));
    $("workbench-source-options").append($("image-preview"), $("source-list"), $("source-hint"), $("pdf-render-status"));
    $("workbench-analysis-options").append($("analysis-mode").parentElement, $("btn-parameter-research"), $("parameter-research-status"));
    $("workbench-view-controls").append($("btn-overlay-details"), $("btn-archive"), $("btn-zoom-actual"));
    $("workbench-view-options").append($("overlay-status"), document.querySelector("#workflow-results .overlay-legend"));
    for (const item of $("workbench-view-options").querySelectorAll(".legend-item")) {
      if (item.textContent.includes("知识库") || item.textContent.includes("型号")) item.hidden = true;
    }
    $("workbench-log").appendChild($("log"));
    $("workbench-system-options").appendChild($("btn-env"));
    $("btn-env").textContent = "API 配置";
    $("btn-copilot").classList.remove("ghost");
    $("btn-copilot").textContent = "开始分析";
    $("btn-new-schematic").onclick = $("btn-replace-schematic").onclick = () => $("btn-import-schematic").onclick();
    $("btn-choose-pdf-pages").onclick = () => $("btn-pdf-pages").click();
    const tools = $("workbench-tools");
    document.addEventListener("click", event => {
      if (tools.open && (!tools.contains(event.target) || event.target.closest("button:not(:disabled)"))) tools.open = false;
    });
    tools.addEventListener("keydown", event => {
      if (event.key === "Escape" && tools.open) {
        event.stopPropagation();
        tools.open = false; tools.querySelector("summary").focus();
      }
    });
    let display = "focus";
    try {
      const saved = localStorage.getItem("wcca-overlay-display");
      if (["focus", "all", "none"].includes(saved)) display = saved;
    } catch {}
    setOverlayDisplay(display, false);
    $("overlay-display").onchange = event => setOverlayDisplay(event.currentTarget.value);
    renderImportStep();
    $("btn-reanalyze").onclick = () => analyze();
    $("btn-auto-assess").onclick = () => startAssessment({ resume: waitingForConditions() });
    $("btn-calculation-route").onclick = openCalculationRoute;
    $("calculation-route-close").onclick = closeCalculationRoute;
    $("calculation-route-discard").onclick = discardRouteInput;
    $("calculation-route-target").onchange = event => {
      const select = event.currentTarget;
      if (routeView.saving) { select.value = routeView.target; return; }
      routeView.target = select.value; routeView.node = "";
      routeMessage("");
      renderCalculationRoute(true);
    };
    $("calculation-route-analyze").onclick = () => {
      if (routeReadyToAnalyze()) return startAssessment({ finish: true, resume: waitingForConditions() });
    };
    const splitter = $("calculation-route-splitter"), routeSurface = $("schematic-and-route");
    const below = () => routeSurface.classList.contains("route-below");
    splitter.onpointerdown = event => {
      if (event.button !== 0) return;
      splitter.setPointerCapture(event.pointerId);
      const start = event.clientY, height = $("calculation-route-panel").offsetHeight;
      splitter.onpointermove = move => {
        if (below()) routeSurface.style.setProperty("--route-height", `${height + start - move.clientY}px`);
        else routeSurface.style.setProperty("--route-width", `${routeSurface.getBoundingClientRect().right - move.clientX}px`);
      };
    };
    splitter.onlostpointercapture = () => { splitter.onpointermove = null; };
    splitter.onkeydown = event => {
      const directions = below() ? { ArrowDown: -1, ArrowUp: 1 } : { ArrowRight: -1, ArrowLeft: 1 };
      if (!directions[event.key]) return;
      event.preventDefault();
      const panel = $("calculation-route-panel");
      routeSurface.style.setProperty(below() ? "--route-height" : "--route-width",
        `${(below() ? panel.offsetHeight : panel.offsetWidth) + directions[event.key] * 24}px`);
    };
    window.matchMedia("(max-width: 900px)").addEventListener("change", updateRouteDock);
    window.wcca.onDocumentStatus(update => {
      if (update.file !== workflow.file) return;
      workflow.documents = update.documents; renderDocuments();
    });
    $("btn-module-conditions").onclick = () => openAnalysisConditions();
    for (const [id, type] of [["btn-temperature-config", "temperature"], ["btn-resistor-config", "resistors"], ["btn-load-config", "load"]]) {
      $(id).onclick = async () => { await openModule(workflow.workspace?.baseline.blocks[0]?.id); startConditionEditor(type); };
    }
    $("module-diagnostic-close").onclick = closeModule;
    $("btn-parameter-research").onclick = () => requestResearch(false, true);
    $("research-close").onclick = () => $("parameter-research-dialog").close();
    $("research-retry").onclick = () => requestResearch(true, false, workflow.researchFocus);
    $("research-adopt").onclick = async () => {
      try {
        const file = workflow.file;
        if (!file || workflow.busy || workflow.automatic?.phase === "running" || !await savePanel() || workflow.file !== file) return;
        const selections = Array.from(document.querySelectorAll("[data-research-group]:checked")).map(input => ({
          group_id: input.dataset.researchGroup, candidate_index: Number(document.querySelector(`[data-research-candidate="${input.dataset.researchGroup}"]`).value) }));
        const workspace = await window.wcca.approveWorkspaceResearch(file, workflow.workspace.revision, selections);
        if (workflow.file !== file) return;
        workflow.workspace = workspace;
        applyDraft(); renderPanel(); renderResearch();
      } catch (failure) { $("research-error").textContent = failure.message; }
    };
    window.wcca.onWorkspaceEnriched(update => {
      if (update.file !== workflow.file || update.workspace.revision < workflow.workspace.revision) return;
      const dirty = hasPendingEdits();
      workflow.workspace = update.workspace;
      if (historicalSnapshot()) showRun(workflow.currentId); else applyDraft();
      renderResearch();
      if (!dirty) renderPanel();
    });
    $("btn-retry-recognition").onclick = async () => {
      try {
        $("btn-retry-recognition").disabled = true;
        clearError();
        handleStatus(await window.wcca.retryRecognition());
        log("[识别] 已按用户操作重新发送识别请求，等待新的接管确认");
      } catch (failure) { error(failure); }
      finally { $("btn-retry-recognition").disabled = false; }
    };
    window.wcca.onStatusUpdate(status => {
      workflow.backendStatus = status;
      updateAnalysisActions();
      renderConditionOverview();
      renderCalculationRoute();
      const progress = status.progress;
      const job = workflow.workspace?.enrichment?.job;
      if (job?.status === "queued" && progress?.request_id === job.id) {
        $("parameter-research-status").textContent = status.message || progress.message;
        $("research-job-status").textContent = status.message || progress.message;
      }
      if (progress && !workflow.busy && !latestSnapshot()) {
        $("workflow-status").textContent = status.message || progress.message;
      }
    });
    $("btn-add-bom").onclick = () => {
      const button = $("btn-add-bom");
      if (button.disabled) return;
      return withBusy(button, async () => {
        renderImportStep();
        await addBom();
      }).finally(renderImportStep);
    };
    $("component-save").onclick = savePanel;
    $("component-close").onclick = async () => { if (await savePanel()) hideComponent(); };
    bindComponentPanelPosition();
    $("bom-search").oninput = renderSearch;
    $("current-round").onchange = async () => {
      if (!await savePanel()) { $("current-round").value = workflow.currentId; return; }
      $("component-popover").classList.add("hidden");
      if ($("current-round").value) showRun($("current-round").value);
      else showLatest();
    };
    $("previous-round").onchange = () => {
      workflow.previousId = $("previous-round").value;
      routeComparisonFocus = null;
      refreshRounds(); drawOverlay(); drawComparison();
    };
    $("btn-generate-report").onclick = () => openReport(workflow.currentId);
    $("report-close").onclick = () => $("generated-report").close();
    $("report-export").onclick = async () => {
      try {
        const viewed = workflow.viewedReport;
        if (!viewed) return;
        const file = await window.wcca.exportWorkspaceReport(viewed.file, viewed.snapshotId);
        if (file) $("generated-report-path").textContent = file;
      } catch (failure) { error(failure); }
    };
    for (const id of [...Object.keys(hints), "analysis-mode", "parameter-reference"]) $(id).addEventListener("input", () => {
      refreshRounds(); drawOverlay(); drawComparison();
    });
    let synchronizing = false;
    const currentView = document.querySelector(".overlay-canvas-wrapper");
    const previousView = document.querySelector(".comparison-canvas-wrapper");
    for (const [source, target] of [[currentView, previousView], [previousView, currentView]]) {
      source.addEventListener("scroll", () => {
        if (synchronizing || !workflow.previousId) return;
        synchronizing = true; target.scrollLeft = source.scrollLeft; target.scrollTop = source.scrollTop;
        requestAnimationFrame(() => { synchronizing = false; drawConnector(); });
      });
    }
    $("comparison-canvas").onclick = event => {
      if (!comparisonView || comparisonView.run.id !== workflow.previousId || comparisonView.sourceId !== overlay.sourceId) return;
      const target = overlayTargetAt(event, comparisonView);
      if (target) void openOverlayTarget(target, event, comparisonView.run).catch(error);
      else clearSupplyOverlay();
    };
    $("comparison-canvas").onmousemove = event => {
      if (!comparisonView || comparisonView.sourceId !== overlay.sourceId) return;
      const target = overlayTargetAt(event, comparisonView);
      const hover = target?.component || null;
      event.currentTarget.style.cursor = target ? "pointer" : "";
      if (hover === comparisonView.hoverComp) return;
      comparisonView.hoverComp = hover;
      drawOverlay(hover, comparisonView);
    };
    $("comparison-canvas").onmouseleave = event => {
      event.currentTarget.style.cursor = "";
      if (!comparisonView?.hoverComp) return;
      comparisonView.hoverComp = null; drawOverlay(null, comparisonView);
    };
    window.addEventListener("resize", () => { constrainPanel(); drawComparison(); });
    window.addEventListener("keydown", async event => {
      if (event.key !== "Escape" || $("generated-report").open) return;
      closeModule();
      if (!$("component-popover").classList.contains("hidden") && await savePanel()) hideComponent();
    });
    icons();
  }).catch(error);
})();