const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { listDrawingLibrary } = require("../drawing-library");
const { WorkspaceStore } = require("../workspace-store");

const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const model = { source_image: "fixture", blocks: [{ id: "B1", components: [], test_points: [] }] };
const pdf = (doc_fp, name, page_no, purpose = "circuit") => ({ pdf: { doc_fp, name, page_no }, purpose });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-drawing-library-unit-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const store = new WorkspaceStore(root);
  const entries = {};
  return {
    root, store, entries,
    archive(fp, options = {}) {
      const folder = path.join(root, options.folder || "copilot_outbox", fp);
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, "extraction.json");
      write(file, { ...model, ...(options.sources ? { sources: options.sources } : {}) });
      if (options.index) entries[fp] = options.index;
      if (options.date) fs.utimesSync(file, options.date, options.date);
      return file;
    },
    list: () => listDrawingLibrary(root, entries, store),
  };
}

test("groups saved PDF scopes by document identity, not file name or disk location", t => {
  const f = fixture(t);
  const a = "a".repeat(12), b = "b".repeat(12), bom = "c".repeat(12);
  f.archive("111111111111", { index: {
    doc_fp: b, doc_name: "Later preview.pdf", page_no: 9,
    drawing_source: { doc_fp: a, doc_name: "Power.pdf", page_no: 2 },
  } });
  f.archive("222222222222", { folder: "library", date: new Date(Date.now() + 60000),
    sources: [pdf(bom, "Assembly.pdf", 1, "bom"), pdf(a, "Power.pdf", 6), pdf(a, "Power.pdf", 2)],
  });
  f.archive("333333333333", { index: { doc_fp: b, source_path: "C:\\project\\Power.pdf#page=5", page_no: 5 } });
  for (const fp of ["444444444444", "555555555555"]) {
    f.archive(fp, { index: { source_path: "C:\\legacy\\Power.pdf", status: "analyzed" } });
  }
  f.entries["666666666666"] = { source_path: "C:\\project\\Not recognized.png", status: "indexed" };
  fs.mkdirSync(path.join(f.root, "copilot_outbox", "666666666666"));

  const catalog = f.list();
  assert.equal(catalog.archiveCount, 5);
  assert.equal(catalog.drawings.length, 4, "Same name without the same document ID does not merge");
  const drawing = catalog.drawings[0];
  assert.equal(drawing.name, "Power.pdf");
  assert.deepEqual(drawing.archives.map(record => [record.where, record.scope]), [
    ["library", "第 2、6 页 · BOM：Assembly.pdf 第 1 页"],
    ["workbench", "第 2 页"],
  ]);
  assert.equal(catalog.drawings.some(row => row.name === "Assembly.pdf"), false, "BOM-only sources are not drawings");
  assert.equal(catalog.drawings.some(row => row.name === "Not recognized.png"), false);
});

test("a joint scope is linked to each verified drawing without cloning the archive", t => {
  const f = fixture(t);
  const sha = "d".repeat(64);
  f.archive(sha.slice(0, 12), { index: { source_path: "C:\\project\\Input.png" } });
  f.archive("777777777777", {
    sources: [{ name: "Input.png", fingerprint: sha }, pdf("e".repeat(12), "Output.pdf", 4)],
  });
  const { archiveCount, drawings } = f.list();
  assert.equal(archiveCount, 2);
  assert.equal(drawings.length, 2);
  const input = drawings.find(row => row.name === "Input.png");
  const output = drawings.find(row => row.name === "Output.pdf");
  assert.equal(input.archives.length, 2);
  const [joint] = output.archives;
  assert.equal(joint.scope, "第 4 页 · 联合 2 份原图");
  assert.equal(input.archives.find(record => record.key === joint.key).scope, "图纸 · 联合 2 份原图");
});

test("a saved diagnostic assessment counts like its report; recognition and unverified legacy never imply no risk", async t => {
  const f = fixture(t);
  const file = f.archive("111111111111");
  await f.store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "complete", _issues: [], B1: [{ tp_id: "TP1", warnings: [] }],
  }));
  const check = await f.store.analyze(file, 0, { mode: "strict" }, async () => ({
    _analysis_status: "unavailable", B1: [], _issues: [
      { block_id: "B1", code: "output_current_rating_exceeded", severity: "risk", reason: "Fixture overload" },
      { block_id: "B1", code: "missing_input", reason: "Fixture missing input" },
    ],
  }));
  const delivered = f.store.deliver(file, check.check.id);
  assert.equal(check.runs.length, 1);
  const workspaceFile = path.join(path.dirname(file), "workspace.json");
  write(workspaceFile, { ...check, revision: check.revision + 1 });
  const workBefore = fs.readFileSync(workspaceFile);
  const reportBefore = fs.readFileSync(delivered.path);
  const recognized = f.archive("222222222222");
  const legacy = f.archive("333333333333");
  fs.writeFileSync(path.join(path.dirname(legacy), "wcca.md"), "# Saved legacy report");
  write(path.join(path.dirname(legacy), "wcca.json"), { _model: { ...model, source_image: "different" }, B1: [{ warnings: ["Old warning"] }] });
  const verified = f.archive("444444444444");
  write(path.join(path.dirname(verified), "wcca.json"), { _model: model, _analysis_status: "partial", B1: [], _issues: [
    { block_id: "B1", code: "missing_input", reason: "Only diagnostics" },
  ] });

  const entries = Object.fromEntries(f.list().drawings.flatMap(row => row.archives).map(record => [record.fp, record.assessment]));
  assert.deepEqual(entries["111111111111"], {
    kind: "assessed", risks: delivered.summary.risks.length, unassessed: delivered.summary.unassessed.length, stale: true,
  });
  assert.equal(entries["111111111111"].risks, 1, "The current diagnostic check supersedes the older numeric run");
  assert.deepEqual(entries["222222222222"], { kind: "recognized" });
  assert.deepEqual(entries["333333333333"], { kind: "report-only" });
  assert.deepEqual(entries["444444444444"], { kind: "assessed", risks: 0, unassessed: 1, stale: false });
  assert.deepEqual(fs.readFileSync(workspaceFile), workBefore);
  assert.deepEqual(fs.readFileSync(delivered.path), reportBefore);
  assert.equal(fs.existsSync(path.join(path.dirname(recognized), "workspace.json")), false);
});
