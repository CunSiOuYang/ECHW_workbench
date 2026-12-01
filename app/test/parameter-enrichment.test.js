const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawnSync } = require("node:child_process");
const { DatasheetCache, documentUrl } = require("../datasheet-cache");
const { WorkspaceStore, renderAssessmentReport } = require("../workspace-store");
const { createWorkspace, components, editProperty, properties, beginRun } = require("../component-workspace");
const route = require("../calculation-route");
const { buildQueries, validateCandidate, applyResult, ParameterResearch, DatasheetBroker } = require("../parameter-enrichment");
const { LocalDatasheets } = require("../local-datasheet");
const { makePdf } = require("../test-support/preview-switching.cjs");

function workspace() {
  return createWorkspace({ source_image: "board", blocks: ["U1", "U2"].map((ref, index) => ({
    id: "B" + index, topology: "ldo_fixed", input_net: "VIN", output_net: "OUT" + index,
    components: [{ ref, role: "regulator", part: "MIC5209-5.0" }], test_points: [],
  })) }, { rows: [{ refs: ["U1", "U2"], manufacturer: "Microchip", manufacturer_part: "MIC5209-5.0",
    properties: { package: "SOT-223" }, source: { reference: "fixture BOM" } }] });
}

const conditions = { temp_min: -40, temp_max: 85, load_current_a: 0.02, reference: "fixture project" };
function candidate() {
  const source = { url: "https://ww1.microchip.com/downloads/en/DeviceDoc/MIC5209.pdf", revision: "A", page: 3,
    quote: "Guaranteed electrical characteristics", temp_min: -40, temp_max: 125, condition_scope: "full_operating_range",
    vin_min_v: 6, vin_max_v: 26, load_min_a: 0, load_max_a: 0.5 };
  return { manufacturer: "Microchip", part: "MIC5209-5.0", package: "SOT-223", match: "exact", parameters: {
    vout_nom: { value: 5, unit: "V", limit_type: "guaranteed", source },
    acc_total: { value: 1, unit: "%", limit_type: "guaranteed", source },
    dropout_max_v: { value: 300, unit: "mV", limit_type: "guaranteed", source },
  } };
}

function researchFixture(t, original = workspace()) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-scoped-research-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "abcdef123456");
  fs.mkdirSync(directory, { recursive: true });
  fs.mkdirSync(path.join(root, "copilot_inbox"));
  const file = path.join(directory, "extraction.json");
  fs.writeFileSync(file, JSON.stringify(original.baseline));
  fs.writeFileSync(path.join(directory, "bom.json"), JSON.stringify(original.bom));
  const store = new WorkspaceStore(root);
  const research = new ParameterResearch({ dataRoot: root, workspaceStore: store,
    session: () => ({ session_id: "session", state: "open" }) });
  const request = job => JSON.parse(fs.readFileSync(
    path.join(root, "copilot_inbox", job.enrichment.job.id + ".request.json"), "utf8"));
  const publish = (task, groups) => {
    fs.writeFileSync(path.join(root, "copilot_inbox", ".status.json"), JSON.stringify({
      session_id: "session", system_state: "extracting",
      task_progress: { request_id: task.fingerprint, dispatch_id: "dispatch" },
    }));
    fs.writeFileSync(path.join(root, "copilot_inbox", "." + task.fingerprint + ".progress.json"), JSON.stringify({
      session_id: "session", request_id: task.fingerprint, dispatch_id: "dispatch", claim_id: "claim",
      stage: "publishing", completed_sources: task.sources.map(source => source.id),
    }));
    fs.writeFileSync(path.join(root, task.output), JSON.stringify({
      session_id: "session", request_id: task.fingerprint, dispatch_id: "dispatch", claim_id: "claim", groups,
    }));
    return research.reconcile()[0]?.workspace;
  };
  return { root, file, store, research, request, publish };
}

test("the public ADI evaluation-board topology uses the same lookup-to-engine path and publishes a module rail without a TP", t => {
  const root = path.resolve(__dirname, "..", "..");
  const python = path.join(root, "python", "python.exe");
  if (process.platform !== "win32" || !fs.existsSync(python)) return t.skip("embedded Windows Python not available");
  const guide = "ADI UG-1263 Rev A, p. 3 and Fig. 5";
  const part = "ADuM5028-5BRIZ";
  const values = { nominal: 5, tolerance: 0.02 };
  const condition = (reference, values) => ({ kind: "project", verified: true, reference, values });
  const model = { source_image: "public-adi-evm", parameter_workflow: true,
    blocks: [{ id: "ISO_EVAL", source_id: "EVM5", name: "ADI U2", topology: "isolated_dc_dc_fixed",
      input_net: "VDDP", output_net: "VISO", load_current_a: 0.01,
      parameter_sources: { load_current_a: condition("Validation fixture: constant current load at VISO", { load: 0.01 }) },
      fixed_dc_dc: { part, paired_ports: true, enable_wiring: "input_return", output_mode: "select_low",
        evidence: `${guide}: JP1 3/4 is fitted for this test; R3 0 ohm, R2 DNI; local bypass populated` },
      components: [{ role: "regulator", ref: "U2", part, parameters: { vout_nom: 3.3 },
        parameter_sources: { vout_nom: { kind: "schematic", verified: true, reference: guide } } }], test_points: [],
    }],
    external_inputs: [{ block_id: "ISO_EVAL", ...values, reference: "Fixture at the U2 input pair",
      source: condition("Validation fixture input at U2 VDDP–GND1", values) }],
  };
  const workspace = createWorkspace(model);
  const temperatures = { tempMin: 20, tempMax: 25 };
  const settings = { mode: "strict", ...temperatures, conditionSources: {
    temperature: condition("Controlled validation fixture ambient range", temperatures),
  } };
  const [query] = buildQueries(workspace, { assessment_mode: "strict" }, { preparation: true });
  assert.deepEqual(query.missing, ["vout_min_v", "vout_max_v"]);
  assert.deepEqual(query.configuration, { enable_wiring: "input_return", output_mode: "select_low" });
  const proof = { url: "https://www.analog.com/media/en/technical-documentation/data-sheets/adum5020.pdf",
    revision: "Rev E", page: 5, quote: "Table 4: Setpoint 3.135 / 3.3 / 3.465 V at IISO = 10 mA",
    spec_kind: "fixed_output_envelope", condition_scope: "bounded_operating_range", temperature_basis: "ambient",
    vin_min_v: 4.5, vin_max_v: 5.5, load_min_a: 0.01, load_max_a: 0.01, temp_min: -40, temp_max: 125,
    enable_wiring: "input_return", output_mode: "select_low" };
  const raw = { manufacturer: "Analog Devices", part, package: "RI-8-1", match: "exact",
    parameters: { vout_min_v: { value: 3.135, unit: "V", limit_type: "guaranteed", source: proof },
      vout_max_v: { value: 3.465, unit: "V", limit_type: "guaranteed", source: proof } } };
  const candidate = validateCandidate(query, raw, { preparation: true });
  assert.equal(candidate.parameters.vout_min_v.source.verified, true);
  assert.equal(candidate.parameters.vout_min_v.source.conditions_covered, false);
  assert.throws(() => validateCandidate(query, { ...raw, parameters: { vout_min_v: {
    ...raw.parameters.vout_min_v, source: { ...proof, output_mode: "select_high" },
  } } }), /不适用于本图/);
  assert.throws(() => validateCandidate(query, { ...raw, parameters: { vout_min_v: {
    ...raw.parameters.vout_min_v, source: { ...proof, condition_scope: "test_point" },
  } } }), /稳态输出保证限值/);
  const enriched = applyResult(workspace, query, candidate);
  assert.deepEqual(enriched.runs, [], "Preparation does not calculate");
  const run = beginRun(enriched, settings);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-fixed-isolated-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const input = path.join(temp, "model.json");
  const md = path.join(temp, "test.md");
  const evaluate = extraction => {
    fs.writeFileSync(input, JSON.stringify(extraction));
    const execution = spawnSync(python, [path.join(root, "engine", "main.py"), "analyze", "--json", input, "--out", md,
      "--strict", "--temp-min", "20", "--temp-max", "25", "--condition-sources", JSON.stringify(settings.conditionSources),
      "--partial-branches"], { encoding: "utf8", timeout: 15_000, windowsHide: true,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } });
    assert.equal(execution.status, 0, execution.error?.message || execution.stderr);
    return JSON.parse(fs.readFileSync(path.join(temp, "test.json"), "utf8"));
  };
  const results = evaluate(run.extraction);
  assert.equal(results._analysis_status, "complete");
  assert.deepEqual(results.ISO_EVAL, []);
  assert.equal(results._rail_outputs.ISO_EVAL.min_v, 3.135);
  assert.equal(results._rail_outputs.ISO_EVAL.max_v, 3.465);
  const snapshot = { ...run, results };
  const visible = route.build(enriched, run.extraction, snapshot);
  assert.equal(visible.nodes.get("stage:ISO_EVAL").hasResult, true);
  assert.match(renderAssessmentReport(snapshot).content, /3\.135～3\.465 V/);

  const outOfLoad = structuredClone(run.extraction);
  outOfLoad.blocks[0].load_current_a = 0.02;
  outOfLoad.blocks[0].parameter_sources.load_current_a.values.load = 0.02;
  const rejected = evaluate(outOfLoad);
  assert.equal(rejected._rail_outputs, undefined, "The 10 mA guaranteed setpoint is not extended to 20 mA");
  assert.equal(rejected._issues[0].parameter_diagnostics[0].checks[0].code, "load_uncovered");
});

