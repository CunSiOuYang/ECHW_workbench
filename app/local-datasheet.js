const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { components, properties, calculationProperties, conditionConfirmed, effectiveExtraction, sameData } = require("./component-workspace");
const { parseDocument } = require("./datasheet-cache");

const limit = 20 * 1024 * 1024;
const normalize = value => String(value || "").trim().toUpperCase();
const number = "([+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+))";
const fields = [
  ["iout_max_a", /^(?:rated output current|output current rating)$/i, "mA|A"],
  ["vout_nom", /^nominal output voltage$/i, "mV|V"],
  ["acc_total", /^(?:total output voltage accuracy|total output accuracy)$/i, "%"],
  ["dropout_max_v", /^(?:maximum dropout voltage|dropout voltage max\.?)$/i, "mV|V"],
  ["vref_nom", /^nominal feedback reference voltage$/i, "mV|V"],
  ["vref_min", /^minimum feedback reference voltage$/i, "mV|V"],
  ["vref_max", /^maximum feedback reference voltage$/i, "mV|V"],
];
const rangeFields = [
  [/^(?:ambient temperature|TA)$/i, "temp_min", "temp_max", "°C|C"],
  [/^(?:input voltage|VIN)$/i, "vin_min_v", "vin_max_v", "mV|V"],
  [/^(?:output load|load current|IOUT)$/i, "load_min_a", "load_max_a", "mA|A"],
];
const factor = unit => ({ mA: 0.001, mV: 0.001, "%": 0.01 }[unit] ?? 1);
const needsLoad = key => ["acc_total", "dropout_max_v"].includes(key);

function deviceFields(workspace, id) {
  const device = components(workspace).find(item => item.id === id);
  if (!device) throw new Error("未找到规格书对应的器件");
  const specification = properties(workspace, id);
  const part = specification.find(field => field.key === "part");
  const manufacturer = specification.find(field => field.key === "manufacturer");
  return { device, part: part?.conflict ? "" : normalize(part?.value), manufacturer: manufacturer?.conflict ? "" : normalize(manufacturer?.value),
    conflicted: part?.conflict || manufacturer?.conflict,
    kind: specification.find(field => field.key === "kind")?.value,
    fitted: specification.find(field => field.key === "fitted")?.value,
    fields: calculationProperties(workspace, id).filter(field => field.engine && field.type === "number") };
}

function extractCandidates(pages, identity) {
  const rows = [];
  let partFound = false, comparable = false;
  for (const page of pages) {
    const lines = page.lines || [];
    const heading = lines.map(line => line.match(/^(?:part number|ordering code|model)\s*:\s*(.+)$/i)?.[1]).filter(Boolean);
    const makers = lines.map(line => line.match(/^manufacturer\s*:\s*(.+)$/i)?.[1]).filter(Boolean);
    const pagePart = heading.length && heading.every(part => normalize(part) === identity.part);
    const makerConflict = identity.manufacturer && makers.some(maker => normalize(maker) !== identity.manufacturer);
    for (const quote of lines) {
      if (quote.length > 400) continue;
      const statement = quote.replace(/[−–]/g, "-");
      const qualified = statement.match(/^([A-Za-z0-9./+-]+)\s*[:|]\s*(.+)$/);
      const rowPart = qualified && normalize(qualified[1]) === identity.part;
      if (!(pagePart || rowPart)) continue;
      partFound = true;
      if (makerConflict || identity.conflicted || !/^(?=.*[A-Z])(?=.*[0-9])[A-Z0-9./+-]{4,}$/.test(identity.part)) continue;
      comparable = true;
      const [specification, ...details] = (rowPart ? qualified[2] : statement).split(";").map(text => text.trim());
      const clause = specification.match(/^(?:(guaranteed|typical)\s+)?([^:=]+?)\s*[:=]\s*(.+)$/i);
      if (!clause) continue;
      const definition = fields.find(([key, label]) => label.test(clause[2]) && identity.fields.some(field => field.key === key));
      if (!definition) continue;
      const [key,, unit] = definition;
      const tolerance = key === "acc_total" ? "(?:±|\\+/-)\\s*" : "";
      const value = clause[3].match(new RegExp(`^${tolerance}${number}\\s*(${unit})$`));
      if (!value) continue;
      const evidence = {};
      let unknown = false;
      for (const detail of details) {
        const [label, ...rest] = detail.split(/[:=]/);
        const range = rangeFields.find(([name]) => name.test(label.trim()));
        if (!range || Object.hasOwn(evidence, range[1])) { unknown = true; continue; }
        const [, low, high, units] = range;
        const values = rest.join("").trim().match(new RegExp(`^${number}\\s*(?:[Tt][Oo]|~|\\.\\.|-)\\s*${number}\\s*(${units})$`));
        if (!values) { unknown = true; continue; }
        evidence[low] = Number(values[1]) * factor(values[3]);
        evidence[high] = Number(values[2]) * factor(values[3]);
        if (!Number.isFinite(evidence[low]) || !Number.isFinite(evidence[high]) || evidence[low] >= evidence[high]) unknown = true;
      }
      const rated = key === "iout_max_a" && !details.length && normalize(clause[1]) !== "TYPICAL";
      const type = rated ? "guaranteed" : String(clause[1] || "unverified").toLowerCase();
      const full = !unknown && Object.hasOwn(evidence, "temp_min") && Object.hasOwn(evidence, "vin_min_v") &&
        (!needsLoad(key) || Object.hasOwn(evidence, "load_min_a"));
      const reason = type !== "guaranteed" ? "典型值或未明示保证，仅供查看"
        : !rated && (key === "iout_max_a" || !full) ? "保证工况或额定条件不明确，仅供查看" : "";
      const item = { key, page: page.page, quote, identity_quote: rowPart ? quote : `型号声明：${heading.join(" / ")}`.slice(0, 160),
        value: Number(value[1]) * factor(value[2]), original: value[0],
        source: { ...evidence, limit_type: type, condition_scope: rated ? "rating_only" : full ? "full_operating_range" : "test_point",
          ...(rated ? { spec_kind: "rated_limit" } : {}), load_sensitive: needsLoad(key), input_sensitive: !rated },
        reason };
      const field = identity.fields.find(field => field.key === key);
      if (!Number.isFinite(item.value) || item.value < (field.min ?? -Infinity) || item.value >= (field.max ?? Infinity) ||
          (key === "iout_max_a" || key.startsWith("vref_")) && item.value <= 0 || key === "vout_nom" && item.value === 0) continue;
      if (rows.length === 100) return { rows: [], notice: "同一器件的规格行过多，未生成候选；请查阅原件。" };
      rows.push(item);
    }
  }
  const distinct = rows.filter((row, index) => !rows.slice(0, index).some(other => other.key === row.key &&
    other.value === row.value && sameData(row.source, other.source) && other.reason === row.reason));
  return { rows: distinct.map((row, index) => ({ ...row, id: index + 1, reason: row.reason ||
    (rows.some(other => row.key === other.key && !other.reason &&
      (row.value !== other.value || !sameData(row.source, other.source))) ? "同一字段有不同数值或适用范围，需查阅原件" : "") })),
  notice: rows.length ? "" : !pages.some(page => page.text.trim()) ? "未读取到文字层（可能是扫描件），可打开 PDF 人工核对。"
    : !partFound || !comparable ? "没有读到可核对的精确型号声明，或厂家/型号有冲突。未补入数值。"
      : "未找到能可靠对应的规格行。复杂表格、曲线和分栏不自动推断，可打开 PDF 核对。" };
}

