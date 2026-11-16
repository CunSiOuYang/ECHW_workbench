const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WorkspaceStore } = require("../workspace-store");
const { createWorkspace, components, properties, editProperty, effectiveExtraction,
  beginRun, completeRun, compareRuns, calculationProperties, issueScope, moduleDiagnostics,
  editCondition, conditionSettings, conditionConfirmed, inputConfiguration, conditionTodos, parameterDiagnostics, reviewParameter, analysisSummary } = require("../component-workspace");

function extraction() {
  return { source_image: "board", blocks: [{ id: "B1", topology: "buck_adj", source_id: "S1",
    components: [{ ref: "R2", value: 4220, role: "fb_top" },
      { ref: "R4", value: 1000, role: "fb_bottom" },
      { ref: "U5A", part: "LMC660", locations: [{ source_id: "S2", bbox: [1, 2, 3, 4] }] }],
    test_points: [] }], inventory: [{ ref: "U5B", part: "LMC660", source_id: "S2" }] };
}

test("BOM rows bind exact references and preserve original values and conflicts", () => {
  const workspace = createWorkspace(extraction(), { rows: [{ id: "row1", refs: ["R2", "R4"],
    part_number: "resistor-stock", properties: { tol: 0.01, tcr_ppm: 100 },
    source: { page_no: 6, reference: "board BOM rev5" } }] });
  const resistor = components(workspace).find(component => component.ref === "R2");
  assert.equal(properties(workspace, resistor.id).find(field => field.key === "tol").value, 0.01);
  const changed = editProperty(workspace, resistor.id, "value", 4300);
  assert.equal(effectiveExtraction(changed).blocks[0].components[0].value, 4300);
  assert.equal(workspace.baseline.blocks[0].components[0].value, 4220);
  assert.equal(effectiveExtraction(changed).blocks[0].components[1].value, 1000);
  const reset = editProperty(changed, resistor.id, "value", undefined);
  assert.equal(effectiveExtraction(reset).blocks[0].components[0].value, 4220);
});

test("missing BOM keeps the same fields without inventing parameter values", () => {
  const workspace = createWorkspace(extraction());
  const resistor = components(workspace).find(component => component.ref === "R2");
  const original = properties(workspace, resistor.id);
  assert.equal(original.find(field => field.key === "tol").value, null);
  const changed = editProperty(workspace, resistor.id, "tol", 0.005);
  assert.equal(properties(changed, resistor.id).find(field => field.key === "tol").modified, true);
  const reset = editProperty(changed, resistor.id, "tol", undefined);
  assert.equal(properties(reset, resistor.id).find(field => field.key === "tol").value, null);
  assert.throws(() => editProperty(workspace, resistor.id, "tol", -1), /range|范围/);
  assert.throws(() => editProperty(workspace, resistor.id, "value", Infinity), /finite|数值/);
});

test("multi-unit symbols share one physical device and do not merge unrelated boards", () => {
  const model = extraction();
  model.inventory.push({ ref: "U5A", board_id: "other", part: "OTHER" });
  const workspace = createWorkspace(model);
  const devices = components(workspace).filter(component => component.ref === "U5");
  assert.equal(devices.length, 2);
  assert.equal(devices.find(device => device.board === "board").members.length, 2);
});

test("run snapshots are immutable and failed rounds do not replace successful history", () => {
  let workspace = createWorkspace(extraction());
  const resistor = components(workspace)[0];
  const first = beginRun(workspace, { mode: "strict" });
  workspace = completeRun(workspace, first, { _analysis_status: "partial", B1: [] });
  const changed = editProperty(workspace, resistor.id, "value", 4700);
  const second = beginRun(changed, { mode: "strict" });
  assert.equal(first.extraction.blocks[0].components[0].value, 4220);
  assert.equal(second.extraction.blocks[0].components[0].value, 4700);
  assert.equal(changed.runs.length, 1);
  const completed = completeRun(changed, second, { _analysis_status: "partial", B1: [] });
  assert.equal(completed.runs.length, 2);
  assert.equal(completed.runs[0].extraction.blocks[0].components[0].value, 4220);
});

