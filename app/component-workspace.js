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
    field("part_number", "内部料号", "", { type: "text" }),
    field("package", "封装", "", { type: "text" }),
    field("fitted", "装配状态", "", { type: "boolean" }),
  ];
  const kinds = { resistor: "电阻", capacitor: "电容", inductor: "电感", ferrite: "磁珠", diode: "二极管/LED",
    bjt: "三极管", mosfet: "MOSFET", buck_adj: "可调 Buck", ldo_fixed: "固定 LDO", charge_pump_inverter: "电荷泵",
    opamp: "运放", logic: "逻辑 IC", crystal: "晶振", transformer: "变压器", battery: "电池", connector: "连接器", unknown: "未知/其他" };
  const resistor = [field("value", "阻值", "ohm", { min: 0, engine: true }),
    field("tol", "容差", "比例", { min: 0, max: 1, engine: true }),
    field("tcr_ppm", "温漂", "ppm/C", { min: 0, engine: true }),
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
    const result = template(device, kind, workspace).map(definition => {
      const original = initialProperty(workspace, device, definition.key);
      if (definition.key === "kind" && original.value === null) original.value = deviceKind(device);
      const override = workspace.overrides[id]?.[definition.key];
      return { ...definition, baseline: original.value, value: definition.key === "verified" && override
        ? verified : override ? override.value : original.value,
        source: override ? { kind: verified && reference ? "manual" : "proposal", reference: reference || "未核实的方案调整" } : original.source,
        modified: Boolean(override), conflict: original.conflict && !override, candidates: original.candidates };
    });
    index.fields.set(id, result);
    return result;
  }

  function verificationPayload(overrides = {}) {
    return JSON.stringify(Object.entries(overrides).filter(([key]) => !["verified", "notes"].includes(key))
      .sort(([first], [second]) => first.localeCompare(second)).map(([key, entry]) => [key, entry.value]));
  }

  function createWorkspace(extraction, bom = {}) {
    return { schema_version: 1, revision: 0, baseline: clone(extraction), bom: normalizeBom(bom), overrides: {},
      connectionChoices: {}, inputChoices: {}, runs: [] };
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
        reference: input.reference });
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
          if (property.engine || property.key === "part") component.parameter_sources[property.key] = property.modified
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
      inputChoices: clone(workspace.inputChoices || {}) };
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
      connectionChoices: run.connectionChoices || {}, inputChoices: run.inputChoices || {} });
    const previous = snapshot(before);
    const current = snapshot(after);
    const previousDevices = new Map(components(previous).map(device => [device.id, device]));
    const currentDevices = new Map(components(current).map(device => [device.id, device]));
    const parameters = [];
    const resultChanges = [];
    const settingsLabels = { tempMin: "全局温度下限", tempMax: "全局温度上限", rTol: "全局电阻容差",
      tcr: "全局温漂", aging: "全局老化漂移", load: "全局负载", mode: "分析模式", reference: "全局参数依据" };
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
        const scoped = ["tempMin", "tempMax", "rTol", "tcr", "aging"].includes(setting.key) ? feedback
          : setting.key === "load" ? device.members.some(member => member.component.role === "series_element" ||
            [current, previous].some(model => model.baseline.blocks?.some(block => block.id === member.block_id && block.topology === "charge_pump_inverter"))) : true;
        if (scoped) fields.push({ ...setting, key: "settings." + setting.key, unit: "", engine: true });
      }
      for (const blockId of blockIds) {
        const oldInput = (before.extraction.external_inputs || []).find(input => input.block_id === blockId) || null;
        const newInput = (after.extraction.external_inputs || []).find(input => input.block_id === blockId) || null;
        if (!equal(oldInput, newInput)) fields.push({ key: "input." + blockId, label: "外部输入范围", unit: "", before: oldInput, after: newInput, engine: true });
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

  return { createWorkspace, components, properties, editProperty, effectiveExtraction,
    beginRun, completeRun, compareRuns, normalizeBom, canonicalRef };
});