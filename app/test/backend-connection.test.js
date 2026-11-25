const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");
const { BackendConnection } = require("../backend-connection");
const { ListenerHost } = require("../listener-host");
const { resolveRuntime, registerRuntime, seedComponentLibrary, appendRuntimeLog } = require("../runtime-layout");

function creationTime(pid) {
  const result = execFileSync("powershell.exe", ["-NoProfile", "-Command",
    `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
  { encoding: "utf8" });
  const value = Number(result.trim());
  assert.ok(Number.isFinite(value) && value > 0, "Process creation time must be available");
  return value;
}

const ownerCreatedAt = process.platform === "win32" ? creationTime(process.pid) : Date.now();

function fixture(t, { dataLayout = false, prefix = "wcca-connection-", ownedListenerPid } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const inbox = dataLayout ? path.join(root, "copilot_inbox") : root;
  if (dataLayout) fs.mkdirSync(inbox);
  const children = [];
  t.after(async () => {
    await Promise.all(children.filter((child) =>
      child.pid && child.exitCode === null && child.signalCode === null)
      .map((child) => new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      })));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const connection = new BackendConnection(inbox, { ownedListenerPid });
  connection.start(ownerCreatedAt);
  const write = (name, value) => fs.writeFileSync(
    path.join(inbox, name), JSON.stringify(value), "utf8");
  const worker = (state = "ready", alive = true) => write(".status.json", {
    system_state: state,
    vscode_side: { listener_id: "fixture-listener", listener_alive: alive },
  });
  const confirm = (sessionId = connection.sessionId) => {
    const confirmedAt = new Date().toISOString();
    write(".copilot-confirmation.json", {
      protocol_version: 2, session_id: sessionId,
      confirmed_by: "copilot", confirmed_at: confirmedAt,
    });
    return confirmedAt;
  };
  const acknowledge = (sessionId = connection.sessionId, withConfirmation = true) => {
    const confirmedAt = withConfirmation ? confirm(sessionId) : new Date().toISOString();
    worker();
    write(".connection-ack.json", {
      protocol_version: 2, stage: "ready", copilot_confirmed_at: confirmedAt,
      session_id: sessionId, listener_id: "fixture-listener",
      responded_at: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(inbox, ".listener_alive"), new Date().toISOString());
  };
  return { inbox, children, connection, write, worker, confirm, acknowledge };
}

function sessionArgs(state, mode, extra = []) {
  return ["-NoProfile", "-NonInteractive", "-File", path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"),
    "-Mode", mode, "-DataRoot", path.dirname(state.inbox), "-SessionId", state.connection.sessionId, ...extra];
}

function invokeSession(state, mode, extra = []) {
  const output = execFileSync("powershell.exe", sessionArgs(state, mode, extra), { encoding: "utf8", timeout: 10000 });
  assert.match(output, /^[\x00-\x7f]*$/);
  return JSON.parse(output.trim());
}

function launchListener(f, pollMilliseconds = 50, dedicatedHost = false) {
  const script = path.join(__dirname, "..", "scripts", "listen-copilot.ps1");
  const args = dedicatedHost ? ["-NoProfile", "-NoExit", "-Command",
    `& { & '${script.replace(/'/g, "''")}' -Inbox '${f.inbox.replace(/'/g, "''")}' -MaxSeconds 15 -PollMilliseconds ${pollMilliseconds}; exit $LASTEXITCODE }`]
    : ["-NoProfile", "-File", script, "-Inbox", f.inbox,
      "-MaxSeconds", "15", "-PollMilliseconds", String(pollMilliseconds)];
  const child = spawn("powershell.exe", args);
  f.children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const finished = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolve(code));
  });
  return { child, finished, output: () => output };
}

test("launch records the exact owning process and refuses missing process identity", (t) => {
  const f = fixture(t);
  const request = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
  assert.equal(request.state, "open");
  assert.equal(request.owner_pid, process.pid);
  assert.equal(Date.parse(request.owner_started_at), ownerCreatedAt);
  const other = new BackendConnection(f.inbox);
  assert.throws(() => other.start(null), /进程创建时间/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8")).session_id,
    f.connection.sessionId);
});

test("packaged runtime separates installation and user data and preserves existing libraries", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-layout-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installationRoot = path.join(root, "Program Files", "WCCA Agent", "resources", "wcca");
  const appData = path.join(root, "user profile", "AppData");
  fs.mkdirSync(path.join(installationRoot, "data"), { recursive: true });
  fs.writeFileSync(path.join(installationRoot, "data", "components_db.json"), '{"seed":true}');
  fs.mkdirSync(path.join(installationRoot, "data", "copilot_inbox"));
  fs.writeFileSync(path.join(installationRoot, "data", "copilot_inbox", "README.md"), "protocol fixture");
  const layout = resolveRuntime({ installationRoot, appData, packaged: true,
    executable: path.join(root, "Program Files", "WCCA Agent", "WCCA Agent.exe") });
  assert.equal(layout.dataRoot, path.join(appData, "WCCA-Agent", "data"));
  seedComponentLibrary(layout);
  const library = path.join(layout.dataRoot, "components_db.json");
  assert.equal(JSON.parse(fs.readFileSync(library, "utf8")).seed, true);
  assert.equal(fs.readFileSync(path.join(layout.dataRoot, "copilot_inbox", "README.md"), "utf8"),
    "protocol fixture");
  fs.writeFileSync(library, '{"user":true}');
  seedComponentLibrary(layout);
  assert.equal(JSON.parse(fs.readFileSync(library, "utf8")).user, true);
  registerRuntime(layout);
  const record = JSON.parse(fs.readFileSync(path.join(layout.registrationRoot, "runtime.json"), "utf8"));
  assert.equal(record.installation_root, installationRoot);
  assert.equal(record.data_root, layout.dataRoot);
  assert.equal(record.executable_path, layout.executable);
  const development = resolveRuntime({ installationRoot, appData, packaged: false,
    executable: layout.executable });
  assert.equal(development.dataRoot, path.join(installationRoot, "data"));
});

test("cached ready and a fresh heartbeat do not unlock a new launch", (t) => {
  const f = fixture(t);
  f.acknowledge("previous-launch");
  assert.equal(f.connection.readStatus().connection_state, "connecting");
  assert.throws(() => f.connection.assertConnected(), /连接确认/);
});

test("lifecycle logs keep only two bounded files", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-log-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const layout = { dataRoot: root };
  for (let index = 0; index < 20; index++) appendRuntimeLog(layout, "x".repeat(5000), 8192);
  const directory = path.join(root, "logs");
  const files = fs.readdirSync(directory);
  assert.deepEqual(new Set(files), new Set(["lifecycle.log", "lifecycle.previous.log"]));
  for (const file of files) assert.ok(fs.statSync(path.join(directory, file)).size <= 8192);
});

test("Copilot confirmation and a matching rearmed listener open the connection", (t) => {
  const f = fixture(t);
  f.acknowledge();
  assert.equal(f.connection.readStatus().connection_state, "connected");
  assert.equal(f.connection.readStatus().system_state, "ready");
  assert.doesNotThrow(() => f.connection.assertConnected());
});

test("a confirmed managed session stays connected across its own listener's status-before-ack handover", t => {
  let pid = 98765;
  const f = fixture(t, { ownedListenerPid: () => pid });
  f.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  f.acknowledge();
  const rearming = () => f.write(".status.json", { session_id: f.connection.sessionId, system_state: "ready",
    vscode_side: { listener_id: "rearmed-listener", listener_pid: 98765, listener_alive: true } });
  rearming();
  assert.equal(f.connection.readStatus().connection_state, "connecting", "A new launch still needs an initially matching acknowledgement");
  f.worker();
  assert.equal(f.connection.readStatus().connection_state, "connected");

  // The real listener replaces its ready status before it publishes the matching new acknowledgement.
  rearming();
  assert.equal(f.connection.readStatus().connection_state, "connected");
  pid = 12345;
  assert.equal(f.connection.readStatus().connection_state, "connecting", "An unrelated listener cannot carry the session");
  pid = 98765;
  fs.writeFileSync(path.join(f.inbox, ".listener_alive"), new Date(Date.now() - 16000).toISOString());
  assert.equal(f.connection.readStatus().connection_state, "disconnected", "The new listener still needs a fresh heartbeat");
  fs.writeFileSync(path.join(f.inbox, ".listener_alive"), new Date().toISOString());
  f.connection.close();
  assert.equal(f.connection.readStatus().system_state, "stopped", "The handover must not keep a closed session alive");
});

test("an acknowledgement dated before this launch is ignored", (t) => {
  const f = fixture(t);
  f.acknowledge();
  f.write(".connection-ack.json", {
    protocol_version: 2, stage: "ready",
    session_id: f.connection.sessionId, listener_id: "fixture-listener",
    responded_at: new Date(f.connection.startedAt - 1000).toISOString(),
  });
  assert.equal(f.connection.readStatus().connection_state, "connecting");
});

test("a live listener acknowledgement alone never confirms Copilot readiness", (t) => {
  const f = fixture(t);
  f.acknowledge(f.connection.sessionId, false);
  assert.equal(f.connection.readStatus().connection_state, "connecting");
  assert.throws(() => f.connection.assertConnected(), /连接确认/);
});

test("a dispatched startup stays locked until Copilot confirms and the listener rearms", (t) => {
  const f = fixture(t);
  f.write(".connection-ack.json", {
    protocol_version: 2, stage: "awaiting_copilot",
    session_id: f.connection.sessionId, listener_id: "fixture-listener",
    responded_at: new Date().toISOString(),
  });
  assert.equal(f.connection.readStatus().connection_state, "confirming");
  assert.equal(f.connection.readStatus().startup_dispatched, true);
  f.confirm();
  assert.equal(f.connection.readStatus().connection_state, "confirming");
  assert.throws(() => f.connection.assertConnected(), /连接确认/);
  f.acknowledge();
  assert.equal(f.connection.readStatus().connection_state, "connected");
});

test("old confirmations and confirmations not attributed to Copilot cannot unlock", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const current = JSON.parse(fs.readFileSync(
    path.join(f.inbox, ".copilot-confirmation.json"), "utf8"));
  f.write(".copilot-confirmation.json", { ...current, session_id: "previous-launch" });
  assert.equal(f.connection.readStatus().connection_state, "connecting");
  f.write(".copilot-confirmation.json", { ...current, confirmed_by: "listener" });
  assert.equal(f.connection.readStatus().connection_state, "connecting");
  f.write(".copilot-confirmation.json", {
    ...current, confirmed_at: new Date(f.connection.startedAt - 1000).toISOString(),
  });
  assert.equal(f.connection.readStatus().connection_state, "connecting");
});

test("queued and executing tasks remain connected, rather than restarting bootstrap", (t) => {
  const f = fixture(t);
  f.acknowledge();
  f.write("123456abcdef.request.json", {});
  const queued = f.connection.readStatus();
  assert.equal(queued.connection_state, "connected");
  assert.equal(queued.task_state, "queued");
  assert.equal(queued.backlog_count, 1);
  f.worker("extracting");
  const processing = f.connection.readStatus();
  assert.equal(processing.connection_state, "connected");
  assert.equal(processing.task_state, "processing");
  fs.unlinkSync(path.join(f.inbox, "123456abcdef.request.json"));
  f.worker();
  assert.equal(f.connection.readStatus().system_state, "ready");
});

test("missing, expired and future heartbeats fail closed", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const file = path.join(f.inbox, ".listener_alive");
  fs.unlinkSync(file);
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
  fs.writeFileSync(file, new Date(Date.now() - 600001).toISOString());
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
  fs.writeFileSync(file, new Date(Date.now() + 60000).toISOString());
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
});

test("app-owned listeners expire promptly without changing external listener compatibility", (t) => {
  const f = fixture(t);
  f.acknowledge();
  fs.writeFileSync(path.join(f.inbox, ".listener_alive"), new Date(Date.now() - 16000).toISOString());
  assert.equal(f.connection.readStatus().connection_state, "connected");
  const request = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
  f.write(".connection.json", { ...request, execution_mode: "app-owned" });
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
});

test("app-owned handoffs validate session leases and bounded legacy leases without a pretend listener", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const request = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
  f.write(".connection.json", { ...request, execution_mode: "app-owned" });
  fs.unlinkSync(path.join(f.inbox, ".listener_alive"));
  const lease = {
    session_id: request.session_id,
    owner_pid: request.owner_pid,
    owner_started_at: request.owner_started_at,
    updated_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
  };
  const worker = {
    session_id: request.session_id, system_state: "extracting",
    vscode_side: { listener_id: "fixture-listener", listener_alive: false },
    task_lease: lease,
  };
  f.write(".status.json", worker);
  assert.equal(f.connection.readStatus().connection_state, "connected");
  assert.equal(f.connection.readStatus().task_state, "processing");
  for (const invalid of [
    { ...lease, session_id: "old-session" },
    { ...lease, owner_pid: request.owner_pid + 1 },
    { ...lease, owner_started_at: new Date(ownerCreatedAt - 1000).toISOString() },
    { ...lease, expires_at: new Date(Date.now() - 1).toISOString() },
    { ...lease, expires_at: new Date(Date.now() + 3600000).toISOString() },
  ]) {
    f.write(".status.json", { ...worker, task_lease: invalid });
    assert.equal(f.connection.readStatus().connection_state, "disconnected");
  }
  const sessionLease = { ...lease, lifetime: "session", expires_at: null };
  f.write(".status.json", { ...worker, task_lease: sessionLease });
  assert.equal(f.connection.readStatus().connection_state, "connected");
  for (const invalid of [
    { ...sessionLease, session_id: "old-session" },
    { ...sessionLease, owner_pid: request.owner_pid + 1 },
    { ...sessionLease, owner_started_at: new Date(ownerCreatedAt - 1000).toISOString() },
    { ...sessionLease, expires_at: new Date(Date.now() + 60000).toISOString() },
    { ...sessionLease, updated_at: "invalid" },
  ]) {
    f.write(".status.json", { ...worker, task_lease: invalid });
    assert.equal(f.connection.readStatus().connection_state, "disconnected");
  }
});

test("listener shutdown and corrupt status are surfaced explicitly", (t) => {
  const f = fixture(t);
  f.acknowledge();
  f.worker("starting_up", false);
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
  fs.writeFileSync(path.join(f.inbox, ".status.json"), "not-json");
  const result = f.connection.readStatus();
  assert.equal(result.connection_state, "error");
  assert.match(result.message, /\.status\.json/);
});

test("status sequence changes only when the effective status changes", (t) => {
  const f = fixture(t);
  const before = f.connection.readStatus();
  assert.equal(f.connection.readStatus().sequence, before.sequence);
  f.acknowledge();
  assert.ok(f.connection.readStatus().sequence > before.sequence);
});

test("close clears online state and cancels pending requests without deleting unrelated files", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const pending = path.join(f.inbox, "123456abcdef.request.json");
  const image = path.join(f.inbox, "123456abcdef.png");
  f.write("123456abcdef.request.json", { image: path.basename(image) });
  fs.writeFileSync(image, "pending image");
  fs.writeFileSync(path.join(f.inbox, "README.md"), "protocol");
  fs.writeFileSync(path.join(f.inbox, "user-image.png"), "original source");
  assert.equal(f.connection.close(), true);
  assert.equal(f.connection.close(), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8")).state, "closed");
  const worker = JSON.parse(fs.readFileSync(path.join(f.inbox, ".status.json"), "utf8"));
  assert.equal(worker.system_state, "stopped");
  assert.equal(worker.vscode_side.listener_alive, false);
  assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
  assert.throws(() => f.connection.assertConnected(), /已关闭/);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.existsSync(image), false);
  assert.equal(worker.backlog_count, 0);
  assert.equal(fs.readFileSync(path.join(f.inbox, "README.md"), "utf8"), "protocol");
  assert.equal(fs.readFileSync(path.join(f.inbox, "user-image.png"), "utf8"), "original source");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8")).cancelled_requests,
    ["123456abcdef"]);
});

test("new launches cancel stale requests after abnormal exit instead of resuming them", t => {
  const f = fixture(t);
  f.write("123456abcdef.request.json", { type: "joint" });
  fs.writeFileSync(path.join(f.inbox, "123456abcdef.png"), "generated inbox copy");
  const next = new BackendConnection(f.inbox);
  next.start(ownerCreatedAt);
  assert.equal(fs.existsSync(path.join(f.inbox, "123456abcdef.request.json")), false);
  assert.equal(fs.existsSync(path.join(f.inbox, "123456abcdef.png")), false);
  assert.equal(next.readStatus().backlog_count, 0);
  assert.match(next.readStatus().message, /已取消上次遗留的 1 项/);
});

test("failed cancellation surfaces an error, stops heartbeats and can be cleaned on next launch", t => {
  const f = fixture(t);
  f.acknowledge();
  f.write("123456abcdef.request.json", { image: "123456abcdef.png" });
  const image = path.join(f.inbox, "123456abcdef.png");
  fs.writeFileSync(image, "generated copy");
  const originalUnlink = fs.unlinkSync;
  fs.unlinkSync = file => {
    if (file === image) {
      const error = new Error("CANCEL_PERMISSION_TEST");
      error.code = "EACCES";
      throw error;
    }
    return originalUnlink(file);
  };
  try {
    assert.throws(() => f.connection.close(), /CANCEL_PERMISSION_TEST/);
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8")).state, "closed");
  assert.match(JSON.parse(fs.readFileSync(path.join(f.inbox, ".status.json"), "utf8")).message, /取消失败/);
  assert.equal(fs.existsSync(path.join(f.inbox, "123456abcdef.request.json")), true);
  new BackendConnection(f.inbox).start(ownerCreatedAt);
  assert.equal(fs.existsSync(path.join(f.inbox, "123456abcdef.request.json")), false);
});

test("an old session cannot close a new session or remove its heartbeat", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const next = new BackendConnection(f.inbox);
  next.start(ownerCreatedAt);
  f.write("123456abcdef.request.json", { image: "123456abcdef.png" });
  fs.writeFileSync(path.join(f.inbox, "123456abcdef.png"), "new session image");
  fs.writeFileSync(path.join(f.inbox, ".listener_alive"), "new session heartbeat");
  assert.equal(f.connection.close(), false);
  const current = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
  assert.equal(current.session_id, next.sessionId);
  assert.equal(current.state, "open");
  assert.equal(fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8"), "new session heartbeat");
  assert.equal(fs.existsSync(path.join(f.inbox, "123456abcdef.request.json")), true);
});

async function until(check) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("Timed out waiting for listener acknowledgement");
}

test("real listener dispatches each launch to Copilot and only arms after confirmation",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    const launch = () => launchListener(f);
    const startup = launch();
    assert.equal(await startup.finished, 0, startup.output());
    assert.match(startup.output(), /STARTUP: .*\.connection\.json/);
    assert.equal(f.connection.readStatus().connection_state, "confirming");
    assert.equal(fs.existsSync(path.join(f.inbox, ".copilot-confirmation.json")), false);
    f.confirm();
    const active = launch();
    await until(() => f.connection.readStatus().connection_state === "connected");
    const restarted = new BackendConnection(f.inbox);
    restarted.start(ownerCreatedAt);
    assert.equal(restarted.readStatus().connection_state, "connecting");
    assert.equal(await active.finished, 0, active.output());
    assert.match(active.output(), /STOPPED: Application session was replaced/);
    assert.equal(restarted.readStatus().connection_state, "connecting");
    const redispatched = launch();
    assert.equal(await redispatched.finished, 0, redispatched.output());
    assert.match(redispatched.output(), /STARTUP:/);
    assert.equal(restarted.readStatus().connection_state, "confirming");
    f.confirm(restarted.sessionId);
    const rearmed = launch();
    await until(() => restarted.readStatus().connection_state === "connected");
    f.write("abcdef123456.request.json", { image: "abcdef123456.png" });
    fs.utimesSync(path.join(f.inbox, "abcdef123456.request.json"), 1, 1);
    assert.equal(await rearmed.finished, 0, rearmed.output());
    assert.match(rearmed.output(), /TRIGGER: .*abcdef123456\.request\.json/);
    assert.equal(restarted.readStatus().connection_state, "connected");
    assert.equal(restarted.readStatus().task_state, "processing");
  });

test("real listener stops after close and cannot be rearmed for the closed app",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    f.confirm();
    const active = launchListener(f, 2000);
    await until(() => f.connection.readStatus().connection_state === "connected");
    const before = Date.now();
    f.connection.close();
    assert.equal(await active.finished, 0, active.output());
    assert.ok(Date.now() - before < 3500, "Shutdown must finish on the next default 2-second poll");
    assert.match(active.output(), /STOPPED:/);
    assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
    const lateRearm = launchListener(f);
    assert.equal(await lateRearm.finished, 0, lateRearm.output());
    assert.match(lateRearm.output(), /STOPPED:/);
    assert.doesNotMatch(lateRearm.output(), /STARTUP:|TRIGGER:/);
    assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  });

test("dedicated listener host exits after handoff and releases its lock",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    const startup = launchListener(f, 50, true);
    assert.equal(await startup.finished, 0, startup.output());
    assert.match(startup.output(), /STARTUP:/);
    f.confirm();
    const active = launchListener(f, 50, true);
    await until(() => f.connection.readStatus().connection_state === "connected");
    f.write("abcdef123456.request.json", { image: "abcdef123456.png" });
    assert.equal(await active.finished, 0, active.output());
    assert.match(active.output(), /TRIGGER:/);
    fs.unlinkSync(path.join(f.inbox, "abcdef123456.request.json"));
    const rearmed = launchListener(f, 50, true);
    await until(() => f.connection.readStatus().connection_state === "connected");
    f.connection.close();
    assert.equal(await rearmed.finished, 0, rearmed.output());
    assert.match(rearmed.output(), /STOPPED:/);
    assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  });

test("managed listener host owns its process and hands off without a terminal",
  { skip: process.platform !== "win32" }, async (t) => {
    const state = fixture(t);
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
    const events = [];
    const errors = [];
    const host = new ListenerHost({
      inbox: state.inbox,
      script: path.join(__dirname, "..", "scripts", "listen-copilot.ps1"),
      pollMilliseconds: 50,
      onEvent: (event) => events.push(event),
      onError: (error) => errors.push(error),
    });
    t.after(() => host.stop());
    assert.equal(host.start(), true);
    assert.equal(host.start(), false, "Only one child may be owned at a time");
    await host.finished;
    assert.equal(host.child, null);
    assert.equal(events[0].kind, "STARTUP");
    assert.equal(fs.existsSync(path.join(state.inbox, ".listener_alive")), false);
    assert.equal(state.connection.readStatus().connection_state, "confirming");
    state.confirm();
    const request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
    state.write(".listener-control.json", {
      action: "rearm", session_id: request.session_id,
      owner_pid: request.owner_pid, owner_started_at: request.owner_started_at,
    });
    host.reconcile();
    await until(() => state.connection.readStatus().connection_state === "connected");
    state.write("abcdef123456.request.json", { image: "abcdef123456.png" });
    await host.finished;
    assert.equal(events[1].kind, "TRIGGER");
    assert.equal(host.child, null);
    assert.equal(state.connection.readStatus().connection_state, "connected");
    assert.equal(state.connection.readStatus().task_state, "processing");
    const worker = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
    assert.equal(worker.vscode_side.listener_alive, false);
    host.reconcile();
    assert.equal(host.child, null, "Fulfilled startup control must not rearm while Copilot still owns the request");
    fs.unlinkSync(path.join(state.inbox, "abcdef123456.request.json"));
    host.reconcile();
    await until(() => state.connection.readStatus().connection_state === "connected" &&
      state.connection.readStatus().system_state === "ready");
    state.connection.close();
    await host.stop();
    assert.equal(host.child, null);
    assert.deepEqual(errors, []);
    assert.equal(fs.existsSync(path.join(state.inbox, ".listener_alive")), false);
  });

test("managed handoff waits for explicit agent acceptance and reports missing takeover", { skip: process.platform !== "win32" }, async (t) => {
  const state = fixture(t, { dataLayout: true });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  state.acknowledge();
  const errors = [];
  const host = new ListenerHost({ inbox: state.inbox, script: "unused",
    onEvent: () => {}, onError: failure => errors.push(failure) });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  state.write("abcdef123456.request.json", { type: "joint", sources: [{ id: "S1" }, { id: "S2" }] });
  host.phase = "processing";
  host.publishHandoff("TRIGGER", path.join(state.inbox, "abcdef123456.request.json"));
  const monitor = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.equal(monitor.task_progress.stage, "awaiting_acceptance");
  assert.equal(Date.parse(monitor.task_progress.acceptance_deadline_at) - Date.parse(monitor.task_progress.started_at), 120000);
  assert.match(state.connection.readStatus().message, /等待当前 Copilot 对话认领/);
  monitor.task_progress.started_at = new Date(Date.now() - 121000).toISOString();
  monitor.task_progress.acceptance_deadline_at = new Date(Date.parse(monitor.task_progress.started_at) + 120000).toISOString();
  state.write(".status.json", monitor);
  const claimArgs = dispatch => ["-RequestId", "abcdef123456", "-DispatchId", dispatch];
  const oldDispatch = monitor.task_progress.dispatch_id;
  assert.equal(invokeSession(state, "Claim", claimArgs(oldDispatch)).result, "CLAIM_EXPIRED",
    "The claim command must enforce the deadline even before the next host reconciliation");
  assert.equal(fs.existsSync(path.join(state.inbox, ".abcdef123456.progress.json")), false);
  assert.equal(invokeSession(state, "Watch", ["-WatchSeconds", "1"]).result, "WAIT_TIMEOUT",
    "An already-expired dispatch must not trigger a new notification");
  host.reconcile();
  assert.equal(host.phase, "error");
  assert.match(errors[0].message, /接管/);
  assert.equal(invokeSession(state, "Claim", claimArgs(oldDispatch)).result, "CLAIM_EXPIRED");
  assert.equal(fs.existsSync(path.join(state.inbox, "abcdef123456.request.json")), true,
    "A takeover timeout must not delete or silently complete the drawing request");
  t.after(() => host.stop());
  host.script = path.resolve(__dirname, "..", "scripts", "listen-copilot.ps1");
  assert.equal(host.retryTask(), true);
  assert.throws(() => host.retryTask(), /可重试/);
  await host.finished;
  const retried = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.notEqual(retried.task_progress.dispatch_id, monitor.task_progress.dispatch_id);
  assert.equal(invokeSession(state, "Claim", claimArgs(oldDispatch)).result, "STALE_TASK");
  state.write(".abcdef123456.progress.json", {
    session_id: state.connection.sessionId, request_id: "abcdef123456", dispatch_id: monitor.task_progress.dispatch_id,
    claim_id: "late-old-claim", stage: "accepted", completed_sources: [], updated_at: new Date().toISOString(),
  });
  host.reconcile();
  assert.equal(JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8")).task_progress.stage,
    "awaiting_acceptance", "A stale acceptance must not claim the retried task");
  assert.equal(invokeSession(state, "Claim", claimArgs(retried.task_progress.dispatch_id)).result, "CLAIMED");
});

test("claimed processing has no time limit while the current application session remains open", { skip: process.platform !== "win32" }, (t) => {
  const state = fixture(t, { dataLayout: true });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  state.acknowledge();
  const errors = [];
  const host = new ListenerHost({ inbox: state.inbox, script: "unused",
    onEvent: () => {}, onError: error => errors.push(error) });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  state.write("abcdef123456.request.json", { sources: [{ id: "S1" }] });
  host.phase = "processing";
  const dispatch = host.publishHandoff("TRIGGER", path.join(state.inbox, "abcdef123456.request.json"));
  const status = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.equal(status.task_lease.lifetime, "session");
  assert.equal(status.task_lease.expires_at, null);
  const command = (mode, extra = []) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode,
    "-DataRoot", path.dirname(state.inbox), "-SessionId", state.connection.sessionId, ...extra],
  { encoding: "utf8", timeout: 10000 }).trim());
  const claim = command("Claim", ["-RequestId", "abcdef123456", "-DispatchId", dispatch.dispatch_id]);
  assert.equal(claim.result, "CLAIMED");
  const oldNow = Date.now;
  Date.now = () => oldNow() + 6 * 60 * 60 * 1000;
  try {
    host.reconcile();
    assert.equal(host.phase, "processing");
    assert.equal(state.connection.readStatus().connection_state, "connected");
    assert.equal(state.connection.readStatus().task_state, "processing");
    assert.deepEqual(errors, []);
  } finally { Date.now = oldNow; }
  assert.equal(command("Inspect").result, "PROCESSING");
  assert.equal(command("Progress", ["-RequestId", "abcdef123456", "-DispatchId", dispatch.dispatch_id,
    "-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", "S1"]).accepted_at, claim.accepted_at);
  state.connection.close();
  assert.equal(command("Progress", ["-RequestId", "abcdef123456", "-DispatchId", dispatch.dispatch_id,
    "-ClaimId", claim.claim_id, "-Stage", "publishing"]).result, "STOPPED");
});

test("takeover timeout waits for an in-flight receipt and honors its original acceptance time",
  { skip: process.platform !== "win32", timeout: 15000 }, async (t) => {
    const state = fixture(t, { dataLayout: true });
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
    state.acknowledge();
    const errors = [];
    const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {},
      onError: error => errors.push(error) });
    host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
    const id = "abcdef123456";
    state.write(`${id}.request.json`, { type: "joint", sources: [{ id: "S1" }] });
    host.phase = "processing";
    const dispatch = host.publishHandoff("TRIGGER", path.join(state.inbox, `${id}.request.json`));
    const lockPath = path.join(state.inbox, ".task-progress.lock").replaceAll("'", "''");
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `$lock = [IO.File]::Open('${lockPath}', 'OpenOrCreate', 'ReadWrite', 'None'); ` +
      "try { [Console]::WriteLine('LOCKED'); $null = [Console]::ReadLine() } finally { $lock.Dispose() }"]);
    state.children.push(holder);
    let output = "";
    holder.stdout.on("data", chunk => { output += chunk; });
    holder.stderr.on("data", chunk => { output += chunk; });
    const finished = new Promise((resolve, reject) => {
      holder.once("error", reject);
      holder.once("close", resolve);
    });
    await until(() => output.includes("LOCKED"));
    const deadline = Date.parse(dispatch.acceptance_deadline_at);
    let now = deadline + 100;
    t.mock.method(Date, "now", () => now);
    try {
      host.reconcile();
      assert.equal(host.phase, "processing", "The host must not time out while the receipt writer holds the lock");
      assert.deepEqual(errors, []);
      state.write(`.${id}.progress.json`, {
        session_id: state.connection.sessionId, request_id: id, dispatch_id: dispatch.dispatch_id,
        claim_id: "on-time-claim", stage: "source_complete", completed_sources: ["S1"],
        accepted_at: new Date(deadline - 1).toISOString(), updated_at: new Date(deadline + 50).toISOString(),
      });
      host.reconcile();
      const progress = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8")).task_progress;
      assert.equal(progress.stage, "source_complete", "Reading a receipt after the deadline must not expire an on-time claim");
      assert.equal(progress.accepted_at, new Date(deadline - 1).toISOString());
      assert.deepEqual(errors, []);
      const retry = host.publishHandoff("TRIGGER", path.join(state.inbox, `${id}.request.json`));
      const retryDeadline = Date.parse(retry.acceptance_deadline_at);
      state.write(`.${id}.progress.json`, {
        session_id: state.connection.sessionId, request_id: id, dispatch_id: retry.dispatch_id,
        claim_id: "late-claim", stage: "accepted", completed_sources: [],
        accepted_at: new Date(retryDeadline).toISOString(), updated_at: new Date(retryDeadline).toISOString(),
      });
      now = retryDeadline + 100;
      host.reconcile();
      const late = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8")).task_progress;
      assert.equal(late.error_code, "CLAIM_EXPIRED", "A late receipt written before the host's next tick must still be rejected");
      assert.equal(late.claim_id, undefined);
      assert.equal(errors.length, 1);

      host.phase = "processing";
      const stuck = host.publishHandoff("TRIGGER", path.join(state.inbox, `${id}.request.json`));
      now = Date.parse(stuck.acceptance_deadline_at) + 3000;
      host.reconcile();
      assert.equal(host.phase, "error", "A stuck writer holding the lock must not prevent timeout indefinitely");
    } finally { t.mock.restoreAll(); holder.stdin.end(); }
    assert.equal(await finished, 0, output);
  });

test("recognition waiting updates report elapsed time without fabricated completed pages", (t) => {
  const state = fixture(t);
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" }); state.acknowledge();
  const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {} });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  state.write("abcdef123456.request.json", { sources: [{ id: "S1" }, { id: "S2" }] });
  host.phase = "processing"; host.publishHandoff("TRIGGER", path.join(state.inbox, "abcdef123456.request.json"));
  const status = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  status.task_progress.started_at = new Date(Date.now() - 45000).toISOString();
  status.task_progress.updated_at = status.task_progress.started_at;
  state.write(".status.json", status);
  host.reconcile();
  const updated = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.match(updated.message, /已等待 45 秒/);
  assert.deepEqual(updated.task_progress.completed_sources, []);
  assert.equal(updated.task_progress.stage, "awaiting_acceptance");
});

test("handoff timing uses the exact accepted dispatch and is consumed only after completion", t => {
  const state = fixture(t);
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {} });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  const id = "abcdef123456";
  state.write(`${id}.request.json`, { type: "parameter_lookup", sources: [{ id: "S1" }] });
  const file = path.join(state.inbox, `${id}.request.json`);
  const old = host.publishHandoff("TRIGGER", file);
  const active = host.publishHandoff("TRIGGER", file);
  const receipt = { session_id: host.request.session_id, request_id: id, dispatch_id: old.dispatch_id,
    claim_id: "old-claim", stage: "publishing", completed_sources: ["S1"],
    accepted_at: active.started_at, updated_at: active.started_at };
  state.write(`.${id}.progress.json`, receipt);
  assert.equal(host.completedTiming(id, true), null, "A retry must not inherit the old claim's timing");
  const accepted = { ...receipt, dispatch_id: active.dispatch_id, claim_id: "actual-claim" };
  state.write(`.${id}.progress.json`, { ...accepted, stage: "accepted", completed_sources: [] });
  assert.equal(host.completedTiming(id, true), null);
  state.write(`.${id}.progress.json`, accepted);
  assert.equal(host.completedTiming(id, false), null);
  const timing = host.completedTiming(id, true);
  assert.equal(timing.waitingMs, 0);
  assert.ok(timing.processingMs >= 0);
  assert.equal(host.completedTiming(id, true), null, "A duplicate filesystem notice is not another completed task");
});

test("managed listener host marks a killed child offline and never rewrites another session",
  { skip: process.platform !== "win32" }, async (t) => {
    const state = fixture(t);
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
    state.confirm();
    const errors = [];
    const host = new ListenerHost({
      inbox: state.inbox,
      script: path.join(__dirname, "..", "scripts", "listen-copilot.ps1"),
      pollMilliseconds: 50,
      onEvent: () => assert.fail("Confirmed idle listener must not dispatch a handoff"),
      onError: (error) => errors.push(error),
    });
    t.after(() => host.stop());
    host.start();
    await until(() => state.connection.readStatus().connection_state === "connected");
    host.child.kill();
    await host.finished;
    assert.equal(host.phase, "error");
    const status = state.connection.readStatus();
    assert.equal(status.connection_state, "error");
    assert.match(status.message, /监听器未就绪/);
    assert.equal(errors.length, 1);
    assert.equal(fs.existsSync(path.join(state.inbox, ".listener_alive")), false);
    const next = new BackendConnection(state.inbox);
    next.start(ownerCreatedAt, { executionMode: "app-owned" });
    state.write(".status.json", { session_id: next.sessionId, message: "replacement marker" });
    host.fail(new Error("late event"));
    host.reconcile();
    assert.equal(host.child, null);
    assert.equal(JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8")).message,
      "replacement marker");
  });

test("session watch returns an unclaimed handoff to the current conversation only", { skip: process.platform !== "win32" }, (t) => {
  const state = fixture(t, { dataLayout: true, prefix: "wcca-中文任务-" });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  state.acknowledge();
  const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {} });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  state.write("abcdef123456.request.json", { sources: [{ id: "S1" }] });
  const dispatch = host.publishHandoff("TRIGGER", path.join(state.inbox, "abcdef123456.request.json"));
  const invoke = (mode, extra = []) => {
    const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", mode,
      "-DataRoot", path.dirname(state.inbox), "-SessionId", state.connection.sessionId, ...extra],
    { encoding: "utf8", timeout: 10000 });
    assert.match(output, /^[\x00-\x7f]*$/);
    return JSON.parse(output.trim());
  };
  const notification = invoke("Watch", ["-WatchSeconds", "1"]);
  assert.equal(notification.result, "TRIGGER");
  assert.equal(notification.request_id, "abcdef123456");
  assert.equal(notification.dispatch_id, dispatch.dispatch_id);
  assert.equal(notification.session_id, state.connection.sessionId);
  assert.equal(notification.request_file, path.join(state.inbox, "abcdef123456.request.json"));
  assert.equal(Date.parse(notification.acceptance_deadline_at), Date.parse(dispatch.acceptance_deadline_at));
  assert.ok(Date.parse(notification.watch_detected_at) >= Date.parse(dispatch.started_at));
  assert.ok(Date.parse(notification.watch_detected_at) < Date.parse(notification.acceptance_deadline_at));
  assert.equal(fs.existsSync(path.join(state.inbox, ".abcdef123456.progress.json")), false,
    "A notification must not pretend the Agent has claimed the task");
  invoke("Claim", ["-RequestId", "abcdef123456", "-DispatchId", dispatch.dispatch_id]);
  assert.equal(invoke("Watch", ["-WatchSeconds", "1"]).result, "WAIT_TIMEOUT");
  state.connection.close();
  assert.equal(invoke("Watch", ["-WatchSeconds", "1"]).result, "STOPPED");
});

test("session watch has one bounded waiter and releases its lock when the application closes", { skip: process.platform !== "win32", timeout: 20000 }, async (t) => {
  const state = fixture(t, { dataLayout: true });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  const args = ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", "Watch",
    "-DataRoot", path.dirname(state.inbox), "-SessionId", state.connection.sessionId, "-WatchSeconds", "10"];
  const active = spawn("powershell.exe", args);
  state.children.push(active);
  let output = "";
  active.stdout.on("data", chunk => { output += chunk; });
  active.stderr.on("data", chunk => { output += chunk; });
  const finished = new Promise((resolve, reject) => {
    active.once("error", reject);
    active.once("close", resolve);
  });
  await until(() => fs.existsSync(path.join(state.inbox, ".conversation-watch.lock")));
  const duplicate = JSON.parse(execFileSync("powershell.exe", args, { encoding: "utf8", timeout: 10000 }).trim());
  assert.equal(duplicate.result, "ALREADY_WATCHING");
  state.connection.close();
  assert.equal(await finished, 0, output);
  assert.equal(JSON.parse(output.trim()).result, "STOPPED");
  fs.rmSync(path.join(state.inbox, ".conversation-watch.lock"));
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  const reusedArgs = args.map(argument => argument === duplicate.session_id ? state.connection.sessionId : argument);
  reusedArgs[reusedArgs.length - 1] = "1";
  assert.equal(JSON.parse(execFileSync("powershell.exe", reusedArgs,
    { encoding: "utf8", timeout: 10000 }).trim()).result, "WAIT_TIMEOUT");
});

test("session watch stops for a replaced owner without touching the new session", { skip: process.platform !== "win32", timeout: 15000 }, async (t) => {
  const state = fixture(t, { dataLayout: true });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  const active = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
    path.resolve(__dirname, "..", "scripts", "wcca-session.ps1"), "-Mode", "Watch",
    "-DataRoot", path.dirname(state.inbox), "-SessionId", state.connection.sessionId, "-WatchSeconds", "10"]);
  state.children.push(active);
  let output = "";
  active.stdout.on("data", chunk => { output += chunk; });
  active.stderr.on("data", chunk => { output += chunk; });
  const finished = new Promise((resolve, reject) => {
    active.once("error", reject);
    active.once("close", resolve);
  });
  await until(() => fs.existsSync(path.join(state.inbox, ".conversation-watch.lock")));
  const next = new BackendConnection(state.inbox);
  next.start(ownerCreatedAt, { executionMode: "app-owned" });
  state.write(".status.json", { session_id: next.sessionId, message: "replacement marker" });
  assert.equal(await finished, 0, output);
  assert.equal(JSON.parse(output.trim()).result, "STOPPED");
  assert.equal(JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8")).message,
    "replacement marker");
});

test("task claim verifies the live handoff with no engine check and serializes duplicate takeover", { skip: process.platform !== "win32", timeout: 20000 }, async (t) => {
  const state = fixture(t, { dataLayout: true, prefix: "wcca-认领-" });
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" }); state.acknowledge();
  const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {} });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  state.write("abcdef123456.request.json", { type: "joint", sources: [{ id: "S1" }, { id: "S2" }] });
  host.phase = "processing";
  const dispatch = host.publishHandoff("TRIGGER", path.join(state.inbox, "abcdef123456.request.json"));
  const extra = ["-RequestId", "abcdef123456", "-DispatchId", dispatch.dispatch_id,
    "-InstallationRoot", path.dirname(state.inbox)];
  const invoke = (mode, values = []) => invokeSession(state, mode, [...extra, ...values]);
  fs.rmSync(path.join(state.inbox, ".copilot-confirmation.json"));
  assert.equal(invoke("Claim").result, "TASK_INACTIVE", "A live process and lease alone do not prove a confirmed connection");
  assert.equal(fs.existsSync(path.join(state.inbox, ".abcdef123456.progress.json")), false);
  const confirmedAt = state.confirm();
  state.write(".connection-ack.json", {
    protocol_version: 2, stage: "ready", session_id: state.connection.sessionId,
    listener_id: "fixture-listener", copilot_confirmed_at: confirmedAt, responded_at: confirmedAt,
  });
  const execute = promisify(execFile);
  const results = await Promise.all([0, 1].map(async () => {
    const started = performance.now();
    const { stdout } = await execute("powershell.exe", sessionArgs(state, "Claim", extra), { encoding: "utf8", timeout: 5000 });
    assert.match(stdout, /^[\x00-\x7f]*$/);
    const receipt = JSON.parse(stdout.trim());
    t.diagnostic(`${receipt.result}: ${Math.round(performance.now() - started)} ms including PowerShell launch`);
    return receipt;
  }));
  assert.deepEqual(results.map(receipt => receipt.result).sort(), ["ALREADY_CLAIMED", "CLAIMED"]);
  const claim = results.find(receipt => receipt.result === "CLAIMED");
  assert.equal(claim.session_id, state.connection.sessionId);
  assert.equal(claim.dispatch_id, dispatch.dispatch_id);
  assert.equal(claim.request_file, path.join(state.inbox, "abcdef123456.request.json"));
  assert.equal(claim.task_type, "joint");
  assert.equal(claim.total, 2);
  assert.ok(Date.parse(claim.accepted_at) < Date.parse(dispatch.acceptance_deadline_at));
  assert.equal(fs.existsSync(path.join(state.inbox, ".startup-check.json")), false);
  invoke("Progress", ["-ClaimId", claim.claim_id, "-Stage", "source_complete", "-SourceId", "S1"]);
  host.reconcile();
  const status = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.equal(status.task_progress.stage, "source_complete");
  assert.deepEqual(status.task_progress.completed_sources, ["S1"]);
  state.connection.close();
  assert.equal(invoke("Claim").result, "STOPPED");
  assert.equal(invoke("Progress", ["-ClaimId", claim.claim_id, "-Stage", "building_model"]).result, "STOPPED");
});

test("a claimed circuit page can be inspected with overlapping native-resolution crops without using BOM pages",
  { skip: process.platform !== "win32", timeout: 35000 }, (t) => {
    const state = fixture(t, { dataLayout: true, prefix: "wcca-局部图-" });
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
    state.acknowledge();
    const requestId = "abcdef123456";
    const sources = [
      { id: "S123456abcdef", purpose: "circuit", file: "sources\\123456abcdef.png", width: 2160, height: 1368 },
      { id: "S000000abcdef", purpose: "bom", file: "sources\\000000abcdef.png", width: 2160, height: 1368 },
    ];
    const archive = path.join(path.dirname(state.inbox), "copilot_outbox", requestId);
    fs.mkdirSync(path.join(archive, "sources"), { recursive: true });
    fs.writeFileSync(path.join(archive, "task.json"), JSON.stringify({ fingerprint: requestId, sources }));
    const image = path.join(archive, sources[0].file);
    const literal = name => `'${name.replaceAll("'", "''")}'`;
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      Add-Type -AssemblyName System.Drawing;
      $bitmap = [Drawing.Bitmap]::new(2160, 1368);
      try { $bitmap.SetPixel(717, 21, [Drawing.Color]::Blue);
        $bitmap.Save(${literal(image)}, [Drawing.Imaging.ImageFormat]::Png) }
      finally { $bitmap.Dispose() }
    `], { timeout: 8000 });
    const original = fs.readFileSync(image);
    fs.copyFileSync(image, path.join(archive, sources[1].file));
    const requestName = requestId + ".request.json";
    state.write(requestName, { type: "joint", fingerprint: requestId, sources });
    const host = new ListenerHost({ inbox: state.inbox, script: "unused", onEvent: () => {} });
    host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
    const dispatch = host.publishHandoff("TRIGGER", path.join(state.inbox, requestName));
    const baseArgs = ["-RequestId", requestId, "-DispatchId", dispatch.dispatch_id];
    const claim = invokeSession(state, "Claim", baseArgs);
    const read = (sourceId, claimId = claim.claim_id) =>
      invokeSession(state, "ImageDetails", [...baseArgs, "-ClaimId", claimId, "-SourceId", sourceId]);
    assert.throws(() => read(sources[0].id, "wrong-claim"), err =>
      /does not belong to the active task claim/.test(String(err.stdout)));
    assert.throws(() => read(sources[1].id), err => /requires a circuit source/.test(String(err.stdout)));
    const details = read(sources[0].id);
    assert.equal(details.result, "IMAGE_DETAILS");
    assert.equal(details.source_id, sources[0].id);
    assert.equal(details.tiles.length, 6);
    assert.equal(Math.max(...details.tiles.map(({ rect: [x, , width] }) => x + width)), 2160);
    assert.equal(Math.max(...details.tiles.map(({ rect: [, y, , height] }) => y + height)), 1368);
    for (const tile of details.tiles) {
      const png = fs.readFileSync(tile.image);
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], tile.rect.slice(2));
    }
    const [left, right] = details.tiles;
    assert.ok(left.rect[0] + left.rect[2] > right.rect[0], "Adjacent tiles overlap so wires at a seam remain visible");
    const colors = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      Add-Type -AssemblyName System.Drawing;
      ${[left, right].map(tile => `$tile = [Drawing.Bitmap]::new(${literal(tile.image)});
        try { $tile.GetPixel(${717 - tile.rect[0]}, ${21 - tile.rect[1]}).B } finally { $tile.Dispose() };`).join("\n")}
    `], { encoding: "utf8", timeout: 8000 });
    assert.deepEqual(colors.trim().split(/\s+/), ["255", "255"], "The same original pixel maps to both crops");
    assert.deepEqual(fs.readFileSync(image), original);
    state.connection.close();
    assert.equal(read(sources[0].id).result, "STOPPED");
  });

