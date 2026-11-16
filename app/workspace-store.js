const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { createWorkspace, editProperty, beginRun, completeRun, editCondition, conditionSource, conditionSettings, reviewParameter } = require("./component-workspace");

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
    if (!Array.isArray(edits) || edits.length > 200) throw new Error("Invalid edit batch");
    for (const edit of edits) workspace = editProperty(workspace, edit.id, edit.key, edit.reset ? undefined : edit.value);
    for (const [id, status] of Object.entries(choices.connections || {})) {
      if (!workspace.baseline.connections?.some(link => link.id === id) || !["pending", "confirmed", "rejected"].includes(status)) throw new Error("Invalid connection choice");
      workspace.connectionChoices[id] = status;
      workspace.revision++;
    }
    for (const [id, input] of Object.entries(choices.inputs || {})) {
      if (!workspace.baseline.blocks?.some(block => block.id === id) || input &&
          (!Number.isFinite(input.nominal) || input.nominal === 0 || !Number.isFinite(input.tolerance) ||
            input.tolerance < 0 || input.tolerance >= 1 || !String(input.reference || "").trim())) throw new Error("输入电源需有有效电压、容差和依据");
      workspace.inputChoices[id] = input ? JSON.parse(JSON.stringify(input)) : null;
      if (input?.source) workspace.inputChoices[id].source = conditionSource(input.source, { nominal: input.nominal, tolerance: input.tolerance });
      workspace.revision++;
    }
    for (const [name, condition] of Object.entries(choices.conditions || {})) {
      workspace = editCondition(workspace, name, condition.values, condition.source);
    }
    for (const [id, load] of Object.entries(choices.loads || {})) {
      if (!workspace.baseline.blocks?.some(block => block.id === id)) throw new Error("未找到负载所属模块");
      if (load === null) {
        workspace.loadChoices ||= {}; workspace.loadChoices[id] = { use_common: true }; workspace.revision++; continue;
      }
      if (!load ||
          typeof load.value !== "number" || !Number.isFinite(load.value) || load.value < 0) throw new Error("请填写有效的模块负载电流");
      workspace.loadChoices ||= {};
      workspace.loadChoices[id] = { value: load.value, source: conditionSource(load.source, { load: load.value }) };
      workspace.revision++;
    }
    if (choices.parameterReview) workspace = reviewParameter(workspace, choices.parameterReview);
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
        JSON.stringify(next.overrides) !== JSON.stringify(workspace.overrides)) throw new Error("补参不能修改原始基线、历史或手动覆盖");
    next.revision = workspace.revision + (parametersChanged ? 1 : 0);
    atomicJson(path.join(directory, "workspace.json"), next);
    return next;
  }

  async analyze(jsonPath, expectedRevision, settings, calculate) {
    const directory = this.directory(jsonPath);
    if (this.busy.has(directory)) throw new Error("此档案已有计算任务");
    const workspace = this.load(jsonPath);
    if (workspace.revision !== expectedRevision) throw new Error("参数版本已变化，请重新加载");
    if (workspace.runs.length >= 100) throw new Error("当前档案已达到 100 轮，请归档后新建任务");
    if (!["strict", "exploratory"].includes(settings.mode)) throw new Error("Invalid analysis mode");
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
      const next = completeRun(workspace, run, results);
      atomicJson(path.join(directory, "workspace.json"), next);
      return next;
    } finally {
      fs.rmSync(pending, { recursive: true, force: true });
      this.busy.delete(directory);
    }
  }

  report(jsonPath, runId) {
    const directory = this.directory(jsonPath);
    const workspace = this.load(jsonPath);
    const run = workspace.runs.find(item => item.id === runId);
    if (!run) throw new Error("请选择一个已完成的分析轮次");
    const escape = value => String(value ?? "").replace(/[|\r\n]/g, " ");
    const lines = [`# WCCA 分析报告：第 ${run.number} 轮`, "",
      `- 分析模式：${run.settings.mode === "strict" ? "正式分析（有据参数）" : "方案试算（含假设，不作为验证通过结论）"}`,
      `- 完成时间：${run.completed_at}`, `- 输入版本：${run.revision}`,
      `- 结果状态：${run.results._analysis_status}`, "", "## 分析设置", ""];
    for (const [key, value] of Object.entries(run.settings)) lines.push(`- ${escape(key)}: ${escape(typeof value === "object" ? JSON.stringify(value) : value)}`);
    lines.push("", "### 引擎实际采用的设置", "");
    for (const [key, value] of Object.entries(run.results._settings || {})) lines.push(`- ${escape(key)}: ${escape(Array.isArray(value) ? value.join(", ") :
      value && typeof value === "object" ? JSON.stringify(value) : value)}`);
    lines.push("", "## 本轮器件输入", "", "| 模块 | 位号 | 型号 | 参数及来源 |", "|---|---|---|---|");
    for (const block of run.extraction.blocks || []) for (const component of block.components || []) {
      const inputs = { value: component.value, tol: component.tol, tcr_ppm: component.tcr_ppm,
        aging: component.aging, ...component.parameters };
      const description = Object.entries(inputs).filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => `${key}=${value} [${component.parameter_sources?.[key]?.reference || "未核实来源"}]`).join("；");
      lines.push(`| ${escape(block.id)} | ${escape(component.ref)} | ${escape(component.part)} | ${escape(description)} |`);
    }
    lines.push("", "## TP 结果", "", "| 模块 | TP | 网络 | 标称 V | EVA min V | EVA max V | RSS min V | RSS max V | 风险 |", "|---|---|---|---|---|---|---|---|---|");
    for (const [id, results] of Object.entries(run.results)) {
      if (id.startsWith("_") || !Array.isArray(results)) continue;
      for (const result of results) lines.push(`| ${escape(id)} | ${escape(result.tp_id)} | ${escape(result.net)} | ${result.nominal} | ${result.eva_min} | ${result.eva_max} | ${result.rss_min} | ${result.rss_max} | ${escape((result.warnings || []).join("；"))} |`);
    }
    lines.push("", "## 误差来源", "");
    for (const [id, results] of Object.entries(run.results)) {
      if (id.startsWith("_") || !Array.isArray(results)) continue;
      for (const result of results) {
        lines.push(`### ${escape(id)} / ${escape(result.tp_id)}`, "");
        for (const contribution of result.contributors || []) lines.push(`- ${escape(contribution)}`);
      }
    }
    lines.push("", "## 缺项与不可计算项", "");
    for (const issue of run.results._issues || []) lines.push(`- ${escape(issue.block_id)}：${escape(issue.reason)}`);
    lines.push("", "本报告仅对应上述已完成轮次，不包含后续尚未计算的修改。缺项和假设不等于验证通过。", "");
    const reports = path.join(directory, "reports");
    fs.mkdirSync(reports, { recursive: true });
    const reportPath = path.join(reports, `round-${run.number}.md`);
    fs.writeFileSync(reportPath, lines.join("\n"), "utf8");
    return { path: reportPath, content: lines.join("\n"), number: run.number };
  }
}

module.exports = { WorkspaceStore };