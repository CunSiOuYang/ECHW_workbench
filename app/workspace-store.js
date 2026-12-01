const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createWorkspace, editProperty, beginRun, completeRun, editCondition, conditionSource, conditionSettings, reviewParameter,
  effectiveExtraction, sameData, sameSettings, latestAssessmentSnapshot, assessmentSnapshots,
  assessmentSummary, assessmentConclusion, components, calculationProperties, projectSupply, supplyRange, idealPassOptions } = require("./component-workspace");
const { saveParameters: saveRouteParameters, saveLocalInputs, removeLocalInput, recordedBoundaries, saveRouteVoltage } = require("./calculation-route");

function savePowerRange(workspace, id, range) {
  const previous = workspace.powerEntryRanges?.[id] || null;
  let next = null;
  if (range !== null) {
    if (!supplyRange(range) || typeof range.reference !== "string" || !range.reference.trim())
      throw new Error("请填写同极性、不含 0 V 的直流电压上下限和项目依据");
    const values = { min_v: range.min_v, max_v: range.max_v };
    next = { ...values, source: conditionSource({ kind: "project", verified: true, reference: range.reference }, values) };
  }
  if (sameData(previous, next)) return;
  workspace.powerEntryRanges ||= {};
  if (next) workspace.powerEntryRanges[id] = next; else delete workspace.powerEntryRanges[id];
  workspace.revision++;
}

