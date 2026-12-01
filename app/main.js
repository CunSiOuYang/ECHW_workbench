// Electron 主进程:窗口管理 + 调用 Python WCCA 引擎
const { app, BrowserWindow, ipcMain, dialog, nativeImage, shell } = require("electron");
const { execFile } = require("child_process");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { BackendConnection } = require("./backend-connection");
const { submitJointTask } = require("./joint-task");
const { requestHints, hintSummary } = require("./pdf-evidence");
const { ListenerHost } = require("./listener-host");
const { VERSION: RECOGNITION_VERSION, prepareRecognition, savedRecognition, recognitionSlot, reconcileRecognition } = require("./recognition");
const { WorkspaceStore } = require("./workspace-store");
const { listDrawingLibrary } = require("./drawing-library");
const { ParameterResearch } = require("./parameter-enrichment");
const { LocalDatasheets } = require("./local-datasheet");
const { resolveRuntime, registerRuntime, seedComponentLibrary, appendRuntimeLog } = require("./runtime-layout");

// 交付布局:软件根/ engine/ python/ data/;兼容开发期平铺布局(自动探测)
const ROOT = app.isPackaged ? path.join(process.resourcesPath, "wcca") : path.resolve(__dirname, ".."); // 软件根目录
const pick = (...candidates) => candidates.find((p) => fs.existsSync(p)) || candidates[0];
const ENGINE = pick(path.join(ROOT, "engine"), ROOT); // main.py 所在目录
const runtime = resolveRuntime({
  installationRoot: ROOT, appData: app.getPath("appData"), packaged: app.isPackaged,
  executable: process.execPath, dataOverride: process.env.WCCA_DATA,
  registrationOverride: process.env.WCCA_REGISTRY_ROOT,
});
const DATA_ROOT = runtime.dataRoot;
const workspaceStore = new WorkspaceStore(DATA_ROOT);
const localDatasheets = new LocalDatasheets(workspaceStore);
const EMBEDDED_PYTHON = path.join(ROOT, "python", "python.exe");
const PYTHON = process.env.WCCA_PYTHON ||
  (fs.existsSync(EMBEDDED_PYTHON) ? EMBEDDED_PYTHON : "python");
const INBOX = path.join(DATA_ROOT, "copilot_inbox");
const OUTBOX = path.join(DATA_ROOT, "copilot_outbox");
const LIBRARY = path.join(DATA_ROOT, "library"); // 归档库(长期资产)
let listenerHost = null;
const connection = new BackendConnection(INBOX, { ownedListenerPid: () => {
  const child = listenerHost?.child;
  return child?.exitCode === null && child.signalCode === null ? child.pid : null;
} });
const parameterResearch = new ParameterResearch({ dataRoot: DATA_ROOT, workspaceStore,
  session: () => {
    const file = path.join(INBOX, ".connection.json");
    if (!fs.existsSync(file)) return null;
    const request = JSON.parse(fs.readFileSync(file, "utf8"));
    return request.session_id === connection.sessionId && request.owner_pid === process.pid ? request : null;
  }, onDocumentUpdate: update => {
    for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.send("workspace-document-status", update);
  } });
let shuttingDown = false;

// ---------- 全局图纸索引(data/index.json) ----------
// 每张见过的图一条:{source_path, status: indexed|analyzed, archive: workbench|library|null, first_seen, last_seen}
const INDEX_FILE = path.join(DATA_ROOT, "index.json");

function readIndex() {
  if (!fs.existsSync(INDEX_FILE)) return { version: 1, entries: {} };
  const index = JSON.parse(fs.readFileSync(INDEX_FILE, "utf-8").replace(/^\uFEFF/, ""));
  if (!index || typeof index.entries !== "object" || index.entries === null ||
      Array.isArray(index.entries)) {
    throw new Error("图纸索引格式错误,请先修复索引后再操作");
  }
  return index;
}

function writeIndex(idx) {
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  const temp = INDEX_FILE + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(idx, null, 2), "utf-8");
  const retryWait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(temp, INDEX_FILE);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) ||
          attempt >= 7) throw error;
      if (attempt === 0) console.warn("图纸索引暂被占用,正在重试原子替换:", error.message);
      // Windows scanners can briefly hold the destination without delete sharing.
      Atomics.wait(retryWait, 0, 0, 10);
    }
  }
}

// 登记/更新一条索引(patch 只覆盖传入的字段)
function indexTouch(fp, patch) {
  const idx = readIndex();
  const now = new Date().toISOString();
  const e = idx.entries[fp] || { first_seen: now, status: "indexed", archive: null, source_path: null };
  Object.assign(e, patch, { last_seen: now });
  idx.entries[fp] = e;
  writeIndex(idx);
}

// 图纸内容指纹:SHA256 前 12 位,内容寻址的主键
function fingerprint(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p))
    .digest("hex").slice(0, 12);
}

function readStatus() {
  return connection.readStatus();
}

function logHandoffTiming(sender, requestId, lookup) {
  if (!listenerHost || sender.isDestroyed()) return;
  const phase = lookup ? "资料查询" : "图纸识别";
  try {
    const timing = listenerHost.completedTiming(requestId, lookup);
    if (!timing) return;
    sender.send("log", `[耗时] ${phase} · 等待接管：${timing.waitingMs} ms（派发到认领）\n` +
      `[耗时] ${phase} · 处理：${timing.processingMs} ms（认领到${lookup ? "资料已合并" : "本机收到模型"}）\n`);
  } catch (error) {
    sender.send("log", `[耗时] ${phase}回执无法读取：${error.message}\n`);
  }
}

