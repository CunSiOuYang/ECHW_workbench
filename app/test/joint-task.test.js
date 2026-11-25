const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { submitJointTask } = require("../joint-task");

test("joint submission is one idempotent content-addressed task with preserved originals", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-joint-task-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, "a.png");
  const b = path.join(root, "b.jpg");
  const duplicate = path.join(root, "duplicate.png");
  fs.writeFileSync(a, "synthetic A");
  fs.writeFileSync(b, "synthetic B");
  fs.copyFileSync(a, duplicate);
  const size = () => ({ width: 120, height: 80 });
  assert.throws(() => submitJointTask(root, [a, duplicate], size), /不足两张/);
  assert.throws(() => submitJointTask(root, [a, path.join(root, "missing.png")], size), /ENOENT/);
  assert.equal(fs.existsSync(path.join(root, "copilot_inbox")), false,
    "Validate all images before publishing any request");
  const first = submitJointTask(root, [a, duplicate, b], size);
  assert.equal(first.sources.length, 2);
  const requestPath = path.join(root, "copilot_inbox", `${first.fingerprint}.request.json`);
  const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
  assert.equal(request.type, "joint");
  assert.equal(request.sources.length, 2);
  assert.deepEqual(fs.readFileSync(request.sources[1].image), fs.readFileSync(b));
  const again = submitJointTask(root, [b, a], size);
  assert.equal(again.fingerprint, first.fingerprint);
  assert.equal(again.alreadyQueued, true);
  assert.deepEqual(again.sources, first.sources);
  assert.equal(fs.readdirSync(path.join(root, "copilot_inbox")).length, 1);
  fs.writeFileSync(path.join(first.archiveDir, "extraction.json"), "{}");
  fs.unlinkSync(requestPath);
  const cached = submitJointTask(root, [a, b], size);
  assert.equal(cached.alreadyDone, true);
  assert.equal(fs.readdirSync(path.join(root, "copilot_inbox")).length, 0);
});

test("PDF joint sources preserve original page provenance and reuse the whole task only", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-pdf-joint-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, "page-2.png");
  const b = path.join(root, "page-5.png");
  fs.writeFileSync(a, "synthetic PDF page A");
  fs.writeFileSync(b, "synthetic PDF page B");
  const size = () => ({ width: 120, height: 100 });
  const pdf = { doc_fp: "abcdef123456", name: "power.pdf", page_nos: [2, 5] };
  const first = submitJointTask(root, [a, b], size, pdf);
  assert.deepEqual(first.sources.map(source => source.pdf), [
    { doc_fp: pdf.doc_fp, name: "power.pdf", page_no: 2 },
    { doc_fp: pdf.doc_fp, name: "power.pdf", page_no: 5 },
  ]);
  assert.equal(first.sources[1].name, "power.pdf · 第 5 页");
  const reversed = submitJointTask(root, [b, a], size, { ...pdf, page_nos: [5, 2] });
  assert.equal(reversed.fingerprint, first.fingerprint);
  assert.equal(reversed.alreadyQueued, true);
  assert.deepEqual(reversed.sources, first.sources);
  const images = submitJointTask(root, [a, b], size);
  assert.notEqual(images.fingerprint, first.fingerprint,
    "PDF page identity must not disappear when an image-only task already exists");
  const otherPages = submitJointTask(root, [a, b], size, { ...pdf, page_nos: [2, 6] });
  assert.notEqual(otherPages.fingerprint, first.fingerprint);
  fs.writeFileSync(path.join(first.archiveDir, "extraction.json"), "{}");
  const cached = submitJointTask(root, [a, b], size, pdf);
  assert.equal(cached.alreadyDone, true);
  assert.deepEqual(cached.sources, first.sources);
});

test("identical PDF page images remain separate sheet locations with validated page IDs", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-pdf-identity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, "page-1.png");
  const b = path.join(root, "page-3.png");
  fs.writeFileSync(a, "identical page pixels");
  fs.copyFileSync(a, b);
  const size = () => ({ width: 120, height: 100 });
  const pdf = { doc_fp: "abcdef123456", name: "power.pdf", page_nos: [1, 3] };
  for (const page_nos of [[1], [1, 1], [0, 3], [1, "3"]]) {
    assert.throws(() => submitJointTask(root, [a, b], size, { ...pdf, page_nos }), /页码无效/);
  }
  assert.equal(fs.existsSync(path.join(root, "copilot_inbox")), false);
  const result = submitJointTask(root, [a, b], size, pdf);
  assert.equal(result.sources.length, 2);
  assert.equal(result.sources[0].fingerprint, result.sources[1].fingerprint);
  assert.notEqual(result.sources[0].id, result.sources[1].id);
  assert.notEqual(result.sources[0].file, result.sources[1].file);
});

test("circuit and BOM page purposes are preserved and are part of task identity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-page-purpose-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ["circuit.png", "bom.png"].map(name => path.join(root, name));
  files.forEach((file, index) => fs.writeFileSync(file, "page" + index));
  const size = () => ({ width: 100, height: 80 });
  const first = submitJointTask(root, files, size, null, ["circuit", "bom"]);
  assert.deepEqual(first.sources.map(source => source.purpose), ["circuit", "bom"]);
  const different = submitJointTask(root, files, size, null, ["circuit", "circuit"]);
  assert.notEqual(different.fingerprint, first.fingerprint);
  assert.throws(() => submitJointTask(root, files, size, null, ["bom", "bom"]), /电路图/);
  const request = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", first.fingerprint + ".request.json"), "utf8"));
  assert.match(request.note, /bom\.json/);
});

