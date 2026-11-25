const { dialog } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function makePdf(sizes = [[100, 120], [140, 160]], textPages = null, drawingPages = null) {
  const fontId = 2 * sizes.length + 3;
  const resources = textPages ? `<< /Font << /F1 ${fontId} 0 R >> >>` : "<< >>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${sizes.map((_size, i) => `${i + 3} 0 R`).join(" ")}] /Count ${sizes.length} >>`,
    ...sizes.map(([width, height], i) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources ${resources} /Contents ${sizes.length + i + 3} 0 R >>`),
    ...sizes.map((_size, i) => {
      const body = (drawingPages?.[i] || "") + (textPages?.[i] || []).map(([x, y, text]) =>
        `BT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${text.replace(/[\\()]/g, "\\$&")}) Tj ET\n`).join("");
      return `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}endstream`;
    }),
    ...(textPages ? ["<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"] : []),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

module.exports = async function verifyPreviewSwitching(win, root, fixtureImage) {
  assert.equal(win.webContents.getBackgroundThrottling(), false,
    "Production BrowserWindow must keep hidden PDF rendering active; the fixture must not override it");
  const evaluate = source => win.webContents.executeJavaScript(source);
  const imagePath = path.join(root, "preview-image.png");
  const pdfPath = path.join(root, "preview-document.pdf");
  fs.writeFileSync(imagePath, fixtureImage);
  fs.writeFileSync(pdfPath, makePdf());
  const originalDialog = dialog.showOpenDialog;
  const choices = [];
  dialog.showOpenDialog = async () => {
    assert.ok(choices.length, "File selection needs an explicit test response");
    const choice = choices.shift();
    return { canceled: !choice, filePaths: choice ? [choice] : [] };
  };
  async function until(check) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const details = await evaluate(`({
      log: document.getElementById("log").textContent,
      progress: document.getElementById("pdf-progress").textContent,
      badges: Array.from(document.querySelectorAll("#pdf-grid .pdf-badge"))
        .map(badge => ({ text: badge.textContent, error: badge.title }))
    })`);
    throw new Error(`Timed out waiting for source preview: ${JSON.stringify(details)}`);
  }
  const pick = async (id, choice) => {
    choices.push(choice);
    await evaluate(`document.getElementById("${id}").onclick()`);
  };
  const preview = () => evaluate(`({
    path: document.getElementById("image-path").textContent,
    src: document.getElementById("image-preview").getAttribute("src"),
    hidden: document.getElementById("image-preview").classList.contains("hidden"),
    width: document.getElementById("image-preview").naturalWidth,
    height: document.getElementById("image-preview").naturalHeight,
    actionsDisabled: ["btn-extract", "btn-run-full", "btn-copilot"]
      .every(id => document.getElementById(id).disabled),
    apiDisabled: ["btn-extract", "btn-run-full"].every(id => document.getElementById(id).disabled),
    copilotDisabled: document.getElementById("btn-copilot").disabled,
    modalVisible: document.getElementById("pdf-modal").style.display === "flex"
  })`);
  const waitForPdf = () => until(() => evaluate(`Array.from(
    document.querySelectorAll("#pdf-grid .pdf-badge"))
    .filter(badge => badge.textContent === "待分析").length === 2`));
  try {
    await pick("btn-pick-image", imagePath);
    await until(async () => (await preview()).width === 32);
    const image = await preview();
    assert.equal(image.path, imagePath);
    assert.equal(image.actionsDisabled, false);
    await pick("btn-pick-pdf", null);
    assert.deepEqual(await preview(), image, "Canceling PDF selection preserves the image");

    await pick("btn-pick-pdf", pdfPath);
    await waitForPdf();
    assert.equal((await preview()).src, null, "PDF import must clear the old image before submission");
    assert.equal((await preview()).hidden, true);
    assert.equal((await preview()).actionsDisabled, true);
    await evaluate(`document.getElementById("pdf-select-none").onclick();
      document.getElementById("pdf-card-2").onclick();
      document.getElementById("pdf-confirm").onclick()`);
    assert.equal(fs.readdirSync(path.join(root, "copilot_inbox"))
      .filter(name => name.endsWith(".request.json")).length, 0, "Confirming PDF selection must not enqueue work");
    assert.equal(await evaluate('document.getElementById("btn-copilot").disabled'), false);
    await evaluate('document.getElementById("btn-copilot").onclick()');
    await until(async () => (await preview()).width === 280);
    const page = await preview();
    assert.match(page.path, /第 2 页$/);
    assert.match(page.src, /page-2\.png$/);
    assert.equal(page.height, 320);
    assert.equal(page.apiDisabled, true);
    assert.equal(page.copilotDisabled, false);
    assert.equal(page.modalVisible, false);
    const pending = fs.readdirSync(path.join(root, "copilot_inbox"))
      .filter(name => name.endsWith(".request.json"));
    assert.equal(pending.length, 1, "Only the selected page is submitted");
    const request = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", pending[0]), "utf8"));
    assert.equal(request.page_no, 2);
    fs.unlinkSync(path.join(root, "copilot_inbox", pending[0]));
    fs.unlinkSync(path.join(root, "copilot_inbox", request.image));

    await pick("btn-pick-image", null);
    assert.deepEqual(await preview(), page, "Canceling image selection preserves the PDF page");
    await evaluate(`document.getElementById("btn-pdf-pages").onclick();
      document.getElementById("pdf-select-all").onclick();
      document.getElementById("pdf-confirm").onclick()`);
    assert.equal(fs.readdirSync(path.join(root, "copilot_inbox"))
      .filter(name => name.endsWith(".request.json")).length, 0);
    await evaluate('document.getElementById("source-list").children[0].click()');
    await evaluate('document.getElementById("btn-copilot").onclick()');
    await until(async () => (await preview()).width === 200);
    assert.match((await preview()).path, /第 1 页$/);
    assert.equal((await preview()).height, 240);
    const batch = fs.readdirSync(path.join(root, "copilot_inbox"))
      .filter(name => name.endsWith(".request.json"));
    assert.equal(batch.length, 1, "Selected PDF pages must produce one joint task");
    for (const name of batch) {
      const item = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", name), "utf8"));
      assert.equal(item.type, "joint");
      assert.deepEqual(item.sources.map(source => source.pdf.page_no), [1, 2]);
      fs.unlinkSync(path.join(root, "copilot_inbox", name));
    }
    await pick("btn-pick-image", imagePath);
    await until(async () => (await preview()).width === 32);
    assert.equal((await preview()).path, imagePath);
    assert.equal((await preview()).actionsDisabled, false);

    await pick("btn-pick-pdf", pdfPath);
    await waitForPdf();
    assert.equal((await preview()).modalVisible, true);
    await pick("btn-pick-image", imagePath);
    await until(async () => (await preview()).width === 32);
    assert.equal((await preview()).modalVisible, false, "Selecting an image closes PDF sorting");
    assert.equal((await preview()).actionsDisabled, false);

    // Hold PDF loading to exercise an image selected while the older import is pending.
    await evaluate(`globalThis.previewPdfLibrary = pdfjsLib;
      globalThis.previewPdfStarted = false;
      globalThis.pdfjsLib = { ...pdfjsLib, getDocument: options => ({
        promise: new Promise(resolve => {
          globalThis.resumePreviewPdf = async () => {
            resolve(await globalThis.previewPdfLibrary.getDocument(options).promise);
          };

          globalThis.previewPdfStarted = true;
        })
      }) };
      void 0;`);
    choices.push(pdfPath);
    const importing = evaluate('document.getElementById("btn-pick-pdf").onclick()');
    await until(() => evaluate("globalThis.previewPdfStarted"));
    await pick("btn-pick-image", imagePath);
    await evaluate("globalThis.resumePreviewPdf()");
    await importing;
    await until(async () => (await preview()).width === 32);
    assert.equal((await preview()).path, imagePath);
    assert.equal((await preview()).modalVisible, false, "Old PDF loading cannot reopen its modal");
    assert.equal((await preview()).actionsDisabled, false);
    console.log("PREVIEW_SWITCHING_OK");
  } finally {
    dialog.showOpenDialog = originalDialog;
    await evaluate(`if (globalThis.previewPdfLibrary) {
      globalThis.pdfjsLib = globalThis.previewPdfLibrary;
    }
    void 0;`);
  }
};

module.exports.makePdf = makePdf;
