const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WorkspaceStore, renderAssessmentReport } = require("../workspace-store");
const { createWorkspace, components, properties, editProperty, effectiveExtraction,
  drawingDevices, drawingTestPoints, testPointFlow, assessmentIssueIndex,
  beginRun, completeRun, compareRuns, calculationProperties, issueScope, moduleDiagnostics,
  editCondition, conditionSettings, conditionConfirmed, inputConfiguration, supplyFlow, conditionTodos, parameterDiagnostics,
  reviewParameter, analysisSummary, nextStep, sameSettings, assessmentSummary, assessmentSnapshots, assessmentRevision,
  projectSupply, supplyInputAnchor, blockingProjectConditions } = require("../component-workspace");

function extraction() {
  return { source_image: "board", blocks: [{ id: "B1", topology: "buck_adj", source_id: "S1",
    components: [{ ref: "R2", value: 4220, role: "fb_top" },
      { ref: "R4", value: 1000, role: "fb_bottom" },
      { ref: "U5A", part: "LMC660", locations: [{ source_id: "S2", bbox: [1, 2, 3, 4] }] }],
    test_points: [] }], inventory: [{ ref: "U5B", part: "LMC660", source_id: "S2" }] };
}

test("first pass copies known values into a marked scenario without changing actual inputs or guessing loads", () => {
  const model = extraction();
  model.blocks[0].input_net = "24V";
  model.blocks.push({ id: "B2", topology: "ldo_fixed", source_id: "S1", input_net: "VIN_UNKNOWN", output_net: "OUT2", components: [] },
    { id: "B3", topology: "ldo_fixed", source_id: "S1", input_net: "5V", output_net: "OUT3", components: [] });
  model.connections = [{ id: "pending", status: "pending", from: { block_id: "B1" }, to: { block_id: "B3" } }];
  const workspace = createWorkspace(model);
  const original = JSON.stringify(workspace);
  const settings = conditionSettings(workspace, { mode: "automatic" });
  const run = beginRun(workspace, settings);
  assert.deepEqual(run.trial.inputs.map(input => input.block_id), ["B1"]);
  assert.equal(run.extraction.external_inputs[0].source.verified, false);
  assert.equal(run.extraction.external_inputs[0].nominal, 24);
  assert.equal(run.settings.tempMax, "");
  assert.equal(run.settings.load, "");
  assert.equal(JSON.stringify(workspace), original);
  assert.equal(beginRun(workspace, { ...settings, mode: "strict" }).trial, undefined);
  const actual = editCondition(workspace, "temperature", { tempMin: 6, tempMax: 20 },
    { kind: "project", verified: true, reference: "Fixture project temperature" });
  const withActual = beginRun(actual, conditionSettings(actual, { mode: "automatic", tempMin: 6, tempMax: 20 }));
  assert.equal(withActual.trial.temperature, undefined, "A user-recorded range must not be replaced by a trial");
  assert.equal(withActual.settings.tempMin, "6");
});

test("an observed upstream path does not turn a named rail into an independent trial input", () => {
  const model = extraction();
  model.blocks[0].input_net = "24V";
  model.blocks.push({ id: "B2", topology: "ldo_fixed", input_net: "5V", output_net: "OUT2", components: [] });
  model.drawing_structure = { stages: [{ id: "OBS", status: "unsupported_topology" }],
    connections: [{ from: "OBS", to: "B1", status: "observed" }] };
  const prepare = () => {
    const workspace = createWorkspace(model);
    return beginRun(workspace, conditionSettings(workspace, { mode: "automatic" }));
  };
  assert.deepEqual(prepare().trial.inputs.map(input => input.block_id), ["B2"]);
  const values = { nominal: 24, tolerance: 0.1 };
  const boundary = { block_id: "B1", ...values, reference: "Fixture project input measurement",
    source: { kind: "project", verified: true, reference: "Fixture project input measurement", values } };
  model.external_inputs = [boundary];
  assert.deepEqual(prepare().extraction.external_inputs.find(input => input.block_id === "B1"), boundary,
    "An independently verified boundary can still be used to calculate a partial schematic");
});

