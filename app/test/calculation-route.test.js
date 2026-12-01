const { test } = require("node:test");
const assert = require("node:assert/strict");
const api = require("../component-workspace");
const route = require("../calculation-route");

const source = { id: "S1", width: 640, height: 480 };
const stage = (id, input_net, output_net, pin = "OUT", source_id = "S1") => ({
  id, source_id, name: id, input_net, output_net, status: "unsupported_topology",
  anchors: [{ kind: "input", pin: "IN", net: input_net, bbox: [30, 30, 10, 10] },
    { kind: "output", pin, net: output_net, bbox: [60, 30, 10, 10] }],
});
const ldo = (id, input_net, source_id = "S1") => ({
  id, source_id, topology: "ldo_fixed", input_net, output_net: id + "_OUT",
  components: [{ ref: `U${id}`, role: "regulator", part: "FIXTURE-LDO" }],
  test_points: [{ id: `TP${id}`, net: id + "_OUT" }],
});
const inlet = (...target_ids) => ({ id: "inlet", ref: "J1", source_id: "S1",
  net: "VBAT", reference_net: "GND", evidence: "Synthetic traced pins", bbox: [5, 5, 10, 10], target_ids });
const edge = (from, to, status = "observed") => ({ from, to, status });
const diagnostics = (workspace, ...issues) => {
  const run = api.beginRun(workspace, api.conditionSettings(workspace, { mode: "strict" }));
  return { ...run, kind: "check", results: { _issues: issues } };
};
const chain = (projection) => [...projection.path].reverse().map(id => projection.nodes.get(id).stage?.id || projection.nodes.get(id).location?.ref);
const outputId = id => JSON.stringify(["output", id]);

test("target routes share their earliest evidenced blocker without depending on parallel branches", () => {
  const model = { sources: [source], blocks: [ldo("3", "ZENER")], power_entries: [inlet("EMI", "SWITCH")],
    drawing_structure: {
      stages: [stage("EMI", "VBAT", "FILT"), stage("U1 converter", "FILT", "V5"),
        stage("D5", "FILT", "ZENER"), stage("L4", "V5", "OUT", "J2 1/2"), stage("SWITCH", "VBAT", "SW_OUT", "J11 1")],
      connections: [edge("EMI", "U1 converter"), edge("EMI", "D5"), edge("D5", "3"), edge("U1 converter", "L4")],
    },
  };
  const workspace = api.createWorkspace(model);
  const snapshot = diagnostics(workspace, { block_id: "3", scope: "input", code: "missing_input", reason: "No computed upstream range" });
  const build = id => route.build(workspace, snapshot.extraction, snapshot, id, true);
  const board = build();
  assert.deepEqual(board.first.map(item => item.stage.id), ["EMI", "SWITCH"]);
  const input = build(board.goals.find(item => item.port === "input" && item.stage.id === "U1 converter").id);
  assert.deepEqual(chain(input), ["J1", "EMI", "U1 converter"]);
  assert.ok(!input.path.has("stage:U1 converter"), "An input target stops before the converter model");
  assert.deepEqual(route.impact(input, input.first[0]).next.map(item => item.stage.id).sort(), ["D5", "U1 converter"]);
  const tp = build(board.goals.find(item => item.point?.id === "TP3").id);
  assert.deepEqual(chain(tp), ["J1", "EMI", "D5", "3", "3"]);
  assert.equal(tp.nodes.get("stage:3").blockedBy, "stage:EMI");
  assert.equal(tp.nodes.get("stage:3").conditions.length, 0, "No downstream input form may bypass the missing EMI and D5 models");
  const switchOutput = build(board.goals.find(item => item.label === "J11 端").id);
  assert.deepEqual(switchOutput.first.map(item => item.stage.id), ["SWITCH"]);
  assert.ok(!switchOutput.path.has("stage:EMI"));
});

