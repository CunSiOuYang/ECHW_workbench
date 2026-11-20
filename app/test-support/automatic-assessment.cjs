const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { dialog, nativeImage } = require("electron");
const { execFileSync } = require("node:child_process");

module.exports = async function verifyAutomaticAssessment(win, root) {
  const strict = process.argv.includes("--strict-automatic");
  const evaluate = source => win.webContents.executeJavaScript(source);
  const inbox = path.join(root, "copilot_inbox");
  const progressText = kind => evaluate(`(() => {
    const row = document.getElementById("workbench-${kind}-progress");
    return row?.getClientRects().length ? row.textContent : "";
  })()`);
  const screen = () => evaluate(`(() => {
    const visible = element => element.getClientRects().length && !element.closest("details:not([open])");
    const primary = document.querySelectorAll(".input-card button, #condition-overview button:not([data-modify-conditions])");
    const advanced = ["analysis-mode", "current-round", "previous-round", "btn-parameter-research", "log"];
    return {
      step: document.querySelector("#workbench-steps [aria-current=step]").dataset.step,
      primary: [...primary].filter(visible).map(button => button.id || button.dataset.workflowAction),
      advanced: advanced.filter(id => visible(document.getElementById(id))),
    };
  })()`);
  async function until(check, timeout = 12000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Automatic assessment UI timed out: " +
      await evaluate('document.getElementById("log").textContent + "\\n" + JSON.stringify(WorkflowUI.state.automatic)'));
  }
  assert.deepEqual(await screen(), { step: "import", primary: ["btn-import-schematic"], advanced: [] });
  if (strict) await evaluate('document.getElementById("analysis-mode").value = "strict"');
  const sourceFile = path.join(root, strict ? "synthetic-schematic.pdf" : "synthetic-automatic.png");
  const image = nativeImage.createFromBitmap(Buffer.alloc(480 * 240 * 4, 255), { width: 480, height: 240 }).toPNG();
  fs.writeFileSync(sourceFile, strict ? require("./preview-switching.cjs").makePdf([[1080, 684], [1080, 690]]) : image);
  const previousDialog = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async options => {
      assert.deepEqual(options.filters[0].extensions, ["png", "jpg", "jpeg", "bmp", "pdf"]);
      return { canceled: false, filePaths: [sourceFile] };
    };
    await evaluate('document.getElementById("btn-import-schematic").onclick()');
  } finally { dialog.showOpenDialog = previousDialog; }
  if (strict) {
    await until(() => evaluate('pdfState.pages.length === 2 && pdfState.pages.every(page => page.hiSaved)'));
    await evaluate('document.getElementById("pdf-close").click()');
    assert.deepEqual(await screen(), { step: "import", primary: ["btn-choose-pdf-pages"], advanced: [] });
    await evaluate('document.getElementById("btn-choose-pdf-pages").click()');
    await evaluate('document.getElementById("pdf-confirm").onclick()');
  }
  assert.deepEqual(await screen(), { step: "import", primary: ["btn-copilot"], advanced: [] });
  assert.equal(await progressText("recognition"), "", "Selecting a file must not start showing task progress");
  assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0,
    "File selection and PDF page confirmation must not submit analysis");
  await evaluate('document.getElementById("btn-copilot").onclick()');
  assert.deepEqual(await screen(), { step: "analysis", primary: [], advanced: [] },
    "A submitted drawing must not keep the start action visible while the assistant works");
  const request = JSON.parse(fs.readFileSync(path.join(inbox,
    fs.readdirSync(inbox).find(name => name.endsWith(".request.json"))), "utf8"));
  const monitorFor = async id => {
    await until(() => JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8")).task_progress?.request_id === id);
    return JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
  };
  const command = (monitor, id, mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive",
    "-File", path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
    "-SessionId", monitor.session_id, "-RequestId", id, "-DispatchId", monitor.task_progress.dispatch_id, ...extra],
  { encoding: "utf8", timeout: 15000 }).trim());
  const monitor = await monitorFor(request.fingerprint);
  await until(async () => /尚未收到 Copilot 接手确认/.test(await progressText("recognition")) &&
    await evaluate('document.getElementById("system-status").textContent.includes("等待接手")'));
  const claim = command(monitor, request.fingerprint, "Claim");
  assert.equal(claim.result, "CLAIMED");
  await until(async () => /已接管/.test(await progressText("recognition")));
  assert.match(await evaluate('document.getElementById("system-status").textContent'), /处理中/);
  const sources = request.sources || [{ id: "single" }];
  for (const source of sources) command(monitor, request.fingerprint, "Progress",
    ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", source.id]);
  await until(async () => (await progressText("recognition")).includes(`已读取 ${sources.length}/${sources.length} 个来源`));
  assert.match(await progressText("recognition"), /已完成来源核查/);
  command(monitor, request.fingerprint, "Progress", ["-ClaimId", claim.claim_id, "-Stage", "publishing"]);
  await until(async () => /正在保存 BOM 与识别模型/.test(await progressText("recognition")));
  const directory = path.join(root, "copilot_outbox", request.fingerprint);
  const manifest = request.sources && JSON.parse(fs.readFileSync(path.join(directory, "task.json"), "utf8"));
  const manual = { kind: "manual", verified: true, reference: "Synthetic fixture known specification" };
  const refs = ["U1", "U8", "U9", "U4", ...(strict ? ["U10", "U11"] : [])];
  const blocks = refs.map((ref, index) => ({
    id: "B" + (index + 1), name: ref + " synthetic supply", source_id: manifest?.sources[index === 0 ? 0 : 1].id || "",
    topology: "ldo_fixed", input_net: ["U8", "U9"].includes(ref) ? "VIN" + index : "12V", output_net: "OUT" + index,
    ...(["U1", "U8"].includes(ref) ? { load_current_a: ref === "U8" ? 2 : 0.02, parameter_sources: {
      load_current_a: { ...manual, values: { load: ref === "U8" ? 2 : 0.02 } } } } : {}),
    components: [{ ref, role: "regulator", part: ref === "U9" ? "UNIDENTIFIED-FIXTURE" : "MIC5209-5.0",
      bbox: strict ? index < 4 ? [402, 295 + index * 215, 24, 16] : [1240, 510 + (index - 4) * 215, 24, 16]
        : [20 + index * 100, 55, 40, 30], ...(index >= 3 ? {
        parameters: { vout_nom: 5, acc_total: 0.01, dropout_max_v: 0.3, iout_max_a: 0.5 },
        parameter_sources: { vout_nom: manual, acc_total: manual, dropout_max_v: manual,
          iout_max_a: { ...manual, limit_type: "guaranteed", spec_kind: "rated_limit" } },
      } : {}) }],
    test_points: index >= 4 ? [] : [{ id: "TP" + index, net: "OUT" + index,
      bbox: strict ? [940, 345 + index * 215, 20, 20] : [50 + index * 100, 120, 14, 14] }],
  }));
  fs.mkdirSync(directory, { recursive: true });
  const extraction = { schema_version: manifest ? 2 : 1, source_image: "automatic-fixture",
    ...(manifest ? { sources: manifest.sources } : {}), blocks, connections: [] };
  const file = path.join(directory, "extraction.json");
  fs.writeFileSync(file, JSON.stringify(extraction));
  fs.unlinkSync(path.join(inbox, request.fingerprint + ".request.json"));
  if (strict) {
    await until(() => evaluate('WorkflowUI.state.automatic?.phase === "needs-input"'));
    assert.deepEqual(await screen(), { step: "analysis", primary: ["conditions"], advanced: [] });
    assert.equal(await evaluate("WorkflowUI.state.workspace.runs.length"), 0);
    await evaluate('document.querySelector("[data-workflow-action=conditions]").click()');
    assert.match(await evaluate('document.querySelector("[data-analysis-apply]").textContent'), /保存并继续/);
    assert.equal(await evaluate('document.querySelector("[data-analysis-mode]").closest("details").open'), false);
    await evaluate(`(() => {
    for (const [key, value] of Object.entries({tempMin:"-40",tempMax:"85",load:"0.02"})) {
      const input=document.querySelector('[data-analysis-field="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));
    }
    for(const input of document.querySelectorAll('[data-analysis-field^="input."]')) {
      input.value=input.dataset.analysisField.endsWith(".nominal")?"12":"0.1";input.dispatchEvent(new Event("input"));
    }
    document.querySelector("[data-analysis-apply]").click();
    })()`);
  }
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "researching"'));
  assert.equal(await progressText("recognition"), "");
  assert.deepEqual(await screen(), { step: "analysis", primary: [], advanced: [] },
    "Querying should progress automatically instead of asking the user to select another action");
  if (!strict) {
    assert.match(await evaluate('document.querySelector(".workbench-condition-summary").textContent'), /0～50 °C（试算）.*12 V ±5%.*实际负载待补/);
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.conditions'), {});
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.inputChoices'), {});
    assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), false);
    await evaluate('document.querySelector("[data-modify-conditions]").click()');
    assert.equal(await evaluate('document.querySelector("[data-analysis-field=tempMin]").value'), "");
    assert.match(await evaluate('document.querySelector("[data-analysis-field=tempMin]").placeholder'), /试算/);
    await evaluate('document.getElementById("analysis-conditions-close").click()');
  }
  assert.equal(await evaluate("WorkflowUI.state.workspace.loadChoices.B2?.value || WorkflowUI.state.workspace.baseline.blocks[1].load_current_a"), 2);
  const id = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  const lookup = JSON.parse(fs.readFileSync(path.join(inbox, id + ".request.json"), "utf8"));
  assert.ok(lookup.groups.every(group => group.required.some(field => field.key === "iout_max_a")),
    "Automatic limit checks must still run when numerical mode is strict");
  const lookupMonitor = await monitorFor(id);
  await until(async () => /尚未收到 Copilot 接手确认/.test(await progressText("research")));
  assert.match(await evaluate('document.querySelector("#condition-overview strong").textContent'), /等待 Copilot 接手资料查询/);
  const lookupClaim = command(lookupMonitor, id, "Claim");
  assert.equal(lookupClaim.result, "CLAIMED");
  for (const [index, source] of lookup.sources.entries()) {
    command(lookupMonitor, id, "Progress", ["-ClaimId", lookupClaim.claim_id, "-Stage", "source_complete", "-SourceId", source.id]);
    if (index === 0) await until(async () => (await progressText("research")).includes(`已读取 1/${lookup.sources.length} 个来源`));
  }
  assert.match(await progressText("research"), /已核查一组器件资料/);
  command(lookupMonitor, id, "Progress", ["-ClaimId", lookupClaim.claim_id, "-Stage", "publishing"]);
  const official = { url: "https://www.microchip.com/synthetic-fixture.pdf", revision: "synthetic-fixture", page: 3,
    quote: "Synthetic transport test data, not actual manufacturer electrical characteristics",
    temp_min: -40, temp_max: 125, vin_min_v: 6, vin_max_v: 26, load_min_a: 0, load_max_a: 0.5,
    condition_scope: "full_operating_range" };
  fs.writeFileSync(path.join(root, lookup.output), JSON.stringify({
    session_id: lookupMonitor.session_id, request_id: id, dispatch_id: lookupMonitor.task_progress.dispatch_id,
    claim_id: lookupClaim.claim_id,
    groups: lookup.groups.map(group => group.part === "UNIDENTIFIED-FIXTURE"
      ? { id: group.id, candidates: [], missing: group.missing, notes: "Synthetic fixture deliberately has no public data" }
      : { id: group.id, missing: [], candidates: [{
        manufacturer: "Microchip", part: "MIC5209-5.0", match: "exact", parameters: {
          vout_nom: { value: 5, unit: "V", limit_type: "guaranteed", source: official },
          acc_total: { value: 1, unit: "%", limit_type: "guaranteed", source: official },
          dropout_max_v: { value: 0.6, unit: "V", limit_type: "guaranteed",
            source: { ...official, condition_scope: "specified_test_conditions", load_min_a: 0.5, load_max_a: 0.5 } },
          iout_max_a: { value: 0.5, unit: "A", limit_type: "guaranteed", source: { ...official, spec_kind: "rated_limit" } },
        },
      }] }),
  }));
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "delivered"'));
  assert.deepEqual(await screen(), { step: "result", primary: ["report"], advanced: [] });
  assert.equal(await progressText("research"), "", "Finished lookup progress must not carry over to the report");
  assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), true);
  assert.equal(await evaluate('document.getElementById("overlay-inspector").classList.contains("hidden")'), true);
  await evaluate('document.querySelector("#workbench-tools > summary").click()');
  assert.deepEqual((await screen()).advanced, ["analysis-mode", "btn-parameter-research"]);
  await evaluate(`document.getElementById("previous-round").closest("details").querySelector("summary").click();
    const previous = document.getElementById("previous-round");
    previous.value = WorkflowUI.state.workspace.runs[0].id; previous.onchange();`);
  assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), false,
    "Side-by-side history remains available when explicitly selected");
  await evaluate(`document.getElementById("previous-round").value="";document.getElementById("previous-round").onchange();
    document.querySelector("#workbench-tools > summary").click();`);
  assert.deepEqual((await screen()).advanced, []);
  const summary = await evaluate("WorkflowUI.state.delivery.summary");
  assert.equal(summary.supported.length, strict ? 1 : 0);
  assert.equal(summary.reference.length, strict ? 0 : 2);
  assert.equal(summary.risks.length, 1);
  assert.equal(summary.unassessed.length, strict ? 2 : 1);
  assert.match(summary.risks[0].reason, /2 A.*0.5 A/);
  if (!strict) {
    assert.equal(summary.reference[0].quality, "reference");
    assert.ok(summary.reference.every(point => point.trial && point.assumptions.length));
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.conditions'), {});
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.inputChoices'), {});
  }
  assert.ok(summary.unassessed.some(item => item.block_id === "B3"));
  assert.equal(await evaluate("overlay.results['B2:TP1'] || null"), null,
    "An overloaded rail must never display a fabricated regulated voltage");
  assert.equal(await evaluate('document.getElementById("parameter-research-dialog").open'), false,
    "Normal official-source imports must not interrupt the engineer with per-parameter confirmations");
  assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0,
    "Unresolved data must terminate as an explicit outcome, not trigger an automatic retry loop");
  const delivery = await evaluate("WorkflowUI.state.delivery");
  assert.equal(fs.existsSync(delivery.path), true);
  const report = fs.readFileSync(delivery.path, "utf8");
  if (!strict) assert.match(report, /方案试算/);
  assert.match(report, /2 A.*0.5 A/);
  assert.match(report, /还不能下结论/);
  const mainReport = report.split("<details>")[0];
  assert.ok(mainReport.indexOf("优先处理的问题") < mainReport.indexOf("电压计算结果"));
  assert.match(mainReport, /U8.*负载电流超出器件额定值/);
  assert.match(mainReport, /影响：.*可能限流或掉压/);
  assert.match(mainReport, /建议：.*重新选型/);
  assert.doesNotMatch(mainReport, /https:|conditionSources|parameter_sources|acc_total|dropout_max_v/);
  assert.equal(await evaluate('document.querySelector("#assessment-delivery [data-assessment-category]").dataset.assessmentCategory'), "risks");
  await evaluate('document.querySelector("[data-workflow-action=report]").onclick()');
  assert.equal(await evaluate('document.querySelectorAll("#generated-report-content h1").length'), 1);
  assert.equal(await evaluate('document.querySelector("#generated-report-content details").open'), false);
  assert.equal(await evaluate('Array.from(document.querySelectorAll("#generated-report-content tr")).some(row=>/^[-:]+$/.test(row.textContent))'), false);
  const exported = path.join(root, "readable-assessment.md");
  const previousSave = dialog.showSaveDialog;
  try {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exported });
    await evaluate('document.getElementById("report-export").onclick()');
  } finally { dialog.showSaveDialog = previousSave; }
  assert.equal(fs.readFileSync(exported, "utf8"), report);
  await evaluate('document.getElementById("report-close").click()');
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(extraction));
  if (process.env.WCCA_CAPTURE_DIR) {
    fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
    const size = win.getSize();
    try {
      for (const [width, height] of [[1280, 900], [760, 820]]) {
        win.setSize(width, height);
        await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert.equal(await evaluate(`(() => {const panel=document.getElementById("assessment-delivery");
          return panel.scrollWidth<=panel.clientWidth;})()`), true);
        fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `${strict ? "strict" : "automatic"}-delivery-${width}.png`), (await win.webContents.capturePage()).toPNG());
        await evaluate('document.getElementById("btn-generate-report").onclick()');
        assert.equal(await evaluate('document.getElementById("generated-report").scrollWidth <= document.getElementById("generated-report").clientWidth'), true);
        fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `${strict ? "strict" : "automatic"}-report-${width}.png`), (await win.webContents.capturePage()).toPNG());
        await evaluate('document.getElementById("report-close").click()');
      }
    } finally { win.setSize(...size); }
  }
  if (strict) {
    const overload = async (...blockIds) => {
      const source = { kind: "manual", verified: true, reference: "Synthetic fixture actual load" };
      const loads = Object.fromEntries(blockIds.map(id => [id, { value: 2, source }]));
      await evaluate(`WorkflowUI.saveChoices(${JSON.stringify({ loads })})`);
      await evaluate("WorkflowUI.analyze()");
    };
    const visibleRisks = () => evaluate(String.raw`Array.from(document.querySelectorAll("#assessment-delivery .assessment-location"))
      .filter(button => button.getClientRects().length && !button.closest("details:not([open])"))
      .map(button => /· (U\d+)（/.exec(button.textContent)?.[1])`);
    const clickRisk = ref => evaluate(`Array.from(document.querySelectorAll(".assessment-location"))
      .find(button => button.textContent.includes(${JSON.stringify(`· ${ref}（`)})).click()`);
    const overflowSummary = "#assessment-delivery details > summary";
    const firstThree = ["U8", "U4", "U10"];
    await overload("B4", "B5");
    assert.equal(await evaluate('WorkflowUI.state.workspace.check?.results._analysis_status'), "unavailable");
    assert.deepEqual(await evaluate('Object.keys(overlay.results)'), [],
      "The risk-only schematic must contain no TP voltages or warnings to drive the animation");
    assert.deepEqual(await visibleRisks(), firstThree, "All three risks must be listed without expanding the card");
    assert.equal(await evaluate(`Boolean(document.querySelector(${JSON.stringify(overflowSummary)}))`), false);
    const [pageOne, pageTwo] = manifest.sources.map(source => source.id);
    await evaluate('document.querySelector("#overlay-sheets").children[1].click()');
    await until(() => evaluate(`overlay.sourceId === ${JSON.stringify(pageTwo)} && overlay.img?.complete && overlay.components.some(marker => marker.ref === "U8")`));
    const pixels = () => evaluate(`(() => {
      const sample = ([left, top, , height]) =>
        [...overlay.ctx.getImageData(left, top + Math.floor(height / 2), 1, 1).data].slice(0, 3);
      return {
        devices: ["U8", "U4"].map(ref => sample(overlay.components.find(marker => marker.ref === ref).bbox)),
        unassessed: sample(overlay.issueFrames.find(frame => frame.blockId === "B3").bbox),
      };
    })()`);
    let bright, dim;
    await until(async () => {
      const sample = await pixels();
      if (sample.devices.every(([, green]) => green < 70)) bright = sample;
      if (sample.devices.every(([, green]) => green > 100 && green < 230)) dim = sample;
      return bright && dim;
    }, 2500);
    assert.equal(await evaluate("overlay.flashBlockId"), "", "Risk devices must flash without a user selecting a module");
    assert.deepEqual(bright.unassessed, dim.unassessed, "An unassessed branch must stay static while actual risks flash");
    await evaluate(`(() => {
      const display = document.getElementById("overlay-display");
      display.value = "none"; display.dispatchEvent(new Event("change"));
    })()`);
    await until(() => evaluate('overlay.blinkOn'), 2500);
    assert.deepEqual((await pixels()).devices, [[255, 255, 255], [255, 255, 255]],
      "Hiding persistent annotations must stop the flashes and leave the underlying drawing visible");
    await evaluate('document.querySelector("#overlay-sheets").children[0].click()');
    await until(() => evaluate(`overlay.sourceId === ${JSON.stringify(pageOne)} && overlay.img?.complete`));
    await clickRisk("U10");
    await until(() => evaluate(`overlay.sourceId === ${JSON.stringify(pageTwo)} && overlay.img?.complete &&
      document.getElementById("module-diagnostic-title").textContent.includes("U10") &&
      overlay.selectedLocation?.bbox?.[0] === 1240 && overlay.selectedLocation?.bbox?.[2] === 24`), 3000);
    assert.ok(await evaluate("overlay.scale < 0.5"), "The test must exercise a shrunken full PDF page");
    const visiblePixels = () => evaluate(`(() => {
      const { canvas, scale } = overlay;
      const projected = document.createElement("canvas");
      projected.width = Math.round(canvas.getBoundingClientRect().width);
      projected.height = Math.round(canvas.getBoundingClientRect().height);
      const ctx = projected.getContext("2d");
      ctx.drawImage(canvas, 0, 0, projected.width, projected.height);
      const [x, y, , h] = overlay.selectedLocation.bbox;
      const left = Math.round(x * scale - 7);
      const top = Math.floor((y + h / 2) * scale);
      const row = ctx.getImageData(left - 2, top, 5, 1).data;
      return [...row].filter((_, index) => index % 4 === 1);
    })()`);
    let sharp, faded;
    await until(async () => {
      const row = await visiblePixels();
      if (row.filter(green => green < 80).length >= 3) sharp = true;
      if (row.every(green => green > 100) && row.filter(green => green < 220).length >= 3) faded = true;
      return sharp && faded;
    }, 2500);
    assert.equal(await evaluate('document.getElementById("overlay-display").value'), "none",
      "Locating a risk must not turn on the other persistent overlays");
    await clickRisk("U4");
    await until(() => evaluate(`overlay.selectedLocation?.bbox?.[1] === 940 &&
      document.getElementById("module-diagnostic-title").textContent.includes("U4")`), 3000);
    await until(() => evaluate('overlay.selectedLocation?.assessmentFocus?.flashUntil === 0'), 4500);
    assert.ok((await visiblePixels()).filter(green => green < 80).length >= 3,
      "After flashing, the selected device must remain highlighted");
    await overload("B6");
    assert.deepEqual(await visibleRisks(), firstThree, "The fourth risk should be collapsed by default");
    assert.match(await evaluate('document.querySelector(".assessment-counts").textContent'), /风险 4 项/);
    const toggleOverflow = () => evaluate(`document.querySelector(${JSON.stringify(overflowSummary)}).click()`);
    await toggleOverflow();
    assert.deepEqual(await visibleRisks(), [...firstThree, "U11"], "Expand all risks inline without opening a report");
    await evaluate('document.getElementById("analysis-mode").dispatchEvent(new Event("input"))');
    assert.deepEqual(await visibleRisks(), [...firstThree, "U11"], "Refreshing the same assessment must preserve the expanded list");
    await clickRisk("U11");
    await until(() => evaluate(`overlay.sourceId === ${JSON.stringify(pageTwo)} &&
      overlay.selectedLocation?.assessmentFocus?.label === "U11"`), 3000);
    await toggleOverflow();
    assert.deepEqual(await visibleRisks(), firstThree, "Collapsing the details must not hide the first three risks");

    const openFromDiagram = async (ref, blockId) => {
      await evaluate(`(() => {
        const marker = overlay.components.find(item => item.ref === ${JSON.stringify(ref)} && item.blockId === ${JSON.stringify(blockId)});
        const [left, top, width, height] = marker.bbox;
        const bounds = overlay.canvas.getBoundingClientRect();
        overlay.canvas.dispatchEvent(new MouseEvent("click", {
          clientX: bounds.left + (left + width / 2) * overlay.scale,
          clientY: bounds.top + (top + height / 2) * overlay.scale,
        }));
      })()`);
      await until(() => evaluate(`!document.getElementById("component-popover").classList.contains("hidden") &&
        document.getElementById("component-title").textContent === ${JSON.stringify(ref)}`), 3000);
    };
    const markedFields = () => evaluate(`Array.from(document.querySelectorAll("#component-fields .component-property-risk [data-property]"))
      .map(input => input.dataset.property)`);
    await openFromDiagram("U11", "B6");
    assert.deepEqual(await markedFields(), ["iout_max_a"], "Only the implicated rating, not voltage or dropout, should be flagged");
    assert.deepEqual(await evaluate(`(() => {
      const input = document.querySelector('#component-fields [data-property="iout_max_a"]');
      const row = input.closest(".component-property");
      return { visible: input.getClientRects().length > 0 && !input.closest("details:not([open])"),
        badge: row.querySelector(".component-risk-badge").textContent,
        note: document.getElementById(input.getAttribute("aria-describedby")).textContent };
    })()`), { visible: true, badge: "! 本轮风险", note: "本轮检查：实际负载 2 A；器件额定输出 0.5 A" });
    await evaluate(`(() => {
      const input = document.querySelector('#component-fields [data-property="iout_max_a"]');
      input.value = '0.45';
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return document.getElementById("component-save").onclick();
    })()`);
    assert.equal(await evaluate('document.querySelector("#component-fields .component-risk-badge").textContent'), "! 上次风险");
    assert.match(await evaluate('document.querySelector("#component-fields .component-risk-note").textContent'),
      /上次检查：实际负载 2 A；器件额定输出 0\.5 A/, "The badge must describe the saved comparison, not the untested edited value");
    await openFromDiagram("U9", "B3");
    assert.deepEqual(await markedFields(), [], "Missing information for another part is not a parameter risk");

    await evaluate(`(() => {
      const rounds = document.getElementById("current-round");
      rounds.value = ${JSON.stringify(delivery.snapshot_id)};
      return rounds.onchange();
    })()`);
    await openFromDiagram("U8", "B2");
    assert.equal(await evaluate('document.getElementById("component-round").textContent'), "历史只读");
    assert.match(await evaluate('document.querySelector("#component-fields [data-readonly-property=iout_max_a]").textContent'),
      /本轮风险.*额定输出.*0\.5 A/, "A historical risk should still point to the rating used in that run");
    console.log("AUTOMATIC_ASSESSMENT_OK"); return;
  }
  const savedRuns = await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)");
  await evaluate('document.getElementById("btn-auto-assess").onclick()');
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "researching"'));
  const failedId = await evaluate("WorkflowUI.state.automatic.waitingId");
  const failedMonitor = await monitorFor(failedId);
  const failedClaim = command(failedMonitor, failedId, "Claim");
  assert.equal(failedClaim.result, "CLAIMED");
  command(failedMonitor, failedId, "Progress", ["-ClaimId", failedClaim.claim_id,
    "-Stage", "error", "-Message", "Synthetic lookup failure"]);
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "paused"'));
  assert.match(await evaluate("WorkflowUI.state.automatic.message"), /Synthetic lookup failure/);
  assert.equal(await progressText("research"), "", "A paused lookup must not keep showing an active progress line");
  assert.equal(await evaluate('document.getElementById("btn-auto-assess").disabled'), false,
    "A failed lookup must not permanently disable automatic assessment");
  await evaluate('document.getElementById("btn-auto-assess").onclick()');
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "researching"'));
  const retryId = await evaluate("WorkflowUI.state.automatic.waitingId");
  assert.notEqual(retryId, failedId);
  const retry = JSON.parse(fs.readFileSync(path.join(inbox, retryId + ".request.json"), "utf8"));
  const retryMonitor = await monitorFor(retryId);
  const retryClaim = command(retryMonitor, retryId, "Claim");
  assert.equal(retryClaim.result, "CLAIMED");
  await evaluate('document.getElementById("analysis-mode").value="strict";document.getElementById("analysis-mode").dispatchEvent(new Event("input"))');
  for (const source of retry.sources) command(retryMonitor, retryId, "Progress",
    ["-ClaimId", retryClaim.claim_id, "-Stage", "source_complete", "-SourceId", source.id]);
  command(retryMonitor, retryId, "Progress", ["-ClaimId", retryClaim.claim_id, "-Stage", "publishing"]);
  fs.writeFileSync(path.join(root, retry.output), JSON.stringify({
    session_id: retryMonitor.session_id, request_id: retryId, dispatch_id: retryMonitor.task_progress.dispatch_id,
    claim_id: retryClaim.claim_id, groups: retry.groups.map(group => ({
      id: group.id, candidates: [], missing: group.missing, notes: "Synthetic no-new-data result",
    })),
  }));
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.status === "complete" && WorkflowUI.state.automatic?.phase === "paused"'));
  assert.match(await evaluate("WorkflowUI.state.automatic.message"), /输入已改变/);
  assert.equal(await evaluate('document.getElementById("analysis-mode").value'), "strict",
    "Late lookup results must not restore the old selected analysis mode");
  assert.equal(await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)"), savedRuns,
    "Failed lookups and unchanged cached estimates must not create spurious numeric rounds");
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(extraction));
  console.log("AUTOMATIC_ASSESSMENT_OK");
};