// 监听 outbox:Copilot 写入 <指纹>/extraction.json 后立即通知界面
function watchOutbox(win) {
  fs.mkdirSync(OUTBOX, { recursive: true });
  const timers = new Map();
  const watcher = fs.watch(OUTBOX, { recursive: true }, (_evt, filename) => {
    if (!filename) return;
    const norm = filename.replace(/\\/g, "/");
    if (/^[0-9a-f]{12}\/bom\.json$/.test(norm)) {
      clearTimeout(timers.get(norm));
      timers.set(norm, setTimeout(() => {
        timers.delete(norm);
        const full = path.join(OUTBOX, norm);
        if (!fs.existsSync(full) || win.isDestroyed()) return;
        try {
          const bom = JSON.parse(fs.readFileSync(full, "utf8"));
          win.webContents.send("log", `[识别] 已收到 BOM：${bom.rows?.length || 0} 条物料记录；等待完整电路模型\n`);
        } catch (error) { win.webContents.send("log", `[识别] BOM 产物暂无法读取：${error.message}\n`); }
      }, 300));
      return;
    }
    // 分析结果文件:外部跑完 WCCA 也推给界面自动叠回图上
    if (/^[0-9a-f]{12}\/wcca\.json$/.test(norm)) {
      clearTimeout(timers.get(norm));
      timers.set(norm, setTimeout(() => {
        const full = path.join(OUTBOX, norm);
        if (fs.existsSync(full) && !win.isDestroyed()) win.webContents.send("wcca-results", full);
        timers.delete(norm);
      }, 300));
      return;
    }
    if (!/^[0-9a-f]{12}\/extraction\.json$/.test(norm)) return;
    clearTimeout(timers.get(norm));
    timers.set(norm, setTimeout(() => {
      timers.delete(norm);
      const full = path.join(OUTBOX, norm);
      if (!fs.existsSync(full)) return;
      try {
        if (!savedRecognition(full).published) return;
      } catch (error) {
        if (!win.isDestroyed()) win.webContents.send("log", `[识别] 无法核验档案：${error.message}\n`);
        return;
      }

      // 从 inbox 把原图复制进档案目录(供叠加视图用)
      const fp = norm.split("/")[0];
      const inboxImg = path.join(INBOX, fp + ".png");
      const outImg = path.join(OUTBOX, fp, "original.png");
      if (fs.existsSync(inboxImg) && !fs.existsSync(outImg)) {
        fs.copyFileSync(inboxImg, outImg);
      }

      indexTouch(fp, { status: "analyzed", archive: "workbench" });
      if (!win.isDestroyed()) {
        try {
          const model = JSON.parse(fs.readFileSync(full, "utf8"));
          logHandoffTiming(win.webContents, fp, false);
          win.webContents.send("log", `[识别] 已收到电路模型：${model.blocks?.length || 0} 个计算模块、${model.inventory?.length || 0} 个独立器件；已进入资料准备\n`);
        } catch (error) { win.webContents.send("log", `[识别] 电路模型无法读取：${error.message}\n`); }
        win.webContents.send("outbox-json", full);
      }
    }, 300)); // 等文件写完
  });
  win.once("closed", () => {
    watcher.close();
    for (const timer of timers.values()) clearTimeout(timer);
  });
}

// 监听状态文件变化,推送给界面
function watchStatus(win) {
  let lastSequence = 0;
  const publish = () => {
    try {
      for (const update of parameterResearch.reconcile()) {
        if (!win.isDestroyed()) {
          logHandoffTiming(win.webContents, update.workspace.enrichment.job.id, true);
          win.webContents.send("workspace-enriched", update);
          win.webContents.send("log", `[补参] 联网查询完成，可靠参数已合并，候选与缺项保留待确认\n`);
        }
      }
      listenerHost?.reconcile();
      if (listenerHost?.phase === "processing" && listenerHost.current()) {
        const monitor = JSON.parse(fs.readFileSync(path.join(INBOX, ".status.json"), "utf8"));
        const recognition = reconcileRecognition(DATA_ROOT, connection.sessionId, monitor, cropRecognition);
        if (recognition && !win.isDestroyed()) {
          const message = recognition.review ? `软件要求复核 ${recognition.regions} 处区域（最多一轮）`
            : `软件验收结束：采用 ${recognition.modules} 个模块，未确认区域单独记录`;
          win.webContents.send("log", `[识别] ${message}\n`);
          if (recognition.review) {
            monitor.message = message;
            monitor.task_progress.message = message;
            listenerHost.writeStatus(monitor);
          }
        }
      }
    } catch (error) {
      listenerHost?.fail(error);
    }
    const status = readStatus();
    if (status.sequence !== lastSequence && !win.isDestroyed()) {
      lastSequence = status.sequence;
      win.webContents.send("status-update", status);
    }
  };
  const timer = setInterval(publish, 1000);
  win.once("closed", () => clearInterval(timer));
}

function createWindow() {
  registerRuntime(runtime);
  seedComponentLibrary(runtime);
  const externalListener = process.argv.includes("--external-listener");
  connection.start(process.getCreationTime(), {
    executionMode: externalListener ? "external" : "app-owned", installationRoot: ROOT,
  });
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  if (!app.isPackaged) {
    win.on("page-title-updated", (event, title) => {
      event.preventDefault();
      win.setTitle(`${title}（开发版）`);
    });
  }
  win.loadFile(path.join(__dirname, "index.html"));
  watchOutbox(win);
  watchStatus(win);
  if (!externalListener) {
    listenerHost = new ListenerHost({
      inbox: INBOX,
      script: path.join(ROOT, "app", "scripts", "listen-copilot.ps1"),
      onEvent: (event) => {
        if (event.kind === "TRIGGER") {
          const task = JSON.parse(fs.readFileSync(event.file, "utf8"));
          const sources = task.sources || [];
          const message = task.type === "parameter_lookup"
            ? `联网补参 ${path.basename(event.file).slice(0, 12)}：${sources.length} 组器件；等待当前 Copilot 对话查询厂家资料`
            : `识别任务 ${path.basename(event.file).slice(0, 12)}：${sources.length || 1} 个来源，BOM ${sources.filter(source => source.purpose === "bom").length} 页；等待当前 Copilot 对话的通知接管，不创建新对话`;
          win.webContents.send("log", `[识别] ${message}\n`);
          appendRuntimeLog(runtime, message);
        } else if (!process.argv.includes("--copilot-managed")) {
          const phrase = app.isPackaged ? "开启WCCA" : "开启开发版WCCA";
          connection.bootstrapMessage = `软件已启动，请在当前 Copilot 对话发送「${phrase}」完成本次连接确认；不会自动另开对话。`;
          win.webContents.send("status-update", readStatus());
        }
      },
      onError: (error) => {
        console.error("WCCA listener host:", error.message);
        try {
          appendRuntimeLog(runtime, error.message);
        } catch (logError) {
          console.error("WCCA lifecycle log:", logError.message);
        }
        if (!win.isDestroyed()) win.webContents.send("status-update", readStatus());
      },
    });
    listenerHost.start();
  }

  // 演示模式:npm start -- --demo <extraction.json 路径>
  // 自动加载 JSON 并跑 WCCA,窗口打开即见报告
  const di = process.argv.indexOf("--demo");
  if (di > -1 && process.argv[di + 1]) {
    const jsonPath = path.resolve(ROOT, process.argv[di + 1]);
    win.webContents.once("did-finish-load", async () => {
      win.webContents.send("load-json", jsonPath);
      const out = derivedPath(
        jsonPath.replace(/\.extraction\.json$/, ".json"), ".wcca.md");
      const r = await runPython(
        ["analyze", "--json", jsonPath, "--out", out], win.webContents, "log");
      if (r.code === 0 && fs.existsSync(out)) {
        win.webContents.send("show-report", out);
      }
    });
  }
}