test("session record reads do not block atomic updates", { skip: process.platform !== "win32", timeout: 15000 }, async (t) => {
  const state = fixture(t, { dataLayout: true });
  const home = path.resolve(__dirname, "..", "..");
  const results = Array.from({ length: 3 }, () => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.join(home, "app", "scripts", "wcca-session.ps1"), "-Mode", "Inspect",
      "-InstallationRoot", home, "-DataRoot", path.dirname(state.inbox),
      "-SessionId", state.connection.sessionId]);
    state.children.push(child);
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    return new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve({ code, output }));
    });
  });
  let published = 0;
  const errors = [];
  const publisher = setInterval(() => {
    try {
      state.connection.start(ownerCreatedAt);
      published++;
    } catch (error) {
      errors.push(error.code);
    }
  }, 3);
  try {
    for (const result of await Promise.all(results)) {
      assert.equal(result.code, 0, result.output);
      assert.equal(JSON.parse(result.output.trim()).result, "CONFIRM_REQUIRED");
    }
    assert.ok(published > 10, "The readers must overlap actual atomic publications");
    assert.deepEqual(errors, [], "Session inspection must not prevent atomic publication");
  } finally {
    clearInterval(publisher);
  }
});

test("session publication retries transient Windows replace failures", { skip: process.platform !== "win32" }, (t) => {
  const state = fixture(t);
  const file = path.join(state.inbox, ".connection.json");
  const rename = fs.renameSync;
  let blocked = true;
  fs.renameSync = (source, target) => {
    if (target === file && blocked) {
      blocked = false;
      throw Object.assign(new Error("temporary reader lock"), { code: "EPERM" });
    }
    return rename(source, target);
  };
  try {
    assert.doesNotThrow(() => state.connection.start(ownerCreatedAt));
    const request = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(request.session_id, state.connection.sessionId);
    assert.equal(request.state, "open");
    assert.equal(fs.readdirSync(state.inbox).some(name => name.endsWith(".tmp")), false);
  } finally {
    fs.renameSync = rename;
  }
});

