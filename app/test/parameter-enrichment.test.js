const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { DatasheetCache, documentUrl } = require("../datasheet-cache");
const { WorkspaceStore } = require("../workspace-store");
const { createWorkspace, editProperty, properties } = require("../component-workspace");
const { buildQueries, validateCandidate, applyResult, ParameterResearch, DatasheetBroker } = require("../parameter-enrichment");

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

test("only exact official guaranteed parameters covering the project can auto-fill", () => {
  const current = workspace();
  const query = buildQueries(current, conditions)[0];
  const checked = validateCandidate(query, candidate());
  assert.equal(checked.automatic, true);
  assert.equal(checked.parameters.acc_total.value, 0.01);
  assert.equal(checked.parameters.dropout_max_v.value, 0.3);
  const typical = candidate(); typical.parameters.acc_total.limit_type = "typical";
  assert.equal(validateCandidate(query, typical).automatic, false);
  const unknownManufacturer = { ...query, manufacturer: "" };
  assert.equal(validateCandidate(unknownManufacturer, candidate()).automatic, false);
  const edited = editProperty(current, query.targets[0], "acc_total", 0.02);
  const next = applyResult(edited, query, checked);
  assert.equal(properties(next, query.targets[0]).find(field => field.key === "acc_total").value, 0.02);
  assert.equal(properties(next, query.targets[1]).find(field => field.key === "acc_total").value, 0.01);
  assert.deepEqual(next.baseline, current.baseline);
  const changedPart = editProperty(next, query.targets[1], "part", "ANOTHER-REGULATOR");
  assert.equal(properties(changedPart, query.targets[1]).find(field => field.key === "acc_total").value, null,
    "Changing the selected part must invalidate old automatically retrieved limits");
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
  const manuallyEdited = store.save(secondFile, pending.revision, [{ id: secondRequest.groups[0].targets[0], key: "acc_total", value: 0.02 }]);
  const approved = research.approve(secondFile, manuallyEdited.revision, [{ group_id: secondRequest.groups[0].id, candidate_index: 1 }]);
  assert.equal(approved.enrichment.job.groups[0].selected_candidate, 1);
  assert.equal(properties(approved, secondRequest.groups[0].targets[0]).find(field => field.key === "acc_total").value, 0.02);
  assert.equal(properties(approved, secondRequest.groups[0].targets[1]).find(field => field.key === "acc_total").value, 0.015);
  assert.deepEqual(approved.baseline, original.baseline);
});