const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");
const { VERSION: RECOGNITION_VERSION, savedRecognition } = require("./recognition");

const MAX_OUTPUT = 16384;
const CLAIM_WRITE_GRACE_MS = 2000;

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

function progressWriteInFlight(inbox) {
  let descriptor;
  try { descriptor = fs.openSync(path.join(inbox, ".task-progress.lock"), "r"); }
  catch (error) {
    if (error.code === "ENOENT") return false;
    if (error.code === "EBUSY") return true;
    throw error;
  }
  fs.closeSync(descriptor);
  return false;
}

class ListenerHost {
  constructor({ inbox, script, onEvent, onError = () => {},
    pollMilliseconds = 2000, maxSeconds = 28800,
    acceptanceTimeoutMs = 120000 }) {
    this.inbox = inbox;
    this.script = script;
    this.onEvent = onEvent;
    this.onError = onError;
    this.pollMilliseconds = pollMilliseconds;
    this.maxSeconds = maxSeconds;
    this.acceptanceTimeoutMs = acceptanceTimeoutMs;
    this.lastWaitNotice = 0;
    this.request = null;
    this.child = null;
    this.finished = null;
    this.phase = "idle";
    this.closed = false;
    this.launchCount = 0;
    this.dispatchTimings = new Map();
  }

  current() {
    const request = readJson(path.join(this.inbox, ".connection.json"));
    return request && this.request && request.session_id === this.request.session_id &&
      request.state === "open" && request.owner_pid === this.request.owner_pid &&
      request.owner_started_at === this.request.owner_started_at ? request : null;
  }

  writeStatus(status) {
    writeJson(path.join(this.inbox, ".status.json"), status);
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
          const progress = this.publishHandoff(kind, file);
          Promise.resolve(this.onEvent({ kind, file, sessionId: session, dispatchId: progress?.dispatch_id }))
            .catch((error) => {
              if (progress && readJson(path.join(this.inbox, ".status.json"))?.task_progress?.dispatch_id !== progress.dispatch_id) return;
              this.fail(error);
            });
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
    const request = kind === "TRIGGER" ? readJson(file) : null;
    const progress = kind === "TRIGGER" ? {
      request_id: path.basename(file).slice(0, 12), dispatch_id: crypto.randomUUID(),
      task_type: request?.type || "single",
      ...(request?.recognition?.version === RECOGNITION_VERSION ? { gated_recognition: true } : {}),
      stage: "awaiting_acceptance", started_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(),
      acceptance_deadline_at: new Date(now + this.acceptanceTimeoutMs).toISOString(),
      total_sources: request?.sources?.length || 1, completed_sources: [],
      message: request?.type === "parameter_lookup" ? "联网补参任务已排队，等待当前 Copilot 对话查询" : "识别任务已排队，等待当前 Copilot 对话认领",
    } : null;
    this.lastWaitNotice = 0;
    writeJson(statusFile, {
      ...status,
      session_id: this.request.session_id,
      system_state: kind === "TRIGGER" ? "extracting" : "starting_up",
      message: progress?.message || "等待本次启动的显式确认",
      task_progress: progress,
      vscode_side: { ...status.vscode_side, listener_alive: false },
      task_lease: kind === "TRIGGER" ? {
        session_id: this.request.session_id,
        owner_pid: this.request.owner_pid,
        owner_started_at: this.request.owner_started_at,
        request_file: path.basename(file),
        updated_at: new Date(now).toISOString(),
        lifetime: "session",
        expires_at: null,
      } : null,
    });
    fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
    if (progress) {
      this.dispatchTimings.set(progress.request_id, progress);
      if (this.dispatchTimings.size > 32) this.dispatchTimings.delete(this.dispatchTimings.keys().next().value);
    }
    return progress;
  }

