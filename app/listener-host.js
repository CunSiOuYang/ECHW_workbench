const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const MAX_OUTPUT = 16384;
const MAX_LEASE_MS = 15 * 60 * 1000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function writeJson(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), "utf8");
  fs.renameSync(temporary, file);
}

class ListenerHost {
  constructor({ inbox, script, onEvent, onError = () => {},
    pollMilliseconds = 2000, maxSeconds = 28800, taskLeaseMs = 10 * 60 * 1000 }) {
    if (taskLeaseMs <= 0 || taskLeaseMs > MAX_LEASE_MS) throw new Error("Invalid task lease duration");
    this.inbox = inbox;
    this.script = script;
    this.onEvent = onEvent;
    this.onError = onError;
    this.pollMilliseconds = pollMilliseconds;
    this.maxSeconds = maxSeconds;
    this.taskLeaseMs = taskLeaseMs;
    this.request = null;
    this.child = null;
    this.finished = null;
    this.phase = "idle";
    this.closed = false;
    this.launchCount = 0;
  }

  current() {
    const request = readJson(path.join(this.inbox, ".connection.json"));
    return request && this.request && request.session_id === this.request.session_id &&
      request.state === "open" && request.owner_pid === this.request.owner_pid &&
      request.owner_started_at === this.request.owner_started_at ? request : null;
  }

  consumeControl() {
    const file = path.join(this.inbox, ".listener-control.json");
    const control = readJson(file);
    if (control?.action === "rearm" && control.session_id === this.request.session_id &&
        control.owner_pid === this.request.owner_pid &&
        control.owner_started_at === this.request.owner_started_at) {
      fs.rmSync(file, { force: true });
    }
  }

  start() {
    if (this.closed) return false;
    if (this.child) return false;
    if (!this.request) {
      const request = readJson(path.join(this.inbox, ".connection.json"));
      if (!request || request.state !== "open" || request.execution_mode !== "app-owned" ||
          request.owner_pid !== process.pid) throw new Error("No owned application session");
      this.request = request;
    }
    if (!this.current()) return false;
    this.consumeControl();
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive",
      "-ExecutionPolicy", "Bypass", "-File", this.script, "-Inbox", this.inbox,
      "-MaxSeconds", String(this.maxSeconds), "-PollMilliseconds", String(this.pollMilliseconds)],
    { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.child = child;
    this.phase = "listening";
    this.launchCount++;
    let output = "";
    const collect = (chunk) => { output = (output + chunk.toString("utf8")).slice(-MAX_OUTPUT); };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    this.finished = new Promise((resolve) => {
      let spawnError = null;
      child.once("error", (error) => { spawnError = error; });
      child.once("close", (code, signal) => {
        child.stdout.removeListener("data", collect);
        child.stderr.removeListener("data", collect);
        if (this.child === child) this.child = null;
        const result = { code, signal, output, pid: child.pid };
        try {
          if (this.closed || !this.current()) return;
          if (spawnError || code !== 0) {
            this.fail(spawnError || new Error(`Listener exited (${code ?? signal}): ${output.trim()}`));
            return;
          }
          const session = output.match(/^SESSION:\s*(\S+)\s*$/m)?.[1];
          const event = output.match(/^(STARTUP|TRIGGER|STOPPED):\s*(.+)$/m);
          if (!event || session !== this.request.session_id) {
            this.fail(new Error("Listener returned no matching handoff"));
            return;
          }
          if (event[1] === "STOPPED") {
            this.phase = "stopped";
            return;
          }
          const kind = event[1];
          const file = event[2].trim();
          if (kind === "TRIGGER" && (path.relative(this.inbox, path.dirname(file)) !== "" ||
              !/^[0-9a-f]{12}\.request\.json$/.test(path.basename(file)) || !fs.existsSync(file))) {
            this.fail(new Error("Listener returned an invalid request path"));
            return;
          }
          this.phase = kind === "STARTUP" ? "awaiting_copilot" : "processing";
          this.consumeControl();
          this.publishHandoff(kind, file);
          Promise.resolve(this.onEvent({ kind, file, sessionId: session })).catch((error) => this.fail(error));
        } catch (error) {
          this.fail(error);
        } finally {
          resolve(result);
        }
      });
    });
    return true;
  }

