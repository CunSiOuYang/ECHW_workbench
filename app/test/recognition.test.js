const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { coveragePlan, analyzeCandidate, recognitionSlot, reconcileRecognition, savedRecognition } = require("../recognition");

const source = { id: "S1", width: 2160, height: 1368, purpose: "circuit", file: "circuit.png" };
const bom = { id: "BOM", width: 800, height: 500, purpose: "bom", file: "bom.png" };
const other = { ...source, id: "S2", file: "other.png" };
const task = (...sources) => ({ type: "joint", fingerprint: "aabbcc112233", recognition: coveragePlan(sources) });
const receipt = (regions, status = "readable") => regions.map(region => ({ region_id: region.id, status }));
const block = (id, page, options = {}) => ({
  id, source_id: page, name: id, topology: "ldo_fixed", input_net: "VIN", output_net: id + "-OUT",
  components: [{ role: "regulator", ref: "U" + id, bbox: [10, 10, 20, 20] }], test_points: [],
  anchors: [
    { kind: "input", region_id: `${page}.0-0`, pin: "IN", net: "VIN", bbox: [14, 14, 3, 3] },
    { kind: "output", region_id: `${page}.0-0`, pin: "OUT", net: id + "-OUT", bbox: [24, 14, 3, 3] },
  ], ...options,
});

test("overlapping plan preserves a circuit page and all tiles; a missing tile triggers review even with an accepted module", () => {
  const request = task(source, bom);
  const [sheet, table] = request.recognition.pages;
  assert.equal(table.regions.length, 1, "BOM is not treated as a collection of circuit regions");
  const [, left, right, , , , corner] = sheet.regions;
  assert.ok(left.rect[0] + left.rect[2] > right.rect[0]);
  assert.deepEqual([corner.rect[0] + corner.rect[2], corner.rect[1] + corner.rect[3]], [source.width, source.height]);
  const readable = [...sheet.regions.slice(0, -1), ...table.regions];
  const initial = { coverage: receipt(readable), extraction: { blocks: [block("1", source.id)] } };
  const first = analyzeCandidate(request, initial);
  assert.equal(first.result.blocks[0].components[0].part, "", "Unknown manufacturer part does not discard an evidenced topology");
  assert.deepEqual(first.reviewTargets.map(region => region.id), [corner.id]);
  assert.ok(first.reviewTargets[0].rect[0] < corner.rect[0], "Review expands into adjacent areas");
  const remaining = analyzeCandidate(request, initial, { coverage: receipt(first.reviewTargets, "unclear"), extraction: { blocks: [] } }, first.reviewTargets);
  assert.equal(remaining.result.recognition.status, "partial");
  assert.equal(remaining.result.blocks.length, 1);
  assert.equal(remaining.result.recognition.unresolved[0].code, "unreadable_regions");
});

test("wrong-page or cut-off evidence and same-name cross-page rails never become valid supply links", () => {
  const request = task(source, other);
  const plan = request.recognition.pages.flatMap(page => page.regions);
  const upstream = block("1", source.id);
  const matchedName = block("2", other.id, { input_net: upstream.output_net });
  matchedName.anchors[0].net = upstream.output_net;
  const bad = block("3", source.id);
  bad.anchors[0].bbox = [751, 59, 40, 4]; // Extends outside the first tile.
  const initial = { coverage: receipt(plan), extraction: { blocks: [upstream, matchedName, bad] } };
  const first = analyzeCandidate(request, initial);
  assert.deepEqual(first.result.blocks.map(value => value.id), ["1"]);
  assert.deepEqual(first.result.connections, []);
  assert.ok(first.result.recognition.unresolved.some(issue => issue.code === "unconfirmed_connection" && issue.label === "2"));
  assert.ok(first.result.recognition.unresolved.some(issue => issue.code === "insufficient_evidence" && issue.label === "3"));
});

test("null regulator or anchor boxes cannot be published as recognized power modules", () => {
  const request = task(source);
  const plan = request.recognition.pages;
  const missingAnchor = block("missing-anchor", source.id);
  missingAnchor.anchors[0].bbox = null;
  const missingRegulator = block("missing-regulator", source.id);
  missingRegulator.components[0].bbox = null;
  const initial = {
    coverage: receipt(plan.flatMap(page => page.regions)),
    extraction: { blocks: [missingAnchor, missingRegulator] },
  };
  const first = analyzeCandidate(request, initial);
  assert.deepEqual(first.result.blocks, []);
  assert.equal(first.result.recognition.status, "unconfirmed");
  assert.ok(first.result.recognition.unresolved.some(issue =>
    issue.code === "insufficient_evidence" && issue.label === "missing-anchor"));
  assert.ok(first.result.recognition.unresolved.some(issue =>
    issue.code === "insufficient_evidence" && issue.label === "missing-regulator"));
  assert.ok(first.reviewTargets.length >= 1);
});