test("skipping a preparation job prevents late adoption and does not create a replacement", t => {
  const { research, file, request, publish } = researchFixture(t);
  const first = research.submit(file, 0, conditions, false, { preparation: true });
  const task = request(first);
  const skipped = research.skip(file, task.fingerprint);
  assert.equal(skipped.enrichment.job.status, "skipped");
  assert.equal(publish(task, [{ id: task.groups[0].id, candidates: [candidate()] }]), undefined);
  const reopened = research.submit(file, 0, conditions, false, { preparation: true });
  assert.deepEqual(reopened, skipped);
  assert.deepEqual(reopened.enrichment.values, {});
  assert.equal(reopened.runs.length, 0);
});

test("private PDF evidence is device-bound, batch-reviewed and rechecked without leaking into online queries", async t => {
  const { root, file, store } = researchFixture(t);
  const local = new LocalDatasheets(store);
  const [first, second] = components(store.load(file));
  const pdf = path.join(root, "private-fixture.pdf");
  const writePdf = (part = "MIC5209-5.0") => fs.writeFileSync(pdf, makePdf([[880, 320]], [[
    [20, 290, `Part number: ${part}`],
    [20, 270, "Manufacturer: Microchip"],
    [20, 250, "Rated output current: 120 mA"],
    [20, 230, "Guaranteed total output accuracy: +/- 2%; TA: 0 to 50 C; VIN: 6 to 20 V; IOUT: 0 to 120 mA"],
    [20, 210, "Typical maximum dropout voltage: 300 mV; TA: 0 to 50 C; VIN: 6 to 20 V; IOUT: 0 to 120 mA"],
  ]]));
  writePdf("MIC5209-3.3");
  let workspace = await local.attach(file, 0, first.id, pdf);
  assert.equal(workspace.enrichment.local_datasheets[first.id].rows.length, 0);
  assert.match(workspace.enrichment.local_datasheets[first.id].notice, /精确型号/);
  writePdf();
  workspace = await local.attach(file, 0, first.id, pdf);
  const doc = workspace.enrichment.local_datasheets[first.id];
  assert.deepEqual(doc.rows.map(row => row.key), ["iout_max_a", "acc_total", "dropout_max_v"]);
  assert.equal(workspace.revision, 0);
  assert.equal(workspace.enrichment.values, undefined);
  assert.equal(workspace.enrichment.local_datasheets[second.id], undefined);
  assert.throws(() => local.approve(file, 0, first.id, doc.digest, [1, 3]), /典型值/);
  assert.equal(store.load(file).enrichment.values, undefined, "An invalid batch is atomic");
  const source = { kind: "manual", verified: true, reference: "Fixture actual temperature" };
  workspace = store.save(file, 0, [], { conditions: { temperature: { values: { tempMin: -40, tempMax: 85 }, source } } });
  assert.throws(() => local.approve(file, 0, first.id, doc.digest, [2]), /版本/);
  assert.throws(() => local.approve(file, workspace.revision, first.id, doc.digest, [2]), /未覆盖.*温度/);
  workspace = store.save(file, workspace.revision, [], { conditions: { temperature: { values: { tempMin: 0, tempMax: 50 }, source } } });
  workspace = local.approve(file, workspace.revision, first.id, doc.digest, [1, 2]);
  const field = key => properties(workspace, first.id).find(field => field.key === key);
  assert.equal(field("iout_max_a").value, 0.12);
  assert.equal(field("acc_total").value, 0.02);
  assert.equal(field("acc_total").source.document_sha256, doc.digest);
  assert.equal(field("acc_total").source.page, 1);
  assert.equal(field("dropout_max_v").value, null);
  assert.equal(workspace.runs.length, 0);
  assert.equal(fs.existsSync(path.join(path.dirname(file), "reports")), false);
  const groups = buildQueries(workspace, { ...conditions, temp_min: 0, temp_max: 50, include_operating_limits: true }, { device_id: first.id });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].known.acc_total, undefined);
  assert.equal(groups[0].known.iout_max_a, undefined);
  assert.doesNotMatch(JSON.stringify(groups), /local_pdf|private-fixture|0\.12/);
  workspace = store.save(file, workspace.revision, [{ id: first.id, key: "dropout_max_v", value: 0.35 },
    { id: first.id, key: "acc_total", reset: true }]);
  assert.throws(() => local.approve(file, workspace.revision, first.id, doc.digest, [2]), /已重置/);
  workspace = store.save(file, workspace.revision, [{ id: first.id, key: "part", value: "MIC5209-3.3" }]);
  assert.equal(field("iout_max_a").value, null);
  assert.throws(() => local.approve(file, workspace.revision, first.id, doc.digest, [1]), /当前器件型号/);
});

