const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { components, properties, calculationProperties, sameData, sameSettings, latestAssessmentSnapshot,
  assessmentRevision, conditionConfirmed, effectiveExtraction, hasPowerModel } = require("./component-workspace");
const { DatasheetCache, documentUrl } = require("./datasheet-cache");

const clone = value => JSON.parse(JSON.stringify(value));
const normalize = value => String(value || "").trim().toUpperCase().replace(/\s+/g, " ");
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
const fixedConverter = "isolated_dc_dc_fixed";
const fixedOutputKeys = new Set(["vout_min_v", "vout_max_v"]);
const fixedEnableWirings = new Set(["no_pin", "open", "input_return", "input_positive"]);
const fixedModes = new Set(["default", "select_low", "select_high"]);
const loadSensitiveKeys = new Set(["acc_total", "dropout_max_v", "rout_min_ohm", "rout_max_ohm", "dcr_ohm", "vf_min", "vf_max",
  ...fixedOutputKeys]);
const orderedRange = (low, high, floor) => Number.isFinite(low) && Number.isFinite(high) && floor <= low && low <= high;
function fixedEnvelope(source) {
  return source?.spec_kind === "fixed_output_envelope" &&
    ["full_operating_range", "bounded_operating_range"].includes(source.condition_scope) &&
    source.temperature_basis === "ambient" && fixedEnableWirings.has(source.enable_wiring) && fixedModes.has(source.output_mode) &&
    orderedRange(source.vin_min_v, source.vin_max_v, 0) && source.vin_min_v > 0 &&
    orderedRange(source.load_min_a, source.load_max_a, 0) &&
    orderedRange(source.temp_min, source.temp_max, -273.15);
}
function validSource(source, conditions = {}, operating = {}) {
  const load = Number.isFinite(operating.load_a) ? operating.load_a : conditions.load_current_a;
  if (!source?.reference || source.verified === false ||
      !["schematic", "bom", "datasheet", "project", "manual"].includes(source.kind) ||
      source.kind === "manual" && source.verified !== true ||
      ["assumed", "typical", "estimated", "unverified"].includes(source.confidence) || source.limit_type === "typical") return false;
  if (source.origin !== "online") return true;
  if (source.limit_type !== "guaranteed" ||
      Object.hasOwn(operating, "part") && normalize(source.matched_part) !== normalize(operating.part)) return false;
  if (operating.kind === fixedConverter && operating.parameter_key === "vout_nom")
    return source.spec_kind === "nominal_rating" && source.official === true && source.verified === true && fixedModes.has(source.output_mode);
  if (operating.kind === fixedConverter && fixedOutputKeys.has(operating.parameter_key) && !fixedEnvelope(source)) return false;
  if (operating.parameter_key === "iout_max_a") return source.spec_kind === "rated_limit" &&
    source.official === true && source.verified === true && String(source.url || "").startsWith("https://") &&
    Boolean(source.revision && source.page && source.quote);
  return (source.condition_scope === "full_operating_range" ||
      operating.kind === fixedConverter && fixedOutputKeys.has(operating.parameter_key) && fixedEnvelope(source)) &&
    Number.isFinite(conditions.temp_min) && Number.isFinite(conditions.temp_max) &&
    conditions.reference && source.temp_min <= conditions.temp_min && source.temp_max >= conditions.temp_max &&
    (!Object.hasOwn(operating, "part") || normalize(source.matched_part) === normalize(operating.part)) &&
    (!(source.load_sensitive || operating.requires_load) || Number.isFinite(load) && source.load_min_a <= load && load <= source.load_max_a) &&
    (!(source.input_sensitive || operating.requires_input) || operating.input_min_v == null && operating.input_max_v == null ||
      Number.isFinite(operating.input_min_v) && Number.isFinite(operating.input_max_v) &&
      source.vin_min_v <= operating.input_min_v && operating.input_max_v <= source.vin_max_v);
}
const officialDomains = { MICROCHIP: ["microchip.com"], "TEXAS INSTRUMENTS": ["ti.com"], TI: ["ti.com"],
  "ANALOG DEVICES": ["analog.com"], ADI: ["analog.com"], ST: ["st.com"], STMICROELECTRONICS: ["st.com"],
  NXP: ["nxp.com"], ONSEMI: ["onsemi.com"], NEXPERIA: ["nexperia.com"], VISHAY: ["vishay.com"],
  YAGEO: ["yageo.com"], MURATA: ["murata.com"], PANASONIC: ["panasonic.com"], TDK: ["tdk.com"],
  RENESAS: ["renesas.com"], INFINEON: ["infineon.com"], ROHM: ["rohm.com"], BOURNS: ["bourns.com"],
  CINCON: ["cincon.com"], "CINCON ELECTRONICS": ["cincon.com"], RECOM: ["recom-power.com"],
  "TRACO POWER": ["tracopower.com"] };

function stoppedBranches(assessment) {
  const issues = assessment?.results?._issues || [];
  const stopped = new Set(issues.filter(issue => issue.code === "output_current_rating_exceeded" &&
    issue.severity === "risk").map(issue => issue.block_id));
  for (let changed = true; changed;) {
    changed = false;
    for (const issue of issues) {
      if (issue.code === "upstream_unavailable" && stopped.has(issue.upstream_block_id) && !stopped.has(issue.block_id)) {
        stopped.add(issue.block_id); changed = true;
      }
    }
  }
  return stopped;
}

function currentAssessment(workspace, conditions, token, staged) {
  const snapshot = staged || latestAssessmentSnapshot(workspace);
  return snapshot && assessmentRevision(workspace, snapshot) === workspace.revision && token?.id === snapshot.id && token?.settings &&
    snapshot.settings && conditions.assessment_mode === snapshot.settings.mode && sameSettings(snapshot.settings, token.settings)
    ? snapshot : null;
}

