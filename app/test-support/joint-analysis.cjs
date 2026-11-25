const { dialog, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function makeModel(sources, fingerprint) {
  const [s1, s2] = sources;
  return {
    schema_version: 2, source_image: fingerprint,
    sources, vin_nom: null, vin_tol: 0.1,
    external_inputs: [{ block_id: "B1", nominal: 12, tolerance: 0.1 }],
    connections: [{
      id: "C1", kind: "connector", evidence: "J1:1 mates with J2:3. ".repeat(48), status: "pending",
      from: { block_id: "B1", source_id: s1.id, net: "+5V", ref: "J1", pin: "1", bbox: [80, 10, 10, 10] },
      to: { block_id: "B2", source_id: s2.id, net: "IN", ref: "J2", pin: "3", bbox: [80, 10, 10, 10] },
    }],
    blocks: [{
      id: "B2", name: "inverter", source_id: s2.id, topology: "charge_pump_inverter",
      input_net: "IN", output_net: "-5V", load_current_a: 0.02,
      components: [{ ref: "U2", part: "ADM660", role: "regulator", bbox: [10, 10, 20, 20] }],
      test_points: [{ id: "TP1", net: "-5V", bbox: [40, 40, 10, 10] }],
    }, {
      id: "B1", name: "upstream LDO", source_id: s1.id, topology: "ldo_fixed",
      input_net: "VIN", output_net: "+5V",
      components: [{ ref: "U1", part: "MIC5209-5.0", role: "regulator", bbox: [10, 10, 20, 20],
        locations: [{ source_id: s2.id, bbox: [110, 10, 20, 20] }] }],
      test_points: [{ id: "TP1", net: "+5V", bbox: [40, 40, 10, 10] }],
    }],
  };
}

module.exports = async function verifyJointAnalysis(win, root) {
  const evaluate = async source => {
    try {
      return await win.webContents.executeJavaScript(source);
    } catch (error) {
      throw new Error(`Joint renderer operation failed: ${source}`, { cause: error });
    }
  };
  const a = path.join(root, "joint-a.png");
  const b = path.join(root, "joint-b.png");
  fs.writeFileSync(a, nativeImage.createFromBitmap(Buffer.alloc(120 * 100 * 4, 255),
    { width: 120, height: 100 }).toPNG());
  fs.writeFileSync(b, nativeImage.createFromBitmap(Buffer.alloc(200 * 150 * 4, 255),
    { width: 200, height: 150 }).toPNG());
  const originalDialog = dialog.showOpenDialog;
  const originalMessage = dialog.showMessageBox;
  async function until(check) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Joint UI timed out: " + await evaluate('document.getElementById("log").textContent'));
  }
  try {
    dialog.showOpenDialog = async options => {
      assert.ok(options.properties.includes("multiSelections"));
      return { canceled: false, filePaths: [a, b] };
    };
    await evaluate('document.getElementById("btn-pick-image").onclick()');
    assert.equal(await evaluate('document.getElementById("source-list").children.length'), 2);
    assert.equal(await evaluate('document.getElementById("btn-extract").disabled'), true);
    await evaluate('document.getElementById("source-list").children[1].click()');
    await until(() => evaluate('document.getElementById("image-preview").naturalWidth === 200'));
    await evaluate('document.getElementById("btn-copilot").onclick()');
    const requests = fs.readdirSync(path.join(root, "copilot_inbox"))
      .filter(name => name.endsWith(".request.json"));
    assert.equal(requests.length, 1, "One joint request, not independent image requests");
    const requestPath = path.join(root, "copilot_inbox", requests[0]);
    const request = JSON.parse(fs.readFileSync(requestPath, "utf8"));
    assert.equal(request.type, "joint");
    const dir = path.join(root, "copilot_outbox", request.fingerprint);
    const task = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
    const [, s2] = task.sources;
    const model = makeModel(task.sources, request.fingerprint);
    const jsonPath = path.join(dir, "extraction.json");
    fs.writeFileSync(jsonPath, JSON.stringify(model, null, 2));
    await until(() => evaluate('document.getElementById("json-text").value.includes("J1:1 mates")'));
    await until(() => evaluate('overlay.components.length === 3'));
    assert.equal(await evaluate('document.getElementById("overlay-sheets").children.length'), 2);
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), true);
    fs.unlinkSync(requestPath);
    const pending = await evaluate(`window.wcca.analyze(${JSON.stringify(jsonPath)}, {})`);
    assert.notEqual(pending.code, 0, "CLI must reject unconfirmed connections even outside the UI");
    assert.equal(pending.reportPath, null);
    await evaluate(`const incomplete = JSON.parse(document.getElementById("json-text").value);
      incomplete.blocks.push({ id: "B4", name: "isolated LDO", source_id: incomplete.sources[1].id,
        topology: "ldo_fixed", input_net: "IC800.VIN", output_net: "5V_ISO_1W",
        components: [], test_points: [{ id: "TP4", net: "5V_ISO_1W", bbox: [60, 60, 10, 10] }] });
      document.getElementById("json-text").value = JSON.stringify(incomplete, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    await evaluate(`const confirmation = document.querySelector("#joint-connections select");
      confirmation.value = "confirmed"; confirmation.onchange(); void 0;`);
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false,
      "Missing input must not prevent analysis of independent branches");
    assert.match(await evaluate('document.getElementById("joint-issues").textContent'), /B4.*IC800\.VIN.*external_inputs/);
    await evaluate('document.getElementById("btn-save-json").onclick()');
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false);
    assert.equal(JSON.parse(fs.readFileSync(jsonPath, "utf8")).connections[0].status, "confirmed");
    await evaluate('document.getElementById("btn-analyze").onclick()');
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false);
    const partial = JSON.parse(fs.readFileSync(path.join(dir, "wcca.json"), "utf8"));
    assert.equal(partial._analysis_status, "partial");
    assert.equal(partial._issues[0].block_id, "B4");
    assert.equal(partial._issues[0].code, "missing_input");
    assert.deepEqual(partial.B4, []);
    assert.equal(partial.B2[0].nominal, -4.7);
    assert.match(await evaluate('document.getElementById("report").textContent'), /缺项与不可计算项/);
    assert.match(await evaluate('document.getElementById("joint-tps").textContent'), /TP4.*无法计算/);
    assert.equal(await evaluate('overlay.results["B4:TP4"]'), undefined);
    assert.equal(await evaluate('document.querySelectorAll("#joint-issues [data-issue-block=B4]").length'), 1,
      "Each block issue must appear once instead of a duplicate warning paragraph");
    assert.equal(await evaluate('document.querySelectorAll("#report-issues [data-issue-block=B4]").length'), 1,
      "Report issues must link to the same schematic block");
    await evaluate('document.querySelector(".tab[data-tab=overlay]").click()');
    const unavailableTPView = await evaluate(`(() => {
      const inspector = document.getElementById("overlay-inspector");
      inspector.scrollTop = inspector.scrollHeight;
      const button = Array.from(document.querySelectorAll("#joint-tps button"))
        .find(item => item.textContent.startsWith("B4"));
      button.focus({ preventScroll: true });
      const result = { scrollTop: inspector.scrollTop, key: button.dataset.locationKey };
      button.click();
      return result;
    })()`);
    await until(() => evaluate('overlay.canvas.width === 200 && overlay.img.complete'));
    assert.equal(await evaluate('document.getElementById("overlay-inspector").scrollTop'), unavailableTPView.scrollTop,
      "An unavailable TP must not scroll the inspector away from the clicked option");
    assert.equal(await evaluate('document.activeElement?.dataset.locationKey'), unavailableTPView.key,
      "An unavailable TP must retain keyboard focus instead of handing it to the error message");
    await evaluate('document.getElementById("overlay-sheets").children[0].click()');
    await until(() => evaluate('overlay.canvas.width === 120 && overlay.img.complete'));
    await evaluate(`Array.from(document.querySelectorAll("#joint-issues .issue-link"))
      .find(button => button.textContent.startsWith("B4")).click()`);
    await until(() => evaluate('overlay.canvas.width === 200 && overlay.img.complete'));
    assert.equal(await evaluate('overlay.flashBlockId'), "B4",
      "Clicking an issue must select its block for schematic flashing");
    assert.equal(await evaluate('overlay.components.find(component => component.ref === "TP4").blockId'), "B4",
      "Schematic markers must use stable block IDs rather than display names");
    const frame = await evaluate('overlay.issueFrames.find(frame => frame.blockId === "B4")');
    assert.ok(frame.bbox[0] < 60 && frame.bbox[1] < 60 &&
      frame.bbox[0] + frame.bbox[2] > 70 && frame.bbox[1] + frame.bbox[3] > 70,
    "Issue frame must enclose the actual block markers");
    await until(() => evaluate('overlay.blinkOn'));
    const readFramePixel = () => evaluate(`Array.from(overlay.ctx.getImageData(
      ${frame.bbox[0]}, ${frame.bbox[1] + Math.floor(frame.bbox[3] / 2)}, 1, 1).data)`);
    const lit = await readFramePixel();
    assert.ok(lit[0] > 180 && lit[1] < 100 && lit[2] < 100,
      "Selected issue frame must render red pixels: " + JSON.stringify({ pixel: lit, frame,
        state: await evaluate('({ phase: overlay.blinkOn, selected: overlay.selectedIssueBlockId, hover: overlay.hoverComp?.ref, sourceId: overlay.sourceId })') }));
    await until(() => evaluate('!overlay.blinkOn'));
    const dimmed = await readFramePixel();
    assert.notDeepEqual(dimmed, lit, "The real animation timer must change the issue frame pixels");
    const clickCanvas = (x, y) => evaluate(`(() => {
      const bounds = overlay.canvas.getBoundingClientRect();
      overlay.canvas.dispatchEvent(new MouseEvent("click", { bubbles: true,
        clientX: bounds.left + ${x} * overlay.scale,
        clientY: bounds.top + ${y} * overlay.scale }));
    })()`);
    await clickCanvas(198, 148);
    assert.equal(await evaluate('overlay.flashBlockId'), "", "Blank canvas clicks clear the selection");
    if (await evaluate('overlay.detailsVisible')) await evaluate('document.getElementById("btn-overlay-details").click()');
    await clickCanvas(frame.bbox[0] + 1, frame.bbox[1] + Math.floor(frame.bbox[3] / 2));
    assert.equal(await evaluate('document.getElementById("overlay-inspector").classList.contains("hidden")'), false,
      "Clicking an issue frame must reveal its message panel");
    assert.equal(await evaluate('document.querySelector("#joint-issues [aria-pressed=true]").dataset.issueBlock'), "B4");
    assert.equal(await evaluate('document.querySelector("#joint-issues [data-issue-block=B4]").classList.contains("issue-flashing")'), true,
      "Reverse selection must also flash the associated message");
    await until(() => evaluate('overlay.flashBlockId === ""'));
    assert.equal(await evaluate('document.querySelector("#joint-issues [aria-pressed=true]").dataset.issueBlock'), "B4",
      "The message remains selected after its bounded flash completes");
    await evaluate('document.getElementById("overlay-sheets").children[0].click()');
    await until(() => evaluate('overlay.canvas.width === 120 && overlay.img.complete'));
    await evaluate(`const repaired = JSON.parse(document.getElementById("json-text").value);
      repaired.external_inputs.push({ block_id: "B4", nominal: 6, tolerance: 0.1 });
      document.getElementById("json-text").value = JSON.stringify(repaired, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('overlay.selectedIssueBlockId'), "", "Editing the model must clear obsolete issue selection");
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false);
    assert.doesNotMatch(await evaluate('document.getElementById("joint-issues").textContent'), /IC800\.VIN/);
    await evaluate(`const restored = JSON.parse(document.getElementById("json-text").value);
      restored.blocks = restored.blocks.filter(block => block.id !== "B4");
      restored.external_inputs = restored.external_inputs.filter(entry => entry.block_id !== "B4");
      document.getElementById("json-text").value = JSON.stringify(restored, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false);
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => fs.existsSync(path.join(dir, "wcca.json")));
    await until(() => evaluate('Object.keys(overlay.results).length === 2'));
    const results = JSON.parse(fs.readFileSync(path.join(dir, "wcca.json"), "utf8"));
    assert.equal(results.B2[0].eva_min, -5.1);
    assert.equal(results.B2[0].eva_max, -4.3);
    assert.equal(results.B2[0].source_id, s2.id);
    assert.equal(await evaluate('overlay.results["B1:TP1"].nominal'), 5);
    assert.equal(await evaluate('overlay.results["B2:TP1"].nominal'), -4.7);

    const solvedModel = await evaluate('document.getElementById("json-text").value');
    await evaluate(`const diagnostic = JSON.parse(document.getElementById("json-text").value);
      const upstream = diagnostic.blocks.find(block => block.id === "B1");
      upstream.components[0].part = "UNKNOWN_LDO";
      upstream.components[0].bbox = null;
      upstream.test_points = [];
      diagnostic.blocks.push({ id: "B6", name: "unlocated regulator", source_id: diagnostic.sources[0].id,
        topology: "ldo_fixed", input_net: "VIN6", output_net: "OUT6",
        components: [{ ref: "U6", part: "UNKNOWN_LDO", role: "regulator" }], test_points: [] });
      diagnostic.external_inputs.push({ block_id: "B6", nominal: 12, tolerance: 0.1 });
      document.getElementById("json-text").value = JSON.stringify(diagnostic, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => evaluate('overlay.issues.B1?.code === "missing_parameters" && overlay.issues.B2?.code === "upstream_unavailable"'));
    assert.equal(await evaluate('document.querySelectorAll("#joint-issues .issue-link").length'), 3);
    assert.match(await evaluate('document.querySelector("#joint-issues [data-issue-block=B6]").textContent'), /无定位坐标/);
    await evaluate('document.getElementById("overlay-sheets").children[0].click()');
    await until(() => evaluate('overlay.canvas.width === 120 && overlay.img.complete'));
    await evaluate('document.querySelector("#report-issues [data-issue-block=B1]").click()');
    await until(() => evaluate('overlay.canvas.width === 200 && overlay.img.complete'));
    assert.equal(await evaluate('overlay.selectedIssueBlockId'), "B1");
    assert.equal(await evaluate('overlay.issueFrames.find(frame => frame.blockId === "B1").source_id'), s2.id,
      "An issue without a primary box must use the real secondary sheet location");
    const originalSize = win.getSize();
    try {
      for (const [width, height] of [[1280, 860], [760, 760]]) {
        win.setSize(width, height);
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        assert.equal(await evaluate(`Array.from(document.querySelectorAll("#joint-issues .issue-link"))
          .every(button => button.scrollWidth <= button.clientWidth + 1 &&
            button.getBoundingClientRect().width <= document.getElementById("overlay-inspector").clientWidth)`), true,
        "Long issue messages must wrap inside the inspector at every tested width");
        if (process.env.WCCA_CAPTURE_DIR) {
          fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
          fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `issue-overlay-${width}.png`),
            (await win.webContents.capturePage()).toPNG());
        }
      }
    } finally {
      win.setSize(...originalSize);
    }
    await evaluate('document.querySelector("#joint-issues [data-issue-block=B6]").click()');
    await until(() => evaluate('overlay.canvas.width === 120 && overlay.img.complete'));
    assert.equal(await evaluate('overlay.selectedIssueBlockId'), "B6");
    assert.equal(await evaluate('overlay.issueFrames.some(frame => frame.blockId === "B6")'), false,
      "Unlocated issues must remain listed without fabricated schematic geometry");
    await evaluate(`document.getElementById("json-text").value = ${JSON.stringify(solvedModel)};
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('overlay.selectedIssueBlockId'), "");
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => evaluate('Object.keys(overlay.results).length === 2 && Object.keys(overlay.issues).length === 0'));

    await evaluate('document.getElementById("btn-zoom-in").click()');
    await evaluate('document.getElementById("overlay-sheets").children[1].click()');
    await until(() => evaluate('overlay.components.length === 4 && overlay.canvas.width === 200'));
    assert.deepEqual(await evaluate('overlay.components.map(c => c.ref).sort()'), ["C1", "TP1", "U1", "U2"]);
    await evaluate('document.getElementById("btn-zoom-in").click()');
    await evaluate('document.getElementById("btn-zoom-in").click()');
    await evaluate('document.getElementById("overlay-sheets").children[0].click()');
    await until(() => evaluate('overlay.canvas.width === 120'));
    assert.equal(await evaluate("overlay.scale"), 1.2);
    await evaluate('document.getElementById("overlay-sheets").children[1].click()');
    await until(() => evaluate('overlay.canvas.width === 200'));
    assert.equal(await evaluate("overlay.scale"), 1.44);
    await evaluate('document.querySelector("#joint-connections button").click()');
    await until(() => evaluate('overlay.canvas.width === 120'));
    assert.equal(await evaluate('document.querySelector(".tab.active").dataset.tab'), "overlay");
    await evaluate(`Array.from(document.querySelectorAll("#report-tps button"))
      .find(button => button.textContent.startsWith("B2")).click()`);
    await until(() => evaluate('overlay.canvas.width === 200 && overlay.hoverComp?.ref === "TP1"'));
    assert.equal(await evaluate('document.querySelector("#joint-tps [aria-pressed=true]")?.textContent.startsWith("B2")'), true,
      "Cross-sheet TP navigation must retain the selected inspector option");
    await evaluate('overlay.canvas.dispatchEvent(new MouseEvent("mouseleave"))');
    assert.equal(await evaluate('overlay.selectedLocation?.blockId'), "B2",
      "Location selection must persist independently of transient canvas hover");
    const navigationPixel = await evaluate('Array.from(overlay.ctx.getImageData(36, 45, 1, 1).data)');
    assert.ok(navigationPixel[2] > 180 && navigationPixel[0] < 100 && navigationPixel[1] < 160,
      "The selected location border must stay visible after the pointer leaves the canvas");
    assert.equal(await evaluate('document.querySelector("#joint-tps [aria-pressed=true]").dataset.locationKey === document.querySelector("#report-tps [aria-pressed=true]").dataset.locationKey'), true,
      "Inspector and report must agree on the selected TP");
    const sameSheet = await evaluate(`(() => {
      const image = overlay.img;
      const scale = overlay.scale;
      const inspector = document.getElementById("overlay-inspector");
      inspector.scrollTop = inspector.scrollHeight;
      const scrollTop = inspector.scrollTop;
      const button = Array.from(document.querySelectorAll("#joint-tps button"))
        .find(item => item.textContent.startsWith("B2"));
      button.focus({ preventScroll: true });
      button.click();
      return { sameImage: overlay.img === image, scale, scrollTop,
        afterScale: overlay.scale, afterScrollTop: inspector.scrollTop,
        focused: document.activeElement === button };
    })()`);
    assert.equal(sameSheet.sameImage, true, "Same-sheet location clicks must not reload the diagram");
    assert.ok(sameSheet.scrollTop > 0, "The inspector retention test must use a genuinely scrolled list");
    assert.equal(sameSheet.afterScale, sameSheet.scale);
    assert.equal(sameSheet.afterScrollTop, sameSheet.scrollTop);
    assert.equal(sameSheet.focused, true);
    const connectionView = await evaluate(`(() => {
      const inspector = document.getElementById("overlay-inspector");
      inspector.scrollTop = Math.min(300, inspector.scrollHeight - inspector.clientHeight);
      const scrollTop = inspector.scrollTop;
      const button = document.querySelectorAll("#joint-connections button")[0];
      button.focus({ preventScroll: true });
      const key = button.dataset.locationKey;
      button.click();
      return { key, scrollTop };
    })()`);
    await until(() => evaluate('overlay.canvas.width === 120 && overlay.img.complete'));
    assert.match(await evaluate('document.querySelector("#joint-connections button[aria-pressed=true]")?.textContent || ""'), /上游.*B1/,
      "Connection endpoint selection must survive a sheet change");
    assert.equal(await evaluate('document.querySelector("#joint-connections select").value'), "confirmed",
      "Navigation must not reset the connection confirmation choice");
    assert.equal(await evaluate('overlay.selectedLocation?.blockId'), "B1");
    assert.ok(connectionView.scrollTop > 0);
    assert.equal(await evaluate('document.getElementById("overlay-inspector").scrollTop'), connectionView.scrollTop,
      "Cross-sheet navigation must preserve the scrolled inspector position");
    assert.equal(await evaluate('document.activeElement?.dataset.locationKey'), connectionView.key,
      "Cross-sheet reconstruction must preserve the focused endpoint option");
    await evaluate(`const downstreamButton = document.querySelectorAll("#joint-connections button")[1];
      downstreamButton.focus({ preventScroll: true }); downstreamButton.click();`);
    await until(() => evaluate('overlay.canvas.width === 200 && overlay.img.complete'));
    assert.match(await evaluate('document.querySelector("#joint-connections button[aria-pressed=true]")?.textContent || ""'), /下游.*B2/);
    assert.equal(await evaluate('overlay.scale'), 1.44, "Location navigation keeps the destination sheet zoom");
    if (process.env.WCCA_CAPTURE_DIR) {
      await evaluate('overlay.canvas.dispatchEvent(new MouseEvent("mouseleave"))');
      await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, "navigation-selection.png"),
        (await win.webContents.capturePage()).toPNG());
    }

    await evaluate(`const data = JSON.parse(document.getElementById("json-text").value);
      data.blocks[0].load_current_a = 0.03;
      document.getElementById("json-text").value = JSON.stringify(data, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('Object.keys(overlay.results).length'), 0);
    assert.equal(await evaluate('overlay.selectedLocation'), null, "Model changes must clear obsolete navigation selection");
    await evaluate('document.getElementById("btn-save-json").onclick()');
    assert.equal(await evaluate('Object.keys(overlay.results).length'), 0,
      "Saving a changed model must not restore old badges");
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => evaluate('overlay.results["B2:TP1"]?.eva_max === -4'));
    assert.match(await evaluate('document.getElementById("report").textContent'), /TP 来源/);
    await evaluate('document.getElementById("btn-archive").onclick()');
    const archivedDir = path.join(root, "library", request.fingerprint);
    await until(() => fs.existsSync(archivedDir) && !fs.existsSync(dir));
    await until(() => evaluate(`document.getElementById("json-path").textContent === ${JSON.stringify(path.join(archivedDir, "extraction.json"))}`));
    await evaluate('document.getElementById("overlay-sheets").children[1].click()');
    await until(() => evaluate('overlay.canvas.width === 200 && Object.keys(overlay.results).length === 2'));
    assert.equal(fs.existsSync(path.join(archivedDir, s2.file)), true);
    dialog.showMessageBox = async (_owner, options) => {
      assert.deepEqual(options.buttons, ["取消", "永久删除"]);
      return { response: 1 };
    };

    await evaluate('document.querySelector(".tab[data-tab=library]").click()');
    const archiveDelete = `document.querySelector('[data-archive="library:${request.fingerprint}"] .lib-delete')`;
    await until(() => evaluate(`Boolean(${archiveDelete})`));
    await evaluate(`{
      const button = ${archiveDelete};
      button.closest("details").querySelector("summary").click();
      button.click();
    }`);
    await until(() => !fs.existsSync(archivedDir));
    await until(() => evaluate('document.getElementById("json-text").value === ""'));
    assert.equal(fs.existsSync(a) && fs.existsSync(b), true, "Deleting joint archive preserves imported originals");
    assert.equal(await evaluate('document.getElementById("overlay-sheets").children.length'), 0);

    const singleDirectory = path.join(root, "single-sheet");
    fs.mkdirSync(singleDirectory);
    fs.copyFileSync(a, path.join(singleDirectory, "original.png"));
    const singlePath = path.join(singleDirectory, "extraction.json");
    fs.writeFileSync(singlePath, JSON.stringify({
      source_image: "single-sheet", vin_nom: null, vin_tol: 0.1,
      blocks: [{ id: "B8", name: "single LDO", topology: "ldo_fixed", input_net: "VIN8", output_net: "OUT8",
        components: [{ ref: "U8", part: "MIC5209-5.0", role: "regulator", bbox: [10, 10, 20, 20] }],
        test_points: [{ id: "TP8", net: "OUT8", bbox: [40, 40, 10, 10] }] }],
    }));
    win.webContents.send("load-json", singlePath);
    await until(() => evaluate('overlay.data?.blocks?.[0]?.id === "B8" && overlay.img?.complete'));
    await evaluate('document.getElementById("btn-analyze").onclick()');
    await until(() => evaluate('overlay.issues.B8?.code === "missing_input"'));
    await evaluate('document.querySelector("#report-issues [data-issue-block=B8]").click()');
    assert.equal(await evaluate('overlay.data.sources?.length || 0'), 0);
    assert.equal(await evaluate('overlay.selectedIssueBlockId'), "B8");
    assert.equal(await evaluate('overlay.issueFrames.some(frame => frame.blockId === "B8")'), true);
    assert.equal(await evaluate('document.getElementById("overlay-inspector").classList.contains("hidden")'), false,
      "Single-sheet issues must have the same visible message-to-frame interaction");
    console.log("JOINT_ANALYSIS_OK");
  } finally {
    dialog.showOpenDialog = originalDialog;
    dialog.showMessageBox = originalMessage;
  }
};

module.exports.makeModel = makeModel;