test("datasheet downloads reuse validated documents and time out, fall back or cancel without publishing partial files", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-datasheets-"));
  const sockets = new Set();
  let requests = 0;
  let parsed = 0;
  const pdf = Buffer.from("%PDF-1.4\nfixture\n%%EOF\n");
  const server = http.createServer((request, response) => {
    requests++;
    if (request.url === "/stall") { response.writeHead(200); response.write("%PDF-"); return; }
    if (request.url === "/slow") {
      response.writeHead(200);
      const interval = setInterval(() => response.write("x"), 10);
      response.once("close", () => clearInterval(interval)); return;
    }
    if (request.url === "/bad") { response.end("<html>not a PDF</html>"); return; }
    if (request.url === "/blocked") { response.writeHead(302, { location: "https://127.0.0.1/private" }); response.end(); return; }
    response.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length }); response.end(pdf);
  });
  server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const cache = new DatasheetCache({ root, totalMs: 120, idleMs: 40, connectMs: 100,
    resolve: async () => [{ address: "93.184.216.34", family: 4 }],
    request: (url, options, callback) => http.request({ hostname: "127.0.0.1", port: server.address().port, path: url.pathname, signal: options.signal }, callback),
    parse: async () => { parsed++; return { num_pages: 1, pages: [{ page: 1, text: "Fixture electrical characteristics" }] }; } });
  const first = await cache.get(["https://manufacturer.example/ok"]);
  assert.equal(first.cached, false);
  const second = await cache.get(["https://manufacturer.example/ok"]);
  assert.equal(second.cached, true);
  assert.equal(requests, 1); assert.equal(parsed, 1);
  const simultaneous = await Promise.all([cache.get(["https://manufacturer.example/shared"]),
    cache.get(["https://manufacturer.example/shared", "https://manufacturer.example/backup"])]);
  assert.equal(simultaneous[0].sha256, simultaneous[1].sha256);
  assert.equal(requests, 2, "Same document requests must share one transfer even with different fallback choices");
  const existing = path.join(root, "existing.pdf"); fs.writeFileSync(existing, pdf);
  const imported = await cache.importFile("https://manufacturer.example/existing", existing);
  assert.equal(imported.imported, true);
  assert.equal((await cache.get(["https://manufacturer.example/existing"])).cached, true);
  assert.equal(requests, 2, "Importing an existing PDF must not contact the network");
  await assert.rejects(() => cache.get(["https://manufacturer.example/stall"]), error => error.code === "IDLE_TIMEOUT");
  await assert.rejects(() => cache.get(["https://manufacturer.example/slow"]), error => error.code === "TOTAL_TIMEOUT");
  const fallback = await cache.get(["https://manufacturer.example/bad", "https://manufacturer.example/alternate"]);
  assert.equal(fallback.final_url, "https://manufacturer.example/alternate");
  assert.equal(fallback.cached, false);
  const controller = new AbortController();
  const cancelled = cache.get(["https://manufacturer.example/stall"], { signal: controller.signal,
    onProgress: progress => { if (progress.stage === "downloading") controller.abort(Object.assign(new Error("cancelled"), { code: "CANCELLED" })); } });
  await assert.rejects(() => cancelled, error => error.code === "CANCELLED");
  await assert.rejects(() => cache.get(["https://manufacturer.example/blocked"]), error => error.code === "UNSAFE_URL");
  assert.equal(fs.readdirSync(root).some(name => /\.(part|tmp)$/.test(name)), false);
  assert.throws(() => documentUrl("file:///private.pdf"), /HTTPS/);
  assert.throws(() => documentUrl("https://user:secret@example.com/file.pdf"), /HTTPS/);
});

test("document broker scopes cached pages, fails one document without blocking the next and cancels ended sessions", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-document-broker-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "copilot_inbox"));
  const task = { fingerprint: "abcdef123456", session_id: "session", archive_file: path.join(root, "extraction.json"), sources: [{ id: "group" }] };
  fs.writeFileSync(path.join(root, "copilot_inbox", task.fingerprint + ".request.json"), JSON.stringify(task));
  fs.writeFileSync(path.join(root, "copilot_inbox", ".status.json"), JSON.stringify({ session_id: "session", system_state: "extracting", task_progress: { request_id: task.fingerprint, dispatch_id: "dispatch" } }));
  fs.writeFileSync(path.join(root, "copilot_inbox", "." + task.fingerprint + ".progress.json"), JSON.stringify({ session_id: "session", request_id: task.fingerprint, dispatch_id: "dispatch", claim_id: "claim", stage: "accepted" }));
  let session = { state: "open", session_id: "session" };
  const broker = new DatasheetBroker({ dataRoot: root, session: () => session, cache: { get: async (urls, options) => {
    if (urls[0].includes("failed")) throw Object.assign(new Error("no progress"), { code: "IDLE_TIMEOUT" });
    if (urls[0].includes("waiting")) return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    return { url: urls[0], final_url: urls[0], bytes: 42, cached: true, sha256: "sha", num_pages: 2,
      pages: [{ page: 1, text: "Overview" }, { page: 2, text: "Electrical characteristics" }] };
  } } });
  const directory = path.join(root, "parameter_lookup", task.fingerprint, "documents"); fs.mkdirSync(directory, { recursive: true });
  const submit = (id, name) => {
    fs.writeFileSync(path.join(directory, id + ".request.json"), JSON.stringify({ document_id: id, session_id: "session", request_id: task.fingerprint,
      dispatch_id: "dispatch", claim_id: "claim", source_id: "group", urls: ["https://manufacturer.example/" + name], pages: [2], search: "" }));
    broker.reconcile([task]); return broker.records.get(task.fingerprint + ":" + id);
  };
  const failed = submit("1".repeat(32), "failed"); await failed.promise;
  assert.equal(JSON.parse(fs.readFileSync(failed.resultPath)).code, "IDLE_TIMEOUT");
  const good = submit("2".repeat(32), "cached"); await good.promise;
  const result = JSON.parse(fs.readFileSync(good.resultPath));
  assert.equal(result.result, "DOCUMENT_READY"); assert.equal(result.cached, true); assert.equal(result.pages.length, 1); assert.equal(result.pages[0].page, 2);
  const waiting = submit("3".repeat(32), "waiting"); await new Promise(resolve => setImmediate(resolve));
  broker.cancel(task.archive_file, "3".repeat(32)); await waiting.promise;
  assert.equal(JSON.parse(fs.readFileSync(waiting.resultPath)).code, "CANCELLED");
  fs.writeFileSync(waiting.progressPath.replace(/\.progress\.json$/, ".cancel.json"), "{}");
  const originalGet = broker.cache.get;
  broker.cache.get = async urls => ({ url: urls[0], bytes: 42, cached: true, num_pages: 1, pages: [{ page: 1, text: "retried fixture" }] });
  broker.retry(task.archive_file, "3".repeat(32)); await waiting.promise;
  assert.equal(fs.existsSync(waiting.progressPath.replace(/\.progress\.json$/, ".cancel.json")), false);
  assert.equal(JSON.parse(fs.readFileSync(waiting.resultPath)).result, "DOCUMENT_READY");
  broker.cache.get = originalGet;
  const ended = submit("4".repeat(32), "waiting"); await new Promise(resolve => setImmediate(resolve));
  session = { state: "open", session_id: "replacement" }; broker.reconcile([task]); await ended.promise;
  assert.equal(fs.existsSync(ended.resultPath), false, "Ended sessions must not receive document results");
  assert.throws(() => broker.retry(task.archive_file, "1".repeat(32)), /已结束/);
});

