/* global ComponentWorkspace, state, overlay, $, log, drawOverlay, extractComponents, collectOverlayComponents, collectOverlayIssues, blockIssueLocations, renderJointControls, applyResultsJson, jumpToLocation, updateOverlayPanels, selectIssueBlock */
(function () {
  const api = ComponentWorkspace;
  const workflow = { enabled: false, workspace: null, file: null, currentId: null,
    previousId: null, panelId: null, panelReadonly: false, panelWorkspace: null, pinned: false, busy: false,
    failure: "", comparison: null, selectedDifference: null, backendStatus: null,
    moduleId: null, moduleRunId: null, moduleReadonly: false, conditionEditor: null, conditionNotice: "",
    panelTarget: null, researchFocus: null, evidenceEditing: false, documents: [], projectEditing: false };
  const hints = {
    "p-temp-min": "分析温度下限。当前影响电阻温漂；不代表所有芯片温度特性均已建模。正式分析需要工况依据。",
    "p-temp-max": "分析温度上限。与参考温度共同确定电阻温漂范围，当前主要用于 Buck 反馈电阻。",
    "p-rtol": "电阻容差比例，例如 0.01 表示 1%。仅作为缺少单独容差时的显式批量规则，不覆盖器件已有规格。",
    "p-tcr": "单位 ppm/°C。当前主要用于 Buck 反馈电阻。没有器件依据时，正式模式不会自动采用经验值。",
    "p-aging": "电阻老化漂移比例，例如 0.001 表示 0.1%。应对应项目寿命、工况和验证依据。",
    "p-load": "单位 A。当前主要影响电荷泵和串联元件压降，不会自动重新建模所有稳压器负载特性。",
  };
  const icons = () => window.lucide?.createIcons();
  const currentRun = () => workflow.workspace?.runs.find(run => run.id === workflow.currentId);
  const latestRun = () => workflow.workspace?.runs.at(-1);
  function comparison() {
    let previous = workflow.workspace?.runs.find(run => run.id === workflow.previousId);
    const current = currentRun();
    if (!current) { workflow.comparison = null; return null; }
    const form = settingsFromForm();
    const pending = current.id === latestRun()?.id && (workflow.workspace.revision !== current.revision ||
      JSON.stringify(form) !== JSON.stringify(current.settings));
    if (!previous && pending) previous = current;
    if (!previous) { workflow.comparison = null; return null; }
    const signature = JSON.stringify([workflow.workspace.revision, form, pending]);
    if (workflow.comparison?.previous === previous && workflow.comparison?.savedCurrent === current &&
        workflow.comparison?.signature === signature) return workflow.comparison;
    const draft = pending ? { ...api.beginRun(workflow.workspace, form), number: current.number,
      results: current.results, id: current.id } : current;
    const changes = api.compareRuns(workflow.workspace, previous, draft);
    if (pending) changes.results = [];
    const parameters = new Map(changes.parameters.map(change => [change.id, change]));
    const results = new Map(changes.results.filter(change => change.tp_id)
      .map(change => [JSON.stringify([change.block_id, change.tp_id]), change]));
    const states = new Set(changes.results.filter(change => !change.tp_id || !change.before || !change.after ||
      JSON.stringify(change.before_issues) !== JSON.stringify(change.after_issues)).map(change => change.block_id));
    workflow.comparison = { previous, current: draft, savedCurrent: current, signature, pending, changes, parameters, results, states };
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
    const state = difference.changes.results.find(change => change.block_id === component.blockId && difference.states.has(component.blockId));
    return overlay.layers?.results && state ? { type: "results", id: state.id } : null;
  }

  function changeNumber(component) {
    const selected = selectedChange(component);
    const difference = comparison();
    if (!selected || !difference) return 0;
    const parameters = difference.changes.parameters;
    return selected.type === "parameters" ? parameters.findIndex(change => change.id === selected.id) + 1
      : parameters.length + difference.changes.results.findIndex(change => change.id === selected.id) + 1;
  }

  function changeMarker(model, selected) {
    return collectOverlayComponents(model, overlay.sourceId).find(component => selected.type === "parameters"
      ? JSON.stringify([component.board_id, api.canonicalRef(component.ref)]) === selected.id
      : JSON.stringify([component.blockId, component.ref]) === selected.id);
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

  function drawConnector() {
    const line = $("comparison-change-connector");
    const detail = $("comparison-change-detail");
    if (!line || !detail) return;
    line.classList.add("hidden"); detail.classList.add("hidden");
    const difference = comparison();
    const selected = workflow.selectedDifference;
    if (!difference || !selected || !overlay.layers?.[selected.type]) return;
    const change = selected.type === "parameters" ? difference.parameters.get(selected.id)
      : difference.changes.results.find(item => item.id === selected.id);
    if (!change) return;
    const before = changeMarker(difference.previous.extraction, selected);
    const after = changeMarker(difference.current.extraction, selected);
    detail.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = `${change.ref || change.tp_id || change.block_id} · 第 ${difference.previous.number} 轮 → 第 ${difference.current.number} 轮`;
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
      for (const field of change.fields) addLine(`${field.label}：${changeValue(field.before, field.unit)} → ${changeValue(field.after, field.unit)}`);
      const points = change.block_ids.flatMap(id => difference.current.results[id] || []);
      const issues = (difference.current.results._issues || []).filter(issue => change.block_ids.includes(issue.block_id));
      if (difference.pending) addLine("参数已修改，待重新分析；没有新的计算结果");
      else if (!change.fields.some(field => field.engine)) addLine("未参与当前计算模型");
      else if (!points.length && issues.length) addLine("新轮次仍无法计算：" + issues[0].reason);
      else if (!difference.changes.results.some(item => change.block_ids.includes(item.block_id))) addLine("计算结果未变化");
    } else {
      const interval = (result, issues) => result ? `${changeValue(result.eva_min)} ~ ${changeValue(result.eva_max)} ${result.unit || "V"}`
        : "无法计算" + (issues[0]?.reason ? "：" + issues[0].reason : "／无数值结果");
      addLine("旧：" + interval(change.before, change.before_issues));
      addLine("新：" + interval(change.after, change.after_issues));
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
      const marker = changeMarker(difference.current.extraction, selected) || changeMarker(difference.previous.extraction, selected);
      if (marker) for (const wrapper of document.querySelectorAll(".overlay-canvas-wrapper,.comparison-canvas-wrapper")) {
        wrapper.scrollLeft = Math.max(0, marker.bbox[0] * overlay.scale - wrapper.clientWidth / 2 + marker.bbox[2] * overlay.scale / 2);
        wrapper.scrollTop = Math.max(0, marker.bbox[1] * overlay.scale - wrapper.clientHeight / 2 + marker.bbox[3] * overlay.scale / 2);
      }
    }
    drawConnector();
  }

  async function focusDifference(component) {
    const selected = selectedChange(component);
    if (!selected) { selectDifference(component); return false; }
    if (JSON.stringify(selected) === JSON.stringify(workflow.selectedDifference) &&
        !$("comparison-change-detail").classList.contains("hidden")) return false;
    if (!await savePanel()) return true;
    $("component-popover").classList.add("hidden");
    closeModule();
    selectDifference(component);
    return true;
  }
  const error = value => { $("workflow-status").textContent = value.message || String(value); log(value.message || String(value)); };
  const setBusy = value => {
    workflow.busy = value;
    $("btn-reanalyze").disabled = value || !workflow.workspace;
    $("component-save").disabled = value || workflow.panelReadonly;
    for (const input of $("component-fields").querySelectorAll("input,select,button")) input.disabled = value || workflow.panelReadonly;
    $("current-round").disabled = value;
    $("previous-round").disabled = value;
  };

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

  function refreshRounds() {
    const runs = workflow.workspace?.runs || [];
    for (const [id, selected] of [["current-round", workflow.currentId], ["previous-round", workflow.previousId]]) {
      const select = $(id);
      select.replaceChildren();
      if (id === "previous-round") select.add(new Option("不对比", ""));
      for (const run of runs) select.add(new Option(`第 ${run.number} 轮 · ${run.settings.mode === "strict" ? "正式" : "试算"}`, run.id));
      select.value = selected || "";
      select.disabled = workflow.busy || !runs.length;
    }
    $("btn-generate-report").disabled = workflow.busy || !currentRun();
    const run = currentRun();
    if (run) $("workflow-status").textContent = workflow.workspace.revision !== run.revision ||
      JSON.stringify(settingsFromForm()) !== JSON.stringify(run.settings)
      ? `第 ${run.number} 轮结果 · 参数已修改，待重新分析`
      : `第 ${run.number} 轮 · ${run.results._analysis_status === "complete" ? "计算完成" : run.results._analysis_status === "unavailable"
        ? "不可计算：请补充有据参数或受支持的电路模型" : "存在缺项或不可计算项"}`;
    else $("workflow-status").textContent = "待首次分析";
    $("btn-reanalyze").disabled = workflow.busy || !workflow.workspace;
    $("btn-reanalyze").textContent = runs.length ? "再次分析" : "开始分析";
    const previous = runs.find(item => item.id === workflow.previousId);
    $("comparison-pane").classList.toggle("hidden", !previous);
    $("overlay-workspace").classList.toggle("comparing", Boolean(previous));
    if (previous) {
      const difference = comparison();
      const before = Object.values(previous.results).filter(Array.isArray).flat().filter(point => point.tp_id);
      const after = Object.values(run?.results || {}).filter(Array.isArray).flat().filter(point => point.tp_id);
      const risksBefore = before.filter(point => point.warnings?.length).length + (previous.results._issues || []).length;
      const risksAfter = after.filter(point => point.warnings?.length).length + (run?.results._issues || []).length;
      $("comparison-title").textContent = `第 ${previous.number} 轮 · 只读 · 参数变化 ${difference.changes.parameters.length} · 结果变化 ${difference.changes.results.length} · 问题 ${risksBefore} → ${risksAfter}`;
    }
    if (workflow.failure) $("workflow-status").textContent = `本轮失败，上一轮结果保留：${workflow.failure}`;
    renderSupplyInputs();
    renderConditionOverview();
    renderModule();
  }

  function showRun(id) {
    const run = workflow.workspace.runs.find(item => item.id === id);
    if (!run) return;
    closeModule();
    workflow.currentId = id;
    overlay.data = run.extraction;
    applyResultsJson(JSON.stringify(run.results));
    extractComponents();
    renderJointControls();
    renderSearch();
    drawOverlay();
    refreshRounds();
    drawComparison();
  }

  async function analyze() {
    if (!workflow.workspace || workflow.busy) return;
    if (!await savePanel()) return;
    if ((api.effectiveExtraction(workflow.workspace).connections || []).some(link => link.status === "pending")) {
      error(new Error("跨图连接仍待确认，请先在连接列表核对"));
      return;
    }
    setBusy(true);
    workflow.failure = "";
    $("workflow-status").textContent = "本轮正在计算，上一轮结果保留";
    const settings = settingsFromForm();
    const previous = latestRun();
    log(`[计算] 开始第 ${workflow.workspace.runs.length + 1} 轮${settings.mode === "strict" ? "正式分析" : "方案试算"}；校验参数来源并调用 Python 引擎`);
    try {
      const workspace = await window.wcca.analyzeWorkspace(workflow.file, workflow.workspace.revision, settings);
      if (workflow.file !== state.jsonPath) return;
      workflow.workspace = workspace;
      workflow.previousId = previous?.id || null;
      showRun(workspace.runs.at(-1).id);
      const completed = workspace.runs.at(-1);
      const points = Object.entries(completed.results).filter(([id, value]) => !id.startsWith("_") && Array.isArray(value))
        .reduce((count, [, value]) => count + value.length, 0);
      log(`[计算] 第 ${completed.number} 轮完成：${points} 个 TP 数值、${completed.results._issues?.length || 0} 项缺项或不可计算项；快照已保存`);
      $("component-popover").classList.add("hidden");
    } catch (failure) { workflow.failure = failure.message; log(`[计算] 本轮失败，上一轮结果保留：${failure.message}`); error(failure); }
    finally { setBusy(false); refreshRounds(); }
  }

  function sourceText(property) {
    if (property.conflict) return "来源冲突，待确认";
    if (property.value === null) return "未提供";
    const labels = { schematic: "原图", bom: "BOM", user: "工程师调整", manual: "已核实调整", proposal: "方案假设", datasheet: "规格书" };
    return `${property.source?.verified === false ? "未核实记录" : labels[property.source?.kind] || "待核实来源"}${property.source?.reference ? " · " + property.source.reference : ""}`;
  }

  function researchConditions() {
    const settings = settingsFromForm();
    const number = value => value === "" ? null : Number(value);
    const temperature = { tempMin: number(settings.tempMin), tempMax: number(settings.tempMax) };
    const confirmed = api.conditionConfirmed(settings.conditionSources.temperature, temperature);
    const rule = key => api.conditionConfirmed(settings.conditionSources.resistors, { [key]: number(settings[key]) }) ? number(settings[key]) : null;
    return { temp_min: confirmed ? temperature.tempMin : null, temp_max: confirmed ? temperature.tempMax : null,
      reference: confirmed ? settings.conditionSources.temperature.reference : "",
      load_current_a: api.conditionConfirmed(settings.conditionSources.load, { load: number(settings.load) }) ? number(settings.load) : null,
      bulk: { tol: rule("rTol"), tcr_ppm: rule("tcr"), aging: rule("aging") } };
  }

  function renderResearch() {
    const job = workflow.workspace?.enrichment?.job;
    const historical = currentRun() && currentRun().id !== latestRun()?.id;
    $("btn-parameter-research").disabled = !workflow.workspace || workflow.busy || historical;
    const groups = job?.groups || [];
    const applied = groups.filter(group => group.adopted).length + (job?.cached || 0);
    const pending = groups.filter(group => group.status === "pending" && !group.adopted).length;
    const missing = groups.filter(group => group.status === "missing").length;
    const remaining = groups.reduce((count, group) => count + (group.missing?.length || 0), 0);
    const abandoned = job?.status === "queued" && workflow.backendStatus?.session_id && job.session_id !== workflow.backendStatus.session_id;
    const failed = job?.status === "queued" && workflow.backendStatus?.task_state === "error" && workflow.backendStatus.progress?.request_id === job.id;
    const text = !job ? "未查询" : abandoned ? "上次联网查询已结束，可重新查找缺项" : failed ? "联网查询未完成：" + workflow.backendStatus.message : job.status === "queued" ? `联网补参等待处理：${job.total} 组`
      : `已采用 ${applied} 组 · 待确认 ${pending} 组 · 未找到 ${missing} 组 · 仍缺 ${remaining} 项`;
    $("parameter-research-status").textContent = text;
    $("research-job-status").textContent = text;
    const focus = workflow.researchFocus;
    const matchesFocus = group => focus && group.query.refs.some(ref => api.canonicalRef(ref) === api.canonicalRef(focus.component_ref)) &&
      group.query.required.some(field => field.key === focus.key);
    const hasFocusedGroups = groups.some(matchesFocus);
    const focused = $("research-focus"); focused.replaceChildren(); focused.classList.toggle("hidden", !focus);
    if (focus) {
      const label = document.createElement("span"); label.textContent = `${focus.component_ref} · ${focus.label}${hasFocusedGroups ? "" : " · 当前结果未包含该项，可重新查找"}`;
      const clear = document.createElement("button"); clear.type = "button"; clear.className = "ghost"; clear.textContent = "显示全部建议";
      clear.onclick = () => { workflow.researchFocus = null; renderResearch(); };
      focused.append(label, clear);
    }
    $("research-groups").replaceChildren();
    for (const group of groups) {
      const row = document.createElement("section"); row.className = "research-group";
      row.hidden = hasFocusedGroups && !matchesFocus(group);
      const label = document.createElement("label"); const check = document.createElement("input"); check.type = "checkbox";
      check.dataset.researchGroup = group.id; check.disabled = group.adopted || !group.candidates.length;
      label.append(check, `${group.query.refs.join(", ")} · ${group.adopted ? "已采用" : group.status === "missing" ? "未找到可靠资料" : "待核对型号与工况"}`);
      row.appendChild(label);
      const select = document.createElement("select"); select.dataset.researchCandidate = group.id;
      group.candidates.forEach((candidate, index) => select.add(new Option(`${candidate.manufacturer} / ${candidate.part} / ${candidate.package || "封装待确认"}`, String(index))));
      if (group.selected_candidate !== null && group.selected_candidate !== undefined) select.value = String(group.selected_candidate);
      select.disabled = group.adopted || !group.candidates.length; row.appendChild(select);
      const renderCandidate = () => {
        row.querySelectorAll("p,button").forEach(element => element.remove());
        const candidate = group.candidates[Number(select.value)];
        if (candidate) for (const [key, parameter] of Object.entries(candidate.parameters)) {
          const field = group.query.required.find(field => field.key === key);
          const text = document.createElement("p"); text.textContent = `${field.label}：${parameter.value} ${field.unit} · ${parameter.source.verified ? group.adopted ? "已采用保证值" : "候选保证值，型号待确认" : "典型值或工况待核实"}`;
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
      };
      select.onchange = renderCandidate; renderCandidate();
      $("research-groups").appendChild(row);
    }
    $("research-adopt").disabled = !pending || workflow.busy || historical;
    $("research-retry").disabled = workflow.busy || historical;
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

  async function requestResearch(force = false, show = false, focus = null) {
    if (!workflow.workspace || workflow.busy || !await savePanel()) return;
    if (currentRun() && currentRun().id !== latestRun()?.id) { error(new Error("历史轮次只读，请切回最新轮次补参")); return; }
    try {
      workflow.researchFocus = focus;
      const file = workflow.file;
      const workspace = await window.wcca.researchWorkspace(file, workflow.workspace.revision, researchConditions(), force);
      if (workflow.file !== file) return;
      workflow.workspace = workspace; renderResearch();
      if (show) $("parameter-research-dialog").showModal();
    } catch (failure) { log(`[补参] ${failure.message}`); $("research-error").textContent = failure.message; }
  }

  function renderPanel() {
    const workspace = workflow.panelWorkspace || workflow.workspace;
    if (!workspace || !workflow.panelId) return;
    const device = api.components(workspace).find(item => item.id === workflow.panelId);
    if (!device) return;
    $("component-title").textContent = device.ref;
    $("component-round").textContent = workflow.panelReadonly ? "历史轮次 · 只读" : "当前调整草稿";
    $("component-fields").replaceChildren();
    $("component-error").textContent = "";
    $("component-save-status").textContent = "";
    $("component-save").parentElement.hidden = false;
    $("component-save").parentElement.classList.remove("hidden");
    $("component-popover").classList.remove("evidence-mode");
    const fields = api.calculationProperties(workspace, device.id);
    const advanced = document.createElement("details"); advanced.className = "component-advanced";
    const advancedTitle = document.createElement("summary"); advancedTitle.textContent = "来源与高级参数";
    advanced.appendChild(advancedTitle);
    if (workflow.panelTarget) {
      const notice = document.createElement("p"); notice.className = "parameter-summary";
      notice.textContent = workflow.panelTarget.action === "source" ? "当前数值保留，适用资料待补充" : workflow.panelTarget.summary;
      $("component-fields").appendChild(notice);
    }
    const metadata = document.createElement("div"); metadata.className = "component-metadata";
    for (const property of api.properties(workspace, device.id).filter(property => ["part", "manufacturer", "part_number", "package"].includes(property.key))) {
      if (property.value === null) continue;
      const row = document.createElement("p"); row.textContent = `${property.label}：${property.value} · ${sourceText(property)}`;
      metadata.appendChild(row);
    }
    $("component-fields").appendChild(metadata);
    if (!fields.length) {
      const message = document.createElement("p"); message.textContent = "当前计算模型未使用此器件参数";
      $("component-fields").appendChild(message);
    }
    for (const property of fields) {
      const row = document.createElement("div");
      row.className = "component-property";
      if (workflow.panelTarget?.key === property.key) {
        row.classList.add("parameter-target"); row.dataset.parameterTarget = property.key;
      }
      const label = document.createElement("label");
      label.textContent = `${property.label}${property.unit ? ` (${property.unit})` : ""}`;
      const input = ["boolean", "choice"].includes(property.type) ? document.createElement("select") : document.createElement("input");
      input.dataset.property = property.key;
      if (property.type === "boolean") {
        input.add(new Option("未提供", "")); input.add(new Option("是", "true")); input.add(new Option("否", "false"));
      } else if (property.type === "choice") {
        for (const [value, label] of Object.entries(property.choices)) input.add(new Option(label, value));
      } else input.type = property.type === "number" ? "number" : "text";
      if (property.type === "number") input.step = "any";
      input.value = property.value === null ? "" : String(property.value);
      input.placeholder = "未提供";
      input.disabled = workflow.panelReadonly || workflow.busy;
      input.dataset.original = input.value;
      input.dataset.baseline = property.baseline === null ? "" : String(property.baseline);
      label.appendChild(input);
      const reset = document.createElement("button");
      reset.type = "button"; reset.className = "icon-button ghost";
      reset.dataset.resetFor = property.key;
      reset.setAttribute("aria-label", `恢复 ${property.label} 最初识别值`);
      reset.title = "恢复最初识别值";
      reset.innerHTML = '<i data-lucide="rotate-ccw"></i>';
      reset.hidden = !property.modified || workflow.panelReadonly;
      input.oninput = () => { reset.hidden = workflow.panelReadonly || input.value === input.dataset.baseline; };
      reset.onclick = () => { input.value = input.dataset.baseline; input.dataset.reset = "true"; reset.hidden = true; };
      const source = document.createElement("small");
      source.className = property.conflict ? "issue-warning" : "muted";
      source.textContent = `${property.effect === "numeric" ? "数值参数" : "模型条件"} · ${sourceText(property)}`;
      const rule = researchConditions().bulk[property.key];
      if (property.value === null && !property.conflict && Number.isFinite(rule)) {
        source.textContent = `电阻共用规格：${rule} ${property.unit} · ${workflow.workspace.conditions?.resistors?.source.reference || ""}`;
      }
      const technical = ["kind", "reference", "verified"].includes(property.key) || property.key === "fitted" && property.value !== false;
      row.append(label, reset);
      if (technical) row.appendChild(source);
      else {
        const record = document.createElement("p"); record.className = "component-source-record";
        record.textContent = `${property.label} · ${source.textContent}`; advanced.appendChild(record);
      }
      (technical ? advanced : $("component-fields")).appendChild(row);
    }
    if (workflow.panelTarget?.action === "source") renderEvidencePanel(device, advanced);
    $("component-fields").appendChild(advanced);
    $("component-save").disabled = workflow.panelReadonly || workflow.busy || !fields.length;
    icons();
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
      workflow.workspace = await window.wcca.saveWorkspace(workflow.file, workflow.workspace.revision, edits);
      applyDraft();
      renderPanel();
      $("component-save-status").textContent = "已保存 · 待重新计算";
      return true;
    } catch (failure) { $("component-error").textContent = failure.message; return false; }
  }

  function parameterDetails(issue, run = currentRun()) {
    if (!workflow.workspace) return [];
    const workspace = run ? { ...workflow.workspace, baseline: run.extraction, bom: { rows: [] }, overrides: {}, enrichment: {} } : workflow.workspace;
    return api.parameterDiagnostics(workspace, issue).map(detail => ({ ...detail, run_id: run?.id, run_number: run?.number }));
  }

  function issueText(issue, run = currentRun()) {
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
    const run = workflow.workspace.runs.find(run => run.id === detail.run_id);
    if (!workflow.panelReadonly && !detail.legacy && detail.state === "source_unverified" &&
        run?.revision === workflow.workspace.revision && detail.checks.length && detail.checks.every(check => allowed.includes(check.code))) {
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
      workflow.panelReadonly ? workflow.workspace.runs.find(run => run.id === detail.run_id) : false);
    const back = document.createElement("button"); back.type = "button"; back.className = "ghost";
    back.innerHTML = '<i data-lucide="arrow-left"></i>返回模块';
    back.onclick = () => openModule(detail.block_id, null, workflow.panelReadonly ? workflow.workspace.runs.find(run => run.id === detail.run_id) : false);
    actions.appendChild(research);
    if (!container) actions.append(properties, back);
    section.appendChild(actions); body.appendChild(section);
    if (!container) $("component-save").disabled = true;
    icons();
  }

  async function openComponent(marker, event, readonly = false, target = null) {
    if (!workflow.enabled || !workflow.workspace || !await savePanel()) return;
    const run = typeof readonly === "object" ? readonly : currentRun();
    workflow.panelReadonly = Boolean(readonly) || Boolean(run && run.id !== latestRun()?.id);
    workflow.panelWorkspace = workflow.panelReadonly && run
      ? { ...workflow.workspace, overrides: run.overrides || {}, enrichment: run.enrichment || {} } : null;
    const candidates = api.components(workflow.panelWorkspace || workflow.workspace);
    const device = candidates.find(item => (!marker.board_id || item.board === marker.board_id) && item.members.some(member => member.component.ref === marker.ref &&
      (!marker.blockId || member.block_id === marker.blockId))) || candidates.find(item => item.ref === api.canonicalRef(marker.ref));
    if (!device) return;
    closeModule();
    workflow.panelId = device.id;
    workflow.panelTarget = target;
    workflow.evidenceEditing = false;
    if (!workflow.panelReadonly && device.locations.length) {
      const location = device.locations.find(item => item.source_id === overlay.sourceId &&
        (!marker.bbox || JSON.stringify(item.bbox) === JSON.stringify(marker.bbox))) || device.locations[0];
      jumpToLocation({ ...location, blockId: marker.blockId || marker.block_id }, JSON.stringify(["device", device.id, location.source_id]));
    }
    renderPanel();
    const panel = $("component-popover");
    panel.classList.remove("hidden");
    const width = Math.min(380, window.innerWidth - 24);
    panel.style.width = width + "px";
    const height = Math.min(panel.getBoundingClientRect().height, window.innerHeight - 24);
    panel.style.left = Math.max(12, Math.min(event?.clientX + 16 || window.innerWidth - width - 16, window.innerWidth - width - 12)) + "px";
    panel.style.top = Math.max(12, Math.min(event?.clientY + 12 || 80, window.innerHeight - height - 12)) + "px";
    panel.classList.toggle("pinned", workflow.pinned);
    if (target?.action === "value") {
      const input = Array.from($("component-fields").querySelectorAll("[data-property]")).find(field => field.dataset.property === target.key);
      input?.closest(".component-property")?.scrollIntoView({ block: "nearest" });
      if (!input?.disabled) input?.focus({ preventScroll: true });
    }
    drawConnector();
  }

  function constrainPanel() {
    const panel = $("component-popover");
    if (panel.classList.contains("hidden")) return;
    panel.style.width = Math.min(380, window.innerWidth - 24) + "px";
    if (workflow.pinned) { panel.style.left = ""; return; }
    const bounds = panel.getBoundingClientRect();
    panel.style.left = Math.max(12, Math.min(bounds.left, window.innerWidth - bounds.width - 12)) + "px";
    panel.style.top = Math.max(12, Math.min(bounds.top, window.innerHeight - bounds.height - 12)) + "px";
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
      button.textContent = `${device.ref} · ${fields.find(property => property.key === "part_number")?.value || fields.find(property => property.key === "part")?.value || "未提供型号"}${device.locations.length ? "" : " · 未定位"}`;
      button.onclick = async event => {
        if (!await savePanel()) return;
        if (device.locations[0]) jumpToLocation(device.locations[0]);
        await openComponent({ ref: device.ref }, event);
      };
      $("component-search-results").appendChild(button);
    }
  }

  function renderSupplyInputs() {
    const container = $("workflow-supply-inputs");
    container.replaceChildren();
    if (!workflow.workspace) return;
    const historical = currentRun() && currentRun().id !== latestRun()?.id;
    const model = historical ? currentRun().extraction : api.effectiveExtraction(workflow.workspace);
    const details = document.createElement("details");
    const summary = document.createElement("summary"); summary.textContent = "已有输入配置";
    details.appendChild(summary);
    for (const block of model.blocks || []) {
      const previous = model.external_inputs?.find(entry => entry.block_id === block.id);
      if (!previous) continue;
      const connected = (model.connections || []).some(link => link.status === "confirmed" && link.to.block_id === block.id) ||
        model.blocks.some(parent => parent.id !== block.id && parent.source_id === block.source_id && parent.output_net === block.input_net);
      if (connected) continue;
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
  }

  function renderIssueGroups(issueMap) {
    const diagnosis = api.moduleDiagnostics(overlay.data, { ...currentRun()?.results, _issues: Object.values(issueMap) });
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

  function renderConditionOverview() {
    const container = $("condition-overview");
    container.replaceChildren();
    if (!workflow.workspace) return;
    const historical = currentRun() && currentRun().id !== latestRun()?.id;
    const settings = historical ? currentRun().settings : settingsFromForm();
    const snapshot = historical ? { ...workflow.workspace, baseline: currentRun().extraction,
      conditions: currentRun().conditions || {}, inputChoices: {}, loadChoices: {}, overrides: {}, enrichment: {}, bom: { rows: [] } } : workflow.workspace;
    const todos = api.conditionTodos(snapshot, settings);
    $("btn-module-conditions").disabled = workflow.busy;
    for (const [type, id] of [["temperature", "temperature-source-status"], ["resistors", "resistor-source-status"], ["load", "load-source-status"]]) {
      const values = conditionValues(settings, type);
      $(id).textContent = sourceLabel(settings.conditionSources?.[type], values, settings.reference);
    }
    $("legacy-condition-note").hidden = !settings.reference;
    $("legacy-condition-note-text").textContent = settings.reference || "";
    if (!todos.length) return;
    const actionable = todos.filter(todo => todo.type !== "model");
    if (!actionable.length) return;
    const summary = document.createElement("p"); summary.className = "analysis-condition-summary";
    summary.textContent = `${historical ? "历史条件" : "分析条件尚未完整"} · ${actionable.length} 项`;
    summary.dataset.conditionTodo = actionable.some(todo => todo.type === "temperature") ? "temperature" : "conditions";
    const button = document.createElement("button"); button.type = "button"; button.className = "ghost";
    button.textContent = historical ? "查看条件" : "统一设置"; button.onclick = () => openAnalysisConditions();
    summary.appendChild(button); container.appendChild(summary);
  }

  function startConditionEditor(type) {
    if (workflow.busy || workflow.moduleReadonly) return;
    void openAnalysisConditions(type);
  }

  async function openAnalysisConditions(focus = null) {
    if (!workflow.workspace || workflow.busy || !await savePanel()) return;
    const historical = currentRun() && currentRun().id !== latestRun()?.id;
    const run = currentRun();
    const model = historical ? run.extraction : api.effectiveExtraction(workflow.workspace);
    const settings = historical ? run.settings : settingsFromForm();
    const form = $("analysis-conditions-form"); form.replaceChildren();
    const inputRows = [];
    const loadRows = [];
    const fields = {};
    const addHeading = (text, parent = form) => { const heading = document.createElement("h3"); heading.textContent = text; parent.appendChild(heading); };
    const addInput = (key, label, value, parent = form) => {
      const row = document.createElement("label"); row.textContent = label;
      const input = document.createElement("input"); input.type = "number"; input.step = "any";
      input.value = value ?? ""; input.placeholder = "未设置"; input.dataset.analysisField = key; input.disabled = historical;
      input.oninput = () => { workflow.projectEditing = true; };
      row.appendChild(input); parent.appendChild(row); return input;
    };
    const modeRow = document.createElement("label"); modeRow.textContent = "分析模式";
    const mode = document.createElement("select"); mode.dataset.analysisMode = "true";
    mode.add(new Option("正式分析", "strict")); mode.add(new Option("方案试算（含假设）", "exploratory"));
    mode.value = settings.mode; mode.disabled = historical; mode.onchange = () => { workflow.projectEditing = true; };
    modeRow.appendChild(mode); form.appendChild(modeRow);
    addHeading("项目共用条件");
    const grid = document.createElement("div"); grid.className = "grid"; form.appendChild(grid);
    for (const [key, label] of [["tempMin", "温度下限 C"], ["tempMax", "温度上限 C"], ["load", "共用负载 A"]]) {
      fields[key] = addInput(key, label, settings[key], grid);
    }
    addHeading("外部供电");
    for (const block of model.blocks || []) {
      const current = api.inputConfiguration(model, block.id);
      if (current.upstream) continue;
      const row = document.createElement("section"); row.className = "analysis-condition-row"; row.dataset.analysisInput = block.id;
      const title = document.createElement("strong"); title.textContent = `${block.id} · ${block.input_net}`; row.appendChild(title);
      const values = document.createElement("div"); values.className = "grid"; row.appendChild(values);
      const nominal = addInput("input." + block.id + ".nominal", "标称电压 V", current.nominal, values);
      const tolerance = addInput("input." + block.id + ".tolerance", "容差比例", current.tolerance, values);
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
      update(); form.appendChild(row); inputRows.push({ block, current, nominal, tolerance, acknowledge });
    }
    const exceptions = document.createElement("details"); exceptions.className = "analysis-module-exceptions";
    const exceptionTitle = document.createElement("summary"); exceptionTitle.textContent = "模块负载例外"; exceptions.appendChild(exceptionTitle);
    for (const block of model.blocks || []) {
      const row = document.createElement("div"); row.className = "analysis-condition-row";
      const label = document.createElement("label"); label.className = "condition-confirmation";
      const separate = document.createElement("input"); separate.type = "checkbox"; separate.disabled = historical;
      separate.checked = typeof block.load_current_a === "number"; separate.dataset.analysisLoad = block.id;
      const name = document.createElement("span"); name.textContent = block.id; label.append(separate, name); row.appendChild(label);
      const input = addInput("load." + block.id, "单独负载 A", block.load_current_a, row); input.disabled = historical || !separate.checked;
      separate.onchange = () => { input.disabled = !separate.checked; workflow.projectEditing = true; };
      exceptions.appendChild(row); loadRows.push({ block, separate, input });
    }
    form.appendChild(exceptions);
    const advanced = document.createElement("details"); advanced.className = "analysis-shared-resistors";
    const advancedTitle = document.createElement("summary"); advancedTitle.textContent = "电阻共用规格"; advanced.appendChild(advancedTitle);
    const resistorGrid = document.createElement("div"); resistorGrid.className = "grid"; advanced.appendChild(resistorGrid);
    for (const [key, label] of [["rTol", "容差比例"], ["tcr", "温漂 ppm/C"], ["aging", "老化漂移比例"]]) fields[key] = addInput(key, label, settings[key], resistorGrid);
    form.appendChild(advanced);
    const noteLabel = document.createElement("label"); noteLabel.textContent = "项目资料或说明（可选）";
    const note = document.createElement("input"); note.type = "text"; note.maxLength = 2000; note.disabled = historical;
    note.dataset.analysisReference = "true"; note.oninput = () => { workflow.projectEditing = true; };
    noteLabel.appendChild(note); form.appendChild(noteLabel);
    const error = document.createElement("p"); error.id = "analysis-conditions-error"; error.className = "issue-warning"; error.setAttribute("role", "alert"); form.appendChild(error);
    const actions = document.createElement("div"); actions.className = "row";
    const save = document.createElement("button"); save.type = "submit"; save.disabled = historical; save.dataset.analysisApply = "true";
    save.innerHTML = '<i data-lucide="check"></i>应用条件';
    const cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "ghost"; cancel.textContent = historical ? "关闭" : "取消";
    const close = () => { workflow.projectEditing = false; $("analysis-conditions-dialog").close(); };
    cancel.onclick = close; $("analysis-conditions-close").onclick = close;
    $("analysis-conditions-dialog").oncancel = event => { event.preventDefault(); close(); };
    actions.append(save, cancel); form.appendChild(actions);
    form.onsubmit = async event => {
      event.preventDefault(); if (!form.reportValidity() || historical) return;
      save.disabled = true;
      try {
        const numeric = input => input.value === "" ? null : Number(input.value);
        const source = (previous, values) => api.conditionConfirmed(previous, values) ? previous : {
          kind: mode.value === "strict" ? "manual" : "proposal", verified: mode.value === "strict",
          reference: note.value.trim() || (mode.value === "strict" ? "工程师指定分析条件" : "方案试算条件") };
        const choices = { conditions: {}, inputs: {}, loads: {} };
        for (const type of ["temperature", "load", "resistors"]) {
          const values = Object.fromEntries(conditionFields[type].filter(([key]) => fields[key].value !== "").map(([key]) => [key, Number(fields[key].value)]));
          if (Object.keys(values).length) choices.conditions[type] = { values, source: source(workflow.workspace.conditions?.[type]?.source, values) };
        }
        for (const row of inputRows) {
          if (row.nominal.value === "" && row.tolerance.value === "") continue;
          const values = { nominal: numeric(row.nominal), tolerance: numeric(row.tolerance) };
          const proof = { ...source(row.current.source, values), network_mismatch_acknowledged: row.acknowledge.checked };
          choices.inputs[row.block.id] = { ...values, reference: proof.reference, source: proof };
        }
        for (const row of loadRows) {
          if (row.separate.checked) {
            const value = numeric(row.input);
            choices.loads[row.block.id] = { value, source: source(row.block.parameter_sources?.load_current_a, { load: value }) };
          } else if (row.block.load_current_a !== null && row.block.load_current_a !== undefined) choices.loads[row.block.id] = null;
        }
        const file = workflow.file;
        const workspace = await window.wcca.saveWorkspace(file, workflow.workspace.revision, [], choices);
        if (workflow.file !== file) return;
        workflow.workspace = workspace;
        for (const [type, condition] of Object.entries(choices.conditions)) applyConditionValues(type, condition.values);
        $("analysis-mode").value = mode.value;
        const moduleId = workflow.moduleId;
        workflow.projectEditing = false; closeModule(); applyDraft(); renderResearch();
        $("analysis-conditions-dialog").close();
        $("workflow-status").textContent = "分析条件已应用，待重新分析";
        if (moduleId) { await openModule(moduleId); workflow.conditionNotice = "分析条件已应用，待重新分析"; renderModule(); }
      } catch (failure) { error.textContent = failure.message; save.disabled = false; }
    };
    $("analysis-conditions-dialog").showModal();
    if (focus === "moduleLoad") exceptions.open = true;
    if (focus === "resistors") advanced.open = true;
    icons();
  }

  function renderConditionEditor(body, block, model) {
    const type = workflow.conditionEditor;
    const fields = conditionFields[type];
    const settings = settingsFromForm();
    const input = api.inputConfiguration(model, block.id);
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
        const workspace = await window.wcca.saveWorkspace(file, workflow.workspace.revision, [], choices);
        if (workflow.file !== file) return;
        workflow.workspace = workspace;
        if (!["input", "moduleLoad"].includes(type)) applyConditionValues(type, workspace.conditions[type].values);
        workflow.conditionEditor = null;
        workflow.conditionNotice = linked ? "供电连接已保存，待重新分析" : source.kind === "proposal"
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
    const run = workflow.workspace.runs.find(item => item.id === workflow.moduleRunId) || currentRun();
    const model = run?.extraction || overlay.data;
    const results = run?.results || { _issues: Object.values(overlay.blockIssues) };
    const diagnosis = api.moduleDiagnostics(model, results);
    const detail = diagnosis.byBlock[workflow.moduleId];
    if (!detail) { closeModule(); return; }
    const readonly = workflow.moduleReadonly || Boolean(run && run.id !== latestRun()?.id);
    const pending = !readonly && run && (workflow.workspace.revision !== run.revision ||
      JSON.stringify(settingsFromForm()) !== JSON.stringify(run.settings));
    const group = diagnosis.groups.find(item => item.id === detail.group_id);
    $("module-diagnostic-title").textContent = `${detail.block.id} · ${detail.block.name || "模块诊断"}`;
    $("module-diagnostic-round").textContent = run ? `第 ${run.number} 轮${readonly ? " · 历史只读" : " · 当轮诊断"}` : "待首次分析";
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
    if (summary.conditions.some(todo => todo.block_ids.includes(detail.block.id))) {
      paragraph("需要设置分析条件", "diagnostic-pending");
      const button = action(readonly ? "查看分析条件" : "设置分析条件", "settings-2", () => openAnalysisConditions(), workflow.busy);
      button.dataset.analysisConditions = "true"; body.appendChild(button);
    }
    const owned = summary.groups.find(group => group.affected_block_ids.includes(detail.block.id));
    if (owned) {
      paragraph(owned.title, "module-task-state");
      for (const check of owned.checks.slice(0, 2)) paragraph(Object.hasOwn(check, "actual")
        ? `${check.code === "load_uncovered" ? "负载条件" : check.code === "temperature_uncovered" ? "温度条件" : "输入条件"}：${changeValue(check.actual, check.unit)}；资料：${changeValue(check.documented, check.unit)}`
        : check.message, "muted");
      if (owned.scope !== "model") {
        const button = action(owned.searching ? "查看资料进度" : "资料建议", "search", () => requestResearch(false, true, owned.parameters[0] || null), workflow.busy || readonly);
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
    for (const point of results[detail.block.id] || []) paragraph(`${point.tp_id}：${changeValue(point.eva_min)} ~ ${changeValue(point.eva_max)} ${point.unit || "V"}`);
    const quick = document.createElement("div"); quick.className = "diagnostic-devices";
    for (const component of detail.block.components || []) {
      const button = action(component.ref, "square-pen", event => openComponent({ ...component, blockId: detail.block.id }, event, readonly ? run : false));
      button.dataset.componentQuick = component.ref; quick.appendChild(button);
    }
    body.appendChild(quick);
    const diagnostics = document.createElement("details"); diagnostics.className = "module-diagnostic-details";
    const diagnosticTitle = document.createElement("summary"); diagnosticTitle.textContent = "计算与来源明细";
    diagnostics.appendChild(diagnosticTitle); body.appendChild(diagnostics); destination = diagnostics;
    const renderedTasks = new Set();
    if (!readonly) {
      const todos = api.conditionTodos(workflow.workspace, settingsFromForm()).filter(todo => todo.block_ids.includes(detail.block.id));
      if (todos.length) heading("当前待办");
      for (const todo of todos) {
        paragraph(`${todo.title} · 影响 ${todo.block_ids.length} 个模块`);
        if (conditionFields[todo.type]) {
          const button = action({ temperature: "补充分析温度", input: "确认输入电源", moduleLoad: "补充模块负载" }[todo.type],
            "square-pen", () => startConditionEditor(todo.type), workflow.busy);
          button.dataset.conditionTask = todo.type; destination.appendChild(button);
          button.dataset.diagnosticAction = { temperature: "project", input: "input", moduleLoad: "load" }[todo.type];
          renderedTasks.add(todo.type);
        }
      }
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
        const button = action("补充分析温度", "settings-2", () => startConditionEditor("temperature"), disabled);
        button.dataset.diagnosticAction = "project"; if (!renderedTasks.has("temperature")) actions.appendChild(button);
        const settings = run?.settings || settingsFromForm();
        paragraph(`温度：${settings.tempMin || "未显式填写"} ~ ${settings.tempMax || "未显式填写"} C`);
        paragraph(`温度来源：${sourceLabel(settings.conditionSources?.temperature, conditionValues(settings, "temperature"), settings.reference)}`);
      } else if (detail.scope === "input") {
        const button = action("确认输入电源", "plug-zap", () => startConditionEditor("input"), disabled);
        button.dataset.diagnosticAction = "input"; if (!renderedTasks.has("input")) actions.appendChild(button);
      } else if (detail.scope === "module") {
        const button = action("补充模块负载", "settings-2", () => startConditionEditor("moduleLoad"), disabled);
        button.dataset.diagnosticAction = "load"; if (!renderedTasks.has("moduleLoad")) actions.appendChild(button);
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
    const input = api.inputConfiguration(configurationModel, detail.block.id);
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

  async function openModule(blockId, event, readonly = false, navigate = false) {
    if (!workflow.enabled || !workflow.workspace || !await savePanel()) return;
    const run = typeof readonly === "object" && readonly ? readonly : currentRun();
    const model = run?.extraction || overlay.data;
    const block = model?.blocks?.find(item => item.id === blockId);
    if (!block) return;
    workflow.moduleId = blockId; workflow.moduleRunId = run?.id || null;
    workflow.conditionEditor = null; workflow.conditionNotice = "";
    workflow.moduleReadonly = Boolean(readonly) || Boolean(run && run.id !== latestRun()?.id);
    $("component-popover").classList.add("hidden");
    workflow.selectedDifference = null; drawConnector();
    if (window.matchMedia("(max-width: 900px)").matches && overlay.detailsVisible) {
      overlay.detailsVisible = false; updateOverlayPanels();
    }
    if (navigate) {
      if (run?.id === currentRun()?.id && overlay.blockIssues[blockId]) selectIssueBlock(blockId, true, { openDiagnostic: false });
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
    if (!workflow.enabled || !workflow.workspace || !overlay.img?.complete) return;
    const previous = workflow.workspace.runs.find(run => run.id === workflow.previousId);
    if (!previous) return;
    const canvas = $("comparison-canvas");
    canvas.width = overlay.img.naturalWidth; canvas.height = overlay.img.naturalHeight;
    const issues = Object.fromEntries((previous.results._issues || []).map(issue => [issue.block_id, issue]));
    const blockIssues = collectOverlayIssues(previous.extraction, issues);
    const results = {};
    for (const list of Object.values(previous.results.results || previous.results)) {
      if (!Array.isArray(list)) continue;
      for (const point of list) if (point.tp_id) results[point.block_id ? `${point.block_id}:${point.tp_id}` : point.tp_id] = point;
    }
    const view = { ...overlay, data: previous.extraction, canvas, ctx: canvas.getContext("2d"),
      components: collectOverlayComponents(previous.extraction, overlay.sourceId), results, blockIssues,
      issueFrames: (previous.extraction.blocks || []).filter(block => blockIssues[block.id])
        .flatMap(block => blockIssueLocations(block, previous.extraction))
        .filter(location => !previous.extraction.sources?.length || location.source_id === overlay.sourceId),
      selectedLocation: null, selectedIssueBlockId: "", flashBlockId: "", blinkOn: true };
    drawOverlay(null, view);
    canvas.style.width = canvas.width * overlay.scale + "px";
    canvas.style.height = canvas.height * overlay.scale + "px";
    drawConnector();
  }

  async function openArchive(file) {
    if (!workflow.enabled) return;
    $("project-conditions").classList.add("legacy-control");
    $("btn-workflow-inputs").textContent = "输入与日志";
    $("analysis-mode").setAttribute("aria-label", "分析模式");
    $("btn-module-conditions").after($("analysis-mode").parentElement);
    const workspace = await window.wcca.loadWorkspace(file);
    if (state.jsonPath !== file) return;
    workflow.file = file; workflow.workspace = workspace;
    workflow.documents = await window.wcca.readWorkspaceDocuments(file);
    if (workflow.file !== file) return;
    closeModule();
    workflow.failure = "";
    workflow.panelId = null; workflow.panelWorkspace = null;
    document.body.classList.add("has-workspace");
    overlay.data = api.effectiveExtraction(workspace);
    workflow.currentId = workspace.runs.at(-1)?.id || null;
    workflow.previousId = workspace.runs.at(-2)?.id || null;
    const settings = workspace.runs.at(-1)?.settings;
    if (settings) {
      for (const [id, key] of [["p-temp-min", "tempMin"], ["p-temp-max", "tempMax"], ["p-rtol", "rTol"],
        ["p-tcr", "tcr"], ["p-aging", "aging"], ["p-load", "load"], ["analysis-mode", "mode"], ["parameter-reference", "reference"]]) $(id).value = settings[key] || "";
    }
    for (const [type, entry] of Object.entries(workspace.conditions || {})) applyConditionValues(type, entry.values);
    applyDraft();
    if (workflow.currentId) showRun(workflow.currentId);
    else if (!(overlay.data.connections || []).some(link => link.status === "pending")) await analyze();
    renderResearch();
    if (!workflow.workspace.enrichment?.job) await requestResearch();
  }

  async function saveChoices(choices) {
    try {
      if (currentRun() && currentRun().id !== latestRun()?.id) throw new Error("历史轮次只读，请切回最新轮次调整");
      if (!await savePanel()) return;
      workflow.workspace = await window.wcca.saveWorkspace(workflow.file, workflow.workspace.revision, [], choices);
      applyDraft();
    } catch (failure) { error(failure); }
  }

  async function prepareNavigation() {
    if (!workflow.enabled) return true;
    if (workflow.busy) { error(new Error("本轮正在计算，请完成后再切换档案")); return false; }
    return savePanel();
  }

  function reset() {
    if (!workflow.enabled) return;
    workflow.workspace = null; workflow.file = null; workflow.currentId = null; workflow.previousId = null; workflow.panelId = null;
    workflow.comparison = null; workflow.selectedDifference = null; drawConnector();
    closeModule();
    $("component-popover").classList.add("hidden");
    document.body.classList.remove("has-workspace");
  }

  async function submitSources(sequence) {
    const base = state.pdfSelection ? state.previewSources : state.imagePaths.map(imagePath => ({
      imagePath, name: imagePath.split(/[\\/]/).pop() }));
    const sources = [...base, ...state.additionalSources].map(source => {
      const key = source.pdf ? `${source.pdf.doc_fp}:${source.pdf.page_no}` : source.imagePath;
      return { imagePath: source.imagePath, name: source.name, pdf: source.pdf,
        purpose: state.sourcePurposes[key] || source.purpose || "circuit" };
    });
    const result = await window.wcca.sendSourcesToCopilot(sources.filter(source => source.purpose !== "ignore"));
    if (state.sourceSequence !== sequence) return;
    state.activeTask = result.fingerprint; state.awaitingSubmit = false;
    if (result.status) handleStatus(result.status);
    $("workflow-status").textContent = "识别已提交，等待电路和 BOM 结果";
    const submitted = sources.filter(source => source.purpose !== "ignore");
    log(`[识别] 已提交 ${submitted.filter(source => source.purpose === "circuit").length} 张电路图、${submitted.filter(source => source.purpose === "bom").length} 张 BOM；等待实际接管`);
    if (result.alreadyDone) await loadJson(result.existingJson);
  }

  async function addBom() {
    try {
      if (workflow.workspace) throw new Error("当前任务已有识别基线；请先选择新电路图后再添加 BOM");
      if (!state.pdfSelection && !state.imagePaths.length) throw new Error("请先选择电路图，再添加关联的 BOM");
      const file = await window.wcca.pickFile([{ name: "BOM PDF 或图片", extensions: ["pdf", "png", "jpg", "jpeg", "bmp"] }]);
      if (!file) return;
      const sequence = state.sourceSequence;
      if (/\.pdf$/i.test(file)) {
        const info = await window.wcca.pdfOpen(file);
        pdfjsLib.GlobalWorkerOptions.workerSrc = "vendor/pdf.worker.min.js";
        const document = await pdfjsLib.getDocument({ data: Uint8Array.from(atob(info.base64), value => value.charCodeAt(0)) }).promise;
        try {
          for (let pageNo = 1; pageNo <= document.numPages; pageNo++) {
            if (sequence !== state.sourceSequence) return;
            $("workflow-status").textContent = `准备 BOM 第 ${pageNo}/${document.numPages} 页`;
            const page = await document.getPage(pageNo);
            const base = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: Math.min(2400 / base.width, 2400 / base.height, 3) });
            const canvas = window.document.createElement("canvas"); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
            await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
            const saved = await window.wcca.pdfSavePage(info.docFp, pageNo, canvas.toDataURL("image/png").split(",")[1], file);
            state.additionalSources.push({ imagePath: saved.imagePath, name: `${file.split(/[\\/]/).pop()} · 第 ${pageNo} 页`,
              purpose: "bom", pdf: { doc_fp: info.docFp, page_no: pageNo, name: file.split(/[\\/]/).pop() } });
            canvas.width = 0; canvas.height = 0; page.cleanup();
          }
        } finally { await document.destroy(); }
      } else state.additionalSources.push({ imagePath: file, name: file.split(/[\\/]/).pop(), purpose: "bom" });
      state.awaitingSubmit = true;
      renderSourceList();
      $("workflow-status").textContent = `已添加 ${state.additionalSources.length} 张 BOM 来源`;
    } catch (failure) { error(failure); }
  }

  window.WorkflowUI = { get enabled() { return workflow.enabled; }, get state() { return workflow; }, comparison,
    selectDifference, focusDifference, drawConnector, changeNumber, issueText,
    openArchive, openComponent, openModule, renderIssueGroups, saveChoices, drawComparison, reset, analyze, submitSources, prepareNavigation };
  window.wcca.workflowInfo().then(info => {
    workflow.enabled = !info.legacy;
    document.body.classList.toggle("legacy-workflow", info.legacy);
    if (!workflow.enabled) return;
    $("workflow-results").appendChild(document.querySelector("#tab-overlay .overlay-container"));
    overlay.layers = { knowledge: false, unavailable: true, parameters: true, results: true };
    try {
      const saved = JSON.parse(localStorage.getItem("wcca-overlay-layers") || "null");
      for (const key of Object.keys(overlay.layers)) if (typeof saved?.[key] === "boolean") overlay.layers[key] = saved[key];
    } catch {}
    for (const input of document.querySelectorAll("[data-overlay-layer]")) {
      input.checked = overlay.layers[input.dataset.overlayLayer];
      input.onchange = () => {
        overlay.layers[input.dataset.overlayLayer] = input.checked;
        try { localStorage.setItem("wcca-overlay-layers", JSON.stringify(overlay.layers)); } catch {}
        overlay.hoverComp = null;
        workflow.selectedDifference = null;
        drawConnector();
        drawOverlay(); drawComparison();
      };
    }
    $("btn-copilot").textContent = "开始 WCCA 分析";
    for (const [id, hint] of Object.entries(hints)) {
      const label = $(id).parentElement;
      const help = document.createElement("button");
      help.type = "button"; help.className = "parameter-help icon-button ghost";
      help.setAttribute("aria-label", "参数用途说明");
      help.innerHTML = '<i data-lucide="circle-help"></i>';
      const tooltip = document.createElement("span");
      tooltip.className = "parameter-tooltip"; tooltip.setAttribute("role", "tooltip"); tooltip.textContent = hint;
      tooltip.id = `${id}-help`;
      help.setAttribute("aria-describedby", tooltip.id);
      const position = () => {
        const bounds = help.getBoundingClientRect(); tooltip.style.position = "fixed"; tooltip.style.right = "auto";
        tooltip.style.left = Math.max(12, Math.min(bounds.left, window.innerWidth - 272)) + "px";
        tooltip.style.top = Math.max(12, Math.min(bounds.bottom + 5, window.innerHeight - Math.max(120, tooltip.offsetHeight) - 12)) + "px";
      };
      help.addEventListener("mouseenter", position);
      help.appendChild(tooltip); label.appendChild(help);
    }
    $("btn-reanalyze").onclick = analyze;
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
    $("research-retry").onclick = async () => {
      const status = await window.wcca.readStatus();
      if (status.task_state === "error" && status.progress?.request_id === workflow.workspace?.enrichment?.job?.id) {
        try { await window.wcca.retryRecognition(); $("research-job-status").textContent = "已按用户操作重试联网查询"; }
        catch (failure) { $("research-error").textContent = failure.message; }
      } else await requestResearch(true, false, workflow.researchFocus);
    };
    $("research-adopt").onclick = async () => {
      try {
        const selections = Array.from(document.querySelectorAll("[data-research-group]:checked")).map(input => ({
          group_id: input.dataset.researchGroup, candidate_index: Number(document.querySelector(`[data-research-candidate="${input.dataset.researchGroup}"]`).value) }));
        workflow.workspace = await window.wcca.approveWorkspaceResearch(workflow.file, workflow.workspace.revision, selections);
        applyDraft(); renderPanel(); renderResearch();
      } catch (failure) { $("research-error").textContent = failure.message; }
    };
    window.wcca.onWorkspaceEnriched(update => {
      if (update.file !== workflow.file) return;
      const dirty = workflow.evidenceEditing || Array.from(document.querySelectorAll("#component-fields [data-property]")).some(input => input.value !== input.dataset.original);
      workflow.workspace = update.workspace;
      if (currentRun() && currentRun().id !== latestRun()?.id) showRun(workflow.currentId); else applyDraft();
      renderResearch();
      if (!dirty) renderPanel();
    });
    $("btn-retry-recognition").onclick = async () => {
      try {
        $("btn-retry-recognition").disabled = true;
        handleStatus(await window.wcca.retryRecognition());
        log("[识别] 已按用户操作重新发送识别请求，等待新的接管确认");
      } catch (failure) { error(failure); }
      finally { $("btn-retry-recognition").disabled = false; }
    };
    window.wcca.onStatusUpdate(status => {
      workflow.backendStatus = status;
      const progress = status.progress;
      if (progress?.request_id === workflow.workspace?.enrichment?.job?.id && workflow.workspace.enrichment.job.status === "queued") {
        $("parameter-research-status").textContent = status.message || progress.message;
        $("research-job-status").textContent = status.message || progress.message;
      }
      $("btn-retry-recognition").classList.toggle("hidden", !(status.task_state === "error" && progress?.request_id));
      if (progress && !workflow.busy && !workflow.workspace?.runs.length) {
        $("workflow-status").textContent = status.message || progress.message;
      }
    });
    $("btn-add-bom").onclick = addBom;
    $("component-save").onclick = savePanel;
    $("component-close").onclick = async () => { if (await savePanel()) $("component-popover").classList.add("hidden"); };
    $("component-pin").onclick = () => {
      workflow.pinned = !workflow.pinned; $("component-popover").classList.toggle("pinned", workflow.pinned);
      $("component-pin").setAttribute("aria-pressed", String(workflow.pinned));
      $("component-pin").title = workflow.pinned ? "取消固定" : "固定到侧边";
    };
    $("bom-search").oninput = renderSearch;
    $("current-round").onchange = async () => {
      if (!await savePanel()) { $("current-round").value = workflow.currentId; return; }
      $("component-popover").classList.add("hidden");
      showRun($("current-round").value);
    };
    $("previous-round").onchange = () => { workflow.previousId = $("previous-round").value; refreshRounds(); drawOverlay(); drawComparison(); };
    $("btn-workflow-inputs").onclick = () => document.body.classList.toggle("show-workflow-inputs");
    $("btn-generate-report").onclick = async () => {
      try {
        if (!await savePanel()) return;
        const report = await window.wcca.reportWorkspace(workflow.file, workflow.currentId);
        $("generated-report-path").textContent = report.path;
        $("generated-report-content").innerHTML = mdToHtml(report.content);
        $("generated-report").showModal();
      } catch (failure) { error(failure); }
    };
    $("report-close").onclick = () => $("generated-report").close();
    $("report-export").onclick = async () => {
      try {
        const file = await window.wcca.exportWorkspaceReport(workflow.file, workflow.currentId);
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
    $("comparison-canvas").onclick = async event => {
      const run = workflow.workspace?.runs.find(item => item.id === workflow.previousId);
      if (!run) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      const pointX = (event.clientX - bounds.left) / overlay.scale;
      const pointY = (event.clientY - bounds.top) / overlay.scale;
      for (const component of collectOverlayComponents(run.extraction, overlay.sourceId)) {
        if (component.role === "connection") continue;
        if (!overlayMarkerVisible(component, { ...overlay, data: run.extraction,
          blockIssues: collectOverlayIssues(run.extraction, Object.fromEntries((run.results._issues || []).map(issue => [issue.block_id, issue]))) })) continue;
        const [left, top, width, height] = component.bbox;
        if (pointX >= left && pointX <= left + width && pointY >= top && pointY <= top + height) {
          if (await focusDifference(component)) return;
          await openComponent(component, event, run); return;
        }
      }
      if (overlay.layers?.unavailable) {
        const issues = new Set((run.results._issues || []).map(issue => issue.block_id));
        const frame = (run.extraction.blocks || []).filter(block => issues.has(block.id))
          .flatMap(block => blockIssueLocations(block, run.extraction))
          .filter(location => !run.extraction.sources?.length || location.source_id === overlay.sourceId)
          .filter(location => pointX >= location.bbox[0] && pointX <= location.bbox[0] + location.bbox[2] &&
            pointY >= location.bbox[1] && pointY <= location.bbox[1] + location.bbox[3])
          .sort((first, second) => first.bbox[2] * first.bbox[3] - second.bbox[2] * second.bbox[3])[0];
        if (frame) await openModule(frame.blockId, event, run);
      }
    };
    window.addEventListener("resize", () => { constrainPanel(); drawComparison(); });
    window.addEventListener("keydown", async event => {
      if (event.key !== "Escape" || $("generated-report").open) return;
      closeModule();
      if (!$("component-popover").classList.contains("hidden") && await savePanel()) $("component-popover").classList.add("hidden");
    });
    icons();
  }).catch(error);
})();