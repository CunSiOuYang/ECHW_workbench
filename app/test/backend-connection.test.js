const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { BackendConnection } = require("../backend-connection");

function creationTime(pid) {
  const result = execFileSync("powershell.exe", ["-NoProfile", "-Command",
    `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`],
  { encoding: "utf8" });
  const value = Number(result.trim());
  assert.ok(Number.isFinite(value) && value > 0, "Process creation time must be available");
  return value;
}

const ownerCreatedAt = process.platform === "win32" ? creationTime(process.pid) : Date.now();

function fixture(t) {
  const inbox = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-connection-"));
  const children = [];
  t.after(async () => {
    await Promise.all(children.filter((child) =>
      child.pid && child.exitCode === null && child.signalCode === null)
      .map((child) => new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      })));
    fs.rmSync(inbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const connection = new BackendConnection(inbox);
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

function launchListener(f, pollMilliseconds = 50) {
  const child = spawn("powershell.exe", ["-NoProfile", "-File",
    path.join(__dirname, "..", "scripts", "listen-copilot.ps1"),
    "-Inbox", f.inbox, "-MaxSeconds", "15", "-PollMilliseconds", String(pollMilliseconds)]);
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

test("cached ready and a fresh heartbeat do not unlock a new launch", (t) => {
  const f = fixture(t);
  f.acknowledge("previous-launch");
  assert.equal(f.connection.readStatus().connection_state, "connecting");
  assert.throws(() => f.connection.assertConnected(), /连接确认/);
});

test("Copilot confirmation and a matching rearmed listener open the connection", (t) => {
  const f = fixture(t);
  f.acknowledge();
  assert.equal(f.connection.readStatus().connection_state, "connected");
  assert.equal(f.connection.readStatus().system_state, "ready");
  assert.doesNotThrow(() => f.connection.assertConnected());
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

test("close clears online state, rejects new work and preserves pending requests", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const pending = path.join(f.inbox, "123456abcdef.request.json");
  const image = path.join(f.inbox, "123456abcdef.png");
  f.write("123456abcdef.request.json", { image: path.basename(image) });
  fs.writeFileSync(image, "pending image");
  assert.equal(f.connection.close(), true);
  assert.equal(f.connection.close(), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8")).state, "closed");
  const worker = JSON.parse(fs.readFileSync(path.join(f.inbox, ".status.json"), "utf8"));
  assert.equal(worker.system_state, "stopped");
  assert.equal(worker.vscode_side.listener_alive, false);
  assert.equal(fs.existsSync(path.join(f.inbox, ".listener_alive")), false);
  assert.equal(f.connection.readStatus().connection_state, "disconnected");
  assert.throws(() => f.connection.assertConnected(), /已关闭/);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.readFileSync(image, "utf8"), "pending image");
});

test("an old session cannot close a new session or remove its heartbeat", (t) => {
  const f = fixture(t);
  f.acknowledge();
  const next = new BackendConnection(f.inbox);
  next.start(ownerCreatedAt);
  fs.writeFileSync(path.join(f.inbox, ".listener_alive"), "new session heartbeat");
  assert.equal(f.connection.close(), false);
  const current = JSON.parse(fs.readFileSync(path.join(f.inbox, ".connection.json"), "utf8"));
  assert.equal(current.session_id, next.sessionId);
  assert.equal(current.state, "open");
  assert.equal(fs.readFileSync(path.join(f.inbox, ".listener_alive"), "utf8"), "new session heartbeat");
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