test("archive workspace persists resets, rejects stale saves and reports only completed snapshots", async (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-workspace-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  const original = JSON.stringify(extraction());
  fs.writeFileSync(file, original);
  const store = new WorkspaceStore(root);
  let workspace = store.load(file);
  const resistor = components(workspace)[0];
  workspace = store.save(file, workspace.revision, [{ id: resistor.id, key: "value", value: 4300 }]);
  assert.throws(() => store.save(file, 0, []), /版本|变化/);
  workspace = await store.analyze(file, workspace.revision, { mode: "strict" }, async () => ({ _analysis_status: "unavailable", _issues: [] }));
  const firstId = workspace.runs[0].id;
  workspace = store.save(file, workspace.revision, [{ id: resistor.id, key: "value", value: 4700 }]);
  const report = store.report(file, firstId);
  assert.match(report.content, /4300/);
  assert.doesNotMatch(report.content, /4700/);
  await assert.rejects(() => store.analyze(file, workspace.revision, { mode: "strict" }, async () => { throw new Error("engine failed"); }), /engine failed/);
  assert.equal(store.load(file).runs.length, 1);
  assert.equal(fs.readdirSync(directory).some(name => name.startsWith(".running-")), false);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.throws(() => store.load(path.join(root, "..", "extraction.json")));
});

test("component overrides resolve BOM conflicts and restore original not-fitted state", () => {
  const model = extraction();
  model.blocks[0].components[0].parameters = { fitted: false };
  const workspace = createWorkspace(model, { rows: [{ refs: ["R2"], properties: { value: 4300 },
    source: { reference: "BOM revision B" } }] });
  const resistor = components(workspace).find(component => component.ref === "R2");
  assert.equal(properties(workspace, resistor.id).find(property => property.key === "value").conflict, true);
  assert.equal(effectiveExtraction(workspace).blocks[0].components[0].value, null);
  let edited = editProperty(workspace, resistor.id, "value", 4400);
  edited = editProperty(edited, resistor.id, "fitted", true);
  assert.equal(effectiveExtraction(edited).blocks[0].components[0].parameters.fitted, true);
  const reset = editProperty(edited, resistor.id, "fitted", undefined);
  assert.equal(effectiveExtraction(reset).blocks[0].components[0].parameters.fitted, false);
  assert.equal(properties(workspace, resistor.id).find(property => property.key === "value").conflict, true,
    "Cached baseline data must not be changed by later edits");
});

test("verification cannot silently apply to subsequently changed parameter values", () => {
  let workspace = createWorkspace(extraction());
  const resistor = components(workspace)[0];
  workspace = editProperty(workspace, resistor.id, "value", 4300);
  workspace = editProperty(workspace, resistor.id, "reference", "validated component specification");
  workspace = editProperty(workspace, resistor.id, "verified", true);
  assert.equal(effectiveExtraction(workspace).blocks[0].components[0].parameter_sources.value.kind, "manual");
  const changed = editProperty(workspace, resistor.id, "value", 4700);
  assert.equal(properties(changed, resistor.id).find(property => property.key === "verified").value, false);
  assert.equal(effectiveExtraction(changed).blocks[0].components[0].parameter_sources.value.kind, "proposal");
});

test("component types use local subtype fields and unsupported specifications stay descriptive", () => {
  const workspace = createWorkspace(extraction());
  const amplifier = components(workspace).find(component => component.ref === "U5");
  const fields = properties(workspace, amplifier.id);
  assert.equal(fields.find(property => property.key === "kind").value, "opamp");
  assert.equal(fields.find(property => property.key === "offset_max_v").engine, false);
  const changed = editProperty(workspace, amplifier.id, "kind", "logic");
  assert.ok(properties(changed, amplifier.id).some(property => property.key === "vih_min_v"));
  assert.throws(() => editProperty(workspace, amplifier.id, "kind", "invented"), /type/);
});