let runningEngineJobs = 0;

// 运行 Python CLI,流式回传输出
async function runPython(args, sender, channel, { input, timeout = 0 } = {}) {
  const writesResults = args[0] !== "supply-graph";
  const startedAt = performance.now();
  if (writesResults) runningEngineJobs++;
  try {
    const result = await new Promise((resolve) => {
      let inputError;
      const proc = execFile(
        PYTHON,
        [...(input === undefined ? [] : ["-B"]), path.join(ENGINE, "main.py"), ...args],
        { cwd: ENGINE, timeout, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } },
        (error, stdout, stderr) => {
          const failure = error || inputError;
          resolve({ code: failure ? failure.code ?? 1 : 0, stdout, stderr: stderr || failure?.message || "" });
        }
      );
      if (sender) {
        proc.stdout.on("data", (d) => { if (!sender.isDestroyed()) sender.send(channel, String(d)); });
        proc.stderr.on("data", (d) => { if (!sender.isDestroyed()) sender.send(channel, String(d)); });
      }
      if (input !== undefined) {
        proc.stdin.on("error", error => { inputError = error; });
        proc.stdin.end(input, "utf8");
      }
    });
    if (args[0] === "analyze" && sender && !sender.isDestroyed()) {
      sender.send(channel, `[耗时] Python 检查与计算：${Math.round(performance.now() - startedAt)} ms（${result.code === 0 ? "已完成" : "失败"}，含进程启动）\n`);
    }
    return result;
  } finally {
    if (writesResults) runningEngineJobs--;
  }
}

// 根据输入路径推导产物路径(与 main.py 的规则一致)
function derivedPath(file, suffix) {
  const dir = path.dirname(file);
  const base = path.basename(file).replace(/\.[^.]+$/, "");
  return path.join(dir, base + suffix);
}

ipcMain.handle("pick-file", async (_e, filters) => {
  const r = await dialog.showOpenDialog({ properties: ["openFile"], filters });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle("pick-images", async (_e, includePdf) => {
  const r = await dialog.showOpenDialog({
    properties: ["openFile", "multiSelections"],
    filters: [{ name: includePdf === true ? "原理图图片或 PDF" : "原理图图片",
      extensions: ["png", "jpg", "jpeg", "bmp", ...(includePdf === true ? ["pdf"] : [])] }],
  });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle("confirm-discard", async (event) => {
  const result = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender), {
    type: "warning", message: "当前提取 JSON 有未保存修改,是否放弃并切换档案？",
    buttons: ["取消", "放弃修改"], defaultId: 0, cancelId: 0,
  });
  return result.response === 1;
});

ipcMain.handle("read-status", () => readStatus());
ipcMain.handle("workflow-info", () => ({ legacy: !app.isPackaged && process.argv.includes("--legacy-workflow") }));
ipcMain.handle("retry-recognition", () => {
  if (!listenerHost) throw new Error("当前不是应用托管识别模式");
  listenerHost.retryTask();
  return readStatus();
});
ipcMain.handle("workspace-open", (_event, jsonPath) => workspaceStore.open(jsonPath));
ipcMain.handle("workspace-supply-graph", async (_event, file, model) => {
  workspaceStore.directory(file);
  if (!Array.isArray(model?.blocks)) throw new Error("没有可校验的供电模型");
  const input = JSON.stringify(model);
  if (Buffer.byteLength(input) > 16 * 1024 * 1024) throw new Error("供电模型过大，无法核对");
  const result = await runPython(["supply-graph"], null, null, { input, timeout: 10000 });
  if (result.code !== 0) throw new Error(`本地供电校验失败：${result.stderr.trim().split(/\r?\n/).at(-1)}`);
  const graph = JSON.parse(result.stdout);
  if (graph?.schema_version !== 1 || !graph.inputs) throw new Error("本地引擎未返回供电关系");
  return graph;
});
ipcMain.handle("workspace-save", (_event, jsonPath, revision, edits, choices) => workspaceStore.save(jsonPath, revision, edits, choices));
ipcMain.handle("workspace-import-bom", (_event, jsonPath, bom) => workspaceStore.importBom(jsonPath, bom));
ipcMain.handle("workspace-research", (_event, jsonPath, revision, conditions, force, selection) => {
  connection.assertConnected();
  const status = readStatus();
  const previous = workspaceStore.load(jsonPath).enrichment?.job?.id;
  const rearm = force && status.task_state === "error" && status.progress?.request_id === previous;
  if (rearm && !listenerHost) throw new Error("当前不是应用托管识别模式,不能重试联网查询");
  try {
    return parameterResearch.submit(jsonPath, revision, conditions, Boolean(force), selection === undefined ? {} : selection);
  } finally {
    if (rearm && !fs.existsSync(path.join(INBOX, previous + ".request.json"))) listenerHost.start();
  }
});
ipcMain.handle("workspace-research-approve", (_event, jsonPath, revision, selections) => parameterResearch.approve(jsonPath, revision, selections));
ipcMain.handle("workspace-research-skip", (_event, file, id) => parameterResearch.skip(file, id));
ipcMain.handle("workspace-local-datasheet-attach", async (event, file, revision, device) => {
  workspaceStore.directory(file);
  const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: "选择此器件的本地规格书", properties: ["openFile"], filters: [{ name: "PDF 规格书", extensions: ["pdf"] }],
  });
  if (canceled) return null;
  if (shuttingDown || event.sender.isDestroyed()) throw new Error("本次读取已取消");
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("本次读取已取消"));
  event.sender.once("destroyed", abort);
  try { return await localDatasheets.attach(file, revision, device, filePaths[0], controller.signal); }
  finally { event.sender.removeListener("destroyed", abort); }
});
ipcMain.handle("workspace-local-datasheet-approve", (_event, file, revision, device, digest, rows) =>
  localDatasheets.approve(file, revision, device, digest, rows));