function renderAssessmentReport(snapshot) {
  const summary = assessmentSummary(snapshot);
  const text = value => String(value ?? "").replace(/[|\r\n]/g, " ");
  const shown = value => value === undefined || value === null || value === "" ? "未设置" : text(value);
  const outputs = [...summary.supported, ...summary.reference];
  const calculated = new Set([...outputs.map(point => point.block_id), ...(summary.modeledRails || []).map(rail => rail.stage_id)]).size;
  const lines = ["# 电源电路评估报告", "",
    `## 结论${snapshot.number ? ` · 第 ${snapshot.number} 轮` : ""}`, "", `**${assessmentConclusion(summary)}**`, "",
    `已计算 ${calculated} 条支路、${outputs.length} 个测试点；${summary.risks.length} 项风险，${summary.unassessed.length} 项未评估。`, ""];
  if (summary.risks.length) {
    lines.push("## 优先处理的问题", "");
    summary.risks.forEach((item, index) => {
      lines.push(`### ${index + 1}. ${text(item.location)}：${text(item.title)}`, "",
        `- 发现：${text(item.observation)}`, `- 影响：${text(item.impact)}`, `- 建议：${text(item.action)}`, "");
    });
  }
  if (outputs.length) {
    lines.push("## 电压计算结果", "", "| 电路 / 测试点 | 标称电压 | 最坏情况电压范围 | 结果性质 |",
      "|---|---|---|---|");
    for (const [items, label] of [[summary.supported, "按已记录依据计算"], [summary.reference, "参考估算"]]) {
      for (const item of items) lines.push(`| ${text(item.location)} | ${shown(item.nominal)} V | ${text(item.voltage_range)} | ${item.trial ? "方案试算" : label} |`);
    }
    lines.push("");
  }
  if (summary.reference.length) {
    lines.push("## 参考估算的使用条件", "");
    for (const item of summary.reference) {
      lines.push(`- ${text(item.location)}：${(item.assumptions || []).map(text).join("；") || "按方案试算条件计算，尚未形成保证范围"}`);
      if (item.trial) for (const warning of item.warnings || []) lines.push(`  - 试算条件下的告警：${text(warning)}`);
    }
    lines.push("");
  }
  if (summary.idealPass?.length) {
    lines.push("## 理想直通试算（仅稳态，不作为正式 WCCA 结论）", "",
      "这些是上游输出节点的试算范围，不是新增测试点或实物保证值。", "");
    for (const output of summary.idealPass) lines.push(
      `- ${text(output.net)} · ${text(output.label)}：${output.min_v}～${output.max_v} V`,
      ...(output.assumptions || []).map(note => `  - ${text(note)}`));
    lines.push("");
  }
  if (summary.modeledRails?.length) {
    lines.push("## 固定隔离 DC/DC 模块输出", "", "这里是模块端口的稳态直流范围，不是新增测试点。", "");
    for (const rail of summary.modeledRails) lines.push(
      `- ${text(rail.location)}：${rail.min_v}～${rail.max_v} V${rail.quality === "reference" ? "（参考试算）" : ""}`,
      ...(rail.assumptions || []).map(note => `  - ${text(note)}`));
    lines.push("");
  }
  const localInputs = recordedBoundaries(snapshot.extraction);
  if (localInputs.length) {
    lines.push("## 局部分析的输入范围", "", "以下范围由用户提供，仅作为对应模块的输入，不是软件从板卡入口推算的结果。", "");
    for (const input of localInputs) lines.push(
      `- ${text(input.point)}：${input.min_v}～${input.max_v} V。${text(input.reference)}。${input.skipped.length ? `未评估的前级：${text(input.skipped.join("、"))}。` : "不作为前级计算结果。"}`);
    lines.push("");
  }
  if (summary.unassessed.length) {
    lines.push("## 还不能下结论的支路", "", "| 电路 / 器件 | 当前阻塞 | 影响及下一步 |", "|---|---|---|");
    for (const item of summary.unassessed) lines.push(`| ${text(item.location)} | ${text(item.title)}：${text(item.observation)} | ${text(item.impact)}。${text(item.action)} |`);
    lines.push("");
  }
  lines.push("<details>", "<summary>附录：计算条件、参数与来源（需要时展开）</summary>", "",
    "### 本次计算条件", "",
    `- 分析方式：${snapshot.settings.mode === "strict" ? "保证参数分析" : snapshot.settings.mode === "automatic"
      ? "自动评估，参考估算单列" : "方案试算"}`,
    `- 温度：${shown(snapshot.trial?.temperature?.values.tempMin ?? snapshot.settings.tempMin)}～${shown(snapshot.trial?.temperature?.values.tempMax ?? snapshot.settings.tempMax)} °C${snapshot.trial?.temperature ? "（方案试算）" : ""}`,
    `- 共用负载：${shown(snapshot.settings.load)}${snapshot.settings.load === "" || snapshot.settings.load == null ? "" : " A"}`,
    `- 电阻共用规格：容差 ${snapshot.settings.rTol === "" || snapshot.settings.rTol == null ? "未设置" : `${Number(snapshot.settings.rTol) * 100}%`}；温漂 ${shown(snapshot.settings.tcr)} ppm/°C；老化 ${snapshot.settings.aging === "" || snapshot.settings.aging == null ? "未设置" : `${Number(snapshot.settings.aging) * 100}%`}`,
    `- 输入版本：${snapshot.revision}；计算时间：${shown(snapshot.completed_at)}`, "");
  const references = new Map();
  const citation = source => {
    if (!source?.reference) return "未记录依据";
    const key = JSON.stringify(source);
    if (!references.has(key)) references.set(key, { id: references.size + 1, source });
    return `[${references.get(key).id}]`;
  };
  for (const [key, label] of [["temperature", "温度"], ["load", "共用负载"], ["resistors", "电阻共用规格"]]) {
    const source = snapshot.settings.conditionSources?.[key];
    if (source) lines.push(`- ${label}依据：${citation(source)}`);
  }
  lines.push("", "| 支路 | 实际模块负载 | 依据 |", "|---|---|---|");
  for (const block of snapshot.extraction.blocks || []) lines.push(`| ${text(block.output_net || block.name || block.id)} | ${shown(block.load_current_a)}${block.load_current_a == null ? "" : " A"} | ${block.load_current_a == null ? "未设置独立负载" : citation(block.parameter_sources?.load_current_a)} |`);
  lines.push("", "| 外部供电支路 | 标称输入 | 容差 | 依据 |", "|---|---|---|---|");
  for (const input of snapshot.extraction.external_inputs || []) {
    const block = snapshot.extraction.blocks?.find(block => block.id === input.block_id);
    lines.push(`| ${text(block?.output_net || block?.name || input.block_id)} | ${shown(input.nominal)} V | ${Number.isFinite(input.tolerance) ? `${input.tolerance * 100}%` : "未记录"} | ${text(input.reference || "未记录")} |`);
  }
  const entrances = projectSupply(snapshot.extraction, snapshot.results._supply_graph).entries;
  if (entrances.length) {
    lines.push("", "| 图上供电入口 | 登记范围 | 项目依据 |", "|---|---|---|");
    for (const entry of entrances) {
      lines.push(`| ${text(entry.label)}${entry.manual_evidence ? "（人工核对）" : ""} | ${entry.range ? `${shown(entry.range.min_v)}～${shown(entry.range.max_v)} V` : "未提供"} | ${shown(entry.range?.source?.reference)} |`);
    }
    lines.push("", "入口范围仅传给有据的直接计算支路，不代替未建模的前级。");
    for (const entry of entrances.filter(entry => entry.manual_evidence)) {
      lines.push(`- ${text(entry.ref)} 供电脚 ${text(entry.pin)} / 回流脚 ${text(entry.return_pin)}：${text([...new Set(Object.values(entry.manual_evidence))].join("；"))}`);
    }
  }
  lines.push("", "### 采用的器件参数", "", "| 器件 | 参数 | 采用值 | 依据 |", "|---|---|---|---|");
  const workspace = { baseline: snapshot.extraction, bom: { rows: [] }, overrides: {}, runs: [] };
  for (const device of components(workspace)) {
    for (const field of calculationProperties(workspace, device.id)) {
      if (!field.engine || field.type !== "number" || field.value === null) continue;
      const value = field.unit === "比例" ? `${field.value * 100}%` : `${field.value} ${field.unit || ""}`;
      lines.push(`| ${text(device.ref)} | ${text(field.label)} | ${text(value)} | ${citation(field.source)} |`);
    }
  }
  for (const issue of snapshot.results._issues || []) for (const diagnostic of issue.parameter_diagnostics || []) citation(diagnostic.source);
  if (outputs.length) {
    lines.push("", "### 统计范围与误差分解", "", "RSS是统计估计，与正文最坏情况范围分开记录。", "");
    for (const point of outputs) {
      lines.push(`- ${text(point.location)}：统计范围 ${text(point.rss_range)}`);
      for (const contribution of point.contributors || []) lines.push(`- ${text(contribution)}`);
      for (const assumption of point.assumption_details || []) lines.push(`- 估算原始依据：${text(assumption)}`);
    }
  }
  lines.push("", "### 来源记录", "");
  for (const { id, source } of references.values()) {
    const status = source.verified === false ? "本次工况未确认为保证依据"
      : source.kind === "manual" ? "工程师记录" : "已记录的参数依据";
    lines.push(`- [${id}] ${text(source.reference)}（${status}）`);
    if (source.quote) lines.push(`- 摘录：${text(source.quote)}`);
    if (source.origin === "online") lines.push(`- 资料工况：温度 ${shown(source.temp_min)}～${shown(source.temp_max)} °C；负载 ${shown(source.load_min_a)}～${shown(source.load_max_a)} A；输入 ${shown(source.vin_min_v)}～${shown(source.vin_max_v)} V`);
  }
  lines.push("", "### 评估范围", "", "本报告对应所列输入及已建模直流项目；未完成的支路不作通过判定。热设计、动态及可靠性需另行验证。", "", "</details>", "");
  return { content: lines.join("\n"), summary };
}