test("a shared project inlet supplies only direct modeled branches and freezes its range and proof", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-project-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "extraction.json");
  const inlet = { id: "J1-entry", ref: "J1", source_id: "S1", pin: "1", return_pin: "2",
    net: "VBAT", reference_net: "GND_IN", bbox: [5, 5, 12, 12], evidence: "Fixture connector evidence", target_ids: ["B1", "B2", "EMI", "B4"] };
  const block = (id, input_net, source_id = "S1") => ({
    id, name: id, topology: "ldo_fixed", source_id, input_net, output_net: id + "-OUT", components: [], test_points: [],
  });
  const model = { blocks: [block("B1", "VBAT"), block("B2", "VBAT"), block("B3", "FILTERED"), block("B4", "VBAT", "S2"),
    block("B5", "24V")], power_entries: [inlet], external_inputs: [],
  drawing_structure: { stages: [{ id: "EMI", source_id: "S1", name: "输入滤波", input_net: "VBAT", output_net: "FILTERED", status: "unsupported_topology" }],
    connections: [{ from: "EMI", to: "B3", status: "observed" }] } };
  fs.writeFileSync(file, JSON.stringify(model));
  const store = new WorkspaceStore(root);
  const before = store.open(file).workspace;
  const settings = { mode: "automatic" };
  const beforeRun = beginRun(before, conditionSettings(before, settings));
  assert.deepEqual(blockingProjectConditions(beforeRun), [], "Preparation does not request values before analysis");
  const missingResults = { _issues: ["B1", "B2", "B3", "B4", "B5"].map(block_id =>
    ({ block_id, code: "missing_input", scope: "input", severity: "unassessed" })) };
  assert.deepEqual(blockingProjectConditions({ ...beforeRun, results: missingResults }).map(task => [task.key, task.block_ids]),
    [["power.J1-entry", ["B1", "B2"]]], "Only the proven inlet of direct calculable branches needs its actual range once");
  assert.deepEqual(conditionTodos(before, settings).filter(item => item.scope === "input").map(item => [item.type, item.block_ids]),
    [["powerEntry", ["B1", "B2"]]]);
  assert.deepEqual(beginRun(before, conditionSettings(before, settings)).extraction.external_inputs, [],
    "Neither the confirmed inlet nor an unknown voltage-like rail may be guessed");
  const save = (revision, input) => store.save(file, revision, [], { powerEntries: { [inlet.id]: input } });
  assert.throws(() => save(0, { min_v: 0, max_v: 16, reference: "Fixture supply specification" }), /上下限/);
  assert.throws(() => save(0, { min_v: 12, max_v: 16 }), /项目依据/);
  assert.throws(() => store.save(file, 0, [], { powerEntries: { unknown: { min_v: 12, max_v: 16, reference: "Incorrect" } } }), /入口未确认/);
  const recorded = { min_v: 12, max_v: 16, reference: "Fixture supply specification" };
  const saved = save(0, recorded);
  assert.equal(saved.revision, 1);
  assert.equal(save(1, recorded).revision, 1, "An unchanged entry does not invalidate the current assessment");
  const snapshot = beginRun(saved, conditionSettings(saved, settings));
  const numeric = snapshot.extraction.external_inputs;
  assert.deepEqual(numeric.map(input => input.block_id), ["B1", "B2"]);
  for (const { nominal, tolerance, source } of numeric) {
    assert.equal(source.power_entry_id, inlet.id);
    assert.equal(conditionConfirmed(source, { nominal, tolerance }), true);
  }
  assert.equal(projectSupply(snapshot.extraction).trace("B3").modelBlocker.id, "EMI");
  const results = { _analysis_status: "partial", B1: [], _issues: [
    { block_id: "B3", code: "missing_input", scope: "input", reason: "Fixture unmodeled upstream" },
  ] };
  const summary = assessmentSummary({ ...snapshot, results });
  assert.equal(summary.unassessed[0].title, "前级缺计算模型");
  assert.equal(summary.unassessed[0].power_entry_id, inlet.id);
  assert.match(renderAssessmentReport({ ...snapshot, results }).content, /J1.*12～16 V.*Fixture supply specification/);
  const cleared = save(1, null);
  assert.deepEqual(effectiveExtraction(cleared).external_inputs, []);
  const after = { ...beginRun(cleared, conditionSettings(cleared, settings)), results };
  assert.equal(snapshot.extraction.power_entries[0].range.min_v, 12);
  const compare = compareRuns(cleared, { ...snapshot, results }, after);
  assert.ok(compare.settings.some(change => /J1 供电范围/.test(change.label) && change.after === null));
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(model));
});

test("previous manual inlet records remain usable and revocable without introducing manually transcribed wiring", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-manual-entry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "extraction.json");
  const site = { source_id: "S1", board_id: "A" };
  const stage = (id, input_net, output_net, x, extra = {}) => ({ id, name: id, ...site, input_net, output_net,
    status: "unsupported_topology", anchors: [{ kind: "input", net: input_net, bbox: [x, 20, 10, 10] }], ...extra });
  const connector = (ref, x, extra = {}) => ({ ref, ...site, bbox: [x, 0, 10, 10], drawing_kind: "connector", ...extra });
  const block = (id, input_net, output_net) => ({ id, name: id, ...site, input_net, output_net,
    topology: "ldo_fixed", components: [{ ref: `U${id}`, role: "regulator" }], test_points: [] });
  const model = { sources: [{ id: "S1", width: 200, height: 100 }, { id: "S2", width: 200, height: 100 }],
    blocks: [block("1", "FILTERED", "REGULATED"), block("2", "24V", "OTHER")],
    inventory: [connector("J1", 0), connector("J8", 20), connector("J9", 30, { board_id: "B" }),
      connector("J10", 40, { source_id: "S2" }), connector("J11", 55, { functional_areas: ["output"] })],
    drawing_structure: { stages: [
      stage("EMI", "VBAT_IN", "FILTERED", 60), stage("SWITCH", "VBAT_IN", "MON", 75),
      stage("AMBIG", "VBAT_IN", "AMBIG-OUT", 90), stage("ISOLATED", "VBAT_IN", "ISO", 100, { board_id: "B" }),
      stage("NO_EVIDENCE", "VBAT_IN", "OTHER-OUT", 110, { anchors: [] }),
    ], connections: [{ from: "EMI", to: "1", status: "observed" }, { from: "EMI", to: "AMBIG", status: "pending" }] } };
  fs.writeFileSync(file, JSON.stringify(model));
  const store = new WorkspaceStore(root);
  assert.deepEqual(supplyInputAnchor(model, model.drawing_structure.stages[0]), { source_id: "S1", bbox: [60, 20, 10, 10] });
  assert.equal(supplyInputAnchor(model, model.drawing_structure.stages.at(-1)), null);
  assert.throws(() => store.save(file, 0, [], { powerEntryBinding: {} }), /不再接收手填接线/);
  const id = "manual-supply-legacy";
  const workspace = store.open(file).workspace;
  workspace.manualPowerEntries = { [id]: { id, ...connector("J1", 0), pin: "3/4", return_pin: "1/2", net: "VBAT_IN", reference_net: "GND_IN",
    evidence: "Previously confirmed fixture", target_ids: ["EMI", "SWITCH"], manual_evidence: { EMI: "Previously confirmed fixture", SWITCH: "Fixture fan-out evidence" } } };
  fs.writeFileSync(path.join(root, "workspace.json"), JSON.stringify(workspace));
  const saved = store.save(file, 0, [], { powerEntries: { [id]: { min_v: 12, max_v: 16, reference: "Fixture actual supply" } } });
  const numeric = effectiveExtraction(saved);
  assert.equal(numeric.power_entries.length, 1, "The same inlet still stores one range");
  assert.deepEqual(numeric.power_entries[0].target_ids, ["EMI", "SWITCH"]);
  assert.equal(numeric.power_entries[0].manual_evidence.SWITCH, "Fixture fan-out evidence");
  assert.deepEqual(numeric.external_inputs || [], [], "The structural filter does not pass its inlet voltage to the modeled regulator");
  assert.equal(projectSupply(numeric).trace("1").modelBlocker.id, "EMI");
  const run = beginRun(saved, conditionSettings(saved, { mode: "automatic" }));
  assert.deepEqual(run.trial.inputs.map(input => input.block_id), ["2"], "An unrelated inlet record does not change older trial inputs");
  const revoked = store.save(file, saved.revision, [], { removePowerEntryBinding: id });
  assert.equal(projectSupply(effectiveExtraction(revoked)).entries.length, 0);
  assert.equal(run.extraction.power_entries[0].range.min_v, 12, "Removing a draft binding does not rewrite a frozen run");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(model));
});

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