ipcMain.handle("workspace-local-datasheet-open", async (_event, file, device, digest) => {
  const failure = await shell.openPath(localDatasheets.open(file, device, digest));
  if (failure) throw new Error(`无法打开本地规格书：${failure}`);
});
ipcMain.handle("workspace-documents", (_event, file) => { workspaceStore.directory(file); return parameterResearch.documents.list(file); });
ipcMain.handle("workspace-document-cancel", (_event, file, id) => { workspaceStore.directory(file); return parameterResearch.documents.cancel(file, id); });
ipcMain.handle("workspace-document-retry", (_event, file, id) => { workspaceStore.directory(file); return parameterResearch.documents.retry(file, id); });
ipcMain.handle("workspace-research-source", async (_event, jsonPath, groupId, candidateIndex, field) => {
  const workspace = workspaceStore.load(jsonPath);
  const candidate = workspace.enrichment?.job?.groups?.find(group => group.id === groupId)?.candidates?.[candidateIndex];
  const url = new URL(candidate?.parameters?.[field]?.source?.url);
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" ||
      !url.hostname.includes(".") || /^(127\.|10\.|192\.168\.|169\.254\.)/.test(url.hostname)) throw new Error("资料地址无效");
  await shell.openExternal(url.href);
});
ipcMain.handle("workspace-report", (_event, jsonPath, runId) => workspaceStore.report(jsonPath, runId));
ipcMain.handle("workspace-deliver", (event, jsonPath, snapshotId) => {
  if (shuttingDown || event.sender.isDestroyed()) throw new Error("本次评估已取消");
  return workspaceStore.deliver(jsonPath, snapshotId);
});
ipcMain.handle("workspace-export-report", async (event, jsonPath, snapshotId) => {
  const report = workspaceStore.report(jsonPath, snapshotId);
  const selected = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: report.number ? `导出第 ${report.number} 轮 WCCA 报告` : "导出 WCCA 报告",
    defaultPath: snapshotId === "legacy" ? "WCCA-original.md" : report.number ? `WCCA-round-${report.number}.md` : "WCCA-assessment.md",
    filters: [{ name: "Markdown 报告", extensions: ["md"] }],
  });
  if (selected.canceled || !selected.filePath) return null;
  fs.writeFileSync(selected.filePath, report.content, "utf8");
  return selected.filePath;
});
ipcMain.handle("workspace-analyze", async (event, jsonPath, revision, settings, stage) => {
  const extraction = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  if (extraction.schema_version === 2) {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(jsonPath), "task.json"), "utf8"));
    if (JSON.stringify(extraction.sources) !== JSON.stringify(manifest.sources)) throw new Error("联合任务原图清单发生变化");
  }
  return workspaceStore.analyze(jsonPath, revision, settings, async ({ inputPath, outputPath, run }) => {
    const trialTemperature = run.trial?.temperature;
    const effective = trialTemperature ? { ...run.settings, ...trialTemperature.values,
      conditionSources: { ...run.settings.conditionSources, temperature: trialTemperature } } : run.settings;
    const args = ["analyze", "--json", inputPath, "--out", outputPath, "--results-only", "--partial-branches", ...paramArgs(effective),
      "--condition-sources", JSON.stringify(effective.conditionSources)];
    if (run.settings.mode === "strict") args.push("--strict");
    if (run.settings.mode === "automatic") args.push("--qualified");
    const result = await runPython(args, event.sender, "log");
    if (result.code !== 0) throw new Error("本轮计算失败，已保存的结果不会被覆盖。详情见「更多工具 → 运行日志」。");
    return JSON.parse(fs.readFileSync(outputPath.replace(/\.md$/, ".json"), "utf8"));
  }, { stage: stage === true, isActive: () => !shuttingDown && !event.sender.isDestroyed() });
});

ipcMain.handle("read-file", (_e, p) => fs.readFileSync(p, "utf-8"));
ipcMain.handle("file-exists", (_e, p) => fs.existsSync(p));
ipcMain.handle("read-file-base64", (_e, p) => fs.readFileSync(p).toString("base64"));

// 器件知识库(引脚/封装/datasheet,供叠加视图 hover 投影)
ipcMain.handle("read-components-db", () => {
  const p = path.join(DATA_ROOT, "components_db.json");
  return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
});

ipcMain.handle("write-file", (_e, p, content) => {
  fs.writeFileSync(p, content, "utf-8");
  return true;
});

ipcMain.handle("extract", async (event, imagePath) => {
  const out = derivedPath(imagePath, ".extraction.json");
  const r = await runPython(["extract", "--image", imagePath, "--out", out],
                            event.sender, "log");
  // 保存原图副本,供叠加显示用
  const imgCopy = derivedPath(imagePath, ".original.png");
  if (r.code === 0 && fs.existsSync(out)) {
    fs.copyFileSync(imagePath, imgCopy);
  }
  return { ...r, jsonPath: fs.existsSync(out) ? out : null,
           originalImage: fs.existsSync(imgCopy) ? imgCopy : null };
});

ipcMain.handle("analyze", async (event, jsonPath, params) => {
  const extraction = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  if (extraction.schema_version === 2) {
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(jsonPath), "task.json"), "utf8"));
    if (JSON.stringify(extraction.sources) !== JSON.stringify(manifest.sources)) {
      throw new Error("联合提取的 sources 必须与任务原图清单一致,请勿修改图片身份和尺寸");
    }
  }
  // 档案目录结构:wcca.md / wcca.json 与 extraction.json 同目录
  const out = path.join(path.dirname(jsonPath), "wcca.md");
  const args = ["analyze", "--json", jsonPath, "--out", out,
                ...paramArgs(params)];
  const r = await runPython(args, event.sender, "log");
  return { ...r, reportPath: r.code === 0 && fs.existsSync(out) ? out : null };
});

