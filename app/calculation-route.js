(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./component-workspace"));
  else root.CalculationRoute = factory(root.ComponentWorkspace);
})(globalThis, function (api) {
  const stageKey = id => `stage:${id}`;
  const inletKey = id => `entry:${id}`;
  const keyOf = (type, ...ids) => JSON.stringify([type, ...ids]);
  const partKey = part => String(part || "").trim().toUpperCase();
  const connectionCodes = ["unconfirmed_connection", "supply_conflict", "supply_cycle"];
  const loadSensitive = new Set(["acc_total", "dropout_max_v", "rout_min_ohm", "rout_max_ohm", "vf_min", "vf_max", "dcr_ohm"]);
  const rangeKnown = (min, max) => Number.isFinite(min) && Number.isFinite(max) && min <= max;
  const isLocalInput = input => ["route_boundary", "assessment-trial"].includes(input?.source?.origin) &&
    typeof input.source.boundary?.point === "string" && Array.isArray(input.source.boundary.skipped);

  function recordedBoundaries(model) {
    return (model.external_inputs || []).filter(isLocalInput).map(input => ({
      ...input.source.boundary, block_id: input.block_id, reference: input.source.reference,
    }));
  }

  function voltagePorts(model, supply = api.projectSupply(model)) {
    const ports = new Map();
    for (const entry of supply.entries) ports.set(inletKey(entry.id), {
      id: inletKey(entry.id), type: "entry", entry_id: entry.id, net: entry.net, location: entry,
      label: `${entry.ref} · ${entry.net}`, point: `${entry.ref} · ${entry.net} 对 ${entry.reference_net}`,
      range: entry.range, readonly: entry.range?.source?.kind === "schematic",
      feeds: entry.direct,
    });
    const external = new Map((model.external_inputs || []).map(input => [input.block_id, input]));
    const evidence = new Map((model.recognition?.evidence || []).map(item => [keyOf("stage", item.block_id, item.source_id), item]));
    const powerChecks = new Map((model.recognition?.power_checks || []).map(check => [check.stage_id, check]));
    for (const stage of supply.stages.values()) {
      if (!stage.input_net) continue;
      const saved = external.get(stage.id);
      if (supply.byTarget.has(stage.id)) continue;
      const anchors = stage.anchors || evidence.get(keyOf("stage", stage.id, stage.source_id))?.anchors || [];
      const location = api.supplyInputAnchor(model, stage);
      const anchor = location && anchors.find(item => item.kind === "input" && api.sameData(item.bbox, location.bbox));
      const id = `voltage:${stage.id}`;
      const module = stage.status ? stage.name || stage.id : api.moduleLabel(stage);
      const phys = stage.components?.find(item => item.role === "regulator")?.ref || /^U\d+\b/i.exec(anchor?.pin || "")?.[0];
      const inputCheck = powerChecks.get(stage.id)?.input;
      const reference = inputCheck?.status === "confirmed" ? inputCheck.reference?.pin : "";
      const point = [anchor?.pin || module, `（${stage.input_net}）`, "对",
        reference || stage.input_reference_net || stage.reference_net || (/[\s+]\+VIN\b/i.test(anchor?.pin || "") && stage.topology === "isolated_dc_dc"
          ? `${phys ? phys + " " : ""}−VIN` : phys ? `${phys} 的输入参考地` : "输入回流端")].join(" ");
      const boundary = saved?.source?.boundary;
      const offset = saved && Math.abs(saved.nominal) * saved.tolerance;
      const existing = boundary || (Number.isFinite(offset) ? { min_v: saved.nominal - offset, max_v: saved.nominal + offset } : null);
      const range = model.route_voltage_ranges?.[id] || (existing && { ...existing, source: saved.source });
      ports.set(id, { id, type: "voltage", block_id: stage.id, net: stage.input_net,
        label: `${phys || module} 输入 · ${stage.input_net}`, point, location, range,
        readonly: !anchor?.pin || saved?.source?.kind === "schematic",
        feeds: !stage.status && api.hasPowerModel(stage.topology) &&
          !supply.pending.has(stage.id) &&
          !api.inputConfiguration(model, stage.id)?.upstream ? [stage.id] : [],
      });
    }
    return ports;
  }

  function saveRouteVoltage(workspace, edit) {
    const model = api.effectiveExtraction(workspace);
    const supply = api.projectSupply(model);
    const port = voltagePorts(model, supply).get(edit?.id);
    if (!port || port.readonly) throw new Error("没有可编辑的原图输入端，或图纸已注明该范围");
    const range = edit.range;
    const values = range === null ? null : api.supplyRange(range);
    const reference = typeof range?.reference === "string" ? range.reference.trim() : "";
    if (range !== null && (!values || range?.reference != null && typeof range.reference !== "string" || reference.length > 2000))
      throw new Error("请输入同极性、不含 0 V 的有效上下限；固定电压可填相同值，依据可留空。");
    const bounds = range === null ? null : { min_v: range.min_v, max_v: range.max_v };
    const source = values && (reference ? { ...api.conditionSource({ kind: "project", verified: true, reference },
      port.type === "entry" || !port.feeds.length ? bounds : values), origin: "route_boundary" }
      : { kind: "proposal", verified: false, origin: "assessment-trial", route_voltage: true,
        reference: `首轮试算：${port.point}，用户给定 ${range.min_v}～${range.max_v} V`,
        values: port.type === "entry" || !port.feeds.length ? bounds : values });
    const replace = (key, id, record) => {
      if (api.sameData(workspace[key]?.[id] ?? null, record)) return workspace;
      const next = { ...workspace[key] };
      if (record === null) delete next[id]; else next[id] = record;
      return { ...workspace, [key]: next, revision: workspace.revision + 1 };
    };
    if (port.type === "entry") return replace("powerEntryRanges", port.entry_id, bounds && { ...bounds, source });
    if (!port.feeds.length) return replace("routeVoltageRanges", port.id, bounds && { ...bounds, source });
    const skipped = [];
    for (let id = port.block_id; id;) {
      const parents = supply.parents.get(id);
      if (parents?.size !== 1) break;
      const parent = supply.stages.get(parents.values().next().value);
      if (parent?.status !== "unsupported_topology" || skipped.includes(parent.name || parent.id)) break;
      skipped.unshift(parent.name || parent.id);
      id = parent.id;
    }
    return replace("inputChoices", port.block_id, bounds && { ...values, reference: source.reference,
      source: { ...source, boundary: { point: port.point, skipped, ...bounds } } });
  }

  function diagnosedParameters(workspace, model, issue, index) {
    const block = model.blocks?.find(item => item.id === issue.block_id);
    if (!api.hasPowerModel(block?.topology) || issue.severity === "risk") return [];
    return api.parameterDiagnostics(workspace, issue).map(detail => {
      const fields = api.properties(workspace, detail.device_id);
      const field = fields.find(item => item.key === detail.key);
      const part = fields.find(item => item.key === "part")?.value;
      const physical = block.components?.find(item => api.canonicalRef(item.ref) === api.canonicalRef(detail.component_ref));
      const conditions = issue.parameter_diagnostics?.find(item => item.key === detail.key)?.conditions;
      const quick = Boolean(field?.engine && !field.officialOnly && !detail.bomPending && field.type === "number" && partKey(part) && physical &&
        partKey(part) === partKey(physical.part) && conditions &&
        rangeKnown(conditions.temp_min, conditions.temp_max) &&
        (physical.role !== "regulator" || rangeKnown(conditions.input_min_v, conditions.input_max_v)) &&
        (!loadSensitive.has(detail.key) || Number.isFinite(conditions.load_a)));
      return { ...detail, part, conditions, quick, issue_index: index };
    });
  }

  function saveParameters(workspace, snapshot, batch) {
    if (!snapshot || snapshot.id !== batch?.run_id || !Array.isArray(batch.items) || !batch.items.length ||
        batch.items.length > 20 || api.assessmentRevision(workspace, snapshot) !== workspace.revision) {
      throw new Error("本轮诊断已变化，请重新分析后再录入规格");
    }
    const seen = new Set();
    const records = batch.items.map(edit => {
      const issue = snapshot.results._issues?.[edit?.issue_index];
      if (!edit || typeof edit !== "object") throw new Error("快速录入规格项无效");
      const target = Number.isInteger(edit.issue_index) && issue &&
        diagnosedParameters(workspace, snapshot.extraction, issue, edit.issue_index)
          .find(item => item.quick && item.device_id === edit.device_id && item.key === edit.key);
      const key = keyOf("parameter", edit.device_id, edit.key);
      if (!target || seen.has(key) || !Number.isFinite(edit.value) || edit.guaranteed !== true ||
          typeof edit.reference !== "string" || !edit.reference.trim() || edit.reference.length > 2000) {
        throw new Error("请填写本轮诊断所需的数值及出处，并确认型号和适用工况；典型值不能作为保证规格录入");
      }
      seen.add(key);
      return { ...edit, conditions: target.conditions };
    });
    return records.reduce((next, edit) => api.recordReviewedParameter(next, edit.device_id, edit.key,
      edit.value, edit.reference, edit.conditions), workspace);
  }

  function build(workspace, model, snapshot = null, targetId = "", editable = false, mode = snapshot?.settings?.mode || "automatic") {
    const results = snapshot?.results || {};
    const graph = results._supply_graph?.schema_version === 1 ? results._supply_graph : null;
    const routes = new Map(Object.entries(graph?.inputs || {}));
    const supply = api.projectSupply(model, graph);
    const sources = new Map((model.sources || []).map(source => [source.id, source]));
    const blocks = new Set((model.blocks || []).map(block => block.id));
    const external = new Map((model.external_inputs || []).map(input => [input.block_id, input]));
    const recorded = new Map(recordedBoundaries(model).map(boundary => [boundary.block_id, boundary]));
    const idealOptions = api.idealPassOptions(model);
    const idealOutputs = new Map(api.idealPassResults(snapshot).map(item => [item.stage_id, item]));
    const modeledOutputs = new Map(api.modeledRailResults(snapshot).map(item => [item.stage_id, item]));
    const selectedIdeal = new Set(model.ideal_pass_choices || []);
    const idealPlan = mode !== "strict" ? snapshot ? model.ideal_pass_trial : api.idealPassTrial(model) : null;
    const idealInputIds = new Set((idealPlan?.inputs || []).map(input => input.block_id));
    const powerChecks = api.powerInputChecks(model, snapshot, mode);
    const nodes = new Map(), parents = new Map(), candidates = new Map(), uncertain = new Map();
    const add = node => { nodes.set(node.id, { concerns: [], conditions: [], specs: [], ...node }); };
    for (const stage of supply.stages.values()) {
      const label = blocks.has(stage.id) ? api.moduleLabel(stage) : stage.name || stage.id;
      const eligibility = idealOptions.get(stage.id);
      add({ id: stageKey(stage.id), type: "stage", stage, label, signal: stage.output_net || "",
        supported: blocks.has(stage.id) && api.hasPowerModel(stage.topology), location: stage,
        localInput: recorded.get(stage.id), inputCheck: powerChecks.get(stage.id), ...(eligibility && { idealPass: {
          ignored: eligibility.ignored, forward: eligibility.forward, selected: selectedIdeal.has(stage.id),
          enabled: mode !== "strict" && selectedIdeal.has(stage.id), output: idealOutputs.get(stage.id),
        } }) });
    }
    for (const entry of supply.entries) add({ id: inletKey(entry.id), type: "entry", label: `${entry.ref} · ${entry.net}`, location: entry });
    const possible = (from, to, evidence) => {
      if (!nodes.has(from) || !nodes.has(to)) return;
      if (!candidates.has(to)) candidates.set(to, new Map());
      const choices = candidates.get(to);
      if (evidence === "confirmed" || !choices.has(from)) choices.set(from, evidence);
    };
    const choices = new Map((model.connections || []).map(link => [keyOf("link", link.from.block_id, link.to.block_id), link.status]));
    for (const link of model.drawing_structure?.connections || []) {
      const decision = choices.get(keyOf("link", link.from, link.to));
      if (decision === "rejected") continue;
      const needsReturn = api.requiresPairedSupply(supply.stages.get(link.from), supply.stages.get(link.to));
      if (link.status === "observed" && decision !== "pending" && (!needsReturn || link.return_evidence))
        possible(stageKey(link.from), stageKey(link.to), "observed");
      else if (decision !== "confirmed") uncertain.set(stageKey(link.to), "供电接线待核对");
    }
    for (const link of model.connections || []) {
      if (link.status === "confirmed") possible(stageKey(link.from.block_id), stageKey(link.to.block_id), "confirmed");
      if (link.status === "pending") uncertain.set(stageKey(link.to.block_id), "跨页供电接线待确认");
    }
    for (const entry of supply.entries) for (const stage of entry.targets)
      possible(inletKey(entry.id), stageKey(stage.id), "observed");

    for (const node of nodes.values()) {
      if (!node.stage) continue;
      const route = routes.get(node.stage.id);
      const input = external.get(node.stage.id);
      const connected = route?.status === "connected" && nodes.has(stageKey(route.upstream));
      const knownInput = route?.status === "external" || external.has(node.stage.id) || idealInputIds.has(node.stage.id) ||
        !model.sources?.length && Number.isFinite(model.vin_nom) && model.vin_nom !== 0;
      const prior = candidates.get(node.id) || new Map();
      if (connected) {
        parents.set(node.id, { id: stageKey(route.upstream), evidence: "confirmed" });
        uncertain.delete(node.id);
      } else if (["pending", "conflict", "cycle"].includes(route?.status)) {
        uncertain.set(node.id, { pending: "供电接线待确认", conflict: "存在多个供电来源", cycle: "供电关系存在环路" }[route.status]);
      } else if (prior.size > 1) {
        uncertain.set(node.id, "存在多个供电来源");
      } else if (supply.pending.has(node.stage.id)) {
        uncertain.set(node.id, "供电及回流接线待核对");
      } else if (prior.size === 1 && !uncertain.has(node.id)) {
        const [[id, evidence]] = prior;
        parents.set(node.id, { id, evidence });
      }
      node.knownInput = knownInput;
    }
    // Break uncertain loops instead of displaying a usable path around them.
    const checked = new Set();
    for (const id of parents.keys()) {
      const path = new Set();
      let up = id;
      while (up && !checked.has(up) && !path.has(up)) { path.add(up); up = parents.get(up)?.id; }
      if (path.has(up)) {
        for (let loop = up; parents.has(loop);) {
          const next = parents.get(loop).id;
          parents.delete(loop);
          uncertain.set(loop, "供电关系存在环路");
          loop = next;
        }
      }
      for (const step of path) checked.add(step);
    }

    const goals = [];
    const evidence = new Map((model.recognition?.evidence || []).map(item => [keyOf("stage", item.block_id, item.source_id), item]));
    for (const stage of supply.stages.values()) {
      const anchors = stage.anchors || evidence.get(keyOf("stage", stage.id, stage.source_id))?.anchors || [];
      const { label } = nodes.get(stageKey(stage.id));
      for (const port of ["input", "output"]) {
        const anchor = anchors.find(item => item.kind === port && item.net === stage[`${port}_net`]);
        if (!anchor && (port === "input" || !stage.output_net)) continue;
        const net = stage[`${port}_net`];
        const connector = port === "output" && /\b(J\d+)\b/i.exec(anchor?.pin || "")?.[1];
        goals.push({ id: keyOf(port, stage.id), stage, port, signal: net,
          label: connector ? `${connector} 端` : `${label} · ${port === "input" ? "实际输入" : "输出"}`,
          location: { ...anchor, source_id: stage.source_id } });
      }
    }
    api.drawingTestPoints(model).forEach((point, index) => {
      const terminal = api.testPointTerminal(model, point, supply.stages);
      const source = sources.get(point.source_id);
      goals.push({ id: keyOf("tp", point.id, point.source_id, point.board_id, index), ...terminal, point,
        label: [point.id, point.net, source?.pdf?.page_no ? `第 ${source.pdf.page_no} 页` : source?.name].filter(Boolean).join(" · "),
        signal: point.net, location: point });
    });
    goals.sort((a, b) => Number(!a.point) - Number(!b.point) || a.label.localeCompare(b.label, "zh", { numeric: true }));
    const goal = goals.find(item => item.id === targetId);
    if (goal) {
      const id = stageKey(goal.stage?.id);
      add({ ...goal, type: "goal", localInput: recorded.get(goal.stage?.id),
        inputCheck: goal.port === "input" ? powerChecks.get(goal.stage?.id) : null,
        label: goal.port === "input" && !goal.point
        ? `${goal.stage.components?.find(item => item.role === "regulator")?.ref || /^U\d+\b/i.exec(goal.stage.name || "")?.[0] || goal.stage.name || goal.stage.id} 实际输入`
        : goal.label });
      if (goal.port === "input") {
        if (parents.has(id)) parents.set(goal.id, parents.get(id));
        parents.set(id, { id: goal.id, evidence: "observed" });
      } else if (nodes.has(id)) parents.set(goal.id, { id, evidence: "observed" });
    }

    const scopeWorkspace = snapshot ? { baseline: snapshot.extraction, bom: { rows: [] }, overrides: {} } : workspace;
    const tasks = api.blockingProjectConditions(snapshot);
    const issues = new Map();
    for (const [index, issue] of (results._issues || []).entries()) {
      const point = issue.scope === "test_point";
      if (point && (!goal?.point?.blockId || goal.point.blockId !== issue.block_id ||
          !issue.test_points?.includes(goal.point.id))) continue;
      const condition = tasks.find(task => task.block_ids.includes(issue.block_id) &&
        (task.type === "powerEntry" ? issue.code === "missing_input" : task.type === "temperature" ? api.issueScope(issue) === "project" : api.issueScope(issue) === "module"));
      const input = goal?.port === "input" && goal.stage?.id === issue.block_id && ["input", "upstream"].includes(api.issueScope(issue));
      const id = point || input ? goal.id : stageKey(issue.block_id);
      if (!issues.has(id)) issues.set(id, []);
      issues.get(id).push({ issue, index, condition });
    }
    const concern = (node, kind, message) => {
      if (!node.concerns.some(item => item.kind === kind && item.message === message)) node.concerns.push({ kind, message });
    };
    for (const node of nodes.values()) {
      if (node.type === "entry") continue;
      const stage = node.stage;
      const portInput = node.type === "goal" && node.port === "input";
      const upstream = parents.get(node.id);
      const wiring = uncertain.get(portInput ? stageKey(stage.id) : node.id);
      if (wiring && (portInput || goal?.port !== "input" || goal.stage !== stage)) concern(node, "wiring", wiring);
      if (node.type === "stage" && !node.supported && !node.idealPass?.enabled) concern(node, stage.status && stage.status !== "unsupported_topology" ? "wiring" : "model",
        stage.status && stage.status !== "unsupported_topology" ? "图纸结构或计算模型待核对" : "当前没有适用计算模型");
      const setupIssue = node.type === "stage" && api.fixedConverterSetupIssue(stage);
      if (setupIssue) concern(node, "model", setupIssue);
      if (node.inputCheck?.status === "out_of_range") concern(node, "input_limit", node.inputCheck.message);
      if (node.type === "goal" && !stage) concern(node, "wiring", "尚未绑定到有据可查的供电端点");
      if (portInput && !upstream && !nodes.get(stageKey(stage.id))?.knownInput && !wiring) concern(node, "wiring", "该输入的上游暂无可追溯路径");
      for (const { issue, index, condition } of issues.get(node.id) || []) {
        const scope = api.issueScope(issue);
        const details = diagnosedParameters(scopeWorkspace, model, issue, index);
        if (issue.severity === "risk") {
          concern(node, "risk", issue.reason);
        } else if (condition && !wiring && (node.supported || portInput)) {
          if (!node.conditions.some(task => task.key === condition.key)) node.conditions.push(condition);
          concern(node, "condition", condition.title);
        } else if (details.length) {
          for (const detail of details) if (!node.specs.some(spec => spec.device_id === detail.device_id && spec.key === detail.key)) node.specs.push(detail);
          concern(node, "spec", details.map(detail => detail.summary).join("；"));
        } else if (scope === "upstream" || issue.code === "missing_input" && upstream && nodes.get(upstream.id)?.type !== "entry") {
          if (!upstream) concern(node, "upstream", issue.reason || "等待有据的上游输入");
          else node.awaitingInput = issue.reason || "等待有据的上游输入";
        } else if (scope === "model" && !portInput) {
          concern(node, "model", issue.reason);
        } else {
          concern(node, scope === "input" || connectionCodes.includes(issue.code) ? "wiring" : "inspect", issue.reason);
        }
      }
      if (node.type === "stage" && node.idealPass?.enabled && !snapshot) {
        if (!idealInputIds.has(stage.id)) {
          const parent = nodes.get(upstream?.id);
          if (!parent || parent.type === "entry") concern(node, "upstream", "尚未取得可用于理想直通的输入范围");
        }
      }
      const points = results[stage?.id];
      node.hasResult = Array.isArray(points) && (node.point ? points.some(point => point.tp_id === node.point.id && node.point.blockId === stage.id)
        : node.type === "stage" && points.length > 0);
      if (node.idealPass?.output || node.type === "stage" && modeledOutputs.has(stage.id)) node.hasResult = true;
    }

    const children = new Map([...nodes.keys()].map(id => [id, []]));
    for (const [to, { id, evidence }] of parents) children.get(id).push({ id: to, evidence });
    const roots = [...nodes.keys()].filter(id => !parents.has(id));
    const queue = roots.map(id => ({ id, parent: null }));
    for (let i = 0; i < queue.length; i++) {
      const { id, parent } = queue[i], node = nodes.get(id);
      node.blockedBy = node.knownInput || parent?.localInput && goal?.port === "input" ? ""
        : parent?.blockedBy || (parent?.blocking ? parent.id : "");
      if (node.awaitingInput && !node.blockedBy) concern(node, "upstream", node.awaitingInput);
      node.blocking = node.concerns.some(item => item.kind !== "risk" || !node.hasResult);
      for (const child of children.get(id)) queue.push({ id: child.id, parent: node });
    }
    const path = new Set();
    for (let id = goal?.id; id; id = parents.get(id)?.id) path.add(id);
    const frontier = queue.map(item => nodes.get(item.id)).filter(node => node.blocking && !node.blockedBy &&
      (!goal || path.has(node.id)));
    const independent = new Set();
    const first = frontier.filter(node => {
      const key = node.concerns.every(item => item.kind === "condition") && node.conditions.map(task => task.key).sort().join(";");
      if (key && independent.has(key)) return false;
      if (key) independent.add(key);
      return true;
    });
    const global = (results._issues || []).filter(issue => !issue.block_id);
    const localOptions = [];
    if (editable) {
      const missing = new Set((results._issues || []).filter(issue =>
        issue.code === "missing_input" && api.issueScope(issue) === "input").map(issue => issue.block_id));
      const inputGoals = new Map(goals.filter(item => !item.point && item.port === "input").map(item => [item.stage.id, item]));
      for (const id of missing) {
        const node = nodes.get(stageKey(id));
        if (!node?.supported || node.knownInput || uncertain.has(node.id) || routes.get(id)?.status !== "unknown" ||
            Object.hasOwn(workspace.inputChoices || {}, id)) continue;
        const terminal = inputGoals.get(id);
        const anchor = api.supplyInputAnchor(model, node.stage);
        if (!terminal?.location.pin || !anchor || !api.sameData(terminal.location.bbox, anchor.bbox)) continue;
        const upstream = new Set();
        let parent = parents.get(node.id)?.id;
        if (nodes.get(parent)?.type === "goal") parent = parents.get(parent)?.id;
        if (nodes.get(parent)?.stage?.status !== "unsupported_topology") continue;
        const skipped = [];
        for (let current = parents.get(node.id)?.id; current; current = parents.get(current)?.id) {
          upstream.add(current);
          const previous = nodes.get(current);
          if (previous.type === "stage" && previous.stage.status === "unsupported_topology") skipped.unshift(previous.label);
        }
        if (skipped.length === 0) continue;
        const ref = node.stage.components?.find(item => item.role === "regulator")?.ref;
        const referenceTerminal = node.stage.input_reference_net || node.stage.reference_net ||
          (ref ? `${ref} 的参考地` : "该输入的参考端");
        localOptions.push({ block_id: id, nodeId: node.id, upstream, skipped, anchor,
          point: `${terminal.location.pin}（${node.stage.input_net}）对 ${referenceTerminal}`,
          output: [node.stage.output_net, ...(node.stage.test_points || []).filter(point =>
            point.net === node.stage.output_net && typeof point.id === "string" && !point.id.startsWith("__"))
            .map(point => point.id)].filter(Boolean).join(" · ") || node.label });
      }
    }
    return { nodes, children, parents, roots, goals, goal, path, first, global,
      editable, snapshot, model, idealPlan, localOptions };
  }

  function workbenchGraph(route, workspace, settings) {
    const { model, snapshot } = route;
    const ports = voltagePorts(model);
    const nodes = new Map([...route.nodes].map(([id, node]) => [id, { ...node }]));
    const parents = new Map(route.parents);
    const physical = new Map();
    const independentInputs = new Set();
    const attach = (from, to, evidence, ready) => ({ id: from, to, evidence, ready });
    const extra = [];
    const stagePorts = new Map();
    const sharedInputs = new Map();
    const records = new Map([...(model.external_inputs || []), ...(route.idealPlan?.inputs || [])].map(input => [input.block_id, input]));
    const prove = (source, values) => api.conditionConfirmed(source, values) && values.tempMin <= values.tempMax;
    const effectiveTemp = { tempMin: settings.tempMin === "" ? null : Number(settings.tempMin),
      tempMax: settings.tempMax === "" ? null : Number(settings.tempMax) };
    const tempSource = settings.conditionSources?.temperature;
    const temperatureReady = prove(tempSource, effectiveTemp);
    const graphs = snapshot?.results?._supply_graph?.inputs || {};
    const displayRange = range => range ? `${range.min_v}～${range.max_v} V` : "";
    const rangeAvailable = port => Boolean(port?.range && (port.range.source?.kind !== "proposal" || settings.mode !== "strict"));
    const inputStatus = port => port.range
      ? `${displayRange(port.range)} · ${port.range.source?.kind === "proposal" ? "用户给定 · 可试算" : "已有范围"}`
      : port.readonly ? "等待有据的输入" : "未填写 · 可选";
    const topologyFields = {
      buck_adj: ["vref_nom", "vref_min", "vref_max", "ifb_max_a"],
      ldo_fixed: ["vout_nom", "acc_total", "dropout_max_v"],
      isolated_dc_dc_fixed: ["vout_nom", "vout_min_v", "vout_max_v"],
      charge_pump_inverter: ["rout_min_ohm", "rout_max_ohm"],
    };
    const outputGoals = new Map(route.goals.filter(item => item.port === "output" && !item.point)
      .map(item => [item.stage.id, item]));
    const evaluatedOutputs = new Set(Object.values(graphs).filter(item => item?.status === "connected" && item.blocked === false)
      .map(item => item.upstream));
    const modeledOutputs = new Map(api.modeledRailResults(snapshot).map(item => [item.stage_id, item]));
    const addOutput = producer => {
      const stage = producer.stage, net = stage.output_net, outputId = keyOf("output", stage.id);
      if (nodes.get(outputId)?.type === "output") return outputId;
      const points = snapshot?.results?.[stage.id];
      const outputPointIds = new Set((stage.test_points || []).filter(point => point.net === net).map(point => point.id));
      const result = Array.isArray(points) && points.find(point => outputPointIds.has(point.tp_id) && rangeKnown(point.eva_min, point.eva_max));
      const modeled = modeledOutputs.get(stage.id);
      const ideal = producer.idealPass;
      const ready = Boolean(modeled || result || evaluatedOutputs.has(stage.id) || ideal?.output);
      const label = outputGoals.get(stage.id)?.label;
      nodes.set(outputId, { id: outputId, type: "output", label: label?.endsWith(" 端") ? `${label} · ${producer.label} 输出` : `${net} · ${producer.label} 输出`,
        signal: net, stage, location: outputGoals.get(stage.id)?.location, producer: producer.id, ready, hasResult: ready, idealPass: ideal,
        display: ideal?.output ? `${displayRange(ideal.output)} · 理想直通试算`
          : ideal?.enabled ? producer.blockedBy || producer.blocking ? "已选理想直通 · 等待可用输入" : "已选理想直通 · 待分析"
            : modeled ? `${displayRange(modeled)} · ${api.resultLabel(modeled, settings.mode)}`
              : result ? `${displayRange({ min_v: result.eva_min, max_v: result.eva_max })} · ${api.resultLabel(result, settings.mode)}`
              : ready ? "本轮已有输出" : "输出范围未确定",
        tone: ready ? ideal?.output || (modeled || result)?.quality === "reference" ? "trial" : "result" : "waiting",
        concerns: [], conditions: [], specs: [],
        blockedBy: ready ? "" : producer.blockedBy || (producer.blocking ? producer.id : "") });
      parents.set(outputId, { id: producer.id, evidence: "confirmed" });
      return outputId;
    };
    for (const node of [...nodes.values()]) if (node.idealPass || node.type === "stage" && modeledOutputs.has(node.stage.id)) addOutput(node);
    for (const [id, link] of route.parents) {
      const consumer = nodes.get(id);
      if (consumer.type !== "stage") continue;
      const atInputGoal = route.goal?.port === "input" && link.id === route.goal.id;
      const upstream = atInputGoal ? route.parents.get(link.id) : link;
      const producer = nodes.get(upstream?.id);
      if (producer?.type !== "stage" || !producer.stage.output_net) continue;

      const outputId = addOutput(producer);
      sharedInputs.set(consumer.stage.id, outputId);
      parents.set(id, { id: outputId, evidence: upstream.evidence });
      if (atInputGoal && route.goal.point) parents.set(link.id, { id: outputId, evidence: "observed" });
    }
    if (route.goal?.port === "output" && route.goal.point) {
      const outputId = keyOf("output", route.goal.stage.id);
      if (nodes.get(outputId)?.type === "output") parents.set(route.goal.id, { id: outputId, evidence: "observed" });
    }
    for (const port of ports.values()) {
      const old = nodes.get(port.id);
      const availability = rangeAvailable(port);
      if (old) {
        Object.assign(old, { voltage: port, signal: port.net, ready: availability, display: inputStatus(port),
          tone: availability ? "ready" : "waiting" });
        continue;
      }
      const consumer = stageKey(port.block_id);
      const node = nodes.get(consumer);
      if (!node) continue;
      stagePorts.set(node.stage.id, port.id);
      if (sharedInputs.has(node.stage.id)) {
        // An optional receiver-specific input does not establish the upstream output.
        node.voltage = port;
        node.inputFrom = sharedInputs.get(node.stage.id);
        node.inputDisplay = port.range ? inputStatus(port) : "";
        continue;
      }
      const prior = parents.get(consumer);
      if (prior) parents.set(port.id, prior);
      parents.set(consumer, attach(port.id, consumer, "prerequisite", availability && port.feeds.length > 0));
      nodes.set(port.id, { id: port.id, type: "voltage", label: port.label, signal: port.net, location: port.location,
        voltage: port, display: inputStatus(port), ready: availability, tone: availability ? "ready" : "waiting",
        concerns: [], conditions: [], specs: [], blockedBy: availability ? "" : node.blockedBy });
    }
    // Keep a selected input target at the existing physical port, not a second voltage card.
    const sharedGoal = route.goal?.port === "input" && nodes.get(parents.get(route.goal.id)?.id)?.type === "entry";
    const goalOutput = route.goal?.port === "input" && sharedInputs.get(route.goal.stage.id);
    const goalNode = route.goal?.port === "input" && (goalOutput ? !route.goal.point && goalOutput : stagePorts.get(route.goal.stage.id) ||
      (sharedGoal ? parents.get(route.goal.id).id : ""));
    if (goalNode && nodes.has(route.goal.id)) {
      if (parents.get(goalNode)?.id === route.goal.id) {
        if (parents.has(route.goal.id)) parents.set(goalNode, parents.get(route.goal.id));
        else parents.delete(goalNode);
      }
      if (sharedGoal && parents.get(stageKey(route.goal.stage.id))?.id === route.goal.id)
        parents.set(stageKey(route.goal.stage.id), parents.get(route.goal.id));
      nodes.delete(route.goal.id);
      parents.delete(route.goal.id);
    }
    for (const node of nodes.values()) {
      if (node.type !== "stage") continue;
      const block = node.stage;
      const port = ports.get(stagePorts.get(block.id));
      const parent = parents.get(node.id);
      const shared = parent && nodes.get(parent.id)?.voltage;
      const explicit = records.get(block.id);
      const supplyState = graphs[block.id];
      const connected = supplyState?.status === "connected" && supplyState.blocked === false;
      const usable = Boolean(explicit && Number.isFinite(explicit.nominal) && Number.isFinite(explicit.tolerance) &&
        !["pending", "conflict", "cycle"].includes(supplyState?.status) &&
        !node.concerns.some(issue => issue.kind === "wiring") &&
        (api.conditionConfirmed(explicit.source, { nominal: explicit.nominal, tolerance: explicit.tolerance }) ||
          explicit.source?.kind === "proposal" && settings.mode !== "strict" || settings.mode === "exploratory"));
      if (usable && port) independentInputs.add(node.inputFrom ? node.id : port.id);
      const upstream = port && nodes.get(port.id);
      if (connected && upstream && !port.range) {
        upstream.ready = true; upstream.tone = "ready"; upstream.display = "采用上游已有结果";
      }
      const value = port?.range || shared?.range;
      const locate = port?.location || node.location;
      if (node.supported && !api.fixedConverterSetupIssue(block)) {
        const fixed = block.components?.find(item => item.role === "regulator");
        const required = topologyFields[block.topology];
        const hasSpecs = Boolean(node.hasResult || fixed && required.every(key => Number.isFinite(fixed.parameters?.[key])) &&
          (block.topology !== "buck_adj" || ["fb_top", "fb_bottom"].every(role =>
            block.components.some(item => item.role === role && Number.isFinite(item.value)))));
        const verifiedSpecs = node.hasResult || hasSpecs && block.topology !== "buck_adj" && required.every(key => {
          const source = fixed.parameter_sources?.[key];
          return source && ["schematic", "manual", "project", "bom", "datasheet"].includes(source.kind) &&
            source.verified !== false && source.reference && source.limit_type !== "typical" &&
            !["online", "review", "local_pdf"].includes(source.origin);
        });
        const loadValue = block.load_current_a ?? (settings.load === "" ? null : Number(settings.load));
        const loadSource = block.parameter_sources?.load_current_a || settings.conditionSources?.load;
        const needsLoad = api.needsSourcedLoad(block, settings.mode) || node.conditions.some(task => task.type === "moduleLoad");
        const hasLoad = !needsLoad || Number.isFinite(loadValue) && api.conditionConfirmed(loadSource, { load: loadValue });
        const looksReady = (usable || connected) && (temperatureReady || settings.mode === "exploratory") &&
          hasLoad && verifiedSpecs && !node.concerns.length;
        const prerequisites = [
          ["temperature", "项目温度", temperatureReady ? `${effectiveTemp.tempMin}～${effectiveTemp.tempMax} °C` : "待核对工况", temperatureReady || settings.mode === "exploratory"],
          ["load", "模块负载", Number.isFinite(loadValue) ? `${loadValue} A` : needsLoad ? "待提供实际负载" : "本轮无需单独填写", hasLoad],
          ["spec", "必要器件规格", verifiedSpecs ? "已记录" : hasSpecs ? "已记录 · 适用性待核对" : "待取得适用规格", verifiedSpecs],
        ];
        for (const [kind, label, display, ready] of prerequisites) {
          const id = keyOf("prerequisite", block.id, kind);
          const conditions = node.conditions.filter(task => task.type === (kind === "load" ? "moduleLoad" : kind));
          nodes.set(id, { id, type: "prerequisite", stage: block, label, display, ready, location: locate,
            tone: ready ? "ready" : "waiting", concerns: [], conditions, specs: kind === "spec" ? node.specs : [],
            blockedBy: node.blockedBy, consumer: node.id });
          extra.push(attach(id, node.id, "prerequisite", ready));
        }
        node.ready = looksReady;
      }
      const risk = node.concerns.some(item => item.kind === "risk");
      const outsideInput = node.inputCheck?.status === "out_of_range";
      const unsupported = !node.supported && node.concerns.some(item => item.kind === "model");
      const points = snapshot?.results?.[block.id];
      const trial = Boolean(node.idealPass?.output || modeledOutputs.get(block.id)?.quality === "reference" ||
        Array.isArray(points) && points.some(point => api.resultLabel(point, settings.mode) === "方案试算"));
      node.tone = risk ? "risk" : node.blocking ? "blocked" : node.hasResult ? trial ? "trial" : "result"
        : node.ready ? "ready" : "waiting";
      node.display = risk ? "已发现电气风险"
        : outsideInput ? node.inputCheck.trial ? "试算输入超出工作范围" : "输入超出工作范围"
        : unsupported && value ? "输入已给定 · 输出暂不能算"
          : node.blockedBy ? "等待前级"
            : node.blocking ? unsupported ? "软件暂不会算这段" : "有缺项"
              : node.hasResult ? node.idealPass?.output ? "已有理想直通试算" : trial ? "已有试算结果" : "已有计算结果"
                : node.ready ? "条件齐备 · 待分析" : usable ? "已给定输入 · 待检查" : "待分析";
      if (parent) physical.set(node.id, sharedInputs.has(block.id) ? connected : usable || connected || node.hasResult && !node.blockedBy);
    }
    for (const [id, { id: from, evidence }] of parents) {
      const previous = nodes.get(from), next = nodes.get(id);
      if (!previous || !next) { parents.delete(id); continue; }
      const ready = next.type === "output" ? next.ready : physical.has(id) ? physical.get(id)
        : !next.voltage?.range && (previous.hasResult || previous.ready) && (evidence !== "observed" || next.ready);
      parents.set(id, attach(from, id, evidence, ready));
    }
    const children = new Map([...nodes.keys()].map(id => [id, []]));
    for (const [id, parent] of parents) children.get(parent.id).push({ id });
    const roots = [...nodes.values()].filter(node => node.type !== "prerequisite" && !parents.has(node.id)).map(node => node.id);
    const focus = goalNode || route.goal?.id;
    const path = new Set();
    for (let id = focus; id; id = parents.get(id)?.id) path.add(id);
    let first = route.first.map(node => nodes.get(node.id)).filter(Boolean);
    if (focus) {
      const relevant = [];
      for (const id of path) {
        relevant.unshift(nodes.get(id));
        if (independentInputs.has(id)) break;
      }
      first = goalOutput && !route.goal.point && independentInputs.has(stageKey(route.goal.stage.id))
        ? [] : relevant.filter(node => node.blocking).slice(0, 1);
    }
    return { ...route, nodes, parents, children, roots, extra, path, first, focus };
  }

  function compareRoutes(before, after) {
    const nodes = new Map(after.nodes);
    const parents = new Map(after.parents);
    const extra = new Map(after.extra.map(edge => [keyOf("edge", edge.id, edge.to), edge]));
    const priorEdges = [];
    for (const [id, node] of before.nodes) if (!nodes.has(id)) nodes.set(id, node);
    for (const [id, edge] of before.parents) {
      if (!after.nodes.has(id)) parents.set(id, { ...edge, priorOnly: true });
      else if (after.parents.get(id)?.id !== edge.id) priorEdges.push({ ...edge, priorOnly: true });
    }
    for (const edge of before.extra) {
      const key = keyOf("edge", edge.id, edge.to);
      if (!extra.has(key)) extra.set(key, { ...edge, priorOnly: true });
    }
    const children = new Map([...nodes.keys()].map(id => [id, []]));
    for (const [id, parent] of parents) children.get(parent.id).push({ id });
    const roots = [...nodes.values()].filter(node => node.type !== "prerequisite" && !parents.has(node.id)).map(node => node.id);
    const description = node => !node ? "未记录" : node.display || (node.hasResult ? "有电压结果" : node.blockedBy ? "等待前级" : "无电压结果");
    const context = (route, node) => {
      if (!node) return null;
      const points = route.snapshot?.results?.[node.stage?.id];
      const outputs = node.type === "stage" || node.point ? (Array.isArray(points) ? points : [])
        .filter(point => !node.point || node.point.id === point.tp_id)
        .map(point => [point.tp_id, point.eva_min, point.eva_max, point.quality, api.resultLabel(point, route.snapshot.settings.mode)]) : [];
      return { status: description(node), outputs, range: node.voltage?.range || null, idealPass: node.idealPass || null,
        inputCheck: node.inputCheck || null,
        issues: node.concerns, parent: route.parents.get(node.id)?.id };
    };
    let changed = 0;
    for (const [id, node] of nodes) {
      const prior = before.nodes.get(id), next = after.nodes.get(id);
      const first = context(before, prior), second = context(after, next);
      const different = !api.sameData(first, second);
      if (different) changed++;
      nodes.set(id, { ...node, before: first, after: second,
        change: different ? `${description(prior)} → ${description(next)}` : description(next) });
    }
    return { ...after, nodes, parents, children, roots, extra: [...extra.values()], priorEdges,
      pair: { before, after }, changed };
  }

  function localOptionsAt(route, node) {
    return route.localOptions.filter(option =>
      (!route.goal || route.path.has(option.nodeId) || route.goal.port === "input" && route.goal.stage.id === option.block_id) &&
      (option.nodeId === node.id || option.upstream.has(node.id) || route.goal?.id === node.id));
  }

  function saveLocalInputs(workspace, snapshot, batch) {
    if (!snapshot || snapshot.id !== batch?.run_id || !Array.isArray(batch.items) || !batch.items.length ||
        batch.items.length > 20 || api.assessmentRevision(workspace, snapshot) !== workspace.revision) {
      throw new Error("本轮诊断已变化，请重新分析后再录入局部输入");
    }
    const route = build(workspace, snapshot.extraction, snapshot, "", true);
    const eligible = new Map(route.localOptions.map(option => [option.block_id, option]));
    const inputs = { ...workspace.inputChoices };
    for (const edit of batch.items) {
      const option = eligible.get(edit?.block_id);
      if (!option || Object.hasOwn(inputs, option.block_id)) throw new Error("该点没有可用的局部输入路径，或已有供电记录");
      const values = api.supplyRange(edit);
      const reference = typeof edit.reference === "string" ? edit.reference.trim() : "";
      if (!values || !reference || reference.length > 2000) throw new Error("请填写有效的电压上下限、依据及覆盖工况，或将此项留空");
      inputs[option.block_id] = { ...values, reference, source: {
        ...api.conditionSource({ kind: "project", verified: true, reference }, values),
        origin: "route_boundary",
        boundary: { point: option.point, skipped: option.skipped, min_v: edit.min_v, max_v: edit.max_v },
      } };
    }
    return { ...workspace, inputChoices: inputs, revision: workspace.revision + 1 };
  }

  function removeLocalInput(workspace, id) {
    const inputs = { ...workspace.inputChoices };
    if (typeof id !== "string" || !Object.hasOwn(inputs, id) || !isLocalInput(inputs[id]))
      throw new Error("局部输入已变化，不能撤销");
    delete inputs[id];
    return { ...workspace, inputChoices: inputs, revision: workspace.revision + 1 };
  }

  function impact(route, node) {
    const affected = [], next = [];
    const expand = [...route.children.get(node.id)];
    for (let i = 0; i < expand.length; i++) {
      const target = route.nodes.get(expand[i].id);
      if (target.blocking) next.push(target);
      else {
        affected.push(target);
        expand.push(...route.children.get(target.id));
      }
    }
    return { affected, next };
  }

  return { build, impact, workbenchGraph, compareRoutes, saveParameters, localOptionsAt, saveLocalInputs, removeLocalInput,
    recordedBoundaries, voltagePorts, saveRouteVoltage };
});
