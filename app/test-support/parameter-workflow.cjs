const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { dialog } = require("electron");
const { execFileSync } = require("node:child_process");

module.exports = async function verifyParameterWorkflow(win, root, image) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  async function until(check) {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Parameter UI timed out: " + await evaluate('document.getElementById("log").textContent'));
  }
  await until(() => evaluate('window.WorkflowUI?.enabled'));
  assert.equal(await evaluate('document.getElementById("json-text").getClientRects().length'), 0);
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
  ] };
  fs.writeFileSync(path.join(directory, "extraction.json"), JSON.stringify(extraction));
  fs.writeFileSync(path.join(directory, "bom.json"), JSON.stringify({ rows: [{ id: "b1", refs: ["U1"],
    part_number: "stock-100", properties: { package: "SOT-223" }, source: { reference: "fixture BOM page 2" } }] }));
  const file = path.join(directory, "extraction.json");
  win.webContents.send("load-json", file);
  await until(() => evaluate('WorkflowUI.state.workspace?.runs.length === 1'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[0].results._analysis_status'), "unavailable",
    "First strict run must not borrow assumed chip precision");
  assert.equal(fs.existsSync(path.join(directory, "wcca.md")), false, "Analysis does not generate a formal report automatically");
  await until(() => evaluate('overlay.img?.complete'));
  assert.equal(await evaluate('document.querySelectorAll("[data-overlay-layer]").length'), 4,
    "The two canvases must share four independent overlay-layer checkboxes");
  assert.deepEqual(await evaluate('Array.from(document.querySelectorAll("[data-overlay-layer]")).map(input=>input.checked)'),
    [false, true, true, true], "Comparison defaults show changes and unavailable items, not knowledge-library noise");
  const hiddenLayers = await evaluate(`(() => {
    for(const input of document.querySelectorAll("[data-overlay-layer]")){input.checked=false;input.dispatchEvent(new Event("change"));}
    const original=document.createElement("canvas");original.width=overlay.canvas.width;original.height=overlay.canvas.height;
    original.getContext("2d").drawImage(overlay.img,0,0);
    const first=original.getContext("2d").getImageData(0,0,original.width,original.height).data;
    const second=overlay.ctx.getImageData(0,0,original.width,original.height).data;
    return {same:first.every((value,index)=>value===second[index]),checked:document.querySelectorAll("[data-overlay-layer]:checked").length};
  })()`);
  assert.deepEqual(hiddenLayers, { same: true, checked: 0 }, "Unchecking every layer must show only the unchanged source image");
  assert.deepEqual(await evaluate('JSON.parse(localStorage.getItem("wcca-overlay-layers"))'),
    { knowledge: false, unavailable: false, parameters: false, results: false }, "An empty layer selection must be remembered");
  await evaluate(`(() => {
    const bounds=overlay.canvas.getBoundingClientRect();
    overlay.canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+350*overlay.scale,clientY:bounds.top+250*overlay.scale,bubbles:true}));
  })()`);
  assert.equal(await evaluate('document.getElementById("component-popover").classList.contains("hidden")'), true,
    "Hidden markers must not remain clickable");
  await evaluate('for(const input of document.querySelectorAll("[data-overlay-layer]")){input.checked=true;input.dispatchEvent(new Event("change"));}');
  assert.equal(await evaluate('overlay.components.filter(component=>component.ref==="U1").length'), 1,
    "A physical component at the same location must not be drawn again from inventory");
  assert.deepEqual(await evaluate('Array.from(overlay.ctx.getImageData(440,200,1,1).data).slice(0,3)'), [220, 38, 38],
    "Inventory must not paint over a block-risk border with a non-risk color");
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
  assert.equal(await evaluate('document.querySelector(".tab.active").dataset.tab'), "flow");
  await until(() => evaluate('!overlay.blinkOn'));
  await evaluate(`(() => {
    const bounds = overlay.canvas.getBoundingClientRect();
    overlay.canvas.dispatchEvent(new MouseEvent("click", { clientX: bounds.left + 350 * overlay.scale,
      clientY: bounds.top + 250 * overlay.scale, bubbles: true }));
  })()`);
  await until(() => evaluate('!document.getElementById("component-popover").classList.contains("hidden")'));
  assert.ok(await evaluate('overlay.selectedLocation?.bbox'));
  assert.match(await evaluate('document.getElementById("component-fields").textContent'), /BOM.*fixture BOM/);
  const position = await evaluate('({ left: document.getElementById("component-popover").style.left, top: document.getElementById("component-popover").style.top })');
  await evaluate('overlay.canvas.dispatchEvent(new MouseEvent("mousemove", {clientX:0,clientY:0}))');
  assert.deepEqual(await evaluate('({ left: document.getElementById("component-popover").style.left, top: document.getElementById("component-popover").style.top })'), position);
  await evaluate('document.querySelector("[data-property=acc_total]").value="-1"; document.getElementById("component-save").click()');
  await until(() => evaluate('document.getElementById("component-error").textContent.length > 0'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.revision'), 0);
  await evaluate(`for (const [key,value] of Object.entries({vout_nom:"5",acc_total:"0.01",dropout_max_v:"0.3",reference:"verified full-range device specification",verified:"true"})) {
    const input=document.querySelector('[data-property="'+key+'"]'); input.value=value; input.dispatchEvent(new Event("input")); }`);
  await evaluate('document.getElementById("component-save").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.revision > 0'));
  assert.match(await evaluate('document.getElementById("workflow-status").textContent'), /待重新分析/);
  assert.equal(await evaluate('WorkflowUI.comparison()?.pending'), true,
    "Saved parameter edits must be visible before rerunning, without inventing new results");
  await evaluate('WorkflowUI.selectDifference(overlay.components.find(component=>component.ref==="U1"))');
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /待重新分析/);
  assert.equal(await evaluate('document.getElementById("comparison-change-connector").classList.contains("hidden")'), true,
    "A first-round draft must not draw a fake previous-pane connector");
  await evaluate('document.getElementById("btn-reanalyze").click()');
  await until(() => evaluate('WorkflowUI.state.workspace.runs.length === 2'));
  assert.equal(await evaluate('WorkflowUI.state.workspace.runs[1].results.B1[0].nominal'), 5);
  assert.match(await evaluate('document.getElementById("log").textContent'), /第 2 轮完成.*1 个 TP/);
  assert.equal(await evaluate('document.querySelector("#joint-issues [data-issue-block=B1]")'), null,
    "A fully calculated single sheet must not get a fabricated missing-input preflight warning");
  assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), false);
  assert.ok(await evaluate('document.getElementById("comparison-change-connector") !== null'),
    "A selected change must have one cross-pane connector, not permanently connect every component");
  await evaluate(`(() => {
    const bounds=overlay.canvas.getBoundingClientRect();
    overlay.canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+350*overlay.scale,clientY:bounds.top+250*overlay.scale,bubbles:true}));
  })()`);
  await until(() => evaluate('!document.getElementById("comparison-change-connector").classList.contains("hidden")'));
  assert.equal(await evaluate('document.getElementById("component-popover").classList.contains("hidden")'), true,
    "The first click on a changed frame must prioritize comparison without covering the new diagram");
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /U1/);
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /输出标称值/);
  assert.match(await evaluate('document.getElementById("comparison-change-detail").textContent'), /未提供/);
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
  await evaluate('for(const input of document.querySelectorAll("[data-overlay-layer]")){input.checked=input.dataset.overlayLayer==="parameters";input.dispatchEvent(new Event("change"));}');
  const parameterOnly = await evaluate('overlay.components.filter(component=>overlayMarkerVisible(component)).map(component=>component.ref)');
  assert.deepEqual(parameterOnly, ["U1"], "Only the edited component belongs to the parameter-change layer");
  assert.equal(await evaluate('document.getElementById("comparison-change-connector").classList.contains("hidden")'), true,
    "Changing visible layers must clear stale selection connectors");
  assert.equal(await evaluate(`(() => {
    const original=document.createElement("canvas");original.width=overlay.canvas.width;original.height=overlay.canvas.height;
    original.getContext("2d").drawImage(overlay.img,0,0);
    const first=original.getContext("2d").getImageData(780,279,120,15).data;
    const second=overlay.ctx.getImageData(780,279,120,15).data;
    return first.every((value,index)=>value===second[index]);
  })()`), true, "A hidden result layer must not leave the voltage badge visible");
  await evaluate('for(const input of document.querySelectorAll("[data-overlay-layer]")){input.checked=input.dataset.overlayLayer==="results";input.dispatchEvent(new Event("change"));}');
  assert.equal(await evaluate('overlay.components.filter(component=>overlayMarkerVisible(component)).some(component=>component.ref==="R99")'), false,
    "An unrelated inventory item must not become a changed result");
  assert.equal(await evaluate('overlay.components.filter(component=>overlayMarkerVisible(component)).some(component=>component.ref==="TP1")'), true,
    "Unavailable-to-calculated is a visible result-state change");
  await evaluate('for(const input of document.querySelectorAll("[data-overlay-layer]")){input.checked=true;input.dispatchEvent(new Event("change"));}');
  const sameRoundPixels = await evaluate(`(() => {
    const previous=document.getElementById("previous-round");const selected=previous.value;
    previous.value=document.getElementById("current-round").value;previous.onchange();
    clearIssueSelection();clearLocationSelection();overlay.hoverComp=null;
    drawOverlay();WorkflowUI.drawComparison();
    const before=document.getElementById("comparison-canvas");const after=overlay.canvas;
    const first=before.getContext("2d").getImageData(0,0,before.width,before.height).data;
    const second=after.getContext("2d").getImageData(0,0,after.width,after.height).data;
    let differences=0;for(let index=0;index<first.length;index++)if(first[index]!==second[index])differences++;
    previous.value=selected;previous.onchange();
    return {sameSize:before.width===after.width&&before.height===after.height,differences};
  })()`);
  assert.equal(sameRoundPixels.sameSize, true);
  assert.equal(sameRoundPixels.differences, 0,
    "Both panes must use identical drawing rules for the same immutable analysis round");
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
  await evaluate(`(() => {
    const canvas=document.getElementById("comparison-canvas");const bounds=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click", {clientX:bounds.left+350*overlay.scale,clientY:bounds.top+250*overlay.scale,bubbles:true}));
  })()`);
  await until(() => evaluate('!document.getElementById("comparison-change-connector").classList.contains("hidden")'));
  await evaluate(`(() => {
    const canvas=document.getElementById("comparison-canvas");const bounds=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click", {clientX:bounds.left+350*overlay.scale,clientY:bounds.top+250*overlay.scale,bubbles:true}));
  })()`);
  await until(() => evaluate('WorkflowUI.state.panelReadonly'));
  assert.equal(await evaluate('document.querySelector("[data-property=vout_nom]").disabled'), true);
  assert.equal(await evaluate('document.querySelector("[data-property=vout_nom]").value'), "",
    "The previous result must not inherit parameters added in the new round");
  await evaluate('document.getElementById("component-close").click()');
  await evaluate(`(() => {
    const canvas=document.getElementById("comparison-canvas");const bounds=canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click",{clientX:bounds.left+172*overlay.scale,
      clientY:bounds.top+440*overlay.scale,bubbles:true}));
  })()`);
  await until(() => evaluate('WorkflowUI.state.panelReadonly && document.getElementById("component-title").textContent.includes("R99")'));
  assert.equal(await evaluate('document.querySelector("[data-property=value]").disabled'), true,
    "Inventory-only frames in the previous round must open read-only properties too");
  await evaluate('document.getElementById("component-close").click()');
  await evaluate('document.getElementById("bom-search").value="stock-100"; document.getElementById("bom-search").dispatchEvent(new Event("input")); document.querySelector(".component-result").click()');
  await until(() => evaluate('!document.getElementById("component-popover").classList.contains("hidden")'));
  const oldSize = win.getSize();
  try {
    for (const [width, height] of [[1280, 900], [760, 820]]) {
      win.setSize(width, height);
      await evaluate('WorkflowUI.openComponent({ref:"U1"}, {clientX:window.innerWidth-10,clientY:window.innerHeight-10})');
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await evaluate(`(() => {const bounds=document.getElementById("component-popover").getBoundingClientRect();
        return bounds.left>=0 && bounds.right<=window.innerWidth && bounds.top>=0 && bounds.bottom<=window.innerHeight;})()`), true);
      if (process.env.WCCA_CAPTURE_DIR) {
        await evaluate('document.getElementById("component-close").click()');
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
  } finally { win.setSize(...oldSize); }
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
    assert.match(fs.readFileSync(exported, "utf8"), /vout_nom=5/);
  } finally { dialog.showSaveDialog = previousSave; }
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify(extraction));
  await evaluate('document.getElementById("report-close").click(); document.getElementById("component-close").click()');
  await evaluate('document.getElementById("btn-archive").onclick()');
  const archived = path.join(root, "library", "123456abcdef", "workspace.json");
  await until(() => fs.existsSync(archived));
  assert.equal(JSON.parse(fs.readFileSync(archived, "utf8")).runs.length, 2,
    "Archiving must preserve the baseline, edits and both completed rounds");
  console.log("PARAMETER_WORKFLOW_OK");
};