test("the drawing catalog keeps functional groups and BOM-only entries separate without changing model types", () => {
  const model = extraction();
  model.blocks[0].components.push({ ref: "U9", part: "FIXTURE", role: "regulator", bbox: [10, 10, 20, 20] });
  model.inventory.push(
    { ref: "U9", source_id: "S1", drawing_kind: "ic", functional_areas: ["conversion"], bbox: [10, 10, 20, 20] },
    { ref: "U5A", board_id: "other", drawing_kind: "opamp", functional_areas: ["control"] },
    { ref: "TP7", role: "testpoint", bbox: [3, 4, 5, 6] },
  );
  const workspace = createWorkspace(model, { rows: [{ refs: ["J99"] }] });
  const catalog = drawingDevices(model, workspace.bom);
  assert.equal(catalog.filter(device => device.ref === "U5").length, 2);
  assert.equal(catalog.find(device => device.ref === "U9").kind, "集成电路");
  assert.deepEqual(catalog.find(device => device.ref === "R2").areas, ["feedback"]);
  assert.equal(catalog.find(device => device.ref === "J99").bomOnly, true);
  assert.ok(!catalog.some(device => device.ref === "TP7"));
  const evaluated = effectiveExtraction(workspace).blocks[0].components.find(device => device.ref === "U9");
  assert.equal(evaluated.parameters.device_kind, "buck_adj", "Display-only categories cannot replace the calculation topology");
});

test("physical test points are not duplicated or attached to another page's same-named voltage result", () => {
  const model = extraction();
  model.sources = [{ id: "S1" }, { id: "S2" }];
  model.blocks[0].test_points = [{ id: "TP7", net: "OUT", bbox: [3, 4, 5, 6] }];
  model.test_points = [
    { id: "TP7", source_id: "S1", net: "OUT", reference_net: "GND_ISO", bbox: [3, 4, 5, 6] },
    { id: "TP7", source_id: "S2", net: "CTRL", bbox: [3, 4, 5, 6] },
    { id: "__output__", source_id: "S2", net: "OUT", bbox: [8, 4, 5, 6] },
  ];
  const original = JSON.stringify(model);
  const [bound, independent] = drawingTestPoints(model);
  assert.equal(drawingTestPoints(model).length, 2);
  assert.equal(bound.resultKey, "B1:TP7");
  assert.equal(bound.reference_net, "GND_ISO");
  assert.equal(independent.source_id, "S2");
  assert.equal(independent.resultKey, "");
  assert.equal(JSON.stringify(model), original);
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
  workspace = await store.analyze(file, workspace.revision, { mode: "strict" }, async () => ({
    _analysis_status: "partial", _issues: [], B1: [{ tp_id: "TP1", nominal: 5 }],
  }));
  const firstId = workspace.runs[0].id;
  workspace = store.save(file, workspace.revision, [{ id: resistor.id, key: "value", value: 4700 }]);
  const report = store.report(file, firstId);
  assert.match(report.content, /4300/);
  assert.doesNotMatch(report.content, /4700/);
  assert.equal(report.path, null);
  assert.equal(fs.existsSync(path.join(directory, "reports")), false, "Report preview must not create files");
  await assert.rejects(() => store.analyze(file, workspace.revision, { mode: "strict" }, async () => { throw new Error("engine failed"); }), /engine failed/);
  assert.equal(store.load(file).runs.length, 1);
  assert.equal(fs.readdirSync(directory).some(name => name.startsWith(".running-")), false);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.throws(() => store.load(path.join(root, "..", "extraction.json")));
});

test("engine checks without TP values are retained alongside numerical rounds", async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-readiness-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  const original = JSON.stringify(extraction());
  fs.writeFileSync(file, original);
  const store = new WorkspaceStore(root);
  const issue = { block_id: "B1", scope: "project", code: "unverified_parameters",
    reason: "分析温度范围及其来源尚未确认" };
  const checked = await store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", _issues: [issue], B1: [],
  }));
  assert.equal(checked.runs.length, 0);
  assert.equal(checked.check.kind, "check");
  assert.equal(checked.check.number, undefined);
  assert.deepEqual(checked.check.results._issues, [issue]);
  assert.equal(checked.check.revision, 0);
  assert.equal(store.load(file).check.id, checked.check.id);
  assert.equal(store.report(file, checked.check.id).path, null, "Reading an unsent check produces only an in-memory preview");
  const { history_order, ...legacyCheck } = checked.check;
  fs.writeFileSync(path.join(directory, "workspace.json"), JSON.stringify({ ...checked, check: legacyCheck }));
  const legacyReport = path.join(directory, "reports", "current-assessment.md");
  fs.mkdirSync(path.dirname(legacyReport));
  fs.writeFileSync(legacyReport, renderAssessmentReport(legacyCheck).content);

  const partial = { _analysis_status: "partial", _issues: [issue],
    B1: [], B2: [{ tp_id: "TP2", nominal: 3.3, eva_min: 3.2, eva_max: 3.4 }] };
  const calculated = await store.analyze(file, 0, { mode: "strict" }, async () => partial);
  assert.equal(calculated.runs.length, 1, "A partially calculable board must not be blocked by another branch");
  assert.equal(calculated.runs[0].number, 1);
  assert.equal(calculated.check, undefined);
  assert.deepEqual(assessmentSnapshots(calculated).map(record => record.id), [checked.check.id, calculated.runs[0].id]);
  assert.equal(store.report(file, checked.check.id).path, legacyReport, "The previously saved check and report remain accessible");
  assert.match(store.report(file, checked.check.id).content, /分析温度范围及其来源尚未确认/);
  const saved = JSON.stringify(calculated.runs);
  const checkedAgain = await store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", _issues: [issue], B1: [],
  }));
  assert.equal(JSON.stringify(checkedAgain.runs), saved, "A later check must preserve previously computed history");
  const checkId = checkedAgain.check.id;
  const repeated = await store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", _issues: [issue], B1: [],
  }));
  assert.deepEqual(assessmentSnapshots(repeated).map(record => record.id), [checked.check.id, calculated.runs[0].id, checkId],
    "Repeating the same inputs and diagnostics must reuse the last record");
  await assert.rejects(() => store.analyze(file, 0, { mode: "strict" }, async () => partial, {
    isActive: () => false,
  }), /已取消/);
  await assert.rejects(() => store.analyze(file, 0, { mode: "strict" }, async () => {
    throw new Error("validation engine failure");
  }), /validation engine failure/);
  assert.equal(store.load(file).check.id, checkId);
  assert.deepEqual(assessmentSnapshots(store.load(file)), assessmentSnapshots(repeated));
  assert.equal(JSON.stringify(store.load(file).runs), saved);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.readdirSync(directory).some(name => name.startsWith(".running-")), false);
});