test("only properties consumed by a supported block advertise a calculation binding", () => {
  const model = extraction();
  model.inventory.push({ ref: "R99", value: 1000 });
  const workspace = createWorkspace(model);
  const feedback = components(workspace).find(component => component.ref === "R2");
  const unmodeled = components(workspace).find(component => component.ref === "R99");
  assert.equal(properties(workspace, feedback.id).find(property => property.key === "tol").engine, true);
  assert.equal(properties(workspace, unmodeled.id).find(property => property.key === "tol").engine, false);
});

test("calculation panel keeps numerical and feasibility inputs but hides unrelated properties", () => {
  const model = extraction();
  model.inventory.push({ ref: "R99", value: 1000 }, { ref: "C99", value: 1e-6 });
  const workspace = createWorkspace(model);
  const resistor = components(workspace).find(device => device.ref === "R2");
  const fields = calculationProperties(workspace, resistor.id);
  assert.ok(fields.some(field => field.key === "value"));
  assert.ok(fields.some(field => field.key === "tol"));
  assert.ok(fields.some(field => field.key === "aging"));
  assert.ok(fields.some(field => field.key === "fitted"));
  assert.ok(fields.some(field => field.key === "reference"));
  assert.equal(fields.some(field => ["part_number", "package", "notes", "rated_power_w"].includes(field.key)), false);
  for (const ref of ["R99", "C99", "U5"]) {
    const device = components(workspace).find(device => device.ref === ref);
    assert.deepEqual(calculationProperties(workspace, device.id), []);
  }
  assert.equal(properties(workspace, components(workspace).find(device => device.ref === "R99").id)
    .find(field => field.key === "value").value, 1000, "Hiding fields must not erase the original data");
});

test("project conditions preserve separate evidence and never promote legacy text or assumptions", () => {
  const original = createWorkspace(extraction());
  assert.deepEqual(conditionSettings(original, { reference: "legacy shared note" }).conditionSources, {});
  const temperature = editCondition(original, "temperature", { tempMin: -20, tempMax: 70 },
    { kind: "manual", verified: true, reference: "engineer specified range" });
  const settings = conditionSettings(temperature, { tempMin: "-20", tempMax: "70", reference: "legacy shared note" });
  assert.equal(settings.conditionSources.temperature.verified, true);
  assert.equal(settings.conditionSources.load, undefined);
  assert.equal(settings.conditionSources.resistors, undefined);
  const assumed = editCondition(temperature, "load", { load: 0.02 }, { kind: "proposal", verified: true });
  assert.equal(assumed.conditions.load.source.verified, false);
  assert.equal(temperature.conditions.load, undefined);
  assert.deepEqual(original.conditions, {});
  assert.throws(() => editCondition(original, "temperature", { tempMin: 85, tempMax: -40 }, { kind: "manual" }), /温度/);
  assert.throws(() => editCondition(original, "temperature", { tempMin: -40 }, { kind: "manual" }), /温度/);
  assert.throws(() => editCondition(original, "load", { load: NaN }, { kind: "manual" }), /有限数值/);
  assert.throws(() => editCondition(original, "load", { load: 0.02 }, { kind: "project" }), /文档/);
  const run = beginRun(temperature, settings);
  const changed = editCondition(temperature, "temperature", { tempMin: 0, tempMax: 50 }, { kind: "manual", verified: true });
  assert.equal(run.conditions.temperature.values.tempMin, -20);
  assert.equal(changed.conditions.temperature.values.tempMin, 0);
});