function eligibility(workspace, identity, row) {
  const id = identity.device.id;
  const field = identity.fields.find(field => field.key === row.key);
  if (row.reason) return row.reason;
  if (!field || identity.fitted === false || identity.conflicted) return "器件状态或计算字段已变化";
  if (Object.hasOwn(workspace.overrides[id] || {}, row.key) || workspace.enrichment?.reset_fields?.[id]?.includes(row.key)) return "保留手动值或已重置项";
  // A private document fills gaps; it never silently supersedes a chosen value.
  if (field.value !== null || field.conflict) return "保留已有数值；如需更换，请在器件参数中处理";
  if (row.source.spec_kind === "rated_limit") return "";
  const source = row.source;
  const temperature = workspace.conditions?.temperature;
  if (conditionConfirmed(temperature?.source, temperature?.values || {}) &&
      (temperature.values.tempMin < source.temp_min || temperature.values.tempMax > source.temp_max)) return "未覆盖已确认的项目温度";
  const model = effectiveExtraction(workspace);
  for (const { block_id: id } of identity.device.members) {
    const block = model.blocks.find(block => block.id === id);
    const input = model.external_inputs?.find(item => item.block_id === id);
    if (input && conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance })) {
      const span = Math.abs(input.nominal) * input.tolerance;
      if (input.nominal - span < source.vin_min_v || input.nominal + span > source.vin_max_v) return "未覆盖已确认的输入电压";
    }
    if (Object.hasOwn(source, "load_min_a")) {
      const common = workspace.conditions?.load;
      const load = block?.load_current_a ?? common?.values?.load;
      const proof = block?.load_current_a != null ? block.parameter_sources?.load_current_a : common?.source;
      if (conditionConfirmed(proof, { load }) && (load < source.load_min_a || load > source.load_max_a)) return "未覆盖已确认的负载";
    }
  }
  return "";
}

class LocalDatasheets {
  constructor(store) { this.store = store; this.reading = false; }

  documentFile(archive, digest) {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("本地规格书标识无效");
    const folder = path.join(this.store.directory(archive), "local-datasheets");
    if (fs.existsSync(folder) && (fs.lstatSync(folder).isSymbolicLink() || fs.realpathSync(folder) !== folder))
      throw new Error("本地规格书目录不是档案中的实体目录");
    return path.join(folder, `${digest}.pdf`);
  }

