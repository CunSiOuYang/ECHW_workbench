const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

test("real Electron startup, card deletion, processing and listener shutdown", { timeout: 60000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-ui-"));
    const env = { ...process.env, WCCA_TEST_DATA: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require("electron"),
      [path.join(__dirname, "..", "test-support", "connection-ui.cjs")],
      { env });
    t.after(() => {
      if (child.exitCode === null) child.kill();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(code, 0, output);
    assert.match(output, /CONNECTION_UI_OK/);
    assert.match(output, /ARCHIVE_DELETION_OK/);
    const inbox = path.join(root, "copilot_inbox");
    const request = JSON.parse(fs.readFileSync(path.join(inbox, ".connection.json"), "utf8"));
    assert.equal(request.state, "closed", "Closing the real window must end its session");
    const monitor = JSON.parse(fs.readFileSync(path.join(root, "shutdown-listener.json"), "utf8"));
    const deadline = Date.now() + 5000;
    while (isRunning(monitor.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(isRunning(monitor.pid), false, "Listener must exit without the fixture killing it");
    assert.equal(fs.existsSync(path.join(inbox, ".listener_alive")), false);
    const status = JSON.parse(fs.readFileSync(path.join(inbox, ".status.json"), "utf8"));
    assert.equal(status.system_state, "stopped");
    assert.equal(status.vscode_side.listener_alive, false);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fs.existsSync(path.join(inbox, ".listener_alive")), false,
      "A late listener tick must not recreate the heartbeat after close");
  });
