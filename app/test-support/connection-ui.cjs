const { app, BrowserWindow, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");
const { PassThrough } = require("node:stream");

process.on("uncaughtException", error => {
  console.error(error);
  finish(1);
});
process.on("unhandledRejection", error => {
  console.error(error);
  finish(1);
});

const root = process.env.WCCA_TEST_DATA;
if (!root) throw new Error("Run this fixture through npm test.");
if (!process.argv.includes("--app-owned-lifecycle") && !process.argv.includes("--parameter-workflow")) process.argv.push("--external-listener");
if (!process.argv.includes("--parameter-workflow")) process.argv.push("--legacy-workflow");
const inbox = path.join(root, "copilot_inbox");
fs.mkdirSync(inbox);
fs.mkdirSync(path.join(root, "library"));
const historyMarker = "HISTORY_FIXTURE_DO_NOT_AUTO_RESTORE";
const historyExtraction = JSON.stringify({
  source_image: historyMarker, vin_nom: null, vin_tol: 0.1,
  blocks: [], analysis_note: historyMarker,
});
const fixtureImage = nativeImage.createFromBitmap(Buffer.alloc(32 * 16 * 4, 255),
  { width: 32, height: 16 }).toPNG();
for (const [folder, fp] of [
  ["copilot_outbox", "111111111111"], ["library", "222222222222"],
]) {
  const dir = path.join(root, folder, fp);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "extraction.json"), historyExtraction);
  fs.writeFileSync(path.join(dir, "wcca.json"), "{}");
  fs.writeFileSync(path.join(dir, "wcca.md"), "# Saved history\n");
  fs.writeFileSync(path.join(dir, "original.png"), fixtureImage);
}
fs.writeFileSync(path.join(inbox, ".status.json"), JSON.stringify({
  system_state: "ready", vscode_side: { listener_alive: true },
}));
fs.writeFileSync(path.join(inbox, ".listener_alive"), new Date().toISOString());
process.env.WCCA_DATA = root;
process.env.WCCA_REGISTRY_ROOT = path.join(root, "integration");
if (process.argv.includes("--startup-publication-failure")) {
  const rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (target === path.join(inbox, ".connection.json")) {
      throw Object.assign(new Error("STARTUP_SESSION_LOCK"), { code: "EPERM" });
    }
    return rename(source, target);
  };
}
app.setPath("userData", path.join(root, "electron-profile"));
app.commandLine.appendSwitch("disable-gpu");

const chatAttempts = [];
const engineHold = { enabled: false, callback: null, launches: 0 };
const originalExecFile = childProcess.execFile;
childProcess.execFile = function (file, args, options, callback) {
  const command = args?.find(argument => typeof argument === "string" && argument.includes(" chat --mode agent --reuse-window "));
  if (command) {
    chatAttempts.push(command);
    throw new Error("WCCA must notify this conversation, not create a new chat");
  }
  if (args?.includes("analyze")) engineHold.launches++;
  if (engineHold.enabled && args?.includes("analyze")) {
    engineHold.callback = callback;
    return { stdout: new PassThrough(), stderr: new PassThrough() };
  }
  return originalExecFile(file, args, options, callback);
};

const workers = [];
function startListener() {
  const worker = childProcess.spawn("powershell.exe", ["-NoProfile", "-File",
    path.join(__dirname, "..", "scripts", "listen-copilot.ps1"),
    "-Inbox", inbox, "-MaxSeconds", "40", "-PollMilliseconds", "100"]);
  worker.stderr.on("data", (data) => process.stderr.write(data));
  workers.push(worker);
  return worker;
}

async function until(check) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for Electron UI transition");
}

