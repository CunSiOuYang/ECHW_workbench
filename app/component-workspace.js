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
    isolated_dc_dc_fixed: "固定输出隔离 DC/DC",
    opamp: "运放", logic: "逻辑 IC", crystal: "晶振", transformer: "变压器", battery: "电池", connector: "连接器", unknown: "未知/其他" };
  const drawingAreas = Object.freeze({ input_power: "电源输入", protection: "保护与滤波", conversion: "电源转换",
    isolation: "隔离", output: "输出与负载", feedback: "反馈与采样", control: "控制与信号" });
  const drawingDeviceKinds = Object.freeze({ ...kinds, fuse: "保险丝", switch: "开关", converter: "电源模块", ic: "集成电路" });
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
    isolated_dc_dc_fixed: [field("vout_nom", "输出标称值", "V", { min: 0 }),
      field("vout_min_v", "保证输出下限", "V", { min: 0, officialOnly: true }),
      field("vout_max_v", "保证输出上限", "V", { min: 0, officialOnly: true })],
    charge_pump_inverter: [field("rout_min_ohm", "输出内阻下限", "ohm", { min: 0 }),
      field("rout_max_ohm", "输出内阻上限", "ohm", { min: 0 })],
  };
  const hasPowerModel = topology => Object.hasOwn(power, topology);
  const isFixedConverter = stage => stage?.topology === "isolated_dc_dc_fixed";
  const requiresPairedSupply = (from, to) => isFixedConverter(from) || isFixedConverter(to);

  function fixedConverterSetupIssue(stage) {
    if (!isFixedConverter(stage)) return "";
    const setup = stage.fixed_dc_dc;
    if (!setup?.paired_ports) return "隔离 DC/DC 的输入或输出回流尚未成对确认";
    const part = stage.components?.find(item => item.role === "regulator")?.part;
    if (!part || String(setup.part).trim().toUpperCase() !== part.trim().toUpperCase())
      return "器件型号与原图端口、控制证据尚未匹配";
    if (!["no_pin", "open", "input_return", "input_positive"].includes(setup.enable_wiring))
      return "ON/OFF 由外部电路驱动或接法未确认；不能保证本工况内开启";
    if (!["default", "select_low", "select_high"].includes(setup.output_mode))
      return "未确认固定输出设置、默认调压及本地采样接法";
    return "";
  }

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

  function drawingDevices(model, bom) {
    const roleArea = { regulator: "conversion", fb_top: "feedback", fb_bottom: "feedback", input_diode: "protection" };
    return components({ baseline: model, bom: bom || { rows: [] } })
      .filter(device => !/^TP\d/i.test(device.ref) && !device.members.some(member => member.component.role === "testpoint"))
      .map(device => {
        const areas = [...new Set(device.members.flatMap(({ component }) => {
          const observed = Array.isArray(component.functional_areas)
            ? component.functional_areas.filter(area => typeof area === "string" && Object.hasOwn(drawingAreas, area)) : [];
          return observed.length ? observed : Object.hasOwn(roleArea, component.role) ? [roleArea[component.role]] : [];
        }))];
        const reported = [...new Set(device.members.map(member => member.component.drawing_kind)
          .filter(kind => typeof kind === "string" && kind !== "unknown" && Object.hasOwn(drawingDeviceKinds, kind)))];
        const kind = reported.length === 1 ? reported[0] : reported.length ? "unknown" : deviceKind(device);
        const fallback = kind === "unknown" && !reported.length;
        const type = fallback && /^F\d/.test(device.ref) ? "fuse" : fallback && /^SW\d/.test(device.ref) ? "switch" : kind;
        return { ...device, areas, kind: drawingDeviceKinds[type], bomOnly: !device.members.length };
      });
  }

  function drawingTestPoints(model) {
    const points = [], byIdentity = new Map();
    const refKey = value => String(value || "").trim().toUpperCase();
    const add = (point, block) => {
      if (typeof point?.id !== "string" || !point.id.trim() || point.id.trim().startsWith("__")) return;
      const board_id = point.board_id || block?.board_id || model.source_image || "board";
      const source_id = point.source_id || block?.source_id || "";
      const key = JSON.stringify([board_id, source_id, refKey(point.id)]);
      const sameLocation = (first, second) => sameData(first.bbox || null, second.bbox || null);
      const existing = byIdentity.get(key) || [];
      if (!block) {
        const matches = existing.filter(other => refKey(other.net) === refKey(point.net) &&
          (!other.reference_net || !point.reference_net || refKey(other.reference_net) === refKey(point.reference_net)) &&
          (sameLocation(other, point) || !other.bbox && point.net && other.blockId));
        if (matches.length === 1) {
          matches[0].bbox ||= point.bbox;
          matches[0].reference_net ||= point.reference_net;
          matches[0].binding ||= point.binding;
          return;
        }
      }
      const entry = { ...point, board_id, source_id, blockId: block?.id || "", blockName: block?.name || "",
        resultKey: block ? model.sources?.length ? `${block.id}:${point.id}` : point.id : "" };
      existing.push(entry);
      byIdentity.set(key, existing);
      points.push(entry);
    };
    for (const block of model.blocks || []) for (const point of block.test_points || []) add(point, block);
    for (const point of model.test_points || []) add(point);
    return points;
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
    let unresolvedBom = false;
    for (const member of device.members) {
      const component = member.component;
      const value = component[key] ?? component.parameters?.[key];
      if (value !== undefined && value !== null && value !== "") candidates.push({ value,
        source: component.parameter_sources?.[key] || { kind: "schematic", reference: workspace.baseline.source_image || "原图" } });
    }
    for (const row of matchedRows(workspace, device)) {
      if (Object.hasOwn(row.unresolved_properties || {}, key)) unresolvedBom = true;
      let value = row.properties[key] ?? row[key];
      if (key === "part") value = row.manufacturer_part || row.properties.part;
      if (key === "fitted" && (row.dnp_refs.includes(device.ref) || row.quantity === 0)) value = false;
      if (value !== undefined && value !== null && value !== "") {
        candidates.push({ value: typeof value === "object" ? value.value : value,
          source: typeof value === "object" && value.source ? value.source
            : { kind: "bom", reference: row.source.reference || `BOM ${row.id}`, ...row.source,
              ...(row.source.grade === "unverified" ? { verified: false } : {}) } });
      }
    }
    const distinct = new Set(candidates.map(candidate => JSON.stringify(candidate.value)));
    return { value: candidates[0]?.value ?? null, source: candidates[0]?.source || null,
      conflict: distinct.size > 1 || unresolvedBom, candidates };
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
    const originalManufacturer = initialProperty(workspace, device, "manufacturer");
    const currentManufacturer = workspace.overrides[id]?.manufacturer?.value ?? workspace.enrichment?.values?.[id]?.manufacturer?.value ?? originalManufacturer.value;
    const result = template(device, kind, workspace).map(definition => {
      const original = initialProperty(workspace, device, definition.key);
      if (definition.key === "kind" && original.value === null) original.value = deviceKind(device);
      const override = workspace.overrides[id]?.[definition.key];
      const reviewed = override?.source?.origin === "review" && override.source.reviewed_value === override.value &&
        String(override.source.matched_part || "").toUpperCase() === String(currentPart || "").toUpperCase() && override.source.model_kind === kind;
        let enriched = workspace.enrichment?.values?.[id]?.[definition.key];
        if (enriched?.source?.matched_part && definition.key !== "part" &&
          String(enriched.source.matched_part).trim().toUpperCase() !== String(currentPart || "").trim().toUpperCase()) enriched = null;
        if (enriched?.source?.model_kind && enriched.source.model_kind !== kind) enriched = null;
        if (enriched?.source?.origin === "local_pdf" &&
          String(currentManufacturer || "").trim().toUpperCase() !== enriched.source.manufacturer) enriched = null;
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
    const temperature = extraction.project_conditions?.temperature;
    const conditions = temperature?.source?.kind === "schematic" && temperature.values && conditionConfirmed(temperature.source, temperature.values) &&
      temperature.values.tempMin >= -273.15 && temperature.values.tempMin <= temperature.values.tempMax
      ? { temperature: clone(temperature) } : {};
    return { schema_version: 1, revision: 0, baseline: clone(extraction), bom: normalizeBom(bom), overrides: {},
      connectionChoices: {}, inputChoices: {}, conditions, loadChoices: {}, runs: [] };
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

  function supplyRange(values) {
    const { min_v, max_v } = values || {};
    if (!Number.isFinite(min_v) || !Number.isFinite(max_v) || min_v > max_v || min_v === 0 || Math.sign(min_v) !== Math.sign(max_v)) return null;
    const nominal = min_v + (max_v - min_v) / 2;
    const tolerance = Math.max(nominal - min_v, max_v - nominal) / Math.abs(nominal);
    return nominal && tolerance < 1 ? { nominal, tolerance } : null;
  }

  const supplyNetKey = value => String(value || "").trim().toUpperCase();
  const sameSupplySheet = (first, second) => first.source_id === second.source_id && (first.board_id || "") === (second.board_id || "");
  const requiresEvidencedInlet = model => Array.isArray(model.power_entries) && model.manual_power_entries_only !== true;

  function projectSupply(model, graph = null, idealOutputs = {}) {
    const blocks = new Map((model.blocks || []).map(block => [block.id, block]));
    const stages = new Map([...(model.drawing_structure?.stages || []).map(stage => [stage.id, stage]), ...blocks]);
    const parents = new Map();
    const pending = new Set();
    const add = (from, to, state, returnEvidence) => {
      if (!stages.has(from) || !stages.has(to) || from === to) return;
      if (state === "pending") pending.add(to);
      else if (state === "observed" || state === "confirmed") {
        if (requiresPairedSupply(stages.get(from), stages.get(to)) &&
            (!returnEvidence || !sameSupplySheet(stages.get(from), stages.get(to)))) { pending.add(to); return; }
        if (!parents.has(to)) parents.set(to, new Set());
        parents.get(to).add(from);
      }
    };
    const decisions = new Map((model.connections || []).map(link => [JSON.stringify([link.from.block_id, link.to.block_id]), link.status]));
    for (const link of model.drawing_structure?.connections || []) {
      if (decisions.get(JSON.stringify([link.from, link.to])) !== "rejected") add(link.from, link.to, link.status, link.return_evidence);
    }
    for (const link of model.connections || []) add(link.from.block_id, link.to.block_id, link.status, link.return_evidence);
    const producers = new Map();
    const terminalKey = (stage, net) => JSON.stringify([stage.source_id || "", stage.board_id || "", supplyNetKey(net)]);
    for (const stage of stages.values()) {
      if (!stage.output_net) continue;
      const key = terminalKey(stage, stage.output_net);
      if (!producers.has(key)) producers.set(key, []);
      producers.get(key).push(stage);
    }
    for (const stage of stages.values()) {
      const route = graph?.inputs?.[stage.id];
      if (["conflict", "cycle", "pending"].includes(route?.status)) pending.add(stage.id);
      if (route?.status === "connected") add(route.upstream, stage.id, "confirmed", true);
      for (const producer of producers.get(terminalKey(stage, stage.input_net)) || []) {
        if (producer.id === stage.id || decisions.has(JSON.stringify([producer.id, stage.id]))) continue;
        if (!parents.get(stage.id)?.has(producer.id)) {
          // A same-name structural rail alone is not evidence to attach an entrance to a downstream branch.
          if (!blocks.has(producer.id) || !blocks.has(stage.id) || requiresPairedSupply(producer, stage)) pending.add(stage.id);
          else add(producer.id, stage.id, "confirmed");
        }
      }
    }
    const inputs = new Map((model.external_inputs || []).map(input => [input.block_id, input]));
    const entries = (model.power_entries || []).filter(entry => entry?.id && entry.ref && entry.net && entry.reference_net && entry.evidence &&
      Array.isArray(entry.bbox) && entry.bbox.length === 4 && entry.bbox.every(Number.isFinite) && Array.isArray(entry.target_ids))
      .map(entry => ({ ...entry, label: `${entry.ref} · ${entry.net} 对 ${entry.reference_net}`,
        targets: [...new Set(entry.target_ids)].map(id => stages.get(id)).filter(stage =>
          stage && sameSupplySheet(stage, entry) && supplyNetKey(stage.input_net) === supplyNetKey(entry.net) &&
          !pending.has(stage.id) && !parents.has(stage.id)) }));
    const claims = new Map();
    for (const entry of entries) for (const stage of entry.targets) claims.set(stage.id, (claims.get(stage.id) || 0) + 1);
    const byTarget = new Map();
    for (const entry of entries) {
      entry.targets = entry.targets.filter(stage => claims.get(stage.id) === 1);
      entry.direct = entry.targets.filter(stage => blocks.has(stage.id) && hasPowerModel(stage.topology)).map(stage => stage.id);
      const applied = entry.direct.map(id => inputs.get(id)).filter(input =>
        input && conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }) &&
        Number.isFinite(input.nominal) && input.nominal !== 0 && input.tolerance >= 0 && input.tolerance < 1);
      const existing = applied[0];
      if (!entry.range && existing && applied.every(input => input.nominal === existing.nominal && input.tolerance === existing.tolerance)) {
        const span = Math.abs(existing.nominal) * existing.tolerance;
        entry.range = { min_v: existing.nominal - span, max_v: existing.nominal + span, source: existing.source };
      }
      const range = supplyRange(entry.range);
      entry.overridden = range ? entry.direct.filter(id => {
        const input = inputs.get(id);
        return input && input.source?.origin !== "power_entry" &&
          (existing?.source !== entry.range.source || applied.some(other => other.nominal !== input.nominal || other.tolerance !== input.tolerance));
      }) : [];
      for (const stage of entry.targets) byTarget.set(stage.id, entry);
    }
    const reported = entries.filter(entry => entry.targets.length);
    const trace = id => {
      const seen = new Set(), chain = [];
      let inletTarget = null;
      while (stages.has(id) && !seen.has(id)) {
        seen.add(id);
        chain.push(stages.get(id));
        if (byTarget.has(id)) return { entry: byTarget.get(id), modelBlocker: chain.slice().reverse()
          .find(stage => !blocks.has(stage.id) && !Object.hasOwn(idealOutputs, stage.id)) || null, inletTarget: null };
        if (inputs.has(id)) break;
        if (pending.has(id) || parents.get(id)?.size !== 1) {
          inletTarget = stages.get(id);
          break;
        }
        id = parents.get(id).values().next().value;
      }
      return { entry: null, modelBlocker: chain.slice(1).reverse()
        .find(stage => !blocks.has(stage.id) && !Object.hasOwn(idealOutputs, stage.id)) || null, inletTarget };
    };
    const uncertain = [...stages.values()].filter(stage => stage.input_net && !byTarget.has(stage.id) && !inputs.has(stage.id) &&
      (pending.has(stage.id) || !parents.has(stage.id) || parents.get(stage.id).size !== 1));
    return { entries: reported, byTarget, trace, uncertain, pending, parents, stages };
  }

  function supplyInputAnchor(model, stage) {
    if (!stage?.input_net) return null;
    const sources = model.sources || [];
    const source = sources.find(item => item.id === stage.source_id);
    if (sources.length && (!source || source.purpose === "bom")) return null;
    const recorded = (model.recognition?.evidence || []).find(item => item.block_id === stage.id && item.source_id === stage.source_id);
    const anchor = (stage.anchors || recorded?.anchors || []).find(item => {
      const box = item.bbox;
      return item.kind === "input" && supplyNetKey(item.net) === supplyNetKey(stage.input_net) &&
        Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
        box[0] >= 0 && box[1] >= 0 && box[2] > 0 && box[3] > 0 &&
        (!source || box[0] + box[2] <= source.width && box[1] + box[3] <= source.height);
    });
    return anchor ? { source_id: stage.source_id, bbox: anchor.bbox } : null;
  }

  const idealPassKinds = Object.freeze({
    input_protection_filter: "忽略串联二极管的正向压降和正、回流两侧绕组的直流压降",
    output_emi_filter: "忽略正、回流两侧绕组的直流压降",
  });

  function idealPassOptions(model) {
    const modeled = new Set((model.blocks || []).map(block => block.id));
    const options = new Map();
    for (const stage of model.drawing_structure?.stages || []) {
      if (stage.status !== "unsupported_topology" || !Object.hasOwn(idealPassKinds, stage.topology) ||
          !stage.id || stage.id.startsWith("_") || modeled.has(stage.id) || !stage.source_id ||
          !stage.input_net || !stage.output_net || supplyNetKey(stage.input_net) === supplyNetKey(stage.output_net)) continue;
      const input = supplyInputAnchor(model, stage);
      const output = stage.anchors?.find(anchor => anchor.kind === "output" && anchor.net === stage.output_net);
      const box = output?.bbox;
      const source = model.sources?.find(item => item.id === stage.source_id);
      if (!input || !output?.pin || !Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite) ||
          box[0] < 0 || box[1] < 0 || box[2] <= 0 || box[3] <= 0 || sameData(box, input.bbox) ||
          source && (box[0] + box[2] > source.width || box[1] + box[3] > source.height)) continue;
      options.set(stage.id, { stage, ignored: idealPassKinds[stage.topology], forward: stage.topology === "input_protection_filter" });
    }
    return options;
  }

  function idealPassTrial(model) {
    const selected = model.ideal_pass_choices || [];
    if (!selected.length) return null;
    const options = idealPassOptions(model);
    const supply = projectSupply(model);
    const active = new Map(selected.filter(id => options.has(id)).map(id => [id, options.get(id).stage]));
    if (!active.size) return null;
    const members = new Set([...(model.blocks || []).map(block => block.id), ...active.keys()]);
    const supplied = new Set((model.external_inputs || []).map(input => input.block_id));
    const inputs = [];
    for (const stage of active.values()) {
      const entry = supply.byTarget.get(stage.id);
      const local = model.route_voltage_ranges?.[`voltage:${stage.id}`];
      const range = local || entry?.range;
      const values = supplyRange(range);
      if (!values || supply.pending.has(stage.id) || (supply.parents.get(stage.id)?.size || 0) > 1 || !range.source?.reference) continue;
      const bounds = { min_v: range.min_v, max_v: range.max_v };
      const approved = conditionConfirmed(range.source, bounds);
      const scenario = range.source.kind === "proposal" && range.source.route_voltage === true && sameData(range.source.values, bounds);
      if (!approved && !scenario) continue;
      supplied.add(stage.id);
      inputs.push({ block_id: stage.id, ...values, reference: range.source.reference,
        source: { ...range.source, values, ...(entry && !local ? { power_entry_id: entry.id } : {}) } });
    }
    const links = [];
    for (const link of model.drawing_structure?.connections || []) {
      if (link.status !== "observed" || !link.evidence || !members.has(link.from) || !members.has(link.to) ||
          !(active.has(link.from) || active.has(link.to)) || supplied.has(link.to) ||
          supply.pending.has(link.to) || supply.parents.get(link.to)?.size !== 1 || !supply.parents.get(link.to).has(link.from)) continue;
      const from = supply.stages.get(link.from), to = supply.stages.get(link.to);
      const reference = link.from_anchor?.reference_net;
      const named = typeof reference === "string" && reference.trim() && reference === link.to_anchor?.reference_net;
      const paired = model.recognition?.power_evidence_version === 1 && typeof link.return_evidence === "string" &&
        link.return_evidence.trim();
      if (!sameSupplySheet(from, to) || from.output_net !== to.input_net ||
          link.from_anchor?.source_id !== from.source_id || link.from_anchor?.net !== from.output_net ||
          link.to_anchor?.source_id !== to.source_id || link.to_anchor?.net !== to.input_net ||
          (!named && !paired)) continue;
      links.push({ from: from.id, to: to.id, ...(named ? { reference_net: reference } : { return_evidence: paired }) });
    }
    const stages = [...active.values()].map(({ id, name, source_id, board_id, topology, input_net, output_net }) => ({
      id, name, source_id, board_id, topology, input_net, output_net,
    }));
    return { stages, links, inputs };
  }

  function assessmentIssueIndex(issues) {
    const blocks = Object.create(null), points = new Map();
    for (const issue of issues || []) {
      if (issue.scope === "test_point") {
        for (const id of issue.test_points || []) points.set(JSON.stringify([issue.block_id, id]), issue);
      } else if (blocks[issue.block_id]?.severity !== "risk") blocks[issue.block_id] = issue;
    }
    return { blocks, points };
  }

  function testPointTerminal(model, point, stages) {
    const attached = point.blockId && stages.get(point.blockId);
    if (attached && !attached.status && point.net && point.net === attached.output_net) return { stage: attached, port: "output" };
    const { binding } = point;
    const explicit = binding && stages.get(binding.stage_id);
    if (explicit && ["input", "output"].includes(binding.port) && point.net &&
        point.net === explicit[`${binding.port}_net`] && point.reference_net &&
        point.reference_net === binding.reference_net && binding.evidence &&
        explicit.source_id === point.source_id &&
        (explicit.board_id || model.source_image || "board") === (point.board_id || model.source_image || "board")) {
      return { stage: explicit, port: binding.port };
    }
    return null;
  }

  function testPointFlow(model, point, results = {}, graph = results._supply_graph) {
    const stages = new Map((model.drawing_structure?.stages || []).map(stage => [stage.id, stage]));
    for (const block of model.blocks || []) stages.set(block.id, block);
    const terminal = testPointTerminal(model, point, stages);
    if (!terminal) return null;
    const recorded = Boolean(graph && results._supply_graph === graph);
    const routes = graph?.schema_version === 1 ? graph.inputs || {} : {};
    const indexed = assessmentIssueIndex(results._issues);
    const routeFor = id => Object.hasOwn(routes, id) ? routes[id] : null;
    const links = new Map();
    const add = (from, to, status, blocked = false) => {
      if (!stages.has(from) || !stages.has(to) || from === to) return;
      const key = JSON.stringify([from, to]);
      if (!links.has(key)) links.set(key, { from, to, status, blocked });
    };
    const actualLinks = new Map((model.connections || [])
      .filter(link => link.status === "rejected" || link.status === "pending")
      .map(link => [JSON.stringify([link.from.block_id, link.to.block_id]), link.status]));
    for (const id of stages.keys()) {
      const route = routeFor(id);
      if (route?.status === "connected") add(route.upstream, id, "confirmed", recorded && (route.blocked ??
        (indexed.blocks[id]?.code === "upstream_unavailable" && indexed.blocks[id]?.upstream_block_id === route.upstream)));
      else for (const from of route?.candidates || []) add(from, id, "pending");
    }
    for (const link of model.drawing_structure?.connections || []) {
      const choice = actualLinks.get(JSON.stringify([link.from, link.to]));
      if (choice === "rejected") continue;
      const route = routeFor(link.to);
      const disagrees = route && ["external", "connected", "pending", "conflict", "cycle"].includes(route.status);
      add(link.from, link.to, link.status === "observed" && !disagrees && !choice ? "observed" : "pending");
    }
    const incoming = new Map(), outgoing = new Map();
    for (const link of links.values()) {
      if (!incoming.has(link.to)) incoming.set(link.to, []);
      if (!outgoing.has(link.from)) outgoing.set(link.from, []);
      incoming.get(link.to).push(link); outgoing.get(link.from).push(link);
    }
    const rank = { confirmed: 2, observed: 1, pending: 0 };
    const stageId = terminal.stage.id;
    const walk = direction => {
      const upstream = direction === "upstream", found = new Map();
      const queue = [{ id: stageId, status: "confirmed", depth: 0, blocked: false }];
      for (let i = 0; i < queue.length; i++) {
        const current = queue[i];
        if (current.id !== stageId && found.get(current.id) !== current) continue;
        for (const link of (upstream ? incoming : outgoing).get(current.id) || []) {
          const id = upstream ? link.from : link.to;
          const status = rank[link.status] < rank[current.status] ? link.status : current.status;
          if (id === stageId || found.has(id) && rank[found.get(id).status] >= rank[status]) continue;
          const step = { id, via: current.id, status, depth: current.depth + 1,
            blocked: status === "confirmed" && Boolean(link.blocked || !upstream && current.blocked) };
          found.set(id, step);
          if (status !== "pending") queue.push(step);
        }
      }
      return [...found.values()].map(step => ({ ...step, stage: stages.get(step.id),
        viaStage: stages.get(step.via), issue: indexed.blocks[step.id] }));
    };
    const upstream = walk("upstream"), downstream = walk("downstream");
    if (terminal.port === "input") downstream.unshift({ id: stageId, stage: terminal.stage,
      depth: 0, status: "observed", blocked: false, issue: indexed.blocks[stageId] });
    const measured = new Map();
    for (const candidate of drawingTestPoints(model)) {
      const source = testPointTerminal(model, candidate, stages);
      if (source?.port !== "output") continue;
      if (!measured.has(source.stage.id)) measured.set(source.stage.id, []);
      measured.get(source.stage.id).push(candidate);
    }
    const external = [stageId, ...upstream.filter(step => step.status === "confirmed").map(step => step.id)]
      .flatMap(id => routeFor(id)?.status === "external" ? [{ stage: stages.get(id), route: routeFor(id) }] : []);
    return { ...terminal, upstream, external, recorded, localIssue: indexed.blocks[stageId],
      downstream: downstream.map(step => ({ ...step, points: step.status === "pending" ? [] : measured.get(step.id) || [] })) };
  }

  function supplyFlow(model, blockId, results = {}, mode, graph = results._supply_graph) {
    const blocks = new Map((model.blocks || []).map(block => [block.id, block]));
    if (!blocks.has(blockId) || graph?.schema_version !== 1 || !graph.inputs || !Object.hasOwn(graph.inputs, blockId) ||
        !graph.inputs[blockId]?.status) return null;
    const issues = new Map();
    for (const issue of results._issues || []) {
      if (issue.scope === "test_point") continue;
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
    const topology = { buck_adj: "Buck", ldo_fixed: "LDO", charge_pump_inverter: "反相电荷泵",
      isolated_dc_dc_fixed: "固定隔离 DC/DC" }[block.topology];
    const rail = String(block.output_net || "").trim().replace(/^([+-]?\d+(?:\.\d+)?)\s*V$/i, "$1 V");
    const purpose = [rail, topology].filter(Boolean).join(" ");
    return [refs.join(" / "), purpose || block.name || block.id].filter(Boolean).join(" · ");
  }

  function assessmentTrial(workspace, settings, model) {
    if (settings.mode !== "automatic") return null;
    const trial = { inputs: [] };
    const inletTargets = new Set((model.power_entries || []).flatMap(entry => entry.target_ids || []));
    const observedUpstream = new Set((model.drawing_structure?.connections || [])
      .filter(link => link.status === "observed" || link.status === "pending").map(link => link.to));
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
      if (!hasPowerModel(block.topology)) continue;
      const input = inputConfiguration(model, block.id);
      if (input.upstream || model.connections?.some(link => link.to.block_id === block.id && link.status === "pending")) continue;
      const entry = model.external_inputs?.find(item => item.block_id === block.id);
      if (entry?.source?.kind === "proposal" && entry.source.origin === "assessment-trial" && entry.source.route_voltage === true) {
        trial.inputs.push(entry);
        continue;
      }
      if (block.topology === "isolated_dc_dc_fixed") continue; // Do not infer input from a rail label for this model.
      const saved = workspace.inputChoices?.[block.id];
      if (conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }) ||
          input.source?.verified || saved && saved.source?.kind !== "proposal" || input.mismatch) continue;
      const ambiguous = model.blocks.some(other => other.id !== block.id && other.output_net === block.input_net &&
        !model.connections?.some(link => link.status === "rejected" && link.from.block_id === other.id && link.to.block_id === block.id));
      if (!entry && (requiresEvidencedInlet(model) || inletTargets.has(block.id) || observedUpstream.has(block.id) || ambiguous ||
          model.sources?.length && input.label_voltage === null)) continue;
      const nominal = entry?.nominal ?? input.label_voltage ?? input.nominal;
      const tolerance = (entry ? entry.tolerance : model.sources?.length ? null : input.tolerance) ?? 0.05;
      if (!Number.isFinite(nominal) || !nominal || !Number.isFinite(tolerance) || tolerance < 0 || tolerance >= 1) continue;
      const values = { nominal, tolerance };
      const source = assumed(`${block.input_net || block.id} 输入 ${nominal} V ±${Number((tolerance * 100).toPrecision(8))}%（非保证供电范围）`, values);
      trial.inputs.push({ block_id: block.id, ...values, reference: source.reference, source });
    }
    return trial.temperature || trial.inputs.length ? trial : null;
  }

  function needsSourcedLoad(block, mode) {
    if (!Object.hasOwn(power, block.topology)) return false;
    const sources = (block.components || []).flatMap(component => Object.values(component.parameter_sources || {}));
    return block.topology === "isolated_dc_dc_fixed" ||
      sources.some(source => source?.origin === "local_pdf" && Object.hasOwn(source, "load_min_a")) ||
      mode !== "exploratory" && (mode === "automatic" || block.topology === "charge_pump_inverter" ||
        block.components?.some(component => component.role === "series_element") || sources.some(source => source?.origin === "online"));
  }

  function conditionTodos(workspace, settings) {
    const model = effectiveExtraction(workspace);
    const supply = projectSupply(model);
    const number = value => value === "" || value === null || value === undefined ? null : Number(value);
    const values = { tempMin: number(settings.tempMin), tempMax: number(settings.tempMax) };
    const strict = settings.mode !== "exploratory";
    const sources = conditionSettings(workspace, settings).conditionSources;
    const todos = [];
    const affected = model.blocks.filter(block => hasPowerModel(block.topology) && !fixedConverterSetupIssue(block)).map(block => block.id);
    if (strict && affected.length && (!conditionConfirmed(sources.temperature, values) || values.tempMin > values.tempMax)) {
      todos.push({ id: "temperature", type: "temperature", scope: "project", title: "分析温度范围及其来源尚未确认", block_ids: affected });
    }
    for (const entry of supply.entries) {
      if (!entry.range && entry.direct.length) todos.push({ id: entry.id, type: "powerEntry", scope: "input",
        title: `${entry.ref} 实际供电范围未确认`, block_ids: entry.direct });
    }
    for (const block of model.blocks) {
      if (fixedConverterSetupIssue(block)) continue;
      const input = inputConfiguration(model, block.id);
      const separate = model.external_inputs?.some(entry => entry.block_id === block.id);
      const unresolved = supply.pending.has(block.id) || supply.parents.has(block.id) || requiresEvidencedInlet(model);
      if (!supply.byTarget.has(block.id) && !input.upstream && (separate || !unresolved) &&
          (!Number.isFinite(input.nominal) || !input.nominal || !Number.isFinite(input.tolerance) ||
          input.tolerance < 0 || input.tolerance >= 1 || strict && !conditionConfirmed(input.source, { nominal: input.nominal, tolerance: input.tolerance }))) {
        todos.push({ id: "input:" + block.id, type: "input", scope: "input", title: "输入电源范围及其来源尚未确认", block_ids: [block.id] });
      }
      if (!hasPowerModel(block.topology)) {
        todos.push({ id: "model:" + block.id, type: "model", scope: "model", title: "当前拓扑未注册计算模型", block_ids: [block.id] });
        continue;
      }
      const moduleLoad = block.load_current_a;
      const sharedLoad = number(settings.load);
      if (needsSourcedLoad(block, settings.mode) && !conditionConfirmed(block.parameter_sources?.load_current_a, { load: moduleLoad }) &&
          !conditionConfirmed(sources.load, { load: sharedLoad })) {
        todos.push({ id: "load:" + block.id, type: "moduleLoad", scope: "module", title: "负载电流及其来源尚未确认", block_ids: [block.id] });
      }
    }
    return todos;
  }

  function editProperty(workspace, id, key, value) {
    const definition = properties(workspace, id).find(property => property.key === key);
    if (!definition) throw new Error("Unknown property");
    if (definition.officialOnly && value !== undefined)
      throw new Error("此项只接受原厂保证的稳态范围，请查询器件资料");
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
    delete model.ideal_pass_trial;
    delete model.ideal_pass_choices;
    delete model.operating_input_limits;
    const choices = workspace.idealPassThrough || {};
    if (Object.keys(choices).length) {
      const selected = [...idealPassOptions(model).keys()].filter(id => Object.hasOwn(choices, id) && choices[id] === true);
      if (selected.length) model.ideal_pass_choices = selected;
    }
    if (workspace.routeVoltageRanges && Object.keys(workspace.routeVoltageRanges).length)
      model.route_voltage_ranges = clone(workspace.routeVoltageRanges);
    for (const connection of model.connections || []) {
      connection.status = workspace.connectionChoices?.[connection.id] || connection.status;
    }
    for (const [blockId, input] of Object.entries(workspace.inputChoices || {})) {
      model.external_inputs ||= [];
      model.external_inputs = model.external_inputs.filter(item => item.block_id !== blockId);
      if (input) model.external_inputs.push({ block_id: blockId, nominal: input.nominal, tolerance: input.tolerance,
        reference: input.reference, ...(input.source ? { source: clone(input.source) } : {}) });
    }
    const manualInlets = Object.values(workspace.manualPowerEntries || {});
    if (manualInlets.length) {
      if (!Array.isArray(model.power_entries)) model.manual_power_entries_only = true;
      const entries = new Map((model.power_entries || []).map(entry => [entry.id, entry]));
      for (const entry of manualInlets) {
        const original = entries.get(entry.id);
        entries.set(entry.id, original
          ? { ...original, target_ids: [...new Set([...original.target_ids, ...entry.target_ids])], manual_evidence: clone(entry.manual_evidence) }
          : clone(entry));
      }
      model.power_entries = [...entries.values()];
    }
    if (model.power_entries?.length) {
      for (const entry of model.power_entries) {
        const drawn = entry.range;
        delete entry.range;
        const saved = workspace.powerEntryRanges?.[entry.id];
        const usable = range => range && supplyRange(range) && (conditionConfirmed(range.source, { min_v: range.min_v, max_v: range.max_v }) ||
          range.source?.kind === "proposal" && range.source.origin === "assessment-trial" && range.source.route_voltage === true &&
          sameData(range.source.values, { min_v: range.min_v, max_v: range.max_v }));
        if (usable(drawn) && drawn.source.kind === "schematic") entry.range = drawn;
        else if (usable(saved)) entry.range = clone(saved);
      }
      for (const entry of projectSupply(model).entries) {
        const values = supplyRange(entry.range);
        if (!values) continue;
        for (const block_id of entry.direct) {
          if (Object.hasOwn(workspace.inputChoices || {}, block_id) ||
              !workspace.powerEntryRanges?.[entry.id] && model.external_inputs?.some(input => input.block_id === block_id)) continue;
          model.external_inputs ||= [];
          model.external_inputs = model.external_inputs.filter(input => input.block_id !== block_id);
          model.external_inputs.push({ block_id, ...values, reference: entry.range.source.reference,
            source: { ...entry.range.source, origin: entry.range.source.kind === "proposal" ? "assessment-trial" : "power_entry",
              values, power_entry_id: entry.id } });
        }
      }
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
    const stages = new Map([...(model.drawing_structure?.stages || []), ...(model.blocks || [])]
      .map(stage => [stage.id, stage]));
    const limitOwners = new Map();
    for (const check of model.recognition?.power_checks || []) {
      const stage = stages.get(check.stage_id);
      if (!stage || !check.component_ref || check.input_limit?.status !== "confirmed") continue;
      const deviceId = JSON.stringify([stage.board_id || model.source_image || "board", canonicalRef(check.component_ref)]);
      if (!limitOwners.has(deviceId)) limitOwners.set(deviceId, []);
      limitOwners.get(deviceId).push(check);
    }
    for (const device of components(workspace)) {
      const fields = properties(workspace, device.id);
      const part = fields.find(field => field.key === "part");
      if (part?.conflict || part?.modified && supplyNetKey(part.value) !== supplyNetKey(part.baseline) ||
          fields.find(field => field.key === "fitted")?.value === false) {
        for (const check of limitOwners.get(device.id) || []) check.input_limit = { status: "unclear" };
      }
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
    const recordedLimits = new Map((extraction.recognition?.power_checks || []).filter(check =>
      check.input?.status === "confirmed" && check.input_limit?.status === "confirmed").map(check => [check.stage_id, check]));
    const limits = extraction.blocks.flatMap(block => {
      const check = recordedLimits.get(block.id);
      if (!check || check.source_id !== block.source_id || !block.components?.some(component => component.role === "regulator" &&
          canonicalRef(component.ref) === canonicalRef(check.component_ref))) return [];
      const { min_v, max_v, source } = check.input_limit;
      return [{ block_id: block.id, min_v, max_v, reference: source.reference }];
    });
    if (limits.length) extraction.operating_input_limits = limits;
    const trial = assessmentTrial(workspace, settings, extraction);
    if (trial?.inputs.length) {
      const inputs = new Map(trial.inputs.map(input => [input.block_id, input]));
      extraction.external_inputs = [...(extraction.external_inputs || []).filter(input => !inputs.has(input.block_id)), ...trial.inputs];
    }
    const ideal = settings.mode !== "strict" && idealPassTrial(extraction);
    if (ideal) extraction.ideal_pass_trial = ideal;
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
    const inputRanges = record => new Map((record.extraction.power_entries || []).map(entry => [entry.id, entry]));
    const oldRanges = inputRanges(before), newRanges = inputRanges(after);
    const describeRange = range => range ? `${range.min_v}～${range.max_v} V${range.source?.reference ? ` · ${range.source.reference}` : ""}` : null;
    for (const id of new Set([...oldRanges.keys(), ...newRanges.keys()])) {
      const old = oldRanges.get(id), next = newRanges.get(id);
      const manual = entry => entry?.manual_evidence && Object.keys(entry.manual_evidence).length ? entry.manual_evidence : null;
      if (!sameData(manual(old), manual(next))) settings.push({ key: "manualInlet." + id, label: `${(next || old).ref} 供电入口（人工核对）`,
        unit: "", before: manual(old) ? `${old.net} 对 ${old.reference_net} · ${Object.keys(manual(old)).length} 处` : null,
        after: manual(next) ? `${next.net} 对 ${next.reference_net} · ${Object.keys(manual(next)).length} 处` : null });
      if (!sameData(old?.range || null, next?.range || null)) settings.push({ key: "powerEntry." + id,
        label: `${(next || old).ref} 供电范围与依据`, unit: "", before: describeRange(old?.range), after: describeRange(next?.range) });
    }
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
    const scopes = ["project", "input", "module", "component", "upstream", "model", "test_point"];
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

  function idealPassResults(snapshot) {
    const stages = new Map((snapshot?.extraction?.drawing_structure?.stages || []).map(stage => [stage.id, stage]));
    return Object.entries(snapshot?.results?._ideal_outputs || {}).flatMap(([id, output]) => {
      const stage = stages.get(id);
      if (!stage || output?.net !== stage.output_net || !Number.isFinite(output.min_v) ||
          !Number.isFinite(output.max_v) || output.min_v > output.max_v) return [];
      return [{ ...output, stage_id: id, label: stage.name || id }];
    });
  }

  function modeledRailResults(snapshot) {
    return Object.entries(snapshot?.results?._rail_outputs || {}).flatMap(([id, output]) => {
      const block = snapshot?.extraction?.blocks?.find(item => item.id === id && isFixedConverter(item));
      if (!block || block.output_net !== output?.net ||
          ![output.nominal, output.min_v, output.max_v].every(Number.isFinite) ||
          output.min_v > output.nominal || output.nominal > output.max_v) return [];
      return [{ ...output, stage_id: id, label: moduleLabel(block),
        quality: output.assumptions?.length ? "reference" : "verified",
        source_id: block.source_id, location: `${block.output_net} · ${moduleLabel(block)}` }];
    });
  }

  function drawingStageForDevice(model, ref, sourceId, boardId) {
    const owner = canonicalRef(ref);
    if (!sourceId || !owner) return null;
    const checks = new Map((model.recognition?.power_checks || []).map(check => [check.stage_id, check]));
    const stages = (model.drawing_structure?.stages || []).filter(stage => stage.source_id === sourceId &&
      (!boardId || (stage.board_id || model.source_image || "board") === boardId) &&
      (checks.get(stage.id)?.component_ref ? canonicalRef(checks.get(stage.id).component_ref) === owner
        : ["input", "output"].every(kind => stage.anchors?.some(anchor => anchor.kind === kind &&
          /^[A-Z]+\d+[A-Z]?\s+\d+\b/i.test(anchor.pin || "") && canonicalRef(anchor.pin.trim().split(/\s+/)[0]) === owner))));
    return stages.length === 1 ? stages[0] : null;
  }

  function powerInputChecks(model, snapshot, mode = snapshot?.settings?.mode || "automatic") {
    const records = model.recognition?.power_checks || [];
    if (!records.length) return new Map();
    const results = snapshot?.results?.results || snapshot?.results || {};
    const graph = snapshot?.results?._supply_graph;
    const supply = projectSupply(model, graph);
    const checks = new Map(records.map(item => [item.stage_id, item]));
    const modeled = new Map((model.blocks || []).map(block => [block.id, block]));
    const incoming = new Map((model.drawing_structure?.connections || []).filter(link => link.status === "observed" &&
      link.return_evidence && supply.parents.get(link.to)?.size === 1 && supply.parents.get(link.to).has(link.from) &&
      checks.get(link.from)?.output?.status === "confirmed" && checks.get(link.to)?.input?.status === "confirmed")
      .map(link => [link.to, link]));
    const ideal = new Map(idealPassResults(snapshot).map(item => [item.stage_id, item]));
    const rails = new Map(modeledRailResults(snapshot).map(item => [item.stage_id, item]));
    const external = new Map((model.external_inputs || []).map(item => [item.block_id, item]));
    const usableRange = range => range && Number.isFinite(range.min_v) && Number.isFinite(range.max_v) && range.min_v <= range.max_v;
    const fromExternal = input => {
      if (!input || !Number.isFinite(input.nominal) || !Number.isFinite(input.tolerance) || input.tolerance < 0 || input.tolerance >= 1)
        return null;
      const span = Math.abs(input.nominal) * input.tolerance;
      return input.source?.boundary || { min_v: input.nominal - span, max_v: input.nominal + span };
    };
    const proposal = (source, values) => !conditionConfirmed(source, values);
    const decisions = new Map();
    for (const [id, check] of checks) {
      const stage = supply.stages.get(id);
      if (!stage) continue;
      const decision = { stage, check, status: "unavailable", range: null, trial: false };
      decisions.set(id, decision);
      if (check.input?.status !== "confirmed") {
        decision.message = "输入回流或参考端未确认";
        continue;
      }
      if (check.input_limit?.status !== "confirmed") {
        decision.message = { not_applicable: "本段未使用器件输入工作范围", not_provided: "原图和 BOM 未注明输入工作范围" }[check.input_limit?.status]
          || "输入工作范围待核对";
        continue;
      }
      const pending = supply.pending.has(id) || (supply.parents.get(id)?.size || 0) > 1;
      if (pending) {
        decision.message = "输入供电来源待确认，暂不检查工作范围";
        continue;
      }
      const routeInput = external.get(id);
      const manual = model.route_voltage_ranges?.[`voltage:${id}`];
      const local = routeInput && !routeInput.source?.power_entry_id ? routeInput : null;
      let candidate;
      if (manual) candidate = { range: manual, trial: proposal(manual.source, { min_v: manual.min_v, max_v: manual.max_v }), origin: "模块单独给定输入" };
      else if (local) candidate = { range: fromExternal(local), trial: proposal(local.source, { nominal: local.nominal, tolerance: local.tolerance }),
        origin: "模块单独给定输入" };
      else {
        const entry = supply.byTarget.get(id);
        const link = incoming.get(id);
        if (entry?.range && check.input.reference?.net && supplyNetKey(check.input.reference.net) === supplyNetKey(entry.reference_net)) {
          candidate = { range: entry.range, trial: routeInput?.source?.power_entry_id === entry.id
            ? proposal(routeInput.source, { nominal: routeInput.nominal, tolerance: routeInput.tolerance })
            : proposal(entry.range.source, { min_v: entry.range.min_v, max_v: entry.range.max_v }), origin: `${entry.ref} 入口` };
        } else if (link) {
          const upstream = supply.stages.get(link.from);
          const trialOutput = ideal.get(link.from);
          const rail = rails.get(link.from);
          if (trialOutput) candidate = { range: trialOutput, trial: true, origin: `${upstream.output_net} · 理想直通试算` };
          else if (rail) candidate = { range: rail, trial: rail.quality === "reference", origin: `${upstream.output_net} · 上游结果` };
          else {
            const points = results[link.from];
            const out = modeled.get(link.from);
            const point = Array.isArray(points) && points.find(point => out?.test_points?.some(tp => tp.id === point.tp_id && tp.net === out.output_net) &&
              Number.isFinite(point.eva_min) && Number.isFinite(point.eva_max));
            if (point) candidate = { range: { min_v: point.eva_min, max_v: point.eva_max },
              trial: point.quality === "reference" || resultLabel(point, mode) === "方案试算", origin: `${upstream.output_net} · 上游结果` };
          }
        } else if (routeInput || entry?.range || supply.parents.has(id)) {
          decision.message = "上游供电与回流尚未成对确认，暂不检查工作范围";
        }
      }
      if (!usableRange(candidate?.range)) {
        decision.message ||= "尚无可用的输入范围，等待上游或本轮分析";
        continue;
      }
      const { min_v: min, max_v: max } = candidate.range;
      const { min_v: low, max_v: high } = check.input_limit;
      decision.range = { min_v: min, max_v: max };
      decision.origin = candidate.origin;
      decision.trial = candidate.trial;
      if (candidate.trial && mode === "strict") {
        decision.message = "已有试算输入，正式分析不采用该值";
        continue;
      }
      const below = min < low - 1e-9, above = max > high + 1e-9;
      const limit = `器件工作输入 ${low}～${high} V`;
      const input = `${candidate.trial ? "试算" : ""}输入 ${min}～${max} V`;
      decision.status = below || above ? "out_of_range" : "in_range";
      decision.message = below || above ? `${input}：${[below ? `${min} V 低于下限 ${low} V` : "",
        above ? `${max} V 高于上限 ${high} V` : ""].filter(Boolean).join("；")}。不能保证整段正常工作。`
        : `${input} 在${limit}内；这不代表输出已评估。`;
    }
    return decisions;
  }

  function projectConditionForIssue(snapshot, issue, supply) {
    const block = supply.stages.get(issue.block_id);
    if (!block || block.status || !hasPowerModel(block.topology) || fixedConverterSetupIssue(block) || issue.severity === "risk") return null;
    const scope = issueScope(issue);
    if (scope === "input" && issue.code === "missing_input" && !Object.hasOwn(snapshot.inputChoices || {}, block.id)) {
      const entry = supply.byTarget.get(block.id);
      if (entry?.direct.includes(block.id) && !entry.range)
        return { key: `power.${entry.id}`, type: "powerEntry", entry, title: `${entry.ref} · ${entry.net} 实际供电范围`, block_ids: [block.id] };
    }
    if (scope === "project" && (issue.code === "missing_project_conditions" || issue.parameter_keys?.includes("temp_min"))) {
      const { tempMin, tempMax } = snapshot.settings || {};
      const values = { tempMin: tempMin === "" || tempMin == null ? null : Number(tempMin),
        tempMax: tempMax === "" || tempMax == null ? null : Number(tempMax) };
      if (!conditionConfirmed(snapshot.settings?.conditionSources?.temperature, values))
        return { key: "temperature", type: "temperature", title: "项目工作温度范围", values, block_ids: [block.id] };
    }
    if (scope === "module" && (issue.code === "missing_load" || issue.parameter_keys?.includes("load_current_a"))) {
      const load = snapshot.settings?.load;
      if (!conditionConfirmed(block.parameter_sources?.load_current_a, { load: block.load_current_a }) &&
          !conditionConfirmed(snapshot.settings?.conditionSources?.load, { load: load === "" || load == null ? null : Number(load) }))
        return { key: `load.${block.id}`, type: "moduleLoad", title: `${moduleLabel(block)} · 实际负载`, block_ids: [block.id] };
    }
    return null;
  }

  function blockingProjectConditions(snapshot) {
    if (!snapshot?.extraction || !snapshot.results?._issues?.length) return [];
    const supply = projectSupply(snapshot.extraction, snapshot.results._supply_graph);
    const tasks = new Map();
    for (const issue of snapshot.results._issues) {
      const task = projectConditionForIssue(snapshot, issue, supply);
      if (!task) continue;
      const existing = tasks.get(task.key);
      if (existing) existing.block_ids.push(...task.block_ids.filter(id => !existing.block_ids.includes(id)));
      else tasks.set(task.key, task);
    }
    return [...tasks.values()];
  }

  function assessmentSummary(snapshot) {
    const supported = [], reference = [], risks = [], unassessed = [];
    const idealPass = idealPassResults(snapshot);
    const idealOutputs = Object.fromEntries(idealPass.map(output => [output.stage_id, output]));
    const snapshotWorkspace = snapshot ? { baseline: snapshot.extraction, bom: { rows: [] }, overrides: {}, runs: [] } : null;
    const model = snapshot?.extraction || {};
    const blocks = new Map([...(model.drawing_structure?.stages || []), ...(model.blocks || [])].map(block => [block.id, block]));
    const supply = projectSupply(model, snapshot?.results?._supply_graph, idealOutputs);
    const idealStages = new Set((model.ideal_pass_trial?.stages || []).map(stage => stage.id));
    const idealIssues = new Set((snapshot?.results?._issues || []).filter(issue => idealStages.has(issue.block_id)).map(issue => issue.block_id));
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
      const required = projectConditionForIssue(snapshot, issue, supply);
      let inlet, inletTarget;
      if (idealIssues.has(issue.block_id)) {
        title = issue.code === "missing_input" || issue.code === "upstream_unavailable" ? "理想直通等待上游范围" : "理想直通未能试算";
        action = "核对本段的输入范围、供电状态和参考端；不把未知前级视作直通";
      } else if (issue.scope === "test_point") {
        title = "该测点尚未评估";
        impact = "仅这个测点缺少有效电压范围，不据此阻断供电网络或其他测点";
        action = "核对该测点与实际网络、参考地和适用计算模型的绑定";
      } else if (issue.code === "no_supported_power_blocks") {
        title = "未识别到受支持的电源模块";
        impact = "未计算任何电压，不能视为验证通过";
        action = "核对是否选中了电源电路所在页；若选页无误，请核对识别结果及软件支持的电路类型";
      } else if (issue.code === "output_current_rating_exceeded") {
        title = "负载电流超出器件额定值";
        impact = "超出保证输出能力，可能限流或掉压；该支路不提供稳压输出结果";
        action = "按实际负载重新选型或调整供电方案，并复核散热；修改设计后重新分析";
      } else if (issue.code === "operating_input_range_exceeded") {
        title = issue.severity === "risk" ? "输入超出器件工作范围" : "试算输入超出器件工作范围";
        impact = "不能保证整段输入范围内正常工作";
        action = "保留实际工况，核对输入范围和器件规格后再分析；不自动裁剪输入";
      } else if (issue.code === "upstream_unavailable") {
        title = `等待${circuit(issue.upstream_block_id)}的有效输出`;
        observation = `${circuit(issue.upstream_block_id)}尚无有效电压结果，${circuit(issue.block_id)}暂不能继续计算`;
        impact = "上游电压范围尚未确定，这条下游支路不能单独算出有效结果";
        action = `先处理${circuit(issue.upstream_block_id)}的问题，再重新计算这条支路`;
      } else if (issue.code === "unconfirmed_connection") {
        title = "跨页供电连接待确认";
        action = "需补齐图上接线证据；暂不要求填写电压";
        inletTarget = supply.trace(issue.block_id).inletTarget;
      } else if (["supply_conflict", "supply_cycle"].includes(issue.code)) {
        title = issue.code === "supply_cycle" ? "供电连接存在环路" : "供电来源有冲突";
        action = "核对供电连接和外部输入，修正该支路后重新分析";
      } else if (issue.code === "missing_input" || issueScope(issue) === "input") {
        const local = snapshot.extraction.external_inputs?.find(input => input.block_id === issue.block_id);
        const separate = local && snapshot.inputChoices?.[issue.block_id] && local.source?.origin !== "power_entry";
        const trace = separate ? {} : supply.trace(issue.block_id);
        inlet = trace.entry;
        inletTarget = trace.inletTarget;
        if (trace.modelBlocker) {
          title = trace.modelBlocker.status === "unsupported_topology" ? "前级缺计算模型" : "前级结构或模型待确认";
          observation = `${trace.modelBlocker.name || trace.modelBlocker.id} 暂不能计算；不能把外部入口电压直接当作此处输入`;
          action = "待前级模型具备后重新分析；本轮不要求填写入口电压";
        } else if (required?.type === "powerEntry") {
          title = "项目供电范围未确认";
          observation = `${inlet.label} 缺少可用于此支路的实际电压范围及依据`;
          action = "只填写该入口的最低、最高电压及依据；其他支路仍可评估";
        } else if (!local) {
          title = "供电来源待确认";
          action = "需要上游图纸或明确接线证据，不为下游网络猜填电压";
        } else {
          title = "已有输入的依据未确认";
          impact = "无法判断最低输入电压时该支路能否正常工作";
          action = "已有数值不重复填写，需核对其来源";
        }
      } else if (issueScope(issue) === "project" || issue.parameter_keys?.includes("load_current_a")) {
        title = "实际项目工况尚不完整";
        action = required ? `仅补充${required.title}；器件手册不能代替项目输入` : "核对已有的项目工况和依据";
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
        ...(idealIssues.has(issue.block_id) ? { stage_id: issue.block_id } : {}),
        location: issue.block_id ? [location(issue.block_id, issue.component_ref),
          issue.scope === "test_point" ? (issue.test_points || []).join("、") : ""].filter(Boolean).join(" · ") : "本次图纸",
        title, observation, impact, action, ...(inlet ? { power_entry_id: inlet.id } : {}),
        ...(inletTarget ? { inlet_target_id: inletTarget.id } : {}), ...(required ? { project_condition_key: required.key } : {}) });
    }
    if (snapshot) for (const [id, decision] of powerInputChecks(model, snapshot)) {
      if (decision.status !== "out_of_range" || snapshot.results._issues?.some(issue =>
        issue.block_id === id && issue.code === "operating_input_range_exceeded")) continue;
      const { stage, check } = decision;
      const trial = decision.trial;
      (trial ? unassessed : risks).push({ code: "operating_input_range_exceeded", block_id: id,
        ...(stage.status ? { stage_id: id } : {}),
        location: stage.status ? stage.name || id : location(id, check.component_ref),
        title: trial ? "试算输入超出器件工作范围" : "输入超出器件工作范围",
        observation: `${decision.message} 依据：${check.input_limit.source.reference}`,
        impact: "不能据此给出整段稳压输出或通过判定",
        action: "保留已登记工况；确认真实供电和器件规格，试算不替代正式结论" });
    }
    const structural = new Map(), anchoredInlets = new Map();
    for (const stage of snapshot?.extraction?.drawing_structure?.stages || []) {
      if (Object.hasOwn(idealOutputs, stage.id) || idealIssues.has(stage.id)) continue;
      const { entry, modelBlocker: previous, inletTarget } = supply.trace(stage.id);
      const modelBlocker = previous || (inletTarget?.id === stage.id ? stage : null);
      if ((!entry && !inletTarget) || !modelBlocker || idealIssues.has(modelBlocker.id)) continue;
      if (!entry) {
        if (!anchoredInlets.has(inletTarget.id))
          anchoredInlets.set(inletTarget.id, Boolean(supplyInputAnchor(snapshot.extraction, inletTarget)));
        if (!anchoredInlets.get(inletTarget.id)) continue;
      }
      if (!structural.has(modelBlocker.id)) structural.set(modelBlocker.id, { entry, inletTarget, modelBlocker, downstream: [] });
      if (stage.id !== modelBlocker.id) structural.get(modelBlocker.id).downstream.push(stage.name || stage.id);
    }
    for (const { entry, inletTarget, modelBlocker, downstream } of structural.values()) {
      unassessed.push({ code: "observed_stage_needs_model", stage_id: modelBlocker.id,
        ...(entry ? { power_entry_id: entry.id } : { inlet_target_id: inletTarget.id }),
        location: modelBlocker.name || modelBlocker.id,
        title: modelBlocker.status === "unsupported_topology" ? "前级缺计算模型" : "前级结构或模型待确认",
        observation: `${entry ? `图上入口 ${entry.ref}` : `${inletTarget.input_net} 供电来源待确认`}，这个环节仍没有可用模型`,
        impact: downstream.length ? `不能得出 ${downstream.join("、")} 等后级的输入` : "不能得出此环节输出",
        action: "等模型及图纸证据齐备后再计算；当前无需填写入口数据，其他支路不受影响" });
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
      bom_source_unverified: "无法独立核实 BOM 全部行列",
      bom_row_missing: "候选漏掉原件中已定位的 BOM 行",
      bom_row_conflict: "候选与原件的行或物料身份不一致",
      bom_fields_missing: "候选未完整登记原件上的规格或备注",
      bom_spec_conflict: "同一物料行的规格信息有冲突",
      bom_field_unparsed: "原件已有规格文字，尚未可靠转换为参数",
      bom_visual_conflict: "BOM 原图与文字层不一致，或原图不足以核对",
      power_evidence_pending: "该段电源的端口、控制或工作限值证据待核对",
      power_return_path_pending: "两段之间的供电和回流尚未成对核实",
    };
    for (const issue of snapshot?.extraction?.recognition?.unresolved || []) {
      if (!coverageLabels[issue.code]) continue;
      const observation = coverageLabels[issue.code];
      const isBom = issue.code.startsWith("bom_");
      unassessed.push({ code: issue.code, source_id: issue.source_id, ...(isBom && issue.bbox ? { bbox: issue.bbox } : {}),
        location: [issue.name || "本次图纸", issue.label].filter(Boolean).join(" · "),
        title: isBom ? "BOM 未核实" : "识图未确认", observation,
        impact: isBom ? "未核实不等于原件没有该值；只使用已确认的资料" : "未确认区域或支路未作为完整评估依据",
        action: isBom ? "查看标出的位置及原文；不需要手抄图上已有的规格" : "已完成本次自动复核，不推断未提供的连线或电压" });
    }
    const modeledRails = modeledRailResults(snapshot);
    return { supported, reference, risks, unassessed, ...(idealPass.length ? { idealPass } : {}),
      ...(modeledRails.length ? { modeledRails } : {}) };
  }

  function resultLabel(point, mode) {
    if (mode === "legacy") return "旧版存档值（评级未记录）";
    if (mode === "exploratory" || point.assumptions?.some(note => note.startsWith("首轮试算：") || note.startsWith("理想直通试算："))) return "方案试算";
    return point.quality === "reference" ? "参考估算" : "按已记录依据计算";
  }

  function assessmentConclusion(summary) {
    if (summary.risks.length) return `发现 ${summary.risks.length} 项电气风险，请优先处理，再验证相关支路的输出。`;
    if (summary.unassessed.length) return `评估尚未完成：还有 ${summary.unassessed.length} 项未评估，先解决下列阻塞项。`;
    if (summary.idealPass?.length) return "本次含理想直通试算，不作为最坏情况或验证通过的结果。";
    if (summary.reference.length || summary.modeledRails?.some(rail => rail.quality === "reference"))
      return "本次结果包含参考估算，请按列出的假设使用，不作为保证范围。";
    if (summary.supported.length || summary.modeledRails?.length) return "已完成本次可计算项目，已检查项目未发现电气告警。";
    return "本次尚未生成有效电压结果，请先检查电路模型和实际工况。";
  }

  function parameterDiagnostics(workspace, issue) {
    const scope = issueScope(issue);
    if (scope !== "component" && !(scope === "test_point" && issue.component_ref)) return [];
    if (!["missing_parameters", "unverified_parameters", "invalid_parameters"].includes(issue.code) &&
        !issue.parameter_diagnostics?.length) return [];
    const ref = issue.component_ref || issue.reason?.match(/^(?:器件|电阻|串联器件|必需器件) ([A-Za-z]+\d+[A-Za-z]?)/)?.[1];
    if (!ref) return [];
    const matches = components(workspace).filter(item => item.ref === canonicalRef(ref) &&
      (!issue.block_id || item.members.some(member => member.block_id === issue.block_id)));
    if (matches.length !== 1) return [];
    const [device] = matches;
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
      const bomPending = matchedRows(workspace, device).some(row => Object.hasOwn(row.unverified_properties || {}, key) ||
        Object.hasOwn(row.unresolved_properties || {}, key));
      const explanation = bomPending ? "BOM 已有资料，仍需按原件核实，不需要重录"
        : relevant?.length ? relevant.map(checkDescription).join("；") : description;
      const summary = `${device.ref} · ${property.label}：${explanation}`;
      const manualValue = state.startsWith("value_") && !property.officialOnly && !bomPending;
      return { key, state, value, label: property.label, unit: property.unit, component_ref: ref, device_id: device.id,
        block_id: issue.block_id, source: diagnostic ? diagnostic.source : property.source,
        checks: diagnostic?.checks || [{ code: "legacy_detail_missing", message: "旧轮次未记录具体的来源或适用性检查结果；重新分析可更新诊断" }],
        summary, explanation, legacy: !diagnostic, bomPending,
        action: manualValue ? "value" : "source",
        action_label: manualValue ? `${state === "value_missing" ? "补充" : "修正"}${property.label}` : `查看${property.label}资料详情` };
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
    const calculated = new Set([...points.filter(([, value]) => value.length).map(([id]) => id),
      ...modeledRailResults(snapshot).map(rail => rail.stage_id)]).size;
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
    return recordReviewedParameter(workspace, device.id, review.key, diagnostic.value, review.reference, diagnostic.conditions);
  }

  function recordReviewedParameter(workspace, deviceId, key, value, reference, conditions) {
    const next = clone(editProperty(workspace, deviceId, key, value));
    const fields = properties(workspace, deviceId);
    next.overrides[deviceId] ||= {};
    next.overrides[deviceId][key] = { value, source: { kind: "manual", origin: "review", verified: true,
      reference: reference.trim(), reviewed_value: value, limit_type: "guaranteed", condition_scope: "project_conditions",
      matched_part: fields.find(field => field.key === "part")?.value || "", model_kind: fields.find(field => field.key === "kind").value,
      temp_min: conditions.temp_min, temp_max: conditions.temp_max, load_min_a: conditions.load_a, load_max_a: conditions.load_a,
      vin_min_v: conditions.input_min_v, vin_max_v: conditions.input_max_v } };
    next.revision = workspace.revision + 1;
    return next;
  }

  function moduleDiagnostics(model, results = {}) {
    const issues = new Map();
    for (const issue of results._issues || []) {
      if (issue.scope === "test_point") continue;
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
    drawingAreas, drawingDeviceKinds, drawingDevices, drawingTestPoints, testPointTerminal, testPointFlow, assessmentIssueIndex, hasPowerModel,
    fixedConverterSetupIssue, requiresPairedSupply, modeledRailResults,
    beginRun, completeRun, compareRuns, normalizeBom, canonicalRef, issueScope, moduleDiagnostics,
    conditionSource, editCondition, conditionSettings, conditionConfirmed, inputConfiguration, supplyFlow, moduleLabel, conditionTodos, needsSourcedLoad, supplyRange, projectSupply, supplyInputAnchor, idealPassOptions, idealPassTrial, idealPassResults, drawingStageForDevice, powerInputChecks, requiresEvidencedInlet, blockingProjectConditions, assessmentTrial, parameterDiagnostics, reviewParameter, recordReviewedParameter, analysisSummary, nextStep, sameData, sameSettings, checkDescription, latestAssessmentSnapshot, assessmentSnapshots, assessmentRevision, assessmentSummary, assessmentConclusion, resultLabel };
});