ipcMain.handle("run-full", async (event, imagePath, params) => {
  const out = derivedPath(imagePath, ".wcca.md");
  const r = await runPython(
    ["run", "--image", imagePath, "--out", out, ...paramArgs(params)],
    event.sender, "log");
  const jsonPath = derivedPath(imagePath, ".extraction.json");
  const imgCopy = derivedPath(imagePath, ".original.png");
  if (r.code === 0 && fs.existsSync(jsonPath)) {
    fs.copyFileSync(imagePath, imgCopy);
  }
  return {
    ...r,
    jsonPath: fs.existsSync(jsonPath) ? jsonPath : null,
    reportPath: fs.existsSync(out) ? out : null,
    originalImage: fs.existsSync(imgCopy) ? imgCopy : null,
  };
});

function paramArgs(p) {
  const args = [];
  if (p.tempMin !== "" && p.tempMin != null) args.push("--temp-min", String(p.tempMin));
  if (p.tempMax !== "" && p.tempMax != null) args.push("--temp-max", String(p.tempMax));
  if (p.rTol !== "" && p.rTol != null) args.push("--r-tol", String(p.rTol));
  if (p.tcr !== "" && p.tcr != null) args.push("--tcr", String(p.tcr));
  if (p.aging !== "" && p.aging != null) args.push("--aging", String(p.aging));
  if (p.load !== "" && p.load != null) args.push("--load", String(p.load));
  return args;
}

function cropRecognition(archive, original, regions) {
  const image = nativeImage.createFromPath(path.join(archive, original));
  if (image.isEmpty()) throw new Error("识图原图无法解码");
  for (const { rect: [x, y, width, height], image: relative } of regions) {
    const crop = image.crop({ x, y, width, height });
    if (crop.isEmpty()) throw new Error("无法生成图纸局部图");
    const target = path.join(archive, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, crop.toPNG());
  }
}

function submitImageTask(imagePath, origin = {}, localHint, modern = false) {
  fs.mkdirSync(INBOX, { recursive: true });
  const bytes = fs.readFileSync(imagePath);
  const digest = crypto.createHash("sha256").update(bytes).digest("hex");
  const imageFp = digest.slice(0, 12);
  const scope = origin.doc_fp ? `${origin.doc_fp}:${origin.page_no}:${digest}` +
    (origin.upstream_unresolved ? `:${JSON.stringify(origin.upstream_unresolved)}` : "") : digest;
  const slot = modern ? recognitionSlot(DATA_ROOT, scope) : null;
  const fp = slot?.fingerprint || imageFp;
  const dstImage = path.join(INBOX, fp + ".png");
  const archiveDir = path.join(OUTBOX, fp);

  // 内容寻址去重:同一张图已有档案 → 直接调档,不再发起请求
  const existingJson = path.join(OUTBOX, fp, "extraction.json");
  const existingLib = path.join(LIBRARY, fp, "extraction.json");
  const alreadyDone = modern ? Boolean(slot.existingJson) : fs.existsSync(existingJson) || fs.existsSync(existingLib);
  const reqPath = path.join(INBOX, `${fp}.request.json`);
  const alreadyQueued = !alreadyDone && fs.existsSync(reqPath);
  const indexSource = { source_path: imagePath, ...origin, ...(modern && !origin.doc_fp ? { image_fp: imageFp } : {}) };
  // A later PDF preview can share the same raster fingerprint; keep this task's original selection.
  indexTouch(fp, alreadyDone || alreadyQueued ? indexSource : { ...indexSource, drawing_source: indexSource });
  if (alreadyDone) {
    return { imageName: fp + ".png", fingerprint: fp, alreadyDone: true,
             existingJson: fs.existsSync(existingJson) ? existingJson : existingLib,
             archiveDir: fs.existsSync(existingJson) ? archiveDir : path.join(LIBRARY, fp),
             fromLibrary: !fs.existsSync(existingJson),
             status: readStatus(),
             backlogCount: 0 };
  }

  if (alreadyQueued) {
    return { imageName: fp + ".png", fingerprint: fp, alreadyDone: false,
      alreadyQueued: true, archiveDir, status: readStatus() };
  }
  fs.copyFileSync(imagePath, dstImage);
  fs.mkdirSync(archiveDir, { recursive: true });
  const originalImage = path.join(archiveDir, "original.png");
  if (!fs.existsSync(originalImage)) fs.copyFileSync(imagePath, originalImage);
  let recognition = null;
  if (modern) {
    const size = nativeImage.createFromBuffer(bytes).getSize();
    if (!size.width || !size.height) throw new Error("无法读取电路图尺寸");
    const sources = [{ id: "single", file: "original.png", name: origin.doc_name
      ? `${origin.doc_name} · 第 ${origin.page_no} 页` : path.basename(imagePath), purpose: "circuit", fingerprint: digest, ...size,
      ...(origin.upstream_unresolved ? { pdf: { doc_fp: origin.doc_fp, page_no: origin.page_no,
        name: origin.doc_name, upstream_unresolved: origin.upstream_unresolved } } : {}) }];
    recognition = prepareRecognition(archiveDir, sources, cropRecognition);
    fs.writeFileSync(path.join(archiveDir, "task.json"), JSON.stringify({
      schema_version: 1, recognition_version: RECOGNITION_VERSION, fingerprint: fp, sources, recognition,
    }), "utf8");
  }
  const localPdf = origin.doc_fp ? requestHints([{ id: "single", pdf: origin }], [localHint]) : null;
  const request = {
    image: path.basename(dstImage),
    fingerprint: fp,
    ...(origin.doc_fp ? { doc_fp: origin.doc_fp, page_no: origin.page_no } : {}),
    ...(localPdf ? { local_pdf: localPdf } : {}),
    ...(recognition ? { recognition } : {}),
    created_at: new Date().toISOString(),
    ...(!recognition ? { output: `copilot_outbox/${fp}/extraction.json` } : {}),
    note: "按 copilot_inbox/README.md 中的协议与 schema 输出提取 JSON",
  };
  const temp = reqPath + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(request, null, 2), "utf-8");
  fs.renameSync(temp, reqPath);

  const status = readStatus();
  return { imageName: path.basename(dstImage), output: request.output,
           fingerprint: fp, alreadyDone: false, archiveDir,
           listenerAlive: status.connection_state === "connected", hint: null,
           systemState: status.system_state, status,
           backlogCount: status.backlog_count, ...(localPdf ? { pdf_hints_summary: hintSummary(localPdf) } : {}) };
}