test("condition checks list independent missing inputs and preserve network-name conflicts without inferring voltages", () => {
  const model = extraction();
  model.blocks[0].input_net = "+24V";
  model.external_inputs = [{ block_id: "B1", nominal: 6.3, tolerance: 0, reference: "24" }];
  const workspace = createWorkspace(model);
  const configuration = inputConfiguration(effectiveExtraction(workspace), "B1");
  assert.equal(configuration.mismatch, true);
  assert.equal(configuration.nominal, 6.3);
  assert.equal(configuration.source, null);
  const todos = conditionTodos(workspace, { mode: "strict", tempMin: "", tempMax: "", reference: "legacy" });
  assert.deepEqual(todos.map(todo => todo.type), ["temperature", "input"]);
  const source = { kind: "manual", reference: "engineer", verified: true, values: { nominal: 6.3, tolerance: 0 } };
  assert.equal(conditionConfirmed(source, { nominal: 6.3, tolerance: 0 }), true);
  assert.equal(conditionConfirmed(source, {}), false);
  assert.equal(conditionConfirmed({ ...source, confidence: "typical" }, { nominal: 6.3, tolerance: 0 }), false);
  assert.equal(conditionConfirmed(source, { nominal: 24, tolerance: 0 }), false);
  assert.equal(conditionConfirmed({ ...source, kind: "proposal" }, { nominal: 6.3, tolerance: 0 }), false);
  assert.equal(JSON.stringify(workspace.baseline), JSON.stringify(model));
});

test("archive condition saves isolate temperature, module load and supply evidence from original data", context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-conditions-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  fs.writeFileSync(file, JSON.stringify(extraction()));
  const store = new WorkspaceStore(root);
  const source = { kind: "manual", verified: true };
  const next = store.save(file, 0, [], { conditions: { temperature: { values: { tempMin: -40, tempMax: 85 }, source } },
    inputs: { B1: { nominal: 6.3, tolerance: 0, reference: "24" } }, loads: { B1: { value: 0.05, source } } });
  const effective = effectiveExtraction(next);
  assert.equal(effective.external_inputs[0].nominal, 6.3, "Legacy user values must not be silently corrected");
  assert.equal(effective.external_inputs[0].source, undefined, "Legacy source text is not structured confirmation");
  assert.equal(effective.blocks[0].load_current_a, 0.05);
  assert.equal(effective.blocks[0].parameter_sources.load_current_a.kind, "manual");
  assert.equal(next.conditions.load, undefined, "A module load does not define the global load rule");
  assert.equal(next.baseline.blocks[0].load_current_a, undefined);
  assert.throws(() => store.save(file, next.revision, [], { loads: { B1: { value: -1, source } } }), /负载/);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).blocks[0].load_current_a, undefined);
  const shared = store.save(file, next.revision, [], { loads: { B1: null }, conditions: { load: { values: { load: 0.02 }, source } } });
  assert.equal(effectiveExtraction(shared).blocks[0].load_current_a, null);
  assert.equal(effectiveExtraction(shared).blocks[0].parameter_sources.load_current_a, undefined);
  assert.equal(shared.conditions.load.values.load, 0.02);
  assert.equal(next.loadChoices.B1.value, 0.05, "Choosing the common rule cannot rewrite an older workspace object");
});

test("switching a confirmed supply source removes only that module's external input without changing the baseline", context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-supply-choice-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  const model = extraction();
  model.blocks.push({ id: "B2", topology: "ldo_fixed", input_net: "VIN2", output_net: "UPSTREAM", components: [], test_points: [] });
  model.connections = [{ id: "C1", status: "pending", from: { block_id: "B2", net: "UPSTREAM" }, to: { block_id: "B1" } }];
  model.external_inputs = [{ block_id: "B1", nominal: 6.3, tolerance: 0, reference: "legacy" },
    { block_id: "B2", nominal: 24, tolerance: 0.1, reference: "upstream supply" }];
  fs.writeFileSync(file, JSON.stringify(model));
  const store = new WorkspaceStore(root);
  const next = store.save(file, 0, [], { connections: { C1: "confirmed" }, inputs: { B1: null } });
  const effective = effectiveExtraction(next);
  assert.equal(effective.external_inputs.length, 1);
  assert.equal(effective.external_inputs[0].block_id, "B2");
  assert.equal(inputConfiguration(effective, "B1").upstream, "B2");
  assert.equal(next.baseline.external_inputs.length, 2);
  assert.equal(next.baseline.connections[0].status, "pending");
});

