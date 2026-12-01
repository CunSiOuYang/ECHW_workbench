const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { dialog } = require("electron");
const { execFileSync, execFile } = require("node:child_process");
const { DatasheetCache } = require("../datasheet-cache");
const { WorkspaceStore } = require("../workspace-store");

module.exports = async function verifyParameterWorkflow(win, root, image) {
  const evaluate = async source => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (error) { throw new Error(`Parameter UI evaluation failed: ${source}`, { cause: error }); }
  };
  const display = value => evaluate(`(() => {const select=document.getElementById("overlay-display");
    select.value=${JSON.stringify(value)};select.dispatchEvent(new Event("change"));})()`);
  const clickDiagram = (id, x, y) => evaluate(`(() => {const canvas=document.getElementById(${JSON.stringify(id)});
    const bounds=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+${x}*bounds.width/canvas.width,
      clientY:bounds.top+${y}*bounds.height/canvas.height,bubbles:true}));})()`);
  await evaluate('document.getElementById("analysis-mode").value="strict"');
  async function until(check) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Parameter UI timed out: " + await evaluate('document.getElementById("log").textContent'));
  }
  async function captureConditionState(name, panelId = "module-diagnostic") {
    const size = win.getSize();
    try {
      for (const [width, height] of [[1280, 900], [760, 820]]) {
        win.setSize(width, height);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await evaluate(`(() => {
          const panel=document.getElementById(${JSON.stringify(panelId)});const bounds=panel.getBoundingClientRect();
          return bounds.left>=0&&bounds.top>=0&&bounds.right<=innerWidth&&bounds.bottom<=innerHeight&&panel.scrollWidth<=panel.clientWidth;
        })()`), true, "Condition overview and inline editors must fit narrow and desktop viewports");
        if (process.env.WCCA_CAPTURE_DIR) {
          fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
          fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `${name}-${width}.png`), (await win.webContents.capturePage()).toPNG());
        }
      }
    } finally {
      win.setSize(...size);
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    }
  }
  await until(() => evaluate('window.WorkflowUI?.enabled'));
  assert.equal(await evaluate('document.getElementById("json-text").getClientRects().length'), 0);
  const circuitFile = path.join(root, "input-circuit.png");
  const bomFile = path.join(root, "input-bom.png");
  fs.writeFileSync(circuitFile, image); fs.writeFileSync(bomFile, image);
  const originalDialog = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [circuitFile] });
    await evaluate('document.getElementById("btn-pick-image").onclick()');
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [bomFile] });
    await evaluate('document.getElementById("btn-add-bom").onclick()');
    assert.deepEqual(await evaluate('Array.from(document.querySelectorAll(".source-purpose select")).map(select=>select.value)'), ["circuit", "bom"]);
    await evaluate('document.getElementById("btn-copilot").onclick()');
    const requests = fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json"));
    assert.equal(requests.length, 1);
    const request = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", requests[0]), "utf8"));
    assert.deepEqual(request.sources.map(source => source.purpose), ["circuit", "bom"]);
    assert.match(await evaluate('document.getElementById("log").textContent'), /已提交 1 张电路图、1 张 BOM/);
    await until(() => {
      const monitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
      return monitor.task_progress?.request_id === request.fingerprint;
    });
    const monitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
    const command = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
      "-SessionId", monitor.session_id, "-RequestId", request.fingerprint,
      "-DispatchId", monitor.task_progress.dispatch_id, ...extra], { encoding: "utf8", timeout: 15000 }).trim());
    const claim = command("Claim");
    assert.equal(claim.result, "CLAIMED");
    await until(() => evaluate('document.getElementById("log").textContent.includes("分析助手已接管")'));
    command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", request.sources[0].id]);
    await until(() => evaluate('document.getElementById("log").textContent.includes("已读取 1/2 个来源")'));
    command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", request.sources[1].id]);
    await until(() => evaluate('document.getElementById("log").textContent.includes("已读取 2/2 个来源")'));
    command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "linking_bom"]);
    await until(() => evaluate('document.getElementById("log").textContent.includes("正在关联 BOM 与物理器件")'));
    fs.unlinkSync(path.join(root, "copilot_inbox", requests[0]));
  } finally { dialog.showOpenDialog = originalDialog; }
  const diagram = await evaluate(`(() => {
    const canvas=document.createElement("canvas");canvas.width=1024;canvas.height=640;
    const context=canvas.getContext("2d");context.fillStyle="#fff";context.fillRect(0,0,1024,640);
    context.strokeStyle="#334155";context.lineWidth=2;context.strokeRect(320,200,190,140);
    context.beginPath();context.moveTo(120,270);context.lineTo(320,270);context.moveTo(510,270);context.lineTo(860,270);
    context.moveTo(415,340);context.lineTo(415,430);context.stroke();context.fillStyle="#111827";context.font="18px sans-serif";
    context.fillText("12 V",120,250);context.fillText("U1",390,185);context.fillText("LDO",390,275);
    context.fillText("OUT",800,250);context.fillText("TP1",770,235);
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  const directory = path.join(root, "copilot_outbox", "123456abcdef");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "original.png"), Buffer.from(diagram, "base64"));
  const extraction = { source_image: "board", vin_nom: 12, vin_tol: 0.1,
    input_reference: "validated fixture supply range", blocks: [{
    id: "B1", name: "LDO", topology: "ldo_fixed", input_net: "VIN", output_net: "OUT",
    components: [{ ref: "U1", role: "regulator", part: "MIC5209-5.0", bbox: [320, 200, 190, 140] }],
    test_points: [{ id: "TP1", net: "OUT", bbox: [780, 260, 16, 16] }],
  }], inventory: [
    { ref: "U1", part: "MIC5209-5.0", bbox: [320, 200, 190, 140] },
    { ref: "R99", value: 10000, bbox: [160, 420, 24, 48] },
    { ref: "R99", board_id: "second-board", part: "other-board-resistor", bbox: [426, 250, 22, 32] },
  ] };
  fs.writeFileSync(path.join(directory, "extraction.json"), JSON.stringify(extraction));
  fs.writeFileSync(path.join(directory, "bom.json"), JSON.stringify({ rows: [{ id: "b1", refs: ["U1"],
    part_number: "stock-100", manufacturer: "Microchip", manufacturer_part: "MIC5209-5.0",
    properties: { package: "SOT-223" }, source: { reference: "fixture BOM page 2" } }] }));
  const file = path.join(directory, "extraction.json");
  const seedConditions = file => new WorkspaceStore(root).save(file, 0, [], {
    conditions: {
      temperature: { values: { tempMin: -40, tempMax: 85 }, source: { kind: "manual", verified: true, reference: "fixture project temperature" } },
      load: { values: { load: 0.02 }, source: { kind: "manual", verified: true, reference: "fixture project load" } },
    }, inputs: { B1: { nominal: 12, tolerance: 0.1, reference: "fixture supply",
      source: { kind: "manual", reference: "fixture supply", verified: true } } },
  });
  seedConditions(file);
  await evaluate('document.getElementById("p-temp-min").value="-40";document.getElementById("p-temp-max").value="85";document.getElementById("p-load").value="0.02";document.getElementById("parameter-reference").value="fixture project operating conditions"');
  win.webContents.send("load-json", file);
  await until(() => evaluate("WorkflowUI.state.workspace"));
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace?.check && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 0);
  assert.equal(await evaluate('WorkflowUI.state.workspace.check.results._analysis_status'), "unavailable",
    "Initial checks must not borrow assumed precision or create an empty analysis round");
  assert.equal(await evaluate('document.getElementById("btn-generate-report").disabled'), false);
  assert.match(await evaluate('document.getElementById("current-round").textContent'), /当前检查/);
  assert.equal(fs.existsSync(path.join(directory, "wcca.md")), false, "Analysis does not generate a formal report automatically");
  await until(() => evaluate('overlay.img?.complete'));
  await evaluate('document.getElementById("btn-parameter-research").onclick()');
  await evaluate('document.getElementById("research-close").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment?.job?.status === "queued"'));
  await evaluate('document.getElementById("btn-module-conditions").onclick()');
  const helpBounds = await evaluate(`(() => {
    const help=document.querySelector(".parameter-help");const bounds=help.getBoundingClientRect();
    return {x:Math.round(bounds.left+bounds.width/2),y:Math.round(bounds.top+bounds.height/2)};
  })()`);
  win.webContents.sendInputEvent({ type: "mouseMove", ...helpBounds });
  await until(() => evaluate('getComputedStyle(document.querySelector(".parameter-tooltip")).display !== "none"'));
  win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...helpBounds });
  win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...helpBounds });
  win.webContents.sendInputEvent({ type: "mouseMove", x: 1, y: 1 });
  await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".parameter-tooltip")).display'), "none",
    "A clicked parameter help must disappear as soon as the pointer leaves");
  await evaluate('document.querySelector(".parameter-help").focus()');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".parameter-tooltip")).display'), "none",
    "Focus alone must not pin the parameter help");
  await evaluate('document.getElementById("analysis-conditions-close").click()');
  const researchId = await evaluate('WorkflowUI.state.workspace.enrichment.job.id');
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "research");
  await captureConditionState("first-check-research", "condition-overview");
  const researchRequest = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", researchId + ".request.json"), "utf8"));
  assert.equal(researchRequest.type, "parameter_lookup");
  await until(() => JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8")).task_progress?.request_id === researchId);
  const researchMonitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
  const researchCommand = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
    "-SessionId", researchMonitor.session_id, "-RequestId", researchId, "-DispatchId", researchMonitor.task_progress.dispatch_id, ...extra],
  { encoding: "utf8", timeout: 15000 }).trim());
  const researchClaim = researchCommand("Claim");
  assert.equal(researchClaim.result, "CLAIMED");
  for (const source of researchRequest.sources) researchCommand("Progress", ["-ClaimId", researchClaim.claim_id,
    "-Stage", "source_complete", "-SourceId", source.id]);
  researchCommand("Progress", ["-ClaimId", researchClaim.claim_id, "-Stage", "publishing"]);
  const evidence = { url: "https://ww1.microchip.com/downloads/en/DeviceDoc/MIC5209.pdf", revision: "fixture", page: 3,
    quote: "Fixture guaranteed electrical characteristics", temp_min: -40, temp_max: 125, condition_scope: "full_operating_range",
    vin_min_v: 6, vin_max_v: 26, load_min_a: 0, load_max_a: 0.5 };
  fs.writeFileSync(path.join(root, researchRequest.output), JSON.stringify({ session_id: researchMonitor.session_id, request_id: researchId,
    dispatch_id: researchMonitor.task_progress.dispatch_id, claim_id: researchClaim.claim_id,
    groups: researchRequest.groups.map(query => ({ id: query.id, missing: [], candidates: [{ manufacturer: "Microchip",
      part: "MIC5209-5.0", package: "SOT-223", match: "exact", parameters: {
        vout_nom: { value: 5, unit: "V", limit_type: "guaranteed", source: evidence },
        acc_total: { value: 1, unit: "%", limit_type: "guaranteed", source: evidence },
        dropout_max_v: { value: 300, unit: "mV", limit_type: "guaranteed", source: evidence },
      } }] })) }));
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.status === "complete"'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 0,
    "Research completion must not silently create an analysis round");
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "analysis");
  assert.equal(await evaluate('ComponentWorkspace.properties(WorkflowUI.state.workspace,ComponentWorkspace.components(WorkflowUI.state.workspace).find(device=>device.ref==="U1").id).find(field=>field.key==="acc_total").value'), 0.01,
    "A claimed, verified lookup result must fill the field without per-field manual entry");
  assert.equal(await evaluate('document.getElementById("overlay-display").value'), "focus");
  const hiddenLayers = await evaluate(`(() => {
    const control=document.getElementById("overlay-display");control.value="none";control.dispatchEvent(new Event("change"));
    const original=document.createElement("canvas");original.width=overlay.canvas.width;original.height=overlay.canvas.height;
    original.getContext("2d").drawImage(overlay.img,0,0);
    const first=original.getContext("2d").getImageData(0,0,original.width,original.height).data;
    const second=overlay.ctx.getImageData(0,0,original.width,original.height).data;
    return first.every((value,index)=>value===second[index]);
  })()`);
  assert.equal(hiddenLayers, true, "No persistent annotations should leave the source image untouched");
  assert.equal(await evaluate('localStorage.getItem("wcca-overlay-display")'), "none");
  await clickDiagram("overlay-canvas", 437, 264);
  await until(() => evaluate('document.getElementById("component-title").textContent === "R99"'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /second-board.*other-board-resistor/s,
    "A smaller symbol inside a module must open its own device, never another board's identically named device");
  await clickDiagram("overlay-canvas", 172, 440);
  await until(() => evaluate('document.getElementById("component-fields").textContent.includes("型号：未识别")'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /未纳入本次计算/);
  await clickDiagram("overlay-canvas", 788, 268);
  await until(() => evaluate('document.getElementById("component-title").textContent === "测试点 TP1"'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /未评估/);
  await evaluate('document.getElementById("component-close").click();clearLocationSelection()');
  await display("focus");
  assert.equal(await evaluate('overlay.components.filter(component=>component.ref==="U1").length'), 1,
    "A physical component at the same location must not be drawn again from inventory");
  assert.deepEqual(await evaluate('Array.from(overlay.ctx.getImageData(440,200,1,1).data).slice(0,3)'), [180, 83, 9],
    "Missing component evidence must keep its amber border instead of being repainted by inventory or presented as a calculated failure");
  const mergedLocations = await evaluate(`(() => {
    const model=JSON.parse(JSON.stringify(overlay.data));
    model.inventory[0].locations=[{source_id:"",bbox:[560,420,80,50]}];
    model.inventory.push({ref:"U1",part:"MIC5209-5.0",board_id:"another-board",bbox:[320,200,190,140]});
    const components=collectOverlayComponents(model,"");
    return components.filter(component=>component.ref==="U1").length;
  })()`);
  assert.equal(mergedLocations, 3, "Distinct symbols and boards must survive location deduplication");
  assert.equal(await evaluate(`(() => {
    const model=JSON.parse(JSON.stringify(overlay.data));
    model.sources=[{id:"S1",width:1024,height:640},{id:"S2",width:1024,height:640}];
    model.blocks[0].source_id="S1";model.inventory[0].source_id="S2";
    return collectOverlayComponents(model,"S2").find(component=>component.ref==="U1")?.blockId;
  })()`), "B1", "Cross-sheet inventory locations must retain their calculation and risk owner");
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]").click()');
  await until(() => evaluate('!document.getElementById("module-diagnostic").classList.contains("hidden")'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /器件参数/);
  assert.equal(await evaluate('document.querySelectorAll(".supply-input-form").length'), 0,
    "A component evidence issue must not ask for a different supply input");
  assert.equal(await evaluate('document.querySelector("[data-diagnostic-component=U1]").textContent'), "U1 · 来源待核实");
  assert.equal(await evaluate('document.querySelector(".tab.active").dataset.tab'), "flow");
  await evaluate('document.getElementById("module-diagnostic-close").click()');
  const moduleFrameClick = await evaluate(`(async () => {
    const frame=overlay.issueFrames.find(item=>item.blockId==="B1");
    const bounds=overlay.canvas.getBoundingClientRect();
    const point={x:600,y:300};
    const errors=[];const capture=event=>errors.push(String(event.reason?.stack||event.reason||event.message));
    window.addEventListener("unhandledrejection",capture);window.addEventListener("error",capture);
    overlay.canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+point.x*overlay.scale,clientY:bounds.top+point.y*overlay.scale,bubbles:true}));
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    window.removeEventListener("unhandledrejection",capture);window.removeEventListener("error",capture);
    return {frame,point,layers:overlay.layers,selected:overlay.selectedIssueBlockId,module:WorkflowUI.state.moduleId,errors};
  })()`);
  assert.ok(moduleFrameClick.frame, JSON.stringify(moduleFrameClick));
  assert.equal(moduleFrameClick.module, "B1", JSON.stringify(moduleFrameClick));
  await until(() => evaluate('!document.getElementById("module-diagnostic").classList.contains("hidden")'));
  assert.equal(await evaluate('WorkflowUI.state.moduleId'), "B1", "Clicking the empty area inside a whole-module frame must open its diagnosis");
  await until(() => evaluate('!overlay.blinkOn'));
  await evaluate(`(() => {
    const bounds = overlay.canvas.getBoundingClientRect();
    overlay.canvas.dispatchEvent(new MouseEvent("click", { clientX: bounds.left + 350 * overlay.scale,
      clientY: bounds.top + 250 * overlay.scale, bubbles: true }));
  })()`);
  assert.equal(await evaluate('document.getElementById("comparison-change-detail").classList.contains("hidden")'), true,
    "A check without a computed round must not pretend to have comparison results");
  await until(() => evaluate('!document.getElementById("component-popover").classList.contains("hidden")'));
  assert.ok(await evaluate('overlay.selectedLocation?.bbox'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /BOM.*fixture BOM/);
  assert.equal(await evaluate('document.querySelector("[data-property=package]")'), null,
    "Package metadata must not remain an irrelevant editable calculation input");
  const position = await evaluate('({ left: document.getElementById("component-popover").style.left, top: document.getElementById("component-popover").style.top })');
  await evaluate('overlay.canvas.dispatchEvent(new MouseEvent("mousemove", {clientX:0,clientY:0}))');
  assert.deepEqual(await evaluate('({ left: document.getElementById("component-popover").style.left, top: document.getElementById("component-popover").style.top })'), position);
  await evaluate('document.querySelector("[data-property=acc_total]").value="-1"; document.getElementById("component-save").click()');
  await until(() => evaluate('document.getElementById("component-error").textContent.length > 0'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.revision'), 4);
  await evaluate(`for (const [key,value] of Object.entries({vout_nom:"5",acc_total:"0.01",dropout_max_v:"0.3",reference:"verified full-range device specification",verified:"true"})) {
    const input=document.querySelector('[data-property="'+key+'"]'); input.value=value; input.dispatchEvent(new Event("input")); }`);
  await evaluate('document.getElementById("component-save").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.revision > 0'));
  assert.match(await evaluate('document.getElementById("workflow-status").textContent'), /待重新分析/);
  assert.equal(await evaluate('WorkflowUI.comparison()?.pending'), true,
    "Changes to the current draft may be previewed against its saved check");
  assert.equal(await evaluate('document.getElementById("previous-round").disabled'), true,
    "One check plus an uncalculated draft is not two saved records");
  assert.equal(await evaluate('document.getElementById("comparison-change-connector").classList.contains("hidden")'), true,
    "A first-round draft must not draw a fake previous-pane connector");
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 1 && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].number'), 1);
  assert.equal(await evaluate('WorkflowUI.state.workspace.check'), undefined);
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "complete");
  await evaluate('WorkflowUI.openComponent({ref:"U1"})');
  await evaluate(`for (const [key,value] of Object.entries({vout_nom:"5.1",reference:"verified adjusted device specification",verified:"true"})) {
    const input=document.querySelector('[data-property="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));
  } document.getElementById("component-save").click()`);
  await until(() => evaluate('document.querySelector("[data-property=verified]").value === "false"'));
  await evaluate('document.querySelector("[data-property=verified]").value="true";document.getElementById("component-save").click()');
  await until(() => evaluate('ComponentWorkspace.properties(WorkflowUI.state.workspace,WorkflowUI.state.panelId).find(field=>field.key==="verified").value'));
  await until(() => evaluate('WorkflowUI.comparison()?.pending'));
  await evaluate('WorkflowUI.openComponent({ref:"U1"})');
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /待重算/);
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 2'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[1].results.B1[0].nominal'), 5.1);
  assert.match(await evaluate('document.getElementById("log").textContent'), /第 2 轮完成.*1 个 TP/);
  assert.equal(await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]")'), null,
    "A fully calculated single sheet must not get a fabricated missing-input preflight warning");
  await evaluate(`const history = document.getElementById("previous-round");
    history.value = WorkflowUI.state.workspace.runs[0].id; history.onchange();`);
  assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), false);
  assert.match(await evaluate('document.getElementById("comparison-title").textContent'), /第 1 轮 · 历史只读/);
  assert.match(await evaluate('document.getElementById("schematic-title").textContent'), /当前输入 · 可编辑.*第 2 轮/);
  assert.ok(await evaluate('document.getElementById("comparison-change-connector") !== null'),
    "A selected change must have one cross-pane connector, not permanently connect every component");
  await display("changes");
  await clickDiagram("overlay-canvas", 350, 250);
  await until(() => evaluate('!document.getElementById("component-popover").classList.contains("hidden")'));
  assert.equal(await evaluate('document.querySelector("[data-property=vout_nom]").value'), "5.1",
    "The first click on a changed frame must open its own current properties");
  assert.match(await evaluate('document.querySelector(".component-value-changes").textContent'), /5 V → 5.1 V/);
  await evaluate('document.querySelector(".component-value-changes button").click()');
  await until(() => evaluate('!document.getElementById("comparison-change-connector").classList.contains("hidden")'));
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /U1/);
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /输出标称值/);
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /5\.1/);
  assert.match(await evaluate('document.querySelector("#comparison-change-connector path").getAttribute("d")'), /C/);
  const connectorBeforeZoom = await evaluate('document.querySelector("#comparison-change-connector path").getAttribute("d")');
  await evaluate('document.getElementById("btn-zoom-in").click();new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.equal(await evaluate('document.getElementById("comparison-change-connector").classList.contains("hidden")'), false,
    "The selected visible marker must remain linked after zooming");
  assert.notEqual(await evaluate('document.querySelector("#comparison-change-connector path").getAttribute("d")'), connectorBeforeZoom,
    "Connector endpoints must be recomputed from the zoomed canvases");
  const connectorBeforeScroll = await evaluate('document.querySelector("#comparison-change-connector path").getAttribute("d")');
  await evaluate('document.querySelector(".overlay-canvas-wrapper").scrollLeft+=10;new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  assert.notEqual(await evaluate('document.querySelector("#comparison-change-connector path").getAttribute("d")'), connectorBeforeScroll,
    "The connector must track synchronized canvas scrolling");
  await evaluate('document.getElementById("component-close").click()');
  await evaluate('clearIssueSelection();clearLocationSelection()');
  await display("none");
  assert.equal(await evaluate('document.getElementById("comparison-change-connector").classList.contains("hidden")'), true,
    "Changing visible layers must clear stale selection connectors");
  assert.equal(await evaluate(`(() => {
    const original=document.createElement("canvas");original.width=overlay.canvas.width;original.height=overlay.canvas.height;
    original.getContext("2d").drawImage(overlay.img,0,0);
    const first=original.getContext("2d").getImageData(780,279,120,15).data;
    const second=overlay.ctx.getImageData(780,279,120,15).data;
    return first.every((value,index)=>value===second[index]);
  })()`), true, "A hidden result layer must not leave the voltage badge visible");
  await display("changes");
  assert.equal(await evaluate('overlay.components.filter(component=>overlayMarkerVisible(component)).some(component=>component.ref==="R99")'), false,
    "An unrelated inventory item must not become a changed result");
  assert.equal(await evaluate('overlay.components.filter(component=>overlayMarkerVisible(component)).some(component=>component.ref==="TP1")'), true,
    "A genuinely changed computed voltage must be visible on the result layer");
  await display("all");
  const overlayPixels = await evaluate(`(() => {
    clearIssueSelection();clearLocationSelection();overlay.hoverComp=null;
    drawOverlay();WorkflowUI.drawComparison();
    const before=document.getElementById("comparison-canvas");const after=overlay.canvas;
    const marker=overlay.components.find(component=>component.ref==="R99");
    const [x,y,w,h]=marker.bbox;
    const first=before.getContext("2d").getImageData(x,y,w,h).data;
    const second=after.getContext("2d").getImageData(x,y,w,h).data;
    return {sameSize:before.width===after.width&&before.height===after.height,
      sameMarker:first.every((value,index)=>value===second[index]),
      sameRecordOffered:Array.from(document.getElementById("previous-round").options)
        .some(option=>option.value===document.getElementById("current-round").value)};
  })()`);
  assert.deepEqual(overlayPixels, { sameSize: true, sameMarker: true, sameRecordOffered: false },
    "Both panes must draw unchanged markers alike, and a record cannot compare against itself");
  const resultChanges = await evaluate(`(() => {
    const run=WorkflowUI.state.workspace.runs.at(-1);
    const results=JSON.parse(JSON.stringify(overlay.results));
    const changed=Object.values(results).find(point=>point.tp_id==="TP1");
    changed.eva_min-=0.1;changed.eva_max-=0.1;
    const canvas=document.createElement("canvas");canvas.width=overlay.canvas.width;canvas.height=overlay.canvas.height;
    drawOverlay(null,{...overlay,canvas,ctx:canvas.getContext("2d"),results,selectedLocation:null,selectedIssueBlockId:"",flashBlockId:"",blinkOn:true});
    const first=overlay.ctx.getImageData(0,0,canvas.width,canvas.height).data;
    const second=canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data;
    let changedPixels=0;let unrelatedPixels=0;
    for(let index=0;index<first.length;index+=4){
      if(first[index]===second[index]&&first[index+1]===second[index+1]&&first[index+2]===second[index+2]&&first[index+3]===second[index+3])continue;
      changedPixels++;const pixel=index/4;const left=pixel%canvas.width;const top=Math.floor(pixel/canvas.width);
      if(left<780||left>900||top<278||top>294)unrelatedPixels++;
    }
    return {changedPixels,unrelatedPixels};
  })()`);
  assert.ok(resultChanges.changedPixels > 0, "A changed TP interval must create a visible comparison difference");
  assert.equal(resultChanges.unrelatedPixels, 0, "Unrelated component frames must not change with one TP result");
  await evaluate('document.getElementById("btn-zoom-in").click()');
  assert.equal(await evaluate('document.getElementById("comparison-canvas").style.width'), await evaluate('overlay.canvas.style.width'),
    "Comparison panes must use the same source scale");
  await display("none");
  await clickDiagram("comparison-canvas", 350, 250);
  await until(() => evaluate('WorkflowUI.state.panelReadonly'));
  assert.equal(await evaluate('document.querySelector("[data-property=vout_nom]")'), null);
  assert.match(await evaluate('document.querySelector("[data-readonly-property=vout_nom]").textContent'), /：5 V$/,
    "The previous computed result must not inherit later parameter edits");
  await evaluate('document.querySelector("[data-edit-current-device]").click()');
  await until(() => evaluate('!WorkflowUI.state.panelReadonly && document.querySelector("[data-property=vout_nom]")?.value === "5.1"'));
  await evaluate('document.getElementById("component-close").click()');
  await evaluate(`(() => {
    const canvas=document.getElementById("comparison-canvas");const bounds=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+172*overlay.scale,
      clientY:bounds.top+440*overlay.scale,bubbles:true}));
  })()`);
  await until(() => evaluate('WorkflowUI.state.panelReadonly && document.getElementById("component-title").textContent.includes("R99")'));
  assert.equal(await evaluate('document.querySelectorAll("#component-fields [data-property]").length'), 0,
    "Unmodeled inventory frames must retain metadata without irrelevant numerical inputs");
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /未纳入本次计算/);
  await evaluate('document.getElementById("component-close").click()');
  await evaluate('document.getElementById("bom-search").value="stock-100"; document.getElementById("bom-search").dispatchEvent(new Event("input")); document.querySelector(".component-result").click()');
  await until(() => evaluate('!document.getElementById("component-popover").classList.contains("hidden")'));
  const oldSize = win.getSize();
  const input = win.webContents.debugger;
  try {
    // The test window is hidden, so send mouse input without requiring OS focus.
    input.attach("1.3");
    win.setContentSize(1100, 720);
    await evaluate('WorkflowUI.openComponent({ref:"R99", board_id:"board"}, {clientX:550, clientY:106})');
    const cardLocation = () => evaluate(`(() => {
      const {left, top} = document.getElementById("component-popover").getBoundingClientRect();
      return {left, top};
    })()`);
    const afterPaint = () => evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
    const dragCardBy = async (dx, dy) => {
      const point = await evaluate(`(() => {
        const header = document.querySelector("#component-popover > .component-popover-header");
        const bounds = header.getBoundingClientRect();
        const x = Math.round(bounds.left + 18), y = Math.round(bounds.top + bounds.height / 2);
        if (!header.contains(document.elementFromPoint(x, y))) throw new Error("Floating title bar is obscured");
        return {x, y};
      })()`);
      const end = { x: point.x + dx, y: point.y + dy };
      await input.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
      await input.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", button: "left", buttons: 1, clickCount: 1, ...point });
      await input.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", buttons: 1, ...end });
      await input.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", buttons: 0, clickCount: 1, ...end });
      await afterPaint();
    };
    const initial = await cardLocation();
    await dragCardBy(-410, 410);
    const moved = await cardLocation();
    assert.ok(moved.left < initial.left - 380 && moved.top > initial.top + 360,
      `Dragging the heading must move the card from ${JSON.stringify(initial)}, got ${JSON.stringify(moved)}`);
    await evaluate('document.getElementById("component-pin").click()');
    assert.equal(await evaluate('document.getElementById("component-pin").getAttribute("aria-pressed")'), "true");
    assert.deepEqual(await cardLocation(), moved, "Pinning must lock the dragged location without docking at the side");
    await evaluate('WorkflowUI.openComponent({ref:"U1"}, {clientX:900, clientY:65})');
    assert.deepEqual(await cardLocation(), moved, "Switching to a taller card must preserve a valid pinned position");
    assert.equal(await evaluate(`(() => {
      const card = document.getElementById("component-popover");
      return card.scrollHeight > card.clientHeight && card.getBoundingClientRect().bottom <= innerHeight;
    })()`), true, "Taller properties should scroll rather than push the pinned card off-screen");
    await dragCardBy(70, -120);
    assert.deepEqual(await cardLocation(), moved, "The heading must not drag while pinned");
    win.setContentSize(760, 500);
    await afterPaint();
    const resized = await cardLocation();
    assert.ok(resized.top < moved.top, "Shrinking the window must bring the pinned card back into view");
    await evaluate('document.getElementById("component-pin").click()');
    assert.deepEqual(await cardLocation(), resized, "Unpinning leaves the card where it is");
    await dragCardBy(70, -100);
    assert.ok((await cardLocation()).top < resized.top - 80, "Unpinning must enable dragging again");

    for (const [width, height] of [[1280, 900], [760, 820]]) {
      win.setSize(width, height);
      await evaluate('WorkflowUI.openComponent({ref:"U1"}, {clientX:window.innerWidth-10,clientY:window.innerHeight-10})');
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await evaluate(`(() => {const bounds=document.getElementById("component-popover").getBoundingClientRect();
        return bounds.left>=0 && bounds.right<=window.innerWidth && bounds.top>=0 && bounds.bottom<=window.innerHeight;})()`), true);
      if (process.env.WCCA_CAPTURE_DIR) {
        await evaluate('document.getElementById("component-close").click()');
        await display("changes");
        await evaluate('WorkflowUI.selectDifference(overlay.components.find(component=>component.ref==="U1"))');
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        if (width <= 900) assert.equal(await evaluate('getComputedStyle(document.getElementById("overlay-inspector")).display'), "none",
          "Narrow-window comparison must not leave the floating inspector over the new component");
        assert.equal(await evaluate(`(() => {
          const detail=document.getElementById("comparison-change-detail").getBoundingClientRect();
          const panel=document.getElementById("component-popover").getBoundingClientRect();
          return detail.right<=panel.left||detail.left>=panel.right||detail.bottom<=panel.top||detail.top>=panel.bottom;
        })()`), true, "Difference values must not be hidden beneath the component property panel");
        fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `parameter-workflow-${width}.png`), (await win.webContents.capturePage()).toPNG());
      }
    }
  } finally {
    if (input.isAttached()) input.detach();
    win.setSize(...oldSize);
  }
  await evaluate('WorkflowUI.openComponent({ref:"U1"},{clientX:700,clientY:240})');
  await evaluate('document.querySelector("[data-reset-for=vout_nom]").click(); document.getElementById("component-save").click()');
  await until(() => evaluate('ComponentWorkspace.properties(WorkflowUI.state.workspace, WorkflowUI.state.panelId).find(field=>field.key==="vout_nom").value === null'));
  await evaluate('document.getElementById("btn-generate-report").click()');
  await until(() => evaluate('document.getElementById("generated-report").open'));
  assert.match(await evaluate('document.getElementById("generated-report-content").textContent'), /第 2 轮/);
  const previousSave = dialog.showSaveDialog;
  const exported = path.join(root, "exported-round-2.md");
  try {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: exported });
    await evaluate('document.getElementById("report-export").click()');
    await until(() => fs.existsSync(exported));
    assert.match(fs.readFileSync(exported, "utf8"), /第 2 轮/);
    assert.match(fs.readFileSync(exported, "utf8"), /\| U1 \| 输出标称值 \| 5\.1 V \|/);
  } finally { dialog.showSaveDialog = previousSave; }
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(extraction));
  await evaluate('document.getElementById("report-close").click(); document.getElementById("component-close").click()');
  await evaluate('document.getElementById("btn-archive").onclick()');
  const archived = path.join(root, "library", "123456abcdef", "workspace.json");
  await until(() => fs.existsSync(archived));
  assert.equal(JSON.parse(fs.readFileSync(archived, "utf8")).runs.length, 2,
    "Archiving must preserve the baseline, edits and both completed rounds");
  const candidateDirectory = path.join(root, "copilot_outbox", "654321fedcba"); fs.mkdirSync(candidateDirectory);
  fs.writeFileSync(path.join(candidateDirectory, "original.png"), Buffer.from(diagram, "base64"));
  const unknownModel = JSON.parse(JSON.stringify(extraction)); unknownModel.source_image = "candidate-board";
  unknownModel.blocks[0].components[0].part = "";
  for (const component of unknownModel.inventory) if (component.ref === "U1") component.part = "";
  const candidateFile = path.join(candidateDirectory, "extraction.json");
  fs.writeFileSync(candidateFile, JSON.stringify(unknownModel));
  fs.writeFileSync(path.join(candidateDirectory, "bom.json"), JSON.stringify({ rows: [{ refs: ["U1"],
    description: "5V low-dropout regulator", properties: { package: "SOT-223" }, source: { reference: "incomplete fixture BOM" } }] }));
  seedConditions(candidateFile);
  win.webContents.send("load-json", candidateFile);
  await until(() => evaluate(`WorkflowUI.state.file === ${JSON.stringify(candidateFile)}`));
  await evaluate('document.getElementById("btn-parameter-research").onclick()');
  await evaluate('document.getElementById("research-close").click()');
  await until(() => evaluate('WorkflowUI.state.file.endsWith("654321fedcba\\\\extraction.json") && WorkflowUI.state.workspace.enrichment?.job?.status === "queued"'));
  const candidateResearchId = await evaluate('WorkflowUI.state.workspace.enrichment.job.id');
  const candidateTask = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", candidateResearchId + ".request.json"), "utf8"));
  assert.equal(candidateTask.groups[0].part, "");
  assert.equal(candidateTask.groups[0].manufacturer, "");
  await until(() => JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8")).task_progress?.request_id === candidateResearchId);
  const candidateMonitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
  const candidateCommand = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
    "-SessionId", candidateMonitor.session_id, "-RequestId", candidateResearchId, "-DispatchId", candidateMonitor.task_progress.dispatch_id, ...extra],
  { encoding: "utf8", timeout: 15000 }).trim());
  const candidateClaim = candidateCommand("Claim");
  for (const source of candidateTask.sources) candidateCommand("Progress", ["-ClaimId", candidateClaim.claim_id, "-Stage", "source_complete", "-SourceId", source.id]);
  candidateCommand("Progress", ["-ClaimId", candidateClaim.claim_id, "-Stage", "publishing"]);
  const makeCandidate = (part, accuracy) => ({ manufacturer: "Microchip", part, package: "SOT-223", match: "family", parameters: {
    vout_nom: { value: 5, unit: "V", limit_type: "guaranteed", source: evidence },
    acc_total: { value: accuracy, unit: "%", limit_type: "guaranteed", source: evidence },
    dropout_max_v: { value: 300, unit: "mV", limit_type: "guaranteed", source: evidence },
  } });
  fs.writeFileSync(path.join(root, candidateTask.output), JSON.stringify({ session_id: candidateMonitor.session_id, request_id: candidateResearchId,
    dispatch_id: candidateMonitor.task_progress.dispatch_id, claim_id: candidateClaim.claim_id,
    groups: candidateTask.groups.map(query => ({ id: query.id, missing: [], candidates: [makeCandidate("MIC5209-5.0", 1), makeCandidate("MIC5209-5.0YS", 1.2)] })) }));
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.status === "complete"'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.enrichment.job.groups[0].adopted'), false,
    "An incomplete BOM must not silently pick a manufacturer part");
  await evaluate('document.getElementById("btn-parameter-research").click()');
  await until(() => evaluate('document.getElementById("parameter-research-dialog").open'));
  if (process.env.WCCA_CAPTURE_DIR) {
    const size = win.getSize();
    try {
      for (const [width, height] of [[1280, 900], [760, 820]]) {
        win.setSize(width, height);
        await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
        assert.equal(await evaluate(`(() => {const bounds=document.getElementById("parameter-research-dialog").getBoundingClientRect();
          return bounds.left>=0&&bounds.top>=0&&bounds.right<=window.innerWidth&&bounds.bottom<=window.innerHeight;})()`), true);
        fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
        fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `parameter-research-${width}.png`), (await win.webContents.capturePage()).toPNG());
      }
    } finally { win.setSize(...size); }
  }
  await evaluate('const select=document.querySelector("[data-research-candidate]");select.value="1";select.onchange();document.querySelector("[data-research-group]").checked=true;document.getElementById("research-adopt").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.groups[0].adopted'));
  assert.equal(await evaluate('ComponentWorkspace.properties(WorkflowUI.state.workspace,ComponentWorkspace.components(WorkflowUI.state.workspace).find(device=>device.ref==="U1").id).find(field=>field.key==="acc_total").value'), 0.012);
  assert.equal(await evaluate('document.querySelector("[data-research-candidate]").value'), "1");
  await evaluate('document.getElementById("research-close").click();document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 1'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.at(-1).results.B1[0].nominal'), 5,
    "Grouped adoption must produce real engine inputs without typing each parameter");
  const diagnosticDirectory = path.join(root, "copilot_outbox", "d1a600000001");
  fs.mkdirSync(diagnosticDirectory);
  const diagnosticImage = await evaluate(`(() => {
    const canvas=document.createElement("canvas");canvas.width=1100;canvas.height=650;
    const context=canvas.getContext("2d");context.fillStyle="#fff";context.fillRect(0,0,1100,650);
    context.strokeStyle="#334155";context.lineWidth=2;context.fillStyle="#111827";context.font="18px sans-serif";
    for(const [left,top,label] of [[180,180,"U1 / BUCK"],[650,180,"U2 / LDO"],[180,440,"U3 / BUCK"]]) {
      context.strokeRect(left,top,120,100);context.fillText(label,left,top-20);
      context.beginPath();context.moveTo(left-60,top+50);context.lineTo(left,top+50);
      context.moveTo(left+120,top+50);context.lineTo(left+280,top+50);context.stroke();
    }
    context.fillText("24 V",90,150);context.fillText("ROOT OUT",390,210);
    context.fillText("5 V",850,210);context.fillText("AUX OUT",390,470);
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  fs.writeFileSync(path.join(diagnosticDirectory, "original.png"), Buffer.from(diagnosticImage, "base64"));
  const manualSource = { kind: "manual", verified: true, reference: "validated diagnostic fixture specification" };
  const regulator = (ref, parameters, bbox) => ({ ref, part: "DIAGNOSTIC-FIXTURE", role: "regulator", bbox,
    parameters, parameter_sources: Object.fromEntries(Object.keys(parameters).map(key => [key, manualSource])) });
  const feedback = (ref, role, value, bbox) => ({ ref, role, value, bbox, tol: 0.01, tcr_ppm: 100, aging: 0.001,
    parameter_sources: Object.fromEntries(["value", "tol", "tcr_ppm", "aging"].map(key => [key, manualSource])) });
  const buckParameters = { vref_nom: 1.2, vref_min: 1.18, vref_max: 1.22, ifb_max_a: 0 };
  const diagnosticModel = { source_image: "diagnostic-board", vin_nom: 24, vin_tol: 0.1,
    input_reference: "validated fixture 24V input range", blocks: [
      { id: "B1", name: "Buck 主电源", topology: "buck_adj", input_net: "+24V", output_net: "ROOT",
        components: [regulator("U1", buckParameters, [180, 180, 120, 100]),
          feedback("R2", "fb_top", 4220, [360, 160, 20, 45]), feedback("R4", "fb_bottom", 1000, [360, 250, 20, 45])],
        test_points: [{ id: "TP1", net: "ROOT", bbox: [450, 200, 12, 12] }] },
      { id: "B2", name: "后级 LDO", topology: "ldo_fixed", input_net: "ROOT", output_net: "5V",
        components: [regulator("U2", { vout_nom: 5, acc_total: 0.01, dropout_max_v: 0.3 }, [650, 180, 120, 100])],
        test_points: [{ id: "TP2", net: "5V", bbox: [900, 220, 12, 12] }] },
      { id: "B3", name: "独立 Buck", topology: "buck_adj", input_net: "VIN", output_net: "AUX",
        components: [regulator("U3", buckParameters, [180, 440, 120, 100]),
          feedback("R6", "fb_top", 4220, [360, 420, 20, 45]), feedback("R7", "fb_bottom", 1000, [360, 510, 20, 45])],
        test_points: [{ id: "TP3", net: "AUX", bbox: [450, 460, 12, 12] }] },
      { id: "B4", name: "未支持模型", topology: "isolated_rectifier", input_net: "VIN", output_net: "ISOLATED",
        components: [], test_points: [] },
    ] };
  const diagnosticFile = path.join(diagnosticDirectory, "extraction.json");
  diagnosticModel.external_inputs = ["B1", "B3", "B4"].map(block_id => ({ block_id, nominal: 24, tolerance: 0.1,
    reference: "fixture supply", source: { kind: "manual", verified: true, reference: "fixture supply", values: { nominal: 24, tolerance: 0.1 } } }));
  fs.writeFileSync(diagnosticFile, JSON.stringify(diagnosticModel));
  await evaluate('document.getElementById("parameter-reference").value=""');
  win.webContents.send("load-json", diagnosticFile);
  await until(() => evaluate(`WorkflowUI.state.file === ${JSON.stringify(diagnosticFile)}`));
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.file.endsWith("d1a600000001\\\\extraction.json") && WorkflowUI.state.workspace?.check && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('document.getElementById("p-load").value'), "",
    "A different archive must not inherit the previous project's load");
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 0);
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "unavailable",
    "An explicitly requested one-shot check is saved even when project conditions remain missing");
  assert.equal(await evaluate('document.getElementById("btn-generate-report").disabled'), false);
  await captureConditionState("first-check-conditions", "condition-overview");
  assert.equal(await evaluate('document.querySelectorAll("#joint-issues [data-diagnostic-root]").length'), 2,
    "Two independent Buck roots sharing one project condition must form one root-cause group plus the separate unsupported model");
  assert.match(await evaluate('document.querySelector("#joint-issues [data-issue-scope=project]").textContent'), /影响 3 个模块/);
  assert.equal(await evaluate('document.querySelectorAll(".supply-input-form").length'), 0,
    "Project temperature and unsupported models must not create external supply forms");
  await evaluate(`(() => {
    WorkflowUI.state.workspace.inputChoices.B1={nominal:6.3,tolerance:0,reference:"24"};
    document.getElementById("p-temp-min").dispatchEvent(new Event("input"));
  })()`);
  assert.equal(await evaluate('document.querySelectorAll("#workflow-supply-inputs input,#workflow-supply-inputs form").length'), 0,
    "A saved input choice must be a read-only configuration, never an unsolicited missing-input form");
  assert.equal(await evaluate('document.querySelector("#workflow-supply-inputs details").open'), false);
  assert.match(await evaluate('document.getElementById("workflow-supply-inputs").textContent'), /已有输入配置.*6.3 V/s);
  await evaluate('delete WorkflowUI.state.workspace.inputChoices.B1;document.getElementById("p-temp-min").dispatchEvent(new Event("input"))');
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("#joint-tps [data-issue-scope]")).map(button=>[button.dataset.issueScope,getComputedStyle(button).color])'),
    [["project", "rgb(146, 64, 14)"], ["upstream", "rgb(71, 85, 105)"], ["project", "rgb(146, 64, 14)"]],
    "TP rows must distinguish missing conditions from upstream blocking without presenting either as a calculated failure");
  assert.doesNotMatch(await evaluate('document.getElementById("joint-tps").textContent'), /undefined/);
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B2]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B2"'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /受上游阻塞.*阻塞根因.*项目工况/s);
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /本轮因上游阻塞而未校验/);
  const initialCheck = await evaluate('JSON.stringify(WorkflowUI.state.workspace.check)');
  const sizeBeforeDiagnostic = win.getSize();
  try {
    for (const [width, height] of [[1280, 900], [760, 820]]) {
      win.setSize(width, height);
      await evaluate('WorkflowUI.openModule("B2")');
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await evaluate(`(() => {
        const panel=document.getElementById("module-diagnostic");const bounds=panel.getBoundingClientRect();
        return bounds.left>=0&&bounds.top>=0&&bounds.right<=innerWidth&&bounds.bottom<=innerHeight&&panel.scrollWidth<=panel.clientWidth;
      })()`), true, "Module diagnoses must fit desktop and narrow windows without text overflow");
      if (process.env.WCCA_CAPTURE_DIR) fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `module-diagnostic-${width}.png`), (await win.webContents.capturePage()).toPNG());
    }
  } finally { win.setSize(...sizeBeforeDiagnostic); }
  await evaluate('document.querySelector("[data-diagnostic-action=root]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B1"'));
  assert.equal(await evaluate('document.querySelector("[data-diagnostic-action=project]").disabled'), false);
  await captureConditionState("condition-overview");
  await evaluate('document.querySelector("[data-diagnostic-action=project]").click()');
  assert.equal(await evaluate('document.body.classList.contains("show-workflow-inputs")'), false,
    "Temperature editing must remain inside the module instead of navigating to the analysis flow");
  assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), true);
  assert.equal(await evaluate('document.querySelectorAll("#analysis-conditions-dialog [data-condition-source]").length'), 0);
  assert.deepEqual(await evaluate('[...document.querySelectorAll("#analysis-conditions-form input")].map(el=>el.dataset.analysisField)'),
    ["tempMin", "tempMax"], "An actual temperature blocker must not request unrelated inputs");
  await captureConditionState("analysis-conditions", "analysis-conditions-dialog");
  await evaluate(`(() => {
    for(const [key,value] of Object.entries({tempMin:"-40",tempMax:"85"})) {
      const input=document.querySelector('[data-analysis-field="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));
    }
    document.querySelector('[data-analysis-apply]').click();
  })()`);
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.moduleId'), "B1");
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /分析条件已保存，待(?:重算|开始分析)/);
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.check)'), initialCheck,
    "Editing the draft must not mutate the last engine-check snapshot");
  await evaluate('WorkflowUI.saveChoices({ conditions: { load: { values: { load: 0.02 }, source: { kind: "manual", verified: true } } } })');
  await evaluate('$("p-load").value = "0.02"');
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 1 && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].number'), 1);
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].results.B2.length'), 1,
    "Providing the project evidence must unblock the actual downstream Python computation");
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].results._issues[0].scope'), "model");
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].results._analysis_status'), "partial",
    "Resolving the shared condition must not hide an independent unsupported model");
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "partial");
  const diagnosticSnapshot = await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])');
  assert.equal(await evaluate('document.querySelectorAll("#joint-issues [data-diagnostic-root]").length'), 1);
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B4]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B4"'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /模型待核对.*不会自动注册/s);
  await evaluate('document.getElementById("module-diagnostic-close").click();document.body.classList.remove("show-workflow-inputs")');
  await evaluate('document.getElementById("btn-reanalyze").onclick()');
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 1,
    "Recalculating unmodified inputs must not add a duplicate numeric round");
  await evaluate(`(() => {
    const current = document.getElementById("current-round");
    current.value = ${JSON.stringify(JSON.parse(initialCheck).id)};
    return current.onchange();
  })()`);
  await evaluate('WorkflowUI.openModule("B4")');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B4" && WorkflowUI.state.moduleReadonly'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-round").textContent'), /检查记录.*历史只读.*无电压结果/);
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "history");
  await evaluate('WorkflowUI.openModule("B1")');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B1"'));
  assert.equal(await evaluate('document.querySelector("[data-condition-edit=temperature]").disabled'), true,
    "Old diagnoses must not edit current project settings");
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])'), diagnosticSnapshot,
    "Following roots, changing conditions and recomputing must preserve the historical diagnosis snapshot");
  await evaluate('document.getElementById("module-diagnostic-close").click();document.getElementById("current-round").value=WorkflowUI.state.workspace.runs.at(-1).id;document.getElementById("current-round").onchange()');
  await evaluate('WorkflowUI.openModule("B1")');
  assert.equal(await evaluate('document.querySelector(".module-configurations").open'), false);
  await evaluate('document.querySelector(".module-configurations").open=true;document.querySelector("[data-condition-edit=input]").click()');
  await evaluate(`(() => {
    const value=document.querySelector('[data-analysis-field="input.B1.nominal"]');value.value="6.3";value.dispatchEvent(new Event("input"));
  })()`);
  assert.equal(await evaluate('document.querySelector("[data-analysis-input=B1] input[type=checkbox]").required'), true,
    "A conflicting 24V network and 6.3V adopted value must request explicit review without silently changing either");
  await captureConditionState("analysis-input-conflict", "analysis-conditions-dialog");
  await evaluate('document.querySelector("[data-analysis-apply]").click()');
  assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), true);
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).external_inputs.find(input=>input.block_id==="B1").nominal'), 24,
    "Submitting an unacknowledged conflict must not change the stored value");
  await evaluate('document.querySelector("[data-analysis-input=B1] input[type=checkbox]").checked=true');
  const conditionPosition = await evaluate('({source:overlay.sourceId,scale:overlay.scale,left:document.querySelector(".overlay-canvas-wrapper").scrollLeft,top:document.querySelector(".overlay-canvas-wrapper").scrollTop})');
  await evaluate('document.querySelector("[data-analysis-apply]").click()');
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.inputChoices.B1.nominal'), 6.3);
  assert.deepEqual(await evaluate('({source:overlay.sourceId,scale:overlay.scale,left:document.querySelector(".overlay-canvas-wrapper").scrollLeft,top:document.querySelector(".overlay-canvas-wrapper").scrollTop})'), conditionPosition,
    "Saving a condition must preserve the current sheet, zoom and scroll position");
  await evaluate('document.querySelector(".module-configurations").open=true;document.querySelector("[data-condition-edit=moduleLoad]").click()');
  await evaluate(`(() => {
    const separate=document.querySelector('[data-analysis-load=B1]');separate.checked=true;separate.onchange();
    const load=document.querySelector('[data-analysis-field="load.B1"]');load.value="0.05";load.dispatchEvent(new Event("input"));
    document.querySelector('[data-analysis-apply]').click();
  })()`);
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.loadChoices.B1.value'), 0.05);
  assert.equal(await evaluate('WorkflowUI.state.workspace.loadChoices.B3'), undefined);
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.load.values.load'), 0.02,
    "Changing a module exception must preserve the separately displayed and applied common load");
  await evaluate('document.querySelector(".module-configurations").open=true;document.querySelector("[data-condition-edit=temperature]").click()');
  await evaluate('document.querySelector("[data-analysis-field=tempMin]").value="-10";document.querySelector("[data-analysis-field=tempMin]").dispatchEvent(new Event("input"));document.getElementById("btn-reanalyze").click()');
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 1,
    "Unsaved inline edits cannot be bypassed by starting analysis");
  assert.match(await evaluate('document.getElementById("analysis-conditions-error").textContent'), /先应用或取消/);
  await evaluate('document.getElementById("analysis-conditions-close").click()');
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.temperature.values.tempMin'), -40,
    "Cancel must discard only the current unsaved condition edit");
  await evaluate('document.querySelector(".module-configurations").open=true;document.querySelector("[data-condition-edit=resistors]").click()');
  await evaluate(`(() => {
    for(const [key,value] of Object.entries({rTol:"0.005",tcr:"75",aging:"0.001"})) {
      const input=document.querySelector('[data-analysis-field="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));
    }
    document.querySelector('[data-analysis-apply]').click();
  })()`);
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.resistors.values.rTol'), 0.005);
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).blocks[0].components.find(component=>component.ref==="R2").tol'), 0.01,
    "A shared resistor rule must not replace an existing component specification");
  await evaluate('document.querySelector(".module-configurations").open=true;document.querySelector("[data-condition-edit=temperature]").click()');
  await evaluate(`(() => {
    const temperature=document.querySelector('[data-analysis-field=tempMin]');temperature.value="-30";temperature.dispatchEvent(new Event("input"));
    document.querySelector('[data-analysis-mode]').value="exploratory";
    document.querySelector('[data-analysis-apply]').click();
  })()`);
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.temperature.source.verified'), false);
  await evaluate('document.getElementById("analysis-mode").value="strict";document.getElementById("analysis-mode").dispatchEvent(new Event("input"))');
  assert.equal(await evaluate('document.querySelector("#condition-overview [data-blocking-conditions]")'), null,
    "A new draft mode must not display a filling prompt from the previous calculation");
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.check && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 1,
    "A later unavailable check must not append an empty round or discard existing results");
  assert.equal(await evaluate('WorkflowUI.state.workspace.check.results.B1.length'), 0,
    "A saved assumption must not bypass formal condition validation");
  const preservedCheck = await evaluate('WorkflowUI.state.workspace.check.id');
  await evaluate('document.getElementById("current-round").value=WorkflowUI.state.workspace.runs.at(-1).id;document.getElementById("current-round").onchange()');
  assert.equal(await evaluate('document.querySelector("[data-workflow-stage]").dataset.workflowStage'), "history");
  assert.equal(await evaluate('WorkflowUI.comparison()?.pending || false'), false,
    "An old computed round must not become a current draft when a newer check exists");
  await evaluate('WorkflowUI.openComponent({ref:"U1"})');
  assert.equal(await evaluate('WorkflowUI.state.panelReadonly'), true);
  await evaluate(`document.getElementById("component-close").click();document.getElementById("current-round").value=${JSON.stringify(preservedCheck)};document.getElementById("current-round").onchange()`);
  await evaluate('document.getElementById("analysis-mode").value="exploratory";document.getElementById("analysis-mode").dispatchEvent(new Event("input"));document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 2 && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.at(-1).results._settings.mode'), "exploratory");
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.at(-1).results.B1.length'), 1);
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])'), diagnosticSnapshot);
  const loadParameterFixture = async (fingerprint, value) => {
    const directory = path.join(root, "copilot_outbox", fingerprint);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "original.png"), Buffer.from(diagnosticImage, "base64"));
    const model = JSON.parse(JSON.stringify(diagnosticModel));
    const resistor = model.blocks[0].components.find(component => component.ref === "R4");
    resistor.tcr_ppm = value;
    resistor.parameter_sources.tcr_ppm = { kind: "manual", reference: "fixture resistor source not reviewed", verified: false };
    const file = path.join(directory, "extraction.json");
    fs.writeFileSync(file, JSON.stringify(model));
    new WorkspaceStore(root).save(file, 0, [], { conditions: {
      temperature: { values: { tempMin: -40, tempMax: 85 }, source: { kind: "manual", verified: true, reference: "fixture temperature" } },
      load: { values: { load: 0.02 }, source: { kind: "manual", verified: true, reference: "fixture load" } },
    } });
    await evaluate('document.getElementById("analysis-mode").value="strict"');
    win.webContents.send("load-json", file);
    await until(() => evaluate(`WorkflowUI.state.file === ${JSON.stringify(file)}`));
    await evaluate('document.getElementById("btn-reanalyze").click()');
    await until(() => evaluate(`WorkflowUI.state.file.endsWith(${JSON.stringify(fingerprint + "\\extraction.json")}) && WorkflowUI.state.workspace.runs.length===1 && !WorkflowUI.state.busy`));
    return { file, model };
  };
  const existingParameter = await loadParameterFixture("d1a600000002", 100);
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B1"'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /R4.*温漂系数.*数值已填写.*系统未取得保证依据/s);
  assert.doesNotMatch(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /tcr_ppm|当前缺项/);
  assert.equal(await evaluate('document.querySelector("[data-diagnostic-component=R4]").textContent'), "R4 · 来源待核实");
  assert.equal(await evaluate('document.querySelector(".module-diagnostic-details").open'), false);
  assert.ok(await evaluate('document.querySelector("[data-component-quick=R4]").getClientRects().length > 0'));
  assert.ok(await evaluate('document.querySelector("[data-analysis-trial]") !== null'),
    "A source gap must offer an explicit marked exploratory run instead of another mandatory review chain");
  await evaluate('document.querySelector("#workbench-tools > summary").click()');
  assert.ok(await evaluate('document.querySelector("#workbench-tools[open] #analysis-mode").getClientRects().length > 0'),
    "Explicit analysis mode selection remains accessible in More tools");
  await evaluate('document.querySelector("#workbench-tools > summary").click()');
  await evaluate('document.querySelector("[data-parameter-action=source][data-parameter-key=tcr_ppm]").click()');
  await until(() => evaluate('document.querySelector("[data-parameter-evidence=tcr_ppm]") !== null'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /当轮数值.*100 ppm\/C.*数值保持不变.*来源尚未确认/s);
  assert.equal(await evaluate('document.querySelector("[data-property=tcr_ppm]").value'), "100");
  assert.equal(await evaluate('document.querySelector(".component-advanced").open'), false,
    "Existing numbers must use the same direct editor, with evidence kept in optional advanced details");
  assert.ok(await evaluate('document.querySelector("[data-property=tcr_ppm]").getClientRects().length > 0'));
  assert.equal(await evaluate('document.querySelector("[data-property=fitted]").closest("details").open'), false,
    "An unspecified assembly flag must not clutter the ordinary numeric editor");
  assert.equal(await evaluate('document.querySelector(".component-source-record").closest("details").open'), false,
    "Long source records belong in optional details, not below every numeric input");
  assert.equal(await evaluate('document.getElementById("component-save").parentElement.hidden'), false);
  assert.equal(await evaluate('document.getElementById("component-save-status").textContent'), "");
  await captureConditionState("parameter-source-review", "component-popover");
  const evidenceSnapshot = await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])');
  await evaluate('document.querySelector(".component-advanced").open=true');
  await evaluate('document.querySelector("[data-parameter-research=tcr_ppm]").click()');
  await until(() => evaluate('document.getElementById("parameter-research-dialog").open'));
  assert.match(await evaluate('document.getElementById("research-focus").textContent'), /R4.*温漂系数/);
  await evaluate('document.getElementById("research-close").click()');
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).blocks[0].components.find(component=>component.ref==="R4").tcr_ppm'), 100);
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])'), evidenceSnapshot);
  assert.equal(fs.readFileSync(existingParameter.file, "utf8"), JSON.stringify(existingParameter.model));
  await evaluate('document.querySelector("[data-evidence-reference=tcr_ppm]").value="validated resistor guarantee, fixture p3";document.querySelector("[data-evidence-reference=tcr_ppm]").dispatchEvent(new Event("input"));document.querySelector("[data-evidence-guaranteed]").checked=true;document.querySelector("[data-evidence-review] button[type=submit]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B1" && !WorkflowUI.state.evidenceEditing'));
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).blocks[0].components.find(component=>component.ref==="R4").tcr_ppm'), 100);
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).blocks[0].components.find(component=>component.ref==="R4").parameter_sources.tcr_ppm.origin'), "review");
  const jobId = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  assert.equal(await evaluate('document.getElementById("btn-reanalyze").disabled'), true,
    "A pending query must be completed or explicitly skipped before calculation");
  await evaluate('document.querySelector("[data-workflow-action=skip]").onclick()');
  assert.equal(await evaluate("WorkflowUI.state.workspace.enrichment.job.status"), "skipped");
  assert.equal(fs.existsSync(path.join(root, "copilot_inbox", jobId + ".request.json")), false);
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])'), evidenceSnapshot);
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length===2 && !WorkflowUI.state.busy'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.at(-1).results.B1.length'), 1,
    "Confirming only the existing R4 source must unblock the actual calculation without editing its numeric value");
  assert.equal(await evaluate('JSON.stringify(WorkflowUI.state.workspace.runs[0])'), evidenceSnapshot);
  await evaluate('document.getElementById("component-close").click()');
  await loadParameterFixture("d1a600000003", null);
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]").click()');
  await until(() => evaluate('WorkflowUI.state.moduleId === "B1"'));
  assert.match(await evaluate('document.getElementById("module-diagnostic-body").textContent'), /R4.*温漂系数.*尚未填写数值/s);
  await evaluate('document.querySelector("[data-parameter-action=value][data-parameter-key=tcr_ppm]").click()');
  await until(() => evaluate('document.querySelector("[data-parameter-target=tcr_ppm]") !== null'));
  assert.equal(await evaluate('document.activeElement.dataset.property'), "tcr_ppm");
  assert.equal(await evaluate('document.querySelector("[data-property=tcr_ppm]").value'), "");
  await captureConditionState("parameter-missing-value", "component-popover");
  assert.equal(await evaluate('ComponentWorkspace.effectiveExtraction(WorkflowUI.state.workspace).blocks[0].components.find(component=>component.ref==="R4").tcr_ppm'), null);
  const pendingLookups = fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json"))
    .map(name => JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", name), "utf8"))).filter(request => request.type === "parameter_lookup");
  while (pendingLookups.length) {
    await until(() => pendingLookups.some(request => request.fingerprint === JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8")).task_progress?.request_id));
    const monitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
    const index = pendingLookups.findIndex(request => request.fingerprint === monitor.task_progress.request_id);
    const request = pendingLookups.splice(index, 1)[0];
    const command = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
      "-SessionId", monitor.session_id, "-RequestId", request.fingerprint, "-DispatchId", monitor.task_progress.dispatch_id, ...extra],
    { encoding: "utf8", timeout: 15000 }).trim());
    const claim = command("Claim"); assert.equal(claim.result, "CLAIMED");
    for (const source of request.sources) command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", source.id]);
    command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "publishing"]);
    fs.writeFileSync(path.join(root, request.output), JSON.stringify({ session_id: monitor.session_id, request_id: request.fingerprint,
      dispatch_id: monitor.task_progress.dispatch_id, claim_id: claim.claim_id,
      groups: request.groups.map(group => ({ id: group.id, candidates: [], missing: group.missing,
        notes: "Synthetic UI fixture; actual internet research is outside this test" })) }));
    await until(() => !fs.existsSync(path.join(root, "copilot_inbox", request.fingerprint + ".request.json")));
  }
  await evaluate('document.getElementById("component-close").click();document.getElementById("btn-module-conditions").click()');
  await until(() => evaluate('document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('document.querySelectorAll("#analysis-conditions-form [data-condition-source]").length'), 0,
    "Project conditions must not require separate source and verification controls for every field");
  assert.equal(await evaluate('document.querySelector(".analysis-module-exceptions").open'), false);
  assert.equal(await evaluate('document.querySelector(".analysis-shared-resistors").open'), false);
  await evaluate(`(() => {
    for(const [key,value] of Object.entries({tempMin:"0",tempMax:"50",load:"0.03"})) {
      const field=document.querySelector('[data-analysis-field="'+key+'"]');field.value=value;field.dispatchEvent(new Event("input"));
    }
    document.querySelector('[data-analysis-apply]').click();
  })()`);
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.temperature.values.tempMax'), 50);
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.load.values.load'), 0.03);
  assert.equal(await evaluate('WorkflowUI.state.workspace.conditions.temperature.source.kind'), "manual");
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs.length'), 1);
  console.log("PARAMETER_EVIDENCE_ACTIONS_OK");
  console.log("MODULE_DIAGNOSTICS_OK");
  console.log("PARAMETER_WORKFLOW_OK");
};

