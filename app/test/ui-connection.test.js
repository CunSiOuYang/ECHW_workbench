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

test("startup publication failure exits instead of leaving a windowless application", { timeout: 15000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-startup-failure-"));
  const env = { ...process.env, WCCA_TEST_DATA: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"),
    [path.join(__dirname, "..", "test-support", "connection-ui.cjs"), "--startup-publication-failure"], { env });
  let output = "";
  t.after(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 1, output);
  assert.match(output, /WCCA startup failed:.*STARTUP_SESSION_LOCK/s);
  assert.doesNotMatch(output, /UnhandledPromiseRejection/);
  assert.equal(isRunning(child.pid), false);
});

for (const managed of [true, false]) {
  test(`${managed ? "Copilot-managed" : "standalone"} bootstrap respects the launch source`,
    { timeout: 20000 }, async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-bootstrap-"));
      const env = { ...process.env, WCCA_TEST_DATA: root };
      delete env.ELECTRON_RUN_AS_NODE;
      const args = [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
        "--bootstrap-only"];
      if (managed) args.push("--copilot-managed");
      const child = spawn(require("electron"), args, { env });
      let output = "";
      t.after(() => {
        if (child.exitCode === null) child.kill();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      });
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      assert.equal(code, 0, output);
      assert.match(output, /BOOTSTRAP_OK/);
      const request = JSON.parse(fs.readFileSync(
        path.join(root, "copilot_inbox", ".connection.json"), "utf8"));
      assert.equal(request.state, "closed");
    });
}

test("real Electron owns listener handoffs and releases the child on shutdown", { timeout: 240000 },
  async (t) => {
    const cycles = Number(process.env.WCCA_LIFECYCLE_CYCLES || 1);
    assert.ok(Number.isInteger(cycles) && cycles >= 1 && cycles <= 10);
    const results = [];
    for (let index = 0; index < cycles; index++) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-owned-"));
      const env = { ...process.env, WCCA_TEST_DATA: root };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(require("electron"),
        [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
          "--app-owned-lifecycle", "--copilot-managed"], { env });
      let output = "";
      t.after(() => {
        if (child.exitCode === null) child.kill();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      });
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const code = await new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", resolve);
      });
      assert.equal(code, 0, output);
      assert.match(output, /APP_OWNED_LIFECYCLE_OK/);
      const listener = JSON.parse(fs.readFileSync(path.join(root, "managed-listener.json"), "utf8"));
      assert.equal(isRunning(listener.pid), false, "Application must reap its listener before exiting");
      const inbox = path.join(root, "copilot_inbox");
      assert.equal(fs.existsSync(path.join(inbox, ".listener_alive")), false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(inbox, ".connection.json"), "utf8")).state,
        "closed");
      results.push(listener);
      console.log(`LIFECYCLE_CYCLE_OK ${index + 1}/${cycles}`);
    }
    console.log("LIFECYCLE_RESOURCES " + JSON.stringify(results));
  });

test("real Electron edits BOM-bound properties and compares immutable analysis rounds", { timeout: 90000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-parameters-"));
  const env = { ...process.env, WCCA_TEST_DATA: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"),
    [path.join(__dirname, "..", "test-support", "connection-ui.cjs"), "--parameter-workflow", "--copilot-managed"], { env });
  let output = "";
  t.after(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject); child.once("exit", resolve);
  });
  assert.equal(code, 0, output);
  assert.match(output, /PARAMETER_WORKFLOW_OK/);
  const listener = JSON.parse(fs.readFileSync(path.join(root, "parameter-listener.json"), "utf8"));
  assert.equal(isRunning(listener.pid), false, "Closing the parameter workflow must reap its owned listener");
  assert.equal(fs.existsSync(path.join(root, "copilot_inbox", ".listener_alive")), false);
});

test("real Electron highlights only diagnosed parameter fields and live condition errors", { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-field-highlights-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--field-highlights-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /FIELD_HIGHLIGHTS_OK/);
});

test("real Electron leaves unresolved inlet wiring read-only while evaluating an independent branch", { timeout: 35000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-manual-inlet-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--unresolved-inlet-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /UNRESOLVED_INLET_OK/);
});

test("real Electron scopes failed research retries and preserves computed results on identical saves", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-scoped-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--scoped-research-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /SCOPED_RESEARCH_SAVE_OK/);
  const listener = JSON.parse(fs.readFileSync(path.join(root, "parameter-listener.json"), "utf8"));
  assert.equal(isRunning(listener.pid), false);
});

for (const [strict, noSupported, title] of [
  [false, false, "real Electron prepares once and delivers reference results and risks only on explicit analysis"],
  [true, false, "real Electron starts strict analysis with missing PDF and BOM conditions, then continues to a readable report"],
  [true, true, "real Electron preserves a multi-page recognition with no supported modules and explicitly delivers an unassessed report"],
]) test(title, { timeout: 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-automatic-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--automatic-assessment", "--copilot-managed", ...(strict ? ["--strict-automatic"] : []),
    ...(noSupported ? ["--no-supported-auto"] : [])], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output);
  assert.match(output, noSupported ? /NO_SUPPORTED_MODULE_ASSESSMENT_OK/ : /AUTOMATIC_ASSESSMENT_OK/);
  const listener = JSON.parse(fs.readFileSync(path.join(root, "parameter-listener.json"), "utf8"));
  assert.equal(isRunning(listener.pid), false);
});