test("diagnostic scopes distinguish project conditions, supply inputs and component evidence in old and new rounds", () => {
  assert.equal(issueScope({ code: "missing_project_conditions" }), "project");
  assert.equal(issueScope({ code: "unverified_parameters", reason: "分析温度工况缺少项目依据" }), "project");
  assert.equal(issueScope({ code: "unverified_parameters", reason: "模块 B1 的外部电源范围缺少原图、项目或验证依据" }), "input");
  assert.equal(issueScope({ code: "unverified_parameters", reason: "电阻 R2 的 tol 缺少有依据的参数" }), "component");
  assert.equal(issueScope({ code: "unverified_parameters", reason: "Unknown missing evidence" }), "component");
  assert.equal(issueScope({ code: "unverified_input" }), "input");
  assert.equal(issueScope({ code: "upstream_unavailable" }), "upstream");
  assert.equal(issueScope({ code: "unsupported_topology" }), "model");
  assert.equal(issueScope({ code: "unsupported_model" }), "model");
  assert.equal(issueScope({ code: "missing_parameters", reason: "拓扑缺少角色为 'regulator' 的器件" }), "model");
  assert.equal(issueScope({ code: "unverified_parameters", reason: "模块 B2 缺少有依据的负载电流，请补充模块依据或显式项目负载规则" }), "module");
  assert.equal(issueScope({ code: "missing_load" }), "module");
  assert.equal(issueScope({ code: "missing_parameters", scope: "model" }), "model");
});

test("parameter actions distinguish filling a value from verifying an existing value and support old saved issues", () => {
  const model = extraction();
  model.blocks[0].components[1].tcr_ppm = 100;
  const workspace = createWorkspace(model);
  const issue = { block_id: "B1", scope: "component", code: "unverified_parameters", component_ref: "R4", parameter_keys: ["tcr_ppm"],
    parameter_diagnostics: [{ key: "tcr_ppm", value: 100, state: "source_unverified", source: null,
      checks: [{ code: "source_missing", message: "未记录该数值的资料来源" }] }] };
  const original = JSON.stringify(workspace);
  const detail = parameterDiagnostics(workspace, issue)[0];
  assert.equal(detail.value, 100);
  assert.equal(detail.action, "source");
  assert.match(detail.summary, /R4.*温漂系数.*数值已填写.*来源待核实/);
  assert.doesNotMatch(detail.summary, /tcr_ppm|缺项|缺少数值/);
  assert.match(detail.action_label, /^核实/);
  const missing = parameterDiagnostics(workspace, { ...issue, code: "missing_parameters", parameter_diagnostics: [
    { key: "tcr_ppm", value: null, state: "value_missing", checks: [] }] })[0];
  assert.equal(missing.action, "value");
  assert.match(missing.action_label, /^补充/);
  const old = parameterDiagnostics(workspace, { block_id: "B1", code: "unverified_parameters",
    reason: "电阻 R4 的 tcr_ppm 缺少有依据的参数；不使用经验默认值" })[0];
  assert.equal(old.value, 100);
  assert.equal(old.action, "source");
  assert.equal(old.legacy, true);
  assert.equal(old.checks[0].code, "legacy_detail_missing");
  assert.deepEqual(parameterDiagnostics(workspace, { block_id: "B1", code: "not_fitted", component_ref: "R4", parameter_keys: ["fitted"] }), []);
  const unknownOldValue = parameterDiagnostics(workspace, { block_id: "B1", code: "unverified_parameters", component_ref: "R2", parameter_keys: ["tcr_ppm"] })[0];
  assert.match(unknownOldValue.summary, /旧轮次未记录/);
  assert.doesNotMatch(unknownOldValue.summary, /数值已填写|尚未填写/);
  assert.equal(JSON.stringify(workspace), original);
});

