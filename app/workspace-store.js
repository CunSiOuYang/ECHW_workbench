const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createWorkspace, editProperty, beginRun, completeRun, editCondition, conditionSource, conditionSettings, reviewParameter, effectiveExtraction, sameData, assessmentSummary, assessmentConclusion, components, calculationProperties } = require("./component-workspace");

function renderAssessmentReport(snapshot) {
  const summary = assessmentSummary(snapshot);
  const text = value => String(value ?? "").replace(/[|\r\n]/g, " ");
  const shown = value => value === undefined || value === null || value === "" ? "未设置" : text(value);
  const outputs = [...summary.supported, ...summary.reference];
  const calculated = new Set(outputs.map(point => point.block_id)).size;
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

function atomicJson(file, value) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); return; }
      catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 19) throw error;
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

class WorkspaceStore {
  constructor(dataRoot) {
    this.dataRoot = path.resolve(dataRoot);
    this.busy = new Set();
  }

  directory(jsonPath) {
    if (typeof jsonPath !== "string" || path.basename(jsonPath) !== "extraction.json") throw new Error("Invalid archive path");
    const file = fs.realpathSync(jsonPath);
    const relative = path.relative(fs.realpathSync(this.dataRoot), file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Archive is outside the data directory");
    return path.dirname(file);
  }

  load(jsonPath) {
    const directory = this.directory(jsonPath);
    const file = path.join(directory, "workspace.json");
    if (fs.existsSync(file)) {
      const workspace = JSON.parse(fs.readFileSync(file, "utf8"));
      if (workspace.schema_version !== 1 || !workspace.baseline || !Array.isArray(workspace.runs)) throw new Error("Unsupported workspace version");
      return workspace;
    }
    const bomPath = path.join(directory, "bom.json");
    const workspace = createWorkspace(JSON.parse(fs.readFileSync(jsonPath, "utf8")),
      fs.existsSync(bomPath) ? JSON.parse(fs.readFileSync(bomPath, "utf8")) : {});
    atomicJson(file, workspace);
    return workspace;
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
    if (workspace.revision === originalRevision) return workspace;
    atomicJson(path.join(directory, "workspace.json"), workspace);
    return workspace;
  }

  importBom(jsonPath, bom) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("正在计算，无法替换 BOM");
    const workspace = this.load(jsonPath);
    if (workspace.runs.length || Object.keys(workspace.overrides).length) throw new Error("已有调参或计算轮次；更换 BOM 需要新建分析任务，以保留最初识别基线");
    const next = createWorkspace(workspace.baseline, bom);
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
        JSON.stringify(next.check) !== JSON.stringify(workspace.check) ||
        JSON.stringify(next.overrides) !== JSON.stringify(workspace.overrides)) throw new Error("补参不能修改原始基线、历史或手动覆盖");
    const valuesChanged = !sameData(next.enrichment?.values || {}, workspace.enrichment?.values || {});
    if (valuesChanged && !parametersChanged) throw new Error("资料进度更新不能修改计算参数");
    next.revision = workspace.revision + (valuesChanged ? 1 : 0);
    atomicJson(path.join(directory, "workspace.json"), next);
    return next;
  }

  async analyze(jsonPath, expectedRevision, settings, calculate) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("此档案已有计算任务");
    const workspace = this.load(jsonPath);
    if (workspace.revision !== expectedRevision) throw new Error("参数版本已变化，请重新加载");
    if (!["automatic", "strict", "exploratory"].includes(settings.mode)) throw new Error("Invalid analysis mode");
    const run = beginRun(workspace, conditionSettings(workspace, settings));
    const pending = path.join(directory, ".running-" + run.id);
    this.busy.add(directory);
    try {
      fs.mkdirSync(pending);
      const inputPath = path.join(pending, "input.json");
      atomicJson(inputPath, run.extraction);
      const results = await calculate({ inputPath, outputPath: path.join(pending, "results.md"), run });
      if (!results || !["complete", "partial", "unavailable"].includes(results._analysis_status)) throw new Error("引擎未返回有效分析结果");
      if (!fs.existsSync(jsonPath)) throw new Error("分析档案已被删除");
      const hasValues = Object.entries(results).some(([id, points]) =>
        !id.startsWith("_") && Array.isArray(points) && points.length > 0);
      let next;
      if (!hasValues) {
        const { number, ...snapshot } = run;
        next = { ...workspace, check: { ...snapshot, kind: "check",
          results, completed_at: new Date().toISOString() } };
      } else {
        if (workspace.runs.length >= 100) throw new Error("当前档案已达到 100 轮，请归档后新建任务");
        next = completeRun(workspace, run, results);
      }
      atomicJson(path.join(directory, "workspace.json"), next);
      return next;
    } finally {
      fs.rmSync(pending, { recursive: true, force: true });
      this.busy.delete(directory);
    }
  }

  deliver(jsonPath, snapshotId) {
    const directory = this.directory(jsonPath);
    const workspace = this.load(jsonPath);
    const snapshot = workspace.check?.id === snapshotId ? workspace.check
      : workspace.runs.find(run => run.id === snapshotId);
    if (!snapshot) throw new Error("评估快照已变化，请重新加载当前结果");
    const { content, summary } = renderAssessmentReport(snapshot);
    const reports = path.join(directory, "reports");
    fs.mkdirSync(reports, { recursive: true });
    const file = path.join(reports, snapshot.kind === "check" ? "current-assessment.md" : `assessment-${snapshot.number}.md`);
    fs.writeFileSync(file, content, "utf8");
    return { snapshot_id: snapshotId, revision: snapshot.revision, path: file, content, summary };
  }

  report(jsonPath, runId) {
    const directory = this.directory(jsonPath);
    const workspace = this.load(jsonPath);
    const run = workspace.runs.find(item => item.id === runId);
    if (!run) throw new Error("请选择一个已完成的分析轮次");
    const { content } = renderAssessmentReport(run);
    const reports = path.join(directory, "reports");
    fs.mkdirSync(reports, { recursive: true });
    const reportPath = path.join(reports, `round-${run.number}.md`);
    fs.writeFileSync(reportPath, content, "utf8");
    return { path: reportPath, content, number: run.number };
  }
}

module.exports = { WorkspaceStore, renderAssessmentReport };