ipcMain.handle("send-to-copilot", (_e, imagePath) => {
  connection.assertConnected();
  const result = submitImageTask(imagePath);
  _e.sender.send("status-update", result.status);
  return result;
});

function publishJointTask(event, imagePaths, pdf = null, purposes = null, provenance = null, crop) {
  const result = submitJointTask(DATA_ROOT, imagePaths,
    (_p, bytes) => nativeImage.createFromBuffer(bytes).getSize(), pdf, purposes, provenance, crop);
  indexTouch(result.fingerprint, {
    source_path: pdf ? `${pdf.path}#pages=${pdf.page_nos.join(",")}` : imagePaths.join("\n"), joint: true,
    source_count: result.sources.length });
  const status = readStatus();
  event.sender.send("status-update", status);
  return { ...result, status };
}

ipcMain.handle("send-joint-to-copilot", (event, imagePaths, purposes) => {
  connection.assertConnected();
  return publishJointTask(event, imagePaths, null, purposes);
});

const upstreamNoticeReasons = new Set(["ambiguous", "unavailable", "not_circuit", "limit", "prepare_failed"]);
ipcMain.handle("send-sources-to-copilot", (event, sources) => {
  connection.assertConnected();
  if (!Array.isArray(sources) || !sources.length || sources.length > 500 || !sources.some(source => source.purpose === "circuit")) {
    throw new Error("请选择至少一张电路图");
  }
  for (const source of sources) {
    if (!["circuit", "bom"].includes(source.purpose)) throw new Error("来源用途无效");
    if (source.pdf) {
      validatePdfPage(source.pdf.doc_fp, source.pdf.page_no);
      if (path.resolve(source.imagePath) !== path.resolve(PDF_PAGES, source.pdf.doc_fp, `page-${source.pdf.page_no}.png`)) throw new Error("PDF 来源路径与页身份不一致");
      const followed = source.pdf.upstream_reference;
      if (followed !== undefined && (source.purpose !== "circuit" || !followed ||
          !Number.isSafeInteger(followed.from_page_no) || followed.from_page_no === source.pdf.page_no ||
          typeof followed.reference !== "string" || !followed.reference.trim() || followed.reference.length > 120 ||
          !sources.some(other => other.purpose === "circuit" && other.pdf?.doc_fp === source.pdf.doc_fp &&
            other.pdf.page_no === followed.from_page_no))) throw new Error("自动补看页缺少同一 PDF 的引用来源");
      const unresolved = source.pdf.upstream_unresolved;
      if (unresolved !== undefined && (source.purpose !== "circuit" || !Array.isArray(unresolved) || unresolved.length > 32 ||
          unresolved.some(item => typeof item?.reference !== "string" || !item.reference.trim() || item.reference.length > 120 ||
            !upstreamNoticeReasons.has(item.reason)))) throw new Error("PDF 上游页提示不属于本次有效来源");
    }
  }
  if (sources.length === 1) {
    const source = sources[0];
    const document = source.pdf && pdfDocuments.get(source.pdf.doc_fp);
    const origin = source.pdf ? {
      doc_fp: source.pdf.doc_fp, page_no: source.pdf.page_no, doc_name: document?.name || source.pdf.name,
      ...(source.pdf.upstream_unresolved?.length ? { upstream_unresolved: source.pdf.upstream_unresolved } : {}),
      ...(document ? { source_path: `${document.path}#page=${source.pdf.page_no}` } : {}),
    } : {};
    const result = submitImageTask(source.imagePath, origin, source.localHint, true);
    event.sender.send("status-update", result.status);
    return result;
  }
  return publishJointTask(event, sources.map(source => source.imagePath), null,
    sources.map(source => source.purpose), sources.map(source => ({ name: source.name, pdf: source.pdf, localHint: source.localHint })), cropRecognition);
});

// 归档:工作台 → library(长期资产,同盘 rename)
ipcMain.handle("archive-to-library", (_e, fp) => {
  const src = path.join(OUTBOX, fp);
  const dst = path.join(LIBRARY, fp);
  if (!/^[0-9a-f]{12}$/.test(fp)) return { ok: false, msg: "非法指纹" };
  if (!fs.existsSync(src)) return { ok: false, msg: "工作台无此档案" };
  if (runningEngineJobs || workspaceStore.busy.size) return { ok: false, msg: "本轮正在计算，请完成后再归档" };
  if (parameterResearch.hasPending(path.join(OUTBOX, fp))) return { ok: false, msg: "此档案正在联网补参，请完成或取消查询后再归档" };
  if (fs.existsSync(dst)) return { ok: false, msg: "library 已收录此图" };
  fs.mkdirSync(LIBRARY, { recursive: true });
  fs.renameSync(src, dst);
  indexTouch(fp, { status: "analyzed", archive: "library" });
  return { ok: true, msg: `已归档到 library/${fp}` };
});

// ---------- 图纸库:列表 / 扫描 / 检索 / 打开 ----------

ipcMain.handle("list-drawing-library", () => listDrawingLibrary(DATA_ROOT, readIndex().entries, workspaceStore));