test("research plans batch identical parts and still search incomplete identities", () => {
  const current = workspace();
  const plan = buildQueries(current, conditions);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].targets.length, 2);
  assert.ok(plan[0].required.some(field => field.key === "acc_total"));
  const unknown = workspace(); unknown.bom.rows = [];
  unknown.baseline.blocks[0].components[0].part = "";
  assert.ok(buildQueries(unknown, conditions).some(query => !query.part));
  const resistor = createWorkspace({ source_image: "resistor-board", blocks: [{ id: "FB", topology: "buck_adj",
    components: [{ ref: "R1", value: 1000, role: "fb_top" }] }] });
  assert.ok(buildQueries(resistor, conditions)[0].missing.includes("aging"));
  assert.equal(buildQueries(resistor, { ...conditions, bulk: { tol: 0.01, tcr_ppm: 100, aging: 0.001 } }).length, 0,
    "Sourced project batch rules must avoid repeated per-resistor lookup or entry");
});

test("automatic preflight skips only proven blocked voltage work and unidentifiable nominal-only resistors", () => {
  const current = workspace();
  current.baseline.blocks[0].components[0].parameters = { iout_max_a: 0.5 };
  current.baseline.blocks[0].components[0].parameter_sources = {
    iout_max_a: { kind: "datasheet", reference: "fixture rating", spec_kind: "rated_limit", limit_type: "guaranteed" },
  };
  current.baseline.blocks.push(
    { id: "B2", topology: "ldo_fixed", components: [{ ref: "U3", role: "regulator", part: "MIC5209-5.0" }] },
    { id: "B3", topology: "buck_adj", components: [{ ref: "R1", value: 1000, role: "fb_top" }] });
  current.check = { id: "check", revision: current.revision, settings: { mode: "automatic", load: "1" }, results: { _issues: [
    { block_id: "B0", code: "output_current_rating_exceeded", severity: "risk", component_ref: "U1" },
    { block_id: "B2", code: "upstream_unavailable", upstream_block_id: "B0" },
  ] } };
  const criteria = { ...conditions, assessment_mode: "automatic" };
  const scope = { assessment: { id: current.check.id, settings: current.check.settings } };
  const forRef = (plan, ref) => plan.find(query => query.refs.includes(ref));
  const plan = buildQueries(current, criteria, scope);
  assert.equal(forRef(plan, "U1"), undefined);
  assert.ok(forRef(plan, "U2").missing.includes("dropout_max_v"),
    "A viable branch using the same model still needs voltage evidence");
  assert.deepEqual(forRef(plan, "U3").missing, ["iout_max_a"],
    "A blocked branch can still be checked independently for an operating limit");
  assert.equal(forRef(plan, "R1"), undefined);
  const anonymous = components(current).find(device => device.ref === "R1");
  assert.deepEqual(buildQueries(current, criteria, { device_id: anonymous.id, key: "tol" })[0].missing, ["tol"]);
  assert.ok(forRef(buildQueries(current, criteria, {
    assessment: { id: current.check.id, settings: { ...current.check.settings, load: "0.1" } },
  }), "U1").missing.includes("acc_total"), "Different settings invalidate the old overload decision");
  current.revision++;
  assert.ok(forRef(buildQueries(current, criteria, scope), "U1").missing.includes("acc_total"));
});

test("exact official facts are reused after an applicable condition change, but not outside the load/input envelope", async t => {
  const f = researchFixture(t);
  const targets = buildQueries(workspace(), conditions)[0].targets;
  const source = candidate();
  source.parameters = { acc_total: source.parameters.acc_total };
  const initial = f.research.submit(f.file, 0, conditions, true, { device_id: targets[0], key: "acc_total" });
  const task = f.request(initial);
  const completed = f.publish(task, [{ id: task.groups[0].id, candidates: [source], missing: [] }]);
  const check = (revision, criteria, vin, load) => f.store.analyze(f.file, revision, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", _issues: [{ block_id: "B1", component_ref: "U2", parameter_diagnostics: [{ key: "acc_total", conditions: {
      temp_min: criteria.temp_min, temp_max: criteria.temp_max, input_min_v: vin, input_max_v: vin + 2, load_a: load,
    } }] }],
  }));
  const warmer = { ...conditions, temp_min: 0, temp_max: 95 };
  await check(completed.revision, warmer, 12, 0.05);
  const hit = f.research.submit(f.file, completed.revision, warmer, true, { device_id: targets[1], key: "acc_total" });
  assert.equal(hit.enrichment.job.status, "complete");
  assert.equal(properties(hit, targets[1]).find(field => field.key === "acc_total").value, 0.01);
  await check(hit.revision, warmer, 30, 0.8);
  const miss = f.research.submit(f.file, hit.revision, warmer, true, { device_id: targets[1], key: "acc_total" });
  assert.equal(miss.revision, hit.revision, "An out-of-envelope cache hit must not rewrite values or provenance");
  assert.deepEqual(f.request(miss).groups[0].missing, ["acc_total"]);
});