function buildQueries(workspace, conditions = {}, scope = {}) {
  const devices = components(workspace);
  if (scope.device_id && !devices.some(device => device.id === scope.device_id)) throw new Error("未找到待查询器件");
  if (scope.key && (!scope.device_id || !calculationProperties(workspace, scope.device_id)
    .some(field => field.key === scope.key && field.engine && field.type === "number"))) throw new Error("本次查询字段不属于该器件计算模型");
  const groups = new Map();
  const preflight = currentAssessment(workspace, conditions, scope.assessment, scope.staged);
  const assessment = preflight || latestAssessmentSnapshot(workspace);
  const sameRevision = assessmentRevision(workspace, assessment) === workspace.revision;
  const stopped = stoppedBranches(preflight);
  const model = scope.preparation ? effectiveExtraction(workspace) : null;
  const blocks = new Map((model?.blocks || []).map(block => [block.id, block]));
  const baselineBlocks = new Map((workspace.baseline.blocks || []).map(block => [block.id, block]));
  const external = new Map((model?.external_inputs || []).map(input => [input.block_id, input]));
  for (const device of devices) {
    if (scope.device_id && device.id !== scope.device_id || scope.fields && !scope.fields.has(device.id)) continue;
    const fields = calculationProperties(workspace, device.id).filter(field => field.engine && field.type === "number" &&
      (!field.optional || conditions.assessment_mode === "automatic" ||
        conditions.include_operating_limits === true || scope.key === field.key));
    const allFields = properties(workspace, device.id);
    const partField = allFields.find(field => field.key === "part");
    const part = scope.preparation && partField?.conflict ? "" : partField?.value || "";
    const kind = allFields.find(field => field.key === "kind")?.value;
    const nominalOnly = (preflight || scope.preparation) && kind === "resistor" && !normalize(part) &&
      Number.isFinite(allFields.find(field => field.key === "value")?.value);
    if (nominalOnly) continue;
    if (scope.preparation && allFields.find(field => field.key === "fitted")?.value === false) continue;
    const voltageIrrelevant = device.members.length && device.members.every(member => stopped.has(member.block_id));
    const singleBlock = new Set(device.members.map(member => member.block_id)).size === 1;
    const diagnosed = sameRevision && singleBlock && (!scope.assessment || preflight) ? (assessment.results?._issues || [])
      .filter(issue => normalize(issue.component_ref) === normalize(device.ref) &&
        device.members.some(member => member.block_id === issue.block_id))
      .flatMap(issue => issue.parameter_diagnostics || []).find(detail =>
        detail.conditions?.temp_min === conditions.temp_min && detail.conditions.temp_max === conditions.temp_max)?.conditions : null;
    const memberBlocks = [...new Set(device.members.map(member => member.block_id).filter(Boolean))];
    const block = memberBlocks.length === 1 && blocks.get(memberBlocks[0]);
    const setup = kind === fixedConverter && memberBlocks.length === 1 && baselineBlocks.get(memberBlocks[0])?.fixed_dc_dc;
    const input = block && external.get(block.id);
    const context = model ? {
      ...(input && conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance })
        ? { input_min_v: input.nominal - Math.abs(input.nominal) * input.tolerance,
          input_max_v: input.nominal + Math.abs(input.nominal) * input.tolerance } : {}),
      ...(block && conditionConfirmed(block.parameter_sources?.load_current_a, { load: block.load_current_a })
        ? { load_a: block.load_current_a } : {}),
    } : diagnosed;
    const operating = { ...context, part, kind };
    const sourced = field => validSource(field.source, conditions, { ...operating,
      parameter_key: field.key,
      requires_load: loadSensitiveKeys.has(field.key), requires_input: hasPowerModel(kind) });
    const missing = fields.filter(field => (!scope.key || scope.key === field.key) &&
      (!voltageIrrelevant || field.key === "iout_max_a") &&
      (!scope.fields || scope.fields.get(device.id).has(field.key)) &&
      !(field.value === null && !field.conflict && conditions.reference &&
      ["tol", "tcr_ppm", "aging"].includes(field.key) && Number.isFinite(conditions.bulk?.[field.key]) &&
      conditions.bulk[field.key] >= 0 && (field.key === "tcr_ppm" || conditions.bulk[field.key] < 1)) &&
      field.source?.origin !== "local_pdf" &&
      !Object.hasOwn(workspace.overrides[device.id] || {}, field.key) &&
      !workspace.enrichment?.reset_fields?.[device.id]?.includes(field.key) &&
      (field.value === null || field.conflict || !sourced(field)));
    if (!missing.length) continue;
    const row = workspace.bom.rows.find(row => row.refs.includes(device.ref) &&
      (!row.board_id || row.board_id === device.board));
    const manufacturer = allFields.find(field => field.key === "manufacturer")?.value || row?.manufacturer || row?.manufacturer_name || row?.properties.manufacturer || "";
    const packageName = allFields.find(field => field.key === "package")?.value || "";
    const required = fields.map(field => ({ key: field.key, label: field.label, unit: field.unit,
      min: field.min, max: field.max, ...(field.optional ? { optional: true } : {}) }));
    const { assessment_mode, include_operating_limits, ...queryConditions } = conditions;
    const identity = { part, manufacturer, package: packageName,
      kind,
      description: String(row?.description || device.members[0]?.component.description || "").slice(0, 400),
      known: Object.fromEntries(fields.filter(field => field.value !== null && !field.conflict &&
        field.source?.origin !== "local_pdf" && sourced(field))
        .map(field => [field.key, field.value])), required, conditions: queryConditions };
    if (setup) identity.configuration = { enable_wiring: setup.enable_wiring, output_mode: setup.output_mode };
    identity.search_terms = [manufacturer, part, identity.kind, packageName,
      ...Object.entries(identity.known).map(([key, value]) => `${value} ${required.find(field => field.key === key)?.unit || ""}`)].filter(Boolean);
    const cacheId = digest(identity);
    const scoped = scope.device_id || scope.fields || preflight;
    const groupKey = scoped ? digest([cacheId, missing.map(field => field.key).sort()]) : cacheId;
    if (!groups.has(groupKey)) groups.set(groupKey, { id: cacheId, cache_id: cacheId, ...identity, missing: [], targets: [], refs: [], operating_contexts: {} });
    const query = groups.get(groupKey);
    query.targets.push(device.id); query.refs.push(device.ref);
    if (context && Object.keys(context).length) query.operating_contexts[device.id] = clone(context);
    query.missing = Array.from(new Set([...query.missing, ...missing.map(field => field.key)]));
  }
  return Array.from(groups.values()).map(query => scope.device_id || scope.fields || preflight
    ? { ...query, id: digest([query.cache_id, [...query.targets].sort(), [...query.missing].sort()]) } : query);
}

function convert(value, unit, expected) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("参数必须是有限数值");
  const factors = { V: { V: 1, mV: 1e-3, uV: 1e-6 }, A: { A: 1, mA: 1e-3, uA: 1e-6, nA: 1e-9 },
    ohm: { ohm: 1, kohm: 1e3, mohm: 1e-3 }, "比例": { ratio: 1, "比例": 1, "%": 0.01 },
    "ppm/C": { "ppm/C": 1 } };
  if (!Object.hasOwn(factors[expected] || {}, unit)) throw new Error("参数单位不匹配: " + unit);
  return value * factors[expected][unit];
}

