const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const HEARTBEAT_TTL_MS = 10 * 60 * 1000;
const MANAGED_HEARTBEAT_TTL_MS = 15000;
const MAX_LEGACY_TASK_LEASE_MS = 15 * 60 * 1000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`${path.basename(file)}: ${error.message}`);
  }
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  const retryWait = new Int32Array(new SharedArrayBuffer(4));
  try {
    fs.writeFileSync(temp, JSON.stringify(value), "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        return;
      } catch (error) {
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 19) {
          throw error;
        }
        Atomics.wait(retryWait, 0, 0, 10);
      }
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

class BackendConnection {
  constructor(inbox, { ownedListenerPid = () => null } = {}) {
    this.inbox = inbox;
    this.ownedListenerPid = ownedListenerPid;
    this.sessionId = crypto.randomUUID();
    this.startedAt = null;
    this.sequence = 0;
    this.signature = null;
    this.bootstrapMessage = null;
    this.verifiedListenerId = null;
  }

  start(ownerCreatedAt, { executionMode = "external", installationRoot = null } = {}) {
    if (!Number.isFinite(ownerCreatedAt) || ownerCreatedAt <= 0) {
      throw new Error("无法获取 WCCA 进程创建时间,不能启动监听连接");
    }
    fs.mkdirSync(this.inbox, { recursive: true });
    const cancelled = this.cancelPendingRequests();
    if (cancelled.length) {
      this.bootstrapMessage = `已取消上次遗留的 ${cancelled.length} 项未完成请求,请重新选择并提交需要分析的图纸。`;
    }
    this.startedAt = Date.now();
    this.verifiedListenerId = null;
    writeJson(path.join(this.inbox, ".connection.json"), {
      protocol_version: 2,
      session_id: this.sessionId,
      state: "open",
      owner_pid: process.pid,
      owner_started_at: new Date(ownerCreatedAt).toISOString(),
      created_at: new Date(this.startedAt).toISOString(),
      cancelled_previous_requests: cancelled,
      execution_mode: executionMode,
      installation_root: installationRoot,
      data_root: path.dirname(this.inbox),
    });
  }

  pendingRequests() {
    return fs.readdirSync(this.inbox)
      .filter(name => /^[0-9a-f]{12}\.request\.json$/.test(name))
      .map(name => name.slice(0, 12));
  }

