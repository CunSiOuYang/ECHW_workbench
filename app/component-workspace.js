(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ComponentWorkspace = factory();
})(globalThis, function () {
  const clone = value => JSON.parse(JSON.stringify(value));
  function sameData(first, second) {
    if (first === second) return true;
    if (!first || !second || typeof first !== "object" || typeof second !== "object" ||
        Array.isArray(first) !== Array.isArray(second)) return false;
    const keys = Object.keys(first);
    return keys.length === Object.keys(second).length &&
      keys.every(key => Object.hasOwn(second, key) && sameData(first[key], second[key]));
  }
  function normalizedSettings(settings) {
    const next = clone(settings);
    for (const key of ["tempMin", "tempMax", "rTol", "tcr", "aging", "load"]) {
      const value = next[key];
      next[key] = value === null || value === undefined || value === "" ? ""
        : (typeof value === "number" || typeof value === "string" && value.trim()) &&
          Number.isFinite(Number(value)) ? String(Number(value)) : value;
    }
    return next;
  }
  const sameSettings = (first, second) => sameData(normalizedSettings(first), normalizedSettings(second));
  const indexes = new WeakMap();
  function workspaceIndex(workspace) {
    if (!indexes.has(workspace)) indexes.set(workspace, { devices: null, byId: new Map(), fields: new Map(), rows: new Map() });
    return indexes.get(workspace);
  }
  const field = (key, label, unit = "", extra = {}) => ({ key, label, unit, type: "number", ...extra });
  const common = [
    field("part", "制造商型号", "", { type: "text" }),
    field("manufacturer", "厂家", "", { type: "text" }),
    field("part_number", "内部料号", "", { type: "text" }),
    field("package", "封装", "", { type: "text" }),
    field("fitted", "装配状态", "", { type: "boolean" }),
  ];
  const kinds = { resistor: "电阻", capacitor: "电容", inductor: "电感", ferrite: "磁珠", diode: "二极管/LED",
    bjt: "三极管", mosfet: "MOSFET", buck_adj: "可调 Buck", ldo_fixed: "固定 LDO", charge_pump_inverter: "电荷泵",
    opamp: "运放", logic: "逻辑 IC", crystal: "晶振", transformer: "变压器", battery: "电池", connector: "连接器", unknown: "未知/其他" };
  const resistor = [field("value", "阻值", "ohm", { min: 0, engine: true }),
    field("tol", "容差", "比例", { min: 0, max: 1, engine: true }),
    field("tcr_ppm", "温漂系数(TCR)", "ppm/C", { min: 0, engine: true }),
    field("aging", "老化漂移", "比例", { min: 0, max: 1, engine: true }),
    field("dcr_ohm", "实际串联电阻", "ohm", { min: 0 }), field("rated_power_w", "额定功率", "W", { min: 0 })];
  const power = {
    buck_adj: [field("vref_nom", "基准标称值", "V"), field("vref_min", "基准下限", "V"),
      field("vref_max", "基准上限", "V"), field("ifb_max_a", "反馈偏置电流上限", "A", { min: 0 })],
    ldo_fixed: [field("vout_nom", "输出标称值", "V"), field("acc_total", "输出总精度", "比例", { min: 0, max: 1 }),
      field("dropout_max_v", "压差上限", "V", { min: 0 })],
    charge_pump_inverter: [field("rout_min_ohm", "输出内阻下限", "ohm", { min: 0 }),
      field("rout_max_ohm", "输出内阻上限", "ohm", { min: 0 })],
  };

  function canonicalRef(ref) {
    return String(ref || "").trim().toUpperCase().replace(/^(U\d+)[A-Z]$/, "$1");
  }

  function expandRefs(value) {
    const tokens = (Array.isArray(value) ? value : String(value || "").split(/[,;\s]+/)).filter(Boolean);
    const result = [];
    for (const token of tokens) {
      const range = String(token).match(/^([A-Z]+)(\d+)-\1?(\d+)$/i);
      if (range && Number(range[3]) >= Number(range[2]) && Number(range[3]) - Number(range[2]) < 1000) {
        for (let index = Number(range[2]); index <= Number(range[3]); index++) result.push(range[1].toUpperCase() + index);
      } else result.push(String(token).trim().toUpperCase());
    }
    return [...new Set(result)];
  }

  function normalizeBom(bom = {}) {
    if (!Array.isArray(bom.rows || [])) throw new Error("BOM rows must be an array");
    return { schema_version: 1, rows: (bom.rows || []).map((row, index) => ({
      ...clone(row), id: row.id || `row-${index + 1}`, refs: expandRefs(row.refs),
      properties: row.properties || {}, source: row.source || {},
      dnp_refs: expandRefs(row.dnp_refs),
    })) };
  }

  function components(workspace) {
    const index = workspaceIndex(workspace);
    if (index.devices) return index.devices;
    const devices = new Map();
    const model = workspace.baseline;
    const add = (component, block = null, index = null) => {
      if (!component.ref) return;
      const board = component.board_id || block?.board_id || model.source_image || "board";
      const ref = canonicalRef(component.ref);
      const id = JSON.stringify([board, ref]);
      if (!devices.has(id)) devices.set(id, { id, board, ref, members: [], locations: [], topology: block?.topology || "" });
      const device = devices.get(id);
      device.members.push({ component, block_id: block?.id || null, index });
      for (const location of [{ source_id: component.source_id || block?.source_id || "", bbox: component.bbox },
        ...(component.locations || [])]) {
        if (location.bbox) device.locations.push(location);
      }
    };
    for (const block of model.blocks || []) (block.components || []).forEach((component, index) => add(component, block, index));
    for (const component of model.inventory || []) add(component);
    for (const row of workspace.bom.rows) {
      for (const ref of row.refs) {
        const board = row.board_id || model.source_image || "board";
        const id = JSON.stringify([board, canonicalRef(ref)]);
        if (!devices.has(id)) devices.set(id, { id, board, ref: canonicalRef(ref), members: [], locations: [], topology: "" });
      }
    }
    index.devices = Array.from(devices.values());
    index.byId = devices;
    return index.devices;
  }

  function matchedRows(workspace, device) {
    const index = workspaceIndex(workspace);
    if (!index.rows.size) for (const row of workspace.bom.rows) {
      for (const ref of row.refs) {
        const key = JSON.stringify([row.board_id || workspace.baseline.source_image || "board", canonicalRef(ref)]);
        if (!index.rows.has(key)) index.rows.set(key, []);
        if (!index.rows.get(key).includes(row)) index.rows.get(key).push(row);
      }
    }
    return index.rows.get(device.id) || [];
  }

  function deviceKind(device) {
    const component = device.members[0]?.component || {};
    if (kinds[component.kind]) return component.kind;
    if (device.members.some(member => member.component.role === "regulator") && power[device.topology]) return device.topology;
    const reference = device.ref;
    if (/^R\d/.test(reference)) return "resistor";
    if (/^C\d/.test(reference)) return "capacitor";
    if (/^FB\d/.test(reference)) return "ferrite";
    if (/^L\d/.test(reference)) return "inductor";
    if (/^D\d/.test(reference)) return "diode";
    if (/^J\d/.test(reference)) return "connector";
    if (/^B\d/.test(reference)) return "battery";
    if (/^T\d/.test(reference)) return "transformer";
    if (/^(Y|X)\d/.test(reference)) return "crystal";
    if (/LMC660|TLC2264|TLV2372|OPAMP/i.test(component.part || "")) return "opamp";
    if (/^74|XC95|CPLD/i.test(component.part || "")) return "logic";
    return "unknown";
  }

  function template(device, kind, workspace) {
    const reference = device.ref;
    let extra = [];
    if (kind === "resistor") extra = resistor;
    else if (kind === "capacitor") extra = [field("value", "容量", "F", { min: 0 }), field("tol", "容差", "比例", { min: 0, max: 1 }),
      field("rated_voltage_v", "额定电压", "V", { min: 0 }), field("esr_ohm", "ESR", "ohm", { min: 0 }),
      field("dielectric", "介质", "", { type: "text" })];
    else if (["inductor", "ferrite"].includes(kind)) extra = [field("value", kind === "ferrite" ? "指定频率阻抗" : "电感量", kind === "ferrite" ? "ohm" : "H", { min: 0 }),
      field("dcr_ohm", "直流电阻", "ohm", { min: 0 }), field("rated_current_a", "额定电流", "A", { min: 0 }),
      field("test_frequency_hz", "测试频率", "Hz", { min: 0 })];
    else if (kind === "diode") extra = [field("vf_min", "正向压降下限", "V", { min: 0, engine: true }),
      field("vf_max", "正向压降上限", "V", { min: 0, engine: true }), field("test_current_a", "测试电流", "A", { min: 0 }),
      field("test_temperature_c", "测试温度", "C")];
    else if (power[kind]) extra = [...power[kind],
      field("iout_max_a", "资料标明的额定输出电流", "A", { min: 0, optional: true })]
      .map(definition => ({ ...definition, engine: true }));
    else if (kind === "opamp") extra = [field("offset_max_v", "输入失调上限", "V", { min: 0 }), field("bias_max_a", "偏置电流上限", "A", { min: 0 }),
      field("gain_bandwidth_hz", "增益带宽", "Hz", { min: 0 }), field("supply_min_v", "供电下限", "V"), field("supply_max_v", "供电上限", "V")];
    else if (kind === "logic") extra = [field("supply_min_v", "供电下限", "V"), field("supply_max_v", "供电上限", "V"),
      field("vih_min_v", "高电平输入阈值", "V"), field("vil_max_v", "低电平输入阈值", "V"), field("delay_max_s", "传播延迟上限", "s", { min: 0 })];
    else if (kind === "mosfet") extra = [field("rds_on_max_ohm", "导通电阻上限", "ohm", { min: 0 }), field("vds_max_v", "漏源耐压", "V", { min: 0 }), field("test_vgs_v", "测试栅压", "V")];
    else if (kind === "bjt") extra = [field("gain_min", "电流增益下限", "", { min: 0 }), field("gain_max", "电流增益上限", "", { min: 0 }), field("vce_sat_max_v", "饱和压降上限", "V", { min: 0 })];
    else if (kind === "crystal") extra = [field("frequency_hz", "频率", "Hz", { min: 0 }), field("accuracy_ppm", "频率精度", "ppm", { min: 0 })];
    else if (kind === "transformer") extra = [field("turns_ratio", "变比", "", { min: 0 }), field("rated_current_a", "额定电流", "A", { min: 0 }), field("isolation_v", "绝缘耐压", "V", { min: 0 })];
    else if (kind === "battery") extra = [field("value", "标称电压", "V"), field("capacity_ah", "容量", "Ah", { min: 0 })];
    else extra = [field("value", "标称值", "")];
    if (device.members.some(member => member.component.role === "series_element")) {
      extra = extra.map(property => property.key === "dcr_ohm" ? { ...property, engine: true } : property);
    }
    const feedback = device.members.some(member => ["fb_top", "fb_bottom"].includes(member.component.role) &&
      workspace.baseline.blocks.find(block => block.id === member.block_id)?.topology === "buck_adj");
    const regulator = device.members.some(member => member.component.role === "regulator" &&
      workspace.baseline.blocks.find(block => block.id === member.block_id)?.topology === kind);
    const auxiliary = role => device.members.some(member => {
      const block = workspace.baseline.blocks.find(item => item.id === member.block_id);
      return member.component.role === role && block?.test_points?.some(point => point.net !== block.output_net) &&
        (role !== "series_element" || !block.components.some(component => component.role === "input_diode"));
    });
    extra = extra.map(property => ({ ...property, engine: Boolean(
      kind === "resistor" && ["value", "tol", "tcr_ppm", "aging"].includes(property.key) ? feedback
        : property.key === "dcr_ohm" ? auxiliary("series_element")
        : kind === "diode" && ["vf_min", "vf_max"].includes(property.key) ? auxiliary("input_diode")
        : power[kind] ? regulator : false) }));
    const identity = common.map(property => ({ ...property, engine: property.key === "part" && (regulator || auxiliary("input_diode")) }));
    return [field("kind", "器件类型", "", { type: "choice", choices: kinds }), ...identity, ...extra, field("reference", "调整依据/规格书位置", "", { type: "text" }),
      field("verified", "已核对适用工况", "", { type: "boolean" }),
      field("notes", "备注", "", { type: "text" })];
  }

  function initialProperty(workspace, device, key) {
    const candidates = [];
    for (const member of device.members) {
      const component = member.component;
      const value = component[key] ?? component.parameters?.[key];
      if (value !== undefined && value !== null && value !== "") candidates.push({ value,
        source: component.parameter_sources?.[key] || { kind: "schematic", reference: workspace.baseline.source_image || "原图" } });
    }
    for (const row of matchedRows(workspace, device)) {
      let value = row.properties[key] ?? row[key];
      if (key === "part") value = row.manufacturer_part || row.properties.part;
      if (key === "fitted" && (row.dnp_refs.includes(device.ref) || row.quantity === 0)) value = false;
      if (value !== undefined && value !== null && value !== "") {
        candidates.push({ value: typeof value === "object" ? value.value : value,
          source: typeof value === "object" && value.source ? value.source
            : { kind: "bom", reference: row.source.reference || `BOM ${row.id}`, ...row.source } });
      }
    }
    const distinct = new Set(candidates.map(candidate => JSON.stringify(candidate.value)));
    return { value: candidates[0]?.value ?? null, source: candidates[0]?.source || null,
      conflict: distinct.size > 1, candidates };
  }

  function properties(workspace, id) {
    components(workspace);
    const index = workspaceIndex(workspace);
    if (index.fields.has(id)) return index.fields.get(id);
    const device = index.byId.get(id);
    if (!device) throw new Error("Component not found");
    const reference = workspace.overrides[id]?.reference?.value || initialProperty(workspace, device, "reference").value;
    const verification = workspace.overrides[id]?.verified;
    const verified = verification?.value === true && verification.proof === verificationPayload(workspace.overrides[id]);
    const kind = workspace.overrides[id]?.kind?.value || initialProperty(workspace, device, "kind").value || deviceKind(device);
    const currentPart = workspace.overrides[id]?.part?.value ?? workspace.enrichment?.values?.[id]?.part?.value ?? initialProperty(workspace, device, "part").value;
    const result = template(device, kind, workspace).map(definition => {
      const original = initialProperty(workspace, device, definition.key);
      if (definition.key === "kind" && original.value === null) original.value = deviceKind(device);
      const override = workspace.overrides[id]?.[definition.key];
      const reviewed = override?.source?.origin === "review" && override.source.reviewed_value === override.value &&
        String(override.source.matched_part || "").toUpperCase() === String(currentPart || "").toUpperCase() && override.source.model_kind === kind;
        let enriched = workspace.enrichment?.values?.[id]?.[definition.key];
        if (enriched?.source?.matched_part && definition.key !== "part" &&
          String(enriched.source.matched_part).toUpperCase() !== String(currentPart || "").toUpperCase()) enriched = null;
        if (enriched?.source?.model_kind && enriched.source.model_kind !== kind) enriched = null;
      return { ...definition, baseline: original.value, value: definition.key === "verified" && override
        ? verified : override ? override.value : enriched ? enriched.value : original.value,
        source: override ? { kind: verified && reference ? "manual" : "proposal", reference: reference || "未核实的方案调整" } : original.source,
        ...(reviewed ? { source: override.source, reviewed: true } : {}),
        ...(!override && enriched ? { source: enriched.source, enriched: true } : {}),
        modified: Boolean(override || enriched), conflict: original.conflict && !override && !enriched, candidates: original.candidates };
    });
    index.fields.set(id, result);
    return result;
  }

  function verificationPayload(overrides = {}) {
    return JSON.stringify(Object.entries(overrides).filter(([key]) => !["verified", "notes"].includes(key))
      .sort(([first], [second]) => first.localeCompare(second)).map(([key, entry]) => [key, entry.value]));
  }

  function calculationProperties(workspace, id) {
    const fields = properties(workspace, id);
    if (!fields.some(field => field.engine && field.key !== "part")) return [];
    const controls = ["kind", "fitted", "reference", "verified"];
    return fields.filter(field => field.engine || controls.includes(field.key)).map(field => ({ ...field,
      effect: controls.includes(field.key) || ["part", "dropout_max_v"].includes(field.key) ? "validity" : "numeric" }));
  }

  function createWorkspace(extraction, bom = {}) {
    return { schema_version: 1, revision: 0, baseline: clone(extraction), bom: normalizeBom(bom), overrides: {},
      connectionChoices: {}, inputChoices: {}, conditions: {}, loadChoices: {}, runs: [] };
  }

  function conditionSource(source, values) {
    if (!source || !["project", "manual", "proposal"].includes(source.kind)) throw new Error("请选择条件来源");
    const reference = String(source.reference || "").trim();
    if (reference.length > 2000 || source.kind === "project" && !reference) throw new Error("资料来源需填写文档及位置");
    return { kind: source.kind, reference: reference || (source.kind === "manual" ? "工程师指定" : "试算假设"),
      verified: source.kind !== "proposal" && source.verified === true, values: clone(values),
      ...(source.network_mismatch_acknowledged === true ? { network_mismatch_acknowledged: true } : {}) };
  }

  function editCondition(workspace, name, values, source) {
    const fields = { temperature: ["tempMin", "tempMax"], resistors: ["rTol", "tcr", "aging"], load: ["load"] }[name];
    if (!fields || !values || Object.keys(values).some(key => !fields.includes(key))) throw new Error("Invalid condition fields");
    const normalized = {};
    for (const key of fields) {
      if (values[key] === null || values[key] === undefined || values[key] === "") continue;
      if (typeof values[key] !== "number" || !Number.isFinite(values[key])) throw new Error("条件必须是有限数值");
      if (["rTol", "aging"].includes(key) && (values[key] < 0 || values[key] >= 1) ||
          ["tcr", "load"].includes(key) && values[key] < 0) throw new Error("条件数值范围无效");
      normalized[key] = values[key];
    }
    if (!Object.keys(normalized).length) throw new Error("请填写要采用的条件数值");
    if (name === "temperature" && (normalized.tempMin === undefined || normalized.tempMax === undefined ||
        normalized.tempMin > normalized.tempMax || normalized.tempMin < -273.15)) throw new Error("请填写有效的温度下限和上限");
    const condition = { values: normalized, source: conditionSource(source, normalized) };
    if (sameData(workspace.conditions?.[name], condition)) return workspace;
    const next = clone(workspace);
    next.conditions ||= {};
    next.conditions[name] = condition;
    next.revision++;
    return next;
  }

  function conditionSettings(workspace, settings) {
    const next = normalizedSettings(settings);
    next.conditionSources = Object.fromEntries(Object.entries(workspace.conditions || {}).map(([name, entry]) =>
      [name, clone(entry.source)]));
    return next;
  }

  function conditionConfirmed(source, values) {
    return Boolean(source?.verified === true && source.reference &&
      ["project", "manual", "schematic", "bom", "datasheet"].includes(source.kind) &&
      !["assumed", "typical", "estimated", "unverified"].includes(source.confidence) && source.limit_type !== "typical" &&
      Object.keys(values).length &&
      Object.entries(values).every(([key, value]) => typeof value === "number" && Number.isFinite(value) &&
        source.values?.[key] === value));
  }

  function inputConfiguration(model, blockId, graph) {
    const block = model.blocks?.find(item => item.id === blockId);
    if (!block) return null;
    const route = graph?.inputs?.[blockId];
    let upstream = route?.status === "connected" ? route.upstream : "";
    if (!route) {
      const links = model.connections?.filter(link => link.to.block_id === blockId) || [];
      const rejected = new Set(links.filter(link => link.status === "rejected").map(link => link.from.block_id));
      const confirmed = links.filter(link => link.status === "confirmed").map(link => link.from.block_id);
      const candidates = confirmed.length ? confirmed : model.blocks.filter(parent => parent.id !== blockId && block.input_net &&
        parent.source_id === block.source_id && parent.output_net === block.input_net && !rejected.has(parent.id)).map(parent => parent.id);
      if (candidates.length === 1 && !links.some(link => link.status === "pending")) upstream = candidates[0];
    }
    const entry = model.external_inputs?.find(input => input.block_id === blockId);
    const nominal = entry?.nominal ?? model.vin_nom ?? null;
    const tolerance = entry?.tolerance ?? model.vin_tol ?? null;
    const label = String(block.input_net || "").match(/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)V$/i);
    const labelVoltage = label ? Number(label[0].slice(0, -1)) : null;
    return { upstream, nominal, tolerance, source: entry?.source || null,
      reference: entry?.reference || model.input_reference || "",
      mismatch: !upstream && labelVoltage !== null && typeof nominal === "number" && nominal !== labelVoltage,
      label_voltage: labelVoltage };
  }

  function supplyFlow(model, blockId, results = {}, mode, graph = results._supply_graph) {
    const blocks = new Map((model.blocks || []).map(block => [block.id, block]));
    if (!blocks.has(blockId) || graph?.schema_version !== 1 || !graph.inputs || !Object.hasOwn(graph.inputs, blockId) ||
        !graph.inputs[blockId]?.status) return null;
    const issues = new Map();
    for (const issue of results._issues || []) {
      if (!issues.has(issue.block_id)) issues.set(issue.block_id, []);
      issues.get(issue.block_id).push(issue);
    }

    const blocked = (id, route) => route?.blocked ?? (route?.status === "connected" && (issues.get(id) || []).some(issue =>
      issue.code === "upstream_unavailable" && issue.upstream_block_id === route.upstream));
    const node = id => {
      const block = blocks.get(id);
      const local = issues.get(id) || [];
      const issue = local.find(item => item.severity === "risk") || local[0];
      const points = (results.results || results)[id];
      const voltage = Array.isArray(points) ? points.find(point => block.test_points?.some(tp => tp.id === point.tp_id && tp.net === block.output_net) &&
        Number.isFinite(point.eva_min) && Number.isFinite(point.eva_max) && point.eva_min <= point.eva_max) : null;
      const warning = voltage && resultLabel(voltage, mode) !== "方案试算" ? voltage.warnings?.[0] : "";
      const status = issue?.severity === "risk" || warning ? "risk" : blocked(id, graph.inputs[id]) ? "blocked"
        : issue ? "unassessed" : voltage ? "calculated" : Array.isArray(points) ? "unrecorded" : "pending";
      return { block, status, issue, warning, voltage: voltage || null };
    };
    const input = graph.inputs[blockId];
    const edge = (id, route) => {
      if (route.status !== "connected" || route.upstream === id || !blocks.has(route.upstream)) return null;
      return { from: node(route.upstream), to: node(id), net: blocks.get(route.upstream).output_net, crossPage: route.cross_page,
        blocked: blocked(id, route) };
    };
    const downstream = [], unresolved = [];
    for (const id of blocks.keys()) {
      const route = Object.hasOwn(graph.inputs, id) && graph.inputs[id];
      if (!route || id === blockId) continue;
      if (route.status === "connected" && route.upstream === blockId) downstream.push(edge(id, route));
      else if (route.candidates?.includes(blockId)) unresolved.push({ node: node(id), status: route.status });
    }
    const current = node(blockId);
    return { current, inputs: [{ ...input, net: current.block.input_net, edge: edge(blockId, input) }],
      outputs: current.block.output_net ? [{ net: current.block.output_net, downstream, unresolved }] : [] };
  }

  function moduleLabel(block) {
    const refs = [...new Set((block.components || []).filter(item => item.role === "regulator" && item.ref).map(item => item.ref))];
    const topology = { buck_adj: "Buck", ldo_fixed: "LDO", charge_pump_inverter: "反相电荷泵" }[block.topology];
    const rail = String(block.output_net || "").trim().replace(/^([+-]?\d+(?:\.\d+)?)\s*V$/i, "$1 V");
    const purpose = [rail, topology].filter(Boolean).join(" ");
    return [refs.join(" / "), purpose || block.name || block.id].filter(Boolean).join(" · ");
  }

  function assessmentTrial(workspace, settings, model) {
    if (settings.mode !== "automatic") return null;
    const trial = { inputs: [] };
    const assumed = (reference, values) => ({ kind: "proposal", origin: "assessment-trial", verified: false,
      reference: `首轮试算：${reference}`, values });
    const temperature = workspace.conditions?.temperature;
    if (temperature?.source?.kind === "proposal") {
      const { tempMin, tempMax } = temperature.values;
      trial.temperature = assumed(`${tempMin}～${tempMax} °C（指定试算温度）`, { tempMin, tempMax });
    } else if (!temperature && settings.tempMin === "" && settings.tempMax === "" &&
        model.blocks.some(block => ["buck_adj", "ldo_fixed", "charge_pump_inverter"].includes(block.topology))) {
      trial.temperature = assumed("0～50 °C（室内情景，非项目工况）", { tempMin: 0, tempMax: 50 });
    }

    for (const block of model.blocks) {
      if (!["buck_adj", "ldo_fixed", "charge_pump_inverter"].includes(block.topology)) continue;
      const input = inputConfiguration(model, block.id);
      if (input.upstream || model.connections?.some(link => link.to.block_id === block.id && link.status === "pending")) continue;
      const saved = workspace.inputChoices?.[block.id];
      if (conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }) ||
          input.source?.verified || saved && saved.source?.kind !== "proposal" || input.mismatch) continue;
      const entry = model.external_inputs?.find(item => item.block_id === block.id);
      const ambiguous = model.blocks.some(other => other.id !== block.id && other.output_net === block.input_net &&
        !model.connections?.some(link => link.status === "rejected" && link.from.block_id === other.id && link.to.block_id === block.id));
      if (!entry && (ambiguous || model.sources?.length && input.label_voltage === null)) continue;
      const nominal = entry?.nominal ?? input.label_voltage ?? input.nominal;
      const tolerance = (entry ? entry.tolerance : model.sources?.length ? null : input.tolerance) ?? 0.05;
      if (!Number.isFinite(nominal) || !nominal || !Number.isFinite(tolerance) || tolerance < 0 || tolerance >= 1) continue;
      const values = { nominal, tolerance };
      const source = assumed(`${block.input_net || block.id} 输入 ${nominal} V ±${Number((tolerance * 100).toPrecision(8))}%（非保证供电范围）`, values);
      trial.inputs.push({ block_id: block.id, ...values, reference: source.reference, source });
    }
    return trial.temperature || trial.inputs.length ? trial : null;
  }

  function conditionTodos(workspace, settings) {
    const model = effectiveExtraction(workspace);
    const supported = new Set(["buck_adj", "ldo_fixed", "charge_pump_inverter"]);
    const number = value => value === "" || value === null || value === undefined ? null : Number(value);
    const values = { tempMin: number(settings.tempMin), tempMax: number(settings.tempMax) };
    const strict = settings.mode !== "exploratory";
    const sources = conditionSettings(workspace, settings).conditionSources;
    const todos = [];
    const affected = model.blocks.filter(block => supported.has(block.topology)).map(block => block.id);
    if (strict && affected.length && (!conditionConfirmed(sources.temperature, values) || values.tempMin > values.tempMax)) {
      todos.push({ id: "temperature", type: "temperature", scope: "project", title: "分析温度范围及其来源尚未确认", block_ids: affected });
    }
    for (const block of model.blocks) {
      const input = inputConfiguration(model, block.id);
      if (!input.upstream && (!Number.isFinite(input.nominal) || !input.nominal || !Number.isFinite(input.tolerance) ||
          input.tolerance < 0 || input.tolerance >= 1 || strict && !conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }))) {
        todos.push({ id: "input:" + block.id, type: "input", scope: "input", title: "输入电源范围及其来源尚未确认", block_ids: [block.id] });
      }
      if (!supported.has(block.topology)) {
        todos.push({ id: "model:" + block.id, type: "model", scope: "model", title: "当前拓扑未注册计算模型", block_ids: [block.id] });
        continue;
      }
      const needsLoad = settings.mode === "automatic" || block.topology === "charge_pump_inverter" || block.components?.some(component =>
        component.role === "series_element" || Object.values(component.parameter_sources || {}).some(source => source?.origin === "online"));
      const moduleLoad = block.load_current_a;
      const sharedLoad = number(settings.load);
      if (strict && needsLoad && !conditionConfirmed(block.parameter_sources?.load_current_a, { load: moduleLoad }) &&
          !conditionConfirmed(sources.load, { load: sharedLoad })) {
        todos.push({ id: "load:" + block.id, type: "moduleLoad", scope: "module", title: "负载电流及其来源尚未确认", block_ids: [block.id] });
      }
    }
    return todos;
  }

  function editProperty(workspace, id, key, value) {
    const definition = properties(workspace, id).find(property => property.key === key);
    if (!definition) throw new Error("Unknown property");
    if (value !== undefined && value !== null) {
      if (definition.type === "number") {
        if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("请输入有限数值 finite number");
        if (definition.min !== undefined && value < definition.min || definition.max !== undefined && value >= definition.max) {
          throw new Error("参数超出允许范围 range");
        }
      } else if (definition.type === "choice" && !Object.hasOwn(definition.choices, value)) throw new Error("Invalid component type");
      else if (definition.type === "boolean" && typeof value !== "boolean") throw new Error("Invalid boolean");
      else if (definition.type === "text" && (typeof value !== "string" || value.length > 2000)) throw new Error("Invalid text");
    }
    const overrides = workspace.overrides[id] || {};
    if (value !== undefined && value === definition.value && !definition.conflict &&
        !(key === "verified" && overrides.verified && overrides.verified.value !== value)) return workspace;
    if (value === undefined && workspace.enrichment?.reset_fields?.[id]?.includes(key) &&
        !Object.hasOwn(overrides, key) && !Object.hasOwn(workspace.enrichment?.values?.[id] || {}, key)) return workspace;
    const next = clone(workspace);
    if (value === undefined || value === definition.baseline) {
      if (next.enrichment?.values?.[id]) delete next.enrichment.values[id][key];
      next.enrichment ||= { values: {}, reset_fields: {} };
      next.enrichment.reset_fields ||= {};
      next.enrichment.reset_fields[id] = Array.from(new Set([...(next.enrichment.reset_fields[id] || []), key]));
    }
    next.overrides[id] ||= {};
    if (value === undefined || value === definition.baseline) delete next.overrides[id][key];
    else next.overrides[id][key] = key === "verified" && value === true
      ? { value, proof: verificationPayload(next.overrides[id]) } : { value };
    if (!Object.keys(next.overrides[id]).length) delete next.overrides[id];
    next.revision++;
    return next;
  }

  function effectiveExtraction(workspace) {
    const model = clone(workspace.baseline);
    model.parameter_workflow = true;
    for (const connection of model.connections || []) {
      connection.status = workspace.connectionChoices?.[connection.id] || connection.status;
    }
    for (const [blockId, input] of Object.entries(workspace.inputChoices || {})) {
      model.external_inputs ||= [];
      model.external_inputs = model.external_inputs.filter(item => item.block_id !== blockId);
      if (input) model.external_inputs.push({ block_id: blockId, nominal: input.nominal, tolerance: input.tolerance,
        reference: input.reference, ...(input.source ? { source: clone(input.source) } : {}) });
    }
    for (const [blockId, load] of Object.entries(workspace.loadChoices || {})) {
      const block = model.blocks.find(item => item.id === blockId);
      if (!block || !load) continue;
      if (load.use_common) {
        block.load_current_a = null;
        block.parameter_sources = { ...block.parameter_sources }; delete block.parameter_sources.load_current_a;
        continue;
      }
      block.load_current_a = load.value;
      block.parameter_sources = { ...block.parameter_sources, load_current_a: clone(load.source) };
    }
    for (const device of components(workspace)) {
      const fields = properties(workspace, device.id);
      const evidence = fields.find(property => property.key === "reference")?.value;
      const verified = fields.find(property => property.key === "verified")?.value === true;
      for (const member of device.members.filter(item => item.block_id !== null)) {
        const component = model.blocks.find(block => block.id === member.block_id).components[member.index];
        component.parameters = { ...component.parameters };
        component.parameter_sources = { ...component.parameter_sources };
        for (const property of fields) {
          const value = property.conflict ? null : property.value;
          if (["part", "value", "tol", "tcr_ppm", "aging"].includes(property.key)) component[property.key] = value ?? (property.key === "part" ? "" : null);
          else if (property.engine) component.parameters[property.key] = value;
          if (property.engine || property.key === "part") component.parameter_sources[property.key] = property.enriched || property.reviewed ? property.source : property.modified
            ? { kind: verified && evidence ? "manual" : "proposal", reference: evidence || "未核实的方案调整", verified, origin: "user-edit" }
            : property.conflict ? { kind: "conflict", reference: "原图与 BOM 不一致" } : property.source;
        }
        const fitted = fields.find(property => property.key === "fitted")?.value;
        if (typeof fitted === "boolean") component.parameters.fitted = fitted;
        component.parameters.device_kind = fields.find(property => property.key === "kind")?.value;
      }
    }
    return model;
  }

  function beginRun(workspace, settings) {
    const extraction = effectiveExtraction(workspace);
    const trial = assessmentTrial(workspace, settings, extraction);
    if (trial?.inputs.length) {
      const inputs = new Map(trial.inputs.map(input => [input.block_id, input]));
      extraction.external_inputs = [...(extraction.external_inputs || []).filter(input => !inputs.has(input.block_id)), ...trial.inputs];
    }
    return { id: globalThis.crypto?.randomUUID?.() || `run-${Date.now()}-${workspace.runs.length + 1}`,
      number: workspace.runs.length + 1, revision: workspace.revision,
      started_at: new Date().toISOString(), settings: clone(settings), extraction, ...(trial ? { trial } : {}),
      overrides: clone(workspace.overrides), connectionChoices: clone(workspace.connectionChoices || {}),
      inputChoices: clone(workspace.inputChoices || {}), conditions: clone(workspace.conditions || {}),
      loadChoices: clone(workspace.loadChoices || {}), enrichment: clone({ values: workspace.enrichment?.values || {} }) };
  }

  function completeRun(workspace, run, results) {
    const next = clone(workspace);
    const saved = assessmentSnapshots(next);
    if (saved.some(previous => previous.id === run.id)) throw new Error("Run already recorded");
    if (next.check) (next.checks ||= []).push({ ...next.check, history_order: next.check.history_order ?? saved.length });
    delete next.check;
    delete next.assessment_revision;
    const snapshot = { ...clone(run), results: clone(results), history_order: saved.length + 1,
      completed_at: run.completed_at || new Date().toISOString() };
    if (snapshot.kind === "check") next.check = snapshot;
    else next.runs.push(snapshot);
    return next;
  }

  function compareRuns(workspace, before, after) {
    const equal = (first, second) => JSON.stringify(first ?? null) === JSON.stringify(second ?? null);
    const snapshot = run => ({ ...workspace, baseline: run.extraction, overrides: run.overrides || {},
      connectionChoices: run.connectionChoices || {}, inputChoices: run.inputChoices || {}, enrichment: run.enrichment || {} });
    const previous = snapshot(before);
    const current = snapshot(after);
    const previousDevices = new Map(components(previous).map(device => [device.id, device]));
    const currentDevices = new Map(components(current).map(device => [device.id, device]));
    const parameters = [];
    const resultChanges = [];
    const settingsLabels = { tempMin: "全局温度下限", tempMax: "全局温度上限", rTol: "全局电阻容差",
      tcr: "全局温漂", aging: "全局老化漂移", load: "共用负载", mode: "分析模式", reference: "旧版共用备注", conditionSources: "条件来源与确认" };
    const settingsUnits = { tempMin: "°C", tempMax: "°C", tcr: "ppm/°C", load: "A" };
    const beforeSettings = normalizedSettings(before.settings || {});
    const afterSettings = normalizedSettings(after.settings || {});
    const settings = Object.keys(settingsLabels).filter(key => !sameData(beforeSettings[key], afterSettings[key]))
      .map(key => ({ key, label: settingsLabels[key], unit: settingsUnits[key] || "",
        before: beforeSettings[key] ?? null, after: afterSettings[key] ?? null }));
    for (const id of new Set([...previousDevices.keys(), ...currentDevices.keys()])) {
      const oldDevice = previousDevices.get(id);
      const newDevice = currentDevices.get(id);
      const device = newDevice || oldDevice;
      const oldFields = new Map(oldDevice ? properties(previous, id).map(field => [field.key, field]) : []);
      const newFields = new Map(newDevice ? properties(current, id).map(field => [field.key, field]) : []);
      const fields = [];
      for (const key of new Set([...oldFields.keys(), ...newFields.keys()])) {
        const oldField = oldFields.get(key);
        const newField = newFields.get(key);
        if (equal(oldField?.value, newField?.value)) continue;
        const field = newField || oldField;
        fields.push({ key, label: field.label, unit: field.unit, before: oldField?.value ?? null,
          after: newField?.value ?? null, engine: Boolean(oldField?.engine || newField?.engine) });
      }
      const blockIds = Array.from(new Set([...(oldDevice?.members || []), ...(newDevice?.members || [])]
        .map(member => member.block_id).filter(Boolean)));
      const bound = Array.from(newFields.values()).some(field => field.engine);
      if (bound) for (const setting of settings) {
        const feedback = device.members.some(member => ["fb_top", "fb_bottom"].includes(member.component.role));
        const scoped = ["rTol", "tcr", "aging"].includes(setting.key) ? feedback
          : setting.key === "load" ? device.members.some(member => member.component.role === "series_element" ||
            [current, previous].some(model => model.baseline.blocks?.some(block => block.id === member.block_id && block.topology === "charge_pump_inverter"))) : true;
        if (scoped) fields.push({ ...setting, key: "settings." + setting.key, engine: true });
      }
      for (const blockId of blockIds) {
        const oldInput = (before.extraction.external_inputs || []).find(input => input.block_id === blockId) || null;
        const newInput = (after.extraction.external_inputs || []).find(input => input.block_id === blockId) || null;
        if (!equal(oldInput, newInput)) fields.push({ key: "input." + blockId, label: "外部输入范围", unit: "", before: oldInput, after: newInput, engine: true });
        const loadCondition = run => {
          const block = run.extraction.blocks.find(item => item.id === blockId);
          return { value: block?.load_current_a ?? null, source: block?.parameter_sources?.load_current_a || null };
        };
        const oldLoad = loadCondition(before); const newLoad = loadCondition(after);
        if (!equal(oldLoad, newLoad)) fields.push({ key: "load." + blockId, label: "模块负载条件", unit: "", before: oldLoad, after: newLoad, engine: true });
        const oldLinks = (before.extraction.connections || []).filter(link => link.to.block_id === blockId).map(link => [link.id, link.status]);
        const newLinks = (after.extraction.connections || []).filter(link => link.to.block_id === blockId).map(link => [link.id, link.status]);
        if (!equal(oldLinks, newLinks)) fields.push({ key: "connections." + blockId, label: "输入连接状态", unit: "", before: oldLinks, after: newLinks, engine: true });
      }
      if (fields.length) parameters.push({ id, ref: device.ref, board: device.board, block_ids: blockIds, fields,
        before_locations: clone(oldDevice?.locations || []), after_locations: clone(newDevice?.locations || []) });
    }
    const blocks = new Map([...before.extraction.blocks || [], ...after.extraction.blocks || []].map(block => [block.id, block]));
    const voltageValues = point => point ? Object.fromEntries(["nominal", "eva_min", "eva_max", "rss_min", "rss_max", "unit", "net", "quality"]
      .map(key => [key, point[key] ?? null])) : null;
    let beforePoints = 0, afterPoints = 0;
    for (const [blockId, block] of blocks) {
      const oldResults = before.results[blockId] || before.results.results?.[blockId] || [];
      const newResults = after.results[blockId] || after.results.results?.[blockId] || [];
      beforePoints += oldResults.length;
      afterPoints += newResults.length;
      const points = new Set([...(block.test_points || []).map(point => point.id), ...oldResults.map(point => point.tp_id), ...newResults.map(point => point.tp_id)]);
      for (const pointId of points) {
        const oldResult = oldResults.find(point => point.tp_id === pointId) || null;
        const newResult = newResults.find(point => point.tp_id === pointId) || null;
        if (sameData(voltageValues(oldResult), voltageValues(newResult))) continue;
        resultChanges.push({ id: JSON.stringify([blockId, pointId]), block_id: blockId, tp_id: pointId,
          before: clone(oldResult), after: clone(newResult) });
      }
    }
    const diagnosticsByBlock = snapshot => {
      const groups = new Map();
      const { risks, unassessed } = assessmentSummary(snapshot);
      for (const [category, issues] of [["风险", risks], ["未评估", unassessed]]) for (const issue of issues) {
        const blockId = issue.block_id || "";
        if (!groups.has(blockId)) groups.set(blockId, new Map());
        const line = `${issue.location}：${issue.title}${issue.observation && issue.observation !== issue.title ? `（${issue.observation}）` : ""}`;
        groups.get(blockId).set(JSON.stringify([category, issue.code, line, issue.reason]), { category, line });
      }
      const resultLists = snapshot.results.results || snapshot.results;
      for (const [blockId, points] of Object.entries(resultLists)) {
        if (blockId.startsWith("_") || !Array.isArray(points)) continue;
        for (const point of points) if (resultLabel(point, snapshot.settings.mode) === "方案试算") {
          for (const warning of point.warnings || []) {
            if (!groups.has(blockId)) groups.set(blockId, new Map());
            const category = "试算告警";
            const line = `${point.net || blockId} · ${point.tp_id}：${warning}`;
            groups.get(blockId).set(JSON.stringify([category, line]), { category, line });
          }
        }
      }
      return groups;
    };
    const previousIssues = diagnosticsByBlock(before), currentIssues = diagnosticsByBlock(after);
    const diagnostics = [];
    for (const blockId of new Set([...previousIssues.keys(), ...currentIssues.keys()])) {
      const old = previousIssues.get(blockId) || new Map(), next = currentIssues.get(blockId) || new Map();
      const removed = [...old].filter(([key]) => !next.has(key)).map(([, item]) => item);
      const added = [...next].filter(([key]) => !old.has(key)).map(([, item]) => item);
      if (removed.length || added.length) diagnostics.push({
        id: JSON.stringify([blockId, ""]), block_id: blockId, kind: "diagnostic",
        label: blocks.has(blockId) ? moduleLabel(blocks.get(blockId)) : "本次图纸", removed, added,
      });
    }
    return { parameters, results: resultChanges, settings, diagnostics, beforePoints, afterPoints };
  }

  function issueScope(issue) {
    const scopes = ["project", "input", "module", "component", "upstream", "model"];
    if (scopes.includes(issue.scope)) return issue.scope;
    const codes = { missing_project_conditions: "project", missing_input: "input", unverified_input: "input",
      upstream_unavailable: "upstream", missing_load: "module", unsupported_topology: "model", unsupported_model: "model", missing_model: "model" };
    if (codes[issue.code]) return codes[issue.code];
    if (issue.code === "unverified_parameters") {
      if (issue.reason === "分析温度工况缺少项目依据") return "project";
      if (/^模块 .+ 的外部电源范围缺少/.test(issue.reason || "")) return "input";
    }
    if (/^模块 .+(负载电流|负载规则)/.test(issue.reason || "")) return "module";
    if (/^拓扑缺少角色/.test(issue.reason || "")) return "model";
    return "component";
  }

  function checkDescription(check) {
    const range = value => Array.isArray(value) ? value.every(item => item !== null && item !== undefined)
      ? value[0] === value[1] ? String(value[0]) : value.join("～") : "未注明"
      : value === null || value === undefined ? "未注明" : String(value);
    const units = { C: "°C", A: " A", V: " V" };
    const unit = units[check.unit] || "";
    const labels = { load_uncovered: "负载", temperature_uncovered: "温度", input_uncovered: "输入电压",
      load_exceeds_rating: "实际负载" };
    if (check.code === "part_mismatch") return `当前型号 ${range(check.actual)}，资料对应 ${range(check.documented)}；不能复用其他型号的数据`;
    if (labels[check.code]) return `${labels[check.code]} ${range(check.actual)}${unit}；${check.code === "load_exceeds_rating"
      ? "器件额定输出" : "该参数资料条件"} ${range(check.documented)}${range(check.documented) === "未注明" ? "" : unit}`;
    return check.message;
  }

  function latestAssessmentSnapshot(workspace) {
    return workspace?.check || workspace?.runs.at(-1);
  }

  function assessmentSnapshots(workspace) {
    const history = [...(workspace?.runs || []), ...(workspace?.checks || [])]
      .sort((first, second) => (first.history_order ?? first.number) - (second.history_order ?? second.number));
    if (workspace?.check) history.push(workspace.check);
    return history;
  }

  function assessmentRevision(workspace, snapshot) {
    return snapshot && latestAssessmentSnapshot(workspace)?.id === snapshot.id
      ? workspace.assessment_revision ?? snapshot.revision : snapshot?.revision;
  }

  function assessmentSummary(snapshot) {
    const supported = [], reference = [], risks = [], unassessed = [];
    const snapshotWorkspace = snapshot ? { baseline: snapshot.extraction, bom: { rows: [] }, overrides: {}, runs: [] } : null;
    const blocks = new Map((snapshot?.extraction?.blocks || []).map(block => [block.id, block]));
    const circuit = id => blocks.get(id)?.output_net ? `${blocks.get(id).output_net} 支路` : blocks.get(id)?.name || id;
    const location = (id, ref) => {
      const component = blocks.get(id)?.components?.find(component => canonicalRef(component.ref) === canonicalRef(ref || ""));
      return `${circuit(id)}${ref ? ` · ${ref}${component?.part ? `（${component.part}）` : ""}` : ""}`;
    };
    const voltage = (low, high) => Number.isFinite(low) && Number.isFinite(high) ? `${low}～${high} V` : "未记录";
    const assumption = note => {
      const readable = note.replace(/^(.+?)\s*\/\s*([a-z][a-z0-9_]*)\s*:\s*/, (_match, ref, key) => {
        const device = components(snapshotWorkspace).find(device => device.ref === canonicalRef(ref.trim()));
        const label = device && properties(snapshotWorkspace, device.id).find(field => field.key === key)?.label;
        return `${ref.trim()} · ${label || "参数"}：`;
      });
      return readable.replace(/；未获得本次完整工况保证，不作为验证通过结论/g, "");
    };
    for (const [blockId, points] of Object.entries(snapshot?.results || {})) {
      if (blockId.startsWith("_") || !Array.isArray(points)) continue;
      for (const point of points) {
        const trial = resultLabel(point, snapshot.settings?.mode) === "方案试算";
        const row = { ...point, trial, block_id: blockId, circuit: circuit(blockId),
          location: `${point.net || circuit(blockId)} · ${point.tp_id}`,
          voltage_range: voltage(point.eva_min, point.eva_max), rss_range: voltage(point.rss_min, point.rss_max),
          assumptions: (point.assumptions || []).map(assumption), assumption_details: point.assumptions || [] };
        (point.quality === "reference" || snapshot.settings?.mode === "exploratory" ? reference : supported).push(row);
        for (const warning of trial ? [] : point.warnings || []) risks.push({ block_id: blockId, reason: warning, tp_id: point.tp_id,
          location: row.location, title: "输出存在电气告警", observation: warning,
          impact: "该路输出可能偏离目标电压，不能仅按正常稳压数值使用",
          action: "按告警检查供电裕量、负载及器件参数，调整设计后重新分析" });
      }
    }
    for (const issue of snapshot?.results?._issues || []) {
      const details = (issue.parameter_diagnostics || []).flatMap(parameter => parameter.checks || [])
        .filter(check => ["part_mismatch", "load_uncovered", "temperature_uncovered", "input_uncovered", "load_exceeds_rating"].includes(check.code))
        .map(checkDescription);
      const parameters = snapshotWorkspace ? parameterDiagnostics(snapshotWorkspace, issue) : [];
      const explanation = details.join("；") || (parameters.length
        ? parameters.map(parameter => `${parameter.component_ref} · ${parameter.label}：本次未取得可用于该工况的足够数据`).join("；") : issue.reason);
      let observation = explanation;
      let title = "该支路的电路检查尚未完成";
      let impact = "目前无法给出这条支路的有效输出电压范围";
      let action = "补齐下述缺口后重新评估，本次不将这条支路计为通过";
      if (issue.code === "no_supported_power_blocks") {
        title = "未识别到受支持的电源模块";
        impact = "未计算任何电压，不能视为验证通过";
        action = "核对是否选中了电源电路所在页；若选页无误，请核对识别结果及软件支持的电路类型";
      } else if (issue.code === "output_current_rating_exceeded") {
        title = "负载电流超出器件额定值";
        impact = "超出保证输出能力，可能限流或掉压；该支路不提供稳压输出结果";
        action = "按实际负载重新选型或调整供电方案，并复核散热；修改设计后重新分析";
      } else if (issue.code === "upstream_unavailable") {
        title = `等待${circuit(issue.upstream_block_id)}的有效输出`;
        observation = `${circuit(issue.upstream_block_id)}尚无有效电压结果，${circuit(issue.block_id)}暂不能继续计算`;
        impact = "上游电压范围尚未确定，这条下游支路不能单独算出有效结果";
        action = `先处理${circuit(issue.upstream_block_id)}的问题，再重新计算这条支路`;
      } else if (issue.code === "unconfirmed_connection") {
        title = "跨页供电连接待确认";
        action = "核对图纸上这条支路的供电来源，确认或排除待定连接后重算";
      } else if (issue.code === "missing_input" || issueScope(issue) === "input") {
        title = "外部供电条件不完整";
        impact = "无法判断最低输入电压时该支路能否正常工作";
        action = "在“分析条件”集中补充实际外部供电标称值、容差或供电连接";
      } else if (issueScope(issue) === "project" || issue.parameter_keys?.includes("load_current_a")) {
        title = "实际项目工况尚不完整";
        action = "在“分析条件”集中补充温度或实际负载，器件手册不能代替项目输入";
      } else if (issue.code === "unsupported_model" || issue.code === "not_fitted") {
        title = issue.code === "not_fitted" ? "计算所需器件标为不装" : "电路模型尚不能覆盖该支路";
        if (issue.code === "unsupported_model") observation = "当前识别的电路类型还没有可用的计算模型";
        action = "核对实际装配、拓扑与供电连接，再使用对应模型重新分析";
      } else if (parameters.some(parameter => parameter.state === "value_missing")) {
        title = `缺少${parameters.filter(parameter => parameter.state === "value_missing").map(parameter => parameter.label).join("、")}`;
        action = "系统需要取得该参数的有效数值或改用适用模型；当前已有引用无需重复确认";
      } else if (details.length) {
        title = "现有参数没有覆盖实际工况";
        action = "需要覆盖实际负载、输入及温度的数据；不将测试点参数直接外推使用";
      } else if (parameters.length) {
        title = "尚未取得可用于本次工况的器件参数";
        action = "由系统补充匹配规格，本次先保留为未评估，不要求逐条批准已有引用";
      }
      (issue.severity === "risk" ? risks : unassessed).push({ ...issue, explanation,
        location: issue.block_id ? location(issue.block_id, issue.component_ref) : "本次图纸",
        title, observation, impact, action });
    }
    const coverageLabels = {
      unreadable_regions: "部分区域未看清或没有读取回执",
      no_module_on_page: "未建立电源模块",
      invalid_model: "识图候选与原图范围不一致",
      unsupported_topology: "当前引擎不支持该拓扑",
      insufficient_evidence: "缺少可定位的关键输入或输出连线证据",
      conflicting_model: "模块识别或连线证据互相冲突",
      unconfirmed_connection: "关键供电关系未确认",
      unconfirmed_bom: "本页未得到与原始页对应的 BOM 条目",
    };
    for (const issue of snapshot?.extraction?.recognition?.unresolved || []) {
      if (!coverageLabels[issue.code]) continue;
      const observation = coverageLabels[issue.code];
      unassessed.push({ code: issue.code, location: [issue.name || "本次图纸", issue.label].filter(Boolean).join(" · "),
        title: "识图未确认", observation, impact: "未确认区域或支路未作为完整评估依据",
        action: "已完成本次自动复核，不推断未提供的连线或电压" });
    }
    return { supported, reference, risks, unassessed };
  }

  function resultLabel(point, mode) {
    if (mode === "legacy") return "旧版存档值（评级未记录）";
    if (mode === "exploratory" || point.assumptions?.some(note => note.startsWith("首轮试算："))) return "方案试算";
    return point.quality === "reference" ? "参考估算" : "按已记录依据计算";
  }

  function assessmentConclusion(summary) {
    if (summary.risks.length) return `发现 ${summary.risks.length} 项电气风险，请优先处理，再验证相关支路的输出。`;
    if (summary.unassessed.length) return `评估尚未完成：还有 ${summary.unassessed.length} 项未评估，先解决下列阻塞项。`;
    if (summary.reference.length) return "本次结果包含参考估算，请按列出的假设使用，不作为保证范围。";
    if (summary.supported.length) return "已完成本次可计算项目，已检查项目未发现电气告警。";
    return "本次尚未生成有效电压结果，请先检查电路模型和实际工况。";
  }

  function parameterDiagnostics(workspace, issue) {
    if (issueScope(issue) !== "component") return [];
    if (!["missing_parameters", "unverified_parameters", "invalid_parameters"].includes(issue.code) && !issue.parameter_diagnostics?.length) return [];
    const ref = issue.component_ref || issue.reason?.match(/^(?:器件|电阻|串联器件|必需器件) ([A-Za-z]+\d+[A-Za-z]?)/)?.[1];
    if (!ref) return [];
    const device = components(workspace).find(item => item.ref === canonicalRef(ref) &&
      (!issue.block_id || item.members.some(member => member.block_id === issue.block_id)));
    if (!device) return [];
    const fields = properties(workspace, device.id);
    const recorded = issue.parameter_diagnostics || [];
    const keys = recorded.length ? recorded.map(detail => detail.key) : issue.parameter_keys?.length ? issue.parameter_keys
      : issue.reason?.match(/的 ([a-z][a-z0-9_]*)/i)?.slice(1) || [];
    return keys.map(key => {
      const property = fields.find(field => field.key === key);
      if (!property) return null;
      const diagnostic = recorded.find(detail => detail.key === key);
      const value = diagnostic ? diagnostic.value : property.value;
      const state = diagnostic?.state || (issue.code === "invalid_parameters" ? "value_invalid"
        : value === null && issue.code === "missing_parameters" ? "value_missing" : "source_unverified");
      const labels = { value_missing: "尚未填写数值", value_invalid: "数值范围或格式需修正",
        source_unverified: "数值已填写，系统未取得保证依据", source_inapplicable: "资料测试条件与本次不同" };
      const description = !diagnostic && value === null && state === "source_unverified"
        ? "旧轮次未记录数值及具体核实结果" : labels[state] || "待核对";
      const relevant = diagnostic?.checks?.filter(check => ["part_mismatch", "load_uncovered", "temperature_uncovered", "input_uncovered"].includes(check.code));
      const summary = `${device.ref} · ${property.label}：${relevant?.length ? relevant.map(checkDescription).join("；") : description}`;
      return { key, state, value, label: property.label, unit: property.unit, component_ref: ref, device_id: device.id,
        block_id: issue.block_id, source: diagnostic ? diagnostic.source : property.source,
        checks: diagnostic?.checks || [{ code: "legacy_detail_missing", message: "旧轮次未记录具体的来源或适用性检查结果；重新分析可更新诊断" }],
        summary, legacy: !diagnostic,
        action: state.startsWith("value_") ? "value" : "source",
        action_label: `${state === "value_missing" ? "补充" : state === "value_invalid" ? "修正" : "查看"}${property.label}${state.startsWith("value_") ? "" : "资料详情"}` };
    }).filter(Boolean);
  }

  function analysisSummary(workspace, run, settings) {
    const conditions = conditionTodos(workspace, settings).filter(item => item.type !== "model");
    if (!run) return { conditions, groups: [] };
    const snapshot = { ...workspace, baseline: run.extraction, bom: { rows: [] }, overrides: {}, enrichment: {} };
    const diagnosis = moduleDiagnostics(run.extraction, run.results);
    const groups = diagnosis.groups.filter(group => !["project", "input", "module"].includes(group.scope)).map(group => {
      const parameters = parameterDiagnostics(snapshot, group.root_issue);
      const job = workspace.enrichment?.job;
      const searching = job?.status === "queued" && parameters.some(parameter =>
        job.pending_groups ? job.pending_groups.some(query => query.targets.includes(parameter.device_id) && query.missing.includes(parameter.key))
          : (job.groups || []).some(item => item.query?.refs?.includes(parameter.component_ref) && item.query.missing.includes(parameter.key)));
      const checks = parameters.flatMap(parameter => parameter.checks);
      const specific = checks.filter(check => ["load_uncovered", "input_uncovered", "temperature_uncovered", "part_mismatch"].includes(check.code));
      const owner = parameters.some(parameter => parameter.action === "value" && parameter.key === "value") ? "user" : "system";
      const title = group.scope === "model" ? "当前模型不支持" : owner === "user" ? "器件标称值未识别" : searching ? "系统正在查找器件资料" : "器件资料不足，暂不能计算";
      return { ...group, parameters, owner, searching, title,
        checks: specific.length ? specific : checks.filter(check => check.code !== "confirmation_missing" || checks.length === 1) };
    });
    return { conditions, groups };
  }

  function nextStep(workspace, snapshot, settings, { busy = false, historical = false, researchState = "", automatic = null } = {}) {
    const points = Object.entries(snapshot?.results || {}).filter(([id, value]) => !id.startsWith("_") && Array.isArray(value));
    const calculated = points.filter(([, value]) => value.length).length;
    const base = { calculated, user_tasks: [], system: "", result: "" };
    if (historical) return { ...base, stage: "history", title: snapshot.kind === "check"
      ? "正在查看历史检查，只读" : `正在查看第 ${snapshot.number} 轮，只读`,
      result: "当前草稿和补参不会改写这份历史结果", action: "latest" };
    if (busy) return { ...base, stage: "checking", title: "正在检查条件并计算可用支路", action: "" };
    const model = effectiveExtraction(workspace);
    const summary = analysisSummary(workspace, snapshot, settings);
    const pending = (model.connections || []).filter(link => link.status === "pending");
    const stale = snapshot && (workspace.revision !== assessmentRevision(workspace, snapshot) || !sameSettings(settings, snapshot.settings));
    const values = stale ? [] : summary.groups.flatMap(group =>
      group.owner === "user" ? group.parameters.filter(parameter => parameter.action === "value") : []);
    base.user_tasks = [...(pending.length ? [`确认 ${pending.length} 项供电连接`] : []),
      ...summary.conditions.map(condition => condition.title), ...values.map(parameter => parameter.summary)];
    const job = workspace.enrichment?.job;
    const groups = job?.groups || [];
    const candidates = groups.filter(group => group.status === "pending" && !group.adopted).length;
    if (candidates) base.user_tasks.push(`${candidates} 组器件保留待选候选，必要时集中选择实际料号/规格`);
    const missing = groups.reduce((count, group) => count + (group.missing?.length || 0), 0);
    const querying = job?.status === "queued" && !["ended", "error"].includes(researchState);
    base.system = researchState === "error" ? "资料查询未完成，可查看失败原因后重试"
      : researchState === "ended" ? "上次资料查询已结束，需要时可重新查找"
      : querying ? `正在查询器件资料：${job.total || 0} 组`
      : candidates || missing ? `资料建议待核对 ${candidates} 组，仍缺 ${missing} 项` : "暂无进行中的资料查询";
    base.result = stale ? "输入已修改，当前输入尚未重新检查计算"
      : calculated ? `本次已计算 ${calculated} 个模块，其他问题仍单独列出`
      : snapshot ? "当前仅有缺项检查，未生成分析轮次" : "尚未检查当前输入";
    if (!stale && snapshot?.results._issues?.some(issue => issue.code === "no_supported_power_blocks")) {
      return { ...base, stage: "no-supported-blocks", title: "未识别到受支持的电源模块",
        result: "图纸和识别结果已保留，本次未计算电压。请核对是否选中了电源电路所在页。", action: "report" };
    }
    if (automatic?.phase === "delivered" && !stale) return { ...base, stage: "delivered",
      title: candidates ? "评估结果已交付，部分器件候选保留待选" : "自动评估已完成：结果、参考估算、风险和未评估项分别列出",
      result: "下方是当前输入的评估结论；未找到资料的项目不会反复要求逐项确认", action: candidates ? "research" : "report" };
    if (automatic?.phase === "paused") return { ...base, stage: "paused",
      title: "自动评估已暂停，保留你的修改", result: automatic.message, action: "automatic" };
    if (automatic?.phase === "researching" && querying) return { ...base, stage: "research", title: "正在查找器件资料", action: "" };
    if (pending.length) return { ...base, stage: "connections", title: "下一步：确认供电连接", action: "connections" };
    if (summary.conditions.length) return { ...base, stage: "conditions", title: "下一步：设置分析条件", action: "conditions",
      condition_type: summary.conditions.some(condition => condition.type === "temperature") ? "temperature" : "conditions" };
    if (querying) return { ...base, stage: "research", title: "系统正在补齐器件资料，你可以继续查看图纸", action: "research" };
    if (stale || !snapshot) return { ...base, stage: "analysis", title: "下一步：检查并分析当前参数", action: automatic ? "automatic" : "analyze" };
    if (calculated && snapshot.results._analysis_status === "complete") return { ...base, stage: "complete",
      title: snapshot.settings.mode === "exploratory" ? "试算完成（含假设），可生成报告" : "本轮计算完成，可生成报告", action: "report" };
    if (values.length) return { ...base, stage: "values", title: "下一步：补充未识别的器件标称值", action: "parameter", parameter: values[0] };
    if (summary.groups.length && summary.groups.every(group => group.scope === "model")) return {
      ...base, stage: calculated ? "partial" : "unsupported", title: calculated
        ? "部分支路已计算，其余模块需核对计算模型" : "当前没有受支持的可计算模块",
      action: "module", block_id: summary.groups[0].root_block_ids[0] };
    if (summary.groups.length) return { ...base, stage: calculated ? "partial" : "sources",
      title: calculated ? "部分支路已计算，其余支路资料不足" : "系统尚未取得可用于本次分析的数据", action: "automatic" };
    return { ...base, stage: "empty", title: "当前未找到可计算的测试点，请核对识别模型", action: model.blocks?.length ? "module" : "",
      block_id: model.blocks?.[0]?.id };
  }

  function reviewParameter(workspace, review) {
    const run = latestAssessmentSnapshot(workspace);
    if (!run || run.id !== review.run_id || assessmentRevision(workspace, run) !== workspace.revision) throw new Error("诊断或参数已变化，请重新分析后再确认来源");
    if (review.guaranteed !== true || !String(review.reference || "").trim() || review.reference.length > 2000) throw new Error("请填写资料位置并明确确认本项保证规格");
    const device = components(workspace).find(item => item.id === review.device_id);
    if (!device) throw new Error("未找到当前器件");
    const issue = (run.results._issues || []).find(item => canonicalRef(item.component_ref) === device.ref &&
      device.members.some(member => member.block_id === item.block_id) && item.parameter_diagnostics?.some(detail => detail.key === review.key));
    const diagnostic = issue?.parameter_diagnostics.find(detail => detail.key === review.key);
    const allowed = ["confirmation_missing", "source_missing", "reference_missing", "source_unverified"];
    if (!diagnostic || diagnostic.state !== "source_unverified" || !diagnostic.conditions ||
        !diagnostic.checks.length || diagnostic.checks.some(check => !allowed.includes(check.code))) throw new Error("此项需补充适用的保证资料，不能仅确认现有来源");
    const field = properties(workspace, device.id).find(field => field.key === review.key && field.engine && field.type === "number");
    if (!field || typeof diagnostic.value !== "number" || !Number.isFinite(diagnostic.value)) throw new Error("该项数值无效，不能确认来源");
    const next = clone(editProperty(workspace, device.id, review.key, diagnostic.value));
    const fields = properties(workspace, device.id);
    const conditions = diagnostic.conditions;
    next.overrides[device.id] ||= {};
    next.overrides[device.id][review.key] = { value: diagnostic.value, source: { kind: "manual", origin: "review", verified: true,
      reference: review.reference.trim(), reviewed_value: diagnostic.value, limit_type: "guaranteed", condition_scope: "project_conditions",
      matched_part: fields.find(field => field.key === "part")?.value || "", model_kind: fields.find(field => field.key === "kind").value,
      temp_min: conditions.temp_min, temp_max: conditions.temp_max, load_min_a: conditions.load_a, load_max_a: conditions.load_a,
      vin_min_v: conditions.input_min_v, vin_max_v: conditions.input_max_v } };
    next.revision = workspace.revision + 1;
    return next;
  }

  function moduleDiagnostics(model, results = {}) {
    const issues = new Map();
    for (const issue of results._issues || []) {
      if (!issues.has(issue.block_id)) issues.set(issue.block_id, []);
      issues.get(issue.block_id).push(issue);
    }
    const groups = new Map();
    const byBlock = {};
    for (const block of model.blocks || []) {
      const local = issues.get(block.id) || [];
      const issue = local[0];
      const chain = [block.id];
      let root = issue;
      const visited = new Set(chain);
      while (root && issueScope(root) === "upstream" && root.upstream_block_id && !visited.has(root.upstream_block_id)) {
        visited.add(root.upstream_block_id);
        chain.unshift(root.upstream_block_id);
        const parent = issues.get(root.upstream_block_id)?.[0];
        if (!parent) break;
        root = parent;
      }
      const scope = issue ? issueScope(issue) : "";
      const resolved = Boolean(root && issueScope(root) !== "upstream");
      const groupId = root ? JSON.stringify(issueScope(root) === "project"
        ? ["project", root.reason] : [root.block_id, root.code, root.reason]) : "";
      const points = results[block.id] || [];
      byBlock[block.id] = { block, issues: local, scope, chain, group_id: groupId,
        root_issue: root || null, root_block_id: root?.block_id || "", root_resolved: resolved,
        status: issue ? issue.severity === "risk" ? "risk" : scope === "upstream" ? "blocked" : "unavailable"
          : points.some(point => point.warnings?.length) ? "risk" : Object.hasOwn(results, block.id) ? "ready" : "pending" };
      if (!root) continue;
      if (!groups.has(groupId)) groups.set(groupId, { id: groupId, scope: issueScope(root), reason: root.reason,
        root_issue: root, root_block_ids: [], affected_block_ids: [] });
      const group = groups.get(groupId);
      if (!group.root_block_ids.includes(root.block_id)) group.root_block_ids.push(root.block_id);
      group.affected_block_ids.push(block.id);
    }
    return { byBlock, groups: [...groups.values()] };
  }

  return { createWorkspace, components, properties, calculationProperties, editProperty, effectiveExtraction,
    beginRun, completeRun, compareRuns, normalizeBom, canonicalRef, issueScope, moduleDiagnostics,
    conditionSource, editCondition, conditionSettings, conditionConfirmed, inputConfiguration, supplyFlow, moduleLabel, conditionTodos, assessmentTrial, parameterDiagnostics, reviewParameter, analysisSummary, nextStep, sameData, sameSettings, checkDescription, latestAssessmentSnapshot, assessmentSnapshots, assessmentRevision, assessmentSummary, assessmentConclusion, resultLabel };
});