module.exports.verifyFieldHighlights = async function verifyFieldHighlights(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  const directory = path.join(root, "library", "a11ce0000081");
  fs.mkdirSync(directory);
  const file = path.join(directory, "extraction.json");
  const proof = { kind: "manual", verified: true, reference: "Fixture project evidence" };
  const testPoint = (id, net) => ({ id, net, bbox: [24, 4, 3, 3] });
  const regulator = (other = false) => ({
    ref: "U3", role: "regulator", part: "FIXTURE-HIGHLIGHTS-12", bbox: other ? [14, 4, 7, 5] : [4, 4, 7, 5],
    parameters: { vout_nom: 12, acc_total: 0.015, ...(other ? { dropout_max_v: 0.25 } : {}) },
    parameter_sources: { vout_nom: proof, acc_total: other ? {
      kind: "datasheet", origin: "online", reference: "Fixture voltage guarantee", verified: true,
      limit_type: "guaranteed", condition_scope: "full_operating_range", matched_part: "FIXTURE-HIGHLIGHTS-12",
      temp_min: -40, temp_max: 100, load_min_a: 0, load_max_a: 1, vin_min_v: 18, vin_max_v: 25,
    } : proof, ...(other ? { dropout_max_v: proof } : {}) },
  });
  fs.writeFileSync(file, JSON.stringify({ source_image: "fixture-highlight", blocks: [
    { id: "B1", name: "Fixture LDO A", board_id: "A", topology: "ldo_fixed", components: [regulator()], input_net: "VIN_A",
      output_net: "OUT_A", test_points: [testPoint("TP1", "OUT_A")] },
    { id: "B2", name: "Fixture LDO B", board_id: "B", topology: "ldo_fixed", components: [regulator(true)], input_net: "VIN_B",
      output_net: "OUT_B", test_points: [testPoint("TP2", "OUT_B")] },
  ] }));
  fs.writeFileSync(path.join(directory, "original.png"), image);
  new WorkspaceStore(root).save(file, 0, [], {
    conditions: { temperature: { values: { tempMin: 0, tempMax: 50 }, source: proof },
      load: { values: { load: 0.02 }, source: proof } },
    inputs: Object.fromEntries(["B1", "B2"].map(id => [id, { nominal: 15, tolerance: 0.1, reference: proof.reference, source: proof }])),
    loads: { B2: { value: 0.04, source: proof } },
  });
  await evaluate(`$("analysis-mode").value = "strict"; loadJson(${JSON.stringify(file)})`);
  const calculate = () => evaluate('$("btn-reanalyze").onclick()');
  await calculate();
  assert.match(await evaluate('$("assessment-delivery").textContent'), /缺少压差上限/, await evaluate('$("log").textContent'));
  const saved = await evaluate("JSON.stringify(WorkflowUI.state.workspace.check)");
  const open = id => evaluate(`WorkflowUI.openComponent({ref: "U3", blockId: ${JSON.stringify(id)}})`);
  const highlights = () => evaluate(`Array.from($("component-fields").querySelectorAll("[data-parameter-diagnosis]"))
    .map(row => {
      const input = row.querySelector("[data-property]");
      return { key: input?.dataset.property || row.dataset.readonlyProperty, diagnosis: row.dataset.parameterDiagnosis,
        status: row.dataset.parameterDiagnosisStatus, value: input?.value, note: row.querySelector("small").textContent,
        red: input && getComputedStyle(input).borderTopColor === "rgb(220, 38, 38)", invalid: input?.getAttribute("aria-invalid") };
    })`);
  await open("B1");
  assert.deepEqual(await highlights(), [{ key: "dropout_max_v", diagnosis: "value_missing", status: "current", value: "",
    note: "本轮检查：尚未填写数值", red: true, invalid: "true" }]);
  const analysisMode = mode => evaluate(`$("analysis-mode").value = ${JSON.stringify(mode)}; $("analysis-mode").dispatchEvent(new Event("input"))`);
  await analysisMode("automatic");
  assert.equal((await highlights())[0].status, "stale", "A different calculation mode cannot present old warnings as current");
  await analysisMode("strict");
  assert.equal((await highlights())[0].status, "current");
  // The same reference on another board has a source-envelope problem, not a dropout gap.
  await open("B2");
  const [outside, ...extras] = await highlights();
  assert.deepEqual(extras, []);
  assert.equal(outside.key, "acc_total");
  assert.equal(outside.diagnosis, "source_inapplicable");
  assert.equal(outside.red, true);
  assert.equal(outside.invalid, null, "A valid number with unsuitable evidence is not a malformed input");
  assert.match(outside.note, /输入电压 13\.5～16\.5 V.*18～25 V/);
  await open("B1");
  await evaluate(`(() => {
    const input = document.querySelector("[data-property=dropout_max_v]");
    input.value = "0.35"; input.dispatchEvent(new Event("input"));
  })()`);
  const [draft] = await highlights();
  assert.equal(draft.status, "stale");
  assert.equal(draft.red, false);
  assert.match(draft.note, /上次检查（待重算）/);
  await evaluate('$("component-save").onclick()');
  assert.equal((await highlights())[0].status, "stale");
  assert.equal(await evaluate("JSON.stringify(WorkflowUI.state.workspace.check)"), saved);
  await evaluate('$("component-close").onclick()');
  await analysisMode("exploratory");
  await calculate();
  await open("B1");
  assert.deepEqual(await highlights(), [], "Recalculation clears a resolved diagnosis");
  await evaluate(`(() => {
    const rounds = $("current-round");
    rounds.value = ${JSON.stringify(JSON.parse(saved).id)};
    return rounds.onchange();
  })()`);
  await open("B1");
  assert.equal(await evaluate('$("component-round").textContent'), "历史只读");
  assert.equal((await highlights())[0].diagnosis, "value_missing", "Archived diagnoses remain attached to their own field and round");
  assert.equal(await evaluate('Boolean(document.querySelector("#component-fields [data-property]"))'), false);
  await evaluate(`(() => {
    const rounds = $("current-round");
    rounds.value = WorkflowUI.state.workspace.runs.at(-1).id;
    return rounds.onchange();
  })()`);

  await evaluate('$("btn-module-conditions").onclick()');
  const badFields = () => evaluate(`Array.from($("analysis-conditions-form").querySelectorAll('[aria-invalid="true"]')).map(el => el.dataset.analysisField).sort()`);
  assert.deepEqual(await badFields(), []);
  await evaluate(`(() => {
    for (const [field, value] of Object.entries({tempMin:"70", "input.B1.nominal":"0", "input.B1.tolerance":"", load:"-1", "load.B2":"-1", tcr:"-2"})) {
      const input = document.querySelector(\`[data-analysis-field="\${field}"]\`);
      input.value = value; input.dispatchEvent(new Event("input"));
    }
  })()`);
  assert.deepEqual(await badFields(), ["input.B1.nominal", "input.B1.tolerance", "load", "load.B2", "tcr", "tempMax", "tempMin"]);
  await evaluate('$("analysis-conditions-close").onclick()');
  assert.equal(await evaluate("JSON.stringify(WorkflowUI.state.workspace.checks[0])"), saved);
  console.log("FIELD_HIGHLIGHTS_OK");
};