test("session publication fails explicitly and preserves the previous record under a persistent lock",
  { skip: process.platform !== "win32" }, (t) => {
    const state = fixture(t);
    const file = path.join(state.inbox, ".connection.json");
    const previous = fs.readFileSync(file, "utf8");
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (target === file) throw Object.assign(new Error("persistent reader lock"), { code: "EPERM" });
      return rename(source, target);
    };
    try {
      assert.throws(() => state.connection.start(ownerCreatedAt), /persistent reader lock/);
      assert.equal(fs.readFileSync(file, "utf8"), previous);
      assert.equal(fs.readdirSync(state.inbox).some(name => name.endsWith(".tmp")), false);
    } finally {
      fs.renameSync = rename;
    }
  });

test("session command checks installation and requires explicit per-session confirmation",
  { skip: process.platform !== "win32" }, (t) => {
    const state = fixture(t, { dataLayout: true });
    const home = path.resolve(__dirname, "..", "..");
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned", installationRoot: home });
    const command = (mode, extra = []) => {
      try {
        const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
          path.join(home, "app", "scripts", "wcca-session.ps1"), "-Mode", mode,
          "-Home", home, "-DataRoot", path.dirname(state.inbox),
          "-SessionId", state.connection.sessionId, "-WaitSeconds", "0", ...extra],
        { encoding: "utf8", timeout: 15000 });
        return { code: 0, payload: JSON.parse(output.trim()) };
      } catch (error) {
        return { code: error.status, payload: JSON.parse(error.stdout.trim()) };
      }
    };
    const inspected = command("Inspect");
    assert.equal(inspected.code, 0, JSON.stringify(inspected.payload));
    assert.equal(inspected.payload.result, "CONFIRM_REQUIRED");
    assert.equal(inspected.payload.engine_health, "PASS");
    assert.equal(fs.existsSync(path.join(state.inbox, ".copilot-confirmation.json")), false);
    const rejected = command("Confirm");
    assert.equal(rejected.code, 1);
    assert.equal(rejected.payload.result, "ERROR");
    const confirmed = command("Confirm", ["-CopilotConfirmed"]);
    assert.equal(confirmed.code, 0, JSON.stringify(confirmed.payload));
    assert.equal(confirmed.payload.result, "AWAITING_LISTENER");
    const record = JSON.parse(fs.readFileSync(path.join(state.inbox, ".copilot-confirmation.json"), "utf8"));
    assert.equal(record.session_id, state.connection.sessionId);
    const control = JSON.parse(fs.readFileSync(path.join(state.inbox, ".listener-control.json"), "utf8"));
    assert.equal(control.action, "rearm");
    assert.equal(control.owner_pid, process.pid);
    state.connection.close();
    const stopped = command("Inspect");
    assert.equal(stopped.payload.result, "STOPPED");
  });

