const { dialog } = require("electron");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { makePdf } = require("./preview-switching.cjs");
const { makeModel } = require("./joint-analysis.cjs");

async function verifyPdfPreparation(win, root) {
    const pdf = makePdf(Array.from({ length: 14 }, () => [1683, 1190]));
    win.hide();
    const samples = [];
    for (let trial = 0; trial < 3; trial++) {
      const file = path.join(root, `selection-timing-${trial}.pdf`);
      fs.writeFileSync(file, `${pdf}% Timing trial ${trial}\n`);
      const sample = await win.webContents.executeJavaScript(`(async () => {
        const originalLibrary = pdfjsLib;
        const rendered = [];
        const wrapped = new WeakSet();
        globalThis.pdfjsLib = { ...originalLibrary, getDocument(options) {
          const task = originalLibrary.getDocument(options);
          return { destroy: () => task.destroy(), promise: task.promise.then(doc => {
            const getPage = doc.getPage.bind(doc);
            doc.getPage = async no => {
              const page = await getPage(no);
              if (!wrapped.has(page)) {
                wrapped.add(page);
                const render = page.render.bind(page);
                page.render = options => {
                  if (options.viewport.scale === 2) rendered.push(no);
                  return render(options);
                };
              }
              return page;
            };
            return doc;
          }) };
        } };
        const until = async check => {
          const deadline = performance.now() + 20000;
          while (!check()) {
            if (performance.now() >= deadline) throw new Error($("log").textContent);
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        };
        try {
          const start = performance.now();
          await selectPdf(${JSON.stringify(file)});
          await until(() => pdfState.pages[0]?.thumbnail);
          const firstThumbnailMs = Math.round(performance.now() - start);
          $("pdf-select-none").onclick();
          $("pdf-card-1").click();
          $("pdf-card-14").click();
          await until(() => !$("pdf-confirm").disabled);
          const canConfirmMs = Math.round(performance.now() - start);
          const beforeConfirmation = [...rendered];
          await $("pdf-confirm").onclick();
          await until(() => state.pdfSelection?.pageNos.join() === "1,14");
          const sample = { firstThumbnailMs, canConfirmMs, readyMs: Math.round(performance.now() - start),
            beforeConfirmation, rendered: [...rendered], docFp: pdfState.docFp };
          if (${trial === 2}) {
            rendered.length = 0;
            await selectPdf(${JSON.stringify(file)});
            await until(() => pdfState.pages[0]?.thumbnail);
            $("pdf-select-none").onclick();
            $("pdf-card-1").click();
            $("pdf-card-14").click();
            await $("pdf-confirm").onclick();
            await until(() => state.pdfSelection?.pageNos.join() === "1,14");
            sample.warmRenders = rendered;
          }
          return sample;
        } finally {
          globalThis.pdfjsLib = originalLibrary;
        }
      })()`);
      const directory = path.join(root, "pdf_pages", sample.docFp);
      const sizes = [1, 14].map(no => {
        const file = fs.readFileSync(path.join(directory, `page-${no}.png`));
        return [file.readUInt32BE(16), file.readUInt32BE(20)];
      });
      assert.deepEqual(sizes, [[3366, 2380], [3366, 2380]]);
      assert.deepEqual(sample.beforeConfirmation, [], "Sorting must not render any page in high resolution");
      assert.deepEqual(sample.rendered, [1, 14], "Only the two confirmed pages may be rendered in high resolution");
      if (trial === 2) assert.deepEqual(sample.warmRenders, [], "Reopening the same PDF reuses matching recognition-size rasters");
      const cachePages = fs.readdirSync(directory).filter(name => /^page-\d+\.png$/.test(name)).sort();
      assert.deepEqual(cachePages, ["page-1.png", "page-14.png"]);
      samples.push({ ...sample, cachePages: cachePages.length });
    }
    assert.equal(fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json")).length, 0);
    console.log("PDF_PREPARE_TIMINGS " + JSON.stringify(samples));
    console.log("PDF_PREPARATION_OK");
}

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
  const rendered = () => until(() => evaluate("pdfState.pages.length === 3 && pdfState.pages.every(page => page.thumbnail)"));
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
    assert.equal(fs.existsSync(firstPage), false, "Canceling inspection must not create high-resolution cache files");
    await evaluate(`document.getElementById("btn-pdf-pages").onclick();
      document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-1").click();
      document.getElementById("pdf-confirm").onclick()`);
    const singleFp = crypto.createHash("sha256").update(fs.readFileSync(firstPage))
      .digest("hex").slice(0, 12);
    const singleDir = path.join(root, "library", singleFp);
    fs.mkdirSync(singleDir);
    fs.copyFileSync(firstPage, path.join(singleDir, "original.png"));
    fs.writeFileSync(path.join(singleDir, "extraction.json"), JSON.stringify({
      source_image: singleFp + ".png", blocks: [], analysis_note: "Cached single page fixture",
    }));

    await evaluate(`(() => {
      const doc = pdfState.doc, getPage = doc.getPage.bind(doc);
      globalThis.cancelledPdfRaster = false;
      globalThis.holdingPdfRaster = false;
      doc.getPage = async no => {
        const page = await getPage(no);
        if (no === 2) {
          const render = page.render.bind(page);
          page.render = options => {
            if (options.viewport.scale !== 2) return render(options);
            let reject;
            const promise = new Promise((_resolve, failure) => { reject = failure; });
            globalThis.holdingPdfRaster = true;
            return { promise, cancel() { globalThis.cancelledPdfRaster = true; reject(new Error("fixture cancellation")); } };
          };
        }
        return page;
      };
      $("btn-pdf-pages").onclick();
      $("pdf-select-all").onclick();
    })()`);
    const cancelPreparation = evaluate('$("pdf-confirm").onclick()');
    await until(() => evaluate("globalThis.holdingPdfRaster"));
    await evaluate('$("pdf-close").onclick()');
    await cancelPreparation;
    assert.equal(await evaluate("globalThis.cancelledPdfRaster"), true);
    assert.deepEqual(await evaluate("state.pdfSelection.pageNos"), [1], "Canceling preparation restores the last confirmed selection");
    assert.equal(fs.existsSync(thirdPage), false, "Canceling a render must not advance to the next selected page");
    assert.equal(requests().length, 0);

    await evaluate(`globalThis.heldPdfLibrary = pdfjsLib;
      globalThis.resumePdfPage = null;
      globalThis.pdfjsLib = { ...pdfjsLib, getDocument: options => ({
        promise: globalThis.heldPdfLibrary.getDocument(options).promise.then(doc => ({
          numPages: doc.numPages,
          getPage: async no => {
            if (no === 1 && !globalThis.resumePdfPage) await new Promise(resolve => { globalThis.resumePdfPage = resolve; });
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
    assert.match(await evaluate('document.getElementById("pdf-render-status").textContent'), /PDF 缩略图就绪/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [])`), /有效且不重复/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 1])`), /有效且不重复/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 0])`), /页码无效/);
    await assert.rejects(evaluate(`window.wcca.pdfSendPages("${docFp}", [1, 3])`), /尚未渲染完成/);
    assert.equal(requests().length, 0, "Missing pages must fail before publishing a partial task");
    const cachedBefore = fs.statSync(firstPage).mtimeMs;
    // A previous import of the same page as a BOM can have a different raster size.
    await evaluate(`(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 8;
      return window.wcca.pdfSavePage("${docFp}", 3, canvas.toDataURL("image/png").split(",")[1], ${JSON.stringify(pdfPath)});
    })()`);
    await evaluate('document.getElementById("pdf-confirm").onclick()');
    assert.equal(fs.statSync(firstPage).mtimeMs, cachedBefore, "Reusing a matching cached raster must not rewrite it");
    assert.equal(fs.readFileSync(thirdPage).readUInt32BE(16), 280, "Do not use a wrong-sized cache image for schematic recognition");
    assert.equal(fs.existsSync(path.join(root, "pdf_pages", docFp, "page-2.png")), false);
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
    await until(() => evaluate('pdfState.pages[0]?.thumbnail && pdfState.pages[2]?.thumbnail && !!pdfState.pages[1]?.previewError'));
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
    await until(() => evaluate('pdfState.pages.length === 14 && pdfState.pages.every(page => page.thumbnail)'), 30000);
    assert.equal(win.isVisible(), false);
    assert.match(await evaluate('document.getElementById("pdf-render-status").textContent'), /PDF 缩略图就绪（14 页）/);
    assert.deepEqual(await evaluate('pdfState.pages.filter(page => page.hiSaved).map(page => page.no)'), []);
    await evaluate(`document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-1").click();
      document.getElementById("pdf-card-14").click();
      document.getElementById("pdf-confirm").onclick()`);
    assert.deepEqual(await evaluate('pdfState.pages.filter(page => page.hiSaved).map(page => page.no)'), [1, 14]);
    assert.equal(requests().length, 0, "Confirming pages must still not enqueue work");
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 2);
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
module.exports.verifyPdfPreparation = verifyPdfPreparation;

