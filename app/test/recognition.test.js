const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { coveragePlan, analyzeCandidate, recognitionSlot, reconcileRecognition, savedRecognition } = require("../recognition");
const { createWorkspace, components, properties } = require("../component-workspace");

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
const powerTask = (...sources) => {
  const request = task(...sources);
  return { ...request, sources, recognition: { ...request.recognition, power_evidence_version: 1 } };
};
const powerCheck = (stage, x = 70) => ({
  stage_id: stage.id, source_id: stage.source_id,
  input: { status: "confirmed", reference: { pin: "Pin 3 return", region_id: stage.anchors[0].region_id, bbox: [x, 30, 8, 8] },
    evidence: "Located local return path" },
  output: { status: "confirmed", reference: { pin: "Pin 4 return", region_id: stage.anchors[1].region_id, bbox: [x, 50, 8, 8] },
    evidence: "Located local return at output" },
  control: { status: "not_applicable" }, input_limit: { status: "not_provided" },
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

test("observed supply stages, classified devices and independent test points do not enter the calculation graph", () => {
  const request = { ...task(source, other), sources: [
    source, { ...other, pdf: { page_no: 4, upstream_unresolved: [{ reference: "VIN FROM SHEET 8", reason: "unavailable" }] } },
  ] };
  const coverage = receipt(request.recognition.pages.flatMap(page => page.regions));
  const upstream = block("PWR", source.id, { topology: "isolated_converter" });
  const downstream = block("2", other.id, { input_net: upstream.output_net });
  downstream.anchors[0].net = upstream.output_net;
  const endpoint = (stage, index, cross_ref) => ({
    ...stage.anchors[index], block_id: stage.id, source_id: stage.source_id, ref: "CONNECTOR", cross_ref,
    reference_net: "GND_ISO",
  });
  const point = { id: "TP7", source_id: source.id, region_id: "S1.0-0", bbox: [65, 49, 12, 12],
    net: upstream.output_net, reference_net: "GND_ISO",
    binding: { stage_id: upstream.id, port: "output", reference_net: "GND_ISO", evidence: "Visible trace links to the output pin" } };
  const candidate = { coverage, extraction: { blocks: [downstream], observed_stages: [upstream], test_points: [
    point, { ...point, id: "TP9", source_id: other.id }, { ...point, id: "__output__" },
  ], inventory: [{ ref: "U1", source_id: source.id, region_id: "S1.0-0", bbox: [21, 50, 12, 12],
    drawing_kind: "converter", functional_areas: ["isolation", "made_up"] }],
  observed_connections: [{ kind: "cross_reference", evidence: "Fixture cross-reference on both pages",
    from: endpoint(upstream, 1, "P1"), to: endpoint(downstream, 0, "P1") }] } };
  const { result } = analyzeCandidate(request, candidate);
  assert.deepEqual(result.blocks.map(value => value.id), ["2"], "An unmodeled stage must not become a transparent conductor");
  assert.deepEqual(result.connections, []);
  assert.deepEqual(result.external_inputs, []);
  assert.deepEqual(result.test_points.map(value => [value.id, value.net, value.reference_net]), [["TP7", upstream.output_net, "GND_ISO"]]);
  assert.deepEqual(result.test_points[0].binding, point.binding);
  assert.equal(result.inventory[0].drawing_kind, "converter");
  assert.deepEqual(result.inventory[0].functional_areas, ["isolation"]);
  assert.equal(result.drawing_structure.stages[0].status, "unsupported_topology");
  assert.deepEqual(result.drawing_structure.connections.map(link => [link.from, link.to, link.status]), [["PWR", "2", "observed"]]);
  assert.equal(result.drawing_structure.connections[0].to_anchor.reference_net, "GND_ISO");
  assert.deepEqual(result.drawing_structure.page_notices, [{ reference: "VIN FROM SHEET 8", reason: "unavailable", source_id: "S2", page_no: 4 }]);
  candidate.extraction.observed_connections[0].from.cross_ref = "DIFFERENT";
  assert.equal(analyzeCandidate(request, candidate).result.drawing_structure.connections[0].status, "pending",
    "Same-name networks across PDF pages must not confirm a structure link");
  point.binding = { ...point.binding, reference_net: "GND" };
  const mismatched = analyzeCandidate(request, candidate).result;
  assert.equal(mismatched.test_points[0].binding, undefined, "Inconsistent grounds cannot establish a TP binding");
  assert.ok(mismatched.recognition.unresolved.some(issue => issue.code === "unconfirmed_test_point_binding"));
});

test("the same reading pass retains only traceable external connectors and their direct fan-out", () => {
  const request = task(source, other);
  const coverage = receipt(request.recognition.pages.flatMap(page => page.regions));
  const j1 = { ref: "J1", source_id: source.id, region_id: "S1.0-0", bbox: [80, 55, 20, 15],
    drawing_kind: "connector", functional_areas: ["input_power"] };
  const j8 = { ...j1, ref: "J8", bbox: [80, 120, 20, 15] };
  const root = { ...j1, pin: "1", return_pin: "2", net: "VIN", reference_net: "GND_IN",
    target_ids: ["EMI", "1", "2"], evidence: "Pins and their visible wiring confirmed on the original sheet",
    range: { min_v: 12, max_v: 14 } };
  const extraction = { blocks: [block("1", source.id), block("2", other.id)],
    observed_stages: [block("EMI", source.id, { topology: "input_protection_filter" })],
    inventory: [j1, j8], power_entries: [root] };
  const result = () => analyzeCandidate(request, { coverage, extraction }).result;
  assert.deepEqual(result().power_entries.map(entry => [entry.ref, entry.target_ids]), [["J1", ["EMI", "1"]]]);
  assert.equal(result().power_entries[0].range, undefined, "Connector evidence is not project voltage data");
  assert.deepEqual(result().external_inputs, []);
  const values = { nominal: 14, tolerance: 0.1 };
  const reference = "Fixture requirement, circuit page 1";
  extraction.external_inputs = [{ block_id: "1", ...values, reference,
    source: { kind: "datasheet", verified: true, reference, values } }];
  assert.deepEqual(result().external_inputs, [], "Device limits must not become verified project input, even when marked verified");
  extraction.external_inputs[0].source.kind = "schematic";
  assert.deepEqual(result().external_inputs.map(item => item.block_id), ["1"]);
  extraction.power_entries.push({ ...root, ...j8, target_ids: ["EMI"] });
  assert.deepEqual(result().power_entries.map(entry => [entry.ref, entry.target_ids]), [["J1", ["1"]]],
    "Competing connectors must not select or merge a shared target by name");
  extraction.power_entries = [{ ...root, bbox: [1, 1, 4, 4] }, { ...root, return_pin: root.pin }];
  assert.deepEqual(result().power_entries, [], "Both distinct terminals and the accepted connector location are required");
});

test("an explicit project temperature on the schematic is saved with its source, not requested as user input", () => {
  const request = task(source, bom);
  const coverage = receipt(request.recognition.pages.flatMap(page => page.regions));
  const project_temperature = { scope: "project", source_id: source.id, region_id: "S1.0-0", bbox: [70, 20, 120, 15],
    quote: "Project ambient operating temperature: -20 to 65 C", tempMin: -20, tempMax: 65 };
  const extraction = { blocks: [block("1", source.id)], project_temperature };
  const result = () => analyzeCandidate(request, { coverage, extraction }).result;
  const { temperature } = createWorkspace(result()).conditions;
  assert.deepEqual(temperature.values, { tempMin: -20, tempMax: 65 });
  assert.equal(temperature.source.kind, "schematic");
  assert.equal(temperature.source.quote, project_temperature.quote);
  extraction.project_temperature = { ...project_temperature, scope: "device_rating" };
  assert.equal(createWorkspace(result()).conditions.temperature, undefined);
  extraction.project_temperature = { ...project_temperature, source_id: "BOM", region_id: "BOM.overview" };
  assert.equal(createWorkspace(result()).conditions.temperature, undefined);
});

test("explicit resubmission reads an old accepted model without inlet evidence once, without changing that archive", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-inlet-cache-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = recognitionSlot(root, "inlet-scope");
  const publish = (slot, model) => {
    fs.mkdirSync(slot.archiveDir, { recursive: true });
    const file = path.join(slot.archiveDir, "extraction.json");
    const data = JSON.stringify(model);
    fs.writeFileSync(file, data);
    fs.writeFileSync(path.join(slot.archiveDir, "task.json"), JSON.stringify({ recognition_version: 2, fingerprint: slot.fingerprint }));
    fs.writeFileSync(path.join(slot.archiveDir, "recognition-commit.json"), JSON.stringify({
      version: 2, status: "accepted", fingerprint: slot.fingerprint, digest: crypto.createHash("sha256").update(data).digest("hex"),
    }));
    return file;
  };
  const legacy = publish(old, { blocks: [block("1", source.id)] });
  const before = fs.readFileSync(legacy, "utf8");
  const next = recognitionSlot(root, "inlet-scope");
  assert.notEqual(next.fingerprint, old.fingerprint);
  const request = powerTask(source);
  const coverage = receipt(request.recognition.pages.flatMap(page => page.regions));
  const first = block("1", source.id);
  const checked = analyzeCandidate(request, { coverage, extraction: { blocks: [first], power_entries: [], power_checks: [powerCheck(first)] } }).result;
  assert.equal(checked.recognition.status, "accepted");
  const current = publish(next, checked);
  assert.equal(recognitionSlot(root, "inlet-scope").existingJson, current);
  assert.equal(fs.readFileSync(legacy, "utf8"), before);
});

test("paired supply and BOM input limits are reviewed once, retained even on an unsupported converter", () => {
  const request = powerTask(source, bom);
  const supported = block("1", source.id);
  const filter = block("FILTER", source.id, { topology: "input_protection_filter", output_net: "FILT" });
  filter.anchors[1] = { ...filter.anchors[1], net: "FILT" };
  const converter = block("DC", source.id, { topology: "isolated_dc_dc", input_net: "FILT" });
  converter.anchors[0] = { ...converter.anchors[0], net: "FILT" };
  const edge = { kind: "net_name", status: "confirmed", evidence: "Located wire from filter output to connector input",
    from: { ...filter.anchors[1], block_id: filter.id, source_id: source.id },
    to: { ...converter.anchors[0], block_id: converter.id, source_id: source.id } };
  const check = { ...powerCheck(converter, 90), component_ref: "U2",
    input_limit: { status: "confirmed", kind: "operating_input_voltage", min_v: 14, max_v: 160, unit: "V",
      source: { source_id: bom.id, region_id: "BOM.overview", bbox: [60, 120, 310, 18],
        bom_row_id: "row-dc", quote: "DC/DC CONVERTER 14-160V IN +5V OUT 30W TH" } } };
  const candidate = { coverage: receipt(request.recognition.pages.flatMap(page => page.regions)),
    extraction: { blocks: [supported], observed_stages: [filter, converter], observed_connections: [edge],
      inventory: [{ ref: "U2", source_id: source.id, region_id: "S1.0-0", bbox: [100, 90, 30, 30] }],
      power_checks: [powerCheck(supported), powerCheck(filter), { ...check, input: { status: "unclear" } }] },
    bom: { rows: [{ id: "row-dc", refs: ["U2"], quantity: 1, source: { source_id: bom.id, reference: "Fixture BOM item 48" } }] },
  };
  const first = analyzeCandidate(request, candidate);
  assert.deepEqual(first.result.blocks.map(item => item.id), ["1"]);
  assert.equal(first.result.drawing_structure.connections[0].return_evidence, undefined);
  assert.deepEqual(first.reviewTargets.map(item => item.id), ["S1.0-0"], "Only the circuit region containing the unresolved return is requested");
  assert.ok(first.reviewTargets[0].checks.some(item => item.label.includes("输入回流")));
  const correction = { coverage: receipt(first.reviewTargets), extraction: { blocks: [],
    power_checks: [{ stage_id: converter.id, source_id: source.id, input: check.input }],
    observed_connections: [{ ...edge, return_evidence: "Both located return pins share the same unlabeled conductor" }] } };
  const final = analyzeCandidate(request, candidate, correction, first.reviewTargets).result;
  assert.equal(final.recognition.status, "accepted");
  const saved = final.recognition.power_checks.find(item => item.stage_id === converter.id);
  assert.equal(saved.input.reference.net, undefined, "A named ground is not invented for a located reference pin");
  assert.equal(saved.input_limit.source.reference, "Fixture BOM item 48");
  assert.deepEqual([saved.input_limit.min_v, saved.input_limit.max_v], [14, 160]);
  assert.equal(final.external_inputs.length, 0, "A documented rating is never actual supply");
  assert.ok(final.drawing_structure.connections[0].return_evidence);
  candidate.extraction.power_checks[2].input_limit = {
    ...check.input_limit, source: { ...check.input_limit.source, quote: "Absolute maximum input 14-160 V" } };
  const rejected = analyzeCandidate(request, candidate);
  assert.equal(rejected.result.recognition.power_checks.find(item => item.stage_id === converter.id).input_limit.status, "unclear");
  assert.ok(rejected.reviewTargets.some(item => item.id === "BOM.overview"));
});

test("a fixed converter is accepted for specification lookup without assuming its return or enable state", () => {
  const request = powerTask(source);
  request.recognition.fixed_dc_dc_version = 1;
  const dc = block("DC7", source.id, { topology: "isolated_dc_dc_fixed", output_net: "RADIO_12",
    components: [{ role: "regulator", ref: "PS9", part: "PDC-2412S", bbox: [10, 10, 20, 20] }],
    fixed_dc_dc: { enable_wiring: "controlled", output_mode: "default", paired_ports: true,
      region_id: "S1.0-0", bbox: [8, 8, 35, 40], evidence: "Local sense and unused trim; EN wire is externally driven" } });
  dc.anchors[1].net = "RADIO_12";
  const successor = block("LDO2", source.id, { input_net: "RADIO_12" });
  successor.anchors[0].net = "RADIO_12";
  const edge = { kind: "net_name", status: "confirmed", evidence: "Positive conductor traced",
    from: { ...dc.anchors[1], block_id: dc.id, source_id: source.id },
    to: { ...successor.anchors[0], block_id: successor.id, source_id: source.id } };
  const check = { ...powerCheck(dc), component_ref: "PS9",
    control: { status: "confirmed", terminal: { pin: "EN", region_id: "S1.0-0", bbox: [40, 15, 5, 5] },
      evidence: "EN is driven by another circuit, not presumed on" } };
  const candidate = { coverage: receipt(request.recognition.pages.flatMap(page => page.regions)), extraction: {
    blocks: [dc, successor], observed_connections: [edge], power_checks: [check, powerCheck(successor, 105)],
  } };
  const initial = analyzeCandidate(request, candidate).result;
  assert.equal(initial.blocks.find(item => item.id === dc.id).fixed_dc_dc.enable_wiring, "controlled");
  assert.equal(initial.connections.length, 0, "A same-name positive conductor is not a calculated connection");
  edge.return_evidence = "Independently traced shared return for the output and the receiver";
  const paired = analyzeCandidate(request, candidate).result;
  assert.equal(paired.blocks.find(item => item.id === dc.id).fixed_dc_dc.paired_ports, true);
  assert.match(paired.connections[0].return_evidence, /shared return/);
  check.output = { status: "unclear" };
  const unpaired = analyzeCandidate(request, candidate).result;
  assert.equal(unpaired.blocks.find(item => item.id === dc.id).fixed_dc_dc.paired_ports, false);
  assert.equal(unpaired.connections.length, 0);
});

function auditedFixture(columns, refs = ["R6", "R9", "R10", "R27"], spec = null) {
  const request = powerTask(source, bom);
  const bbox = [40, 310, 640, 16], auditId = "BOM.row-38";
  const fields = [["item", "38"], ["refs", refs.join(", ")], ["quantity", String(refs.length)],
    ["listed_part", "796276"], ...columns];
  request.recognition.bom_evidence_version = 1;
  request.recognition.bom_audit = [{ source_id: bom.id, status: "verified", rows: [
    { id: auditId, refs, bbox, cells: fields.map(([key, text]) => ({ key, label: key, text, bbox })) },
    { id: "BOM.row-39", refs: ["U9"], bbox: [40, 340, 640, 16],
      cells: [{ key: "refs", label: "Designator", text: "U9", bbox: [40, 340, 640, 16] }] },
  ] }];
  const first = { id: "bom-2-38", refs, quantity: refs.length, listed_part: "796276",
    source: { source_id: bom.id, audit_row_id: auditId, bbox }, properties: spec || {}, notes: "As built",
    description: columns.find(([key]) => key === "description")?.[1] };
  const second = { id: "bom-2-39", refs: ["U9"], source: { source_id: bom.id, audit_row_id: "BOM.row-39" } };
  const ldo = block("1", source.id);
  return { request, first, second, bbox, candidate: {
    coverage: receipt(request.recognition.pages.flatMap(page => page.regions)), bom: { rows: [first, second] },
    extraction: { blocks: [ldo], power_checks: [powerCheck(ldo)],
      inventory: [{ ref: refs[0], source_id: source.id, region_id: "S1.0-0", bbox: [90, 100, 40, 14], value: 1600 }] },
  } };
}

test("missing BOM row and missing tolerance independently trigger a focused review and do not silently pass", () => {
  const spec = { value: 1500, tol: 0.01, rated_power_w: 2, package: "2512" };
  const { request, first, second, candidate, bbox } = auditedFixture(
    [["description", "RESISTOR 1.5K 2W 1% 2512 SMT"], ["notes", "As built"]], undefined, spec);
  const all = analyzeCandidate(request, candidate);
  assert.equal(all.result.recognition.status, "accepted");
  assert.equal(all.result.recognition.bom_audit[0].verified_rows, 2);
  for (const [rows, code] of [
    [[second], "bom_row_missing"],
    [[{ ...first, properties: { ...spec, tol: undefined } }, second], "bom_fields_missing"],
  ]) {
    const incomplete = analyzeCandidate(request, { ...candidate, bom: { rows } });
    assert.equal(incomplete.result.recognition.status, "partial");
    const target = incomplete.reviewTargets.find(target => target.source_id === "BOM");
    assert.ok(target.rect[3] < 60 && target.rect[1] <= bbox[1], "review targets the row, not the entire page");
    assert.equal(target.checks[0].code, code);
    if (code === "bom_fields_missing") assert.deepEqual(target.checks[0].fields, ["tol"]);
    assert.equal(incomplete.bom.rows.find(row => row.refs.includes("R27")).properties.tol.value, 0.01,
      "independent original data is retained even when the candidate omits it, without a verified row badge");
    const unsupportedCorrection = analyzeCandidate(request, { ...candidate, bom: { rows } },
      { coverage: [], bom: { rows: [first] } }, incomplete.reviewTargets);
    assert.equal(unsupportedCorrection.result.recognition.status, "partial");
    const fixed = analyzeCandidate(request, { ...candidate, bom: { rows } },
      { coverage: receipt(incomplete.reviewTargets), bom: { rows: [first] } }, incomplete.reviewTargets);
    assert.equal(fixed.result.recognition.status, "accepted");
    assert.equal(fixed.result.recognition.readable_regions, fixed.result.recognition.total_regions);
  }
  const workspace = createWorkspace(all.result, all.bom);
  const resistor = components(workspace).find(device => device.ref === "R6");
  const value = properties(workspace, resistor.id).find(field => field.key === "value");
  assert.equal(value.conflict, true);
  assert.deepEqual(value.candidates.map(item => item.value), [1600, 1500], "schematic and original BOM remain separate");
});

test("separate specification columns normalize without relying on vendor-specific description text", () => {
  const { request, candidate } = auditedFixture(
    [["package", "0603"], ["rated_power", "1/8 W"], ["tolerance", "±0.5%"], ["value", "4K7"], ["tcr", "50 ppm/C"]],
    ["R42"], { package: "0603", value: 4700, tol: 0.005, rated_power_w: 0.125, tcr_ppm: 50 });
  const { bom: result, result: extraction } = analyzeCandidate(request, candidate);
  assert.equal(extraction.recognition.status, "accepted");
  const row = result.rows.find(item => item.refs.includes("R42"));
  assert.equal(row.properties.value.value, 4700);
  assert.equal(row.properties.rated_power_w.value, 0.125);
  assert.equal(row.properties.tcr_ppm.source.quote, "50 ppm/C");
});

test("a declared image/text conflict keeps both sources and cannot create guaranteed BOM parameters", () => {
  const { request, first, second, candidate } = auditedFixture(
    [["description", "RESISTOR 1.5K 2W 1% 2512 SMT"]], undefined,
    { value: 1500, tol: 0.01, rated_power_w: 2, package: "2512" });
  const conflict = { ...first, source: { ...first.source, visual_status: "conflict",
    visual_quote: "RESISTOR 2K 2W 1% 2512 SMT" } };
  const input = { ...candidate, bom: { rows: [conflict, second] } };
  const flagged = analyzeCandidate(request, input);
  const row = flagged.bom.rows.find(r => r.refs.includes("R27"));
  assert.deepEqual(row.properties, {});
  assert.match(row.visual_evidence.quote, /2K/);
  assert.match(row.source_cells.find(cell => cell.key === "description").text, /1\.5K/);
  assert.ok(flagged.reviewTargets.some(region => region.checks?.some(check => check.code === "bom_visual_conflict")));
  const coverage = receipt(flagged.reviewTargets);
  const notConfirmed = analyzeCandidate(request, input, { coverage, bom: { rows: [first] } }, flagged.reviewTargets);
  assert.equal(notConfirmed.result.recognition.status, "partial");
  const matched = { ...first, source: { ...first.source, visual_status: "matched" } };
  const confirmed = analyzeCandidate(request, input, { coverage, bom: { rows: [matched] } }, flagged.reviewTargets);
  assert.equal(confirmed.result.recognition.status, "accepted");
});

test("a visually read scanned BOM cannot self-certify its coverage", () => {
  const { request, candidate } = auditedFixture([["description", "RESISTOR 1.5K 2W 1% 2512 SMT"]]);
  request.recognition.bom_audit[0] = { source_id: "BOM", status: "unverified", rows: [] };
  const first = analyzeCandidate(request, candidate);
  assert.ok(first.reviewTargets.some(target => target.source_id === bom.id && target.checks.some(check => check.code === "bom_source_unverified")));
  const final = analyzeCandidate(request, candidate, { coverage: receipt(first.reviewTargets), bom: candidate.bom }, first.reviewTargets);
  assert.equal(final.result.recognition.status, "partial");
  assert.equal(final.bom.rows[0].source.grade, "unverified");
  assert.equal(final.result.blocks.length, 1, "an independently supported circuit block remains available");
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
