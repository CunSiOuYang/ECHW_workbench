const { dialog } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { makeModel } = require("./joint-analysis.cjs");

module.exports = async function verifyOverlayViewport(win, root) {
  console.log("OVERLAY_VIEWPORT_START");
  const evaluate = source => win.webContents.executeJavaScript(source);
  const previousSize = win.getContentSize();
  const originalMessage = dialog.showMessageBox;
  const fp = "887766554433";
  const dir = path.join(root, "library", fp);
  fs.mkdirSync(path.join(dir, "sources"), { recursive: true });
  const image = await evaluate(`(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 3366; canvas.height = 2380;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = "#334155"; ctx.lineWidth = 6;
    ctx.strokeRect(12, 12, 3342, 2356);
    ctx.font = "36px sans-serif"; ctx.fillStyle = "#1e40af";
    ctx.fillText("SYNTHETIC SCHEMATIC - TOP LEFT", 35, 65);
    ctx.fillText("BOTTOM RIGHT", 2950, 2325);
    for (let y = 350; y < 1900; y += 350) {
      for (let x = 300; x < 2800; x += 650) {
        ctx.strokeRect(x, y, 250, 140);
        ctx.beginPath(); ctx.moveTo(x + 250, y + 70); ctx.lineTo(x + 550, y + 70); ctx.stroke();
        ctx.fillText("POWER", x + 40, y + 85);
      }
    }
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  console.log("OVERLAY_LARGE_IMAGE_READY");
  fs.writeFileSync(path.join(dir, "sources", "sheet.png"), Buffer.from(image, "base64"));
  const sources = Array.from({ length: 14 }, (_, i) => ({
    id: `S${i + 1}`, file: "sources\\sheet.png",
    name: `SYNTHETIC_LONG_POWER_DOCUMENT.pdf · 第 ${i + 1} 页`,
    width: 3366, height: 2380,
    pdf: { doc_fp: "123456abcdef", name: "SYNTHETIC_LONG_POWER_DOCUMENT.pdf", page_no: i + 1 },
  }));
  const model = makeModel(sources, fp);
  const third = structuredClone(model.blocks[0]);
  third.id = "B3"; third.source_id = "S3";
  third.components[0].ref = "U3"; third.test_points[0].id = "TP3";
  model.blocks.push(third);
  model.connections[0].evidence = "Visible cross-sheet connection evidence; review connector pins and supply losses. ".repeat(20);
  model.connections.push({
    ...structuredClone(model.connections[0]), id: "C2",
    to: { ...model.connections[0].to, block_id: "B3", source_id: "S3" },
  });
  for (let i = 0; i < 40; i++) {
    model.blocks[1].test_points.push({
      id: `TP_EXTRA_${i}`, net: "+5V", bbox: [100 + i * 50, 200, 15, 15],
    });
  }
  fs.writeFileSync(path.join(dir, "extraction.json"), JSON.stringify(model));
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ schema_version: 2, sources }));
  async function until(check) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Overlay viewport transition timed out");
  }
  const dimensions = () => evaluate(`(() => {
    const wrapper = document.querySelector(".overlay-canvas-wrapper");
    const canvas = document.getElementById("overlay-canvas");
    const inspector = document.getElementById("overlay-inspector");
    const v = wrapper.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    const style = getComputedStyle(wrapper);
    return {
      viewportWidth: wrapper.clientWidth, viewportHeight: wrapper.clientHeight,
      left: c.left - v.left - wrapper.clientLeft,
      top: c.top - v.top - wrapper.clientTop,
      right: c.right - v.left - wrapper.clientLeft,
      bottom: c.bottom - v.top - wrapper.clientTop,
      canvasWidth: c.width, canvasHeight: c.height,
      scrollWidth: wrapper.scrollWidth, scrollHeight: wrapper.scrollHeight,
      scrollLeft: wrapper.scrollLeft, scrollTop: wrapper.scrollTop,
      padRight: parseFloat(style.paddingRight), padBottom: parseFloat(style.paddingBottom),
      inspectorHeight: inspector.clientHeight, inspectorContent: inspector.scrollHeight,
      scale: overlay.scale, sourceId: overlay.sourceId
    };
  })()`);
  const bottomRight = () => evaluate(`(() => {
    const wrapper = document.querySelector(".overlay-canvas-wrapper");
    wrapper.scrollLeft = wrapper.scrollWidth;
    wrapper.scrollTop = wrapper.scrollHeight;
  })()`);
  function assertFits(view) {
    assert.ok(view.left >= -1 && view.top >= -1, "The image's top-left must be accessible");
    assert.ok(view.right <= view.viewportWidth + 1 && view.bottom <= view.viewportHeight + 1,
      "Fit-to-view must show the entire image");
  }
  function assertBottomRight(view) {
    assert.ok(Math.abs(view.right - (view.viewportWidth - view.padRight)) <= 2,
      `Horizontal scrollbar must reach the image's right edge: ${JSON.stringify(view)}`);
    assert.ok(Math.abs(view.bottom - (view.viewportHeight - view.padBottom)) <= 2,
      "Vertical scrollbar must reach the image's bottom edge");
  }
  try {
    win.setContentSize(1244, 768);
    await evaluate(`openArchiveCard({ fp: "${fp}", where: "library" })`);
    console.log("OVERLAY_ARCHIVE_OPEN");
    await until(async () => (await dimensions()).canvasWidth > 100 && (await dimensions()).scale < 1);
    const fitted = await dimensions();
    assert.equal(await evaluate('document.getElementById("overlay-sheets").children.length'), 14);
    assert.ok(fitted.viewportHeight >= 300, `Long evidence and 14 pages must not squeeze the canvas: ${JSON.stringify(fitted)}`);
    assert.ok(fitted.viewportWidth >= 500);
    assert.ok(fitted.inspectorContent > fitted.inspectorHeight, "Inspector must scroll independently");
    assertFits(fitted);
    console.log("OVERLAY_FIT_VERIFIED");
    if (process.env.WCCA_CAPTURE_PATH) {
      const visible = win.isVisible();
      let timeout;
      try {
        if (!visible) win.showInactive();
        const capture = await Promise.race([
          win.webContents.capturePage(),
          new Promise((_resolve, reject) => {
            timeout = setTimeout(() => reject(new Error("Overlay screenshot capture timed out")), 5000);
          }),
        ]);
        fs.writeFileSync(process.env.WCCA_CAPTURE_PATH, capture.toPNG());
      } finally {
        clearTimeout(timeout);
        if (!visible) win.hide();
      }
    }

    await evaluate('document.getElementById("btn-zoom-actual").click()');
    await evaluate(`document.querySelector(".overlay-canvas-wrapper").scrollTo(0, 0)`);
    const actual = await dimensions();
    assert.equal(actual.scale, 1);
    assert.ok(Math.abs(actual.canvasWidth - 3366) <= 1);
    assert.ok(actual.left >= 0 && actual.top >= 0);
    await bottomRight();
    assertBottomRight(await dimensions());
    await evaluate('document.getElementById("btn-zoom-in").click()');
    await bottomRight();
    const zoomed = await dimensions();
    assert.ok(Math.abs(zoomed.canvasWidth - 3366 * 1.2) <= 1);
    assertBottomRight(zoomed);
    const savedViews = [await evaluate('({ sourceId: overlay.sourceId, scale: overlay.scale, fit: overlay.fit, views: structuredClone(overlay.views) })')];
    await evaluate('document.getElementById("overlay-sheets").children[1].click()');
    await until(() => evaluate('overlay.sourceId === "S2" && overlay.img?.complete'));
    savedViews.push(await evaluate('({ sourceId: overlay.sourceId, scale: overlay.scale, fit: overlay.fit, views: structuredClone(overlay.views) })'));
    await evaluate('document.getElementById("overlay-sheets").children[0].click()');
    await until(() => evaluate('overlay.sourceId === "S1" && overlay.img?.complete'));
    const restored = await dimensions();
    savedViews.push(await evaluate('({ sourceId: overlay.sourceId, scale: overlay.scale, fit: overlay.fit, views: structuredClone(overlay.views) })'));
    assert.equal(restored.scale, 1.2, JSON.stringify(savedViews));
    assert.ok(Math.abs(restored.scrollLeft - zoomed.scrollLeft) <= 1);
    assert.ok(Math.abs(restored.scrollTop - zoomed.scrollTop) <= 1);
    const beforeCollapse = restored.viewportWidth;
    await evaluate('document.getElementById("btn-overlay-details").click()');
    await until(async () => (await dimensions()).viewportWidth > beforeCollapse);
    assert.equal(await evaluate('document.getElementById("btn-overlay-details").getAttribute("aria-expanded")'), "false");
    await evaluate('document.getElementById("btn-zoom-reset").click()');
    assertFits(await dimensions());
    win.setContentSize(1100, 650);
    await until(async () => {
      const view = await dimensions();
      return view.right <= view.viewportWidth + 1 && view.bottom <= view.viewportHeight + 1;
    });
    assertFits(await dimensions());

    dialog.showMessageBox = async () => ({ response: 1 });
    await evaluate(`(async () => {
      const result = await window.wcca.deleteArchive("${fp}", "library");
      clearDeletedArchive(result);
    })()`);
    console.log("OVERLAY_VIEWPORT_OK");
  } finally {
    dialog.showMessageBox = originalMessage;
    win.setContentSize(...previousSize);
  }
};