function atomicWrite(file, content) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(temporary, content, "utf8");
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); return; }
      catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 19) throw error;
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

const atomicJson = (file, value) => atomicWrite(file, JSON.stringify(value));

function saveAssessment(workspace, snapshot) {
  const last = latestAssessmentSnapshot(workspace);
  const comparable = record => {
    const { _model, _settings, ...results } = record.results;
    return { extraction: record.extraction, overrides: record.overrides || {},
      enrichment: record.enrichment?.values || {}, results };
  };
  if (last && sameSettings(last.settings, snapshot.settings) &&
      sameData(comparable(last), comparable(snapshot)) && sameData(last.results._settings, snapshot.results._settings)) {
    return (workspace.assessment_revision ?? last.revision) === workspace.revision ? workspace
      : { ...workspace, assessment_revision: workspace.revision };
  }
  if (assessmentSnapshots(workspace).length >= 100) throw new Error("当前档案已达到 100 条评估记录，请归档后新建任务");
  const { results, ...run } = snapshot;
  return completeRun(workspace, run, results);
}

function assessmentReportFile(directory, snapshot) {
  const key = crypto.createHash("sha256").update(snapshot.id).digest("hex").slice(0, 24);
  return path.join(directory, "reports", `assessment-${key}.md`);
}