test("reviewing one existing value updates only its evidence and binds it to the diagnosed value, part and conditions", () => {
  const model = extraction(); model.blocks[0].components[1].tcr_ppm = 100;
  let workspace = createWorkspace(model);
  const run = beginRun(workspace, { mode: "strict" });
  workspace = completeRun(workspace, run, { B1: [], _issues: [{ block_id: "B1", component_ref: "R4", parameter_diagnostics: [
    { key: "tcr_ppm", value: 100, state: "source_unverified", checks: [{ code: "confirmation_missing" }],
      conditions: { temp_min: -40, temp_max: 85, load_a: null, input_min_v: null, input_max_v: null } },
  ] }] });
  const device = components(workspace).find(device => device.ref === "R4");
  const review = { run_id: run.id, device_id: device.id, key: "tcr_ppm", reference: "validated fixture datasheet p3", guaranteed: true };
  const original = JSON.stringify(workspace);
  const next = reviewParameter(workspace, review);
  const effective = effectiveExtraction(next).blocks[0].components;
  assert.equal(effective[1].tcr_ppm, 100);
  assert.equal(effective[1].parameter_sources.tcr_ppm.origin, "review");
  assert.equal(effective[1].parameter_sources.tcr_ppm.temp_min, -40);
  assert.deepEqual(effective[0].parameter_sources.tcr_ppm, effectiveExtraction(workspace).blocks[0].components[0].parameter_sources.tcr_ppm);
  assert.equal(JSON.stringify(workspace), original);
  assert.throws(() => reviewParameter(next, review), /变化/);
  assert.throws(() => reviewParameter(workspace, { ...review, guaranteed: false }), /保证/);
  const changed = editProperty(next, device.id, "tcr_ppm", 75);
  assert.notEqual(effectiveExtraction(changed).blocks[0].components[1].parameter_sources.tcr_ppm.origin, "review");
});

test("analysis tasks keep confirmed project values separate from system-owned datasheet gaps", () => {
  let workspace = createWorkspace(extraction());
  workspace = editCondition(workspace, "temperature", { tempMin: 1, tempMax: 10 }, { kind: "manual", verified: true });
  const run = { ...beginRun(workspace, { mode: "strict", tempMin: "1", tempMax: "10", load: "" }), results: { B1: [], _issues: [
    { block_id: "B1", scope: "component", code: "unverified_parameters", component_ref: "R4", parameter_keys: ["tcr_ppm"],
      parameter_diagnostics: [{ key: "tcr_ppm", value: 100, state: "source_inapplicable", checks: [
        { code: "confirmation_missing", message: "confirmation missing" },
        { code: "load_uncovered", message: "source does not cover load", actual: 2, documented: [0.5, 0.5], unit: "A" },
      ] }] },
  ] } };
  const original = JSON.stringify(workspace);
  const summary = analysisSummary(workspace, run, run.settings);
  assert.equal(summary.groups[0].owner, "system");
  assert.match(summary.groups[0].title, /资料不足/);
  assert.equal(summary.groups[0].checks.length, 1);
  assert.equal(summary.groups[0].checks[0].actual, 2);
  assert.equal(JSON.stringify(workspace), original);
});

test("module diagnostics group shared root causes and trace actual upstream identifiers without changing a round", () => {
  const model = { blocks: ["B3", "B2", "B1", "B4", "B5", "B6"].map(id => ({ id })) };
  const results = { B1: [], B2: [], B3: [], B4: [], B5: [], B6: [{ warnings: ["dropout"] }], _issues: [
    { block_id: "B1", scope: "project", code: "unverified_parameters", reason: "分析温度工况缺少项目依据" },
    { block_id: "B2", code: "upstream_unavailable", upstream_block_id: "B1", reason: "B1 unavailable" },
    { block_id: "B3", code: "upstream_unavailable", upstream_block_id: "B2", reason: "B2 unavailable" },
    { block_id: "B4", code: "unverified_parameters", reason: "分析温度工况缺少项目依据" },
    { block_id: "B5", code: "missing_parameters", component_ref: "U5", reason: "device specification missing" },
  ] };
  const original = JSON.stringify([model, results]);
  const diagnosis = moduleDiagnostics(model, results);
  assert.equal(diagnosis.groups.length, 2);
  const project = diagnosis.groups.find(group => group.scope === "project");
  assert.deepEqual(new Set(project.affected_block_ids), new Set(["B1", "B2", "B3", "B4"]));
  assert.deepEqual(new Set(project.root_block_ids), new Set(["B1", "B4"]));
  assert.deepEqual(diagnosis.byBlock.B3.chain, ["B1", "B2", "B3"]);
  assert.equal(diagnosis.byBlock.B3.root_block_id, "B1");
  assert.equal(diagnosis.byBlock.B3.root_resolved, true);
  assert.equal(diagnosis.byBlock.B3.status, "blocked");
  assert.equal(diagnosis.byBlock.B6.status, "risk");
  assert.equal(diagnosis.byBlock.B1.status, "unavailable");
  assert.equal(JSON.stringify([model, results]), original);
  const next = moduleDiagnostics(model, { B1: [], B2: [], B3: [], B4: [], B5: [], B6: [] });
  assert.equal(next.groups.length, 0);
  assert.equal(next.byBlock.B3.status, "ready");
  assert.equal(diagnosis.byBlock.B3.status, "blocked", "Later rounds cannot rewrite historical diagnoses");
});