test("a managed listener failure before any acknowledgement reaches the UI and session commands",
  { skip: process.platform !== "win32", timeout: 25000 }, async (t) => {
    const state = fixture(t, { dataLayout: true });
    const home = path.resolve(__dirname, "..", "..");
    state.connection.start(ownerCreatedAt, { executionMode: "app-owned", installationRoot: home });
    state.write(".status.json", { session_id: "previous-session", system_state: "error",
      task_progress: { stage: "error" }, message: "previous task should not affect startup" });
    assert.equal(state.connection.readStatus().connection_state, "connecting");

    const host = new ListenerHost({ inbox: state.inbox,
      script: path.join(state.inbox, "missing-startup-listener.ps1"), onEvent: () => {} });
    t.after(() => host.stop());
    host.start();
    await host.finished;
    assert.equal(fs.existsSync(path.join(state.inbox, ".connection-ack.json")), false);
    const status = state.connection.readStatus();
    assert.equal(status.connection_state, "error");
    assert.match(status.message, /missing-startup-listener\.ps1/);
    assert.doesNotMatch(status.message, /previous task/);

    for (const [mode, extra] of [
      ["Confirm", ["-CopilotConfirmed", "-WaitSeconds", "0"]],
      ["Watch", ["-WatchSeconds", "1"]],
    ]) {
      assert.throws(() => invokeSession(state, mode, extra), error => {
        const result = JSON.parse(error.stdout.trim());
        return error.status === 1 && result.result === "ERROR" && /missing-startup-listener\.ps1/.test(result.message);
      }, `${mode} must not mistake a broken listener for a successful or pending connection`);
    }
  });

