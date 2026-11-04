const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const HEARTBEAT_TTL_MS = 10 * 60 * 1000;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`${path.basename(file)}: ${error.message}`);
  }
}

function writeJson(file, value) {
  const temp = file + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(value), "utf8");
  fs.renameSync(temp, file);
}

class BackendConnection {
  constructor(inbox) {
    this.inbox = inbox;
    this.sessionId = crypto.randomUUID();
    this.startedAt = null;
    this.sequence = 0;
    this.signature = null;
    this.bootstrapMessage = null;
  }

  start(ownerCreatedAt) {
    if (!Number.isFinite(ownerCreatedAt) || ownerCreatedAt <= 0) {
      throw new Error("无法获取 WCCA 进程创建时间,不能启动监听连接");
    }
    fs.mkdirSync(this.inbox, { recursive: true });
    this.startedAt = Date.now();
    writeJson(path.join(this.inbox, ".connection.json"), {
      protocol_version: 2,
      session_id: this.sessionId,
      state: "open",
      owner_pid: process.pid,
      owner_started_at: new Date(ownerCreatedAt).toISOString(),
      created_at: new Date(this.startedAt).toISOString(),
    });
  }

  close() {
    if (!this.startedAt) return false;
    const file = path.join(this.inbox, ".connection.json");
    const current = readJson(file);
    if (current?.session_id !== this.sessionId || current.state !== "open") return false;
    const statusFile = path.join(this.inbox, ".status.json");
    const previous = readJson(statusFile) || {};
    writeJson(file, { ...current, state: "closed", closed_at: new Date().toISOString() });
    writeJson(statusFile, {
      ...previous,
      session_id: this.sessionId,
      system_state: "stopped",
      message: "软件已关闭,监听已停用",
      vscode_side: { ...previous.vscode_side, listener_alive: false },
    });
    fs.rmSync(path.join(this.inbox, ".listener_alive"), { force: true });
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
    const pending = fs.readdirSync(this.inbox)
      .filter((name) => /^[0-9a-f]{12}\.request\.json$/.test(name)).length;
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
          : "本次启动请求已交给 Copilot,等待其实际检查并确认...",
      };
    }
    // Both Copilot's per-launch confirmation and a subsequently armed listener are required.
    if (ack.stage !== "ready" || !confirmed ||
        Date.parse(ack.copilot_confirmed_at) !== confirmedAt ||
        respondedAt < confirmedAt) return waiting;

    const worker = readJson(path.join(this.inbox, ".status.json"));
    if (!worker || worker.vscode_side?.listener_id !== ack.listener_id) return waiting;
    let heartbeat;
    try {
      heartbeat = Date.parse(fs.readFileSync(
        path.join(this.inbox, ".listener_alive"), "utf8").trim());
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const age = now - heartbeat;
    if (worker.vscode_side.listener_alive !== true ||
        !Number.isFinite(age) || age < -5000 || age >= HEARTBEAT_TTL_MS) {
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
    const processing = ["processing_backlog", "extracting"].includes(worker.system_state);
    const busy = processing || pending > 0;
    return {
      connection_state: "connected",
      system_state: worker.system_state === "error" ? "error" : busy ? "extracting" : "ready",
      task_state: worker.system_state === "error" ? "error" : processing ? "processing"
        : pending ? "queued" : "idle",
      backlog_count: pending,
      message: processing
        ? `已连接,正在处理任务${pending ? ` (待完成 ${pending} 项)` : ""}。${worker.message || ""}`
        : pending ? `已连接,已提交 ${pending} 项任务,等待 Copilot 处理...`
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
