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
      id: "C1", kind: "connector", evidence: "J1:1 mates with J2:3", status: "pending",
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
  const evaluate = source => win.webContents.executeJavaScript(source);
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
    assert.match(await evaluate('document.getElementById("joint-connections").textContent'), /B4.*IC800\.VIN.*external_inputs/);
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
    await evaluate(`const repaired = JSON.parse(document.getElementById("json-text").value);
      repaired.external_inputs.push({ block_id: "B4", nominal: 6, tolerance: 0.1 });
      document.getElementById("json-text").value = JSON.stringify(repaired, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('document.getElementById("btn-analyze").disabled'), false);
    assert.doesNotMatch(await evaluate('document.getElementById("joint-connections").textContent'), /IC800\.VIN/);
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

    await evaluate(`const data = JSON.parse(document.getElementById("json-text").value);
      data.blocks[0].load_current_a = 0.03;
      document.getElementById("json-text").value = JSON.stringify(data, null, 2);
      document.getElementById("json-text").dispatchEvent(new Event("input"));`);
    assert.equal(await evaluate('Object.keys(overlay.results).length'), 0);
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
    await until(() => evaluate('document.querySelectorAll(".lib-card").length === 3'));
    await evaluate(`Array.from(document.querySelectorAll(".lib-card"))
      .find(card => card.querySelector(".lib-fp").textContent === "${request.fingerprint}")
      .querySelector(".lib-delete").click()`);
    await until(() => !fs.existsSync(archivedDir));
    await until(() => evaluate('document.getElementById("json-text").value === ""'));
    assert.equal(fs.existsSync(a) && fs.existsSync(b), true, "Deleting joint archive preserves imported originals");
    assert.equal(await evaluate('document.getElementById("overlay-sheets").children.length'), 0);
    console.log("JOINT_ANALYSIS_OK");
  } finally {
    dialog.showOpenDialog = originalDialog;
    dialog.showMessageBox = originalMessage;
  }
};

module.exports.makeModel = makeModel;