test("uncertain links and cycles stop route traversal, and a point-only diagnostic does not block the rail", () => {
  const a = ldo("1", "UNKNOWN");
  a.test_points.push({ id: "TP_ENABLE", net: "EN" });
  const b = ldo("2", a.output_net);
  const c = ldo("3", a.output_net, "S2");
  const model = { sources: [source, { ...source, id: "S2" }], blocks: [a, b, c],
    drawing_structure: { stages: [stage("X", "Y", "X"), stage("Y", "X", "Y")],
      connections: [edge("1", "2", "pending"), edge("X", "Y"), edge("Y", "X")] } };
  const workspace = api.createWorkspace(model);
  const snapshot = diagnostics(workspace, { block_id: "1", scope: "test_point", code: "unsupported_test_point",
    test_points: ["TP_ENABLE"], reason: "Auxiliary point has no model" });
  const board = route.build(workspace, model, snapshot);
  assert.equal(board.nodes.get("stage:1").blocking, false);
  assert.equal(board.parents.has("stage:2"), false);
  assert.equal(board.parents.has("stage:3"), false, "A repeated net name on another sheet is not a wire");
  assert.match(board.nodes.get("stage:2").concerns[0].message, /待核对/);
  assert.equal(board.parents.has("stage:X"), false);
  assert.match(board.nodes.get("stage:Y").concerns[0].message, /环路/);
});

test("the proven inlet is requested only for the directly blocked modeled target", () => {
  const model = { sources: [source], blocks: [ldo("1", "VBAT"), ldo("2", "VBAT")],
    drawing_structure: { stages: [stage("SWITCH", "VBAT", "SW_OUT", "J11 1")] },
    power_entries: [inlet("1", "2", "SWITCH")] };
  const workspace = api.createWorkspace(model);
  const missing = id => ({ block_id: id, code: "missing_input", scope: "input", reason: "Actual voltage is not known" });
  const draft = route.build(workspace, model);
  assert.deepEqual(draft.first.map(item => item.stage.id), ["SWITCH"]);
  const snapshot = diagnostics(workspace, missing("1"), missing("2"));
  const board = route.build(workspace, model, snapshot, "", true);
  assert.equal(board.first.filter(item => item.conditions.some(task => task.key === "power.inlet")).length, 1);
  const switchOutput = route.build(workspace, model, snapshot, board.goals.find(item => item.label === "J11 端").id, true);
  assert.deepEqual(switchOutput.first.map(item => item.stage.id), ["SWITCH"]);
  assert.equal(switchOutput.first[0].conditions.length, 0);
});

test("direct spec entry accepts only a current diagnosed field with its exact part and operating evidence", () => {
  const model = { sources: [source], blocks: [ldo("3", "VIN")] };
  const base = api.createWorkspace(model);
  const conditions = { temp_min: 5, temp_max: 50, load_a: 0.02, input_min_v: 10, input_max_v: 12 };
  const issue = { block_id: "3", component_ref: "U3", code: "missing_parameters",
    parameter_diagnostics: [{ key: "dropout_max_v", state: "value_missing", value: null, conditions }] };
  const snapshot = diagnostics(base, issue);
  const workspace = api.completeRun(base, snapshot, snapshot.results);
  const [detail] = route.build(workspace, snapshot.extraction, workspace.check, "", true).nodes.get("stage:3").specs;
  assert.equal(detail.quick, true);
  const edit = { device_id: detail.device_id, key: detail.key, issue_index: 0, value: 0.3,
    reference: "Fixture guaranteed data, section 4", guaranteed: true };
  const save = (item, project = workspace, run = workspace.check) => route.saveParameters(project, run, { run_id: snapshot.id, items: [item] });
  assert.throws(() => save({ ...edit, guaranteed: false }), /保证规格/);
  assert.throws(() => save({ ...edit, key: "acc_total" }), /本轮诊断/);
  assert.throws(() => save({ ...edit, value: -1 }), /超出允许范围/);
  assert.throws(() => save(edit, { ...workspace, revision: 1 }), /诊断已变化/);
  const updated = save(edit);
  assert.deepEqual(updated.check, workspace.check);
  assert.deepEqual(updated.baseline, workspace.baseline);
  const device = api.effectiveExtraction(updated).blocks[0].components[0];
  assert.equal(device.parameters.dropout_max_v, 0.3);
  assert.deepEqual(device.parameter_sources.dropout_max_v, {
    kind: "manual", origin: "review", verified: true, reference: edit.reference, reviewed_value: 0.3,
    limit_type: "guaranteed", condition_scope: "project_conditions", matched_part: "FIXTURE-LDO", model_kind: "ldo_fixed",
    temp_min: 5, temp_max: 50, load_min_a: 0.02, load_max_a: 0.02, vin_min_v: 10, vin_max_v: 12,
  });
  const unknownLoad = diagnostics(base, { ...issue, parameter_diagnostics: [
    { ...issue.parameter_diagnostics[0], conditions: { ...conditions, load_a: null } },
  ] });
  assert.equal(route.build(base, unknownLoad.extraction, unknownLoad, "", true).nodes.get("stage:3").specs[0].quick, false,
    "Without confirmed diagnostic coverage, do not ask for a nominal-looking limit");
});