  completedTiming(requestId, lookup) {
    const dispatch = this.dispatchTimings.get(requestId);
    if (!dispatch || (dispatch.task_type === "parameter_lookup") !== lookup) return null;
    const receipt = readJson(path.join(this.inbox, `.${requestId}.progress.json`));
    if (!receipt?.claim_id || receipt.stage !== "publishing" || receipt.session_id !== this.request.session_id ||
        receipt.request_id !== requestId || receipt.dispatch_id !== dispatch.dispatch_id ||
        !Array.isArray(receipt.completed_sources) || receipt.completed_sources.length !== dispatch.total_sources ||
        new Set(receipt.completed_sources).size !== dispatch.total_sources) return null;
    const start = Date.parse(dispatch.started_at);
    const deadline = Date.parse(dispatch.acceptance_deadline_at);
    const accepted = Date.parse(receipt.accepted_at);
    const published = Date.parse(receipt.updated_at);
    const finished = Date.now();
    if (!(start <= accepted && accepted < deadline && accepted <= published && published <= finished)) return null;
    this.dispatchTimings.delete(requestId);
    return { waitingMs: accepted - start, processingMs: finished - accepted };
  }

  fail(error, code) {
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
      const status = readJson(statusFile);
      if (status?.session_id === this.request.session_id) previous = status;
    } catch (statusError) {
      if (!(statusError instanceof SyntaxError)) error = new AggregateError([error, statusError], String(error.message || error));
    }
    this.dispatchTimings.delete(previous.task_progress?.request_id);
    try {
      writeJson(statusFile, {
        ...previous, session_id: this.request.session_id, system_state: "error",
        message: String(error.message || error).slice(-4096), task_lease: null,
        task_progress: previous.task_progress ? { ...previous.task_progress, stage: "error",
          ...(code ? { error_code: code } : {}),
          updated_at: new Date().toISOString(), message: String(error.message || error).slice(-4096) } : null,
        vscode_side: { ...previous.vscode_side, listener_alive: false },
      });
      fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
    } catch (publicationError) {
      error = new AggregateError([error, publicationError], "Listener failed and offline status could not be published");
    }
    this.onError(error);
  }

  expireTakeover() {
    this.fail(new Error("两分钟内未收到助手的接管确认，原请求仍保留，请显式重试任务"), "CLAIM_EXPIRED");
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
      const status = this.phase === "error" ? readJson(path.join(this.inbox, ".status.json")) : null;
      if (status?.session_id === this.request.session_id && status.system_state === "error" &&
          status.task_progress?.task_type === "parameter_lookup" && status.task_progress.stage === "error") return;
      this.start();
      return;
    }
    if (this.phase !== "processing") return;
    const status = readJson(path.join(this.inbox, ".status.json"));
    const requestFile = status?.task_lease?.request_file;
    if (requestFile && /^[0-9a-f]{12}\.request\.json$/.test(requestFile) &&
        !fs.existsSync(path.join(this.inbox, requestFile))) {
      if (status.task_progress?.gated_recognition) {
        const model = path.join(path.dirname(this.inbox), "copilot_outbox", requestFile.slice(0, 12), "extraction.json");
        if (fs.existsSync(model) && !savedRecognition(model).published) {
          this.fail(new Error("识图结果绕过了新版验收，请重载 VS Code 后重新提交图纸。原图未被修改"), "UNVERIFIED_EXTRACTION");
          return;
        }
      }
      this.start();
    } else if (status?.task_lease?.lifetime !== "session" && Date.parse(status?.task_lease?.expires_at) <= Date.now()) {
      this.fail(new Error("本次识别已超时，尚未收到完整识别结果；原请求仍保留，请查看最后进度并显式重试识别"));
    } else if (status?.task_progress) {
      const progress = status.task_progress;
      const awaiting = progress.stage === "awaiting_acceptance";
      const startedAt = Date.parse(progress.started_at);
      const deadline = progress.acceptance_deadline_at == null ? startedAt + this.acceptanceTimeoutMs
        : Date.parse(progress.acceptance_deadline_at);
      if (awaiting && !(deadline >= startedAt)) {
        this.fail(new Error("接管截止时间无效")); return;
      }
      const now = Date.now();
      const expired = awaiting && now >= deadline;
      // Check the lock before reading the receipt so a writer finishing between the two cannot be missed.
      const finishingClaim = expired && now < deadline + CLAIM_WRITE_GRACE_MS && progressWriteInFlight(this.inbox);
      const received = readJson(path.join(this.inbox, `.${progress.request_id}.progress.json`));
      if (received?.session_id === this.request.session_id && received.dispatch_id === progress.dispatch_id &&
          received.request_id === progress.request_id && received.claim_id) {
        const stages = ["accepted", "reading_sources", "source_complete", "linking_bom", "building_model", "publishing", "error"];
        if (!stages.includes(received.stage) || !Array.isArray(received.completed_sources)) {
          this.fail(new Error("识别进度回执格式无效")); return;
        }
        if (progress.claim_id && received.claim_id !== progress.claim_id) {
          this.fail(new Error("识别回执不属于已认领该任务的助手")); return;
        }
        const receivedAt = Date.parse(received.updated_at);
        const acceptedAt = Date.parse(received.accepted_at ?? received.updated_at);
        if (!(acceptedAt >= startedAt && acceptedAt <= receivedAt && receivedAt <= Date.now() + 5000)) {
          this.fail(new Error("识别回执时间无效")); return;
        }
        if (awaiting && acceptedAt >= deadline) { this.expireTakeover(); return; }
        if (received.stage === "error") { this.fail(new Error(received.message || "分析助手报告识别失败")); return; }
        if (received.updated_at !== progress.agent_updated_at) {
          const task = readJson(path.join(this.inbox, requestFile));
          const allowed = task.sources?.map(source => source.id) || ["single"];
          if (received.completed_sources.some(id => !allowed.includes(id)) || new Set(received.completed_sources).size !== received.completed_sources.length) {
            this.fail(new Error("识别回执含不属于当前任务的来源")); return;
          }
          const labels = task.type === "parameter_lookup" ? { accepted: "助手已接管联网补参", reading_sources: "正在查询厂家资料",
            source_complete: "已核查一组器件资料", linking_bom: "正在核对型号", building_model: "正在校验参数适用条件",
            publishing: "正在发布联网补参建议" } : { accepted: "分析助手已接管，准备读取资料", reading_sources: "正在读取资料",
            source_complete: "已完成来源核查", linking_bom: "正在关联 BOM 与物理器件",
            building_model: "正在建立电路连接和计算模型", publishing: "正在保存 BOM 与识别模型" };
          const source = task.sources?.find(item => item.id === received.source_id);
          const message = `${labels[received.stage]}${source ? `：${source.name || source.id}` : ""}；已读取 ${received.completed_sources.length}/${progress.total_sources} 个来源`;
          const next = { ...progress, ...received, message, started_at: progress.started_at,
            acceptance_deadline_at: progress.acceptance_deadline_at, agent_updated_at: received.updated_at };
          writeJson(path.join(this.inbox, ".status.json"), { ...status, message, task_progress: next });
          this.lastWaitNotice = Date.now();
          return;
        }
      }
      const elapsed = now - startedAt;
      if (expired) {
        if (!finishingClaim) this.expireTakeover();
        return;
      }
      if (now - Math.max(Date.parse(progress.updated_at), this.lastWaitNotice) >= 30000) {
        const seconds = Math.floor(elapsed / 1000);
        const message = progress.stage === "awaiting_acceptance" ? `等待分析助手接管，已等待 ${seconds} 秒；尚未收到接管确认`
          : `识别仍在等待下一条实际进度，已用时 ${seconds} 秒；已读取 ${progress.completed_sources.length}/${progress.total_sources} 个来源`;
        writeJson(path.join(this.inbox, ".status.json"), { ...status, message });
        this.lastWaitNotice = now;
      }
    }
  }

  retryTask() {
    if (this.closed || !this.current() || this.phase !== "error") throw new Error("当前没有可重试的失败识别任务");
    const status = readJson(path.join(this.inbox, ".status.json"));
    const id = status?.task_progress?.request_id;
    if (status?.task_progress?.task_type === "parameter_lookup") throw new Error("请在档案的联网补参中显式重试资料查询");
    if (!id || !/^[0-9a-f]{12}$/.test(id) || !fs.existsSync(path.join(this.inbox, `${id}.request.json`))) {
      throw new Error("原识别请求已结束或取消，请重新选择资料并开始分析");
    }
    return this.start();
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