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