test("an explicit sourced absence is reused only in the same automatic scope; no result is retryable", async t => {
  const original = workspace();
  for (const block of original.baseline.blocks) {
    block.components[0].parameters = { vout_nom: 5, dropout_max_v: 0.3, iout_max_a: 0.5 };
    block.components[0].parameter_sources = Object.fromEntries(["vout_nom", "dropout_max_v", "iout_max_a"].map(key =>
      [key, { kind: "datasheet", reference: "fixture", spec_kind: "rated_limit", limit_type: "guaranteed" }]));
  }
  const f = researchFixture(t, original);
  const criteria = { ...conditions, assessment_mode: "automatic" };
  const analyze = async values => (await f.store.analyze(f.file, 0, { mode: "automatic", tempMin: values.temp_min }, async () => ({
    _analysis_status: "unavailable", _issues: original.baseline.blocks.map((block, index) => ({
      block_id: block.id, component_ref: `U${index + 1}`, parameter_diagnostics: [{ key: "acc_total", conditions: {
        temp_min: values.temp_min, temp_max: values.temp_max, load_a: values.load_current_a, input_min_v: 11, input_max_v: 13,
      } }],
    })),
  }))).check;
  let snapshot = await analyze(criteria);
  const auto = values => f.research.submit(f.file, 0, values, true, { failed_only: true,
    assessment: { id: snapshot.id, settings: snapshot.settings } });
  const first = f.request(auto(criteria));
  f.publish(first, [{ id: first.groups[0].id, candidates: [], missing: ["acc_total"], notes: "fixture network timed out" }]);
  const retry = f.request(auto(criteria));
  assert.notEqual(retry.fingerprint, first.fingerprint);
  const { manufacturer, part, package: pkg, match, parameters } = candidate();
  const documented = f.publish(retry, [{ id: retry.groups[0].id, candidates: [], missing: ["acc_total"], documented_absences: [{
    key: "acc_total", reason: "no_guaranteed_limit", manufacturer, part, package: pkg, match,
    source: { ...parameters.acc_total.source, quote: "Fixture: total output accuracy is not guaranteed." },
  }] }]);
  assert.equal(documented.revision, 0, "A negative result never becomes an input");
  const saved = auto(criteria);
  assert.equal(saved.enrichment.job.status, "complete");
  assert.match(saved.enrichment.job.notice, /官方依据的缺项/);
  assert.equal(fs.readdirSync(path.join(f.root, "copilot_inbox")).some(name => name.endsWith(".request.json")), false);
  const changed = { ...criteria, temp_min: 0 };
  snapshot = await analyze(changed);
  assert.deepEqual(f.request(auto(changed)).groups[0].missing, ["acc_total"]);
});

test("scoped research limits a device and field without including unrelated missing parameters", () => {
  const current = workspace();
  const target = buildQueries(current, conditions)[0].targets[0];
  const queries = buildQueries(current, conditions, { device_id: target, key: "acc_total" });
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0].targets, [target]);
  assert.deepEqual(queries[0].missing, ["acc_total"]);
  const extra = candidate();
  assert.throws(() => validateCandidate(queries[0], extra), /本次|范围|所需/);
  extra.parameters = { acc_total: extra.parameters.acc_total };
  const checked = validateCandidate(queries[0], extra);
  const next = applyResult(current, queries[0], checked);
  assert.equal(properties(next, target).find(field => field.key === "acc_total").value, 0.01);
  const other = components(current).find(device => device.id !== target);
  assert.equal(properties(next, other.id).find(field => field.key === "acc_total").value, null);
  assert.equal(properties(next, target).find(field => field.key === "dropout_max_v").value, null);
  const reset = editProperty(current, target, "acc_total", undefined);
  assert.deepEqual(buildQueries(reset, conditions, { device_id: target, key: "acc_total" }), []);
  assert.throws(() => buildQueries(current, conditions, { device_id: "missing", key: "acc_total" }), /器件/);
});

test("explicit field retries reuse applicable parameter caches and never refill a Reset field", t => {
  const original = workspace();
  const f = researchFixture(t, original);
  const query = buildQueries(original, conditions)[0];
  const target = query.targets[0];
  fs.mkdirSync(path.join(f.root, "parameter_cache"));
  fs.writeFileSync(path.join(f.root, "parameter_cache", query.id + ".json"),
    JSON.stringify({ candidates: [candidate()] }));
  const cached = f.research.submit(f.file, 0, conditions, true, { device_id: target, key: "acc_total" });
  assert.equal(cached.enrichment.job.status, "complete");
  assert.equal(cached.enrichment.job.cached, 1);
  assert.match(cached.enrichment.job.notice, /复用.*缓存/);
  assert.equal(fs.readdirSync(path.join(f.root, "copilot_inbox")).some(name => name.endsWith(".request.json")), false);
  assert.equal(properties(cached, target).find(field => field.key === "acc_total").value, 0.01);
  assert.equal(properties(cached, target).find(field => field.key === "vout_nom").value, null);
  assert.equal(properties(cached, query.targets[1]).find(field => field.key === "acc_total").value, null);
  const same = f.research.submit(f.file, cached.revision, conditions, true, { device_id: target, key: "acc_total" });
  assert.equal(same.revision, cached.revision);
  const reset = f.store.save(f.file, same.revision, [{ id: target, key: "acc_total", reset: true }]);
  const declined = f.research.submit(f.file, reset.revision, conditions, true, { device_id: target, key: "acc_total" });
  assert.equal(declined.revision, reset.revision);
  assert.equal(properties(declined, target).find(field => field.key === "acc_total").value, null);
  assert.equal(fs.readdirSync(path.join(f.root, "copilot_inbox")).some(name => name.endsWith(".request.json")), false);
  assert.deepEqual(declined.baseline, original.baseline);
});

test("a missing result for a different field cannot erase a reusable verified field cache", t => {
  const f = researchFixture(t);
  const targets = buildQueries(workspace(), conditions)[0].targets;
  const first = f.research.submit(f.file, 0, conditions, true, { device_id: targets[0], key: "acc_total" });
  const task = f.request(first);
  const selected = candidate(); selected.parameters = { acc_total: selected.parameters.acc_total };
  const good = f.publish(task, [{ id: task.groups[0].id, candidates: [selected], missing: [] }]);
  const other = f.research.submit(f.file, good.revision, conditions, true, { device_id: targets[1], key: "dropout_max_v" });
  const otherTask = f.request(other);
  const missing = f.publish(otherTask, [{ id: otherTask.groups[0].id, candidates: [], missing: ["dropout_max_v"] }]);
  const cached = f.research.submit(f.file, missing.revision, conditions, true, { device_id: targets[1], key: "acc_total" });
  assert.equal(cached.enrichment.job.status, "complete");
  assert.equal(properties(cached, targets[1]).find(field => field.key === "acc_total").value, 0.01);
  assert.equal(properties(cached, targets[1]).find(field => field.key === "dropout_max_v").value, null);
  assert.equal(fs.readdirSync(path.join(f.root, "copilot_inbox")).some(name => name.endsWith(".request.json")), false);
});

