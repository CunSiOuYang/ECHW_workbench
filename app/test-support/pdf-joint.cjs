const { dialog } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { makePdf } = require("./preview-switching.cjs");
const { makeModel } = require("./joint-analysis.cjs");

module.exports = async function verifyPdfJoint(win, root) {
  win.hide();
  const evaluate = async source => {
    try {
      return await win.webContents.executeJavaScript(source);
    } catch (error) {
      throw new Error(`PDF UI evaluation failed: ${source}\n${error.message}`);
    }
  };
  const pdfPath = path.join(root, "joint-power.pdf");
  fs.writeFileSync(pdfPath, makePdf([[100, 120], [120, 140], [140, 160]]));
  const originalDialog = dialog.showOpenDialog;
  const originalMessage = dialog.showMessageBox;
  const inbox = path.join(root, "copilot_inbox");
  const requests = () => fs.readdirSync(inbox).filter(name => name.endsWith(".request.json"));
  async function until(check, timeout = 10000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("PDF joint UI timed out: " +
      await evaluate('document.getElementById("log").textContent'));
  }
  const importPdf = () => evaluate('document.getElementById("btn-pick-pdf").onclick()');
  const rendered = () => until(() => evaluate("pdfState.pages.length === 3 && pdfState.pages.every(page => page.hiSaved)"));
  try {
    dialog.showOpenDialog = async options => {
      assert.equal(options.properties.includes("multiSelections"), false, "This change keeps one-PDF import");
      return { canceled: false, filePaths: [pdfPath] };
    };
    await importPdf();
    await rendered();
    assert.equal(win.webContents.getBackgroundThrottling(), false);
    assert.equal(win.isVisible(), false, "PDF rendering must finish with the real app window hidden");
    await evaluate('document.getElementById("pdf-close").onclick()');
    assert.equal(requests().length, 0, "Canceling the popup cannot submit analysis");
    assert.equal(await evaluate('document.getElementById("btn-copilot").disabled'), true);
    const docFp = await evaluate("pdfState.docFp");
    const firstPage = path.join(root, "pdf_pages", docFp, "page-1.png");
    const thirdPage = path.join(root, "pdf_pages", docFp, "page-3.png");
    const singleFp = crypto.createHash("sha256").update(fs.readFileSync(firstPage))
      .digest("hex").slice(0, 12);
    const singleDir = path.join(root, "library", singleFp);
    fs.mkdirSync(singleDir);
    fs.copyFileSync(firstPage, path.join(singleDir, "original.png"));
    fs.writeFileSync(path.join(singleDir, "extraction.json"), JSON.stringify({
      source_image: singleFp + ".png", blocks: [], analysis_note: "Cached single page fixture",
    }));

    await evaluate(`globalThis.heldPdfLibrary = pdfjsLib;
      globalThis.resumePdfPage = null;
      globalThis.pdfjsLib = { ...pdfjsLib, getDocument: options => ({
        promise: globalThis.heldPdfLibrary.getDocument(options).promise.then(doc => ({
          numPages: doc.numPages,
          getPage: async no => {
            if (no === 1) await new Promise(resolve => { globalThis.resumePdfPage = resolve; });
            return doc.getPage(no);
          },
          destroy: () => doc.destroy()
        }))
      }) };
      void 0;`);
    await importPdf();
    await until(() => evaluate("typeof globalThis.resumePdfPage === 'function'"));
    assert.equal(await evaluate('document.getElementById("pdf-confirm").disabled'), true);
    await evaluate(`document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-1").click();
      document.getElementById("pdf-card-3").click();
      globalThis.resumePdfPage();
      globalThis.pdfjsLib = globalThis.heldPdfLibrary;
      void 0;`);
    await rendered();
    assert.deepEqual(await evaluate("pdfState.pages.filter(page => page.selected).map(page => page.no)"), [1, 3],
      "Finishing rendering must preserve selections made during rendering");
    assert.equal(await evaluate("pdfState.pages[0].analyzed"), true);
    assert.equal(await evaluate('document.getElementById("pdf-card-1").getAttribute("aria-checked")'), "true",
      "Previously analyzed upstream pages remain selected");
    assert.equal(await evaluate('document.getElementById("pdf-confirm").disabled'), false);
    assert.match(await evaluate('document.getElementById("pdf-confirm").textContent'), /确定选择（2 页）/);
    assert.match(await evaluate('document.getElementById("pdf-render-status").textContent'), /PDF 渲染完成/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [])`), /有效且不重复/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 1])`), /有效且不重复/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 0])`), /页码无效/);
    fs.renameSync(thirdPage, thirdPage + ".held");
    try {
      await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 3])`), /缓存已丢失/);
      assert.equal(requests().length, 0, "Missing pages must fail before publishing a partial task");
    } finally {
      fs.renameSync(thirdPage + ".held", thirdPage);
    }
    await evaluate('document.getElementById("pdf-confirm").onclick()');
    assert.equal(requests().length, 0, "The PDF popup only confirms selection");
    assert.equal(await evaluate('document.getElementById("pdf-modal").style.display'), "none");
    assert.equal(await evaluate('document.getElementById("btn-copilot").textContent'), "开始 WCCA 分析");
    assert.equal(await evaluate('document.getElementById("btn-copilot").disabled'), false);
    await evaluate(`document.getElementById("btn-pdf-pages").onclick();
      document.getElementById("pdf-select-all").onclick();
      document.getElementById("pdf-close").onclick();`);
    assert.deepEqual(await evaluate("state.pdfSelection.pageNos"), [1, 3],
      "Canceling selection changes must preserve the previously confirmed pages");
    assert.deepEqual(await evaluate("pdfState.pages.filter(page => page.selected).map(page => page.no)"), [1, 3]);
    assert.equal(requests().length, 0);
    await evaluate('document.getElementById("source-list").children[1].click()');
    await until(() => evaluate('document.getElementById("image-preview").naturalWidth === 280'));
    await evaluate('document.getElementById("btn-copilot").onclick()');
    assert.equal(requests().length, 1);
    const requestPath = path.join(inbox, requests()[0]);
    const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
    assert.equal(request.type, "joint");
    assert.deepEqual(request.sources.map(source => source.pdf.page_no), [1, 3]);
    assert.equal(request.sources[0].pdf.doc_fp, docFp);
    assert.equal(request.sources[1].pdf.name, "joint-power.pdf");
    assert.notEqual(request.fingerprint, singleFp);
    const dir = path.join(root, "copilot_outbox", request.fingerprint);
    const task = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 2);
    assert.equal(await evaluate('document.getElementById("json-path").textContent'), "");
    await evaluate('document.getElementById("source-list").children[1].click()');
    await until(() => evaluate('document.getElementById("image-preview").naturalWidth === 280'));
    assert.match(await evaluate('document.getElementById("image-path").textContent'), /第 3 页$/);
    const originalRename = fs.renameSync;
    let injectedLock = false;
    let queued;
    fs.renameSync = (from, to) => {
      if (!injectedLock && to === path.join(root, "index.json")) {
        injectedLock = true;
        const error = new Error("PDF_INDEX_READER_LOCK");
        error.code = "EPERM";
        throw error;
      }
      return originalRename(from, to);
    };
    try {
      queued = await evaluate(`window.wcca.pdfSendPages("${docFp}", [3, 1])`);
    } finally {
      fs.renameSync = originalRename;
    }
    assert.equal(injectedLock, true, "Exercise transient Windows index locking during batch submission");
    assert.equal(queued.alreadyQueued, true);
    assert.equal(queued.fingerprint, request.fingerprint);
    assert.equal(requests().length, 1);
    const previousIndex = fs.readFileSync(path.join(root, "index.json"), "utf8");
    fs.renameSync = (from, to) => {
      if (to === path.join(root, "index.json")) {
        const error = new Error("PDF_INDEX_PERSISTENT_LOCK");
        error.code = "EPERM";
        throw error;
      }
      return originalRename(from, to);
    };
    try {
      await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 3])`),
        /PDF_INDEX_PERSISTENT_LOCK/, "Persistent write errors must be reported, not treated as success");
      assert.equal(fs.readFileSync(path.join(root, "index.json"), "utf8"), previousIndex);
    } finally {
      fs.renameSync = originalRename;
    }

    const model = makeModel(task.sources, request.fingerprint);
    model.connections[0].kind = "cross_reference";
    model.connections[0].evidence = "Sheet 1 POWER_OUT connects to sheet 3 POWER_IN";
    const jsonPath = path.join(dir, "extraction.json");
    fs.writeFileSync(jsonPath, JSON.stringify(model, null, 2));
    await until(() => evaluate('document.getElementById("json-text").value.includes("POWER_OUT")'));
    await until(() => evaluate('overlay.canvas.width === 280 && overlay.components.length === 4'));
    assert.equal(await evaluate("overlay.sourceId"), task.sources[1].id,
      "Incoming joint results must retain the page already being previewed");
    assert.equal(await evaluate('document.getElementById("image-preview").naturalWidth'), 280);
    assert.match(await evaluate('document.getElementById("overlay-sheets").children[1].textContent'), /第 3 页$/);
    fs.unlinkSync(requestPath);
    win.webContents.send("outbox-json", path.join(singleDir, "extraction.json"));
    await until(() => evaluate('document.getElementById("log").textContent.includes("其他任务已完成")'));
    assert.equal(await evaluate('document.getElementById("json-path").textContent'), jsonPath);
    await evaluate(`const selection = document.querySelector("#joint-connections select");
      selection.value = "confirmed"; selection.onchange(); void 0;`);
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => evaluate('overlay.results["B2:TP1"]?.eva_max === -4.3'));
    const results = JSON.parse(fs.readFileSync(path.join(dir, "wcca.json"), "utf8"));
    assert.equal(results.B2[0].eva_min, -5.1);
    assert.match(await evaluate('document.getElementById("report").textContent'), /joint-power.pdf · 第 3 页/);
    await evaluate(`globalThis.reportEchoMutations = 0;
      globalThis.reportEchoObserver = new MutationObserver(records => { globalThis.reportEchoMutations += records.length; });
      globalThis.reportEchoObserver.observe(document.getElementById("report"),
        { childList: true, subtree: true, characterData: true });`);
    await evaluate(`handleOutboxJson(${JSON.stringify(jsonPath)})`);
    assert.equal(await evaluate("globalThis.reportEchoMutations"), 0,
      "Own JSON-save notifications must not clear and reload an already displayed report");
    await evaluate("globalThis.reportEchoObserver.disconnect()");
    assert.equal(await evaluate('document.getElementById("image-preview").naturalWidth'), 280);
    await evaluate('document.getElementById("source-list").children[0].click()');
    await until(() => evaluate('overlay.canvas.width === 200 && document.getElementById("image-preview").naturalWidth === 200'));
    await evaluate('document.getElementById("overlay-sheets").children[1].click()');
    await until(() => evaluate('overlay.canvas.width === 280 && document.getElementById("image-preview").naturalWidth === 280'));
    assert.equal(await evaluate('document.querySelector("#source-list button.active").dataset.sourceId'), task.sources[1].id);
    await evaluate('document.querySelector("#joint-connections button").click()');
    await until(() => evaluate('overlay.canvas.width === 200 && document.getElementById("image-preview").naturalWidth === 200'));
    await evaluate(`Array.from(document.querySelectorAll("#report-tps button"))
      .find(button => button.textContent.startsWith("B2")).click()`);
    await until(() => evaluate('overlay.canvas.width === 280 && overlay.hoverComp?.ref === "TP1"'));
    assert.equal(await evaluate('document.getElementById("image-preview").naturalWidth'), 280);
    await evaluate('document.getElementById("btn-copilot").onclick()');
    assert.equal(requests().length, 0, "A completed joint task is reused without independent page requests");
    assert.equal(await evaluate("overlay.sourceId"), task.sources[1].id);
    await evaluate('document.getElementById("btn-archive").onclick()');
    const archivedDir = path.join(root, "library", request.fingerprint);
    await until(() => fs.existsSync(archivedDir) && !fs.existsSync(dir));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(archivedDir, "task.json"), "utf8")).sources, task.sources);

    await importPdf();
    await rendered();
    await evaluate(`document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-1").click();
      document.getElementById("pdf-confirm").onclick()`);
    assert.equal(requests().length, 0);
    assert.equal(await evaluate('document.getElementById("json-path").textContent'), "");
    assert.equal(await evaluate('document.getElementById("btn-copilot").textContent'), "开始 WCCA 分析");
    await evaluate('document.getElementById("btn-copilot").onclick()');
    await until(() => evaluate(`document.getElementById("json-path").textContent === ${JSON.stringify(path.join(singleDir, "extraction.json"))}`));
    await until(() => evaluate('overlay.canvas.width === 200 && document.getElementById("image-preview").naturalWidth === 200'));
    assert.equal(requests().length, 0, "A cached single page is actually opened, not just logged as skipped");
    assert.match(await evaluate('document.getElementById("image-path").textContent'), /第 1 页$/);
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 0);

    await evaluate(`globalThis.pdfjsLib = { ...globalThis.heldPdfLibrary, getDocument: options => ({
      promise: globalThis.heldPdfLibrary.getDocument(options).promise.then(doc => ({
        numPages: doc.numPages,
        getPage: no => {
          if (no === 2) throw new Error("PDF_RENDER_TEST_FAILURE");
          return doc.getPage(no);
        },
        destroy: () => doc.destroy()
      }))
    }) }; void 0;`);
    await importPdf();
    await until(() => evaluate('pdfState.pages[0]?.hiSaved && pdfState.pages[2]?.hiSaved && !!pdfState.pages[1]?.error'));
    assert.equal(await evaluate('document.getElementById("pdf-confirm").disabled'), true);
    assert.match(await evaluate('document.getElementById("pdf-selection").textContent'), /渲染失败/);
    await evaluate('document.getElementById("pdf-card-2").click()');
    assert.equal(await evaluate('document.getElementById("pdf-confirm").disabled'), false,
      "A failed unselected page must not block other fully rendered selected pages");
    await evaluate(`document.getElementById("pdf-close").onclick();
      globalThis.pdfjsLib = globalThis.heldPdfLibrary; void 0;`);

    await evaluate(`openArchiveCard({ fp: "${request.fingerprint}", where: "library" })`);
    await until(() => evaluate('document.getElementById("overlay-sheets").children.length === 2 && overlay.canvas.width === 200'));
    await evaluate('document.getElementById("source-list").children[1].click()');
    await until(() => evaluate('overlay.canvas.width === 280 && document.getElementById("image-preview").naturalWidth === 280'));
    assert.match(await evaluate('document.getElementById("report").textContent'), /joint-power.pdf · 第 3 页/,
      "Reopening an archived task must restore its own report, not the previously loaded page report");
    await importPdf();
    await rendered();
    await evaluate(`document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-1").click();
      document.getElementById("pdf-card-3").click();
      document.getElementById("pdf-confirm").onclick()`);
    await evaluate('document.getElementById("btn-copilot").onclick()');
    assert.deepEqual(await evaluate("state.pdfSelection?.pageNos || null"), [1, 3],
      await evaluate('document.getElementById("log").textContent'));
    assert.equal(requests().length, 0);
    dialog.showMessageBox = async (_owner, options) => {
      assert.deepEqual(options.buttons, ["取消", "永久删除"]);
      return { response: 1 };
    };
    for (const fp of [singleFp, request.fingerprint]) {
      await evaluate(`(async () => {
        const result = await window.wcca.deleteArchive("${fp}", "library");
        clearDeletedArchive(result);
      })()`);
    }
    assert.equal(fs.existsSync(pdfPath), true);
    assert.equal(fs.existsSync(firstPage), true, "Deleting a joint archive must not delete PDF page cache");
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 0);
    assert.equal(await evaluate('document.getElementById("btn-copilot").disabled'), true,
      "Deleting the current PDF archive must clear its submission selection");
    const backgroundPdf = path.join(root, "background-14-pages.pdf");
    fs.writeFileSync(backgroundPdf, makePdf(Array.from({ length: 14 }, () => [1683, 1190])));
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [backgroundPdf] });
    win.hide();
    await importPdf();
    await until(() => evaluate('pdfState.pages.length === 14 && pdfState.pages.every(page => page.hiSaved)'), 30000);
    assert.equal(win.isVisible(), false);
    assert.match(await evaluate('document.getElementById("pdf-render-status").textContent'), /PDF 渲染完成（14 页）/);
    assert.deepEqual(await evaluate('pdfState.pages.map(page => page.hiSaved)'), Array(14).fill(true));
    assert.equal(requests().length, 0, "Rendering fourteen full-size pages must not submit tasks");
    await evaluate('document.getElementById("pdf-confirm").onclick()');
    assert.equal(requests().length, 0, "Confirming fourteen pages must still not enqueue work");
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 14);
    assert.equal(await evaluate(`Array.from(document.querySelectorAll("#source-list img"))
      .every(img => img.getAttribute("src").startsWith("data:image/png;base64,"))`), true,
    "PDF preview strips must reuse small thumbnails instead of decoding every full-resolution page");
    console.log("MANY_PAGE_BACKGROUND_OK");
    console.log("PDF_JOINT_OK");
  } finally {
    dialog.showOpenDialog = originalDialog;
    dialog.showMessageBox = originalMessage;
    await evaluate(`if (globalThis.heldPdfLibrary) globalThis.pdfjsLib = globalThis.heldPdfLibrary;
      void 0;`);
  }
};