module.exports.verifyScopedResearch = async function verifyScopedResearch(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  await evaluate('document.getElementById("analysis-mode").value="strict"');
  async function until(check) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Scoped research UI timed out: " + await evaluate('document.getElementById("log").textContent'));
  }
  const directory = path.join(root, "copilot_outbox", "abcdeffedcba");
  fs.mkdirSync(directory);
  fs.writeFileSync(path.join(directory, "original.png"), image);
  const source = { kind: "manual", verified: true, reference: "fixture guaranteed component specification" };
  const model = { source_image: "scoped-board", blocks: ["U1", "U2"].map((ref, index) => ({
    id: "B" + (index + 1), name: ref + " fixture supply", topology: "ldo_fixed", input_net: "VIN" + index, output_net: "OUT" + index,
    components: [{ ref, part: "MIC5209-5.0", role: "regulator", bbox: [1 + index * 16, 2, 8, 8],
      parameters: { vout_nom: 5, acc_total: 0.02, dropout_max_v: 0.3 }, parameter_sources: {
        vout_nom: source, dropout_max_v: source,
        acc_total: { kind: "datasheet", verified: false, reference: "fixture accuracy needs source verification" },
      } }],
    test_points: [{ id: "TP" + index, net: "OUT" + index, bbox: [10 + index * 16, 4, 2, 2] }],
  })) };
  const file = path.join(directory, "extraction.json");
  fs.writeFileSync(file, JSON.stringify(model));
  fs.writeFileSync(path.join(directory, "bom.json"), JSON.stringify({ rows: [{
    refs: ["U1", "U2"], manufacturer: "Microchip", manufacturer_part: "MIC5209-5.0",
    properties: { package: "SOT-223" }, source: { reference: "fixture BOM" },
  }] }));
  const store = new WorkspaceStore(root);
  const conditionSource = { kind: "manual", verified: true, reference: "fixture conditions" };
  store.save(file, 0, [], { conditions: {
    temperature: { values: { tempMin: -40, tempMax: 85 }, source: conditionSource },
    load: { values: { load: 0.02 }, source: conditionSource },
  }, inputs: Object.fromEntries(model.blocks.map(block => [block.id, {
    nominal: 12, tolerance: 0.1, reference: "fixture supply",
    source: { ...conditionSource, reference: "fixture supply" },
  }])) });
  win.webContents.send("load-json", file);
  await until(() => evaluate(`WorkflowUI.state.file === ${JSON.stringify(file)}`));
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace?.check && !WorkflowUI.state.busy'));
  await evaluate('document.getElementById("btn-parameter-research").onclick()');
  await evaluate('document.getElementById("research-close").click()');
  await until(() => evaluate('WorkflowUI.state.workspace?.enrichment?.job?.status === "queued"'));
  const inbox = path.join(root, "copilot_inbox");
  const originalId = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  const originalTask = JSON.parse(fs.readFileSync(path.join(inbox, originalId + ".request.json"), "utf8"));
  assert.equal(originalTask.groups[0].targets.length, 2);
  const monitorFor = async id => {
    await until(() => JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8")).task_progress?.request_id === id);
    return JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
  };
  const command = (monitor, id, mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode, "-DataRoot", root,
    "-SessionId", monitor.session_id, "-RequestId", id, "-DispatchId", monitor.task_progress.dispatch_id, ...extra],
  { encoding: "utf8", timeout: 15000 }).trim());
  const failedMonitor = await monitorFor(originalId);
  const firstClaim = command(failedMonitor, originalId, "Claim");
  command(failedMonitor, originalId, "Progress", ["-ClaimId", firstClaim.claim_id, "-Stage", "error", "-Message", "Synthetic scoped retry fixture failure"]);
  await until(() => evaluate('WorkflowUI.state.backendStatus?.task_state === "error"'));
  const reconnect = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", "Confirm", "-DataRoot", root,
    "-SessionId", failedMonitor.session_id, "-CopilotConfirmed", "-WaitSeconds", "0"],
  { encoding: "utf8", timeout: 15000 }).trim());
  assert.equal(reconnect.result, "READY", "The confirmed session remains available for explicit retry");
  assert.equal(reconnect.task_state, "error");
  assert.equal(fs.existsSync(path.join(inbox, ".listener-control.json")), false);
  assert.equal((await monitorFor(originalId)).task_progress.dispatch_id, failedMonitor.task_progress.dispatch_id,
    "Same-session reconnect must not change the failed lookup's dispatch");
  await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]").click()');
  await until(() => evaluate('document.querySelector("[data-parameter-action=source][data-parameter-key=acc_total]") !== null'));
  await evaluate('document.querySelector("[data-parameter-action=source][data-parameter-key=acc_total]").click()');
  await until(() => evaluate('document.querySelector("[data-parameter-research=acc_total]") !== null'));
  await evaluate('document.querySelector(".component-advanced").open=true;document.querySelector("[data-parameter-research=acc_total]").click()');
  await until(() => evaluate('document.getElementById("parameter-research-dialog").open'));
  assert.match(await evaluate('document.getElementById("research-focus").textContent'), /U1/);
  await evaluate('document.getElementById("research-retry").click()');
  await until(() => evaluate(`WorkflowUI.state.workspace.enrichment.job.id !== ${JSON.stringify(originalId)}`));
  const id = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  const task = JSON.parse(fs.readFileSync(path.join(inbox, id + ".request.json"), "utf8"));
  assert.deepEqual(task.groups[0].targets, ['["scoped-board","U1"]']);
  assert.deepEqual(task.groups[0].missing, ["acc_total"]);
  assert.equal(task.sources.length, 1);
  assert.equal(fs.existsSync(path.join(inbox, originalId + ".request.json")), false);
  const monitor = await monitorFor(id);
  const claim = command(monitor, id, "Claim");
  command(monitor, id, "Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", task.sources[0].id]);
  command(monitor, id, "Progress", ["-ClaimId", claim.claim_id, "-Stage", "publishing"]);
  fs.writeFileSync(path.join(root, task.output), JSON.stringify({
    session_id: monitor.session_id, request_id: id, dispatch_id: monitor.task_progress.dispatch_id, claim_id: claim.claim_id,
    groups: [{ id: task.groups[0].id, missing: [], candidates: [{
      manufacturer: "Microchip", part: "MIC5209-5.0", package: "SOT-223", match: "exact",
      parameters: { acc_total: { value: 1, unit: "%", limit_type: "guaranteed", source: {
        url: "https://ww1.microchip.com/downloads/en/DeviceDoc/MIC5209.pdf", revision: "synthetic-fixture", page: 3,
        quote: "Synthetic fixture guaranteed electrical characteristics, not verified manufacturer data",
        temp_min: -40, temp_max: 125, vin_min_v: 6, vin_max_v: 26, load_min_a: 0, load_max_a: 0.5,
        condition_scope: "full_operating_range",
      } } },
    }] }],
  }));
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.status === "complete"'));
  const accuracy = ref => evaluate(`ComponentWorkspace.properties(WorkflowUI.state.workspace,
    ComponentWorkspace.components(WorkflowUI.state.workspace).find(device=>device.ref===${JSON.stringify(ref)}).id).find(field=>field.key==="acc_total").value`);
  assert.equal(await accuracy("U1"), 0.01);
  assert.equal(await accuracy("U2"), 0.02, "A field retry must not apply the result to the other same-part device");
  assert.match(await evaluate('document.querySelector(".parameter-summary").textContent'), /已更新.*待重新分析/);
  if (process.env.WCCA_CAPTURE_DIR) {
    const size = win.getSize();
    try {
      fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
      for (const [width, height] of [[1280, 900], [760, 820]]) {
        win.setSize(width, height);
        await evaluate("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        assert.equal(await evaluate(`(() => {const panel=document.getElementById("parameter-research-dialog");
          const bounds=panel.getBoundingClientRect();return bounds.left>=0&&bounds.right<=innerWidth
            &&bounds.top>=0&&bounds.bottom<=innerHeight&&panel.scrollWidth<=panel.clientWidth;})()`), true);
        fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `scoped-research-${width}.png`), (await win.webContents.capturePage()).toPNG());
      }
    } finally { win.setSize(...size); }
  }
  await evaluate('Array.from(document.querySelectorAll("#research-focus button")).find(button=>button.textContent.includes("显示全部")).click();document.getElementById("research-retry").click()');
  await until(async () => await accuracy("U2") === 0.01);
  assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0,
    "The other matching device should reuse the verified field cache without another request");
  assert.match(await evaluate('document.getElementById("research-job-status").textContent'), /缓存/);
  await evaluate('document.getElementById("research-close").click();document.getElementById("component-close").click();document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length===1 && !WorkflowUI.state.busy'));
  const version = await evaluate("WorkflowUI.state.workspace.revision");
  const history = await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)");
  await evaluate('document.getElementById("btn-module-conditions").click()');
  await evaluate('document.querySelector("[data-analysis-field=load]").value="0.0200";document.querySelector("[data-analysis-field=load]").dispatchEvent(new Event("input"));document.querySelector("[data-analysis-apply]").click()');
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.equal(await evaluate("WorkflowUI.state.workspace.revision"), version);
  assert.equal(await evaluate("WorkflowUI.comparison()"), null);
  assert.match(await evaluate('document.getElementById("workflow-status").textContent'), /未变化/);
  await evaluate('WorkflowUI.openComponent({ref:"U1"})');
  await evaluate('document.querySelector("[data-property=acc_total]").value="0.0100";document.getElementById("component-save").click()');
  await until(() => evaluate('document.getElementById("component-save-status").textContent.includes("未变化")'));
  assert.equal(await evaluate("WorkflowUI.state.workspace.revision"), version);
  assert.equal(await evaluate("WorkflowUI.comparison()"), null);
  await evaluate('document.getElementById("component-close").click();document.getElementById("btn-module-conditions").click()');
  await evaluate('document.querySelector("[data-analysis-reference]").value="updated fixture project document";document.querySelector("[data-analysis-reference]").dispatchEvent(new Event("input"));document.querySelector("[data-analysis-apply]").click()');
  await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
  assert.ok(await evaluate("WorkflowUI.state.workspace.revision") > version);
  assert.equal(await evaluate("WorkflowUI.state.workspace.conditions.temperature.source.reference"), "updated fixture project document");
  assert.equal(await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)"), history);
  assert.match(await evaluate('document.getElementById("workflow-status").textContent'), /待重算/);
  await evaluate('WorkflowUI.openComponent({ref:"U1"})');
  await evaluate('document.querySelector("[data-reset-for=acc_total]").click();document.getElementById("component-save").click()');
  await until(async () => await accuracy("U1") === 0.02);
  await evaluate('document.querySelector("[data-research-device]").click()');
  await until(() => evaluate('document.getElementById("parameter-research-dialog").open'));
  assert.equal(await accuracy("U1"), 0.02);
  assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0,
    "Explicit device research must not refill an engineer's Reset field");
  await evaluate('document.getElementById("research-close").click();document.getElementById("component-close").click()');
  console.log("SCOPED_RESEARCH_SAVE_OK");
};

module.exports.documentFixture = function documentFixture() {
  const stream = "BT /F1 12 Tf 12 50 Td (Fixture guaranteed electrical characteristics) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let text = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(text)); text += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = Buffer.byteLength(text);
  text += "xref\n0 6\n0000000000 65535 f \n" + offsets.slice(1).map(offset => String(offset).padStart(10, "0") + " 00000 n \n").join("");
  return Buffer.from(text + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
};

module.exports.verifyDocuments = async function verifyDocuments(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  await evaluate('document.getElementById("analysis-mode").value="strict"');
  async function until(check) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 40)); }
    throw new Error("Document UI transition timed out");
  }
  const directory = path.join(root, "copilot_outbox", "d0c000000001"); fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "extraction.json");
  fs.writeFileSync(path.join(directory, "original.png"), image);
  fs.writeFileSync(file, JSON.stringify({ source_image: "document-fixture", blocks: [{ id: "B1", name: "LDO", topology: "ldo_fixed",
    input_net: "VIN", output_net: "OUT", components: [{ ref: "U1", role: "regulator", part: "MIC5209-5.0", bbox: [0, 0, 1, 1] }], test_points: [] }] }));
  win.webContents.send("load-json", file);
  await until(() => evaluate(`WorkflowUI.state.file === ${JSON.stringify(file)}`));
  await evaluate('document.getElementById("btn-parameter-research").onclick()');
  await evaluate('document.getElementById("research-close").click()');
  await until(() => evaluate('WorkflowUI.state.workspace?.enrichment?.job?.status === "queued"'));
  const id = await evaluate('WorkflowUI.state.workspace.enrichment.job.id');
  const task = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", id + ".request.json"), "utf8"));
  await until(() => JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8")).task_progress?.request_id === id);
  const monitor = JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", ".status.json"), "utf8"));
  const argumentsFor = (mode, extra = []) => ["-NoProfile", "-NonInteractive", "-File", path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"),
    "-Mode", mode, "-DataRoot", root, "-SessionId", monitor.session_id, "-RequestId", id, "-DispatchId", monitor.task_progress.dispatch_id, ...extra];
  const command = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", argumentsFor(mode, extra), { encoding: "utf8", timeout: 15000 }).trim());
  const claim = command("Claim"); assert.equal(claim.result, "CLAIMED");
  const documentUrl = "https://ww1.microchip.com/downloads/fixture-datasheet.pdf";
  const cachedFile = path.join(root, "fixture-datasheet.pdf"); fs.writeFileSync(cachedFile, module.exports.documentFixture());
  const cache = new DatasheetCache({ root: path.join(root, "datasheet_cache") });
  const imported = await cache.importFile(documentUrl, cachedFile);
  assert.equal(imported.num_pages, 1);
  const read = url => new Promise((resolve, reject) => execFile("powershell.exe", argumentsFor("Document", ["-ClaimId", claim.claim_id,
    "-SourceId", task.sources[0].id, "-Url", url, "-Pages", "1"]), { encoding: "utf8", timeout: 15000 }, (error, stdout) => {
    if (error) reject(new Error(error.message + " " + stdout)); else { try { resolve(JSON.parse(stdout.trim())); } catch (error) { reject(error); } }
  }));
  const ready = await read(documentUrl);
  assert.equal(ready.result, "DOCUMENT_READY"); assert.equal(ready.cached, true);
  assert.match(ready.pages[0].text, /Fixture guaranteed electrical characteristics/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "copilot_inbox", "." + id + ".progress.json"), "utf8")).completed_sources, [],
    "Reading a document cannot pretend the whole lookup group has been checked");
  await evaluate('document.getElementById("btn-parameter-research").click()');
  await until(() => evaluate('document.getElementById("parameter-research-dialog").open'));
  assert.match(await evaluate('document.getElementById("research-documents").textContent'), /已复用缓存/);
  const original = DatasheetCache.prototype.get;
  let attempts = 0;
  try {
    DatasheetCache.prototype.get = function (urls, options) {
      if (!urls[0].endsWith("fixture-stall.pdf")) return original.call(this, urls, options);
      attempts++;
      if (attempts > 1) return Promise.resolve({ ...imported, cached: true });
      options.onProgress({ stage: "downloading", url: urls[0], received: 1024, total: 4096, elapsed_ms: 1000 });
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    };
    const pending = read("https://ww1.microchip.com/fixture-stall.pdf");
    await until(() => evaluate('document.getElementById("research-documents").textContent.includes("取消本次下载")'));
    if (process.env.WCCA_CAPTURE_DIR) {
      fs.mkdirSync(process.env.WCCA_CAPTURE_DIR, { recursive: true });
      const size = win.getSize();
      try {
        for (const [width, height] of [[1280, 900], [760, 820]]) {
          win.setSize(width, height); await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
          assert.equal(await evaluate('(()=>{const box=document.getElementById("parameter-research-dialog").getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&box.top>=0&&box.bottom<=innerHeight;})()'), true);
          fs.writeFileSync(path.join(process.env.WCCA_CAPTURE_DIR, `document-download-${width}.png`), (await win.webContents.capturePage()).toPNG());
        }
      } finally { win.setSize(...size); }
    }
    await evaluate('Array.from(document.querySelectorAll("#research-documents button")).find(button=>button.textContent.includes("取消本次下载")).click()');
    const cancelled = await pending; assert.equal(cancelled.result, "DOCUMENT_FAILED"); assert.equal(cancelled.code, "CANCELLED");
    await until(() => evaluate('document.getElementById("research-documents").textContent.includes("重试下载")'));
    await evaluate('Array.from(document.querySelectorAll("#research-documents button")).find(button=>button.textContent.includes("重试下载")).click()');
    await until(() => evaluate('WorkflowUI.state.documents.filter(document=>document.stage==="cached").length===2'));
    assert.equal(attempts, 2);
  } finally { DatasheetCache.prototype.get = original; }
  command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", task.sources[0].id]);
  command("Progress", ["-ClaimId", claim.claim_id, "-Stage", "publishing"]);
  fs.writeFileSync(path.join(root, task.output), JSON.stringify({ session_id: monitor.session_id, request_id: id,
    dispatch_id: monitor.task_progress.dispatch_id, claim_id: claim.claim_id, groups: task.groups.map(group => ({ id: group.id,
      candidates: [], missing: group.missing, notes: "Synthetic download transport test; no manufacturer parameters adopted" })) }));
  await until(() => !fs.existsSync(path.join(root, "copilot_inbox", id + ".request.json")));
  console.log("DOCUMENT_WORKFLOW_OK");
};