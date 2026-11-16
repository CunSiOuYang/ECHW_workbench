(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ComponentWorkspace = factory();
})(globalThis, function () {
  const clone = value => JSON.parse(JSON.stringify(value));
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
    else if (power[kind]) extra = power[kind].map(definition => ({ ...definition, engine: true }));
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
    const next = clone(workspace);
    next.conditions ||= {};
    next.conditions[name] = { values: normalized, source: conditionSource(source, normalized) };
    next.revision++;
    return next;
  }

  function conditionSettings(workspace, settings) {
    const next = clone(settings);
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

  function inputConfiguration(model, blockId) {
    const block = model.blocks?.find(item => item.id === blockId);
    if (!block) return null;
    const connection = model.connections?.find(link => link.status === "confirmed" && link.to.block_id === blockId);
    const local = model.blocks.find(parent => parent.id !== blockId && block.input_net &&
      parent.source_id === block.source_id && parent.output_net === block.input_net);
    const upstream = connection?.from.block_id || local?.id || "";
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

  function conditionTodos(workspace, settings) {
    const model = effectiveExtraction(workspace);
    const supported = new Set(["buck_adj", "ldo_fixed", "charge_pump_inverter"]);
    const number = value => value === "" || value === null || value === undefined ? null : Number(value);
    const values = { tempMin: number(settings.tempMin), tempMax: number(settings.tempMax) };
    const strict = settings.mode === "strict";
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
      const needsLoad = block.topology === "charge_pump_inverter" || block.components?.some(component =>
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
            ? { kind: verified && evidence ? "manual" : "proposal", reference: evidence || "未核实的方案调整", verified }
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
    return { id: globalThis.crypto?.randomUUID?.() || `run-${Date.now()}-${workspace.runs.length + 1}`,
      number: workspace.runs.length + 1, revision: workspace.revision,
      started_at: new Date().toISOString(), settings: clone(settings), extraction: effectiveExtraction(workspace),
      overrides: clone(workspace.overrides), connectionChoices: clone(workspace.connectionChoices || {}),
      inputChoices: clone(workspace.inputChoices || {}), conditions: clone(workspace.conditions || {}),
      loadChoices: clone(workspace.loadChoices || {}), enrichment: clone({ values: workspace.enrichment?.values || {} }) };
  }

  function completeRun(workspace, run, results) {
    const next = clone(workspace);
    if (next.runs.some(previous => previous.id === run.id)) throw new Error("Run already recorded");
    next.runs.push({ ...clone(run), results: clone(results), completed_at: new Date().toISOString() });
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
      tcr: "全局温漂", aging: "全局老化漂移", load: "全局负载", mode: "分析模式", reference: "旧版共用备注", conditionSources: "条件来源与确认" };
    const settings = Object.keys(settingsLabels).filter(key => !equal(before.settings?.[key], after.settings?.[key]))
      .map(key => ({ key, label: settingsLabels[key], before: before.settings?.[key] ?? null, after: after.settings?.[key] ?? null }));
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
        if (scoped) fields.push({ ...setting, key: "settings." + setting.key, unit: "", engine: true });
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
    for (const [blockId, block] of blocks) {
      const oldIssues = (before.results._issues || []).filter(issue => issue.block_id === blockId).map(issue => ({ code: issue.code, reason: issue.reason }));
      const newIssues = (after.results._issues || []).filter(issue => issue.block_id === blockId).map(issue => ({ code: issue.code, reason: issue.reason }));
      const oldResults = before.results[blockId] || before.results.results?.[blockId] || [];
      const newResults = after.results[blockId] || after.results.results?.[blockId] || [];
      const points = new Set([...(block.test_points || []).map(point => point.id), ...oldResults.map(point => point.tp_id), ...newResults.map(point => point.tp_id)]);
      const values = point => point ? Object.fromEntries(["nominal", "eva_min", "eva_max", "rss_min", "rss_max", "unit", "net", "warnings"]
        .map(key => [key, point[key] ?? null])) : null;
      for (const pointId of points) {
        const oldResult = oldResults.find(point => point.tp_id === pointId) || null;
        const newResult = newResults.find(point => point.tp_id === pointId) || null;
        if (equal(values(oldResult), values(newResult)) && equal(oldIssues, newIssues)) continue;
        resultChanges.push({ id: JSON.stringify([blockId, pointId]), block_id: blockId, tp_id: pointId,
          before: clone(oldResult), after: clone(newResult), before_issues: oldIssues, after_issues: newIssues });
      }
      if (!points.size && !equal(oldIssues, newIssues)) resultChanges.push({ id: JSON.stringify([blockId, ""]), block_id: blockId,
        tp_id: "", before: null, after: null, before_issues: oldIssues, after_issues: newIssues });
    }
    return { parameters, results: resultChanges, settings };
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
        source_unverified: "数值已填写，来源待核实", source_inapplicable: "数值已填写，资料适用性待核对" };
      const description = !diagnostic && value === null && state === "source_unverified"
        ? "旧轮次未记录数值及具体核实结果" : labels[state] || "待核对";
      const summary = `${device.ref} · ${property.label}：${description}`;
      return { key, state, value, label: property.label, unit: property.unit, component_ref: ref, device_id: device.id,
        block_id: issue.block_id, source: diagnostic ? diagnostic.source : property.source,
        checks: diagnostic?.checks || [{ code: "legacy_detail_missing", message: "旧轮次未记录具体的来源或适用性检查结果；重新分析可更新诊断" }],
        summary, legacy: !diagnostic,
        action: state.startsWith("value_") ? "value" : "source",
        action_label: `${state === "value_missing" ? "补充" : state === "value_invalid" ? "修正" : "核实"}${property.label}${state.startsWith("value_") ? "" : "资料"}` };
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
        (job.groups || []).some(item => item.query?.refs?.includes(parameter.component_ref)) || !job.groups?.length);
      const checks = parameters.flatMap(parameter => parameter.checks);
      const specific = checks.filter(check => ["load_uncovered", "input_uncovered", "temperature_uncovered", "part_mismatch"].includes(check.code));
      const owner = parameters.some(parameter => parameter.action === "value" && parameter.key === "value") ? "user" : "system";
      const title = group.scope === "model" ? "当前模型不支持" : owner === "user" ? "器件标称值未识别" : searching ? "系统正在查找器件资料" : "器件资料不足，暂不能计算";
      return { ...group, parameters, owner, searching, title,
        checks: specific.length ? specific : checks.filter(check => check.code !== "confirmation_missing" || checks.length === 1) };
    });
    return { conditions, groups };
  }

  function reviewParameter(workspace, review) {
    const run = workspace.runs.at(-1);
    if (!run || run.id !== review.run_id || run.revision !== workspace.revision) throw new Error("诊断或参数已变化，请重新分析后再确认来源");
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
    const next = editProperty(workspace, device.id, review.key, diagnostic.value);
    const fields = properties(workspace, device.id);
    const conditions = diagnostic.conditions;
    next.overrides[device.id] ||= {};
    next.overrides[device.id][review.key] = { value: diagnostic.value, source: { kind: "manual", origin: "review", verified: true,
      reference: review.reference.trim(), reviewed_value: diagnostic.value, limit_type: "guaranteed", condition_scope: "project_conditions",
      matched_part: fields.find(field => field.key === "part")?.value || "", model_kind: fields.find(field => field.key === "kind").value,
      temp_min: conditions.temp_min, temp_max: conditions.temp_max, load_min_a: conditions.load_a, load_max_a: conditions.load_a,
      vin_min_v: conditions.input_min_v, vin_max_v: conditions.input_max_v } };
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
        status: issue ? scope === "upstream" ? "blocked" : "unavailable"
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
    conditionSource, editCondition, conditionSettings, conditionConfirmed, inputConfiguration, conditionTodos, parameterDiagnostics, reviewParameter, analysisSummary };
});