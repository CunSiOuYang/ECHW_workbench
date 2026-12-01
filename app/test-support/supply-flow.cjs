const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { nativeImage } = require("electron");
const { beginRun, completeRun, conditionSettings, createWorkspace } = require("../component-workspace");
const { WorkspaceStore } = require("../workspace-store");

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
    inventory: [{ ref: "C7", source_id: "S1", functional_areas: ["protection"], bbox: [250, 475, 30, 25] }],
    test_points: [
      { id: "TP47", source_id: "S2", net: "ISOLATED", reference_net: "ISO_GND", bbox: [485, 305, 20, 20],
        binding: { stage_id: "OBS", port: "output", reference_net: "ISO_GND", evidence: "Fixture output wire" } },
      { id: "A_OUT", source_id: "S2", net: "V6P3", bbox: [385, 305, 20, 20] },
    ],
    drawing_structure: {
      stages: [{ id: "OBS", name: "U41 隔离转换", source_id: "S2", status: "unsupported_topology",
        input_net: "OUT20", output_net: "ISOLATED", bbox: [485, 235, 35, 20] }],
      connections: [{ from: "F", to: "OBS", status: "pending" }],
      page_notices: [{ source_id: "S2", page_no: 2, reference: "VIN FROM SHEET 12", reason: "unavailable" }],
    },
  };
  model.blocks[0].components.push({ ref: "R7", role: "fb_top", bbox: [230, 315, 30, 25] });
  model.blocks[0].test_points[0].bbox = [122, 196, 16, 16];
  model.blocks[0].test_points.push({ id: "TP_PEER", net: "V6P3", bbox: [156, 196, 16, 16] },
    { id: "A_ENABLE", net: "EN", bbox: [190, 196, 16, 16] });
  const saved = (workspace, linked) => {
    const run = beginRun(workspace, conditionSettings(workspace, { mode: "strict", reference: "" }));
    const issues = linked ? [
      { block_id: "D", component_ref: "U11", severity: "risk", code: "output_current_rating_exceeded", reason: "Synthetic overload" },
      ...["E", "F"].map(block_id => ({ block_id, scope: "upstream", upstream_block_id: "D", code: "upstream_unavailable", reason: "Synthetic blocked supply" })),
      { block_id: "A", scope: "test_point", code: "unsupported_test_point", test_points: ["A_ENABLE"], reason: "Synthetic point not modeled" },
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
  const old = saved(createWorkspace(model, { rows: [{ refs: ["J99"] }] }), false);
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
  assert.equal(await evaluate('document.querySelectorAll("#assessment-delivery [data-assessment-category=risks] li").length'), 1);
  assert.equal(await evaluate(`Array.from($("assessment-delivery").querySelectorAll("[data-assessment-category=unassessed] li"))
    .filter(row => row.getClientRects().length && !row.closest("details:not([open])")).length`), 2,
  "Unassessed items must still be visible when risks exist");
  await evaluate('document.querySelector("[data-assessment-overflow=unassessed] > summary").click()');
  await evaluate('$("analysis-mode").dispatchEvent(new Event("input"))');
  await evaluate('document.querySelector("#overlay-sheets").children[1].click()');
  await until(() => evaluate('overlay.sourceId === "S2" && overlay.img?.complete'));
  const tpLink = await evaluate(`Array.from($("assessment-delivery").querySelectorAll("[data-assessment-category=unassessed] .assessment-location"))
    .some(button => button.textContent.includes("A_ENABLE") && button.getClientRects().length && !button.closest("details:not([open])"))`);
  assert.ok(tpLink, "Expanding the list must expose the test point link and preserve it on refresh");
  await evaluate(`Array.from($("assessment-delivery").querySelectorAll(".assessment-location"))
    .find(button => button.textContent.includes("A_ENABLE")).click()`);
  await until(() => evaluate(`overlay.sourceId === "S1" && overlay.img?.complete &&
    overlay.selectedLocation?.bbox?.[0] === 190 && $("component-title").textContent === "测试点 A_ENABLE"`));
  assert.match(await evaluate('$("component-fields").textContent'), /Synthetic point not modeled/);
  await evaluate('$("component-close").onclick()');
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
  assert.equal(await evaluate('$("schematic-module-count").textContent'), "模块（8） · 上游页提示");
  await evaluate(`$("schematic-modules").open = true`);
  assert.match(await evaluate(`document.querySelector("[data-locate-module=C]").textContent`), /U10 · \+3\.3 V LDO · 第 1 页/);
  assert.match(await evaluate('$("schematic-module-list").textContent'), /引用上游页未纳入.*U41 隔离转换.*缺计算模型.*连线待确认/);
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
  await evaluate(`$("schematic-devices").open = true`);
  const visibleInDevices = selector => evaluate(`Array.from($("schematic-device-list").querySelectorAll(${JSON.stringify(selector)}))
    .filter(node => node.checkVisibility()).map(node => node.dataset.locateDevice || node.textContent)`);
  const deviceRefs = () => visibleInDevices("[data-locate-device]");
  const toggleBranch = label => evaluate(`Array.from($("schematic-device-list").querySelectorAll("summary"))
    .find(node => node.checkVisibility() && node.textContent.startsWith(${JSON.stringify(label)})).click()`);
  assert.deepEqual(await deviceRefs(), [], "Opening the device catalog must not expose a long list of individual devices");
  assert.deepEqual(await visibleInDevices("summary"), ["保护与滤波（1）", "电源转换（7）", "反馈与采样（1）", "仅 BOM 记录（1）"]);
  await toggleBranch("电源转换");
  assert.ok((await visibleInDevices("summary")).includes("固定 LDO（6）"));
  assert.deepEqual(await deviceRefs(), [], "The type level can be expanded separately from the functional area");
  await toggleBranch("固定 LDO");
  assert.deepEqual(await deviceRefs(), ["U8", "U10", "U11", "U12", "U20", "U30"]);
  await toggleBranch("保护与滤波");
  await toggleBranch("电容");
  assert.ok((await deviceRefs()).includes("C7"));
  await toggleBranch("保护与滤波");
  assert.ok(!(await deviceRefs()).includes("C7"), "Collapsing a functional area hides even its expanded types");
  await toggleBranch("仅 BOM 记录");
  await toggleBranch("连接器");
  assert.ok((await deviceRefs()).includes("J99"));
  assert.ok(await evaluate(`document.querySelector("[data-locate-device=J99]").disabled`));
  assert.match(await evaluate(`document.querySelector("[data-locate-device=J99]").textContent`), /原图未定位/);
  await evaluate(`document.querySelector("[data-locate-device=U20]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S2" && overlay.selectedLocation?.moduleFocus?.label === "U20"`));
  assert.ok((await deviceRefs()).includes("U20"), "Cross-page location keeps the device branch expanded");
  await evaluate(`(async () => {
    const rounds = $("current-round");
    rounds.value = WorkflowUI.state.workspace.runs[0].id;
    await rounds.onchange();
  })()`);
  assert.ok((await deviceRefs()).includes("U20"), "Rebuilding the tree for a different snapshot of the same archive keeps expanded branches");
  await evaluate(`(async () => {
    const rounds = $("current-round");
    rounds.value = WorkflowUI.state.workspace.runs.at(-1).id;
    await rounds.onchange();
  })()`);
  await evaluate(`$("schematic-test-points").open = true`);
  assert.match(await evaluate(`document.querySelector("[data-locate-tp=TP47]").textContent`), /ISOLATED.*ISO_GND.*未纳入计算模型/);
  await evaluate(`document.querySelector("[data-locate-tp=TP47]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S2" && overlay.selectedLocation?.moduleFocus?.label === "TP47" &&
    overlay.components.some(point => point.ref === "TP47" && point.role === "testpoint" && !point.blockId && !point.resultKey)`));
  const direction = name => evaluate(`document.querySelector('[data-tp-direction=${name}]')?.textContent ?? null`);
  assert.match(await direction("upstream"), /谁影响它.*U41 隔离转换.*缺计算模型.*连线待确认/);
  assert.doesNotMatch(await direction("upstream"), /本轮确实受上游阻塞|U11/);
  await evaluate(`Array.from(document.querySelectorAll("[data-locate-tp=A_OUT]")).at(-1).click()`);
  await until(() => evaluate(`$("component-title").textContent === "测试点 A_OUT" && !WorkflowUI.state.panelMarker.blockId`));
  assert.match(await card(), /尚未绑定到有据可查的供电网络/);
  assert.equal(await direction("downstream"), null, "The same-named point on the other page must not inherit A's trace");
  await evaluate(`document.querySelector("[data-locate-tp=A_OUT]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S1" && Boolean(document.querySelector("[data-tp-direction=downstream]"))`));
  assert.match(await direction("upstream"), /谁影响它.*已记录外部供电 24 V ±10%/);
  const affected = await direction("downstream");
  assert.match(affected, /它影响谁.*U8.*U12.*本轮确实受上游阻塞.*U20.*第 2 页/);
  assert.match(affected, /U30.*连线待确认/);
  assert.doesNotMatch(affected, /TP_PEER|Synthetic point not modeled/);
  assert.equal(await evaluate(`Boolean(overlay.issues.A)`), false, "One auxiliary point must not be a module-wide issue");
  await evaluate(`$("parameter-reference").value = "Unsaved fixture edit"; document.querySelector("[data-locate-tp=A_OUT]").click()`);
  await until(async () => /上次受上游阻塞/.test(await direction("downstream")));
  assert.doesNotMatch(await direction("downstream"), /本轮确实受上游阻塞/);
  await evaluate(`$("parameter-reference").value = ""`);
  await evaluate(`document.querySelector("[data-locate-tp=A_ENABLE]").click()`);
  await until(() => evaluate(`$("component-title").textContent === "测试点 A_ENABLE"`));
  assert.match(await evaluate(`$("component-fields").textContent`), /Synthetic point not modeled/);
  await evaluate(`$("schematic-test-points").open = false; document.querySelector("[data-locate-module=A]").click()`);
  await until(() => evaluate(`overlay.sourceId === "S1" && overlay.img?.complete && overlay.components.some(item => item.ref === "U7")`));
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