function exactIdentity(query, candidate) {
  return Boolean(query.part && normalize(query.part) === normalize(candidate.part) &&
    (!query.manufacturer || normalize(query.manufacturer) === normalize(candidate.manufacturer)) &&
    candidate.match === "exact" && (!query.package || normalize(query.package) === normalize(candidate.package)));
}

function officialEvidence(source, manufacturer) {
  const url = new URL(source.url);
  if (url.protocol !== "https:" || url.username || url.password || !source.revision || !source.page ||
      typeof source.quote !== "string" || source.quote.trim().length < 10 || source.quote.length > 300) throw new Error("参数缺少可追溯规格书证据");
  return (officialDomains[normalize(manufacturer)] || []).some(domain => url.hostname === domain || url.hostname.endsWith("." + domain));
}

function validateCandidate(query, candidate, { preparation = false } = {}) {
  if (!candidate || typeof candidate.part !== "string" || !candidate.part.trim() ||
      typeof candidate.manufacturer !== "string" || !candidate.manufacturer.trim()) throw new Error("候选需有厂家和型号");
  const parameters = {};
  const reasons = [];
  const identityMatches = exactIdentity(query, candidate);
  if (!identityMatches) reasons.push("型号、厂家或封装有歧义");
  if (query.package && normalize(query.package) !== normalize(candidate.package)) reasons.push("封装需要确认");
  for (const [key, provided] of Object.entries(candidate.parameters || {})) {
    const field = query.required.find(field => field.key === key);
    if (!field || !query.missing.includes(key)) throw new Error("不是本次查询范围所需参数: " + key);
    const value = convert(provided.value, provided.unit, field.unit);
    if (field.min !== undefined && value < field.min || field.max !== undefined && value >= field.max) throw new Error("联网参数超出范围: " + key);
    if (["vref_nom", "vref_min", "vref_max"].includes(key) && value <= 0 || key === "vout_nom" && value === 0 ||
      key === "value" && query.kind === "resistor" && value <= 0) throw new Error("联网参数数值无效: " + key);
    const source = provided.source || {};
    const official = officialEvidence(source, candidate.manufacturer);
    const conditions = query.conditions || {};
    const power = hasPowerModel(query.kind);
    const fixedBound = query.kind === fixedConverter && fixedOutputKeys.has(key);
    const fixedNominal = query.kind === fixedConverter && key === "vout_nom";
    if ((fixedBound || fixedNominal) && (value <= 0 || !Number.isInteger(source.page) || source.page <= 0 ||
        provided.limit_type !== "guaranteed" ||
        (fixedBound ? !fixedEnvelope(source) : source.spec_kind !== "nominal_rating" || !fixedModes.has(source.output_mode))))
      throw new Error("隔离 DC/DC 只接受原厂明确的标称值或覆盖完整工况的稳态输出保证限值: " + key);
    if ((fixedBound || fixedNominal) && fixedModes.has(query.configuration?.output_mode) &&
          source.output_mode !== query.configuration.output_mode ||
        fixedBound && fixedEnableWirings.has(query.configuration?.enable_wiring) &&
          source.enable_wiring !== query.configuration.enable_wiring)
      throw new Error("隔离 DC/DC 规格不适用于本图的控制接法或输出设定: " + key);
    const loadSensitive = loadSensitiveKeys.has(key);
    const operating = query.targets.map(target => query.operating_contexts?.[target] || {});
    const inputCovered = !power || Number.isFinite(source.vin_min_v) && Number.isFinite(source.vin_max_v) &&
      (fixedBound ? source.vin_min_v <= source.vin_max_v : source.vin_min_v < source.vin_max_v) && operating.every(context =>
        context.input_min_v == null && context.input_max_v == null ||
        Number.isFinite(context.input_min_v) && Number.isFinite(context.input_max_v) &&
        source.vin_min_v <= context.input_min_v && context.input_max_v <= source.vin_max_v);
    const loadCovered = !loadSensitive || operating.every(context => {
      const current = Number.isFinite(context.load_a) ? context.load_a : conditions.load_current_a;
      return Number.isFinite(current) && Number.isFinite(source.load_min_a) && Number.isFinite(source.load_max_a) &&
        source.load_min_a <= current && current <= source.load_max_a;
    });
    const lifeCovered = key !== "aging" || Number.isFinite(conditions.service_life_years) && Number.isFinite(source.service_life_years) && source.service_life_years >= conditions.service_life_years;
    const rated = key === "iout_max_a" && source.spec_kind === "rated_limit";
    const covered = rated || fixedNominal || inputCovered && loadCovered && lifeCovered && Number.isFinite(conditions.temp_min) && Number.isFinite(conditions.temp_max) && conditions.reference &&
      Number.isFinite(source.temp_min) && Number.isFinite(source.temp_max) &&
      source.temp_min <= conditions.temp_min && source.temp_max >= conditions.temp_max &&
      (source.condition_scope === "full_operating_range" || fixedBound && fixedEnvelope(source));
    if (key === "iout_max_a" && (!rated || value <= 0)) throw new Error("额定输出电流必须是资料明确列出的额定上限，不能使用参数测试电流");
    const documented = provided.limit_type === "guaranteed" && official &&
      !["assumed", "typical", "estimated", "unverified"].includes(source.confidence);
    const guaranteed = documented && covered;
    const range = (low, high) => Number.isFinite(low) && Number.isFinite(high) && low < high;
    // Verify a prefetched envelope as a document fact; Python still checks the actual calculation conditions.
    const verifiedEnvelope = fixedBound && identityMatches && documented || preparation && identityMatches && documented && key !== "aging" &&
      source.condition_scope === "full_operating_range" && range(source.temp_min, source.temp_max) &&
      (!power || range(source.vin_min_v, source.vin_max_v)) &&
      (!loadSensitive || range(source.load_min_a, source.load_max_a));
    if (!guaranteed) reasons.push(key + " 的保证范围或工况需要确认");
    if (query.known[key] !== undefined && query.known[key] !== value) reasons.push(key + " 与已有规格冲突");
    parameters[key] = { value, source: { ...clone(source), kind: "datasheet", reference: `${source.url} · ${source.revision} · p.${source.page}`,
      limit_type: provided.limit_type, verified: guaranteed || verifiedEnvelope, origin: "online",
      matched_part: candidate.part, manufacturer: candidate.manufacturer, model_kind: query.kind,
      official, conditions_covered: Boolean(covered), load_sensitive: loadSensitive, input_sensitive: power } };
  }
  const bounds = { ...query.known, ...Object.fromEntries(Object.entries(parameters).map(([key, parameter]) => [key, parameter.value])) };
  for (const [minimum, maximum] of [["vref_min", "vref_max"], ["rout_min_ohm", "rout_max_ohm"], ["vf_min", "vf_max"],
    ["vout_min_v", "vout_max_v"]]) {
    if (bounds[minimum] !== undefined && bounds[maximum] !== undefined && bounds[minimum] > bounds[maximum]) throw new Error("联网参数上下限颠倒");
  }
  if (query.kind === fixedConverter && Number.isFinite(bounds.vout_nom) &&
      (bounds.vout_min_v > bounds.vout_nom || bounds.vout_max_v < bounds.vout_nom))
    throw new Error("原厂输出上下限不包含本图所列标称值");
  if (!Object.keys(parameters).length) reasons.push("未找到可补充的计算参数");
  return { ...clone(candidate), parameters, automatic: reasons.length === 0,
    automatic_import: identityMatches && Object.keys(parameters).length > 0 &&
      Object.values(parameters).every(parameter => parameter.source.official) &&
      !reasons.some(reason => reason.includes("与已有规格冲突")),
    reasons: Array.from(new Set(reasons)) };
}

