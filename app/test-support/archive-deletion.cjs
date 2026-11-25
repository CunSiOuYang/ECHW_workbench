const { dialog } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

module.exports = async function verifyArchiveDeletion(win, root, engineHold) {
  const evaluate = (source) => win.webContents.executeJavaScript(source);
  const inbox = path.join(root, "copilot_inbox");
  const workbench = path.join(root, "copilot_outbox", "111111111111");
  const library = path.join(root, "library", "222222222222");
  const indexFile = path.join(root, "index.json");
  const source = path.join(root, "imported.pdf");
  const knowledge = path.join(root, "components_db.json");
  const pageCache = path.join(root, "pdf_pages", "abcdef123456", "page-2.png");
  fs.writeFileSync(source, "original PDF outside archive");
  fs.writeFileSync(knowledge, "{}");
  fs.writeFileSync(pageCache, "cached PDF page");
  fs.writeFileSync(indexFile, JSON.stringify({
    version: 1,
    entries: {
      "111111111111": { source_path: source, status: "analyzed", archive: "workbench" },
      "222222222222": {
        source_path: source + "#page=2", status: "analyzed", archive: "library",
        doc_fp: "abcdef123456", page_no: 2,
      },
      "999999999999": { source_path: source, status: "indexed", archive: null },
    },
  }));
  const ext = JSON.parse(fs.readFileSync(path.join(library, "extraction.json"), "utf8"));
  ext.blocks = [{ id: "B1", components: [{ ref: "U1", part: "DELETE_TEST_IC" }] }];
  fs.writeFileSync(path.join(library, "extraction.json"), JSON.stringify(ext));

  async function until(check) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Timed out waiting for archive deletion UI");
  }
  const remove = (fp, where) => evaluate(
    `window.wcca.deleteArchive(${JSON.stringify(fp)}, ${JSON.stringify(where)})`);
  const button = (fp, where) => `document.querySelector('[data-archive="${where}:${fp}"] .lib-delete')`;
  const messages = [];
  const responses = [];
  const originalDialog = dialog.showMessageBox;
  dialog.showMessageBox = async (_owner, options) => {
    messages.push(options);
    assert.equal(options.defaultId, 0);
    assert.equal(options.cancelId, 0);
    assert.deepEqual(options.buttons, ["取消", "永久删除"]);
    assert.match(options.detail, /不进入回收站/);
    assert.ok(responses.length, "A delete dialog must have an explicit test response");
    const response = responses.shift();
    return typeof response === "function" ? response() : { response };
  };
  try {
    await assert.rejects(remove("..", "library"), /位置或指纹无效/);
    await assert.rejects(remove("222222222222", ".."), /位置或指纹无效/);
    const link = path.join(root, "library", "333333333333");
    fs.symlinkSync(workbench, link, "junction");
    await assert.rejects(remove("333333333333", "library"), /链接或外部路径/);
    fs.unlinkSync(link);
    assert.equal(fs.existsSync(path.join(workbench, "extraction.json")), true);

    const pending = path.join(inbox, "222222222222.request.json");
    fs.writeFileSync(pending, "{}");
    try {
      await assert.rejects(remove("222222222222", "library"), /正在提取或分析/);
    } finally {
      fs.unlinkSync(pending);
    }
    engineHold.enabled = true;
    const analyzing = evaluate(`window.wcca.analyze(${JSON.stringify(path.join(library, "extraction.json"))}, {})`);
    await until(() => !!engineHold.callback);
    try {
      await assert.rejects(remove("222222222222", "library"), /正在提取或分析/);
    } finally {
      engineHold.enabled = false;
      engineHold.callback(null, "", "");
      engineHold.callback = null;
      await analyzing;
    }
    assert.equal(messages.length, 0, "Invalid or busy targets must never show a destructive prompt");

    await evaluate("document.querySelector('.tab[data-tab=\"library\"]').click()");
    await until(() => evaluate("document.querySelectorAll('.lib-delete').length === 2"));
    await evaluate(`for (const drawing of document.querySelectorAll(".lib-drawing:not([open])")) drawing.querySelector("summary").click()`);
    responses.push(0);
    await evaluate(`${button("111111111111", "workbench")}.click()`);
    await until(async () => messages.length === 1 &&
      await evaluate(`!${button("111111111111", "workbench")}.disabled`));
    assert.equal(fs.existsSync(workbench), true, "Cancel must preserve the whole archive");
    assert.equal(await evaluate("document.querySelector('.tab.active').dataset.tab"), "library");
    assert.equal(await evaluate("document.getElementById('json-path').textContent"),
      path.join(library, "extraction.json"), "Delete button must not open the underlying card");

    const originalRemove = fs.rmSync;
    fs.rmSync = (target, options) => {
      if (target === workbench) throw new Error("DELETE_PERMISSION_TEST");
      return originalRemove(target, options);
    };
    try {
      responses.push(1);
      await evaluate(`${button("111111111111", "workbench")}.click()`);
      await until(() => evaluate("document.getElementById('lib-results').textContent.includes('删除失败')"));
      assert.match(await evaluate("document.getElementById('lib-results').textContent"),
        /DELETE_PERMISSION_TEST/);
      assert.equal(fs.existsSync(workbench), true);
      assert.equal(JSON.parse(fs.readFileSync(indexFile, "utf8"))
        .entries["111111111111"].archive, "workbench");
    } finally {
      fs.rmSync = originalRemove;
    }

    responses.push(() => {
      fs.writeFileSync(pending, "{}");
      return { response: 1 };
    });
    try {
      await assert.rejects(remove("222222222222", "library"), /正在提取或分析/);
      assert.equal(fs.existsSync(library), true,
        "A task appearing during confirmation must prevent deletion");
    } finally {
      fs.unlinkSync(pending);
    }

    const savedIndex = fs.readFileSync(indexFile, "utf8");
    fs.writeFileSync(indexFile, "invalid index");
    responses.push(1);
    await assert.rejects(remove("222222222222", "library"), /JSON/);
    assert.equal(fs.existsSync(library), true, "Corrupt metadata must stop deletion before touching files");
    fs.writeFileSync(indexFile, savedIndex);

    await evaluate(`document.querySelector(".lib-tools").open = true;
      document.getElementById("lib-device-search").value = "DELETE_TEST_IC";
      document.getElementById("lib-device-search").dispatchEvent(new Event("input"));`);
    await until(() => evaluate("document.getElementById('lib-device-results').textContent.includes('命中 1 条')"));
    responses.push(1);
    await evaluate(`${button("222222222222", "library")}.click()`);
    await until(async () => !fs.existsSync(library) &&
      await evaluate("document.querySelectorAll('.lib-archive').length === 1"));
    await until(() => evaluate("document.getElementById('lib-device-results').textContent.includes('未找到')"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const workspace = await evaluate(`({
      json: document.getElementById("json-text").value,
      jsonPath: document.getElementById("json-path").textContent,
      saveDisabled: document.getElementById("btn-save-json").disabled,
      analyzeDisabled: document.getElementById("btn-analyze").disabled,
      report: document.getElementById("report").textContent.trim(),
      overlayCleared: overlay.img === null && overlay.data === null
        && Object.keys(overlay.results).length === 0 && overlay.components.length === 0
    })`);
    assert.equal(workspace.json, "");
    assert.equal(workspace.jsonPath, "");
    assert.equal(workspace.saveDisabled, true);
    assert.equal(workspace.analyzeDisabled, true);
    assert.equal(workspace.overlayCleared, true);
    assert.equal(workspace.report, "报告生成后显示在这里");
    let index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    assert.equal(index.entries["222222222222"], undefined);
    assert.equal(index.entries["111111111111"].archive, "workbench");
    assert.equal(index.entries["999999999999"].status, "indexed");
    assert.equal(fs.existsSync(workbench), true);
    assert.equal(fs.readFileSync(source, "utf8"), "original PDF outside archive");
    assert.equal(fs.readFileSync(knowledge, "utf8"), "{}");
    assert.equal(fs.readFileSync(pageCache, "utf8"), "cached PDF page");

    const duplicate = path.join(root, "library", "111111111111");
    fs.cpSync(workbench, duplicate, { recursive: true });
    responses.push(1);
    const deletedWorkbench = await remove("111111111111", "workbench");
    assert.equal(deletedWorkbench.ok, true);
    assert.equal(fs.existsSync(workbench), false);
    assert.equal(fs.existsSync(duplicate), true, "Only the selected location may be removed");
    index = JSON.parse(fs.readFileSync(indexFile, "utf8"));
    assert.equal(index.entries["111111111111"].archive, "library");
    responses.push(1);
    const deletedLibrary = await remove("111111111111", "library");
    assert.equal(deletedLibrary.ok, true);
    assert.equal(fs.existsSync(duplicate), false);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(indexFile, "utf8")).entries),
      ["999999999999"]);
    await evaluate("document.getElementById('btn-lib-refresh').click()");
    await until(() => evaluate("document.getElementById('lib-grid').textContent.includes('暂无档案')"));
    assert.equal(await evaluate("document.getElementById('lib-stats').textContent"),
      "0 份原图 · 0 个识图档案");
    assert.equal(responses.length, 0);
    console.log("ARCHIVE_DELETION_OK");
  } finally {
    dialog.showMessageBox = originalDialog;
  }
};