test("local input is offered only for the evidenced downstream pin of an unsupported route", () => {
  const block = ldo("3", "BIAS");
  const model = { sources: [source], blocks: [block], power_entries: [inlet("EMI", "SWITCH")],
    recognition: { evidence: [{ block_id: "3", source_id: "S1",
      anchors: [{ kind: "input", pin: "U3 1 VIN", net: "BIAS", bbox: [110, 30, 10, 10] }] }] },
    drawing_structure: { stages: [stage("EMI", "VBAT", "FILT"), stage("D5", "FILT", "BIAS"), stage("SWITCH", "VBAT", "SW_OUT", "J11 1")],
      connections: [edge("EMI", "D5"), edge("D5", "3")] } };
  const base = api.createWorkspace(model);
  const run = diagnostics(base, { block_id: "3", code: "missing_input", scope: "input", reason: "No applicable input" });
  run.results._supply_graph = { schema_version: 1, inputs: { 3: { status: "unknown" } } };
  const workspace = api.completeRun(base, run, run.results), snapshot = workspace.check;
  const board = route.build(workspace, snapshot.extraction, snapshot, "", true);
  const target = board.goals.find(item => item.point?.id === "TP3");
  const tp = route.build(workspace, snapshot.extraction, snapshot, target.id, true);
  const [option] = route.localOptionsAt(tp, tp.first[0]);
  assert.equal(option.point, "U3 1 VIN（BIAS）对 U3 的参考地");
  assert.deepEqual(option.skipped, ["EMI", "D5"]);
  assert.match(option.output, /TP3/);
  const unmodeled = board.goals.find(item => item.label === "J11 端");
  const other = route.build(workspace, snapshot.extraction, snapshot, unmodeled.id, true);
  assert.deepEqual(route.localOptionsAt(other, other.first[0]), []);
  assert.deepEqual(route.build(workspace, snapshot.extraction, snapshot).localOptions, []);
  const uncertain = { ...snapshot, results: { ...snapshot.results,
    _supply_graph: { schema_version: 1, inputs: { 3: { status: "pending" } } } } };
  assert.deepEqual(route.build(workspace, uncertain.extraction, uncertain, "", true).localOptions, []);
  const unlocated = { ...model, recognition: { evidence: [] } };
  assert.deepEqual(route.build(workspace, unlocated, snapshot, "", true).localOptions, []);

  const entry = { block_id: "3", min_v: 10, max_v: 12, reference: "Fixture limits under the stated project conditions" };
  const save = (edit, current = workspace) => route.saveLocalInputs(current, snapshot, { run_id: snapshot.id, items: [edit] });
  assert.throws(() => save({ ...entry, reference: "" }), /覆盖工况/);
  assert.throws(() => save({ ...entry, min_v: 0 }), /上下限/);
  assert.throws(() => save({ ...entry, block_id: "SWITCH" }), /没有可用的局部输入路径/);
  assert.throws(() => save(entry, { ...workspace, revision: workspace.revision + 1 }), /诊断已变化/);
  const saved = save(entry), modelWithInput = api.effectiveExtraction(saved);
  assert.deepEqual(saved.check, snapshot);
  assert.deepEqual(saved.baseline, workspace.baseline);
  assert.deepEqual(modelWithInput.external_inputs.map(item => item.block_id), ["3"]);
  assert.deepEqual(route.recordedBoundaries(modelWithInput), [{
    block_id: "3", point: option.point, skipped: ["EMI", "D5"], min_v: 10, max_v: 12, reference: entry.reference,
  }]);
  const draft = route.build(saved, modelWithInput);
  assert.equal(draft.parents.get("stage:3").id, "stage:D5", "A supplied local range must not detach the physical branch");
  assert.equal(draft.nodes.get("stage:3").blockedBy, "");
  assert.equal(draft.nodes.get("stage:3").localInput.point, option.point);
  assert.deepEqual(api.effectiveExtraction(route.removeLocalInput(saved, "3")).external_inputs || [], []);
});