  cancelPendingRequests(fingerprints = this.pendingRequests()) {
    for (const fp of fingerprints) {
      for (const name of [`${fp}.png`, `${fp}.request.json`]) {
        try {
          fs.unlinkSync(path.join(this.inbox, name));
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    return fingerprints;
  }

  close() {
    if (!this.startedAt) return false;
    const file = path.join(this.inbox, ".connection.json");
    const current = readJson(file);
    if (current?.session_id !== this.sessionId || current.state !== "open") return false;
    const statusFile = path.join(this.inbox, ".status.json");
    const previous = readJson(statusFile) || {};
    const pending = this.pendingRequests();
    writeJson(file, {
      ...current, state: "closed", closed_at: new Date().toISOString(),
      cancelled_requests: pending,
    });
    let cancelled = false;
    try {
      this.cancelPendingRequests(pending);
      cancelled = true;
    } finally {
      fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
      writeJson(statusFile, {
        ...previous,
        session_id: this.sessionId,
        system_state: "stopped",
        backlog_count: this.pendingRequests().length,
        message: cancelled ? `软件已关闭,已取消 ${pending.length} 项未完成请求,监听已停用`
          : "软件已关闭,部分请求取消失败,请查看日志;下次启动将再次清理",
        vscode_side: { ...previous.vscode_side, listener_alive: false },
      });
    }
    return true;
  }

  readStatus() {
    let status;
    try {
      status = this.resolveStatus();
    } catch (error) {
      status = {
        connection_state: "error",
        system_state: "error",
        task_state: "unknown",
        backlog_count: 0,
        message: `后端状态读取失败: ${error.message}`,
      };
    }
    const signature = JSON.stringify(status);
    if (signature !== this.signature) {
      this.signature = signature;
      this.sequence++;
    }
    return { ...status, session_id: this.sessionId, sequence: this.sequence };
  }

  resolveStatus() {
    const pending = this.pendingRequests().length;
    const waiting = {
      connection_state: "connecting",
      system_state: "starting_up",
      task_state: pending ? "queued" : "idle",
      backlog_count: pending,
      startup_dispatched: false,
      message: this.bootstrapMessage || "正在请求 Copilot 实际确认本次启动,确认前暂不可操作...",
    };
    const request = readJson(path.join(this.inbox, ".connection.json"));
    if (this.startedAt && (request?.session_id !== this.sessionId || request.state !== "open")) {
      return {
        ...waiting,
        connection_state: "disconnected",
        system_state: "stopped",
        message: "本次软件会话已关闭或被替换,监听已停用",
      };
    }
    const ack = readJson(path.join(this.inbox, ".connection-ack.json"));
    const managed = request?.execution_mode === "app-owned";
    const statusFile = path.join(this.inbox, ".status.json");
    const managedWorker = this.startedAt && managed ? readJson(statusFile) : null;
    if (managedWorker?.session_id === this.sessionId &&
        managedWorker.system_state === "error" && !managedWorker.task_progress) {
      return {
        ...waiting,
        connection_state: "error",
        system_state: "error",
        message: `监听器未就绪：${managedWorker.message || "请查看运行日志"}`,
      };
    }
    // A previous launch's ready file or heartbeat cannot acknowledge this launch.
    if (!this.startedAt || ack?.session_id !== this.sessionId) return waiting;
    const respondedAt = Date.parse(ack.responded_at);
    const now = Date.now();
    if (ack.protocol_version !== 2 || !ack.listener_id || !Number.isFinite(respondedAt) ||
        respondedAt < this.startedAt || respondedAt > now + 5000) return waiting;

    const confirmation = readJson(path.join(this.inbox, ".copilot-confirmation.json"));
    const confirmedAt = Date.parse(confirmation?.confirmed_at);
    const confirmed = confirmation?.protocol_version === 2 &&
      confirmation.session_id === this.sessionId &&
      confirmation.confirmed_by === "copilot" &&
      Number.isFinite(confirmedAt) && confirmedAt >= this.startedAt &&
      confirmedAt <= now + 5000;
    if (ack.stage === "awaiting_copilot") {
      return {
        ...waiting,
        connection_state: "confirming",
        task_state: "startup",
        startup_dispatched: true,
        message: confirmed
          ? "Copilot 已确认本次启动,正在等待监听器重新挂载..."
          : "本次启动请求已发送，等待分析助手实际检查并确认...",
      };
    }
    // Both Copilot's per-launch confirmation and a subsequently armed listener are required.
    if (ack.stage !== "ready" || !confirmed ||
        Date.parse(ack.copilot_confirmed_at) !== confirmedAt ||
        respondedAt < confirmedAt) return waiting;

    const worker = managed ? managedWorker : readJson(statusFile);
    const listener = worker?.vscode_side;
    const matchingListener = listener?.listener_id === ack.listener_id;
    // A rearming child writes its status before its new ack. Only a confirmed launch
    // and the live process owned by this app can bridge that publication gap.
    const ownedRearm = managed && this.verifiedListenerId === ack.listener_id &&
      request.owner_pid === process.pid && worker?.session_id === this.sessionId &&
      typeof listener?.listener_id === "string" && listener.listener_id &&
      Number.isSafeInteger(listener.listener_pid) && listener.listener_pid > 0 &&
      listener.listener_pid === this.ownedListenerPid() && ["ready", "extracting"].includes(worker.system_state);
    if (!matchingListener && !ownedRearm) return waiting;
    if (managed && worker.session_id === this.sessionId &&
        worker.system_state === "error" && worker.task_progress?.stage === "error") {
      return { connection_state: "connected", system_state: "error", task_state: "error",
        backlog_count: pending, progress: worker.task_progress, message: `识别未完成：${worker.message}` };
    }
    let heartbeat;
    try {
      heartbeat = Date.parse(fs.readFileSync(
        path.join(this.inbox, ".listener_alive"), "utf8").trim());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const age = now - heartbeat;
    const lease = worker.task_lease;
    const leaseUpdatedAt = Date.parse(lease?.updated_at);
    const leaseExpiresAt = Date.parse(lease?.expires_at);
    const leaseLifetimeValid = lease?.lifetime === "session" && lease.expires_at === null ||
      lease?.lifetime !== "session" && Number.isFinite(leaseExpiresAt) &&
      leaseExpiresAt > now && leaseExpiresAt - leaseUpdatedAt <= MAX_LEGACY_TASK_LEASE_MS;
    const processingLease = managed && worker.session_id === this.sessionId &&
      worker.system_state === "extracting" && lease?.session_id === this.sessionId &&
      lease.owner_pid === request.owner_pid &&
      lease.owner_started_at === request.owner_started_at &&
      Number.isFinite(leaseUpdatedAt) && leaseUpdatedAt >= this.startedAt &&
      leaseUpdatedAt <= now + 5000 && leaseLifetimeValid;
    const listenerAlive = worker.vscode_side.listener_alive === true &&
      Number.isFinite(age) && age >= -5000 &&
      age < (managed ? MANAGED_HEARTBEAT_TTL_MS : HEARTBEAT_TTL_MS);
    if (!listenerAlive && !processingLease) {
      return {
        ...waiting,
        connection_state: "disconnected",
        system_state: "unknown",
        message: "Copilot 连接已中断或心跳已过期,等待监听器重新连接...",
      };
    }
    const states = ["ready", "starting_up", "processing_backlog", "extracting", "error"];
    if (!states.includes(worker.system_state)) {
      throw new Error(`未知后端状态: ${worker.system_state}`);
    }
    if (worker.system_state === "starting_up") return waiting;
    if (matchingListener) this.verifiedListenerId = ack.listener_id;
    const processing = ["processing_backlog", "extracting"].includes(worker.system_state);
    const busy = processing || pending > 0;
    return {
      connection_state: "connected",
      system_state: worker.system_state === "error" ? "error" : busy ? "extracting" : "ready",
      task_state: worker.system_state === "error" ? "error" : processing ? "processing"
        : pending ? "queued" : "idle",
      backlog_count: pending,
      progress: worker.task_progress || null,
      message: processing
        ? `已连接,正在处理任务${pending ? ` (待完成 ${pending} 项)` : ""}。${worker.message || ""}`
        : pending ? `已连接，已提交 ${pending} 项分析任务，等待识别服务接管...`
        : worker.message || "本次连接已确认,可以开始操作",
    };
  }

  assertConnected() {
    const status = this.readStatus();
    if (status.connection_state !== "connected") {
      throw new Error("软件会话已关闭或 Copilot 尚未完成本次连接确认,暂不能提交任务");
    }
  }
}

module.exports = { BackendConnection };