  async attach(archive, revision, id, selected, signal) {
    if (this.reading) throw new Error("正在读取另一份本地规格书，请稍后再试");
    const workspace = this.store.load(archive, { persist: false });
    if (workspace.revision !== revision) throw new Error("参数已变化，请重新选择器件");
    const identity = deviceFields(workspace, id);
    if (path.extname(selected).toLowerCase() !== ".pdf") throw new Error("请选择 PDF 规格书");
    this.reading = true;
    let temporary;
    try {
      const handle = await fs.promises.open(selected, "r");
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > limit) throw new Error("规格书必须是 20 MB 以内的本地 PDF");
        for (let read; length < buffer.length; length += read) {
          ({ bytesRead: read } = await handle.read(buffer, length, buffer.length - length));
          if (!read) break;
        }
      } finally { await handle.close(); }
      const data = buffer.subarray(0, length);
      if (length > limit || !data.subarray(0, 1024).includes(Buffer.from("%PDF-"))) throw new Error("文件不是 20 MB 以内的 PDF");
      const digest = crypto.createHash("sha256").update(data).digest("hex");
      const target = this.documentFile(archive, digest);
      const folder = path.dirname(target);
      fs.mkdirSync(folder, { recursive: true });
      if (!fs.existsSync(target) && fs.readdirSync(folder).filter(file => /^[a-f0-9]{64}\.pdf$/.test(file)).length >= 24)
        throw new Error("本档案的本地规格书已达 24 份上限");
      temporary = path.join(folder, `${crypto.randomUUID()}.tmp.pdf`);
      fs.writeFileSync(temporary, data, { flag: "wx" });
      const parsed = await parseDocument(temporary, signal, 10000, { includeLines: true });
      signal?.throwIfAborted();
      const attachment = { digest, name: path.basename(selected), part: identity.part, manufacturer: identity.manufacturer,
        kind: identity.kind, pages: parsed.num_pages, ...extractCandidates(parsed.pages, identity) };
      return this.store.updateEnrichment(archive, revision, next => {
        if (!fs.existsSync(target)) fs.renameSync(temporary, target);
        else this.checkFile(archive, digest);
        next.enrichment ||= {};
        next.enrichment.local_datasheets ||= {};
        Object.defineProperty(next.enrichment.local_datasheets, id, { value: attachment, enumerable: true, configurable: true, writable: true });
        return next;
      }, false);
    } finally {
      this.reading = false;
      if (temporary) fs.rmSync(temporary, { force: true });
    }
  }

  checkFile(archive, digest) {
    const file = this.documentFile(archive, digest);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > limit || crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== digest)
      throw new Error("本地规格书副本已变化，未采用证据");
    return file;
  }

  approve(archive, revision, id, digest, selections) {
    return this.store.updateEnrichment(archive, revision, next => {
      const attachment = next.enrichment?.local_datasheets?.[id];
      const identity = deviceFields(next, id);
      if (!attachment || attachment.digest !== digest || !identity.part || identity.part !== attachment.part ||
          identity.manufacturer !== attachment.manufacturer || identity.kind !== attachment.kind || identity.conflicted)
        throw new Error("当前器件型号、类型或资料已变化，请重新导入核对");
      if (!Array.isArray(selections) || !selections.length || selections.length > fields.length) throw new Error("请选择要采用的规格行");
      const rows = selections.map(selection => attachment.rows.find(row => row.id === selection));
      if (rows.some(row => !row) || new Set(rows.map(row => row.key)).size !== rows.length) throw new Error("规格行无效或字段重复");
      this.checkFile(archive, digest);
      for (const row of rows) {
        const reason = eligibility(next, identity, row);
        if (reason) throw new Error(`${row.key}：${reason}`);
      }
      const bounds = { ...Object.fromEntries(identity.fields.map(field => [field.key, field.value])),
        ...Object.fromEntries(rows.map(row => [row.key, row.value])) };
      if (bounds.vref_min != null && bounds.vref_max != null && bounds.vref_min > bounds.vref_max ||
          bounds.vref_nom != null && (bounds.vref_min != null && bounds.vref_nom < bounds.vref_min ||
            bounds.vref_max != null && bounds.vref_nom > bounds.vref_max)) throw new Error("反馈基准标称值或上下限互相冲突");
      const values = { ...next.enrichment.values?.[id] };
      for (const row of rows) values[row.key] = { value: row.value, source: {
        ...row.source, kind: "datasheet", origin: "local_pdf", verified: true, matched_part: identity.part, manufacturer: identity.manufacturer,
        model_kind: identity.kind, page: row.page, quote: row.quote, document_sha256: digest, parameter_key: row.key,
        reference: `本地规格书 ${attachment.name} · 第 ${row.page} 页`,
      } };
      return { ...next, enrichment: { ...next.enrichment, values: { ...next.enrichment.values, [id]: values } } };
    });
  }

  open(archive, id, digest) {
    const attachment = this.store.load(archive, { persist: false }).enrichment?.local_datasheets?.[id];
    if (!attachment || attachment.digest !== digest) throw new Error("找不到当前器件的本地规格书");
    return this.checkFile(archive, digest);
  }
}

module.exports = { LocalDatasheets };