test("real Electron uses the engine supply graph and locates whole modules independently of filters", { timeout: 35000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-supply-flow-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--supply-flow-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /SUPPLY_FLOW_OK/);
});

test("real Electron follows calculation targets and saves only necessary inputs before explicit analysis", { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-route-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--calculation-route-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /CALCULATION_ROUTE_OK/);
});

test("real Electron opts into ideal pass-through only for verified filters and keeps formal results separate", { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-ideal-pass-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--ideal-pass-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /IDEAL_PASS_OK/);
});

test("real Electron restores archives and previews reports without creating requests or rewriting files", { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-read-archive-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--archive-restore-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /ARCHIVE_RESTORE_OK/);
});

test("real Electron groups the drawing library by original file and opens saved scopes read-only", { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-drawing-library-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--drawing-library-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /DRAWING_LIBRARY_OK/);
});

test("real Electron measures PDF preparation for a selection from a fourteen-page document", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-pdf-timing-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--pdf-preparation-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /PDF_PREPARATION_OK/);
  console.log(output.split(/\r?\n/).find(line => line.startsWith("PDF_PREPARE_TIMINGS ")));
});

test("real Electron sends local PDF hints only for submitted sources and falls back to original images", { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-local-pdf-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--local-pdf-hints-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /LOCAL_PDF_HINTS_OK/);
});

test("real Electron follows a printed upstream sheet reference before evaluating the PDF", { timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-pdf-upstream-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--pdf-upstream-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /PDF_UPSTREAM_OK/);
});

test("real Electron reads cached official PDF pages and owns download cancellation and retry", { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-document-ui-"));
  const env = { ...process.env, WCCA_TEST_DATA: root }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"), [path.join(__dirname, "..", "test-support", "connection-ui.cjs"),
    "--parameter-workflow", "--document-only", "--copilot-managed"], { env });
  let output = "";
  t.after(() => { if (child.exitCode === null) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });
  child.stdout.on("data", chunk => { output += chunk; }); child.stderr.on("data", chunk => { output += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0, output); assert.match(output, /DOCUMENT_WORKFLOW_OK/);
  const listener = JSON.parse(fs.readFileSync(path.join(root, "parameter-listener.json"), "utf8"));
  assert.equal(isRunning(listener.pid), false);
});

test("real Electron links analysis issues and schematic flashes", { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-issue-overlay-"));
  const env = { ...process.env, WCCA_TEST_DATA: root };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(require("electron"),
    [path.join(__dirname, "..", "test-support", "connection-ui.cjs"), "--issue-overlay-only"], { env });
  let output = "";
  t.after(() => {
    if (child.exitCode === null) child.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 0, output);
  assert.match(output, /ISSUE_OVERLAY_OK/);
});

test("real Electron PDF selection, background rendering, overlay viewport, archives and shutdown", { timeout: 60000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wcca-ui-"));
    const env = { ...process.env, WCCA_TEST_DATA: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require("electron"),
      [path.join(__dirname, "..", "test-support", "connection-ui.cjs")],
      { env });
    let output = "";
    t.after(() => {
      if (child.exitCode === null) {
        t.diagnostic(output);
        child.kill();
      }
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(code, 0, output);
    assert.match(output, /CONNECTION_UI_OK/);
    assert.match(output, /ARCHIVE_DELETION_OK/);
    assert.match(output, /PREVIEW_SWITCHING_OK/);
    assert.match(output, /JOINT_ANALYSIS_OK/);
    assert.match(output, /PDF_JOINT_OK/);
    assert.match(output, /OVERLAY_VIEWPORT_OK/);
    assert.match(output, /MANY_PAGE_BACKGROUND_OK/);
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
    const cancelled = JSON.parse(fs.readFileSync(path.join(root, "cancelled-on-close.json"), "utf8"));
    assert.deepEqual(new Set(request.cancelled_requests), new Set([cancelled.single, cancelled.joint]));
    assert.equal(fs.readdirSync(inbox).filter(name => name.endsWith(".request.json")).length, 0);
    assert.equal(fs.existsSync(path.join(inbox, cancelled.single + ".png")), false);
    assert.equal(fs.existsSync(cancelled.sourceImage), true);
    assert.equal(fs.existsSync(path.join(root, "copilot_outbox", cancelled.single, "original.png")), true);
    const jointTask = JSON.parse(fs.readFileSync(path.join(cancelled.jointArchive, "task.json"), "utf8"));
    for (const source of jointTask.sources) {
      assert.equal(fs.existsSync(path.join(cancelled.jointArchive, source.file)), true,
        "Closing must not delete joint archive originals");
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(fs.existsSync(path.join(inbox, ".listener_alive")), false,
      "A late listener tick must not recreate the heartbeat after close");
  });