test("managed host can publish failure over a corrupt status without leaking the original error", (t) => {
  const state = fixture(t);
  state.connection.start(ownerCreatedAt, { executionMode: "app-owned" });
  const errors = [];
  const host = new ListenerHost({ inbox: state.inbox, script: "unused",
    onEvent: () => {}, onError: (error) => errors.push(error) });
  host.request = JSON.parse(fs.readFileSync(path.join(state.inbox, ".connection.json"), "utf8"));
  fs.writeFileSync(path.join(state.inbox, ".status.json"), "{broken");
  assert.doesNotThrow(() => host.fail(new Error("dispatch failed")));
  const status = JSON.parse(fs.readFileSync(path.join(state.inbox, ".status.json"), "utf8"));
  assert.equal(status.system_state, "error");
  assert.match(status.message, /dispatch failed/);
  assert.equal(status.vscode_side.listener_alive, false);
  assert.equal(errors.length, 1);
});

test("integration replaces an unmanaged same-name Skill with an exact backup and preserves user data",
  { skip: process.platform !== "win32" }, (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-install-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const home = path.join(root, "Program Files", "WCCA's Agent", "resources", "wcca");
    const registration = path.join(root, "profile", "AppData", "WCCA-Agent");
    const skills = path.join(root, "profile", ".copilot", "skills");
    for (const file of ["app/scripts/wcca-session.ps1", "python/python.exe", "engine/main.py"]) {
      const target = path.join(home, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "fixture");
    }
    fs.writeFileSync(path.join(home, "app", "scripts", "wcca-session.ps1"),
      "param([string]$Mode)\n@{ mode = $Mode; script = $PSCommandPath } | ConvertTo-Json -Compress\n");
    const templateDirectory = path.join(home, "skill-dist", "circuit-wcca-loop");
    fs.mkdirSync(templateDirectory, { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, "..", "..", "skill-dist", "circuit-wcca-loop", "SKILL.md"),
      path.join(templateDirectory, "SKILL.md"));
    const executable = path.join(root, "Program Files", "WCCA's Agent", "WCCA Agent.exe");
    fs.writeFileSync(executable, "fixture");
    const run = (remove = false, skillsRoot = skills) => execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      path.resolve(__dirname, "..", "scripts", "install-integration.ps1"),
      "-InstallationRoot", home, "-Executable", executable,
      "-RegistrationRoot", registration, "-SkillsRoot", skillsRoot, ...(remove ? ["-Remove"] : [])],
    { encoding: "utf8", timeout: 10000 });
    assert.equal(JSON.parse(run()).result, "INSTALLED");
    const skillPath = path.join(skills, "circuit-wcca-loop", "SKILL.md");
    const skill = fs.readFileSync(skillPath, "utf8");
    assert.equal(skill.includes("__WCCA_SESSION_SCRIPT__"), false);
    assert.ok(skill.includes("WCCA''s Agent"), "PowerShell literal paths must escape apostrophes");
    const prepare = [...skill.matchAll(/```powershell\r?\n([\s\S]*?)```/g)].find(([, code]) => code.includes("-Mode Prepare"))?.[1];
    assert.ok(prepare, "Installed Skill must provide an executable Prepare block");
    const prepareResult = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", prepare],
      { encoding: "utf8", timeout: 10000 });
    assert.deepEqual(JSON.parse(prepareResult), { mode: "Prepare", script: path.join(home, "app", "scripts", "wcca-session.ps1") });
    assert.equal(JSON.parse(run()).result, "INSTALLED", "Reinstallation is idempotent");
    const userData = path.join(registration, "data", "user.json");
    fs.mkdirSync(path.dirname(userData), { recursive: true });
    fs.writeFileSync(userData, "preserve me");
    assert.equal(JSON.parse(run(true)).data_preserved, true);
    assert.equal(fs.readFileSync(userData, "utf8"), "preserve me");
    assert.equal(fs.existsSync(skillPath), false);
    const original = Buffer.from("\uFEFFuser-managed skill\r\n");
    fs.writeFileSync(skillPath, original);
    const companion = path.join(path.dirname(skillPath), "reference.md");
    fs.writeFileSync(companion, "preserve local references");
    const replaced = JSON.parse(run());
    assert.equal(replaced.result, "INSTALLED");
    assert.equal(fs.readFileSync(skillPath, "utf8"), skill);
    assert.equal(path.dirname(replaced.backup_path), path.dirname(skillPath));
    assert.equal(path.extname(replaced.backup_path), ".bak");
    assert.deepEqual(fs.readFileSync(replaced.backup_path), original);
    assert.equal(JSON.parse(run()).backup_path, null, "Managed upgrades do not create more backups");
    assert.deepEqual(fs.readdirSync(path.dirname(skillPath)).filter((file) => file.endsWith(".bak")),
      [path.basename(replaced.backup_path)]);
    assert.equal(JSON.parse(run(true)).data_preserved, true);
    assert.equal(fs.existsSync(skillPath), false);
    assert.deepEqual(fs.readFileSync(replaced.backup_path), original);
    assert.equal(fs.readFileSync(companion, "utf8"), "preserve local references");
    assert.equal(fs.readFileSync(userData, "utf8"), "preserve me");

    const linkedSkills = path.join(root, "linked-skills");
    const externalSkill = path.join(root, "external-skill");
    fs.mkdirSync(linkedSkills);
    fs.mkdirSync(externalSkill);
    fs.writeFileSync(path.join(externalSkill, "SKILL.md"), original);
    fs.symlinkSync(externalSkill, path.join(linkedSkills, "circuit-wcca-loop"), "junction");
    assert.throws(() => run(false, linkedSkills), (error) =>
      error.status === 1 && /Skill filesystem links/.test(JSON.parse(error.stdout).message));
    assert.deepEqual(fs.readFileSync(path.join(externalSkill, "SKILL.md")), original);
  });