// 扫描文件夹:递归登记图片进索引(只登记,不分析)
ipcMain.handle("scan-folder", async () => {
  const r = await dialog.showOpenDialog({ properties: ["openDirectory"] });
  if (r.canceled) return null;
  const IMG_EXT = new Set([".png", ".jpg", ".jpeg", ".bmp"]);
  const MAX_FILES = 5000; // 保护:目录巨大时截断
  let scanned = 0, added = 0, known = 0;
  const idx = readIndex();
  const walk = (dir, depth) => {
    if (depth > 10 || scanned >= MAX_FILES) return;
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const it of items) {
      if (scanned >= MAX_FILES) return;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        if (!it.name.startsWith(".") && it.name !== "node_modules") walk(full, depth + 1);
      } else if (IMG_EXT.has(path.extname(it.name).toLowerCase())) {
        scanned++;
        try {
          const fp = fingerprint(full);
          if (idx.entries[fp]) { known++; idx.entries[fp].last_seen = new Date().toISOString(); }
          else {
            idx.entries[fp] = { source_path: full, status: "indexed", archive: null,
                                first_seen: new Date().toISOString(), last_seen: new Date().toISOString() };
            added++;
          }
        } catch { /* 读不了的文件跳过 */ }
      }
    }
  };
  walk(r.filePaths[0], 0);
  writeIndex(idx);
  return { scanned, added, known, truncated: scanned >= MAX_FILES, total: Object.keys(idx.entries).length };
});

// 跨图器件检索:扫所有档案的 extraction.json,按型号/位号模糊匹配
ipcMain.handle("search-archives", (_e, query) => {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const hits = [];
  for (const [root, where] of [[OUTBOX, "workbench"], [LIBRARY, "library"]]) {
    if (!fs.existsSync(root)) continue;
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory() || !/^[0-9a-f]{12}$/.test(d.name)) continue;
      const extPath = path.join(root, d.name, "extraction.json");
      if (!fs.existsSync(extPath)) continue;
      try {
        const ext = JSON.parse(fs.readFileSync(extPath, "utf-8"));
        const matches = [];
        for (const b of ext.blocks || []) {
          for (const c of b.components || []) {
            if ((c.part || "").toLowerCase().includes(q) ||
                (c.ref || "").toLowerCase().includes(q)) {
              matches.push(`${c.ref}${c.part ? ": " + c.part : ""}`);
            }
          }
        }
        if (matches.length) hits.push({ fp: d.name, where, matches: matches.slice(0, 8) });
      } catch { /* 跳过损坏档案 */ }
    }
  }
  return hits;
});

// 打开档案:返回 extraction.json 路径(渲染进程走 loadJson)
ipcMain.handle("open-archive", (_e, fp, where) => {
  if (!/^[0-9a-f]{12}$/.test(fp)) return null;
  const root = where === "library" ? LIBRARY : OUTBOX;
  const p = path.join(root, fp, "extraction.json");
  return fs.existsSync(p) && savedRecognition(p).published ? p : null;
});

const deletingArchives = new Set();

function deletionTarget(fp, where) {
  if (typeof fp !== "string" || !/^[0-9a-f]{12}$/.test(fp) ||
      !["workbench", "library"].includes(where)) {
    throw new Error("档案位置或指纹无效");
  }
  const root = where === "library" ? LIBRARY : OUTBOX;
  const dir = path.resolve(root, fp);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      path.relative(fs.realpathSync(root), fs.realpathSync(dir)) !== fp) {
    throw new Error("档案目录不是受支持的本地目录,拒绝删除链接或外部路径");
  }
  if (runningEngineJobs || parameterResearch.hasPending(dir) || fs.existsSync(path.join(INBOX, `${fp}.request.json`))) {
    throw new Error("档案正在提取或分析,请等待任务完成后再删除");
  }
  return { dir, stat };
}