test("unresolved or cyclic upstream metadata remains bounded and is not reported as a verified root", () => {
  const model = { blocks: [{ id: "B1" }, { id: "B2" }] };
  const missing = moduleDiagnostics(model, { _issues: [{ block_id: "B1", code: "upstream_unavailable", upstream_block_id: "UNKNOWN" }] });
  assert.equal(missing.byBlock.B1.root_resolved, false);
  const cyclic = moduleDiagnostics(model, { _issues: [
    { block_id: "B1", code: "upstream_unavailable", upstream_block_id: "B2" },
    { block_id: "B2", code: "upstream_unavailable", upstream_block_id: "B1" },
  ] });
  assert.equal(cyclic.byBlock.B1.root_resolved, false);
  assert.deepEqual(cyclic.byBlock.B1.chain, ["B2", "B1"]);
});

test("round differences separate parameter edits from unavailable or changed results", () => {
  const model = extraction();
  model.blocks[0].test_points = [{ id: "TP1", net: "OUT", source_id: "S1", bbox: [20, 20, 10, 10] }];
  model.inventory.push({ ref: "R99", value: 1000, source_id: "S1", bbox: [50, 50, 10, 10] });
  let workspace = createWorkspace(model);
  const unavailable = { _analysis_status: "unavailable", _issues: [{ block_id: "B1", code: "missing_input", reason: "Input range missing" }], B1: [] };
  const first = { ...beginRun(workspace, { mode: "strict" }), results: unavailable };
  const feedback = components(workspace).find(component => component.ref === "R2");
  workspace = editProperty(workspace, feedback.id, "value", 4990);
  const second = { ...beginRun(workspace, { mode: "strict" }), results: unavailable };
  const changes = compareRuns(workspace, first, second);
  assert.equal(changes.parameters.length, 1);
  assert.equal(changes.parameters[0].ref, "R2");
  assert.deepEqual(changes.parameters[0].fields.find(field => field.key === "value"),
    { key: "value", label: "阻值", unit: "ohm", before: 4220, after: 4990, engine: true });
  assert.equal(changes.results.length, 0, "The same missing result is not a changed voltage");
  const third = { ...beginRun(workspace, { mode: "strict" }), results: { _issues: [], B1: [
    { tp_id: "TP1", nominal: 5, eva_min: 4.9, eva_max: 5.1, rss_min: 4.95, rss_max: 5.05, warnings: [] },
  ] } };
  const calculated = compareRuns(workspace, second, third);
  assert.equal(calculated.parameters.length, 0);
  assert.equal(calculated.results.length, 1);
  assert.equal(calculated.results[0].tp_id, "TP1");
  assert.equal(calculated.results[0].before, null);
  assert.equal(calculated.results[0].after.eva_min, 4.9);
  const original = JSON.stringify(first);
  const unmodeled = components(workspace).find(component => component.ref === "R99");
  workspace = editProperty(workspace, unmodeled.id, "value", 2000);
  const fourth = { ...beginRun(workspace, { mode: "strict" }), results: third.results };
  assert.equal(compareRuns(workspace, third, fourth).parameters[0].fields.find(field => field.key === "value").engine, false);
  assert.equal(JSON.stringify(first), original, "Computing differences must not modify immutable runs");
});