test("known voltages bind to the actual input blocks, without changing the route or upgrading a trial", () => {
  const u3 = ldo("3", "BIAS");
  const emi = stage("EMI", "VBAT", "FILT");
  const dc = { ...stage("DC", "FILT", "V5"), name: "U1 DC/DC", topology: "isolated_dc_dc" };
  dc.anchors[0].pin = "U1 1 +VIN";
  const model = { sources: [source], power_entries: [inlet("EMI")], blocks: [u3],
    recognition: { evidence: [{ block_id: "3", source_id: "S1",
      anchors: [{ kind: "input", pin: "U3 1 VIN", net: "BIAS", bbox: [110, 30, 10, 10] }] }] },
    drawing_structure: { stages: [emi, dc, stage("D5", "FILT", "BIAS")],
      connections: [edge("EMI", "DC"), edge("EMI", "D5"), edge("D5", "3")] } };
  const workspace = api.createWorkspace(model);
  const settings = api.conditionSettings(workspace, { mode: "automatic" });
  const graph = (w, m = api.effectiveExtraction(w), run = null) =>
    route.workbenchGraph(route.build(w, m, run), w, settings);
  const before = graph(workspace);
  const write = (w, id, range) => route.saveRouteVoltage(w, { id, range });
  const j1 = write(workspace, "entry:inlet", { min_v: 10, max_v: 20 });
  assert.deepEqual(api.effectiveExtraction(j1).external_inputs || [], []);
  const dcInput = write(j1, "voltage:DC", { min_v: 16, max_v: 20 });
  assert.deepEqual(api.effectiveExtraction(dcInput).external_inputs || [], []);
  assert.match(graph(dcInput).nodes.get("stage:DC").display, /输入已给定 · 输出暂不能算/);
  assert.match(before.nodes.get("stage:DC").voltage.point, /U1 1 \+VIN.*对 U1 −VIN/);
  assert.equal(graph(dcInput).nodes.get(outputId("EMI")).display, "输出范围未确定",
    "A local DC/DC input is not evidence that the shared output has been evaluated");
  const local = write(dcInput, "voltage:3", { min_v: 12, max_v: 12 });
  const run = api.beginRun(local, settings);
  assert.deepEqual(run.extraction.external_inputs.map(item => item.block_id), ["3"]);
  const [input] = run.extraction.external_inputs;
  assert.equal(input.tolerance, 0);
  assert.match(input.source.reference, /首轮试算.*用户给定/);
  assert.equal(input.source.verified, false);
  assert.deepEqual(input.source.boundary.skipped, ["EMI", "D5"]);
  const after = graph(local, run.extraction);
  assert.deepEqual(after.roots, before.roots);
  assert.deepEqual([...after.nodes.keys()], [...before.nodes.keys()]);
  assert.equal(after.parents.get(outputId("D5")).id, "stage:D5");
  assert.equal(after.parents.get("stage:3").id, outputId("D5"));
  assert.equal(after.parents.get("stage:3").ready, false, "A local input does not make the upstream arrow usable");
  assert.match(after.nodes.get("stage:3").inputDisplay, /12～12 V · 用户给定 · 可试算/);
  assert.equal(after.extra.filter(edge => edge.to === "stage:3").length, 3);
  assert.equal(write(local, "voltage:3", { min_v: 12, max_v: 12 }), local);
  assert.deepEqual(api.effectiveExtraction(write(local, "voltage:3", null)).external_inputs || [], []);
  assert.throws(() => write(local, "voltage:ghost", { min_v: 1, max_v: 2 }), /原图输入端/);
});