async function run(win) {
  const evaluate = (source) => win.webContents.executeJavaScript(source);
  await until(() => evaluate("document.getElementById('waiting-message').textContent.includes('本次')"));
  const view = () => evaluate(`({
    waiting: document.body.classList.contains("backend-waiting"),
    mainVisible: getComputedStyle(document.getElementById("app-main")).display !== "none",
    apiVisible: getComputedStyle(document.getElementById("btn-env")).display !== "none",
    modalVisible: getComputedStyle(document.getElementById("pdf-modal")).display !== "none",
    allInert: [...document.querySelectorAll("[data-backend-ui]")].every(e => e.inert),
    visibleButtons: [...document.querySelectorAll("button")].filter(e => e.getClientRects().length).length,
    badge: document.getElementById("system-status").textContent
  })`);
  const assertBlankWorkspace = async () => {
    const workspace = await evaluate(`({
      json: document.getElementById("json-text").value,
      jsonPath: document.getElementById("json-path").textContent,
      imagePath: document.getElementById("image-path").textContent,
      previewHasSource: document.getElementById("image-preview").hasAttribute("src"),
      report: document.getElementById("report").textContent.trim(),
      overlayStatus: document.getElementById("overlay-status").textContent,
      restoredHistory: document.getElementById("log").textContent.includes(${JSON.stringify(historyMarker)})
        || document.getElementById("log").textContent.includes("收到 Copilot 结果")
    })`);
    assert.equal(workspace.json, "", "Saved archives must not populate a fresh workspace");
    assert.equal(workspace.jsonPath, "");
    assert.equal(workspace.imagePath, "");
    assert.equal(workspace.previewHasSource, false);
    assert.equal(workspace.report, "报告生成后显示在这里");
    assert.match(workspace.overlayStatus, /等待分析流程加载图纸/);
    assert.equal(workspace.restoredHistory, false);
  };
  assert.equal((await view()).waiting, true);
  assert.equal((await view()).visibleButtons, 0);
  await evaluate("document.getElementById('pdf-modal').style.display = 'flex'");
  assert.equal((await view()).modalVisible, false);
  if (process.argv.includes("--parameter-workflow")) {
    const request = JSON.parse(fs.readFileSync(path.join(inbox, ".connection.json"), "utf8"));
    assert.equal(request.execution_mode, "app-owned");
    await until(async () => (await view()).badge.includes("确认中"));
    const confirmed = JSON.parse(childProcess.execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-File", path.join(__dirname, "..", "scripts", "wcca-session.ps1"),
      "-Mode", "Confirm", "-DataRoot", root, "-SessionId", request.session_id,
      "-CopilotConfirmed", "-WaitSeconds", "0",
    ], { encoding: "utf8", timeout: 15000 }).trim());
    assert.equal(confirmed.engine_health, "PASS");
    await until(async () => !(await view()).waiting);
    await evaluate('document.getElementById("pdf-modal").style.display="none"');
    if (process.argv.includes("--automatic-assessment")) await require("./automatic-assessment.cjs")(win, root, () => engineHold.launches);
    else if (process.argv.includes("--pdf-preparation-only")) await require("./pdf-joint.cjs").verifyPdfPreparation(win, root);
    else if (process.argv.includes("--local-pdf-hints-only")) await require("./pdf-joint.cjs").verifyLocalPdfHints(win, root);
    else if (process.argv.includes("--pdf-upstream-only")) await require("./pdf-joint.cjs").verifyPdfUpstream(win, root);
    else if (process.argv.includes("--archive-restore-only")) await require("./archive-restore.cjs")(win, root, fixtureImage);
    else if (process.argv.includes("--drawing-library-only")) await require("./drawing-library.cjs")(win, root, fixtureImage);
    else if (process.argv.includes("--supply-flow-only")) await require("./supply-flow.cjs")(win, root);
    else if (process.argv.includes("--calculation-route-only")) await require("./supply-flow.cjs").verifyCalculationRoute(win, root, () => engineHold.launches);
    else if (process.argv.includes("--ideal-pass-only")) await require("./supply-flow.cjs").verifyIdealPass(win, root, () => engineHold.launches);
    else if (process.argv.includes("--unresolved-inlet-only")) await require("./supply-flow.cjs").verifyUnresolvedInlets(win, root, () => engineHold.launches);
    else if (process.argv.includes("--field-highlights-only")) await require("./parameter-workflow.cjs").verifyFieldHighlights(win, root, fixtureImage);
    else if (process.argv.includes("--scoped-research-only")) await require("./parameter-workflow.cjs").verifyScopedResearch(win, root, fixtureImage);
    else if (process.argv.includes("--document-only")) await require("./parameter-workflow.cjs").verifyDocuments(win, root, fixtureImage);
    else await require("./parameter-workflow.cjs")(win, root, fixtureImage);
    await until(async () => (await view()).badge.includes("就绪"));
    const status = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
    fs.writeFileSync(path.join(root, "parameter-listener.json"), JSON.stringify({ pid: status.vscode_side.listener_pid }));
    win.close();
    return;
  }
  if (process.argv.includes("--app-owned-lifecycle")) {
    const request = JSON.parse(fs.readFileSync(path.join(inbox, ".connection.json"), "utf8"));
    assert.equal(request.execution_mode, "app-owned");
    await until(async () => (await view()).badge.includes("确认中") && !fs.existsSync(path.join(inbox, ".listener_alive")));
    assert.deepEqual(chatAttempts, [], "A chat-managed startup must not start another conversation");
    assert.equal(fs.existsSync(path.join(inbox, ".listener_alive")), false);
    const confirmed = JSON.parse(childProcess.execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-File",
      path.join(__dirname, "..", "scripts", "wcca-session.ps1"),
      "-Mode", "Confirm", "-DataRoot", root, "-SessionId", request.session_id,
      "-CopilotConfirmed", "-WaitSeconds", "0",
    ], { encoding: "utf8", timeout: 15000 }).trim());
    assert.equal(confirmed.engine_health, "PASS");
    await until(async () => !(await view()).waiting);
    const activeStatus = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
    assert.ok(activeStatus.vscode_side.listener_pid > 0);
    await evaluate('appendLog("x".repeat(220000))');
    assert.equal(await evaluate('document.getElementById("log").textContent.length'), 200000);
    const snapshot = async () => ({
      privateKb: (await process.getProcessMemoryInfo()).private,
      watchers: process.getActiveResourcesInfo().filter((kind) => kind === "FSEventWrap").length,
      timeouts: process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length,
    });
    const before = await snapshot();
    const rounds = Number(process.env.WCCA_HANDOFF_ROUNDS || 1);
    assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 20);
    const notifications = new Set();
    for (let index = 0; index < rounds; index++) {
      const imagePath = path.join(root, `managed-fixture-${index}.png`);
      fs.writeFileSync(imagePath, nativeImage.createFromBitmap(Buffer.alloc(32 * 16 * 4, index + 10),
        { width: 32, height: 16 }).toPNG());
      const waiter = childProcess.spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
        path.join(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", "Watch",
        "-DataRoot", root, "-SessionId", request.session_id, "-WatchSeconds", "20"]);
      workers.push(waiter);
      let notificationOutput = "";
      waiter.stdout.on("data", chunk => { notificationOutput += chunk; });
      waiter.stderr.on("data", chunk => { notificationOutput += chunk; });
      const notified = new Promise((resolve, reject) => {
        waiter.once("error", reject);
        waiter.once("close", code => {
          if (code !== 0) reject(new Error(notificationOutput));
          else {
            try { resolve(JSON.parse(notificationOutput.trim())); }
            catch (error) { reject(error); }
          }
        });
      });
      const submitted = await evaluate(`window.wcca.sendToCopilot(${JSON.stringify(imagePath)})`);
      const notice = await notified;
      assert.equal(notice.result, "TRIGGER");
      assert.equal(notice.request_id, submitted.fingerprint);
      assert.equal(notifications.has(notice.dispatch_id), false);
      notifications.add(notice.dispatch_id);
      const handoff = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
      assert.equal(handoff.vscode_side.listener_alive, false);
      assert.ok(handoff.task_lease);
      assert.equal((await view()).waiting, false, "A bounded handoff remains connected");
      await evaluate("window.wcca.readStatus()");
      assert.deepEqual(chatAttempts, [], "Task submission and status reads must never create a chat");
      assert.equal(process.exitCode, undefined);
      assert.equal(win.isDestroyed(), false, "Notifying this conversation must leave WCCA open");
      fs.unlinkSync(path.join(inbox, submitted.fingerprint + ".request.json"));
      fs.unlinkSync(path.join(inbox, submitted.fingerprint + ".png"));
      await until(async () => (await view()).badge.includes("就绪"));
    }
    const after = await snapshot();
    assert.equal(after.watchers, before.watchers, "File watchers must not grow after handoffs");
    assert.ok(after.timeouts <= before.timeouts + 1, "Timers must return to the idle bound");
    assert.equal(notifications.size, rounds);
    const rearmed = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
    fs.writeFileSync(path.join(root, "managed-listener.json"), JSON.stringify({
      pid: rearmed.vscode_side.listener_pid,
      before, after, handoffs: rounds,
    }));
    console.log("APP_OWNED_LIFECYCLE_OK");
    win.close();
    return;
  }
  if (process.argv.includes("--bootstrap-only")) {
    await new Promise((resolve) => setTimeout(resolve, 6500));
    assert.equal(win.getTitle(), "电路 WCCA Agent（开发版）");
    assert.deepEqual(chatAttempts, [], "Neither standalone nor managed startup may create a chat");
    assert.equal((await view()).waiting, true, "Startup mode must not bypass confirmation");
    assert.equal(fs.existsSync(path.join(inbox, ".copilot-confirmation.json")), false);
    await assertBlankWorkspace();
    console.log("BOOTSTRAP_OK");
    win.close();
    return;
  }
  assert.deepEqual(chatAttempts, []);
  assert.equal((await view()).waiting, true, "No ready before acknowledgement");
  await assertBlankWorkspace();

  const startup = startListener();
  await until(() => startup.exitCode === 0);
  await until(async () => (await view()).badge.includes("确认中"));
  assert.equal((await view()).waiting, true, "Live listener alone cannot open the main page");
  assert.equal((await view()).visibleButtons, 0);
  assert.equal(fs.existsSync(path.join(inbox, ".copilot-confirmation.json")), false);
  // Simulate Copilot's explicit confirmation, not a listener-generated response.
  const request = JSON.parse(fs.readFileSync(path.join(inbox, ".connection.json"), "utf8"));
  fs.writeFileSync(path.join(inbox, ".copilot-confirmation.json"), JSON.stringify({
    protocol_version: 2, session_id: request.session_id,
    confirmed_by: "copilot", confirmed_at: new Date().toISOString(),
  }));
  assert.equal((await view()).waiting, true, "Confirmation alone cannot replace a live listener");
  const active = startListener();
  await until(async () => !(await view()).waiting);
  assert.equal((await view()).mainVisible, true);
  assert.equal((await view()).apiVisible, true);
  await evaluate("document.getElementById('pdf-modal').style.display = 'none'");
  await assertBlankWorkspace();

  if (process.argv.includes("--issue-overlay-only")) {
    await require("./joint-analysis.cjs")(win, root);
    console.log("ISSUE_OVERLAY_OK");
    win.close();
    return;
  }

  const imageBase64 = await evaluate(`(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    canvas.getContext("2d").fillRect(0, 0, 8, 8);
    return canvas.toDataURL("image/png").split(",")[1];
  })()`);
  const imagePath = path.join(root, "fixture.png");
  fs.writeFileSync(imagePath, Buffer.from(imageBase64, "base64"));
  const sent = await evaluate(`window.wcca.sendToCopilot(${JSON.stringify(imagePath)})`);
  assert.equal(sent.status.connection_state, "connected");
  assert.equal(sent.status.task_state, "queued");
  await until(async () => (await view()).badge.includes("处理中"));
  assert.equal((await view()).mainVisible, true);
  assert.equal((await view()).waiting, false);

  await evaluate(`(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 10;
    const data = canvas.toDataURL("image/png").split(",")[1];
    await window.wcca.pdfSavePage("abcdef123456", 1, data, "fixture.pdf");
    return window.wcca.pdfSendPages("abcdef123456", [1]);
  })()`);
  assert.equal((await view()).waiting, false, "PDF submission must not reset connection");
  const status = await evaluate("window.wcca.readStatus()");
  assert.equal(status.connection_state, "connected");
  assert.equal(status.backlog_count, 2);

  await until(() => active.exitCode === 0);
  for (const file of fs.readdirSync(inbox).filter((name) => name.endsWith(".request.json"))) {
    fs.unlinkSync(path.join(inbox, file));
  }
  await require("./preview-switching.cjs")(win, root, fixtureImage);
  await require("./pdf-joint.cjs")(win, root);
  await require("./joint-analysis.cjs")(win, root);
  await require("./overlay-viewport.cjs")(win, root);
  const rearmed = startListener();
  await until(async () => (await view()).badge.includes("就绪"));
  assert.equal((await view()).mainVisible, true);
  await evaluate("document.querySelector('.tab[data-tab=\"library\"]').click()");
  await until(() => evaluate("document.querySelectorAll('.lib-archive').length === 2"));
  await evaluate(`{
    const button = document.querySelector('[data-archive="library:222222222222"] .lib-open');
    button.closest("details").querySelector("summary").click();
    button.click();
  }`);
  await until(() => evaluate(`document.getElementById("json-text").value.includes(${JSON.stringify(historyMarker)})
    && document.querySelector('.tab[data-tab="overlay"]').classList.contains("active")`));
  assert.equal(fs.readFileSync(path.join(root, "library", "222222222222", "extraction.json"), "utf8"),
    historyExtraction, "Manual archive opening must preserve stored data");
  await require("./archive-deletion.cjs")(win, root, engineHold);
  if (rearmed.exitCode === null && rearmed.signalCode === null) {
    const exited = new Promise((resolve) => rearmed.once("exit", resolve));
    rearmed.kill();
    await exited;
  }
  fs.writeFileSync(path.join(inbox, ".listener_alive"),
    new Date(Date.now() - 600001).toISOString());
  await until(async () => (await view()).waiting);
  const disconnected = await view();
  assert.equal(disconnected.visibleButtons, 0);
  assert.equal(disconnected.allInert, true);
  assert.equal(disconnected.apiVisible, false);
  assert.equal(disconnected.modalVisible, false);
  const closingListener = startListener();
  await until(async () => (await view()).badge.includes("就绪"));
  fs.writeFileSync(path.join(root, "shutdown-listener.json"), JSON.stringify({
    pid: closingListener.pid,
  }));
  console.log("CONNECTION_UI_OK");
  const cancelledSingle = await evaluate(`window.wcca.sendToCopilot(${JSON.stringify(imagePath)})`);
  const cancelledJoint = await evaluate(`window.wcca.sendJointToCopilot(${
    JSON.stringify([path.join(root, "joint-a.png"), path.join(root, "joint-b.png")])})`);
  fs.writeFileSync(path.join(root, "cancelled-on-close.json"), JSON.stringify({
    single: cancelledSingle.fingerprint, joint: cancelledJoint.fingerprint,
    sourceImage: imagePath, jointArchive: cancelledJoint.archiveDir,
  }));
  win.close();
}

app.on("browser-window-created", (_event, win) => {
  win.hide();
  win.webContents.on("console-message", (_message, level, text, line, source) => {
    if (level >= 3) console.error(`${source}:${line}: ${text}`);
  });
  win.webContents.once("did-finish-load", () => {
    run(win).catch((error) => {
      console.error(error);
      finish(1);
    });
  });
});

function finish(code) {
  for (const worker of workers) {
    if (worker.exitCode === null) worker.kill();
  }
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  app.exit(code);
}

require("../main");
