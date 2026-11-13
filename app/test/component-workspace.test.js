const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { WorkspaceStore } = require("../workspace-store");
const { createWorkspace, components, properties, editProperty, effectiveExtraction,
  beginRun, completeRun, compareRuns } = require("../component-workspace");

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