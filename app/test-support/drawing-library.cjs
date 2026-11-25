const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { WorkspaceStore } = require("../workspace-store");

module.exports = async function verifyDrawingLibrary(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  async function until(check) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await evaluate(check)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for library UI: ${check}`);
  }
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
  const doc = "dddddddddddd", simple = "111111111112", joint = "222222222223";
  const name = "主电路.PDF";
  const extraction = { source_image: "test drawing", blocks: [
    { id: "B1", name: "Fixture LDO", topology: "ldo_fixed", components: [], test_points: [] },
  ] };
  const one = path.join(root, "copilot_outbox", simple);
  fs.mkdirSync(one);
  write(path.join(one, "extraction.json"), extraction);
  fs.writeFileSync(path.join(one, "original.png"), image);
  const multi = path.join(root, "library", joint);
  fs.mkdirSync(path.join(multi, "sources"), { recursive: true });
  const sources = [[doc, name, 2, "circuit"], [doc, name, 6, "circuit"], ["eeeeeeeeeeee", "独立物料表.pdf", 1, "bom"]]
    .map(([doc_fp, name, page_no, purpose], index) => ({
      id: `S${index + 1}`, file: `sources/sheet-${index + 1}.png`, name, purpose,
      width: 32, height: 16, pdf: { doc_fp, name, page_no },
    }));
  for (const source of sources) fs.writeFileSync(path.join(multi, source.file), image);
  const jointFile = path.join(multi, "extraction.json");
  write(jointFile, { ...extraction, schema_version: 2, sources, connections: [], external_inputs: [] });
  write(path.join(multi, "task.json"), { schema_version: 2, fingerprint: joint, sources });
  write(path.join(multi, "bom.json"), { rows: [] });
  fs.mkdirSync(path.join(root, "copilot_outbox", "333333333333"));
  const index = path.join(root, "index.json");
  write(index, { version: 1, entries: {
    [simple]: { doc_fp: doc, doc_name: name, page_no: 2, status: "analyzed" },
    "333333333333": { source_path: "C:\\fixture\\只登记.png", status: "indexed" },
  } });
  const store = new WorkspaceStore(root);
  const workspace = await store.analyze(jointFile, 0, { mode: "strict" }, async ({ run }) => ({
    _analysis_status: "unavailable", _model: run.extraction, B1: [], _issues: [
      { block_id: "B1", severity: "risk", code: "output_current_rating_exceeded", reason: "Fixture overload" },
      { block_id: "B1", code: "missing_input", reason: "Fixture missing input" },
    ],
  }));
  store.deliver(jointFile, workspace.check.id);
  const saved = [index, ...[one, multi].flatMap(directory =>
    fs.readdirSync(directory, { recursive: true }).map(item => path.join(directory, item)).filter(item => fs.statSync(item).isFile()))];
  const snapshot = () => saved.map(file => [fs.statSync(file).mtimeMs, fs.readFileSync(file).toString("base64")]);
  const before = snapshot();

  await evaluate('document.querySelector(".tab[data-tab=library]").click()');
  await until('document.getElementById("lib-stats").textContent === "3 份原图 · 4 个识图档案"');
  await evaluate(`const searchDrawings = name => {
    const input = document.getElementById("lib-search");
    input.value = name;
    input.dispatchEvent(new Event("input"));
  };
  searchDrawings("只登记");`);
  assert.match(await evaluate('document.getElementById("lib-grid").textContent'), /没有匹配/);
  await evaluate('searchDrawings("主电路.pdf")');
  await until('document.querySelectorAll(".lib-drawing").length === 1');
  assert.equal(await evaluate('document.querySelector(".lib-drawing-title").textContent'), name);
  await evaluate('document.querySelector(".lib-drawing > summary").click()');
  assert.equal(await evaluate('document.querySelector(".lib-drawing").open'), true);
  const readScope = key => `document.querySelector('.lib-archive[data-archive="${key}"]')`;
  assert.match(await evaluate(`${readScope(`workbench:${simple}`)}.textContent`), /第 2 页[\s\S]*仅识图 · 未评估/);
  assert.match(await evaluate(`${readScope(`library:${joint}`)}.textContent`), /第 2、6 页 · BOM：独立物料表\.pdf 第 1 页/);
  assert.match(await evaluate(`${readScope(`library:${joint}`)}.textContent`), /1 项风险 · 1 项未评估/);
  assert.doesNotMatch(await evaluate('document.getElementById("lib-grid").textContent'), /无风险|工作台|图纸柜/);
  win.setContentSize(760, 700);
  await until("innerWidth === 760");
  assert.equal(await evaluate("document.querySelector('.drawing-library').scrollWidth <= innerWidth"), true);
  await evaluate(`${readScope(`library:${joint}`)}.querySelector(".lib-open").click()`);
  await until(`WorkflowUI.state.file === ${JSON.stringify(jointFile)} && document.querySelector(".tab.active").dataset.tab === "flow"`);
  assert.equal(await evaluate("WorkflowUI.state.currentId"), workspace.check.id);
  const reportAction = `document.querySelector('[data-workflow-action="report"]')`;
  assert.equal(await evaluate(`Boolean(${reportAction}?.getClientRects().length && !${reportAction}.disabled)`), true,
    await evaluate('document.getElementById("log").textContent'));
  await evaluate(`${reportAction}.click()`);
  try { await until('document.getElementById("generated-report").open'); }
  catch (error) { throw new Error(await evaluate('document.getElementById("log").textContent'), { cause: error }); }
  assert.match(await evaluate('document.getElementById("generated-report-content").textContent'), /1 项风险，1 项未评估/);
  assert.deepEqual(snapshot(), before, "Listing, opening and viewing the report must not write archive data");
  assert.equal(fs.existsSync(path.join(one, "workspace.json")), false);
  assert.deepEqual(fs.readdirSync(path.join(root, "copilot_inbox")).filter(file => file.endsWith(".request.json")), []);
  console.log("DRAWING_LIBRARY_OK");
};