test("each evidenced producer exposes its output once, without merging unrelated same-name rails", () => {
  const model = { sources: [source, { ...source, id: "S2" }], blocks: [],
    power_entries: [inlet("EMI")], drawing_structure: {
      stages: [stage("EMI", "VBAT", "FILT"), stage("U1", "FILT", "V5"), stage("D5", "FILT", "BIAS"),
        stage("OTHER", "VIN", "FILT", "OUT", "S2"), stage("LOAD", "FILT", "OUT", "IN", "S2"),
        stage("UNCERTAIN", "FILT", "AUX")],
      connections: [edge("EMI", "U1"), edge("EMI", "D5"), edge("OTHER", "LOAD"), edge("EMI", "UNCERTAIN", "pending")],
    } };
  const workspace = api.createWorkspace(model);
  const settings = { mode: "automatic" };
  const project = target => route.workbenchGraph(route.build(workspace, model, null, target), workspace, settings);
  const board = project("");
  const shared = board.nodes.get(outputId("EMI"));
  assert.ok(shared, "The unresolved shared voltage belongs to the producing stage's output");
  assert.match(shared.display, /未确定/);
  assert.equal(board.parents.get(shared.id).id, "stage:EMI");
  assert.deepEqual(board.children.get(shared.id).map(child => child.id).sort(), ["stage:D5", "stage:U1"]);
  assert.equal(board.parents.get("stage:LOAD").id, outputId("OTHER"));
  assert.equal(board.parents.has("voltage:UNCERTAIN"), false);
  assert.ok(!board.nodes.has("voltage:U1") && !board.nodes.has("voltage:D5"));
  const target = board.goals.find(item => item.stage?.id === "U1" && item.port === "input");
  const input = project(target.id);
  assert.equal(input.focus, shared.id);
  assert.deepEqual(input.first.map(node => node.stage.id), ["EMI"]);
  assert.ok(!input.path.has("stage:U1"));
});

test("a shared output uses the producer's output point, not an auxiliary result or a local entry", () => {
  const producer = ldo("1", "VIN"), consumers = [ldo("2", "1_OUT"), ldo("3", "1_OUT")];
  producer.test_points.push({ id: "TP_AUX", net: "UNRELATED" });
  const connections = consumers.map(block => ({ id: block.id, status: "confirmed",
    from: { block_id: producer.id }, to: { block_id: block.id } }));
  const model = { sources: [source], blocks: [producer, ...consumers], connections };
  const workspace = api.createWorkspace(model);
  const settings = { mode: "automatic" };
  const project = (points, blocked) => {
    const snapshot = { settings, results: { 1: points, _supply_graph: { schema_version: 1,
      inputs: Object.fromEntries(consumers.map(block => [block.id, { status: "connected", upstream: "1", blocked }])) } } };
    return route.workbenchGraph(route.build(workspace, model, snapshot), workspace, settings);
  };
  const auxiliary = [{ tp_id: "TP_AUX", eva_min: 7, eva_max: 9 }];
  const missing = project(auxiliary, true);
  assert.equal(missing.nodes.get(outputId("1")).display, "输出范围未确定");
  const calculated = project([...auxiliary, { tp_id: "TP1", eva_min: 3, eva_max: 4 }], false);
  assert.match(calculated.nodes.get(outputId("1")).display, /^3～4 V/);
  assert.equal(calculated.parents.get(outputId("1")).ready, true);
  assert.equal(calculated.parents.get("stage:2").ready, true);
  assert.equal(calculated.parents.get("stage:3").ready, true);
});