test("automatic evaluation saves only its final diagnostic and preserves prior reports", async context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-assessment-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "abcdef123456");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  const original = JSON.stringify(extraction());
  fs.writeFileSync(file, original);
  const store = new WorkspaceStore(root);
  const risk = { block_id: "B1", code: "output_current_rating_exceeded", severity: "risk",
    reason: "Synthetic fixture actual load 2 A exceeds rated 0.5 A", parameter_diagnostics: [{
      key: "iout_max_a", source: { reference: "Synthetic fixture rating p1" },
      checks: [{ code: "load_exceeds_rating", actual: 2, documented: 0.5, unit: "A" }],
    }] };
  const missing = { block_id: "B2", code: "unsupported_model", reason: "Synthetic model not supported" };
  const intermediate = await store.analyze(file, 0, { mode: "automatic", load: "2" }, async () => ({
    _analysis_status: "complete", B1: [{ tp_id: "TP1", nominal: 5 }], _issues: [],
  }), { stage: true });
  assert.deepEqual(assessmentSnapshots(store.load(file)), []);
  assert.throws(() => store.report(file, intermediate.id), /请选择已保存的评估结果/);
  const checked = await store.analyze(file, 0, { mode: "automatic", load: "2" }, async () => ({
    _analysis_status: "unavailable", _issues: [risk, missing], B1: [], B2: [],
  }), { stage: true });
  assert.equal(store.pendingAssessment(file, intermediate.id), null);
  assert.deepEqual(assessmentSnapshots(store.load(file)), []);
  const delivered = store.deliver(file, checked.id);
  assert.equal(delivered.summary.supported.length, 0);
  assert.equal(delivered.summary.reference.length, 0);
  assert.equal(delivered.summary.risks.length, 1);
  assert.equal(delivered.summary.unassessed.length, 1);
  assert.match(delivered.content, /实际负载 2 A；器件额定输出 0.5 A/);
  assert.match(delivered.content, /Synthetic fixture rating p1/);
  assert.match(delivered.content, /共用负载：2 A/);
  assert.doesNotMatch(delivered.content, /"load":/);
  assert.equal(fs.readFileSync(delivered.path, "utf8"), delivered.content);
  assert.equal(store.load(file).runs.length, 0);
  assert.deepEqual(assessmentSnapshots(store.load(file)).map(record => record.id), [checked.id]);
  const revised = await store.analyze(file, 0, { mode: "automatic", load: "0.1" }, async () => ({
    _analysis_status: "unavailable", _issues: [missing], B1: [], B2: [],
  }), { stage: true });
  const next = store.deliver(file, revised.id);
  assert.notEqual(next.path, delivered.path);
  assert.deepEqual(assessmentSnapshots(store.load(file)).map(record => record.id), [checked.id, revised.id]);
  assert.equal(fs.readFileSync(delivered.path, "utf8"), delivered.content);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(store.report(file, checked.id), { path: delivered.path, content: delivered.content, number: undefined });
  assert.throws(() => store.deliver(file, "obsolete-snapshot"), /评估快照已变化/);

  const pending = await store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", _issues: [missing], B1: [],
  }), { stage: true });
  const resistor = components(next.workspace).find(device => device.ref === "R2");
  store.save(file, 0, [{ id: resistor.id, key: "value", value: 4300 }]);
  assert.throws(() => store.deliver(file, pending.id), /输入已变化/);
  assert.deepEqual(assessmentSnapshots(store.load(file)).map(record => record.id), [checked.id, revised.id]);
  const restored = store.save(file, 1, [{ id: resistor.id, key: "value", reset: true }]);
  const duplicate = await store.analyze(file, restored.revision, { mode: "automatic", load: "0.10" }, async () => ({
    _analysis_status: "unavailable", _issues: [missing], B1: [], B2: [],
  }));
  assert.deepEqual(assessmentSnapshots(duplicate), assessmentSnapshots(next.workspace));
  assert.equal(assessmentRevision(duplicate, duplicate.check), duplicate.revision, "Equivalent recomputation clears the pending revision without rewriting the original snapshot");
});

test("assessment summaries keep reference assumptions and concrete unavailable conditions separate", () => {
  const snapshot = { settings: { mode: "automatic" }, extraction: extraction(), results: {
    B1: [{ tp_id: "TP1", quality: "supported", eva_min: 4.9, eva_max: 5.1 }],
    B2: [{ tp_id: "TP2", quality: "reference", eva_min: 3.2, eva_max: 3.4,
      assumptions: ["Synthetic cited test point, not a full-envelope guarantee"] }],
    _issues: [{ block_id: "B3", severity: "risk", reason: "Synthetic rated limit exceeded" },
      { block_id: "B4", reason: "Source does not cover actual operating conditions",
        parameter_diagnostics: [{ checks: [{ code: "load_uncovered", actual: 2, documented: [0.5, 0.5], unit: "A" }] }] },
      { block_id: "B5", reason: "Wrong device", parameter_diagnostics: [{ checks: [
        { code: "part_mismatch", actual: "ACTUAL-PART", documented: "OTHER-PART" },
      ] }] }],
  } };
  const original = JSON.stringify(snapshot);
  const summary = assessmentSummary(snapshot);
  assert.deepEqual(summary.supported.map(point => point.tp_id), ["TP1"]);
  assert.deepEqual(summary.reference.map(point => point.tp_id), ["TP2"]);
  assert.deepEqual(summary.reference[0].assumptions, snapshot.results.B2[0].assumptions);
  assert.equal(summary.risks.length, 1);
  assert.match(summary.unassessed[0].explanation, /负载 2 A；该参数资料条件 0.5 A/);
  assert.match(summary.unassessed[1].explanation, /当前型号 ACTUAL-PART，资料对应 OTHER-PART/);
  assert.equal(JSON.stringify(snapshot), original);
  const exploratory = assessmentSummary({ ...snapshot, settings: { mode: "exploratory" } });
  assert.equal(exploratory.supported.length, 0);
  assert.equal(exploratory.reference.length, 2);
});