test("frequent heartbeat updates never expose an empty file or disconnect active submissions",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    f.confirm();
    const active = launchListener(f, 5);
    await until(() => f.connection.readStatus().connection_state === "connected");
    const before = fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8");
    const deadline = Date.now() + 1000;
    let reads = 0;
    while (Date.now() < deadline) {
      const status = f.connection.readStatus();
      assert.equal(status.connection_state, "connected", status.message);
      const heartbeat = fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8");
      assert.ok(Number.isFinite(Date.parse(heartbeat)), "Heartbeat must always be a complete ISO timestamp");
      reads++;
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.ok(reads > 20);
    assert.notEqual(fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8"), before);
    f.connection.close();
    assert.equal(await active.finished, 0, active.output());
  });

test("real listener detects an owning process crash without a close signal",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    f.children.push(owner);
    const request = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
    f.write(".connection.json", {
      ...request, owner_pid: owner.pid,
      owner_started_at: new Date(creationTime(owner.pid)).toISOString(),
    });
    f.confirm();
    const active = launchListener(f);
    await until(() => f.connection.readStatus().connection_state === "connected");
    const exited = new Promise((resolve) => owner.once("exit", resolve));
    owner.kill();
    await exited;
    assert.equal(await active.finished, 0, active.output());
    assert.match(active.output(), /STOPPED:/);
    assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  });

test("real listener rejects reused process IDs and preserves replacement session markers",
  { skip: process.platform !== "win32" }, async (t) => {
    const f = fixture(t);
    const request = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
    f.write(".connection.json", {
      ...request, owner_started_at: new Date(ownerCreatedAt - 1000).toISOString(),
    });
    const wrongIdentity = launchListener(f);
    assert.equal(await wrongIdentity.finished, 0, wrongIdentity.output());
    assert.match(wrongIdentity.output(), /STOPPED:/);
    assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);

    f.write(".connection.json", request);
    f.confirm();
    const active = launchListener(f);
    await until(() => f.connection.readStatus().connection_state === "connected");
    const next = new BackendConnection(f.inbox);
    next.start(ownerCreatedAt);
    f.write(".status.json", { session_id: next.sessionId, message: "new session marker" });
    fs.writeFileSync(path.join(f.inbox, ".listener_alive"), "new heartbeat marker");
    assert.equal(await active.finished, 0, active.output());
    assert.match(active.output(), /STOPPED: Application session was replaced/);
    assert.equal(fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8"), "new heartbeat marker");
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.inbox, ".status.json"), "utf8")).session_id,
      next.sessionId);
  });