function savedAssessmentReport(directory, snapshot, content) {
  const file = assessmentReportFile(directory, snapshot);
  if (fs.existsSync(file)) return file;
  const reports = path.dirname(file);
  if (snapshot.kind === "check") {
    const legacy = path.join(reports, "current-assessment.md");
    return fs.existsSync(legacy) && fs.readFileSync(legacy, "utf8") === content ? legacy : null;
  }
  return [`assessment-${snapshot.number}.md`, `round-${snapshot.number}.md`]
    .map(name => path.join(reports, name)).find(candidate => fs.existsSync(candidate)) || null;
}

function legacyArchive(directory, baseline) {
  let snapshot = null;
  let reportPath = null;
  let notice = "";
  for (const name of ["wcca", "extraction.wcca"]) {
    const report = path.join(directory, name + ".md");
    const result = path.join(directory, name + ".json");
    const hasReport = fs.existsSync(report);
    if (hasReport && !reportPath) reportPath = report;
    if (!fs.existsSync(result)) continue;
    try {
      const results = JSON.parse(fs.readFileSync(result, "utf8"));
      if (!results?._model || !sameData(results._model, baseline)) {
        notice = "旧版结果未能与原识别模型核对，不在图纸上叠加。";
        continue;
      }
      if (results._issues != null && !Array.isArray(results._issues)) throw new Error("旧版诊断格式无效");
      const { mode, temp_min, temp_max, r_tol, tcr_ppm, aging, load_current_a, reference } = results._settings || {};
      const settings = conditionSettings({}, {
        mode: ["strict", "automatic", "exploratory"].includes(mode) ? mode : "legacy",
        tempMin: temp_min, tempMax: temp_max, rTol: r_tol, tcr: tcr_ppm, aging, load: load_current_a,
        reference: reference || "",
      });
      snapshot = { id: "legacy", kind: "legacy", extraction: results._model, settings, results };
      return { snapshot, reportPath: hasReport ? report : reportPath, notice: "" };
    } catch (error) {
      notice = `无法恢复旧版结果：${error.message}`;
    }
  }
  return { snapshot, reportPath, notice: notice || (reportPath ? "仅保存了旧版报告，无可核对的图纸叠加结果。" : "") };
}

class WorkspaceStore {
  constructor(dataRoot) {
    this.dataRoot = path.resolve(dataRoot);
    this.busy = new Set();
    this.preflight = null;
  }