test("engineering reports lead with actionable risks and keep technical provenance in a collapsed appendix", () => {
  const model = { source_image: "synthetic-report", blocks: [
    { id: "PWR_INTERNAL_5V", name: "Synthetic supply", output_net: "+5V",
      topology: "ldo_fixed", components: [{ ref: "U8", role: "regulator", part: "SYNTHETIC-LDO" }] },
    { id: "OK", output_net: "+3.3V", components: [] },
    { id: "WAITING", output_net: "-5V", components: [] },
  ] };
  const snapshot = { number: 2, revision: 7, extraction: model, settings: {
    mode: "strict", tempMin: "-40", tempMax: "85", load: "", conditionSources: {
      temperature: { reference: "Internal fixture condition record" },
    },
  }, results: { OK: [{ tp_id: "TP1", net: "+3.3V", nominal: 3.3, eva_min: 3.2, eva_max: 3.4 }],
    _issues: [{ block_id: "PWR_INTERNAL_5V", component_ref: "U8", severity: "risk",
      code: "output_current_rating_exceeded", reason: "Synthetic rated limit exceeded",
      parameter_diagnostics: [{ key: "iout_max_a", source: {
        reference: "https://manufacturer.example/fixture.pdf", quote: "Synthetic explicit rating",
      }, checks: [{ code: "load_exceeds_rating", actual: 2, documented: 0.5, unit: "A" }] }] },
      { block_id: "WAITING", code: "upstream_unavailable", scope: "upstream", upstream_block_id: "PWR_INTERNAL_5V" }],
  } };
  const saved = JSON.stringify(snapshot);
  const report = renderAssessmentReport(snapshot);
  const body = report.content.split("<details>")[0];
  assert.ok(body.indexOf("优先处理的问题") < body.indexOf("电压计算结果"));
  for (const phrase of ["+5V 支路", "U8", "2 A", "0.5 A", "可能限流或掉压", "重新选型", "最坏情况电压范围", "3.2～3.4 V"]) {
    assert.ok(body.includes(phrase), phrase);
  }
  assert.doesNotMatch(body, /conditionSources|parameter_sources|https:|PWR_INTERNAL|免责声明|iout_max_a/);
  assert.equal((report.content.match(/^# /gm) || []).length, 1, "The raw report must not be concatenated onto the engineering summary");
  assert.match(report.content, /<summary>附录/);
  assert.match(report.content.split("<details>")[1], /https:\/\/manufacturer.example\/fixture.pdf/);
  assert.equal(report.summary.risks.length, 1);
  assert.equal(report.summary.unassessed.length, 1);
  assert.equal(JSON.stringify(snapshot), saved);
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

test("saving identical numeric values preserves evidence, version and explicit Reset intent", () => {
  let workspace = createWorkspace(extraction());
  const id = components(workspace).find(device => device.ref === "R2").id;
  for (const [key, value] of Object.entries({ tol: 0.01, reference: "verified resistor data", verified: true })) {
    workspace = editProperty(workspace, id, key, value);
  }
  const original = JSON.stringify(workspace);
  const same = editProperty(workspace, id, "tol", Number("0.010"));
  assert.equal(same.revision, workspace.revision);
  assert.equal(JSON.stringify(same), original);
  assert.equal(properties(same, id).find(field => field.key === "verified").value, true);
  const reset = editProperty(same, id, "tol", undefined);
  assert.ok(reset.revision > same.revision);
  assert.ok(reset.enrichment.reset_fields[id].includes("tol"));
  assert.equal(editProperty(reset, id, "tol", undefined).revision, reset.revision);
  const changed = editProperty(workspace, id, "tol", 0.02);
  const declined = editProperty(changed, id, "verified", false);
  const restored = editProperty(declined, id, "tol", 0.01);
  assert.equal(properties(restored, id).find(field => field.key === "verified").value, false,
    "Explicitly declining stale evidence must not revive an old proof when a value is restored");
});

test("unchanged project choices are not rewritten but changed evidence still invalidates analysis", context => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-noop-save-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  const model = extraction(); model.blocks[0].load_current_a = null;
  fs.writeFileSync(file, JSON.stringify(model));
  const store = new WorkspaceStore(root);
  const source = { kind: "manual", verified: true, reference: "fixture project evidence" };
  const choices = {
    conditions: { temperature: { values: { tempMin: -40, tempMax: 85 }, source },
      load: { values: { load: 0.02 }, source },
      resistors: { values: { rTol: 0.01, tcr: 100, aging: 0.001 }, source } },
    inputs: { B1: { nominal: 12, tolerance: 0.1, reference: "fixture supply", source } },
    loads: { B1: null },
  };
  const first = store.save(file, 0, [], choices);
  const workspaceFile = path.join(directory, "workspace.json");
  const contents = fs.readFileSync(workspaceFile, "utf8");
  fs.utimesSync(workspaceFile, 1000, 1000);
  const timestamp = fs.statSync(workspaceFile).mtimeMs;
  const same = store.save(file, first.revision, [], structuredClone(choices));
  assert.equal(same.revision, first.revision);
  assert.equal(fs.readFileSync(workspaceFile, "utf8"), contents);
  assert.equal(fs.statSync(workspaceFile).mtimeMs, timestamp, "A no-op must not even rewrite the archive workspace");
  const reordered = structuredClone(choices);
  reordered.conditions.temperature.values = { tempMax: 85, tempMin: -40 };
  assert.equal(store.save(file, same.revision, [], reordered).revision, same.revision);
  const changed = structuredClone(choices);
  changed.conditions.temperature.source.reference = "new fixture evidence";
  const reviewed = store.save(file, same.revision, [], changed);
  assert.ok(reviewed.revision > same.revision);
  assert.equal(reviewed.conditions.temperature.values.tempMin, -40);
  const assumed = store.save(file, reviewed.revision, [], {
    conditions: { load: { values: { load: 0.02 }, source: { ...source, kind: "proposal" } } },
  });
  assert.ok(assumed.revision > reviewed.revision);
  assert.equal(assumed.conditions.load.source.verified, false);
});

test("cosmetic numeric formatting does not mark equivalent run settings as changed", () => {
  const common = { mode: "strict", tempMin: "-40", tempMax: "85", load: "0.02", rTol: "0.01", tcr: "100", aging: "0.001" };
  assert.equal(sameSettings(common, { ...common, load: "0.0200", rTol: "1e-2" }), true);
  assert.equal(sameSettings(common, { ...common, load: "0.03" }), false);
  assert.equal(sameSettings(common, { ...common, conditionSources: { load: { verified: false } } }), false);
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

test("a local PDF with load-dependent coverage requires a real load even for exploratory analysis", () => {
  const model = extraction();
  model.blocks[0].topology = "ldo_fixed";
  model.blocks[0].components = [{ ref: "U1", role: "regulator", part: "FIXTURE-LDO",
    parameters: { dropout_max_v: 0.25 }, parameter_sources: {
      dropout_max_v: { origin: "local_pdf", load_min_a: 0, load_max_a: 0.1 },
    } }];
  let workspace = createWorkspace(model);
  assert.ok(conditionTodos(workspace, { mode: "exploratory" }).some(todo => todo.type === "moduleLoad"));
  workspace = editCondition(workspace, "load", { load: 0.02 }, { kind: "manual", verified: true });
  assert.ok(!conditionTodos(workspace, { mode: "exploratory", load: 0.02 }).some(todo => todo.type === "moduleLoad"));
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
  assert.match(detail.summary, /R4.*温漂系数.*数值已填写.*系统未取得保证依据/);
  assert.doesNotMatch(detail.summary, /tcr_ppm|缺项|缺少数值/);
  assert.match(detail.action_label, /^查看/);
  const missing = parameterDiagnostics(workspace, { ...issue, code: "missing_parameters", parameter_diagnostics: [
    { key: "tcr_ppm", value: null, state: "value_missing", checks: [] }] })[0];
  assert.equal(missing.action, "value");
  assert.match(missing.action_label, /^补充/);
  const pointOnly = parameterDiagnostics(workspace, { ...issue, scope: "test_point", test_points: ["TP2"] })[0];
  assert.equal(pointOnly.device_id, detail.device_id);
  assert.equal(pointOnly.key, "tcr_ppm");
  assert.deepEqual(parameterDiagnostics(workspace, { ...issue, scope: "test_point", component_ref: "" }), []);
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
  const target = components(workspace).find(device => device.ref === "R4").id;
  workspace.enrichment = { job: { status: "queued", groups: [{ query: { refs: ["R4"], missing: ["tcr_ppm"] } }],
    pending_groups: [{ targets: [target], missing: ["tol"] }] } };
  assert.equal(analysisSummary(workspace, run, run.settings).groups[0].searching, false,
    "A different-field retry must not be presented as working on this parameter");
  workspace.enrichment.job.pending_groups[0].missing = ["tcr_ppm"];
  assert.equal(analysisSummary(workspace, run, run.settings).groups[0].searching, true);
});

test("next-step guidance separates user decisions, research and genuinely computed results", () => {
  const source = values => ({ kind: "manual", verified: true, reference: "fixture project", values });
  let workspace = createWorkspace({ source_image: "readiness-board", blocks: [{
    id: "B1", topology: "ldo_fixed", input_net: "VIN", output_net: "OUT",
    components: [{ ref: "U1", role: "regulator", part: "FIXTURE-LDO" }], test_points: [{ id: "TP1", net: "OUT" }],
  }], external_inputs: [{ block_id: "B1", nominal: 12, tolerance: 0.1, reference: "fixture supply",
    source: source({ nominal: 12, tolerance: 0.1 }) }] });
  let settings = conditionSettings(workspace, { mode: "strict", tempMin: "", tempMax: "", load: "" });
  assert.equal(nextStep(workspace, null, settings).stage, "conditions");
  workspace = editCondition(workspace, "temperature", { tempMin: -40, tempMax: 85 },
    { kind: "manual", reference: "fixture temperature", verified: true });
  settings = conditionSettings(workspace, { mode: "strict", tempMin: "-40", tempMax: "85", load: "" });
  const issue = { block_id: "B1", code: "missing_parameters", scope: "component",
    component_ref: "U1", parameter_keys: ["acc_total"], reason: "missing guaranteed limits" };
  const check = { ...beginRun(workspace, settings), kind: "check", results: {
    _analysis_status: "unavailable", _issues: [issue], B1: [],
  } };
  workspace.check = check;
  assert.equal(nextStep(workspace, check, settings).stage, "sources");
  workspace.enrichment = { job: { status: "queued", total: 1, groups: [] } };
  const querying = nextStep(workspace, check, settings);
  assert.equal(querying.stage, "research");
  assert.match(querying.system, /正在查询.*1 组/);
  assert.equal(nextStep(workspace, check, settings, { researchState: "error" }).stage, "sources");
  assert.match(nextStep(workspace, check, settings, { researchState: "ended" }).system, /已结束/);
  workspace.enrichment.job = { status: "complete", groups: [] };
  workspace.revision++;
  const changed = nextStep(workspace, check, settings);
  assert.equal(changed.stage, "analysis");
  assert.match(changed.result, /尚未重新检查/);
  assert.equal(changed.calculated, 0);
  const run = { ...beginRun(workspace, settings), results: {
    _analysis_status: "complete", B1: [{ tp_id: "TP1", nominal: 5 }],
  } };
  assert.equal(nextStep(workspace, run, settings).action, "report");
  const historical = nextStep(workspace, run, settings, { historical: true });
  assert.equal(historical.stage, "history");
  assert.deepEqual(historical.user_tasks, []);
  assert.equal(nextStep(workspace, run, settings, { busy: true }).stage, "checking");
  const partial = { ...run, results: { ...run.results, _analysis_status: "partial", _issues: [{
    block_id: "B1", code: "unsupported_model", scope: "model", reason: "fixture model unavailable",
  }] } };
  assert.equal(nextStep(workspace, partial, settings).stage, "partial");
  assert.equal(nextStep(workspace, partial, settings).calculated, 1);
  const automatic = { phase: "delivered" };
  assert.equal(nextStep(workspace, partial, settings, { automatic }).stage, "delivered");
  workspace.revision++;
  assert.equal(nextStep(workspace, partial, settings, { automatic }).action, "automatic",
    "An old automatic delivery cannot be presented as the current conclusion after a saved edit");
});

test("current-check evidence can be reviewed without manufacturing a numbered round", () => {
  const model = extraction(); model.blocks[0].components[1].tcr_ppm = 100;
  const workspace = createWorkspace(model);
  workspace.check = { ...beginRun(workspace, { mode: "strict" }), kind: "check", results: { _issues: [{
    block_id: "B1", component_ref: "R4", parameter_diagnostics: [{
      key: "tcr_ppm", value: 100, state: "source_unverified",
      checks: [{ code: "confirmation_missing" }],
      conditions: { temp_min: -40, temp_max: 85, load_a: null, input_min_v: null, input_max_v: null },
    }],
  }] } };
  const review = { run_id: workspace.check.id, device_id: components(workspace).find(device => device.ref === "R4").id,
    key: "tcr_ppm", reference: "fixture guaranteed specification", guaranteed: true };
  const originalCheck = JSON.stringify(workspace.check);
  const reviewed = reviewParameter(workspace, review);
  assert.equal(reviewed.runs.length, 0);
  assert.equal(JSON.stringify(reviewed.check), originalCheck);
  assert.equal(effectiveExtraction(reviewed).blocks[0].components[1].tcr_ppm, 100);
  assert.throws(() => reviewParameter(reviewed, review), /变化/);
});

test("a physical TP traces verified branches but not peers, same names on other pages or past a pending edge", () => {
  const model = { source_image: "board", blocks: [
    { id: "A", source_id: "S1", input_net: "FILTERED", output_net: "OUT", test_points: [
      { id: "TP1", net: "OUT" }, { id: "TP_PEER", net: "OUT" },
    ] },
    { id: "B", source_id: "S2", input_net: "OUT", output_net: "B_OUT", test_points: [{ id: "TP2", net: "B_OUT" }] },
    { id: "C", source_id: "S2", input_net: "B_OUT", output_net: "C_OUT", test_points: [{ id: "TP3", net: "C_OUT" }] },
    { id: "PENDING", source_id: "S3" }, { id: "BEHIND", source_id: "S3" },
  ], drawing_structure: { stages: [
    { id: "FILTER", source_id: "S1", output_net: "FILTERED", status: "unsupported_topology" },
  ], connections: [{ from: "FILTER", to: "A", status: "observed" }] }, test_points: [
    { id: "TP1", net: "OUT", source_id: "S2" },
    { id: "TP_FILTER", net: "FILTERED", reference_net: "ISO_GND", source_id: "S1",
      binding: { stage_id: "FILTER", port: "output", reference_net: "ISO_GND", evidence: "Direct wire to the output pin" } },
  ] };
  const checked = { schema_version: 1, inputs: {
    A: { status: "unknown" }, B: { status: "connected", upstream: "A", blocked: true },
    C: { status: "connected", upstream: "B", blocked: true },
    PENDING: { status: "pending", candidates: ["A"] }, BEHIND: { status: "connected", upstream: "PENDING" },
  } };
  const localIssue = { block_id: "A", code: "unsupported_test_point", scope: "test_point", test_points: ["TP_PEER"] };
  const results = { _supply_graph: checked, _issues: [localIssue], A: [], B: [], C: [] };
  const all = drawingTestPoints(model);
  const get = (id, source) => all.find(point => point.id === id && point.source_id === source);
  const pack = steps => steps.map(step => [step.id, step.status, step.blocked]).sort();
  const flow = testPointFlow(model, get("TP1", "S1"), results);
  assert.deepEqual(pack(flow.upstream), [["FILTER", "observed", false]]);
  assert.deepEqual(pack(flow.downstream), [["B", "confirmed", true], ["C", "confirmed", true], ["PENDING", "pending", false]]);
  assert.deepEqual(flow.downstream.flatMap(item => item.points.map(point => point.id)), ["TP2", "TP3"]);
  assert.equal(flow.localIssue, undefined);
  assert.equal(testPointFlow(model, get("TP1", "S2"), results), null, "A repeated TP name is not a binding");
  const upstream = testPointFlow(model, get("TP_FILTER", "S1"), results);
  assert.deepEqual(pack(upstream.downstream), [
    ["A", "observed", false], ["B", "observed", false], ["C", "observed", false], ["PENDING", "pending", false],
  ]);
  assert.equal(testPointFlow(model, { ...get("TP_FILTER", "S1"), reference_net: "GND" }, results), null);
  assert.ok(testPointFlow(model, get("TP1", "S1"), {}, checked).downstream.every(step => !step.blocked),
    "A topology inspection alone cannot claim the calculation blocked");
  const withSource = { ...model, blocks: [...model.blocks, { id: "SOURCE", source_id: "S1" }] };
  const linkedInput = { ...results, _supply_graph: { ...checked, inputs: { ...checked.inputs,
    A: { status: "connected", upstream: "SOURCE", blocked: false }, SOURCE: { status: "external" } } } };
  const tracedBack = testPointFlow(withSource, get("TP3", "S2"), linkedInput).upstream;
  assert.equal(tracedBack.find(step => step.id === "A").viaStage.id, "B");
  assert.equal(tracedBack.find(step => step.id === "A").blocked, true);
  assert.equal(tracedBack.find(step => step.id === "SOURCE").blocked, false,
    "Blocked descendants do not make healthy ancestors blocked");
  const indexed = assessmentIssueIndex([localIssue]);
  assert.equal(indexed.blocks.A, undefined);
  assert.equal(indexed.points.get(JSON.stringify(["A", "TP_PEER"])), localIssue);
});

test("supply flow distinguishes a single rail's branches, recorded output voltages and actual downstream blocking", () => {
  const block = (id, input_net, output_net, source_id = "S1") => ({
    id, input_net, output_net, source_id, test_points: [{ id: `${id}_OUT`, net: output_net }],
  });
  const model = { sources: [{ id: "S1" }, { id: "S2" }], blocks: [
    block("A", "VIN", "V6P3"), block("B", "V6P3", "V5"), block("C", "V6P3", "V3P3"),
    block("D", "V6P3", "NEG6"), block("E", "VIN_NEG", "NEG5", "S2"),
    block("F", "V6P3", "AUX", "S2"),
  ], external_inputs: [{ block_id: "A", nominal: 24, tolerance: 0.1 }], connections: [
    { status: "confirmed", from: { block_id: "D", source_id: "S1", net: "NEG6" },
      to: { block_id: "E", source_id: "S2", net: "VIN_NEG" } },
  ] };
  model.blocks[0].test_points.push({ id: "A_IN", net: "VIN" });
  const connected = (upstream, cross_page = false, blocked = false) => ({ status: "connected", upstream, cross_page, blocked });
  const results = { A: [{ tp_id: "A_IN", eva_min: 21, eva_max: 25 }, { tp_id: "A_OUT", eva_min: 6, eva_max: 7 }],
    D: [], E: [], _supply_graph: { schema_version: 1, inputs: {
      A: { status: "external", nominal: 24, tolerance: 0.1 }, B: connected("A"), C: connected("A"), D: connected("A"),
      E: connected("D", true, true), F: { status: "unknown" },
    } }, _issues: [
      { block_id: "D", severity: "risk", code: "output_current_rating_exceeded" },
    ] };
  const original = JSON.stringify([model, results]);
  const root = supplyFlow(model, "A", results);
  assert.equal(root.inputs[0].nominal, 24);
  assert.deepEqual(root.outputs.map(rail => rail.net), ["V6P3"]);
  assert.deepEqual(root.outputs[0].downstream.map(edge => edge.to.block.id), ["B", "C", "D"]);
  assert.equal(root.current.voltage.tp_id, "A_OUT", "Auxiliary input voltage must not be used as the output result");
  const converter = supplyFlow(model, "D", results);
  assert.equal(converter.current.status, "risk");
  assert.equal(converter.current.voltage, null);
  assert.equal(converter.inputs[0].edge.from.block.id, "A");
  assert.equal(converter.inputs[0].edge.blocked, false, "An independent overload is not itself an upstream blockage");
  const output = converter.outputs[0].downstream[0];
  assert.deepEqual([output.to.block.id, output.crossPage, output.blocked], ["E", true, true]);
  assert.equal(output.to.status, "blocked", "The saved engine blockage is used even without a duplicate diagnostic");
  assert.equal(supplyFlow(model, "F", results).inputs[0].status, "unknown");
  assert.equal(supplyFlow(model, "unknown"), null);
  assert.equal(JSON.stringify([model, results]), original);
});

test("supply flow projects unresolved engine inputs and never substitutes a local match", () => {
  const model = { blocks: [
    { id: "A", input_net: "VIN", output_net: "VOUT" },
    { id: "B", input_net: "VIN2", output_net: "VOUT" },
    { id: "C", input_net: "VOUT", output_net: "3V" },
    { id: "D", input_net: "E_OUT", output_net: "D_OUT" },
    { id: "E", input_net: "D_OUT", output_net: "E_OUT" },
  ] };
  assert.equal(supplyFlow(model, "C"), null);
  assert.equal(inputConfiguration(model, "C").upstream, "", "Unvalidated settings must not choose the first producer");
  model.connections = [{ status: "confirmed", from: { block_id: "A", net: "VOUT" }, to: { block_id: "C", net: "VOUT" } }];
  const graph = { schema_version: 1, inputs: {
    A: { status: "unknown" }, B: { status: "unknown" }, C: { status: "pending", candidates: ["A", "B"] },
    D: { status: "cycle", candidates: ["E"] }, E: { status: "cycle", candidates: ["D"] },
  } };
  const flow = id => supplyFlow(model, id, {}, "strict", graph);
  assert.equal(flow("C").inputs[0].edge, null, "A locally recorded confirmation cannot override the validator's pending status");
  assert.equal(inputConfiguration(model, "C", graph).upstream, "");
  assert.deepEqual(flow("A").outputs[0].unresolved.map(item => item.node.block.id), ["C"]);
  assert.equal(flow("D").inputs[0].status, "cycle");
  assert.equal(flow("D").outputs[0].downstream.length, 0);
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
  assert.equal(changes.diagnostics.length, 0);
  const third = { ...beginRun(workspace, { mode: "strict" }), results: { _issues: [], B1: [
    { tp_id: "TP1", nominal: 5, eva_min: 4.9, eva_max: 5.1, rss_min: 4.95, rss_max: 5.05, warnings: [] },
  ] } };
  const calculated = compareRuns(workspace, second, third);
  assert.equal(calculated.parameters.length, 0);
  assert.equal(calculated.results.length, 1);
  assert.equal(calculated.results[0].tp_id, "TP1");
  assert.equal(calculated.results[0].before, null);
  assert.equal(calculated.results[0].after.eva_min, 4.9);
  const rssChanged = { ...third, results: { ...third.results, B1: [{ ...third.results.B1[0], rss_min: 4.93 }] } };
  assert.equal(compareRuns(workspace, third, rssChanged).results.length, 1, "RSS differences are not hidden by identical EVA bounds");
  const original = JSON.stringify(first);
  const unmodeled = components(workspace).find(component => component.ref === "R99");
  workspace = editProperty(workspace, unmodeled.id, "value", 2000);
  const fourth = { ...beginRun(workspace, { mode: "strict" }), results: third.results };
  assert.equal(compareRuns(workspace, third, fourth).parameters[0].fields.find(field => field.key === "value").engine, false);
  assert.equal(JSON.stringify(first), original, "Computing differences must not modify immutable runs");
});

test("removing an overload and exposing a missing parameter does not count as a voltage change", () => {
  const workspace = createWorkspace(extraction());
  const before = { ...beginRun(workspace, { mode: "automatic", load: "10" }), results: { B1: [], _issues: [
    { block_id: "B1", code: "output_current_rating_exceeded", severity: "risk", reason: "10 A exceeds 0.2 A" },
  ] } };
  const after = { ...beginRun(workspace, { mode: "automatic", load: "0.1" }), results: { B1: [], _issues: [
    { block_id: "B1", code: "missing_parameters", reason: "缺少压差上限" },
  ] } };
  const changes = compareRuns(workspace, before, after);
  assert.deepEqual(changes.settings.find(field => field.key === "load"),
    { key: "load", label: "共用负载", unit: "A", before: "10", after: "0.1" });
  assert.deepEqual(changes.results, []);
  assert.equal(changes.beforePoints + changes.afterPoints, 0);
  assert.deepEqual(changes.diagnostics.map(change => [change.block_id, ...change.removed.map(item => item.category),
    ...change.added.map(item => item.category)]), [["B1", "风险", "未评估"]]);
  assert.match(changes.diagnostics[0].added[0].line, /缺少压差上限/);
});