module.exports.verifyUnresolvedInlets = async function verifyUnresolvedInlets(win, root, engineLaunches) {
  const evaluate = source => win.webContents.executeJavaScript(source);
  const directory = path.join(root, "library", "ba1322460012");
  fs.mkdirSync(path.join(directory, "sources"), { recursive: true });
  const sources = ["S2", "S1"].map(id => ({
    id, file: `sources\\${id}.png`, name: `Fixture ${id}`, width: 400, height: 260,
  }));
  const image = nativeImage.createFromBitmap(Buffer.alloc(400 * 260 * 4, 255), { width: 400, height: 260 }).toPNG();
  for (const source of sources) fs.writeFileSync(path.join(directory, source.file), image);
  const proof = { kind: "manual", verified: true, reference: "Fixture engineering evidence" };
  const block = (id, source_id, input_net, output_net, x) => ({
    id, name: id, topology: "ldo_fixed", source_id, input_net, output_net, components: [{
      ref: `U${id}`, role: "regulator", part: "FIXTURE", bbox: [x, 30, 20, 15],
      parameters: { vout_nom: 5, acc_total: 0.02, dropout_max_v: 0.3 },
      parameter_sources: { vout_nom: proof, acc_total: proof, dropout_max_v: proof },
    }], test_points: [{ id: `TP${id}`, net: output_net, bbox: [x + 25, 30, 8, 8] }],
  });
  const oldStage = (id, name, input_net, output_net, x) => ({
    id, name, source_id: "S1", status: "unsupported_topology", input_net, output_net, bbox: [x + 30, 90, 8, 8],
    anchors: [{ kind: "input", net: input_net, pin: "IN", bbox: [x, 90, 8, 8] }],
  });
  const connector = (ref, x, source_id = "S1") => ({
    ref, source_id, bbox: [x, 110, 8, 8], drawing_kind: "connector", functional_areas: ["input_power"],
  });
  const files = { file: path.join(directory, "extraction.json"), workspace: path.join(directory, "workspace.json") };
  const original = JSON.stringify({ schema_version: 2, source_image: "archived-fixture", sources,
    blocks: [block("1", "S1", "VBAT_FILT", "VOUT", 90), block("2", "S2", "PWR", "OTHER", 120)],
    connections: [], inventory: [connector("J1", 15), connector("J8", 35), connector("J9", 55, "S2")],
    drawing_structure: { stages: [
      oldStage("EMI", "输入 EMI 滤波", "VBAT_IN", "VBAT_FILT", 45),
      oldStage("SW", "另一供电支路", "VBAT_IN", "SENSE", 130),
    ], connections: [{ from: "EMI", to: "1", status: "observed" }],
    page_notices: [{ source_id: "S1", reference: "VBAT FROM SHEET 8", reason: "unavailable" }] } });
  fs.writeFileSync(files.file, original);
  fs.writeFileSync(path.join(directory, "task.json"), JSON.stringify({ type: "joint", sources }));
  new WorkspaceStore(root).save(files.file, 0, [], {
    conditions: { temperature: { values: { tempMin: 5, tempMax: 50 }, source: proof } },
    inputs: { 2: { nominal: 12, tolerance: 0.1, reference: proof.reference, source: proof } },
  });
  await evaluate(`$("analysis-mode").value = "strict"; loadJson(${JSON.stringify(files.file)})`);
  assert.equal(engineLaunches(), 0);
  assert.match(await evaluate('$("condition-overview").textContent'), /VBAT_IN.*缺图纸证据/);
  assert.equal(await evaluate('Boolean(document.querySelector("[data-blocking-conditions], [data-verify-inlet]"))'), false);
  await evaluate('$("btn-auto-assess").onclick()');
  assert.equal(engineLaunches(), 1);
  const saved = JSON.parse(fs.readFileSync(files.workspace, "utf8"));
  const snapshot = saved.runs[0];
  assert.equal(snapshot.results["2"][0].tp_id, "TP2");
  assert.deepEqual(snapshot.results["1"], []);
  assert.equal(await evaluate('WorkflowUI.state.automatic.phase'), "delivered");
  assert.equal(await evaluate('Boolean(document.querySelector("[data-project-condition-result], [data-blocking-conditions], #power-inlet-dialog"))'), false);
  await evaluate('document.querySelector("#assessment-delivery .assessment-location").onclick()');
  assert.equal(await evaluate('$("analysis-conditions-dialog").open'), false, "A model gap may locate the drawing but cannot request electrical inputs");
  assert.equal(await evaluate('overlay.sourceId'), "S1");
  assert.equal(await evaluate("overlay.selectedLocation.moduleFocus.label"), "VBAT_IN");
  assert.match(await evaluate('$("assessment-delivery").textContent'), /风险 0 项.*未评估 3 项/);
  await evaluate('document.querySelector("[data-assessment-overflow=unassessed] > summary").click()');
  assert.equal(await evaluate(`Array.from($("assessment-delivery").querySelectorAll("[data-assessment-category=unassessed] li"))
    .filter(row => row.getClientRects().length && !row.closest("details:not([open])")).length`), 3);
  assert.doesNotMatch(await evaluate('$("assessment-delivery").textContent'), /其余 .*见评估报告/);
  await evaluate(`Array.from($("assessment-delivery").querySelectorAll(".assessment-location"))
    .find(button => button.textContent === "另一供电支路").onclick()`);
  assert.deepEqual(await evaluate('overlay.selectedLocation.bbox'), [160, 90, 8, 8],
    "Locate the selected unmodeled stage, not its shared inlet or another stage on the same net");
  assert.equal(await evaluate('$("analysis-conditions-dialog").open'), false);
  assert.equal(engineLaunches(), 1, "Location does not calculate again");
  assert.deepEqual(fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json")), []);
  assert.equal(fs.readFileSync(files.file, "utf8"), original);
  const current = JSON.parse(fs.readFileSync(files.workspace, "utf8"));
  assert.deepEqual(current, saved);
  assert.equal(current.manualPowerEntries, undefined);
  assert.equal(current.powerEntryRanges, undefined);
  assert.match(await evaluate('$("assessment-delivery").textContent'), /前级缺计算模型.*输入 EMI 滤波/);
  console.log("UNRESOLVED_INLET_OK");
};

module.exports.verifyCalculationRoute = async function verifyCalculationRoute(win, root, engineLaunches) {
  const evaluate = async source => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (error) { throw new Error(`Calculation route UI evaluation failed: ${source}`, { cause: error }); }
  };
  const directory = path.join(root, "library", "ba1322460013");
  fs.mkdirSync(path.join(directory, "sources"), { recursive: true });
  const source = { id: "S1", file: "sources\\route.png", name: "Synthetic drawing", width: 640, height: 320 };
  fs.writeFileSync(path.join(directory, source.file), nativeImage.createFromBitmap(Buffer.alloc(640 * 320 * 4, 255),
    { width: 640, height: 320 }).toPNG());
  const second = { ...source, id: "S2", file: "sources\\reference.png", name: "Synthetic second sheet" };
  fs.copyFileSync(path.join(directory, source.file), path.join(directory, second.file));
  const basis = { kind: "manual", verified: true, reference: "Fixture engineering evidence" };
  const model = {
    schema_version: 2, source_image: "synthetic-route", sources: [source, second], connections: [], external_inputs: [],
    power_entries: [{ id: "J1-entry", ref: "J1", source_id: "S1", net: "VBAT", reference_net: "GND",
      pin: "1", return_pin: "2", target_ids: ["B1", "SW", "FILTER"], bbox: [45, 80, 20, 20], evidence: "Traced fixture wires" }],
    blocks: [{ id: "B1", name: "U3 稳压", source_id: "S1", topology: "ldo_fixed", input_net: "VBAT", output_net: "+5V",
      load_current_a: 0.02, parameter_sources: { load_current_a: { ...basis, values: { load: 0.02 } } },
      components: [{ ref: "U3", part: "FIXTURE-QUICK-LDO", role: "regulator", bbox: [145, 80, 22, 18],
        parameters: { vout_nom: 5, acc_total: 0.01 }, parameter_sources: { vout_nom: basis, acc_total: basis } }],
      test_points: [{ id: "TP1", net: "+5V", bbox: [205, 80, 10, 10] }] }, {
      id: "B2", name: "U9 稳压", source_id: "S1", topology: "ldo_fixed", input_net: "BIAS", output_net: "+3.3V",
      load_current_a: 0.02, parameter_sources: { load_current_a: { ...basis, values: { load: 0.02 } } },
      components: [{ ref: "U9", part: "FIXTURE-LOCAL-LDO", role: "regulator", bbox: [350, 240, 22, 18],
        parameters: { vout_nom: 3.3, acc_total: 0.01, dropout_max_v: 0.3 },
        parameter_sources: { vout_nom: basis, acc_total: basis, dropout_max_v: basis } }],
      test_points: [{ id: "TP2", net: "+3.3V", bbox: [405, 240, 10, 10] }],
    }],
    recognition: { status: "accepted", evidence: [{ block_id: "B2", source_id: "S1",
      anchors: [{ kind: "input", pin: "U9 1 VIN", net: "BIAS", bbox: [330, 240, 12, 12] }] }] },
    drawing_structure: { stages: [{ id: "SW", name: "D17 开关支路", source_id: "S1", status: "unsupported_topology",
      input_net: "VBAT", output_net: "SW_OUT", anchors: [{ kind: "input", pin: "D17", net: "VBAT", bbox: [100, 160, 12, 12] },
        { kind: "output", pin: "J11 1/2", net: "SW_OUT", bbox: [205, 160, 12, 12] }] },
    { id: "FILTER", name: "输入 EMI 滤波", source_id: "S1", status: "unsupported_topology", input_net: "VBAT", output_net: "FILTERED" },
    { id: "D5", name: "D5 辅助供电", source_id: "S1", status: "unsupported_topology", input_net: "FILTERED", output_net: "BIAS" },
    { id: "DC", name: "U1 DC/DC", source_id: "S1", status: "unsupported_topology", topology: "isolated_dc_dc",
      input_net: "FILTERED", output_net: "CONVERTED", anchors: [{ kind: "input", pin: "U1 1 +VIN", net: "FILTERED", bbox: [330, 80, 12, 12] }] }],
    connections: [{ from: "FILTER", to: "D5", status: "observed" }, { from: "D5", to: "B2", status: "observed" },
      { from: "FILTER", to: "DC", status: "observed" }] },
  };
  const file = path.join(directory, "extraction.json"), original = JSON.stringify(model);
  fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(directory, "task.json"), JSON.stringify({ type: "joint", sources: model.sources }));
  const store = new WorkspaceStore(root);
  store.save(file, 0, [], { conditions: { temperature: { values: { tempMin: 5, tempMax: 50 }, source: basis } } });
  await evaluate(`$("analysis-mode").value = "strict"; loadJson(${JSON.stringify(file)})`);
  const open = () => evaluate('$("btn-calculation-route").onclick()');
  const close = () => evaluate('$("calculation-route-close").onclick()');
  const choose = label => evaluate(`(() => {
    const select = $("calculation-route-target");
    select.value = [...select.options].find(option => option.textContent.startsWith(${JSON.stringify(label)})).value;
    select.dispatchEvent(new Event("change"));
  })()`);
  const inputs = () => evaluate(`Array.from($("calculation-route-detail").querySelectorAll("[data-analysis-field]"), field => field.dataset.analysisField)`);
  const detail = () => evaluate('$("calculation-route-detail").textContent');
  const clickNode = id => evaluate(`Array.from($("calculation-route-graph").querySelectorAll("[data-route-node]"))
    .find(button => button.dataset.routeNode === ${JSON.stringify(id)}).click()`);
  const nodeText = id => evaluate(`Array.from($("calculation-route-graph").querySelectorAll("[data-route-node]"))
    .find(button => button.dataset.routeNode === ${JSON.stringify(id)}).textContent`);
  const wireIs = (from, to, status) => evaluate(`Array.from($("calculation-route-graph").querySelectorAll("[data-from]"))
    .some(wire => wire.dataset.from === ${JSON.stringify(from)} && wire.dataset.to === ${JSON.stringify(to)} &&
      wire.classList.contains(${JSON.stringify(status)}))`);
  const outputId = id => JSON.stringify(["output", id]);
  const selection = () => evaluate(`$("calculation-route-graph").querySelector('[aria-pressed="true"]').dataset.routeNode`);
  const shortcuts = ["routeVoltage.min", "routeVoltage.max", "routeVoltage.reference"];
  const graphNodes = () => evaluate(`Array.from($("calculation-route-graph").querySelectorAll("[data-route-node]"), node => node.dataset.routeNode)`);
  const pathStages = () => evaluate(`Array.from($("calculation-route-graph").querySelectorAll('[data-route-path="true"]'), node => node.dataset.routeNode)`);
  const records = () => evaluate("ComponentWorkspace.assessmentSnapshots(WorkflowUI.state.workspace).length");
  const fields = values => evaluate(`Object.entries(${JSON.stringify(values)}).forEach(([key, value]) => {
    const input = [...$("calculation-route-detail").querySelectorAll("[data-analysis-field]")].find(field => field.dataset.analysisField === key);
    input.value = value; input.dispatchEvent(new Event("input", { bubbles: true }));
  })`);
  const save = () => evaluate(`$("calculation-route-detail").querySelector("form").onsubmit(new Event("submit", { cancelable: true }))`);
  const explicit = () => evaluate('$("calculation-route-analyze").onclick()');
  const initialized = await evaluate(`({ enabled: WorkflowUI.enabled, action: typeof $("btn-calculation-route").onclick,
    analyze: typeof $("btn-auto-assess").onclick, workspace: Boolean(WorkflowUI.state.workspace),
    log: $("log").textContent })`);
  assert.equal(initialized.action, "function", JSON.stringify(initialized));
  await open();
  assert.equal(await evaluate(`Boolean($("calculation-route-panel").closest("#schematic-and-route")) &&
    !$("calculation-route-panel").hidden && $("overlay-canvas").getBoundingClientRect().width > 0 &&
    !$("analysis-conditions-dialog").open`), true, "The schematic remains visible when route editing opens");
  const normalSize = win.getSize();
  const positions = () => evaluate(`(() => {
    const drawing = $("overlay-workspace").getBoundingClientRect();
    const panel = $("calculation-route-panel").getBoundingClientRect();
    return { right: panel.left >= drawing.right, below: panel.top >= drawing.bottom,
      width: panel.width, orientation: $("calculation-route-splitter").getAttribute("aria-orientation") };
  })()`);
  assert.equal((await positions()).right, true, "A wide single-round view docks the route beside the original");
  await evaluate(`$("calculation-route-splitter").onkeydown(new KeyboardEvent("keydown", { key: "ArrowLeft" }))`);
  assert.ok((await positions()).width > 0);
  win.setSize(760, normalSize[1]);
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const narrow = await positions();
  assert.equal(narrow.below, true, "A narrow single-round view stacks the route without blocking the schematic");
  assert.equal(narrow.orientation, "horizontal");
  win.setSize(...normalSize);
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const filterOutput = outputId("FILTER");
  assert.equal((await graphNodes()).filter(id => id === filterOutput).length, 1, "Show one shared output for the filter");
  assert.equal((await graphNodes()).some(id => id === "voltage:DC" || id === "voltage:D5"), false);
  assert.match(await nodeText(filterOutput), /FILTERED.*输出范围未确定/);
  assert.equal(await wireIs("stage:FILTER", filterOutput, "waiting"), true);
  for (const consumer of ["stage:DC", "stage:D5"]) assert.equal(await wireIs(filterOutput, consumer, "waiting"), true);
  await choose("J11 端");
  assert.deepEqual((await pathStages()).slice(0, 2), ["entry:J1-entry", "stage:SW"]);
  assert.match(await detail(), /当前路线首要卡点.*软件暂不能从 VBAT 推出 SW_OUT/);
  assert.deepEqual(await inputs(), []);
  await choose("TP1");
  assert.deepEqual((await pathStages()).slice(0, 2), ["entry:J1-entry", "stage:B1"]);
  await clickNode("entry:J1-entry");
  assert.deepEqual(await inputs(), shortcuts, await detail());
  assert.doesNotMatch(await detail(), /U9 1 VIN/, "J1 never displays a downstream module's fields");
  await fields({ "routeVoltage.min": "10" });
  await clickNode(filterOutput);
  assert.deepEqual(await inputs(), [], "Do not ask for independent inputs when viewing the shared output");
  await evaluate(`Array.from($("calculation-route-detail").querySelectorAll("button"))
    .find(button => button.textContent.includes("U1 DC/DC（可单独给定输入）")).click()`);
  assert.match(await detail(), /U1 1 \+VIN.*对 U1 −VIN/);
  assert.deepEqual(await inputs(), shortcuts);
  await evaluate('$("calculation-route-detail").querySelector(".calculation-route-local").open = true');
  await fields({ "routeVoltage.min": "8", "routeVoltage.max": "9" });
  await save();
  assert.equal(await selection(), "stage:DC");
  assert.match(await nodeText("stage:DC"), /输入已给定 · 输出暂不能算/);
  assert.match(await nodeText(filterOutput), /输出范围未确定/, "A module-specific input must not fill the shared output");
  assert.deepEqual(store.load(file).inputChoices, {});
  await clickNode("entry:J1-entry");
  assert.equal(await evaluate(`document.querySelector('[data-analysis-field="routeVoltage.min"]').value`), "10", "Looking elsewhere preserves the named input draft");
  await save();
  assert.match(await evaluate('$("calculation-route-message").textContent'), /有效上下限/);
  await fields({ "routeVoltage.max": "12", "routeVoltage.reference": "Fixture specified actual supply" });
  await save();
  assert.equal(await selection(), "entry:J1-entry");
  assert.equal(engineLaunches(), 0, "Voltage entry and saves do not calculate");
  assert.equal(await records(), 0);
  assert.equal(store.load(file).powerEntryRanges["J1-entry"].min_v, 10);
  await choose("整板总览");
  assert.match(await nodeText("stage:FILTER"), /首要卡点.*输入已给定 · 输出暂不能算/,
    "A known inlet must not hide the filter's first-blocker label");
  assert.match(await nodeText("stage:SW"), /首要卡点.*输入已给定 · 输出暂不能算/);
  assert.match(await nodeText("stage:D5"), /卡点/, "Keep a known later blocker visible too");
  await choose("J11 端");
  assert.deepEqual(await evaluate(`Array.from($("calculation-route-blockers").querySelectorAll("button"), button => button.dataset.routeNode)`),
    ["stage:SW"], "Show the selected target's blocker instead of an unrelated branch");
  await clickNode("entry:J1-entry");
  await evaluate('$("calculation-route-blockers").querySelector("button").click()');
  assert.equal(await selection(), "stage:SW");
  assert.match(await detail(), /当前路线首要卡点.*软件暂不能从 VBAT 推出 SW_OUT/);
  assert.equal(engineLaunches(), 0, "Locating a known blocker does not recalculate");
  await explicit();
  assert.equal(engineLaunches(), 1);
  assert.equal(await records(), 1);
  await choose("TP1");
  await clickNode(JSON.stringify(["prerequisite", "B1", "spec"]));
  assert.match(await detail(), /压差上限/);
  assert.deepEqual(await inputs(), ["spec.dropout_max_v", "spec.dropout_max_v.reference"]);
  await evaluate('$("calculation-route-detail").querySelector("details").open = true');
  await fields({ "spec.dropout_max_v": "0.3", "spec.dropout_max_v.reference": "Fixture guaranteed data p. 6" });
  await save();
  assert.match(await evaluate('$("calculation-route-message").textContent'), /保证规格/);
  await evaluate(`(() => {
    const confirm = $("calculation-route-detail").querySelector('input[type="checkbox"]');
    confirm.checked = true; confirm.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  const historical = store.load(file).check;
  await save();
  assert.equal(engineLaunches(), 1, "Saving the guaranteed specification must not start analysis");
  assert.deepEqual(store.load(file).check, historical);
  assert.deepEqual(await inputs(), []);
  await explicit();
  assert.equal(engineLaunches(), 2);
  const final = store.load(file);
  assert.equal(final.runs[0].results.B1[0].tp_id, "TP1");
  assert.deepEqual(final.checks[0], historical);
  assert.deepEqual(final.runs[0].extraction.external_inputs.map(item => item.block_id), ["B1"]);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  await choose("J11 端");
  assert.deepEqual(await inputs(), [], "An unsupported stage is not a substitute for its voltage entry");
  await choose("TP2");
  const pathBefore = await pathStages();
  assert.deepEqual(pathBefore.slice(0, 5), ["entry:J1-entry", "stage:FILTER", filterOutput, "stage:D5", outputId("D5")]);
  await clickNode("stage:B2");
  assert.match(await detail(), /U9 1 VIN.*BIAS.*U9 的输入参考地/);
  await evaluate('$("calculation-route-detail").querySelector(".calculation-route-local").open = true');
  await fields({ "routeVoltage.min": "8", "routeVoltage.max": "10" });
  await save();
  assert.equal(engineLaunches(), 2, "A local input save must not automatically analyze");
  assert.equal(await selection(), "stage:B2");
  assert.deepEqual(await pathStages(), pathBefore);
  assert.match(await detail(), /8～10 V · 用户给定 · 可试算/);
  assert.deepEqual(store.load(file).runs, final.runs);
  await evaluate(`$("analysis-mode").value = "automatic"; $("analysis-mode").dispatchEvent(new Event("input"));`);
  assert.equal(await wireIs("stage:D5", outputId("D5"), "waiting"), true);
  assert.equal(await wireIs(outputId("D5"), "stage:B2", "waiting"), true,
    "The given local input does not light a wire that would imply the D5 result was computed or adopted");
  assert.match(await nodeText("stage:B2"), /条件齐备 · 待分析/);
  assert.match(await evaluate('$("calculation-route-summary").textContent'), /卡点待本轮分析确认/,
    "Do not say there are no blockers before the edited input has been checked");
  assert.equal(await evaluate('$("calculation-route-blockers").hidden'), true,
    "A skipped physical filter must not appear as this target's first blocker");
  await explicit();
  assert.equal(engineLaunches(), 3);
  const localRun = store.load(file).runs.at(-1);
  assert.ok(localRun.results.B2[0], JSON.stringify(localRun.results._issues));
  assert.equal(localRun.results.B2[0].tp_id, "TP2");
  assert.match(localRun.results.B2[0].assumptions.join(" "), /用户给定/);
  assert.equal(localRun.results._supply_graph.inputs.B2.status, "external");
  assert.deepEqual(localRun.extraction.external_inputs.map(item => item.block_id).sort(), ["B1", "B2"]);
  assert.match(await evaluate('$("assessment-delivery").textContent'), /局部输入.*输入 EMI 滤波、D5 辅助供电仍未评估/);
  const report = fs.readFileSync(await evaluate("WorkflowUI.state.delivery.path"), "utf8");
  assert.match(report, /局部分析的输入范围[\s\S]*未评估的前级：输入 EMI 滤波、D5 辅助供电/);
  await clickNode("stage:B2");
  await fields({ "routeVoltage.max": "90" });
  await evaluate(`$("previous-round").value = ${JSON.stringify(final.runs[0].id)}; $("previous-round").onchange()`);
  assert.equal(await evaluate(`$("schematic-and-route").classList.contains("route-below") &&
    $("schematic-and-route").classList.contains("route-compare") && !$("comparison-pane").classList.contains("hidden") &&
    $("comparison-canvas").getBoundingClientRect().width > 0 && $("overlay-canvas").getBoundingClientRect().width > 0`), true);
  assert.match(await evaluate('$("calculation-route-summary").textContent'), /两轮只读/);
  assert.deepEqual(await inputs(), []);
  await clickNode("stage:B2");
  assert.match(await detail(), /旧轮：等待前级.*新轮：已有试算结果.*该模块单独给定：8～10 V/);
  assert.doesNotMatch(await detail(), /90 V|～90/);
  assert.equal(await evaluate(`overlay.selectedLocation?.bbox?.[0]`), 330);
  const highlighted = await evaluate(`["comparison-canvas", "overlay-canvas"].map(id => {
    const canvas = $(id), unit = 1 / overlay.scale;
    const x = Math.max(4 * unit, 330 - 7 * unit);
    const [r, g, b] = canvas.getContext("2d").getImageData(Math.round(x), 244, 1, 1).data;
    return b > 130 && r < 100 && g < 140;
  })`);
  assert.deepEqual(highlighted, [true, true], "Locate the same input endpoint on both recorded drawings");
  await evaluate(`$("previous-round").value = ""; $("previous-round").onchange()`);
  assert.equal(await evaluate(`document.querySelector('[data-analysis-field="routeVoltage.max"]').value`), "90");
  await fields({ "routeVoltage.min": "", "routeVoltage.max": "", "routeVoltage.reference": "" });
  await save();
  assert.equal(engineLaunches(), 3);
  assert.equal(store.load(file).inputChoices.B2, undefined);
  assert.deepEqual(store.load(file).runs.at(-1), localRun);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  assert.deepEqual(fs.readdirSync(path.join(root, "copilot_inbox")).filter(name => name.endsWith(".request.json")), []);
  await evaluate(`$("current-round").value = ${JSON.stringify(historical.id)}; $("current-round").onchange()`);
  await clickNode("stage:B2");
  assert.match(await evaluate('$("calculation-route-summary").textContent'), /历史只读/);
  assert.deepEqual(await inputs(), []);
  await close();
  console.log("CALCULATION_ROUTE_OK");
};

module.exports.verifyIdealPass = async function verifyIdealPass(win, root, engineLaunches) {
  const evaluate = async code => {
    try { return await win.webContents.executeJavaScript(code); }
    catch (error) { throw new Error(`Ideal filter UI: ${code}`, { cause: error }); }
  };
  const dir = path.join(root, "library", "ba1322460014");
  fs.mkdirSync(path.join(dir, "sources"), { recursive: true });
  const sources = ["S1", "S2"].map(id => ({ id, name: id, file: `sources\\${id}.png`, width: 640, height: 320 }));
  const img = nativeImage.createFromBitmap(Buffer.alloc(640 * 320 * 4, 255), { width: 640, height: 320 }).toPNG();
  for (const source of sources) fs.writeFileSync(path.join(dir, source.file), img);
  const proof = { kind: "project", verified: true, reference: "Fixture conditions" };
  const anchor = (kind, net, pin, x, y) => ({ kind, net, pin, bbox: [x, y, 20, 10] });
  const stage = (id, name, topology, input, output, outputPin, y) => ({
    id, name, topology, input_net: input, output_net: output, source_id: "S1", status: "unsupported_topology",
    anchors: [anchor("input", input, "IN", 90, y), anchor("output", output, outputPin, 170, y)],
  });
  const connection = (from, to, net) => {
    const endpoint = { source_id: "S1", net, reference_net: "FIXTURE_RETURN" };
    return { from, to, status: "observed", evidence: "Located positive and return paths",
      from_anchor: endpoint, to_anchor: endpoint };
  };
  const model = { schema_version: 2, source_image: "ideal-fixture", sources, connections: [], blocks: [
    { id: "LDO", name: "Supported fixture", topology: "ldo_fixed", source_id: "S1", input_net: "VBAT_FILT", output_net: "OUT_LDO",
      components: [{ ref: "U1", role: "regulator", part: "FIXTURE-LDO", bbox: [320, 38, 20, 18],
        parameters: { vout_nom: 5, acc_total: 0.01, dropout_max_v: 0.2 },
        parameter_sources: { vout_nom: proof, acc_total: proof, dropout_max_v: proof } }],
      test_points: [{ id: "TP1", net: "OUT_LDO", bbox: [400, 40, 10, 10] }] },
  ], external_inputs: [], inventory: [{ ref: "U2", part: "FIXTURE-DC", source_id: "S1", bbox: [120, 171, 40, 35] }],
    recognition: { status: "accepted", power_evidence_version: 1, power_checks: [
      { stage_id: "EMI", source_id: "S1", output: { status: "confirmed", reference: { pin: "Filter paired return" } } },
      { stage_id: "DC", source_id: "S1", component_ref: "U2",
        input: { status: "confirmed", reference: { pin: "U2 3 −VIN" } },
        input_limit: { status: "confirmed", kind: "operating_input_voltage", min_v: 14, max_v: 160, unit: "V",
          source: { reference: "Fixture BOM item 48" } } },
    ] },
    power_entries: [{ id: "supply", ref: "J1", source_id: "S1", pin: "1", return_pin: "2", net: "VBAT_IN", reference_net: "GND",
      bbox: [22, 38, 20, 16], evidence: "Fixture inlet to filter", target_ids: ["EMI", "SW"] }],
    drawing_structure: { stages: [
      stage("EMI", "D1＋EMI 滤波", "input_protection_filter", "VBAT_IN", "VBAT_FILT", "OUT", 40),
      stage("SW", "D17 开关", "discrete_gate_switch", "VBAT_IN", "J11", "J11 1", 100),
      stage("DC", "未建模隔离模块", "isolated_dc_dc", "VBAT_FILT", "+5VDC", "OUT", 180),
      stage("L4", "L4 输出滤波", "output_emi_filter", "+5VDC", "J2", "J2 1", 230),
    ], connections: [connection("EMI", "LDO", "VBAT_FILT"),
      { ...connection("EMI", "DC", "VBAT_FILT"), return_evidence: "Fixture shared return traced to U2 3 −VIN" },
      connection("DC", "L4", "+5VDC")] },
  };
  const file = path.join(dir, "extraction.json"), original = JSON.stringify(model);
  fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ type: "joint", sources }));
  const store = new WorkspaceStore(root);
  const prepared = store.save(file, 0, [], { powerEntries: { supply: { min_v: 10, max_v: 20, reference: proof.reference } },
    conditions: { temperature: { values: { tempMin: 5, tempMax: 50 }, source: proof } } });
  assert.throws(() => store.save(file, prepared.revision, [], { idealPassThrough: { id: "SW", enabled: true } }), /证据/);
  await evaluate(`$("analysis-mode").value = "automatic"; loadJson(${JSON.stringify(file)})`);
  await evaluate('$("btn-calculation-route").onclick()');
  const node = id => evaluate(`Array.from($("calculation-route-graph").querySelectorAll("[data-route-node]"))
    .find(button => button.dataset.routeNode === ${JSON.stringify(id)}).click()`);
  const output = id => node(JSON.stringify(["output", id]));
  const detail = () => evaluate('$("calculation-route-detail").textContent');
  const toggle = () => evaluate(`(() => {
    const check = document.querySelector("[data-ideal-pass]"); check.checked = true; return check.onchange();
  })()`);
  const analyze = () => evaluate('$("calculation-route-analyze").onclick()');
  await node("stage:SW");
  assert.equal(await evaluate('Boolean(document.querySelector("[data-ideal-pass]"))'), false);
  await output("L4");
  assert.equal(await evaluate('document.querySelector("[data-ideal-pass]").checked'), false);
  await toggle();
  assert.match(await detail(), /等待可用输入/);
  await output("EMI");
  assert.equal(await evaluate('document.querySelector("[data-ideal-pass]").checked'), false);
  assert.match(await detail(), /正向导通/);
  await toggle();
  assert.match(await detail(), /理想直通 · 待分析/);
  assert.equal(engineLaunches(), 0);
  assert.deepEqual(store.load(file).idealPassThrough, { L4: true, EMI: true });
  assert.equal(store.load(file).runs.length, 0);
  await analyze();
  assert.equal(engineLaunches(), 1);
  const first = store.load(file).runs[0];
  assert.deepEqual([first.results._ideal_outputs.EMI.min_v, first.results._ideal_outputs.EMI.max_v], [10, 20]);
  assert.equal(first.results._ideal_outputs.L4, undefined);
  assert.match(first.results.LDO[0].assumptions.join(" "), /理想直通试算：D1＋EMI/);
  assert.equal(first.results.LDO[0].quality, "reference");
  assert.match(await detail(), /10～20 V · 理想直通试算/);
  await node("stage:DC");
  assert.match(await detail(), /输入端已确认.*U2 3 −VIN.*工作输入 14～160 V.*10 V 低于下限 14 V.*软件暂不能/);
  await evaluate(`WorkflowUI.openComponent(overlay.components.find(component => component.ref === "U2"))`);
  assert.match(await evaluate('$("component-fields").textContent'), /10 V 低于下限 14 V.*供电与回流已核对.*输出未评估/);
  assert.doesNotMatch(await evaluate('$("component-fields").textContent'), /未关联供电支路/);
  await evaluate('$("component-close").click()');
  const report = fs.readFileSync(await evaluate("WorkflowUI.state.delivery.path"), "utf8");
  assert.match(report, /理想直通试算（仅稳态，不作为正式 WCCA 结论）[\s\S]*VBAT_FILT.*10～20 V/);
  assert.doesNotMatch(report, /VBAT_FILT 支路.*前级缺计算模型/);
  assert.match(report, /未建模隔离模块.*试算输入超出器件工作范围.*10 V 低于下限 14 V/);
  const setVoltage = (minimum, maximum) => evaluate(`(() => {
    const panel = $("calculation-route-detail");
    panel.querySelector(".calculation-route-local").open = true;
    for (const [key, value] of [["routeVoltage.min", ${JSON.stringify(minimum)}], ["routeVoltage.max", ${JSON.stringify(maximum)}]]) {
      const field = panel.querySelector('[data-analysis-field="' + key + '"]');
      field.value = value; field.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return panel.querySelector("form").onsubmit(new Event("submit", { cancelable: true }));
  })()`);
  await setVoltage("16", "20");
  assert.equal(engineLaunches(), 1);
  assert.match(await detail(), /试算输入 16～20 V 在器件工作输入 14～160 V内.*不代表输出已评估/);
  assert.match(await detail(), /只填这个位置：IN .*对 U2 3 −VIN/);
  assert.deepEqual(store.load(file).runs[0], first);
  await setVoltage("", "");
  assert.match(await detail(), /尚无可用的输入范围/);
  assert.doesNotMatch(await detail(), /10 V 低于下限 14 V/, "Unrecalculated upstream voltages cannot drive a current diagnostic");
  assert.equal(engineLaunches(), 1);
  await node("stage:L4");
  await setVoltage("4.9", "5.1");
  assert.equal(engineLaunches(), 1);
  await analyze();
  const both = store.load(file).runs.at(-1);
  assert.equal(engineLaunches(), 2);
  assert.deepEqual([both.results._ideal_outputs.L4.min_v, both.results._ideal_outputs.L4.max_v], [4.9, 5.1]);
  await evaluate('$("analysis-mode").value = "strict"; $("analysis-mode").dispatchEvent(new Event("input"));');
  await output("EMI");
  assert.match(await detail(), /正式分析不采用该选项/);
  await analyze();
  assert.equal(engineLaunches(), 3);
  const final = store.load(file);
  assert.equal(final.check.results._ideal_outputs, undefined);
  assert.deepEqual(final.check.results.LDO, []);
  assert.deepEqual(final.runs[0], first);
  await evaluate(`$("previous-round").value = ${JSON.stringify(both.id)}; $("previous-round").onchange()`);
  assert.match(await evaluate('$("comparison-summary-content").textContent'), /理想直通试算.*VBAT_FILT：10～20 V（试算） → 无试算结果/);
  await output("EMI");
  assert.match(await detail(), /旧轮：10～20 V · 理想直通试算.*新轮：输出范围未确定/);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  console.log("IDEAL_PASS_OK");
};