function applyResult(workspace, query, candidate, confirmed = false) {
  if (!candidate.automatic && !candidate.automatic_import && !confirmed) throw new Error("候选器件身份尚未确认");
  const next = clone(workspace);
  next.enrichment ||= { values: {}, reset_fields: {} };
  next.enrichment.values ||= {};
  for (const id of query.targets) {
    const fields = properties(workspace, id);
    const sourced = field => validSource(field.source, query.conditions, { ...query.operating_contexts?.[id],
      parameter_key: field.key,
      part: fields.find(field => field.key === "part")?.value,
      kind: query.kind,
      requires_load: loadSensitiveKeys.has(field.key),
      requires_input: hasPowerModel(query.kind) });
    for (const [key, value] of Object.entries(candidate.parameters)) {
      const current = fields.find(field => field.key === key);
        if (!current || current.source?.origin === "local_pdf" || !query.missing.includes(key) || workspace.enrichment?.reset_fields?.[id]?.includes(key) ||
            Object.hasOwn(workspace.overrides[id] || {}, key)) continue;
        if (confirmed && ["value", "vout_nom", "vref_nom"].includes(key) && current.value !== null &&
          sourced(current) && current.value !== value.value) throw new Error("候选标称值与已有规格不一致，请选择匹配器件");
        if (current.value !== null && !current.conflict && sourced(current)) continue;
      const adopted = clone(value);
      if (confirmed && adopted.source.limit_type === "guaranteed" && adopted.source.conditions_covered) {
        adopted.source.verified = true; adopted.source.verification = "user-reviewed";
      }
      next.enrichment.values[id] ||= {};
      next.enrichment.values[id][key] = adopted;
    }
    if (!Object.hasOwn(workspace.overrides[id] || {}, "part") &&
        (!query.part || !query.manufacturer || normalize(query.part) !== normalize(candidate.part) ||
          normalize(query.manufacturer) !== normalize(candidate.manufacturer))) {
      const source = Object.values(candidate.parameters)[0]?.source || {};
      next.enrichment.values[id] ||= {};
      next.enrichment.values[id].part = { value: candidate.part, source: { ...clone(source), kind: "datasheet", verified: confirmed || candidate.automatic } };
      next.enrichment.values[id].manufacturer = { value: candidate.manufacturer, source: { ...clone(source), kind: "datasheet", verified: confirmed || candidate.automatic } };
    }
  }
  next.revision += sameData(workspace.enrichment?.values || {}, next.enrichment.values) ? 0 : 1;
  return next;
}

function atomic(file, value) {
  const temporary = file + "." + crypto.randomUUID() + ".tmp";
  const wait = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), "utf8");
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); return; }
      catch (error) {
        if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 19) throw error;
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } finally { fs.rmSync(temporary, { force: true }); }
}

function cacheCandidates(file, candidates) {
  if (!candidates.length) return;
  let saved = [];
  if (fs.existsSync(file)) {
    try {
      const record = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(record.candidates)) throw new Error("Invalid parameter-cache candidates");
      saved = record.candidates;
    }
    catch (error) { console.warn("Parameter cache cannot be merged:", path.basename(file), error.message); }
  }
  const identity = candidate => [candidate.manufacturer, candidate.part, candidate.package, candidate.match].map(normalize).join("|");
  for (const candidate of candidates) {
    const matches = saved.filter(previous => identity(previous) === identity(candidate));
    const previous = matches[0];
    if (matches.length === 1 && Object.entries(candidate.parameters || {}).every(([key, value]) =>
      !previous.parameters?.[key] || sameData(previous.parameters[key], value))) {
      saved[saved.indexOf(previous)] = { ...previous, ...candidate, parameters: { ...previous.parameters, ...candidate.parameters } };
    } else if (!saved.some(previous => sameData(previous, candidate))) saved.push(candidate);
  }
  atomic(file, { candidates: saved, searched_at: new Date().toISOString() });
}

const factId = query => "part-" + digest([normalize(query.part), normalize(query.kind)]);
const knownInputRange = query => !hasPowerModel(query.kind) || query.targets.every(target => {
  const context = query.operating_contexts?.[target];
  return Number.isFinite(context?.input_min_v) && Number.isFinite(context?.input_max_v);
});

function cachedCandidate(directory, query) {
  const candidates = [];
  for (const [id, shared] of [[query.cache_id || query.id, false], ...(query.part ? [[factId(query), true]] : [])]) {
    const file = path.join(directory, id + ".json");
    if (!fs.existsSync(file)) continue;
    try {
      for (const raw of JSON.parse(fs.readFileSync(file, "utf8")).candidates) {
        if (!exactIdentity(query, raw)) continue;
        const parameters = Object.fromEntries(Object.entries(raw.parameters || {}).filter(([key]) =>
          query.missing.includes(key) && (!shared || key === "iout_max_a" || knownInputRange(query)) &&
          validateCandidate(query, { ...raw, parameters: { [key]: raw.parameters[key] } }).automatic));
        if (!Object.keys(parameters).length) continue;
        const checked = validateCandidate(query, { ...raw, parameters });
        if (checked.automatic && !candidates.some(previous => sameData(previous, checked))) candidates.push(checked);
      }
    } catch (error) { console.warn("Parameter cache entry cannot be reused:", path.basename(file), error.message); }
  }
  return candidates.length === 1 ? candidates[0] : null;
}

function absenceFile(directory, query, key) {
  const contexts = [...new Set(query.targets.map(target => JSON.stringify(query.operating_contexts?.[target] || {})))].sort();
  return path.join(directory, "absence-" + digest([normalize(query.manufacturer), normalize(query.part),
    normalize(query.package), normalize(query.kind), key, query.conditions, contexts]) + ".json");
}

