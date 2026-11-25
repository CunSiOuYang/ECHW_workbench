const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { nativeImage } = require("electron");
const { beginRun, completeRun, conditionSettings, createWorkspace } = require("../component-workspace");

module.exports = async function verifySupplyFlow(win, root) {
  const width = 1000, height = 620;
  const sources = [1, 2].map(page => ({ id: `S${page}`, file: `sources\\sheet-${page}.png`, name: `Fixture · 第 ${page} 页`,
    width, height, pdf: { page_no: page } }));
  const block = (id, ref, input_net, output_net, bbox, source_id = "S1") => ({
    id, name: `${ref} supply`, topology: id === "A" ? "buck_adj" : "ldo_fixed", source_id, input_net, output_net,
    components: [{ ref, role: "regulator", part: "FIXTURE", bbox }],
    test_points: [{ id: `${id}_OUT`, net: output_net }],
  });
  const link = (id, to, status) => ({ id, kind: "cross_reference", evidence: "Synthetic fixture",
    from: { block_id: "D", source_id: "S1", net: "NEG6" }, to: { block_id: to, source_id: "S2", net: "VIN_NEG" }, status });
  const model = {
    schema_version: 2, source_image: "synthetic-board", sources,
    blocks: [
      block("A", "U7", "VIN", "V6P3", [126, 238, 50, 36]),
      block("B", "U8", "V6P3", "V5", [495, 82, 50, 36]),
      block("C", "U10", "V6P3", "+3.3V", [495, 238, 50, 36]),
      block("D", "U11", "V6P3", "NEG6", [495, 395, 50, 36]),
      block("E", "U12", "NEG6", "NEG5", [800, 395, 50, 36]),
      block("F", "U20", "VIN_NEG", "OUT20", [250, 140, 50, 36], "S2"),
      block("G", "U30", "VIN_NEG", "OUT30", [600, 160, 50, 36], "S2"),
    ],
    connections: [link("L1", "F", "pending"), link("L2", "G", "pending")],
    external_inputs: [{ block_id: "A", nominal: 24, tolerance: 0.1 }],
    inventory: [{ ref: "C7", source_id: "S1", bbox: [250, 475, 30, 25] }],
  };
  model.blocks[0].components.push({ ref: "R7", role: "fb_top", bbox: [230, 315, 30, 25] });
  const saved = (workspace, linked) => {
    const run = beginRun(workspace, conditionSettings(workspace, { mode: "strict" }));
    const issues = linked ? [
      { block_id: "D", component_ref: "U11", severity: "risk", code: "output_current_rating_exceeded", reason: "Synthetic overload" },
      ...["E", "F"].map(block_id => ({ block_id, scope: "upstream", upstream_block_id: "D", code: "upstream_unavailable", reason: "Synthetic blocked supply" })),
    ] : [];
    const connected = (upstream, blocked = false, cross_page = false) => ({ status: "connected", upstream, blocked, cross_page });
    const graph = { schema_version: 1, inputs: {
      A: { status: "external", nominal: 24, tolerance: 0.1 }, B: connected("A"), C: connected("A"), D: connected("A"),
      E: connected("D", true), F: connected("D", true, true), G: { status: "pending", candidates: ["D"] },
    } };
    return completeRun(workspace, run, { _model: run.extraction, _analysis_status: "partial", _issues: issues,
      ...(linked ? { _supply_graph: graph } : {}),
      A: [{ tp_id: "A_OUT", block_id: "A", nominal: 6.3, eva_min: 6.1, eva_max: 6.5 }] });
  };
  const old = saved(createWorkspace(model), false);
  const workspace = saved({ ...old, revision: 1, connectionChoices: { L1: "confirmed" } }, true);
  workspace.enrichment = { job: { id: "fixture-local-data", status: "complete", groups: [] }, values: {} };
  const archive = path.join(root, "library", "ba1322460011");
  fs.mkdirSync(path.join(archive, "sources"), { recursive: true });
  const image = nativeImage.createFromBitmap(Buffer.alloc(width * height * 4, 255), { width, height }).toPNG();
  for (const source of sources) fs.writeFileSync(path.join(archive, source.file), image);
  const original = JSON.stringify(model);
  const savedWorkspace = JSON.stringify(workspace);
  const file = path.join(archive, "extraction.json");
  fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(archive, "workspace.json"), savedWorkspace);

  const evaluate = async source => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (error) { throw new Error(`Supply flow UI evaluation failed: ${source}`, { cause: error }); }
  };
  async function until(check) {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (await check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Supply flow UI timed out: " + await evaluate(`JSON.stringify({
      page: overlay.sourceId, title: $("component-title").textContent, error: $("workbench-error").textContent,
      card: document.querySelector(".component-supply-flow")?.textContent,
    })`));
  }
  const selector = ".component-supply-flow";
  const card = () => evaluate(`document.querySelector("${selector}")?.textContent`);
  const peers = () => evaluate(`Array.from(document.querySelectorAll("${selector} [data-supply-target]")).map(button => button.textContent)`);
  const trace = (before = false) => evaluate(`(() => {
    const view = ${before ? `{ canvas: $("comparison-canvas"), sourceId: overlay.sourceId, run: WorkflowUI.state.workspace.runs[0] }` : "overlay"};
    const flow = WorkflowUI.supplyOverlay(view);
    return flow ? { edges: flow.edges.map(edge => [edge.from, edge.to, edge.blocked]), jumps: flow.jumps.map(item => item.label),
      nodes: [...flow.nodes].map(([id, node]) => [id, node.current, node.focused]) } : null;
  })()`);
  const changeFilter = value => evaluate(`(() => {
    const filter = $("overlay-display");
    filter.value = ${JSON.stringify(value)}; filter.dispatchEvent(new Event("change"));
  })()`);
  const clickAt = (x, y, before = false) => evaluate(`(() => {
    const canvas = $("${before ? "comparison-canvas" : "overlay-canvas"}"), bounds = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new MouseEvent("click", {
      clientX: bounds.left + ${x} * bounds.width / canvas.width, clientY: bounds.top + ${y} * bounds.height / canvas.height,
    }));
  })()`);
  async function open(ref, { page = "S1", before = false } = {}) {
    const item = model.blocks.flatMap(entry => entry.components.map(component => ({ ...component, source_id: entry.source_id })))
      .concat(model.inventory).find(component => component.ref === ref && component.source_id === page);
    const [x, y, w, h] = item.bbox;
    await clickAt(x + w / 2, y + h / 2, before);
    await until(() => evaluate(`!$("component-popover").classList.contains("hidden") && $("component-title").textContent === "${ref}"`));
    await until(async () => !/正在本地核对/.test(await card()));
    assert.doesNotMatch(await card(), /未能核对供电关系/);
  }

  await evaluate(`loadJson(${JSON.stringify(file)})`);
  await until(() => evaluate(`overlay.img?.complete && overlay.sourceId === "S1" && overlay.components.some(item => item.ref === "U7")`));
  for (const mode of ["all", "focus", "none"]) {
    await changeFilter(mode);
    await open("U11");
    assert.deepEqual(await peers(), ["U7", "U12", "U20"]);
    assert.deepEqual((await trace()).edges, [["A", "D", false], ["D", "E", true]]);
    assert.match(await card(), /U12.*受上游阻塞.*U20.*第 2 页.*未确定的下游关系.*已发现风险.*无有效输出结果/);
    assert.equal(await evaluate(`$("overlay-display").value`), mode);
  }
  const cross = await trace();
  assert.deepEqual(cross.jumps, ["下游 U20 · 第 2 页 · 受阻"]);
  const blockedPixels = await evaluate(`(() => {
    const row = overlay.ctx.getImageData(575, 413, 200, 1).data;
    let gray = 0, white = 0;
    for (let i = 0; i < row.length; i += 4) {
      if (row[i] < 160 && row[i + 2] > row[i] + 20) gray++;
      if (row[i] > 245 && row[i + 1] > 245 && row[i + 2] > 245) white++;
    }
    return { gray, white };
  })()`);
  assert.ok(blockedPixels.gray > 40 && blockedPixels.white > 40, "A confirmed but blocked supply route must be visible and dashed");
  const tag = await evaluate("overlay.supplyHits[0].bbox");
  await clickAt(tag[0] + tag[2] / 2, tag[1] + tag[3] / 2);
  await until(() => evaluate(`overlay.sourceId === "S2" && overlay.img?.complete && overlay.components.some(item => item.ref === "U20")`));
  assert.deepEqual(await trace(), { edges: [], jumps: ["上游 U11 · 第 1 页 · 受阻"], nodes: [["F", false, true]] });
  assert.equal(await evaluate(`$("overlay-display").value`), "none");
  await evaluate(`document.querySelector("${selector} [data-supply-target=A]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S1" && overlay.img?.complete && overlay.components.some(item => item.ref === "U7")`));

  await open("U7");
  assert.deepEqual(await peers(), ["U8", "U10", "U11"]);
  assert.match(await card(), /外部供电：设定 24 V ±10%.*网络：V6P3.*6\.1～6\.5 V/);
  assert.deepEqual((await trace()).edges, [["A", "B", false], ["A", "C", false], ["A", "D", false]]);
  const branchPixels = () => evaluate(`(() => {
    const region = overlay.ctx.getImageData(270, 100, 145, 315).data;
    const blueAt = (x, y) => {
      const offset = ((y - 100) * 145 + x - 270) * 4;
      const [r, g, b] = region.subarray(offset, offset + 3);
      return r < 100 && g < 140 && b > 130;
    };
    const verticalTrunk = Array.from({ length: 110 }, (_, i) => 280 + i).some(x =>
      Array.from({ length: 270 }, (_, i) => 115 + i).filter(y => blueAt(x, y)).length >= 250);
    return { verticalTrunk, branches: [100, 256, 413].map(y => blueAt(400, y)) };
  })()`);
  assert.deepEqual(await branchPixels(), { verticalTrunk: true, branches: [true, true, true] });
  await evaluate(`$("btn-zoom-in").click()`);
  assert.deepEqual(await branchPixels(), { verticalTrunk: true, branches: [true, true, true] },
    "Zoom must preserve the shared branch in drawing coordinates");
  await clickAt(920, 570);
  assert.equal(await trace(), null, "A blank drawing click clears the temporary overlay");
  assert.deepEqual(await branchPixels(), { verticalTrunk: false, branches: [false, false, false] });

  await open("R7");
  assert.match(await card(), /所属支路：U7 · V6P3（不是器件引脚连线）/);
  await open("C7");
  assert.match(await card(), /未关联供电支路/);
  assert.equal(await trace(), null);
  assert.equal(await evaluate('$("schematic-module-count").textContent'), "模块（7）");
  await evaluate(`$("schematic-modules").open = true`);
  assert.match(await evaluate(`document.querySelector("[data-locate-module=C]").textContent`), /U10 · \+3\.3 V LDO · 第 1 页/);
  await evaluate(`document.querySelector("[data-locate-module=F]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S2" && overlay.img?.complete && overlay.selectedLocation?.moduleFocus?.flashUntil > Date.now()`));
  assert.equal(await evaluate(`document.querySelector("[data-locate-module=F]").getAttribute("aria-pressed")`), "true");
  const modulePixel = await evaluate(`(() => {
    const {ctx, scale, selectedLocation} = overlay;
    const [x, y, , height] = selectedLocation.bbox;
    return [...ctx.getImageData(Math.round(Math.max(4, x * scale - 7) / scale), Math.round(y + height / 2), 1, 1).data];
  })()`);
  assert.ok(modulePixel[2] > modulePixel[0] + 20, "The whole-module frame must be painted even when permanent annotations are off");
  await evaluate(`document.querySelector("[data-locate-module=A]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S1" && overlay.img?.complete && overlay.selectedLocation?.moduleFocus?.flashUntil > Date.now()`));
  assert.ok(await evaluate(`overlay.selectedLocation.bbox[1] + overlay.selectedLocation.bbox[3] > 340`),
    "The module outline must include feedback components, not just the selected regulator");
  assert.equal(await evaluate(`$("overlay-display").value`), "none");
  await evaluate(`$("schematic-modules").open = false`);
  await evaluate(`$("previous-round").value = ${JSON.stringify(workspace.runs[0].id)}; $("previous-round").onchange()`);
  assert.equal(await evaluate(`!WorkflowUI.checkedSupplyGraph(WorkflowUI.state.workspace.runs[0].extraction, WorkflowUI.state.workspace.runs[0])`), true,
    "Displaying a saved round must not run topology inspection when the archive has no recorded graph");
  await changeFilter("changes");
  await open("U11", { before: true });
  assert.match(await evaluate(`$("component-round").textContent`), /历史只读/);
  assert.deepEqual(await peers(), ["U7", "U12"]);
  assert.deepEqual((await trace(true)).edges, [["A", "D", false], ["D", "E", false]]);
  assert.equal(await evaluate(`WorkflowUI.checkedSupplyGraph(WorkflowUI.state.workspace.runs[0].extraction, WorkflowUI.state.workspace.runs[0]).inputs.F.status`), "pending",
    "A legacy inspection must use its exact saved connections, not the current round's confirmation");
  assert.equal(await trace(), null, "An old round's arrows must not be painted in the current pane");
  assert.equal(await evaluate(`$("overlay-display").value`), "changes");
  await evaluate(`$("component-close").onclick()`);
  assert.equal(await trace(true), null);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.equal(fs.readFileSync(path.join(archive, "workspace.json"), "utf8"), savedWorkspace);
  assert.deepEqual(fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json")), []);
  console.log("SUPPLY_FLOW_OK");
};