test("ideal pass-through plans preserve original blocks and only connect matching evidenced return paths", () => {
  const filter = { ...stage("EMI", "VBAT", "FILT"), topology: "input_protection_filter" };
  const output = { ...stage("OUT", "VERIFIED", "J2"), topology: "output_emi_filter" };
  const switching = { ...stage("SW", "VBAT", "OUT_SW"), topology: "discrete_gate_switch" };
  const link = (to, reference) => ({ ...edge("EMI", to), evidence: "Located supply wire",
    from_anchor: { source_id: "S1", net: "FILT", reference_net: "GND" },
    to_anchor: { source_id: "S1", net: "FILT", reference_net: reference } });
  const model = { sources: [source], blocks: [ldo("1", "FILT"), ldo("2", "FILT"), ldo("3", "FILT")],
    power_entries: [inlet("EMI", "SW")],
    drawing_structure: { stages: [filter, output, switching], connections: [link("1", "GND"), link("2", "ISO_GND"), link("3")] } };
  const workspace = api.createWorkspace(model);
  assert.deepEqual([...api.idealPassOptions(model).keys()], ["EMI", "OUT"]);
  const settings = { mode: "automatic" };
  assert.equal(api.beginRun(workspace, settings).extraction.ideal_pass_trial, undefined);
  const selected = { ...workspace, idealPassThrough: { EMI: true, OUT: true, SW: true } };
  const withRange = route.saveRouteVoltage(selected, { id: "entry:inlet", range: { min_v: 10, max_v: 20 } });
  const trial = api.beginRun(withRange, settings).extraction;
  assert.deepEqual(trial.blocks.map(block => block.id), ["1", "2", "3"]);
  assert.deepEqual(trial.ideal_pass_trial.stages.map(item => item.id), ["EMI", "OUT"]);
  assert.deepEqual(trial.ideal_pass_trial.links, [{ from: "EMI", to: "1", reference_net: "GND" }]);
  assert.deepEqual(trial.ideal_pass_trial.inputs.map(input => [input.block_id, input.nominal]), [["EMI", 15]]);
  assert.equal(api.beginRun(withRange, { mode: "strict" }).extraction.ideal_pass_trial, undefined);
});

test("the same input diagnostic is available on an unmodeled stage, but never from a positive-only route", () => {
  const filter = { ...stage("EMI", "VBAT", "FILT"), topology: "input_protection_filter" };
  const converter = { ...stage("DC", "FILT", "+5V"), name: "U1 DC/DC", topology: "isolated_dc_dc" };
  const paired = { status: "confirmed", reference: { pin: "3 −VIN" }, evidence: "Both returns traced" };
  const settings = { mode: "automatic" };
  const model = { sources: [source], blocks: [], power_entries: [inlet("EMI")],
    drawing_structure: { stages: [filter, converter], connections: [edge("EMI", "DC")] },
    recognition: { power_checks: [{ stage_id: "EMI", output: paired }, { stage_id: "DC", component_ref: "U1", input: paired,
      input_limit: { status: "confirmed", min_v: 14, max_v: 160, source: { reference: "Fixture BOM item 48" } } }] } };
  const workspace = api.createWorkspace(model);
  const snapshot = { settings, extraction: model, results: { _ideal_outputs: { EMI: { net: "FILT", min_v: 10, max_v: 20 } } } };
  const low = () => api.powerInputChecks(model, snapshot).get("DC");
  assert.equal(low().status, "unavailable");
  assert.match(low().message, /成对确认/);
  model.drawing_structure.connections[0].return_evidence = "Unlabeled return is traced to the same conductor";
  assert.equal(low().status, "out_of_range");
  assert.equal(low().trial, true);
  assert.match(low().message, /10 V 低于下限 14 V/);
  const graph = route.workbenchGraph(route.build(workspace, model, snapshot), workspace, settings);
  assert.equal(graph.nodes.get("stage:DC").inputCheck.message, low().message);
  assert.deepEqual(graph.nodes.get("stage:DC").concerns.map(issue => issue.kind), ["model", "input_limit"]);
  const summary = api.assessmentSummary(snapshot);
  assert.ok(summary.unassessed.some(item => item.stage_id === "DC" && /试算输入/.test(item.title)));
  assert.equal(summary.risks.length, 0);
  assert.equal(api.powerInputChecks(model, null).get("DC").status, "unavailable", "A stale upstream result is not used");
  const changed = route.saveRouteVoltage(workspace, { id: "voltage:DC", range: { min_v: 16, max_v: 20 } });
  const draft = api.effectiveExtraction(changed);
  assert.equal(api.powerInputChecks(draft, null).get("DC").status, "in_range");
  assert.equal(api.powerInputChecks(draft, null, "strict").get("DC").status, "unavailable");
  assert.deepEqual(draft.external_inputs || [], [], "An input check never registers a numeric converter model");
});