  directory(jsonPath) {
    if (typeof jsonPath !== "string" || path.basename(jsonPath) !== "extraction.json") throw new Error("Invalid archive path");
    const file = fs.realpathSync(jsonPath);
    const relative = path.relative(fs.realpathSync(this.dataRoot), file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Archive is outside the data directory");
    return path.dirname(file);
  }

  load(jsonPath, { persist = true } = {}) {
    const directory = this.directory(jsonPath);
    const file = path.join(directory, "workspace.json");
    if (fs.existsSync(file)) {
      const workspace = JSON.parse(fs.readFileSync(file, "utf8"));
      if (workspace.schema_version !== 1 || !workspace.baseline || !Array.isArray(workspace.runs) ||
          workspace.checks !== undefined && !Array.isArray(workspace.checks)) throw new Error("Unsupported workspace version");
      return workspace;
    }
    const bomPath = path.join(directory, "bom.json");
    const workspace = createWorkspace(JSON.parse(fs.readFileSync(jsonPath, "utf8")),
      fs.existsSync(bomPath) ? JSON.parse(fs.readFileSync(bomPath, "utf8")) : {});
    if (persist) atomicJson(file, workspace);
    return workspace;
  }

  open(jsonPath) {
    const workspace = this.load(jsonPath, { persist: false });
    return { workspace, legacy: legacyArchive(this.directory(jsonPath), workspace.baseline) };
  }

  save(jsonPath, expectedRevision, edits = [], choices = {}) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("本轮正在计算，完成后再修改参数");
    let workspace = this.load(jsonPath);
    if (workspace.revision !== expectedRevision) throw new Error("参数已在其他窗口变化，请重新加载");
    const originalRevision = workspace.revision;
    if (!Array.isArray(edits) || edits.length > 200) throw new Error("Invalid edit batch");
    for (const edit of edits) workspace = editProperty(workspace, edit.id, edit.key, edit.reset ? undefined : edit.value);
    for (const [id, status] of Object.entries(choices.connections || {})) {
      if (!workspace.baseline.connections?.some(link => link.id === id) || !["pending", "confirmed", "rejected"].includes(status)) throw new Error("Invalid connection choice");
      if ((workspace.connectionChoices[id] || workspace.baseline.connections.find(link => link.id === id).status) === status) continue;
      workspace.connectionChoices[id] = status;
      workspace.revision++;
    }
    for (const [id, input] of Object.entries(choices.inputs || {})) {
      if (!workspace.baseline.blocks?.some(block => block.id === id) || input &&
          (!Number.isFinite(input.nominal) || input.nominal === 0 || !Number.isFinite(input.tolerance) ||
            input.tolerance < 0 || input.tolerance >= 1 || !String(input.reference || "").trim())) throw new Error("输入电源需有有效电压、容差和依据");
      const candidate = input ? { nominal: input.nominal, tolerance: input.tolerance, reference: input.reference.trim(),
        ...(input.source ? { source: conditionSource(input.source, { nominal: input.nominal, tolerance: input.tolerance }) } : {}) } : null;
      const previous = effectiveExtraction(workspace).external_inputs?.find(entry => entry.block_id === id);
      const existing = previous ? { nominal: previous.nominal, tolerance: previous.tolerance,
        reference: previous.reference, ...(previous.source ? { source: previous.source } : {}) } : null;
      if (sameData(existing, candidate)) continue;
      workspace.inputChoices[id] = candidate;
      workspace.revision++;
    }
    if (choices.powerEntryBinding !== undefined) throw new Error("供电入口由识图证据确认，不再接收手填接线记录");
    if (choices.removePowerEntryBinding !== undefined) {
      const id = choices.removePowerEntryBinding;
      if (typeof id !== "string" || !Object.hasOwn(workspace.manualPowerEntries || {}, id))
        throw new Error("人工入口记录已变化，不能撤销");
      delete workspace.manualPowerEntries[id];
      if (!workspace.baseline.power_entries?.some(entry => entry.id === id) && workspace.powerEntryRanges) delete workspace.powerEntryRanges[id];
      workspace.revision++;
    }
    if (choices.powerEntries !== undefined) {
      if (!choices.powerEntries || typeof choices.powerEntries !== "object" || Array.isArray(choices.powerEntries))
        throw new Error("供电入口范围设置无效");
      const entries = projectSupply(effectiveExtraction(workspace)).entries;
      for (const [id, range] of Object.entries(choices.powerEntries)) {
        if (!entries.some(entry => entry.id === id)) throw new Error("此供电入口未确认或已变化，请重新打开项目条件");
        savePowerRange(workspace, id, range);
      }
    }
    for (const [name, condition] of Object.entries(choices.conditions || {})) {
      workspace = editCondition(workspace, name, condition.values, condition.source);
    }
    for (const [id, load] of Object.entries(choices.loads || {})) {
      if (!workspace.baseline.blocks?.some(block => block.id === id)) throw new Error("未找到负载所属模块");
      if (load === null) {
        const block = effectiveExtraction(workspace).blocks.find(block => block.id === id);
        if (block.load_current_a == null && !block.parameter_sources?.load_current_a) continue;
        workspace.loadChoices ||= {}; workspace.loadChoices[id] = { use_common: true }; workspace.revision++; continue;
      }
      if (!load ||
          typeof load.value !== "number" || !Number.isFinite(load.value) || load.value < 0) throw new Error("请填写有效的模块负载电流");
      workspace.loadChoices ||= {};
      const candidate = { value: load.value, source: conditionSource(load.source, { load: load.value }) };
      const block = effectiveExtraction(workspace).blocks.find(block => block.id === id);
      if (sameData({ value: block.load_current_a, source: block.parameter_sources?.load_current_a }, candidate)) continue;
      workspace.loadChoices[id] = candidate;
      workspace.revision++;
    }
    if (choices.parameterReview) workspace = reviewParameter(workspace, choices.parameterReview);
    if (choices.routeParameters !== undefined) {
      const run = this.pendingAssessment(jsonPath, choices.routeParameters?.run_id) || latestAssessmentSnapshot(workspace);
      workspace = saveRouteParameters(workspace, run, choices.routeParameters);
    }
    if (choices.routeInputs !== undefined) {
      const run = this.pendingAssessment(jsonPath, choices.routeInputs?.run_id) || latestAssessmentSnapshot(workspace);
      workspace = saveLocalInputs(workspace, run, choices.routeInputs);
    }
    if (choices.removeRouteInput !== undefined) workspace = removeLocalInput(workspace, choices.removeRouteInput);
    if (choices.routeVoltage !== undefined) workspace = saveRouteVoltage(workspace, choices.routeVoltage);
    if (choices.idealPassThrough !== undefined) {
      const { id, enabled } = choices.idealPassThrough || {};
      if (typeof enabled !== "boolean" || !idealPassOptions(workspace.baseline).has(id))
        throw new Error("此环节没有足够的原图证据，不能登记理想直通试算。");
      if ((Object.hasOwn(workspace.idealPassThrough || {}, id) && workspace.idealPassThrough[id] === true) !== enabled) {
        workspace.idealPassThrough = { ...workspace.idealPassThrough };
        if (enabled) Object.defineProperty(workspace.idealPassThrough, id, { value: true, enumerable: true, configurable: true, writable: true });
        else delete workspace.idealPassThrough[id];
        workspace.revision++;
      }
    }
    if (workspace.revision === originalRevision) return workspace;
    atomicJson(path.join(directory, "workspace.json"), workspace);
    return workspace;
  }