ipcMain.handle("delete-archive", async (event, fp, where) => {
  connection.assertConnected();
  const target = deletionTarget(fp, where);
  if (deletingArchives.has(target.dir)) throw new Error("该档案正在等待删除确认");
  deletingArchives.add(target.dir);
  try {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) throw new Error("软件窗口已关闭,未执行删除");
    const confirmation = await dialog.showMessageBox(owner, {
      type: "warning",
      title: "永久删除图纸档案",
      message: "永久删除这条识图档案及其评估历史？",
      detail: `该档案的原图副本、提取 JSON 和分析报告将永久删除,不进入回收站。\n不会删除最初导入的图片/PDF、其他页档案或共享知识库。\n\n档案目录: ${target.dir}`,
      buttons: ["取消", "永久删除"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (confirmation.response !== 1) return { deleted: false, canceled: true };
    connection.assertConnected();
    const current = deletionTarget(fp, where);
    if (current.stat.dev !== target.stat.dev || current.stat.ino !== target.stat.ino) {
      throw new Error("确认期间档案目录已改变,未执行删除");
    }
    const index = readIndex();
    const otherWhere = where === "library" ? "workbench" : "library";
    const otherRoot = where === "library" ? OUTBOX : LIBRARY;
    if (fs.existsSync(path.join(otherRoot, fp, "extraction.json"))) {
      index.entries[fp] = {
        ...index.entries[fp], status: "analyzed", archive: otherWhere,
      };
    } else {
      delete index.entries[fp];
    }
    fs.rmSync(target.dir, { recursive: true });
    const deleted = {
      deleted: true,
      archiveDir: target.dir,
      jsonPath: path.join(target.dir, "extraction.json"),
    };
    try {
      writeIndex(index);
    } catch (error) {
      console.error("Archive deleted but index update failed:", error);
      return { ...deleted, ok: false, error: `档案文件已删除,但索引更新失败: ${error.message}` };
    }
    return { ...deleted, ok: true };
  } finally {
    deletingArchives.delete(target.dir);
  }
});

// ---------- PDF 整本导入(页级指纹) ----------
const PDF_PAGES = path.join(DATA_ROOT, "pdf_pages"); // 页图像缓存
const PDF_MAX_BYTES = 80 * 1024 * 1024;
const pdfDocuments = new Map();

function validatePdfPage(docFp, pageNo) {
  if (typeof docFp !== "string" || !/^[0-9a-f]{12}$/.test(docFp) ||
      !Number.isSafeInteger(pageNo) || pageNo < 1) {
    throw new Error("PDF 文档指纹或页码无效");
  }
}

// 打开 PDF:返回整体指纹 + 字节(pdf.js 在渲染进程解析)
ipcMain.handle("pdf-open", (_e, pdfPath) => {
  const buf = fs.readFileSync(pdfPath);
  if (buf.length > PDF_MAX_BYTES) throw new Error("PDF 超过 80MB,暂不支持");
  const docFp = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const name = path.basename(pdfPath);
  pdfDocuments.set(docFp, { path: pdfPath, name });
  const analyzedPages = Object.entries(readIndex().entries).filter(([fp, entry]) =>
    entry?.doc_fp === docFp && Number.isSafeInteger(entry.page_no) && entry.page_no > 0 &&
    /^[0-9a-f]{12}$/.test(fp) && pageAnalyzed(fp)).map(([, entry]) => entry.page_no);
  return { docFp, base64: buf.toString("base64"), size: buf.length, name, analyzedPages };
});

// 某页是否已有档案(工作台或图纸柜)
function pageAnalyzed(pageFp) {
  return fs.existsSync(path.join(OUTBOX, pageFp, "extraction.json")) ||
         fs.existsSync(path.join(LIBRARY, pageFp, "extraction.json"));
}

function pdfPagePath(docFp, pageNo) {
  return path.join(PDF_PAGES, docFp, `page-${pageNo}.png`);
}

function readPdfPage(file) {
  try { return fs.readFileSync(file); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

function validPdfRasterSize(size) {
  if (!size || !["width", "height"].every(key => Number.isSafeInteger(size[key]) && size[key] > 0)) {
    throw new Error("PDF 高清图尺寸无效");
  }
}

function matchesPdfRaster(bytes, size) {
  return bytes?.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
    bytes.toString("ascii", 12, 16) === "IHDR" && bytes.readUInt32BE(16) === size.width &&
    bytes.readUInt32BE(20) === size.height && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND";
}

function pdfPageInfo(imagePath, bytes) {
  const pageFp = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  return { pageFp, analyzed: pageAnalyzed(pageFp), imagePath };
}

ipcMain.handle("pdf-reuse-page", (_e, docFp, pageNo, size) => {
  validatePdfPage(docFp, pageNo);
  validPdfRasterSize(size);
  if (!pdfDocuments.has(docFp)) throw new Error("找不到 PDF 来源信息,请重新导入文档");
  const file = pdfPagePath(docFp, pageNo);
  const bytes = readPdfPage(file);
  return matchesPdfRaster(bytes, size) ? pdfPageInfo(file, bytes) : null;
});

// 保存一页的高清 PNG,算页级指纹并登记索引
ipcMain.handle("pdf-save-page", (_e, docFp, pageNo, pngB64, pdfPath, size) => {
  validatePdfPage(docFp, pageNo);
  if (size !== undefined) validPdfRasterSize(size);
  const document = pdfDocuments.get(docFp);
  if (document && document.path !== pdfPath) throw new Error("PDF 页面来源与已导入文档不一致");
  if (!document) pdfDocuments.set(docFp, { path: pdfPath, name: path.basename(pdfPath) });
  const file = pdfPagePath(docFp, pageNo);
  let bytes = readPdfPage(file);
  if (!bytes || size && !matchesPdfRaster(bytes, size)) {
    bytes = Buffer.from(pngB64, "base64");
    if (size && !matchesPdfRaster(bytes, size)) throw new Error("保存的高清图与原 PDF 页尺寸不一致");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, bytes);
      fs.renameSync(temporary, file);
    } finally { fs.rmSync(temporary, { force: true }); }
  }
  const result = pdfPageInfo(file, bytes);
  indexTouch(result.pageFp, { source_path: `${pdfPath}#page=${pageNo}`,
                       doc_fp: docFp, doc_name: document?.name || path.basename(pdfPath), page_no: pageNo });
  return result;
});

// 多页始终作为一套电路提交,不能用已有的单页档案替代联合识别。
ipcMain.handle("pdf-send-pages", (event, docFp, pageNos, purposes) => {
  connection.assertConnected();
  if (!Array.isArray(pageNos) || !pageNos.length || new Set(pageNos).size !== pageNos.length) {
    throw new Error("请选择有效且不重复的 PDF 页码");
  }
  for (const no of pageNos) validatePdfPage(docFp, no);
  const document = pdfDocuments.get(docFp);
  if (!document) throw new Error("找不到 PDF 来源信息,请重新导入文档");
  const nos = [...pageNos].sort((a, b) => a - b);
  const sortedPurposes = purposes ? nos.map(no => purposes[pageNos.indexOf(no)]) : null;
  const imagePaths = nos.map(no => {
    const p = pdfPagePath(docFp, no);
    if (!fs.existsSync(p)) throw new Error(`PDF 第 ${no} 页尚未渲染完成或缓存已丢失,请重新导入`);
    return p;
  });
  if (nos.length > 1) {
    return { ...publishJointTask(event, imagePaths,
        { doc_fp: docFp, name: document.name, path: document.path, page_nos: nos }, sortedPurposes), mode: "joint" };
  }
      if (purposes && (purposes.length !== 1 || purposes[0] !== "circuit")) throw new Error("单页分析必须包含电路图，BOM 需与电路页一起提交");
  const result = submitImageTask(imagePaths[0], {
    doc_fp: docFp, doc_name: document.name, page_no: nos[0], source_path: `${document.path}#page=${nos[0]}`,
  });
  event.sender.send("status-update", result.status);
  return { ...result, mode: "single", pageNo: nos[0], imagePath: imagePaths[0],
    name: `${document.name} · 第 ${nos[0]} 页` };
});

// .env 读写(数据目录优先,兼容引擎根目录的旧位置)
const ENV_PATH = fs.existsSync(path.join(DATA_ROOT, ".env"))
  ? path.join(DATA_ROOT, ".env") : path.join(ENGINE, ".env");
ipcMain.handle("read-env", () =>
  fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf-8") : "");
ipcMain.handle("write-env", (_e, content) => {
  fs.writeFileSync(ENV_PATH, content, "utf-8");
  return true;
});

if (app.requestSingleInstanceLock()) {
  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    shuttingDown = true;
    parameterResearch.documents.stop();
    try {
      connection.close();
    } catch (error) {
      console.error("WCCA listener shutdown signalling failed:", error);
    }
    if (listenerHost) {
      event.preventDefault();
      void listenerHost.stop().catch((error) => console.error(error.message))
        .finally(() => app.quit());
    }
  });
  app.on("second-instance", () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(createWindow).catch((error) => {
    console.error("WCCA startup failed:", error);
    app.exit(1);
  });
} else {
  app.quit();
}
app.on("window-all-closed", () => app.quit());