module.exports.verifyLocalPdfHints = async function verifyLocalPdfHints(win, root) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  const inbox = path.join(root, "copilot_inbox");
  const requests = () => fs.readdirSync(inbox).filter(name => name.endsWith(".request.json"));
  const circuit = path.join(root, "vector-circuit.pdf");
  const bom = path.join(root, "vector-bom.pdf");
  const sizes = [600, 400];
  const circuitBytes = makePdf([sizes, sizes, sizes], [
    [[20, 360, "U10"], [220, 330, "R12"], [20, 310, "MPN: TEST-LDO42"], [20, 270, "RAW-UNLABELED93"]],
    [[20, 360, "U999"]],
    [],
  ]);
  const bomRules = [10, 83, 120, 260, 580].map(x => `${x} 280 m ${x} 350 l S\n`).join("") +
    [375, 350, 327, 306, 280].map(y => `10 ${y} m 580 ${y} l S\n`).join("");
  const bomBytes = makePdf([sizes, sizes], [
    [[22, 360, "Item Number"], [96, 360, "Qty"], [134, 360, "Part Number"], [300, 360, "Part Reference"],
      [60, 340, "15"], [300, 340, "C1, C3"],
      [60, 320, "16"], [134, 320, "3 068061"], [300, 320, "U5"],
      [96, 296, "8"], [134, 296, "7 011111"], [300, 296, "R1, R2"]],
    [[20, 360, "U987"]],
  ], [bomRules + "BT /F1 10 Tf 1 0 0 1 112 340 Tm [(2) -330 (068055)] TJ ET\n"]);
  fs.writeFileSync(circuit, circuitBytes);
  fs.writeFileSync(bom, bomBytes);
  const until = async predicate => {
    const deadline = Date.now() + 10000;
    while (!(await predicate())) {
      if (Date.now() >= deadline) throw new Error(await evaluate('$("log").textContent'));
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  };
  await evaluate(`selectPdf(${JSON.stringify(circuit)})`);
  await until(() => evaluate('Boolean(pdfState.pages[0]?.thumbnail)'));
  assert.equal(await evaluate("pdfState.pages.some(page => page.localHint)"), false, "Thumbnail browsing does not read the optional text layer");
  await evaluate(`$("pdf-select-none").onclick(); $("pdf-card-1").click(); $("pdf-card-3").click(); $("pdf-confirm").onclick()`);
  assert.deepEqual(await evaluate("pdfState.pages.map(page => Boolean(page.localHint))"), [true, false, true]);
  const previousDialog = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [bom] });
    await evaluate('$("btn-add-bom").onclick()');
  } finally { dialog.showOpenDialog = previousDialog; }
  assert.equal(await evaluate("state.additionalSources.length"), 2);
  await evaluate(`(() => {
    const select = document.querySelectorAll("#source-list select")[3];
    select.value = "ignore"; select.dispatchEvent(new Event("change"));
  })()`);
  assert.deepEqual(requests(), [], "Preprocessing cannot dispatch recognition");
  await evaluate('$("btn-copilot").onclick()');
  const [filename] = requests();
  assert.ok(filename, "The actual submit action publishes a request");
  const requestFile = path.join(inbox, filename);
  const request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
  assert.equal(request.type, "joint");
  const [page1, blank, table] = request.local_pdf.pages;
  assert.deepEqual(request.local_pdf.pages.map(page => [page.page_no, page.purpose, page.status]), [
    [1, "circuit", "ready"], [3, "circuit", "fallback"], [1, "bom", "partial"],
  ]);
  assert.deepEqual(page1.refs, ["U10", "R12"]);
  assert.deepEqual(page1.explicit_manufacturer_parts, ["TEST-LDO42"]);
  assert.equal(blank.reason, "no_text");
  assert.notEqual(page1.doc_fp, table.doc_fp, "Separate PDFs may both use page 1 without cross-association");
  assert.deepEqual(table.rows.map(row => ({ refs: row.refs, listed_part: row.listed_part, quantity: row.quantity })), [
    { refs: ["C1", "C3"], listed_part: "068055", quantity: 2 },
    { refs: ["U5"], listed_part: "3 068061", quantity: undefined },
  ]);
  assert.equal(table.skipped_lines, 1);
  const directory = path.join(root, "copilot_outbox", request.fingerprint);
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, "task.json"), "utf8"));
  assert.deepEqual(manifest.sources, request.sources.map(({ image, ...source }) => source));
  assert.equal(manifest.local_pdf, undefined);
  assert.equal(fs.existsSync(path.join(directory, "bom.json")), false, "Hints do not create the verified BOM");
  assert.equal(fs.existsSync(path.join(directory, "extraction.json")), false);
  assert.equal(fs.readFileSync(circuit, "utf8"), circuitBytes);
  assert.equal(fs.readFileSync(bom, "utf8"), bomBytes);
  assert.match(await evaluate('$("log").textContent'), /\[PDF 预处理\] 2\/3 页有可用文本线索，提取 2 条 BOM 行/);

  await until(() => JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8")).task_progress?.request_id === request.fingerprint);
  fs.unlinkSync(requestFile);
  await until(() => evaluate('$("system-status").textContent.includes("就绪")'));
  await evaluate(`selectPdf(${JSON.stringify(circuit)})`);
  await until(() => evaluate('Boolean(pdfState.pages[0]?.thumbnail)'));
  await evaluate(`$("pdf-select-none").onclick(); $("pdf-card-1").click(); $("pdf-confirm").onclick()`);
  await evaluate('$("btn-copilot").onclick()');
  const singleFile = path.join(inbox, requests()[0]);
  const single = JSON.parse(fs.readFileSync(singleFile, "utf8"));
  assert.deepEqual(single.local_pdf.pages.map(page => [page.source_id, page.page_no, page.refs]), [["single", 1, ["U10", "R12"]]]);
  const entry = JSON.parse(fs.readFileSync(path.join(root, "index.json"), "utf8")).entries[single.fingerprint];
  assert.deepEqual(entry.drawing_source, {
    source_path: `${circuit}#page=1`, doc_fp: single.doc_fp, doc_name: path.basename(circuit), page_no: 1,
  });
  await until(() => JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8")).task_progress?.request_id === single.fingerprint);
  fs.unlinkSync(singleFile);
  console.log("LOCAL_PDF_HINTS_OK");
};

module.exports.verifyPdfUpstream = async function verifyPdfUpstream(win, root) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  const inbox = path.join(root, "copilot_inbox");
  const file = path.join(root, "synthetic-cascaded-supply.pdf");
  const paper = [380, 260];
  const pdf = makePdf([paper, paper, paper], [
    [[20, 220, "U1"], [90, 190, "RAIL_A"], [180, 140, "PWR_A"], [20, 140, "VIN 12V +/-10%"], [265, 20, "SHEET 8 OF 17"]],
    [[20, 220, "U2"], [90, 190, "RAIL_A FROM SHEET 8"], [180, 140, "PWR_A"], [250, 170, "TP7"], [265, 20, "SHEET 9 OF 17"]],
    [[20, 220, "U99"], [90, 190, "RAIL_A"], [265, 20, "SHEET 1 OF 17"]],
  ]);
  fs.writeFileSync(file, pdf);
  const requests = () => fs.readdirSync(inbox).filter(name => name.endsWith(".request.json"));
  const until = async predicate => {
    const deadline = Date.now() + 12000;
    while (!(await predicate())) {
      if (Date.now() >= deadline) throw new Error(await evaluate('$("log").textContent'));
      await new Promise(resolve => setTimeout(resolve, 45));
    }
  };
  await evaluate(`selectPdf(${JSON.stringify(file)})`);
  await until(() => evaluate("Boolean(pdfState.pages[0]?.thumbnail)"));
  assert.equal(await evaluate('[...document.querySelectorAll("#pdf-grid .pdf-exclusion")]' +
    '.some(button => button.getClientRects().length > 0)'), false,
  "Ordinary page selection must not show per-page exclusion controls");
  await evaluate('$("pdf-select-none").onclick(); $("pdf-card-2").click(); $("pdf-confirm").onclick()');
  assert.deepEqual(await evaluate("pdfState.pages.filter(page => page.hiSaved).map(page => page.no)"), [2]);
  assert.deepEqual(requests(), []);
  await evaluate('$("btn-copilot").onclick()');
  assert.equal(requests().length, 1);
  const request = JSON.parse(fs.readFileSync(path.join(inbox, requests()[0]), "utf8"));
  assert.equal(request.type, "joint", "The selected downstream page and its named upstream sheet must be submitted together");
  assert.deepEqual(request.sources.map(source => source.pdf.page_no).sort(), [1, 2],
    "Printed sheet 8 is PDF page 1; the unrelated same-net page must not be added");
  const [upstream, downstream] = [...request.sources].sort((a, b) => a.pdf.page_no - b.pdf.page_no);
  assert.deepEqual(upstream.pdf.upstream_reference, { from_page_no: 2, reference: "RAIL_A FROM SHEET 8" });
  assert.deepEqual(await evaluate("pdfState.pages.filter(page => page.hiSaved).map(page => page.no)"), [1, 2]);
  assert.match(await evaluate('$("pdf-render-status").textContent'), /自动补看 PDF 第 1 页/);

  let monitor;
  await until(() => {
    monitor = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
    return monitor.task_progress?.request_id === request.fingerprint;
  });
  const invoke = (mode, extra = []) => new Promise((resolve, reject) => {
    const args = ["-NoProfile", "-NonInteractive", "-File", path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"),
      "-Mode", mode, "-DataRoot", root, "-SessionId", monitor.session_id, "-RequestId", request.fingerprint,
      "-DispatchId", monitor.task_progress.dispatch_id, ...extra];
    execFile("powershell.exe", args, { encoding: "utf8", timeout: 18000 }, (error, stdout) => {
      if (error) reject(new Error(stdout, { cause: error }));
      else {
        try { resolve(JSON.parse(stdout)); } catch (failure) { reject(failure); }
      }
    });
  });
  const claim = await invoke("Claim");
  assert.equal(claim.result, "CLAIMED");
  const model = makeModel([upstream, downstream], request.fingerprint);
  delete model.sources;
  const [b2, b1] = model.blocks;
  b1.output_net = b2.input_net = "RAIL_A";
  b1.test_points = [];
  b2.test_points[0].id = "TP7";
  model.external_inputs[0].reference = "Synthetic PDF page 1: VIN 12V +/-10%";
  const { nominal, tolerance, reference } = model.external_inputs[0];
  model.external_inputs[0].source = { kind: "schematic", verified: true, reference, values: { nominal, tolerance } };
  const inlet = { ref: "J1", source_id: b1.source_id, region_id: `${b1.source_id}.overview`, bbox: [15, 222, 20, 20],
    drawing_kind: "connector", functional_areas: ["input_power"] };
  model.inventory = [...(model.inventory || []), inlet];
  model.power_entries = [{ ...inlet, pin: "1", return_pin: "2", net: b1.input_net, reference_net: "GND_IN",
    target_ids: [b1.id], evidence: "Synthetic board inlet feeds B1 directly; its return is GND_IN" }];
  const port = (block, kind, bbox) => ({
    block_id: block.id, source_id: block.source_id, kind, ref: "PWR_A", pin: kind,
    net: kind === "input" ? block.input_net : block.output_net, region_id: `${block.source_id}.overview`, bbox,
  });
  b1.anchors = [port(b1, "input", [40, 222, 100, 18]), port(b1, "output", [180, 122, 72, 20])];
  b2.anchors = [port(b2, "input", [180, 122, 218, 20]), port(b2, "output", [500, 162, 40, 20])];
  model.power_checks = [b1, b2].map(stage => ({
    stage_id: stage.id, source_id: stage.source_id,
    input: { status: "confirmed", reference: { pin: "INPUT RETURN", bbox: [30, 260, 12, 12],
      region_id: `${stage.source_id}.overview`, ...(stage === b1 ? { net: "GND_IN" } : {}) },
    evidence: "Synthetic input trace and return" },
    output: { status: "confirmed", reference: { pin: "OUTPUT RETURN", bbox: [300, 160, 12, 12],
      region_id: `${stage.source_id}.overview` }, evidence: "Synthetic output trace and return" },
    control: { status: "not_applicable" }, input_limit: { status: "not_provided" },
  }));
  delete b1.components[0].locations;
  model.connections = [{
    id: "fixture-link", kind: "cross_reference", evidence: "Synthetic PWR_A marks on pages 1 and 2",
    from: { ...port(b1, "output", [360, 224, 64, 20]), cross_ref: "PWR_A" },
    to: { ...port(b2, "input", [360, 224, 64, 20]), cross_ref: "PWR_A" },
  }];
  const candidate = path.join(claim.candidate_dir, "candidate-1.json");
  fs.writeFileSync(`${candidate}.tmp`, JSON.stringify({
    session_id: claim.session_id, request_id: claim.request_id, dispatch_id: claim.dispatch_id, claim_id: claim.claim_id,
    round: 1, coverage: request.recognition.pages.flatMap(page => page.regions)
      .map(region => ({ region_id: region.id, status: "readable" })), extraction: model,
  }));
  // Use the real one-shot engine path instead of initiating the separate online research flow.
  await evaluate("WorkflowUI.state.pendingPreparation = null");
  fs.renameSync(`${candidate}.tmp`, candidate);
  const accepted = await invoke("SubmitDrawing", ["-ClaimId", claim.claim_id, "-Round", "1"]);
  assert.equal(accepted.result, "DRAWING_ACCEPTED");
  assert.equal(accepted.recognition_status, "accepted");
  const directory = path.join(root, "copilot_outbox", request.fingerprint);
  const archived = JSON.parse(fs.readFileSync(path.join(directory, "extraction.json"), "utf8"));
  assert.deepEqual(archived.external_inputs.map(input => input.block_id), ["B1"], "No downstream input was filled");
  assert.equal(archived.connections[0].status, "confirmed", "Both cross-page anchors must be validated before calculation");
  assert.equal(archived.power_entries[0].ref, "J1");
  await until(() => evaluate("Boolean(WorkflowUI.state.workspace)"));
  await evaluate('$("btn-module-conditions").onclick()');
  assert.match(await evaluate('document.querySelector("[data-analysis-power-entry]").textContent'), /J1.*已记录.*10\.8～13\.2 V/s);
  assert.equal(await evaluate('Boolean(document.querySelector("[data-analysis-power-entry] input"))'), false,
    "The input proven by the original drawing is shown read-only, not requested again");
  assert.equal(await evaluate(`Boolean(document.querySelector('[data-analysis-input="B2"]'))`), false,
    "The linked downstream module must not get a duplicate external supply field");
  await evaluate('$("analysis-conditions-close").onclick()');
  assert.equal(await evaluate("ComponentWorkspace.assessmentSnapshots(WorkflowUI.state.workspace).length"), 0);
  await evaluate(`(() => {
    $("analysis-mode").value = "exploratory";
    $("analysis-mode").dispatchEvent(new Event("input"));
    return $("btn-reanalyze").onclick();
  })()`);
  const { runs } = JSON.parse(fs.readFileSync(path.join(directory, "workspace.json"), "utf8"));
  assert.equal(runs.length, 1, await evaluate('$("log").textContent'));
  const { results } = runs[0];
  assert.deepEqual(runs[0].extraction.external_inputs.map(input => [input.block_id, input.nominal, input.source.kind]),
    [["B1", 12, "schematic"]], "Only B1 receives the source documented on the original drawing");
  assert.equal(results._supply_graph.inputs.B2.upstream, "B1");
  assert.equal(results.B1.length, 0, "The upstream output must propagate even without a physical upstream TP");
  assert.equal(results.B2[0].tp_id, "TP7");
  assert.ok(Number.isFinite(results.B2[0].eva_min) && Number.isFinite(results.B2[0].eva_max));
  assert.match(await evaluate('$("source-list").textContent'), /第 1 页 · 自动补看/);
  await until(() => evaluate('$("system-status").textContent.includes("就绪")'));

  await evaluate(`selectPdf(${JSON.stringify(file)})`);
  await until(() => evaluate("Boolean(pdfState.pages[0]?.thumbnail)"));
  await evaluate(`$("pdf-select-none").onclick(); $("pdf-card-2").click(); $("pdf-page-options").querySelector("summary").click()`);
  assert.ok(await evaluate('$("pdf-exclusion-1").getClientRects().length'),
    "Advanced page settings must still expose per-page exclusion");
  await evaluate(`$("pdf-exclusion-1").click(); $("pdf-confirm").onclick()`);
  assert.deepEqual(await evaluate("state.pdfSelection.excludedPageNos"), [1]);
  await evaluate('$("btn-copilot").onclick()');
  assert.equal(requests().length, 1);
  const excluded = JSON.parse(fs.readFileSync(path.join(inbox, requests()[0]), "utf8"));
  assert.equal(excluded.page_no, 2, "An explicitly excluded upstream page must not be submitted");
  assert.equal(excluded.recognition.pages.length, 1);
  const excludedManifest = JSON.parse(fs.readFileSync(path.join(root, "copilot_outbox", excluded.fingerprint, "task.json"), "utf8"));
  assert.deepEqual(excludedManifest.sources[0].pdf.upstream_unresolved, [
    { reference: "RAIL_A FROM SHEET 8", reason: "unavailable" },
  ], "The unavailable upstream page is retained as a scope notice, not an inferred electrical connection");
  assert.match(await evaluate('$("log").textContent'), /找不到目标页/);
  assert.equal(fs.readFileSync(file, "utf8"), pdf);
  await until(() => JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"))
    .task_progress?.request_id === excluded.fingerprint);
  fs.unlinkSync(path.join(inbox, `${excluded.fingerprint}.request.json`));
  console.log("PDF_UPSTREAM_OK");
};