test("failure-only and group retries leave successfully adopted groups and history alone", t => {
  const original = workspace();
  original.baseline.blocks.push({ id: "B3", topology: "ldo_fixed", input_net: "VIN", output_net: "OTHER",
    components: [{ ref: "U3", role: "regulator", part: "OTHER-LDO" }], test_points: [] });
  const f = researchFixture(t, original);
  const queued = f.research.submit(f.file, 0, conditions);
  const task = f.request(queued);
  const done = f.publish(task, task.groups.map(query => query.part === "MIC5209-5.0"
    ? { id: query.id, candidates: [candidate()], missing: [] }
    : { id: query.id, candidates: [], missing: query.missing }));
  const good = done.enrichment.job.groups.find(group => group.adopted);
  const missing = done.enrichment.job.groups.find(group => group.status === "missing");
  const before = JSON.stringify(done.enrichment.values);
  const retry = f.research.submit(f.file, done.revision, conditions, true, { group_ids: [missing.id] });
  const retryTask = f.request(retry);
  assert.equal(retryTask.sources.length, 1);
  assert.deepEqual(retryTask.groups[0].refs, ["U3"]);
  assert.equal(retry.enrichment.job.groups.find(group => group.id === good.id).adopted, true);
  assert.equal(JSON.stringify(retry.enrichment.values), before);
  const failedAgain = f.publish(retryTask, retryTask.groups.map(query => ({ id: query.id, candidates: [], missing: query.missing })));
  assert.equal(failedAgain.enrichment.job.groups.length, 2, "Fully replaced retries must not accumulate duplicate rows");
  assert.equal(failedAgain.revision, done.revision);
  const failureOnly = f.research.submit(f.file, failedAgain.revision, conditions, true, { failed_only: true });
  assert.deepEqual(f.request(failureOnly).groups.map(query => query.refs), [["U3"]]);
  assert.equal(JSON.stringify(failureOnly.enrichment.values), before);
  assert.deepEqual(failureOnly.runs, []);
  assert.deepEqual(failureOnly.baseline, original.baseline);
});

test("retrying a failed task retires the old request and rejects results beyond the selected field", t => {
  const f = researchFixture(t);
  const queued = f.research.submit(f.file, 0, conditions);
  const original = f.request(queued);
  const target = original.groups[0].targets[0];
  fs.writeFileSync(path.join(f.root, "copilot_inbox", ".status.json"), JSON.stringify({
    session_id: "session", system_state: "error", task_progress: { request_id: original.fingerprint },
  }));
  const retry = f.research.submit(f.file, queued.revision, conditions, true, { device_id: target, key: "acc_total" });
  assert.equal(fs.existsSync(path.join(f.root, "copilot_inbox", original.fingerprint + ".request.json")), false);
  const task = f.request(retry);
  assert.notEqual(task.fingerprint, original.fingerprint);
  assert.deepEqual(task.groups[0].targets, [target]);
  assert.deepEqual(task.groups[0].missing, ["acc_total"]);
  assert.throws(() => f.publish(task, [{ id: task.groups[0].id, candidates: [candidate()], missing: [] }]), /本次查询范围/);
  assert.equal(f.store.load(f.file).revision, queued.revision);
  const selected = candidate(); selected.parameters = { acc_total: selected.parameters.acc_total };
  const completed = f.publish(task, [{ id: task.groups[0].id, candidates: [selected], missing: [] }]);
  assert.equal(properties(completed, target).find(field => field.key === "acc_total").value, 0.01);
  assert.equal(properties(completed, original.groups[0].targets[1]).find(field => field.key === "acc_total").value, null);
  assert.equal(properties(completed, target).find(field => field.key === "dropout_max_v").value, null);
});

test("a retry publication failure restores the old failed job instead of leaving duplicate requests", t => {
  const f = researchFixture(t);
  const queued = f.research.submit(f.file, 0, conditions);
  const original = f.request(queued);
  const originalFile = path.join(f.root, "copilot_inbox", original.fingerprint + ".request.json");
  fs.writeFileSync(path.join(f.root, "copilot_inbox", ".status.json"), JSON.stringify({
    session_id: "session", system_state: "error", task_progress: { request_id: original.fingerprint },
  }));
  const remove = fs.rmSync;
  fs.rmSync = (file, options) => {
    if (file === originalFile) throw Object.assign(new Error("RETRY_RETIRE_LOCK"), { code: "EPERM" });
    return remove(file, options);
  };
  try {
    assert.throws(() => f.research.submit(f.file, queued.revision, conditions, true, {
      device_id: original.groups[0].targets[0], key: "acc_total",
    }), /RETRY_RETIRE_LOCK/);
  } finally { fs.rmSync = remove; }
  assert.equal(f.store.load(f.file).enrichment.job.id, original.fingerprint);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "copilot_inbox")).filter(name => name.endsWith(".request.json")),
    [original.fingerprint + ".request.json"]);
  const retry = f.research.submit(f.file, queued.revision, conditions, true, {
    device_id: original.groups[0].targets[0], key: "acc_total",
  });
  assert.notEqual(f.request(retry).fingerprint, original.fingerprint);
});

