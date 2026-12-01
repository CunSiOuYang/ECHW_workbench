const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { dialog, nativeImage } = require("electron");
const { execFileSync, execFile } = require("node:child_process");
const { makePdf } = require("./preview-switching.cjs");

module.exports = async function verifyAutomaticAssessment(win, root, engineLaunches) {
  const strict = process.argv.includes("--strict-automatic");
  const noSupported = process.argv.includes("--no-supported-auto");
  const evaluate = source => win.webContents.executeJavaScript(source);
  const records = () => evaluate("ComponentWorkspace.assessmentSnapshots(WorkflowUI.state.workspace).length");
  const click = action => evaluate(`document.querySelector('[data-workflow-action="${action}"]').onclick()`);
  const inbox = path.join(root, "copilot_inbox");
  const progressText = kind => evaluate(`(() => {
    const row = document.getElementById("workbench-${kind}-progress");
    return row?.getClientRects().length ? row.textContent : "";
  })()`);
  const screen = () => evaluate(`(() => {
    const visible = element => element.getClientRects().length && !element.closest("details:not([open])");
    const primary = document.querySelectorAll(".input-card button, #condition-overview button");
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
  const bomFile = path.join(root, "synthetic-bom.pdf");
  const regulatorPart = "MIC5209-5.0";
  const unknownPart = "UNIDENTIFIED-FIX42";
  const stockCode = "FIXTURE-STOCK-100";
  const image = nativeImage.createFromBitmap(Buffer.alloc(480 * 240 * 4, 255), { width: 480, height: 240 }).toPNG();
  const drawing = strict ? makePdf([[1080, 684], [1080, 690]], [
    [[20, 650, "U1"]], [[20, 650, "U8"]],
  ]) : image;
  const bomDocument = strict ? makePdf([[640, 400]], [[
    [20, 360, "Qty"], [90, 360, "Part Number"], [240, 360, "Manufacturer Part Number"], [420, 360, "Part Reference"],
    [20, 340, "1"], [90, 340, stockCode], [240, 340, regulatorPart], [420, 340, "U1"],
  ]]) : null;
  fs.writeFileSync(sourceFile, drawing);
  const previousDialog = dialog.showOpenDialog;
  try {
    dialog.showOpenDialog = async options => {
      assert.deepEqual(options.filters[0].extensions, ["png", "jpg", "jpeg", "bmp", "pdf"]);
      return { canceled: false, filePaths: [sourceFile] };
    };
    await evaluate('document.getElementById("btn-import-schematic").onclick()');
  } finally { dialog.showOpenDialog = previousDialog; }
  if (strict) {
    await until(() => evaluate('pdfState.pages.length === 2 && pdfState.pages.some(page => page.thumbnail)'));
    assert.equal(await evaluate('pdfState.pages.some(page => page.hiSaved)'), false);
    await evaluate('document.getElementById("pdf-close").click()');
    assert.deepEqual(await screen(), { step: "import", primary: ["btn-choose-pdf-pages"], advanced: [] });
    await evaluate('document.getElementById("btn-choose-pdf-pages").click()');
    await evaluate('document.getElementById("pdf-confirm").onclick()');
    const timings = await evaluate('document.getElementById("log").textContent');
    assert.match(timings, /\[耗时\] PDF 首张缩略图：\d+ ms/);
    assert.match(timings, /\[耗时\] PDF 选中页高清准备：\d+ ms（新渲染 2 页，复用 0 页）/);
    fs.writeFileSync(bomFile, bomDocument);
    try {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [bomFile] });
      await evaluate('document.getElementById("btn-add-bom").onclick()');
    } finally { dialog.showOpenDialog = previousDialog; }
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
  if (strict) {
    assert.deepEqual(request.sources.map(source => [source.purpose, source.pdf.page_no]), [["circuit", 1], ["circuit", 2], ["bom", 1]]);
    const [sheet1, sheet2, bom] = request.local_pdf.pages;
    assert.deepEqual([sheet1.refs, sheet2.refs], [["U1"], ["U8"]]);
    assert.equal(bom.source_id, request.sources[2].id);
    assert.notEqual(bom.doc_fp, sheet1.doc_fp, "Circuit page 1 and BOM page 1 belong to different documents");
    const [{ row_y, ...row }] = bom.rows;
    assert.deepEqual(row, { refs: ["U1"], quantity: 1, listed_part: stockCode, manufacturer_part: regulatorPart });
    assert.ok(row_y > 0 && row_y < 1);
  }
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
  if (strict) command(monitor, request.fingerprint, "Progress", ["-ClaimId", claim.claim_id, "-Stage", "linking_bom"]);
  command(monitor, request.fingerprint, "Progress", ["-ClaimId", claim.claim_id, "-Stage", "publishing"]);
  await until(async () => /正在保存 BOM 与识别模型/.test(await progressText("recognition")));
  const directory = path.join(root, "copilot_outbox", request.fingerprint);
  const manifest = request.sources && JSON.parse(fs.readFileSync(path.join(directory, "task.json"), "utf8"));
  const bomSource = manifest?.sources.find(source => source.purpose === "bom");
  const bomFilePath = path.join(directory, "bom.json");
  const publishedBom = strict ? JSON.stringify({ schema_version: 1, rows: [{
    id: "fixture-bom-u1", refs: ["U1"], part_number: stockCode, manufacturer_part: regulatorPart, manufacturer: "Microchip",
    quantity: 1, source: { source_id: bomSource.id, page_no: bomSource.pdf.page_no, reference: "Synthetic BOM page 1" },
  }] }) : null;
  const manual = { kind: "manual", verified: true, reference: "Synthetic fixture known specification" };
  const refs = ["U1", "U8", "U9", "U4", ...(strict ? ["U10", "U11"] : [])];
  const blocks = refs.map((ref, index) => ({
    id: "B" + (index + 1), name: ref + " synthetic supply", source_id: manifest?.sources[index === 0 ? 0 : 1].id || "",
    topology: "ldo_fixed", input_net: ["U8", "U9"].includes(ref) ? "VIN" + index : "12V", output_net: "OUT" + index,
    ...(["U1", "U8"].includes(ref) ? { load_current_a: ref === "U8" ? 2 : 0.02, parameter_sources: {
      load_current_a: { ...manual, values: { load: ref === "U8" ? 2 : 0.02 } } } } : {}),
    components: [{ ref, role: "regulator", part: ref === "U9" ? unknownPart : strict && ref === "U1" ? "" : regulatorPart,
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
    ...(manifest ? { sources: manifest.sources } : {}), blocks: noSupported ? [] : blocks, connections: [],
    ...(noSupported ? { inventory: [{ ref: "U1", part: regulatorPart, source_id: manifest.sources[0].id, bbox: [30, 30, 15, 10] }] } : {}) };
  if (noSupported) {
    const source_id = manifest.sources[0].id;
    const region_id = `${source_id}.overview`;
    const stage = (id, name, input_net, output_net, x) => ({
      id, name, source_id, topology: "unmodeled_fixture", input_net, output_net,
      anchors: [
        { kind: "input", region_id, pin: "IN", net: input_net, bbox: [x, 30, 5, 5] },
        { kind: "output", region_id, pin: "OUT", net: output_net, bbox: [x + 25, 30, 5, 5] },
      ],
    });
    const filter = stage("EMI", "输入 EMI 滤波", "VBAT_IN", "VBAT_FILT", 45);
    const converter = stage("U1_DCDC", "U1 封装 DC/DC", "VBAT_FILT", "+5V", 100);
    const connector = { ref: "J1", source_id, region_id, bbox: [20, 28, 12, 14],
      drawing_kind: "connector", functional_areas: ["input_power"] };
    extraction.inventory.push(connector);
    extraction.observed_stages = [filter, converter];
    extraction.observed_connections = [{ kind: "net_name", status: "confirmed", evidence: "Fixture wire from filter output to converter",
      return_evidence: "Fixture common return from filter to converter",
      from: { ...filter.anchors[1], source_id, block_id: filter.id },
      to: { ...converter.anchors[0], source_id, block_id: converter.id } }];
    extraction.power_entries = [{ ...connector, pin: "1", return_pin: "2", net: "VBAT_IN", reference_net: "GND_IN",
      evidence: "Fixture J1 supply and return pins traced to the filter input", target_ids: [filter.id] }];
  } else if (strict) {
    const values = { nominal: 12, tolerance: 0.1 };
    const reference = "Synthetic schematic supply requirement";
    extraction.external_inputs = blocks.filter(block => block.id !== "B4").map(block => ({
      block_id: block.id, ...values, reference, source: { kind: "schematic", verified: true, reference, values },
    }));
    const source_id = blocks[3].source_id;
    const connector = { ref: "J1", source_id, region_id: `${source_id}.overview`, bbox: [55, 30, 12, 14],
      drawing_kind: "connector", functional_areas: ["input_power"] };
    extraction.inventory = [connector];
    extraction.power_entries = [{ ...connector, pin: "1", return_pin: "2", net: blocks[3].input_net, reference_net: "GND_IN",
      evidence: "Fixture J1 is wired directly to B4", target_ids: ["B4"] }];
  }
  const file = path.join(directory, "extraction.json");
  assert.equal(claim.recognition_version, 2);
  const expectedRegions = request.recognition.pages.flatMap(page => page.regions);
  for (const region of expectedRegions) assert.ok(fs.existsSync(path.join(claim.archive_dir, region.image)));
  if (strict) assert.ok(expectedRegions.some(region => region.kind === "tile"));
  for (const block of extraction.blocks) {
    const region = (block.source_id || "single") + ".overview";
    block.anchors = [
      { kind: "input", region_id: region, pin: "IN", net: block.input_net, bbox: [10, 10, 10, 10] },
      { kind: "output", region_id: region, pin: "OUT", net: block.output_net, bbox: [20, 20, 10, 10] },
    ];
  }
  extraction.power_checks = [...extraction.blocks, ...(extraction.observed_stages || [])].map(stage => ({
    stage_id: stage.id, source_id: stage.source_id || "single",
    input: { status: "confirmed", reference: { pin: "INPUT RETURN", bbox: [25, 45, 6, 6], region_id: stage.anchors[0].region_id },
      evidence: "Synthetic identified input return" },
    output: { status: "confirmed", reference: { pin: "OUTPUT RETURN", bbox: [40, 45, 6, 6], region_id: stage.anchors[1].region_id },
      evidence: "Synthetic identified output return" },
    control: { status: "not_applicable" }, input_limit: { status: "not_provided" },
  }));
  const submit = async (round, regions, model) => {
    const output = path.join(claim.candidate_dir, `candidate-${round}.json`);
    fs.writeFileSync(`${output}.tmp`, JSON.stringify({
      session_id: claim.session_id, request_id: claim.request_id, dispatch_id: claim.dispatch_id, claim_id: claim.claim_id,
      round, coverage: regions.map(region => ({ region_id: region.id, status: "readable" })), extraction: model,
      ...(round === 1 && publishedBom ? { bom: JSON.parse(publishedBom) } : {}),
    }));
    fs.renameSync(`${output}.tmp`, output);
    const args = ["-NoProfile", "-NonInteractive",
      "-File", path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", "SubmitDrawing", "-DataRoot", root,
      "-SessionId", claim.session_id, "-RequestId", claim.request_id, "-DispatchId", claim.dispatch_id,
      "-ClaimId", claim.claim_id, "-Round", String(round)];
    const stdout = await new Promise((resolve, reject) => execFile("powershell.exe", args,
      { encoding: "utf8", timeout: 22000 }, (error, output) => error ? reject(new Error(output, { cause: error })) : resolve(output)));
    return JSON.parse(stdout);
  };
  const first = await submit(1, expectedRegions, extraction);
  if (noSupported) {
    assert.equal(first.result, "REVIEW_REQUIRED");
    assert.equal(fs.existsSync(file), false, "The first empty result must not start calculation");
    assert.ok(first.regions.length > 0 && first.regions.every(region =>
      region.source_id !== bomSource.id && fs.existsSync(path.join(directory, region.image))));
    const reviewed = await submit(2, first.regions, { blocks: [], connections: [] });
    assert.equal(reviewed.result, "DRAWING_ACCEPTED");
    assert.equal(reviewed.recognition_status, "unconfirmed");
    await until(() => evaluate('document.querySelector("#condition-overview strong")?.textContent === "待开始分析"'));
    assert.equal(engineLaunches(), 0, "Even an unsupported recognition must not run numerical preflight");
    assert.equal(await records(), 0);
    assert.match(await evaluate('document.querySelector("[data-project-supply-notice]").textContent'), /输入 EMI 滤波 缺计算模型.*不要求补.*入口电压/);
    assert.equal(await evaluate('Boolean(document.querySelector("[data-blocking-conditions]"))'), false);
    assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), false);
    await click("automatic");
    await until(() => evaluate('WorkflowUI.state.automatic?.phase === "delivered"'));
    assert.equal((await screen()).step, "result");
    assert.match(await evaluate('document.getElementById("condition-overview").textContent'), /未识别到受支持的电源模块/);
    const summary = await evaluate('document.querySelector("#assessment-delivery").textContent');
    assert.match(summary, /电压结果 0 个.*未评估 2 项/);
    assert.match(summary, /前级缺计算模型.*图上入口 J1/);
    assert.equal(await evaluate('document.getElementById("workbench-error").hidden'), true);
    const workspace = JSON.parse(fs.readFileSync(path.join(directory, "workspace.json"), "utf8"));
    assert.equal(workspace.baseline.inventory[0].ref, "U1");
    assert.equal(workspace.runs.length, 0);
    assert.equal(workspace.check.results._analysis_status, "unavailable");
    assert.equal(workspace.enrichment?.job, undefined);
    const deliveredPath = await evaluate("WorkflowUI.state.delivery.path");
    assert.match(fs.readFileSync(deliveredPath, "utf8"),
      /未识别到受支持的电源模块/);
    assert.equal(await evaluate('Boolean(document.querySelector("[data-project-condition-result]"))'), false);
    await evaluate('document.querySelector("#assessment-delivery .assessment-location").onclick()');
    assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), false, "A model gap links to the drawing, not to an input form");
    assert.equal(await evaluate('overlay.selectedLocation.moduleFocus.label'), "输入 EMI 滤波");
    assert.equal(await evaluate('overlay.sourceId'), manifest.sources[0].id);
    assert.equal(engineLaunches(), 1, "Location and inspection do not calculate again");
    assert.equal(await records(), 1);
    await evaluate(`(() => {
      const mode = document.getElementById("analysis-mode");
      mode.value = "exploratory";
      mode.dispatchEvent(new Event("input"));
      return document.getElementById("btn-reanalyze").onclick();
    })()`);
    assert.equal(await evaluate("WorkflowUI.state.workspace.runs.length"), 0);
    assert.equal(await evaluate("WorkflowUI.state.workspace.check.extraction.external_inputs.length"), 0,
      "The entered supply must not be copied through the unmodeled input filter");
    assert.match(await evaluate('document.querySelector("#assessment-delivery").textContent'), /图上入口 J1.*仍没有可用模型/);
    assert.equal(await evaluate("ComponentWorkspace.assessmentSnapshots(WorkflowUI.state.workspace).length"), 2);
    await evaluate(`(() => {
      const select = document.getElementById("previous-round");
      select.value = ${JSON.stringify(workspace.check.id)};
      select.onchange();
    })()`);
    assert.equal(await evaluate('document.getElementById("previous-round").disabled'), false,
      "Two diagnostic records must be comparable without any numbered voltage round");
    const comparison = await evaluate('document.getElementById("comparison-summary").textContent');
    assert.match(comparison, /1 项输入变化.*两次均未算出电压/);
    console.log("NO_SUPPORTED_MODULE_ASSESSMENT_OK");
    return;
  }
  assert.equal(first.result, "DRAWING_ACCEPTED");
  assert.equal(first.recognition_status, "accepted");
  const savedExtraction = fs.readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(savedExtraction).blocks.map(block => block.id), blocks.map(block => block.id));
  await until(() => evaluate('WorkflowUI.state.workspace?.enrichment?.job?.status === "queued"'));
  assert.equal(engineLaunches(), 0, "Planning the first lookup must not launch numerical Python");
  assert.equal(await records(), 0);
  assert.equal(await progressText("recognition"), "");
  assert.deepEqual(await screen(), { step: "analysis", primary: ["skip"], advanced: [] },
    "The first query starts automatically and is optional");
  if (!strict) {
    assert.match(await evaluate('document.querySelector(".workbench-condition-summary").textContent'), /0～50 °C（试算）.*12 V ±5%/);
    assert.doesNotMatch(await evaluate('document.querySelector(".workbench-condition-summary").textContent'), /实际负载待补/,
      "Do not announce unverified load requirements before any analysis");
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.conditions'), {});
    assert.deepEqual(await evaluate('WorkflowUI.state.workspace.inputChoices'), {});
    assert.equal(await evaluate('document.getElementById("analysis-conditions-dialog").open'), false);
    await evaluate('document.getElementById("btn-module-conditions").onclick()');
    assert.equal(await evaluate('document.querySelector("[data-analysis-field=tempMin]").value'), "");
    assert.match(await evaluate('document.querySelector("[data-analysis-field=tempMin]").placeholder'), /试算/);
    await evaluate('document.getElementById("analysis-conditions-close").click()');
    await evaluate('WorkflowUI.openModule("B3")');
    assert.equal(await evaluate('Boolean(document.querySelector("[data-analysis-conditions]"))'), false,
      "Don't ask for a module's load or unknown upstream voltage before it has been evaluated");
    await evaluate('document.getElementById("module-diagnostic-close").click()');
  }
  assert.equal(await evaluate("WorkflowUI.state.workspace.loadChoices.B2?.value || WorkflowUI.state.workspace.baseline.blocks[1].load_current_a"), 2);
  const id = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  const lookup = JSON.parse(fs.readFileSync(path.join(inbox, id + ".request.json"), "utf8"));
  assert.deepEqual(lookup.scope, { preparation: true });
  if (strict) {
    assert.deepEqual(await evaluate("WorkflowUI.state.workspace.bom.rows[0].source"),
      { source_id: bomSource.id, page_no: 1, reference: "Synthetic BOM page 1" });
    const query = lookup.groups.find(group => group.refs.includes("U1"));
    assert.equal(query.part, regulatorPart, "Use the bound manufacturer part from the BOM for otherwise unnamed U1");
    assert.ok(query.search_terms.includes(regulatorPart));
    assert.ok(!query.search_terms.some(term => term.includes(stockCode)), "Do not search for a private stock code");
  }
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
    groups: lookup.groups.map(group => group.part === unknownPart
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
  await until(() => evaluate('document.querySelector("#condition-overview strong")?.textContent === "待开始分析"'));
  assert.equal(engineLaunches(), 0, "Lookup completion must not run numerical Python");
  assert.equal(await records(), 0);
  assert.equal(fs.existsSync(path.join(directory, "reports")), false);
  assert.equal(await evaluate("WorkflowUI.state.workspace.enrichment.job.id"), id);
  if (!strict) {
    const privatePdf = path.join(root, "private-specification.pdf");
    fs.writeFileSync(privatePdf, makePdf([[830, 240]], [[
      [20, 190, `Part number: ${unknownPart}`],
      [20, 165, "Rated output current: 120 mA"],
      [20, 140, "Guaranteed nominal output voltage: 5 V; TA: 0 to 75 C; VIN: 6 to 26 V"],
      [20, 115, "Typical maximum dropout voltage: 130 mV"],
    ]]));
    await evaluate('WorkflowUI.openComponent({ref:"U9", blockId:"B3"})');
    await evaluate('document.querySelector("[data-local-datasheet-device]").onclick()');
    try {
      dialog.showOpenDialog = async (_owner, options) => {
        assert.deepEqual(options.filters[0].extensions, ["pdf"]);
        return { canceled: false, filePaths: [privatePdf] };
      };
      await evaluate('document.getElementById("local-datasheet-attach").onclick()');
    } finally { dialog.showOpenDialog = previousDialog; }
    const readFields = () => evaluate(`ComponentWorkspace.calculationProperties(WorkflowUI.state.workspace, WorkflowUI.state.panelId)
      .filter(field => ["iout_max_a", "vout_nom", "dropout_max_v"].includes(field.key)).map(field=>[field.key,field.value])`);
    assert.match(await evaluate('document.getElementById("local-datasheet-rows").textContent'), /第 1 页.*Rated output current: 120 mA/);
    assert.ok((await readFields()).every(([, value]) => value === null), "Attaching a PDF does not adopt its values");
    assert.equal(engineLaunches(), 0);
    assert.equal(await records(), 0);
    await evaluate(`(() => {
      const inputs = [...document.querySelectorAll("#local-datasheet-rows input[type=checkbox]")];
      if (inputs.length !== 3 || !inputs[2].disabled) throw new Error("A typical result must not be selectable");
      for (const input of inputs.filter(input => !input.disabled)) input.click();
      return document.getElementById("local-datasheet-adopt").onclick();
    })()`);
    assert.deepEqual(Object.fromEntries(await readFields()), { iout_max_a: 0.12, vout_nom: 5, dropout_max_v: null });
    assert.equal(engineLaunches(), 0, "Batch adoption must not invoke numerical analysis");
    assert.equal(await records(), 0);
    await evaluate('document.getElementById("local-datasheet-dialog").close(); document.getElementById("component-close").onclick()');
  }
  await click("automatic");
  if (strict) {
    await until(() => evaluate('WorkflowUI.state.automatic?.phase === "needs-input"'));
    assert.equal(engineLaunches(), 1, "A user can start strict analysis with incomplete actual conditions");
    assert.equal(await records(), 0, "An active preview must not enter history");
    await click("conditions");
    assert.match(await evaluate('document.querySelector("[data-analysis-apply]").textContent'), /保存并继续/);
    const entryId = await evaluate("WorkflowUI.state.workspace.baseline.power_entries[0].id");
    const power = `power.${entryId}`;
    assert.deepEqual(await evaluate('[...document.querySelectorAll("#analysis-conditions-form [data-analysis-field]")].map(el => el.dataset.analysisField).sort()'),
      [`${power}.max`, `${power}.min`, `${power}.reference`, "tempMax", "tempMin"].sort(),
      "Only the proven missing range and temperature are requested, not wiring, known drawing inputs or untested loads");
    await evaluate(`(() => {
      const data = ${JSON.stringify({ tempMin: "-40", tempMax: "85", [`${power}.min`]: "10.8", [`${power}.max`]: "13.2",
        [`${power}.reference`]: "Fixture project supply range" })};
      for (const [key, value] of Object.entries(data)) {
        const input=document.querySelector('[data-analysis-field="'+key+'"]');input.value=value;input.dispatchEvent(new Event("input"));
      }
      document.querySelector("[data-analysis-apply]").click();
    })()`);
  } else if (await evaluate('WorkflowUI.state.automatic?.phase === "needs-input"')) {
    assert.equal(await records(), 0);
    await click("finish");
    assert.equal(engineLaunches(), 1, "Finishing an unchanged partial preview must not recalculate it");
  }
  await until(() => evaluate('WorkflowUI.state.automatic?.phase === "delivered"'));
  const timings = await evaluate('document.getElementById("log").textContent');
  for (const phase of ["图纸识别", "资料查询"]) {
    assert.match(timings, new RegExp(`\\[耗时\\] ${phase} · 等待接管：\\d+ ms`));
    assert.match(timings, new RegExp(`\\[耗时\\] ${phase} · 处理：\\d+ ms`));
    assert.equal(timings.split(`[耗时] ${phase} · 等待接管：`).length - 1, 1, "Each dispatch is timed only once");
  }
  assert.match(timings, /\[耗时\] Python 检查与计算：\d+ ms（已完成/);
  assert.deepEqual(await screen(), { step: "result", primary: ["report"], advanced: [] });
  assert.equal(await progressText("research"), "", "Finished lookup progress must not carry over to the report");
  assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), true);
  assert.equal(await evaluate('document.getElementById("overlay-inspector").classList.contains("hidden")'), true);
  await evaluate('document.querySelector("#workbench-tools > summary").click()');
  assert.deepEqual((await screen()).advanced, ["analysis-mode", "btn-parameter-research"]);
  await evaluate('document.getElementById("previous-round").closest("details").querySelector("summary").click()');
  assert.equal(await evaluate('document.getElementById("previous-round").disabled'), true);
  assert.equal(await records(), 1, "Only delivery creates an assessment record");
  await evaluate('document.querySelector("#workbench-tools > summary").click()');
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
  assert.equal(fs.readFileSync(file, "utf8"), savedExtraction);
  if (strict) {
    assert.equal(fs.readFileSync(bomFilePath, "utf8"), publishedBom, "Analysis must not rewrite the verified BOM");
    assert.equal(fs.readFileSync(sourceFile, "utf8"), drawing);
    assert.equal(fs.readFileSync(bomFile, "utf8"), bomDocument);
  }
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
    const calculateOnce = () => evaluate('document.getElementById("btn-reanalyze").onclick()');
    const overload = async (...blockIds) => {
      const source = { kind: "manual", verified: true, reference: "Synthetic fixture actual load" };
      const loads = Object.fromEntries(blockIds.map(id => [id, { value: 2, source }]));
      await evaluate(`WorkflowUI.saveChoices(${JSON.stringify({ loads })})`);
      await calculateOnce();
    };
    const visibleRisks = () => evaluate(String.raw`Array.from(document.querySelectorAll("#assessment-delivery [data-assessment-category=risks] .assessment-location"))
      .filter(button => button.getClientRects().length && !button.closest("details:not([open])"))
      .map(button => /· (U\d+)（/.exec(button.textContent)?.[1])`);
    const clickRisk = ref => evaluate(`Array.from(document.querySelectorAll(".assessment-location"))
      .find(button => button.textContent.includes(${JSON.stringify(`· ${ref}（`)})).click()`);
    const openLoadConditions = async () => {
      await evaluate('WorkflowUI.openModule("B2")');
      assert.equal(await evaluate('Boolean(document.querySelector("[data-analysis-conditions]"))'), true,
        "A load risk must lead to the condition editor even when no conditions are missing");
      await evaluate('document.querySelector("[data-analysis-conditions]").onclick()');
    };
    const assertLoadRisk = async (field, status) => {
      const risks = await evaluate(`Array.from(document.querySelectorAll("#analysis-conditions-form [data-analysis-risk]"), input => ({
        field: input.dataset.analysisField, status: input.dataset.analysisRisk,
        focused: document.activeElement === input, visible: Boolean(input.getClientRects().length),
        color: getComputedStyle(input).borderTopColor, note: input.parentElement.textContent,
      }))`);
      assert.equal(risks.length, 1, "Only the load used by this module is a risk field");
      const [{ note, ...state }] = risks;
      assert.deepEqual(state, { field, status, focused: true, visible: true, color: "rgb(220, 38, 38)" });
      assert.match(note, status === "current" ? /本轮风险/ : /上次风险（待重算）/);
      assert.match(note, /实际负载 2 A；器件额定输出 0\.5 A/);
    };
    const overflowSummary = "#assessment-delivery [data-assessment-overflow=risks] > summary";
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

    await openLoadConditions();
    await assertLoadRisk("load.B2", "current");
    await evaluate(`(() => {
      const input = document.querySelector('[data-analysis-field="load.B2"]');
      input.value = "0.02";
      input.dispatchEvent(new Event("input"));
    })()`);
    await assertLoadRisk("load.B2", "stale");
    await evaluate('document.getElementById("analysis-conditions-close").click()');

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
        note: document.getElementById(input.getAttribute("aria-describedby")).textContent,
        color: getComputedStyle(input).borderTopColor };
    })()`), { visible: true, badge: "! 本轮风险", note: "本轮检查：实际负载 2 A；器件额定输出 0.5 A", color: "rgb(220, 38, 38)" });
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
    await evaluate(`(() => {
      const rounds = document.getElementById("current-round");
      rounds.value = WorkflowUI.state.workspace.check.id;
      return rounds.onchange();
    })()`);
    await openLoadConditions();
    const beforeOrdinarySave = engineLaunches();
    await evaluate(`(() => {
      document.querySelector('[data-analysis-load="B2"]').click();
      const shared = document.querySelector('[data-analysis-field="load"]');
      shared.value = "2";
      shared.dispatchEvent(new Event("input"));
      document.querySelector("[data-analysis-apply]").click();
    })()`);
    await until(() => evaluate('!document.getElementById("analysis-conditions-dialog").open'));
    assert.equal(engineLaunches(), beforeOrdinarySave, "A normal save after delivery must not calculate");
    assert.match(await evaluate('document.querySelector("#condition-overview strong").textContent'), /待重算/);
    await calculateOnce();
    await openLoadConditions();
    await assertLoadRisk("load", "current");
    const overloadedCheck = await evaluate("WorkflowUI.state.workspace.check.id");
    const overloadedSnapshot = await evaluate("JSON.stringify(WorkflowUI.state.workspace.check)");
    await evaluate('document.getElementById("analysis-conditions-close").click()');
    const savedCount = () => evaluate("ComponentWorkspace.assessmentSnapshots(WorkflowUI.state.workspace).length");
    const count = await savedCount();
    await calculateOnce();
    assert.equal(await savedCount(), count, "An unchanged one-shot calculation must not duplicate the check");
    await openLoadConditions();
    await evaluate(`(() => {
      const shared = document.querySelector('[data-analysis-field="load"]');
      shared.value = "0.1";
      shared.dispatchEvent(new Event("input"));
      document.querySelector("[data-analysis-recompute]").click();
    })()`);
    await until(async () => await savedCount() === count + 1);
    assert.equal(await savedCount(), count + 1);
    assert.ok(await evaluate("WorkflowUI.state.workspace.check.results._issues.some(issue => issue.block_id === 'B2' && issue.severity !== 'risk')"));
    assert.equal(await evaluate(`JSON.stringify(WorkflowUI.state.workspace.checks.find(check => check.id === ${JSON.stringify(overloadedCheck)}))`), overloadedSnapshot);
    await evaluate(`(() => {
      const previous = document.getElementById("previous-round");
      previous.value = ${JSON.stringify(overloadedCheck)}; previous.onchange();
    })()`);
    assert.equal(await evaluate('document.getElementById("previous-round").disabled'), false);
    assert.equal(await evaluate('document.getElementById("comparison-pane").classList.contains("hidden")'), false);
    const comparison = await evaluate('document.getElementById("comparison-summary").textContent');
    assert.match(comparison, /共用负载：2 A → 0.1 A/);
    assert.match(comparison, /本次未再报告的风险.*负载电流超出/);
    assert.match(comparison, /本次报告的未评估/);
    assert.match(comparison, /两次均未算出电压/);
    console.log("AUTOMATIC_ASSESSMENT_OK"); return;
  }
  const launches = engineLaunches();
  const savedRuns = await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)");
  const savedId = await evaluate("ComponentWorkspace.latestAssessmentSnapshot(WorkflowUI.state.workspace).id");
  const workspaceFile = path.join(directory, "workspace.json");
  const savedWorkspace = fs.readFileSync(workspaceFile, "utf8");
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sourceFile] });
    await evaluate('document.getElementById("btn-import-schematic").onclick()');
  } finally { dialog.showOpenDialog = previousDialog; }
  assert.deepEqual(await screen(), { step: "import", primary: ["btn-copilot"], advanced: [] });
  assert.equal(fs.readdirSync(inbox).some(name => name.endsWith(".request.json")), false);
  await evaluate('document.getElementById("btn-copilot").onclick()');
  await until(() => evaluate('WorkflowUI.state.workspace?.enrichment?.job?.status === "complete"'));
  assert.equal(await evaluate("WorkflowUI.state.file"), file, "An explicit cached import reopens the saved extraction");
  assert.equal((await screen()).step, "analysis", "Reusing recognition on import must not jump to old results");
  assert.equal(await evaluate('document.querySelector("#condition-overview strong").textContent'), "待开始分析");
  assert.equal(await evaluate('document.querySelector("[data-workflow-action=automatic]").textContent'), "开始分析");
  assert.equal(await evaluate('document.getElementById("assessment-delivery").classList.contains("hidden")'), true);
  assert.deepEqual(await evaluate("Object.keys(overlay.results)"), [], "No old voltages on the imported drawing until requested");
  assert.equal(await evaluate("WorkflowUI.state.workspace.enrichment.job.id"), id);
  assert.equal(engineLaunches(), launches, "Reopening the cached drawing does not start a second wave or run");
  assert.equal(fs.readdirSync(inbox).some(name => name.endsWith(".request.json")), false);
  assert.equal(await evaluate('document.querySelector("[data-workflow-action=saved-result]").textContent'), "查看上次结果");
  await click("saved-result");
  assert.equal((await screen()).step, "result");
  assert.equal(await evaluate("WorkflowUI.state.currentId"), savedId);
  assert.ok((await evaluate("Object.keys(overlay.results)")).length, "The existing result can still be displayed on demand");
  assert.equal(engineLaunches(), launches);
  assert.equal(fs.readFileSync(workspaceFile, "utf8"), savedWorkspace, "Import and result viewing preserve the archive");
  await evaluate('document.getElementById("btn-parameter-research").onclick()');
  await evaluate('document.getElementById("research-retry").onclick()');
  const failedId = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  assert.notEqual(failedId, id);
  const failedMonitor = await monitorFor(failedId);
  const failedClaim = command(failedMonitor, failedId, "Claim");
  assert.equal(failedClaim.result, "CLAIMED");
  command(failedMonitor, failedId, "Progress", ["-ClaimId", failedClaim.claim_id,
    "-Stage", "error", "-Message", "Synthetic lookup failure"]);
  await until(() => evaluate('document.querySelector("[data-workflow-action=retry]")'));
  assert.match(await evaluate("WorkflowUI.state.backendStatus.message"), /Synthetic lookup failure/);
  assert.equal(await progressText("research"), "", "A paused lookup must not keep showing an active progress line");
  assert.equal(await evaluate('document.getElementById("btn-auto-assess").disabled'), false,
    "A failed lookup must not disable analysis");
  await evaluate('document.getElementById("research-close").click()');
  await click("retry");
  const retryId = await evaluate("WorkflowUI.state.workspace.enrichment.job.id");
  assert.notEqual(retryId, failedId);
  const retry = JSON.parse(fs.readFileSync(path.join(inbox, retryId + ".request.json"), "utf8"));
  assert.doesNotMatch(JSON.stringify(retry.groups), /private-specification|local_pdf|0\.12/);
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
  await until(() => evaluate('WorkflowUI.state.workspace.enrichment.job.status === "complete"'));
  assert.equal(await evaluate('document.getElementById("analysis-mode").value'), "strict",
    "Late lookup results must not restore the old selected analysis mode");
  assert.equal(await evaluate("JSON.stringify(WorkflowUI.state.workspace.runs)"), savedRuns,
    "Failed lookups and unchanged cached estimates must not create spurious numeric rounds");
  assert.equal(engineLaunches(), launches, "Failure, retry, and late successful lookup do not invoke the numerical engine");
  assert.equal(fs.readFileSync(file, "utf8"), savedExtraction);
  console.log("AUTOMATIC_ASSESSMENT_OK");
};