test("exact two-ended cross references can enter the model, while conflicting links remain unresolved", () => {
  const request = task(source, other);
  const upstream = block("1", source.id);
  const downstream = block("2", other.id);
  const endpoint = (model, index, ref, mark) => {
    const { net, bbox, region_id, pin } = model.anchors[index];
    return { block_id: model.id, source_id: model.source_id, net, bbox, region_id, pin, ref, cross_ref: mark };
  };
  const connected = { kind: "cross_reference", evidence: "Explicit PWR-1 on both pages",
    from: endpoint(upstream, 1, "J1", "PWR-1"), to: endpoint(downstream, 0, "J2", "PWR-1") };
  const coverage = receipt(request.recognition.pages.flatMap(page => page.regions));
  const extraction = { blocks: [upstream, downstream], connections: [connected] };
  const accepted = analyzeCandidate(request, { coverage, extraction });
  assert.equal(accepted.result.recognition.status, "accepted");
  assert.equal(accepted.result.connections[0].status, "confirmed");
  const mismatched = { ...connected, to: { ...connected.to, cross_ref: "PWR-2" } };
  const blocked = analyzeCandidate(request, { coverage, extraction: { ...extraction, connections: [mismatched] } });
  assert.equal(blocked.result.recognition.status, "partial");
  assert.deepEqual(blocked.result.connections, []);
  assert.deepEqual(blocked.result.blocks.map(value => value.id), ["1"]);
});

test("stale candidate cannot publish; one review commits partial results without caching them as complete", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-recognition-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const slot = recognitionSlot(root, "scope");
  const request = { ...task(source, bom), fingerprint: slot.fingerprint };
  const inbox = path.join(root, "copilot_inbox");
  const id = { session_id: "current", request_id: slot.fingerprint, dispatch_id: "12233445-abab-abab-abab-0123456789ab", claim_id: "accepted" };
  const folder = path.join(slot.archiveDir, ".recognition", id.dispatch_id);
  const req = path.join(inbox, `${slot.fingerprint}.request.json`);
  const file = path.join(slot.archiveDir, "extraction.json");
  const put = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(inbox);
  put(req, request);
  put(path.join(inbox, `.${slot.fingerprint}.progress.json`), { ...id, stage: "publishing" });
  put(path.join(slot.archiveDir, "task.json"), { fingerprint: slot.fingerprint, recognition_version: 2,
    recognition: request.recognition, sources: [source, bom] });
  const progress = { session_id: id.session_id, system_state: "extracting", task_progress: id };
  const initial = { ...id, round: 1, coverage: [{ region_id: "S1.0-0", status: "readable" }],
    extraction: { blocks: [block("1", source.id)] } };
  const first = path.join(folder, "candidate-1.json");
  put(first, { ...initial, claim_id: "stale" });
  const crop = () => {};
  assert.throws(() => reconcileRecognition(root, id.session_id, progress, crop), /不属于当前/);
  assert.equal(fs.existsSync(file), false);
  put(first, initial);
  assert.equal(reconcileRecognition(root, id.session_id, progress, crop).review, true);
  assert.equal(fs.existsSync(file), false, "A candidate never becomes the official extraction before the requested review");
  const targets = JSON.parse(fs.readFileSync(path.join(folder, "decision-1.json"), "utf8")).regions;
  put(path.join(folder, "candidate-2.json"), { ...id, round: 2,
    coverage: receipt(targets.filter(region => region.id !== "S1.1-2")), extraction: { blocks: [] } });
  assert.equal(reconcileRecognition(root, id.session_id, progress, crop).status, "partial");
  assert.deepEqual(savedRecognition(file), { published: true, status: "partial" });
  assert.equal(fs.existsSync(req), false);
  assert.notEqual(recognitionSlot(root, "scope").fingerprint, slot.fingerprint);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).blocks.map(value => value.id), ["1"]);
  assert.equal(reconcileRecognition(root, id.session_id, progress, crop), null, "A completed dispatch cannot request a second review");
});