test("sources from separate PDF documents keep their own page provenance", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-mixed-docs-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ["diagram.png", "table.png"].map(name => path.join(root, name));
  files.forEach(file => fs.writeFileSync(file, "same pixels"));
  const metadata = [
    { name: "circuit.pdf page 2", pdf: { doc_fp: "111111111111", page_no: 2, name: "circuit.pdf" } },
    { name: "bom.pdf page 1", pdf: { doc_fp: "222222222222", page_no: 1, name: "bom.pdf" } },
  ];
  const result = submitJointTask(root, files, () => ({ width: 100, height: 80 }), null, ["circuit", "bom"], metadata);
  assert.equal(result.sources.length, 2);
  assert.notEqual(result.sources[0].id, result.sources[1].id);
  assert.deepEqual(result.sources.map(source => source.pdf), metadata.map(source => source.pdf));
});

test("optional PDF hints attach to their deduplicated source IDs without changing archive identity", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-pdf-hint-task-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, "sheet.png"), b = path.join(root, "bom.png");
  fs.writeFileSync(a, "fixture sheet"); fs.writeFileSync(b, "fixture BOM");
  const size = () => ({ width: 100, height: 80 });
  const sheet = { name: "sheet.pdf", doc_fp: "111111111111", page_no: 2 };
  const table = { name: "bom.pdf", doc_fp: "222222222222", page_no: 2 };
  const roles = ["circuit", "circuit", "bom"];
  const metadata = [{ pdf: sheet, localHint: { ...sheet, text: { refs: ["U1"], explicit_parts: [] } } },
    { pdf: sheet }, { pdf: table, localHint: { ...table, text: { reason: "no_text" } } }];
  const result = submitJointTask(root, [a, a, b], size, null, roles, metadata);
  const file = path.join(root, "copilot_inbox", result.fingerprint + ".request.json");
  const request = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(request.local_pdf.pages.map(page => [page.source_id, page.doc_fp, page.status]), [
    [result.sources[0].id, sheet.doc_fp, "ready"], [result.sources[1].id, table.doc_fp, "fallback"],
  ]);
  const manifestPath = path.join(result.archiveDir, "task.json");
  const manifest = fs.readFileSync(manifestPath, "utf8");
  assert.equal(JSON.parse(manifest).local_pdf, undefined);
  assert.deepEqual(JSON.parse(manifest).sources, result.sources);
  fs.writeFileSync(path.join(result.archiveDir, "extraction.json"), "{}");
  fs.unlinkSync(file);
  const cached = submitJointTask(root, [a, b], size, null, ["circuit", "bom"], [{ pdf: sheet }, { pdf: table }]);
  assert.equal(cached.fingerprint, result.fingerprint);
  assert.equal(cached.alreadyDone, true);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), manifest);
  assert.equal(fs.existsSync(file), false);
});

test("resubmitting a legacy empty recognition creates a separate task once and keeps the original archive", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-joint-detail-retry-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = [path.join(root, "circuit.png"), path.join(root, "bom.png")];
  for (const [index, file] of files.entries()) fs.writeFileSync(file, `synthetic page ${index}`);
  const run = () => submitJointTask(root, files, () => ({ width: 120, height: 80 }), null, ["circuit", "bom"]);
  const first = run();
  const inbox = path.join(root, "copilot_inbox");
  fs.unlinkSync(path.join(inbox, first.fingerprint + ".request.json"));
  const manifestPath = path.join(first.archiveDir, "task.json");
  const { recognition_version, ...legacy } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const oldInput = JSON.stringify({ sources: legacy.sources, blocks: [{ id: "B1" }] });
  const legacyModel = path.join(first.archiveDir, "extraction.json");
  fs.writeFileSync(manifestPath, JSON.stringify(legacy));
  fs.writeFileSync(legacyModel, oldInput);
  assert.equal(run().fingerprint, first.fingerprint, "Submissions reuse a legacy nonempty model");
  const empty = JSON.stringify({ sources: legacy.sources, blocks: [], inventory: [{ ref: "U1" }] });
  fs.writeFileSync(legacyModel, empty);
  fs.writeFileSync(path.join(first.archiveDir, "workspace.json"), "old history");
  const retry = run();
  assert.notEqual(retry.fingerprint, first.fingerprint);
  assert.equal(retry.alreadyDone, false);
  assert.deepEqual(retry.sources, first.sources, "Original source IDs and uses must remain stable");
  assert.equal(run().alreadyQueued, true, "Repeated submissions while pending must not fork another task");
  fs.writeFileSync(path.join(retry.archiveDir, "extraction.json"), empty);
  fs.unlinkSync(path.join(inbox, retry.fingerprint + ".request.json"));
  assert.equal(run().fingerprint, retry.fingerprint, "Reuse the completed new attempt without looping");
  assert.equal(run().alreadyDone, true);
  assert.equal(fs.readFileSync(legacyModel, "utf8"), empty);
  assert.equal(fs.readFileSync(path.join(first.archiveDir, "workspace.json"), "utf8"), "old history");
});