function documentedAbsence(query, entry) {
  if (!entry || entry.reason !== "no_guaranteed_limit" || !query.missing.includes(entry.key) || entry.key === "iout_max_a" ||
      !query.manufacturer || !exactIdentity(query, entry) ||
      !officialEvidence(entry.source || {}, entry.manufacturer)) throw new Error("缺参记录未提供精确型号和官方文档依据");
  return entry;
}

function cachedAbsence(directory, query, key) {
  if (!query.manufacturer || !query.part || !knownInputRange(query)) return false;
  const file = absenceFile(directory, query, key);
  if (!fs.existsSync(file)) return false;
  try {
    const { record, searched_at } = JSON.parse(fs.readFileSync(file, "utf8"));
    const age = Date.now() - Date.parse(searched_at);
    return age >= 0 && age < 30 * 86400000 && record.key === key && Boolean(documentedAbsence(query, record));
  } catch (error) { console.warn("Parameter absence cache cannot be reused:", path.basename(file), error.message); return false; }
}

class DatasheetBroker {
  constructor({ dataRoot, session, cache, onUpdate = () => {} }) {
    this.root = dataRoot; this.session = session; this.onUpdate = onUpdate;
    this.cache = cache || new DatasheetCache({ root: path.join(dataRoot, "datasheet_cache") });
    this.records = new Map();
  }

  valid(task, document) {
    try {
      const current = this.session();
      if (!current || current.state !== "open" || current.session_id !== task.session_id ||
          !fs.existsSync(path.join(this.root, "copilot_inbox", task.fingerprint + ".request.json"))) return false;
      const monitor = JSON.parse(fs.readFileSync(path.join(this.root, "copilot_inbox", ".status.json"), "utf8"));
      const progress = JSON.parse(fs.readFileSync(path.join(this.root, "copilot_inbox", "." + task.fingerprint + ".progress.json"), "utf8"));
      return monitor.session_id === current.session_id && monitor.system_state === "extracting" &&
        monitor.task_progress?.request_id === task.fingerprint && monitor.task_progress.dispatch_id === document.dispatch_id &&
        document.session_id === current.session_id && document.request_id === task.fingerprint &&
        progress.session_id === current.session_id && progress.request_id === task.fingerprint &&
        progress.dispatch_id === document.dispatch_id && progress.claim_id === document.claim_id &&
        !["error", "publishing", "building_model"].includes(progress.stage) &&
        task.sources.some(source => source.id === document.source_id);
    } catch { return false; }
  }

  status(record, update) {
    record.status = { ...record.status, ...update, document_id: record.document.document_id,
      request_id: record.task.fingerprint, source_id: record.document.source_id,
      name: record.task.sources.find(source => source.id === record.document.source_id)?.name || "规格书",
      updated_at: new Date().toISOString() };
    atomic(record.progressPath, record.status);
    this.onUpdate({ file: record.task.archive_file, request_id: record.task.fingerprint, documents: this.list(record.task.archive_file) });
  }

  list(file) {
    return Array.from(this.records.values()).filter(record => path.resolve(record.task.archive_file) === path.resolve(file))
      .map(record => ({ ...record.status, retryable: ["failed", "cancelled"].includes(record.status.stage) && this.valid(record.task, record.document) }));
  }

  start(record) {
    const controller = new AbortController(); record.controller = controller;
    record.started = Date.now(); record.lastTick = Date.now();
    this.status(record, { stage: "queued", url: record.document.urls[0], received: 0, total: null, elapsed_ms: 0, code: "", message: "" });
    if (fs.existsSync(record.progressPath.replace(/\.progress\.json$/, ".cancel.json"))) {
      controller.abort(Object.assign(new Error("资料读取已取消或等待已到期"), { code: "CANCELLED" }));
    }
    record.promise = Promise.resolve().then(() => this.cache.get(record.document.urls, { signal: controller.signal,
      onProgress: update => { if (!controller.signal.aborted && this.valid(record.task, record.document)) this.status(record, update); } }))
      .then(result => {
        if (!this.valid(record.task, record.document) || controller.signal.aborted) return;
        const selected = record.document.pages || [];
        const terms = String(record.document.search || "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
        const pages = result.pages.filter(page => selected.includes(page.page) || !selected.length &&
          (!terms.length || terms.some(term => page.text.toLowerCase().includes(term)))).slice(0, 8);
        atomic(record.resultPath, { result: "DOCUMENT_READY", session_id: record.document.session_id,
          request_id: record.task.fingerprint, document_id: record.document.document_id, source_id: record.document.source_id,
          url: result.url, final_url: result.final_url, cached: result.cached, sha256: result.sha256, file: result.file,
          num_pages: result.num_pages, available_pages: result.pages.map(page => page.page), pages });
        this.status(record, { stage: result.cached ? "cached" : "complete", received: result.bytes, total: result.bytes });
      }, error => {
        if (!this.valid(record.task, record.document)) return;
        const code = error.code || "DOWNLOAD_FAILED";
        atomic(record.resultPath, { result: "DOCUMENT_FAILED", session_id: record.document.session_id,
          request_id: record.task.fingerprint, document_id: record.document.document_id, source_id: record.document.source_id,
          code, message: error.message });
        this.status(record, { stage: controller.signal.aborted ? "cancelled" : "failed", code, message: error.message });
      }).catch(error => { record.error = error.message; }).finally(() => { record.controller = null; });
  }

  reconcile(tasks) {
    for (const record of this.records.values()) {
      if (record.controller && !this.valid(record.task, record.document)) record.controller.abort(Object.assign(new Error("原会话或任务已结束"), { code: "STOPPED" }));
      if (record.controller && fs.existsSync(record.progressPath.replace(/\.progress\.json$/, ".cancel.json"))) {
        record.controller.abort(Object.assign(new Error("资料读取已取消或等待已到期"), { code: "CANCELLED" }));
      }
      if (record.controller && !record.controller.signal.aborted && Date.now() - record.lastTick >= 1000) {
        record.lastTick = Date.now(); this.status(record, { elapsed_ms: Date.now() - record.started });
      }
    }
    let active = Array.from(this.records.values()).filter(record => record.controller).length;
    for (const task of tasks) {
      const directory = path.join(this.root, "parameter_lookup", task.fingerprint, "documents");
      if (!fs.existsSync(directory)) continue;
      for (const name of fs.readdirSync(directory).filter(name => /^[0-9a-f]{32}\.request\.json$/.test(name)).slice(0, 40)) {
        const key = task.fingerprint + ":" + name.slice(0, 32);
        if (this.records.has(key) || active >= 2) continue;
        const requestPath = path.join(directory, name);
        if (fs.statSync(requestPath).size > 16000) continue;
        let document;
        try {
          document = JSON.parse(fs.readFileSync(requestPath, "utf8"));
          if (document.document_id !== name.slice(0, 32) || !Array.isArray(document.urls) || !document.urls.length || document.urls.length > 2 ||
              document.urls.some(url => typeof url !== "string" || url.length > 4096 || !documentUrl(url)) ||
              !Array.isArray(document.pages) || document.pages.length > 8 || document.pages.some(page => !Number.isInteger(page) || page < 1 || page > 200) ||
              typeof document.search !== "string" || document.search.length > 200 || !this.valid(task, document)) continue;
        } catch { continue; }
        const record = { task, document, status: {}, requestPath, progressPath: path.join(directory, document.document_id + ".progress.json"),
          resultPath: path.join(directory, document.document_id + ".result.json") };
        this.records.set(key, record); this.start(record); active++;
      }
    }
  }

  cancel(file, id) {
    const record = Array.from(this.records.values()).find(record => record.document.document_id === id &&
      path.resolve(record.task.archive_file) === path.resolve(file));
    if (!record?.controller) throw new Error("该资料当前没有正在进行的下载");
    record.controller.abort(Object.assign(new Error("已按用户操作取消本次资料下载"), { code: "CANCELLED" }));
    return this.list(file);
  }

  retry(file, id) {
    const record = Array.from(this.records.values()).find(record => record.document.document_id === id &&
      path.resolve(record.task.archive_file) === path.resolve(file));
    if (!record || record.controller || !this.valid(record.task, record.document)) throw new Error("原资料查询已结束，请重新查找缺项");
    fs.rmSync(record.resultPath, { force: true });
    fs.rmSync(record.progressPath.replace(/\.progress\.json$/, ".cancel.json"), { force: true });
    this.start(record); return this.list(file);
  }

  stop() {
    for (const record of this.records.values()) record.controller?.abort(Object.assign(new Error("软件会话已结束"), { code: "STOPPED" }));
  }
}

class ParameterResearch {
  constructor({ dataRoot, workspaceStore, session, documentCache, onDocumentUpdate }) {
    this.root = dataRoot; this.store = workspaceStore; this.session = session; this.jobs = new Map();
    this.inbox = path.join(dataRoot, "copilot_inbox");
    this.cache = path.join(dataRoot, "parameter_cache");
    this.documents = new DatasheetBroker({ dataRoot, session, cache: documentCache, onUpdate: onDocumentUpdate });
  }