test("only exact official guaranteed parameters covering the project can auto-fill", () => {
  const current = workspace();
  const query = buildQueries(current, conditions)[0];
  const checked = validateCandidate(query, candidate());
  assert.equal(checked.automatic, true);
  assert.equal(checked.parameters.acc_total.value, 0.01);
  assert.equal(checked.parameters.dropout_max_v.value, 0.3);
  const typical = candidate(); typical.parameters.acc_total.limit_type = "typical";
  assert.equal(validateCandidate(query, typical).automatic, false);
  const unreliable = workspace();
  unreliable.baseline.blocks[0].components[0].parameters = { acc_total: 0.01 };
  unreliable.baseline.blocks[0].components[0].parameter_sources = {
    acc_total: { kind: "datasheet", reference: "fixture typical curve", verified: true, limit_type: "typical" },
  };
  assert.deepEqual(buildQueries(unreliable, conditions, { device_id: query.targets[0], key: "acc_total" })[0].missing, ["acc_total"]);
  const unknownManufacturer = { ...query, manufacturer: "" };
  assert.equal(validateCandidate(unknownManufacturer, candidate()).automatic, true,
    "An exact official manufacturer part need not ask the engineer to repeat the manufacturer name");
  const edited = editProperty(current, query.targets[0], "acc_total", 0.02);
  const next = applyResult(edited, query, checked);
  assert.equal(properties(next, query.targets[0]).find(field => field.key === "acc_total").value, 0.02);
  assert.equal(properties(next, query.targets[1]).find(field => field.key === "acc_total").value, 0.01);
  const reset = editProperty(current, query.targets[0], "acc_total", undefined);
  const afterReset = applyResult(reset, query, checked, true);
  assert.equal(properties(afterReset, query.targets[0]).find(field => field.key === "acc_total").value, null,
    "A Reset issued after a lookup was planned must remain protected even during manual candidate adoption");
  const outsideInput = applyResult(current, query, checked);
  outsideInput.enrichment.values[query.targets[0]].acc_total.source.spec_kind = "rated_limit";
  outsideInput.check = { revision: outsideInput.revision, results: { _issues: [{
    block_id: "B0", component_ref: "U1", parameter_diagnostics: [{ key: "acc_total", conditions: {
      temp_min: -40, temp_max: 85, load_a: 0.8, input_min_v: 30, input_max_v: 36,
    } }],
  }] } };
  const mismatched = buildQueries(outsideInput, conditions, { device_id: query.targets[0], key: "acc_total" })[0];
  assert.deepEqual(mismatched.missing, ["acc_total"],
    "An engine-confirmed input/load mismatch must make a previously adopted parameter queryable again");
  const limited = candidate(); limited.parameters = { acc_total: limited.parameters.acc_total };
  assert.equal(validateCandidate(mismatched, limited).automatic, false,
    "Neither cached nor online candidates can ignore the actual input and load diagnosed by Python");
  limited.parameters.acc_total.value = 0.8;
  limited.parameters.acc_total.source = { ...limited.parameters.acc_total.source, vin_min_v: 6, vin_max_v: 40, load_max_a: 1 };
  const applicable = validateCandidate(mismatched, limited);
  assert.equal(applicable.automatic, true);
  const replaced = applyResult(outsideInput, mismatched, applicable);
  assert.equal(properties(replaced, query.targets[0]).find(field => field.key === "acc_total").value, 0.008);
  assert.equal(properties(replaced, query.targets[1]).find(field => field.key === "acc_total").value, 0.01,
    "Only the inapplicable targeted value should be replaced");
  assert.deepEqual(next.baseline, current.baseline);
  const changedPart = editProperty(next, query.targets[1], "part", "ANOTHER-REGULATOR");
  assert.equal(properties(changedPart, query.targets[1]).find(field => field.key === "acc_total").value, null,
    "Changing the selected part must invalidate old automatically retrieved limits");
});

test("official quoted estimates import without becoming guarantees and ratings require an explicit rated limit", () => {
  const current = workspace();
  const query = buildQueries(current, conditions)[0];
  const quoted = candidate();
  quoted.parameters.acc_total.limit_type = "typical";
  quoted.parameters.dropout_max_v.source = { ...quoted.parameters.dropout_max_v.source,
    condition_scope: "specified_test_conditions", load_min_a: 0.5, load_max_a: 0.5 };
  const checked = validateCandidate(query, quoted);
  assert.equal(checked.automatic, false);
  assert.equal(checked.automatic_import, true);
  const imported = applyResult(current, query, checked);
  const fields = properties(imported, query.targets[0]);
  assert.equal(fields.find(field => field.key === "acc_total").value, 0.01);
  assert.equal(fields.find(field => field.key === "acc_total").source.verified, false);
  assert.equal(fields.find(field => field.key === "dropout_max_v").source.verified, false);
  assert.deepEqual(imported.baseline, current.baseline);
  const wrongPart = validateCandidate(query, { ...quoted, part: "ANOTHER-PART" });
  assert.equal(wrongPart.automatic_import, false);
  assert.throws(() => applyResult(current, query, wrongPart), /身份尚未确认/);
  const ratingQuery = buildQueries(current, { ...conditions, assessment_mode: "automatic" },
    { device_id: query.targets[0], key: "iout_max_a" })[0];
  const rating = candidate();
  rating.parameters = { iout_max_a: { value: 500, unit: "mA", limit_type: "guaranteed",
    source: { ...rating.parameters.vout_nom.source, quote: "Synthetic fixture explicitly rated for 500 mA output" } } };
  assert.throws(() => validateCandidate(ratingQuery, rating), /额定.*不能使用参数测试电流/);
  rating.parameters.iout_max_a.source.spec_kind = "rated_limit";
  const rated = validateCandidate(ratingQuery, rating);
  assert.equal(rated.parameters.iout_max_a.value, 0.5);
  assert.equal(rated.parameters.iout_max_a.source.verified, true);
});

test("preparation preserves an exact official guarantee without inventing actual operating conditions", () => {
  const query = buildQueries(workspace(), {}, { preparation: true })[0];
  const raw = candidate();
  raw.parameters.dropout_max_v.source = { ...raw.parameters.dropout_max_v.source, condition_scope: "specified_test_conditions" };
  const found = validateCandidate(query, raw, { preparation: true });
  assert.equal(found.automatic, false);
  assert.equal(found.automatic_import, true);
  assert.equal(found.parameters.acc_total.source.verified, true);
  assert.equal(found.parameters.acc_total.source.conditions_covered, false);
  assert.equal(found.parameters.dropout_max_v.source.verified, false);
});

test("strict numerical assessments can request rated limits without making them depend on voltage test conditions", t => {
  const current = workspace();
  const options = { ...conditions, assessment_mode: "strict", include_operating_limits: true };
  const query = buildQueries(current, options)[0];
  assert.ok(query.missing.includes("iout_max_a"),
    "Strict voltage calculations must not suppress the automatic operating-limit check");
  assert.equal(Object.hasOwn(query.conditions, "include_operating_limits"), false);
  const ratingQuery = buildQueries(current, options, { device_id: query.targets[0], key: "iout_max_a" })[0];
  const rated = validateCandidate(ratingQuery, {
    manufacturer: "Microchip", part: "MIC5209-5.0", package: "SOT-223", match: "exact",
    parameters: { iout_max_a: { value: 500, unit: "mA", limit_type: "guaranteed", source: {
      url: "https://www.microchip.com/synthetic-rating.pdf", revision: "Synthetic fixture", page: 1,
      quote: "Synthetic explicitly rated 500 mA output capability", spec_kind: "rated_limit",
    } } },
  });
  const imported = applyResult(current, ratingQuery, rated);
  imported.check = { revision: imported.revision, results: { _issues: [{
    block_id: "B0", component_ref: "U1", parameter_diagnostics: [{ key: "iout_max_a", conditions: {
      temp_min: -40, temp_max: 85, load_a: 2, input_min_v: 12, input_max_v: 15,
    } }],
  }] } };
  assert.ok(buildQueries(imported, options).every(group =>
    !group.targets.includes(query.targets[0]) || !group.missing.includes("iout_max_a")),
    "A rated upper bound is not a voltage accuracy envelope and must remain reusable for an overload check");
  const f = researchFixture(t, current);
  const first = f.research.submit(f.file, 0, conditions);
  const oldTask = f.request(first);
  const completed = f.publish(oldTask, oldTask.groups.map(group => ({ id: group.id, candidates: [candidate()], missing: [] })));
  const followup = f.research.submit(f.file, completed.revision, options, true, { failed_only: true });
  assert.equal(followup.enrichment.job.status, "queued");
  assert.deepEqual(f.request(followup).groups.flatMap(group => group.missing), ["iout_max_a"],
    "An old completed strict-mode query must not hide a newly requested operating-limit check");
});