  publishHandoff(kind, file) {
    if (!this.current()) return;
    const statusFile = path.join(this.inbox, ".status.json");
    const status = readJson(statusFile) || {};
    const now = Date.now();
    writeJson(statusFile, {
      ...status,
      session_id: this.request.session_id,
      system_state: kind === "TRIGGER" ? "extracting" : "starting_up",
      message: kind === "TRIGGER" ? "Copilot handoff is pending or processing."
        : "Waiting for explicit Copilot confirmation.",
      vscode_side: { ...status.vscode_side, listener_alive: false },
      task_lease: kind === "TRIGGER" ? {
        session_id: this.request.session_id,
        owner_pid: this.request.owner_pid,
        owner_started_at: this.request.owner_started_at,
        request_file: path.basename(file),
        updated_at: new Date(now).toISOString(),
        expires_at: new Date(now + this.taskLeaseMs).toISOString(),
      } : null,
    });
    fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
  }

  fail(error) {
    if (this.closed) return;
    try {
      if (!this.current()) return;
    } catch (verificationError) {
      this.phase = "error";
      this.onError(new AggregateError([error, verificationError], "Cannot verify the listener session"));
      return;
    }
    this.phase = "error";
    const statusFile = path.join(this.inbox, ".status.json");
    let previous = {};
    try {
      previous = readJson(statusFile) || {};
    } catch (statusError) {
      if (!(statusError instanceof SyntaxError)) error = new AggregateError([error, statusError], String(error.message || error));
    }
    try {
      writeJson(statusFile, {
        ...previous, session_id: this.request.session_id, system_state: "error",
        message: String(error.message || error).slice(-4096), task_lease: null,
        vscode_side: { ...previous.vscode_side, listener_alive: false },
      });
      fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
    } catch (publicationError) {
      error = new AggregateError([error, publicationError], "Listener failed and offline status could not be published");
    }
    this.onError(error);
  }

  reconcile() {
    if (this.closed || this.child || !this.request || !this.current()) return;
    const confirmation = readJson(path.join(this.inbox, ".copilot-confirmation.json"));
    const confirmedAt = Date.parse(confirmation?.confirmed_at);
    const confirmed = confirmation?.protocol_version === 2 &&
      confirmation.session_id === this.request.session_id && confirmation.confirmed_by === "copilot" &&
      confirmedAt >= Date.parse(this.request.created_at) && confirmedAt <= Date.now() + 5000;
    if (this.phase === "awaiting_copilot" && confirmed) {
      this.start();
      return;
    }
    const controlFile = path.join(this.inbox, ".listener-control.json");
    const control = readJson(controlFile);
    if (control?.session_id === this.request.session_id &&
        control.owner_pid === this.request.owner_pid &&
        control.owner_started_at === this.request.owner_started_at && control.action === "rearm" && confirmed) {
      fs.rmSync(controlFile, { force: true });
      this.start();
      return;
    }
    if (this.phase !== "processing") return;
    const status = readJson(path.join(this.inbox, ".status.json"));
    const requestFile = status?.task_lease?.request_file;
    if (requestFile && /^[0-9a-f]{12}\.request\.json$/.test(requestFile) &&
        !fs.existsSync(path.join(this.inbox, requestFile))) {
      this.start();
    } else if (Date.parse(status?.task_lease?.expires_at) <= Date.now()) {
      this.fail(new Error("Copilot handoff lease expired; explicitly reconnect to continue."));
    }
  }

  async stop() {
    this.closed = true;
    this.phase = "stopped";
    const child = this.child;
    if (!child) return;
    const finished = this.finished;
    if (child.exitCode === null && child.signalCode === null) child.kill();
    let timeout;
    try {
      await Promise.race([finished, new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Owned listener did not exit within 3 seconds")), 3000);
      })]);
    } finally {
      clearTimeout(timeout);
    }
  }
}

module.exports = { ListenerHost };