const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { WorkspaceStore } = require("../workspace-store");

module.exports = async function verifyArchiveRestore(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  const store = new WorkspaceStore(root);
  const scan = directory => Object.fromEntries(fs.readdirSync(directory, { recursive: true }).map(name => {
    const file = path.join(directory, name);
    const stat = fs.statSync(file);
    return [name, stat.isFile() ? [stat.mtimeMs, fs.readFileSync(file).toString("base64")] : null];
  }));
  const inbox = path.join(root, "copilot_inbox");
  const model = { source_image: "archive-fixture", blocks: [{ id: "B1", name: "Fixture LDO", topology: "ldo_fixed",
    components: [{ ref: "U1", part: "FIXTURE-LDO", role: "regulator", bbox: [0, 0, 1, 1] }], test_points: [{ id: "TP1" }] }] };
  const unavailable = { _analysis_status: "unavailable", _issues: [
    { block_id: "B1", code: "missing_parameters", scope: "component", component_ref: "U1", reason: "Fixture diagnostic" },
  ], B1: [] };
  for (const [index, type] of ["modern-run", "legacy-diagnostics", "legacy-with-check", "report-only", "different-model", "unassessed"].entries()) {
    const fp = "a11ce000000" + index;
    const directory = path.join(root, "library", fp);
    const file = path.join(directory, "extraction.json");
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(model));
    if (type !== "report-only") fs.writeFileSync(path.join(directory, "original.png"), image);
    if (["legacy-diagnostics", "legacy-with-check", "different-model"].includes(type)) {
      const _model = type === "different-model" ? { ...model, source_image: "other board" } : model;
      fs.writeFileSync(path.join(directory, "wcca.json"), JSON.stringify({ ...unavailable, _model,
        ...(type === "different-model" ? { B1: [{ tp_id: "TP1", nominal: 42 }] } : {}) }));
    }
    if (type.startsWith("legacy-") || ["report-only", "different-model"].includes(type)) {
      fs.writeFileSync(path.join(directory, "wcca.md"), "# Original archive report\n\nDo not regenerate this text.");
    }
    if (type === "legacy-with-check") await store.analyze(file, 0, { mode: "strict" }, async () => unavailable);
    if (type === "modern-run") {
      await store.analyze(file, 0, { mode: "strict" }, async () => ({
        _analysis_status: "complete", _issues: [], B1: [{ tp_id: "TP1", block_id: "B1", nominal: 5 }],
      }));
      fs.mkdirSync(path.join(directory, "reports"));
      fs.writeFileSync(path.join(directory, "reports", "round-1.md"), "# Saved immutable report");
    }
    const before = scan(directory);
    await evaluate(`openArchiveCard({ fp: ${JSON.stringify(fp)}, where: "library" })`);
    assert.equal(await evaluate("WorkflowUI.state.file"), file);
    assert.equal(await evaluate("WorkflowUI.state.automatic"), null);
    assert.equal(await evaluate("WorkflowUI.state.workspace.enrichment?.job || null"), null);
    if (type === "modern-run") {
      assert.equal(await evaluate('overlay.results["B1:TP1"].nominal'), 5);
      await evaluate('document.getElementById("btn-generate-report").onclick()');
      assert.match(await evaluate('document.getElementById("generated-report-content").textContent'), /Saved immutable report/);
    } else {
      assert.deepEqual(await evaluate("Object.keys(overlay.results)"), []);
      assert.equal(await evaluate("WorkflowUI.state.workspace.runs.length"), 0);
      if (type === "legacy-diagnostics") {
        assert.equal(await evaluate("WorkflowUI.state.currentId"), "legacy");
        assert.match(await evaluate('document.getElementById("schematic-title").textContent'), /旧版归档.*历史只读/);
        assert.equal(await evaluate("overlay.issues.B1.reason"), "Fixture diagnostic");
        assert.equal(await evaluate('document.getElementById("p-temp-min").value'), "");
      }
      if (type !== "unassessed") {
        await evaluate('document.querySelector("[data-workflow-action=original-report]").onclick()');
        const report = await evaluate('document.getElementById("generated-report-content").textContent');
        assert.match(report, /Do not regenerate this text/);
        if (type === "different-model") assert.match(report, /未能与原识别模型核对/);
      }
    }
    await evaluate('if (document.getElementById("generated-report").open) document.getElementById("report-close").click()');
    assert.deepEqual(scan(directory), before, "Open and report view must not alter original files, workspace, reports or history");
    assert.deepEqual(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")), []);
  }
  assert.doesNotMatch(await evaluate('document.getElementById("log").textContent'), /调用 Python 校验/);
  console.log("ARCHIVE_RESTORE_OK");
};