  importBom(jsonPath, bom) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("正在计算，无法替换 BOM");
    const workspace = this.load(jsonPath);
    if (latestAssessmentSnapshot(workspace) || Object.keys(workspace.overrides).length) throw new Error("已有调参或评估记录；更换 BOM 需要新建分析任务，以保留最初识别基线");
    const next = createWorkspace(workspace.baseline, bom);
    if (workspace.powerEntryRanges || workspace.manualPowerEntries || workspace.routeVoltageRanges || workspace.idealPassThrough) {
      next.powerEntryRanges = workspace.powerEntryRanges;
      next.manualPowerEntries = workspace.manualPowerEntries;
      next.routeVoltageRanges = workspace.routeVoltageRanges;
      next.idealPassThrough = workspace.idealPassThrough;
      next.revision = workspace.revision + 1;
    }
    atomicJson(path.join(directory, "bom.json"), next.bom);
    atomicJson(path.join(directory, "workspace.json"), next);
    return next;
  }

  updateEnrichment(jsonPath, expectedRevision, transform, parametersChanged = true) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("本轮正在计算，暂不能合并联网参数");
    const workspace = this.load(jsonPath);
    if (workspace.revision !== expectedRevision) throw new Error("参数版本已变化，请重新加载补参建议");
    const next = transform(JSON.parse(JSON.stringify(workspace)));
    if (JSON.stringify(next.baseline) !== JSON.stringify(workspace.baseline) ||
        JSON.stringify(next.runs) !== JSON.stringify(workspace.runs) ||
        JSON.stringify(next.checks) !== JSON.stringify(workspace.checks) ||
        !sameData(next.powerEntryRanges, workspace.powerEntryRanges) ||
        !sameData(next.routeVoltageRanges, workspace.routeVoltageRanges) ||
        !sameData(next.idealPassThrough, workspace.idealPassThrough) ||
        !sameData(next.manualPowerEntries, workspace.manualPowerEntries) ||
        next.assessment_revision !== workspace.assessment_revision ||
        JSON.stringify(next.check) !== JSON.stringify(workspace.check) ||
        JSON.stringify(next.overrides) !== JSON.stringify(workspace.overrides)) throw new Error("补参不能修改原始基线、历史或手动覆盖");
    const valuesChanged = !sameData(next.enrichment?.values || {}, workspace.enrichment?.values || {});
    if (valuesChanged && !parametersChanged) throw new Error("资料进度更新不能修改计算参数");
    next.revision = workspace.revision + (valuesChanged ? 1 : 0);
    atomicJson(path.join(directory, "workspace.json"), next);
    return next;
  }

  pendingAssessment(jsonPath, snapshotId) {
    return snapshotId && this.preflight?.file === path.resolve(jsonPath) &&
      this.preflight.snapshot.id === snapshotId ? this.preflight.snapshot : null;
  }

  async analyze(jsonPath, expectedRevision, settings, calculate, { stage = false, isActive = () => true } = {}) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("此档案已有计算任务");
    const workspace = this.load(jsonPath);
    if (workspace.revision !== expectedRevision) throw new Error("参数版本已变化，请重新加载");
    if (!["automatic", "strict", "exploratory"].includes(settings.mode)) throw new Error("Invalid analysis mode");
    const run = beginRun(workspace, conditionSettings(workspace, settings));
    const pending = path.join(directory, ".running-" + run.id);
    this.busy.add(directory);
    if (stage || this.preflight?.file === path.resolve(jsonPath)) this.preflight = null;
    try {
      fs.mkdirSync(pending);
      const inputPath = path.join(pending, "input.json");
      atomicJson(inputPath, run.extraction);
      const results = await calculate({ inputPath, outputPath: path.join(pending, "results.md"), run });
      if (!results || !["complete", "partial", "unavailable"].includes(results._analysis_status)) throw new Error("引擎未返回有效分析结果");
      if (!isActive()) throw new Error("本次计算已取消，保留已保存的评估");
      if (!fs.existsSync(jsonPath)) throw new Error("分析档案已被删除");
      const hasValues = Object.keys(results._ideal_outputs || {}).length > 0 || Object.keys(results._rail_outputs || {}).length > 0 ||
        Object.entries(results).some(([id, points]) =>
        !id.startsWith("_") && Array.isArray(points) && points.length > 0);
      const { number, ...inputs } = run;
      const snapshot = { ...inputs, ...(hasValues ? { number } : { kind: "check" }),
        results, completed_at: new Date().toISOString() };
      if (stage) {
        this.preflight = { file: path.resolve(jsonPath), snapshot };
        return snapshot;
      }
      const next = saveAssessment(workspace, snapshot);
      if (next !== workspace) atomicJson(path.join(directory, "workspace.json"), next);
      return next;
    } finally {
      fs.rmSync(pending, { recursive: true, force: true });
      this.busy.delete(directory);
    }
  }

  deliver(jsonPath, snapshotId) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("本轮正在计算，暂不能交付评估");
    const workspace = this.load(jsonPath);
    const staged = this.pendingAssessment(jsonPath, snapshotId);
    if (staged && staged.revision !== workspace.revision) throw new Error("评估输入已变化，请重新评估");
    const next = staged ? saveAssessment(workspace, staged) : workspace;
    const snapshot = staged ? latestAssessmentSnapshot(next) : assessmentSnapshots(workspace).find(run => run.id === snapshotId);
    if (!snapshot) throw new Error("评估快照已变化，请重新加载当前结果");
    const { content, summary } = renderAssessmentReport(snapshot);
    const saved = savedAssessmentReport(directory, snapshot, content);
    const file = saved || assessmentReportFile(directory, snapshot);
    if (!saved) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      atomicWrite(file, content);
    }
    try {
      if (next !== workspace) atomicJson(path.join(directory, "workspace.json"), next);
    } catch (error) {
      if (!saved) fs.rmSync(file, { force: true });
      throw error;
    }
    if (staged) this.preflight = null;
    return { snapshot_id: snapshot.id, revision: next.revision, path: file,
      content: saved ? fs.readFileSync(saved, "utf8") : content, summary, workspace: next };
  }

  report(jsonPath, snapshotId) {
    const directory = this.directory(jsonPath);
    const workspace = this.load(jsonPath, { persist: false });
    if (snapshotId === "legacy") {
      const legacy = legacyArchive(directory, workspace.baseline);
      if (!legacy.reportPath) throw new Error("此档案未保存旧版报告");
      return { path: legacy.reportPath, content: fs.readFileSync(legacy.reportPath, "utf8"), notice: legacy.notice };
    }
    const snapshot = assessmentSnapshots(workspace).find(item => item.id === snapshotId);
    if (!snapshot) throw new Error("请选择已保存的评估结果");
    const { content } = renderAssessmentReport(snapshot);
    const saved = savedAssessmentReport(directory, snapshot, content);
    return { path: saved, content: saved ? fs.readFileSync(saved, "utf8") : content, number: snapshot.number };
  }
}

module.exports = { WorkspaceStore, renderAssessmentReport };