  hasPending(directory) {
    const current = this.session();
    return current?.state === "open" && Array.from(this.jobs.values()).some(task => task.session_id === current.session_id &&
      path.resolve(path.dirname(task.archive_file)) === path.resolve(directory) && fs.existsSync(path.join(this.inbox, task.fingerprint + ".request.json")));
  }

  skip(file, id) {
    const workspace = this.store.load(file);
    const job = workspace.enrichment?.job;
    if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id) || job?.id !== id) throw new Error("本轮查询已变化");
    if (job.status !== "queued") return workspace;
    if (this.store.busy.has(this.store.directory(file))) throw new Error("本轮正在计算，暂不能变更资料查询");
    fs.rmSync(path.join(this.inbox, id + ".request.json"), { force: true });
    this.jobs.delete(id);
    return this.store.updateEnrichment(file, workspace.revision, next => {
      next.enrichment.job = { ...job, status: "skipped", notice: "已跳过本轮联网查询，未采用后续结果" };
      return next;
    }, false);
  }

  submit(file, revision, conditions, force = false, selection = {}) {
    let workspace = this.store.load(file);
    if (workspace.revision !== revision) throw new Error("参数版本已变化");
    const current = this.session();
    if (!current || current.state !== "open") throw new Error("请先连接当前 Copilot 对话");
    const previous = workspace.enrichment?.job;
    if (!selection || typeof selection !== "object" || Array.isArray(selection) ||
        Object.keys(selection).some(key => !["device_id", "key", "group_ids", "failed_only", "assessment", "preparation"].includes(key)) ||
        selection.preparation !== undefined && (selection.preparation !== true || force || Object.keys(selection).length !== 1) ||
        selection.device_id !== undefined && (typeof selection.device_id !== "string" || !selection.device_id.trim()) ||
        selection.key !== undefined && (typeof selection.key !== "string" || !selection.key.trim()) ||
        selection.failed_only !== undefined && selection.failed_only !== true ||
        selection.assessment !== undefined && (!selection.failed_only || selection.group_ids ||
          !selection.assessment || typeof selection.assessment.id !== "string" ||
          !selection.assessment.settings || typeof selection.assessment.settings !== "object") ||
        selection.group_ids !== undefined && (!Array.isArray(selection.group_ids) || !selection.group_ids.length ||
          selection.group_ids.length > 200 || selection.group_ids.some(id => typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) ||
          new Set(selection.group_ids).size !== selection.group_ids.length) ||
        (selection.device_id || selection.key) && (selection.group_ids || selection.failed_only)) throw new Error("补参查询范围无效");
    if (selection.preparation && previous) return workspace;
    const monitorFile = path.join(this.inbox, ".status.json");
    const monitor = fs.existsSync(monitorFile) ? JSON.parse(fs.readFileSync(monitorFile, "utf8")) : null;
    const pending = previous?.status === "queued" && previous.session_id === current.session_id &&
      fs.existsSync(path.join(this.inbox, previous.id + ".request.json"));
    const failed = pending && monitor?.session_id === current.session_id && monitor.system_state === "error" &&
      monitor.task_progress?.request_id === previous.id;
    if (pending && !(force && failed)) {
      if (force) throw new Error("资料查询仍在进行,不会重复创建查询任务");
      return workspace;
    }
    if (previous && !force && previous.status !== "queued") return workspace;
    const staged = this.store.pendingAssessment(file, selection.assessment?.id);
    const scope = { ...selection, staged };
    if (selection.group_ids || selection.failed_only) {
      scope.fields = new Map();
      const selected = selection.group_ids ? (previous?.groups || []).filter(group => selection.group_ids.includes(group.id))
        : failed && !selection.assessment ? (this.jobs.get(previous.id)?.groups || []).map(query => ({ query, missing: query.missing }))
        : buildQueries(workspace, conditions, { assessment: selection.assessment, staged }).map(query => ({ query, missing: query.missing }));
      if (selection.group_ids && selected.length !== selection.group_ids.length) throw new Error("未找到待重试的查询组");
      for (const group of selected) {
        const keys = group.missing?.length ? group.missing : group.status === "missing" ? group.query.missing : [];
        for (const target of group.query.targets) {
          if (!scope.fields.has(target)) scope.fields.set(target, new Set());
          for (const key of selection.group_ids && !keys.length ? group.query.missing : keys) {
            const awaitingChoice = !selection.group_ids && !failed && (previous?.groups || []).some(earlier =>
              earlier.status === "pending" && !earlier.stale && sameData(earlier.query.conditions, group.query.conditions) &&
              earlier.query.targets.includes(target) && earlier.candidates.some(candidate => candidate.parameters[key]));
            if (!awaitingChoice) scope.fields.get(target).add(key);
          }
        }
      }
    }
    let groups = buildQueries(workspace, conditions, scope);
    fs.mkdirSync(this.cache, { recursive: true });
    const cached = [];
    for (const group of groups) {
      const candidate = cachedCandidate(this.cache, group);
      if (candidate) cached.push([group, candidate]);
    }
    let documentedMissing = 0;
    if (currentAssessment(workspace, conditions, selection.assessment, staged)) groups = groups.map(group => {
      const missing = group.missing.filter(key => !cachedAbsence(this.cache, group, key));
      documentedMissing += group.missing.length - missing.length;
      return { ...group, missing };
    }).filter(group => group.missing.length);
    if (cached.length) {
      workspace = this.store.updateEnrichment(file, workspace.revision, next => {
        for (const [group, candidate] of cached) next = applyResult(next, group, candidate);
        return next;
      });
      // Replan only the remaining fields from this wave; accepted cache values must not expand a preflight.
      const fulfilled = new Map();
      for (const [group, candidate] of cached) for (const target of group.targets) {
        fulfilled.set(target, new Set(Object.keys(candidate.parameters)));
      }
      const fields = new Map();
      for (const group of groups) for (const target of group.targets) {
        fields.set(target, new Set(group.missing.filter(key => !fulfilled.get(target)?.has(key))));
      }
      groups = buildQueries(workspace, conditions, { ...scope, fields });
    }
    const id = crypto.randomBytes(6).toString("hex");
    if (!groups.length) {
      if (failed) { fs.rmSync(path.join(this.inbox, previous.id + ".request.json")); this.jobs.delete(previous.id); }
      const complete = this.store.updateEnrichment(file, workspace.revision, next => {
        next.enrichment ||= { values: {}, reset_fields: {} };
        next.enrichment.job = { ...previous, id: previous?.id || id, status: "complete", groups: previous?.groups || [],
          cached: (previous?.cached || 0) + cached.length, session_id: current.session_id,
          notice: cached.length ? "已复用适用缓存,没有新增网络查询" : documentedMissing
            ? "已复用有官方依据的缺项记录；未补入数值，没有新增网络查询"
            : "当前范围没有需要自动查询的项目；已有数据、手动覆盖和 Reset 项不会重查" };
        return next;
      }, false);
      return complete;
    }
    const directory = path.join(this.root, "parameter_lookup", id);
    fs.mkdirSync(directory, { recursive: true });
    const request = { type: "parameter_lookup", fingerprint: id, schema_version: 1,
      archive_file: file, base_revision: workspace.revision, session_id: current.session_id,
      groups, cached: (previous?.cached || 0) + cached.length, scope: selection,
      sources: groups.map(group => ({ id: group.id, name: [group.manufacturer, group.part || group.kind].filter(Boolean).join(" / "), purpose: "lookup" })),
      output: path.relative(this.root, path.join(directory, "result.json")),
      document_protocol: { command: "wcca-session.ps1 -Mode Document", directory: path.relative(this.root, path.join(directory, "documents")),
        total_timeout_seconds: 30, no_progress_timeout_seconds: 10, connect_timeout_seconds: 5, max_urls: 2,
        note: "Use the Document command with this session/request/dispatch/claim/source ID and official PDF URL. Cache is reused across project conditions. A document failure is a missing source, not a whole-task failure." },
      note: "Search official manufacturer documents in this same conversation. Search only the listed groups and fields; unknown identities become candidates, never guessed actual parts. Preserve target IDs. Return raw values with units, guaranteed/typical type, document URL/revision/page/quote, temperature and operating-condition coverage. Do not upload schematics/BOM or overwrite user values. Follow the parameter_lookup protocol." };
    atomic(path.join(directory, "task.json"), request);
    const requestFile = path.join(this.inbox, id + ".request.json");
    try {
      workspace = this.store.updateEnrichment(file, workspace.revision, next => {
        next.enrichment ||= { values: {}, reset_fields: {} };
        next.enrichment.job = { id, status: "queued", session_id: current.session_id, groups: previous?.groups || [],
          total: groups.length, cached: request.cached, conditions, scope: selection,
          pending_groups: groups.map(query => ({ id: query.id, refs: query.refs, targets: query.targets, missing: query.missing })) };
        return next;
      }, false);
      atomic(requestFile, request);
      if (failed) { fs.rmSync(path.join(this.inbox, previous.id + ".request.json")); this.jobs.delete(previous.id); }
    } catch (error) {
      const failures = [];
      try { fs.rmSync(requestFile, { force: true }); } catch (cleanupError) { failures.push(cleanupError); }
      try {
        const latest = this.store.load(file);
        if (latest.enrichment?.job?.id === id) this.store.updateEnrichment(file, latest.revision, next => {
          if (previous) next.enrichment.job = clone(previous); else delete next.enrichment.job;
          return next;
        }, false);
      } catch (cleanupError) { failures.push(cleanupError); }
      if (failures.length) throw new AggregateError([error, ...failures], "补参请求发布失败且回滚不完整,请查看本机日志后重试");
      throw error;
    }
    this.jobs.set(id, request);
    return workspace;
  }

  reconcile() {
    this.documents.reconcile(Array.from(this.jobs.values()));
    const updates = [];
    for (const [id, task] of this.jobs) {
      const requestPath = path.join(this.inbox, id + ".request.json");
      const current = this.session();
      if (!current || current.state !== "open" || current.session_id !== task.session_id || !fs.existsSync(requestPath)) {
        this.jobs.delete(id); continue;
      }
      if (!fs.existsSync(task.archive_file)) { fs.rmSync(requestPath); this.jobs.delete(id); throw new Error("查询目标档案已移除，本次补参已取消"); }
      const resultPath = path.join(this.root, task.output);
      if (!fs.existsSync(resultPath)) continue;
      if (this.store.busy.has(this.store.directory(task.archive_file))) continue;
      if (fs.statSync(resultPath).size > 2 * 1024 * 1024) throw new Error("联网建议文件过大");
      const payload = JSON.parse(fs.readFileSync(resultPath, "utf8"));
      const monitor = JSON.parse(fs.readFileSync(path.join(this.inbox, ".status.json"), "utf8"));
      const progress = JSON.parse(fs.readFileSync(path.join(this.inbox, "." + id + ".progress.json"), "utf8"));
      if (payload.dispatch_id !== monitor.task_progress?.dispatch_id) continue;
      if (monitor.session_id !== current.session_id || monitor.system_state !== "extracting" ||
          monitor.task_progress?.request_id !== id || payload.session_id !== current.session_id || payload.request_id !== id ||
          payload.dispatch_id !== monitor.task_progress.dispatch_id || payload.dispatch_id !== progress.dispatch_id ||
          progress.session_id !== current.session_id || progress.request_id !== id || !progress.claim_id ||
          progress.claim_id !== payload.claim_id || progress.stage !== "publishing" ||
          !Array.isArray(progress.completed_sources) || progress.completed_sources.length !== task.sources.length ||
          new Set(progress.completed_sources).size !== task.sources.length || progress.completed_sources.some(source => !task.sources.some(item => item.id === source)) ||
          !Array.isArray(payload.groups) || payload.groups.length > task.groups.length) throw new Error("联网结果不属于当前有效认领");
      const workspace = this.store.load(task.archive_file);
      if (workspace.enrichment?.job?.id !== id || workspace.enrichment.job.status !== "queued") {
        fs.rmSync(requestPath, { force: true });
        this.jobs.delete(id); continue;
      }
      const stale = workspace.revision !== task.base_revision;
      const groups = [];
      const evidence = [];
      for (const row of payload.groups) {
        const query = task.groups.find(group => group.id === row.id);
        if (!query || !Array.isArray(row.candidates) || row.candidates.length > 10 || groups.some(group => group.id === row.id)) throw new Error("联网候选组无效");
        const candidates = row.candidates.map(candidate => validateCandidate(query, candidate, { preparation: task.scope?.preparation === true }));
        const automatic = !stale && candidates.length === 1 && (candidates[0].automatic || candidates[0].automatic_import);
        if (row.missing !== undefined && (!Array.isArray(row.missing) || row.missing.some(key => typeof key !== "string" || !query.missing.includes(key)))) throw new Error("缺参清单超出本次查询范围");
        if (row.documented_absences !== undefined && (!Array.isArray(row.documented_absences) ||
            row.documented_absences.length > query.missing.length)) throw new Error("有据缺项清单无效");
        const absences = (row.documented_absences || []).map(entry => documentedAbsence(query, entry));
        if (new Set(absences.map(entry => entry.key)).size !== absences.length ||
            absences.some(entry => row.candidates.some(candidate => candidate.parameters?.[entry.key]?.limit_type === "guaranteed"))) {
          throw new Error("有据缺项清单重复或与保证参数冲突");
        }
        const missing = Array.from(new Set([...(row.missing || []), ...query.missing.filter(key => !candidates.some(candidate => candidate.parameters[key]))]));
        groups.push({ id: row.id, query, candidates, missing, stale, notes: typeof row.notes === "string" ? row.notes.slice(0, 1000) : "",
          adopted: automatic, selected_candidate: automatic ? 0 : null,
          status: automatic ? "applied" : candidates.length ? "pending" : "missing" });
        evidence.push({ query, raw: row.candidates, candidates, absences });
      }
      for (const query of task.groups) if (!groups.some(group => group.id === query.id)) groups.push({ id: query.id, query, candidates: [], missing: query.missing, status: "missing", adopted: false });
      for (const { query, raw, candidates, absences } of evidence) {
        cacheCandidates(path.join(this.cache, (query.cache_id || query.id) + ".json"), raw);
        if (candidates.length === 1 && candidates[0].automatic_import) {
          const parameters = Object.fromEntries(Object.entries(raw[0].parameters || {}).filter(([, parameter]) =>
            parameter.limit_type === "guaranteed"));
          if (Object.keys(parameters).length) cacheCandidates(path.join(this.cache, factId(query) + ".json"), [{ ...raw[0], parameters }]);
        }
        if (knownInputRange(query)) for (const record of absences) {
          atomic(absenceFile(this.cache, query, record.key), { record, searched_at: new Date().toISOString() });
        }
      }
      const next = this.store.updateEnrichment(task.archive_file, workspace.revision, next => {
        for (const group of groups.filter(group => group.adopted)) next = applyResult(next, group.query, group.candidates[0]);
        next.enrichment ||= { values: {}, reset_fields: {} };
        const retained = (next.enrichment.job?.groups || []).filter(previous => !groups.some(group =>
          group.id === previous.id || previous.query.targets.every(target => group.query.targets.includes(target)) &&
          previous.query.missing.every(key => group.query.missing.includes(key))))
          .map(group => ({ ...group, stale: !sameData(group.query.conditions, task.groups[0]?.conditions) }));
        next.enrichment.job = { id, status: "complete", groups: [...retained, ...groups], session_id: current.session_id, scope: task.scope,
          stale, cached: task.cached || 0, conditions: task.groups[0]?.conditions, completed_at: new Date().toISOString() };
        return next;
      }, groups.some(group => group.adopted));
      fs.rmSync(requestPath);
      this.jobs.delete(id);
      updates.push({ file: task.archive_file, workspace: next });
    }
    return updates;
  }

  approve(file, revision, selections) {
    const workspace = this.store.load(file);
    const job = workspace.enrichment?.job;
    if (!job || job.status !== "complete" || !Array.isArray(selections) || selections.length > (job.groups || []).length) throw new Error("没有可确认的已完成联网建议");
    if (!selections.length) return workspace;
    if (new Set(selections.map(selection => selection.group_id)).size !== selections.length) throw new Error("候选组重复");
    return this.store.updateEnrichment(file, revision, next => {
      for (const selection of selections) {
        const group = job.groups.find(group => group.id === selection.group_id);
        const candidate = group?.candidates?.[selection.candidate_index];
        if (!candidate || group.adopted || group.stale) throw new Error("候选不存在、已经采用或工况已变化,请重新查询");
        next = applyResult(next, group.query, candidate, true);
        const saved = next.enrichment.job.groups.find(item => item.id === group.id);
        saved.adopted = true; saved.status = "applied"; saved.selected_candidate = selection.candidate_index;
      }
      return next;
    });
  }
}

module.exports = { buildQueries, validateCandidate, applyResult, digest, ParameterResearch, DatasheetBroker };