test("parameter research uses the existing inbox and imports claimed results without changing history", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-research-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, "copilot_outbox", "abcdef123456");
  fs.mkdirSync(directory, { recursive: true }); fs.mkdirSync(path.join(root, "copilot_inbox"));
  const file = path.join(directory, "extraction.json");
  const original = workspace();
  fs.writeFileSync(file, JSON.stringify(original.baseline));
  fs.writeFileSync(path.join(directory, "bom.json"), JSON.stringify(original.bom));
  const store = new WorkspaceStore(root);
  const session = { session_id: "session", owner_pid: process.pid, owner_started_at: "owner-start", state: "open" };
  const research = new ParameterResearch({ dataRoot: root, workspaceStore: store, session: () => session });
  const queued = research.submit(file, 0, conditions);
  assert.equal(queued.enrichment.job.status, "queued");
  assert.equal(queued.revision, 0, "Query progress alone must not pretend calculation parameters changed");
  const id = queued.enrichment.job.id;
  const requestPath = path.join(root, "copilot_inbox", id + ".request.json");
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  assert.equal(request.type, "parameter_lookup");
  assert.equal(research.hasPending(directory), true);
  assert.equal(request.sources.length, 1);
  const dispatch = "dispatch"; const claim = "claim";
  fs.writeFileSync(path.join(root, "copilot_inbox", ".status.json"), JSON.stringify({ session_id: "session", system_state: "extracting",
    task_progress: { request_id: id, dispatch_id: dispatch } }));
  fs.writeFileSync(path.join(root, "copilot_inbox", "." + id + ".progress.json"), JSON.stringify({ session_id: "session", request_id: id,
    dispatch_id: dispatch, claim_id: claim, stage: "publishing", completed_sources: [request.sources[0].id] }));
  fs.writeFileSync(path.join(root, request.output), JSON.stringify({ session_id: "session", request_id: id, dispatch_id: dispatch,
    claim_id: claim, groups: [{ id: request.groups[0].id, candidates: [candidate()], missing: [] }] }));
  const completed = research.reconcile()[0].workspace;
  assert.equal(completed.enrichment.job.status, "complete");
  assert.equal(properties(completed, request.groups[0].targets[0]).find(field => field.key === "acc_total").value, 0.01);
  assert.deepEqual(completed.baseline, original.baseline);
  assert.deepEqual(completed.runs, []);
  assert.equal(fs.existsSync(requestPath), false);
  assert.equal(research.hasPending(directory), false);
  const repeated = research.submit(file, completed.revision, conditions);
  assert.equal(repeated.enrichment.job.status, "complete");
  const cachedDirectory = path.join(root, "copilot_outbox", "fedcba987654"); fs.mkdirSync(cachedDirectory);
  const cachedFile = path.join(cachedDirectory, "extraction.json");
  const cachedModel = JSON.parse(JSON.stringify(original.baseline)); cachedModel.source_image = "another-board";
  fs.writeFileSync(cachedFile, JSON.stringify(cachedModel));
  fs.writeFileSync(path.join(cachedDirectory, "bom.json"), JSON.stringify(original.bom));
  const cached = research.submit(cachedFile, 0, conditions);
  assert.equal(cached.enrichment.job.status, "complete");
  assert.equal(cached.enrichment.job.cached, 1);
  assert.equal(properties(cached, '["another-board","U1"]').find(field => field.key === "acc_total").value, 0.01,
    "A second board with the same verified part and conditions should reuse the cache without another query");
  assert.equal(fs.readdirSync(path.join(root, "copilot_inbox")).some(name => name.endsWith(".request.json")), false);
  const secondDirectory = path.join(root, "copilot_outbox", "123456abcdef"); fs.mkdirSync(secondDirectory);
  const secondFile = path.join(secondDirectory, "extraction.json");
  fs.writeFileSync(secondFile, JSON.stringify(original.baseline));
  const unknownBom = JSON.parse(JSON.stringify(original.bom)); unknownBom.rows[0].manufacturer = "";
  fs.writeFileSync(path.join(secondDirectory, "bom.json"), JSON.stringify(unknownBom));
  const secondQueued = research.submit(secondFile, 0, conditions);
  const secondId = secondQueued.enrichment.job.id;
  const secondRequest = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", secondId + ".request.json"), "utf8"));
  fs.writeFileSync(path.join(root, "copilot_inbox", ".status.json"), JSON.stringify({ session_id: "session", system_state: "extracting",
    task_progress: { request_id: secondId, dispatch_id: "second-dispatch" } }));
  fs.writeFileSync(path.join(root, "copilot_inbox", "." + secondId + ".progress.json"), JSON.stringify({ session_id: "session", request_id: secondId,
    dispatch_id: "second-dispatch", claim_id: "second-claim", stage: "publishing", completed_sources: secondRequest.sources.map(source => source.id) }));
  const alternative = candidate(); alternative.parameters.acc_total.value = 1.5;
  fs.writeFileSync(path.join(root, secondRequest.output), JSON.stringify({ session_id: "session", request_id: secondId,
    dispatch_id: "second-dispatch", claim_id: "second-claim", groups: [{ id: secondRequest.groups[0].id,
      candidates: [candidate(), alternative], missing: [] }] }));
  const pending = research.reconcile()[0].workspace;
  assert.equal(pending.enrichment.job.groups[0].status, "pending");
  const preservedChoice = research.submit(secondFile, pending.revision, {
    ...conditions, assessment_mode: "strict", include_operating_limits: false,
  }, true, { failed_only: true });
  assert.equal(preservedChoice.enrichment.job.id, pending.enrichment.job.id,
    "Non-physical report/risk options must not requeue an unresolved candidate choice");
  assert.equal(preservedChoice.enrichment.job.groups[0].status, "pending");
  const manuallyEdited = store.save(secondFile, pending.revision, [{ id: secondRequest.groups[0].targets[0], key: "acc_total", value: 0.02 }]);
  const approved = research.approve(secondFile, manuallyEdited.revision, [{ group_id: secondRequest.groups[0].id, candidate_index: 1 }]);
  assert.equal(approved.enrichment.job.groups[0].selected_candidate, 1);
  assert.equal(properties(approved, secondRequest.groups[0].targets[0]).find(field => field.key === "acc_total").value, 0.02);
  assert.equal(properties(approved, secondRequest.groups[0].targets[1]).find(field => field.key === "acc_total").value, 0.015);
  assert.deepEqual(approved.baseline, original.baseline);
});