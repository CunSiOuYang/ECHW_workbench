const crypto = require("node:crypto");
const dns = require("node:dns/promises");
const fs = require("node:fs");
const https = require("node:https");
const net = require("node:net");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { Worker, isMainThread, parentPort, workerData } = require("node:worker_threads");

const digest = value => crypto.createHash("sha256").update(value).digest("hex");
const failure = (code, message) => Object.assign(new Error(message), { code });

function publicAddress(address) {
  if (net.isIP(address) === 4) {
    const bytes = address.split(".").map(Number);
    return bytes[0] !== 0 && bytes[0] !== 10 && bytes[0] !== 127 && bytes[0] < 224 &&
      !(bytes[0] === 169 && bytes[1] === 254) && !(bytes[0] === 172 && bytes[1] >= 16 && bytes[1] <= 31) &&
      !(bytes[0] === 192 && bytes[1] === 168) && !(bytes[0] === 100 && bytes[1] >= 64 && bytes[1] <= 127);
  }
  return net.isIP(address) === 6 && /^[23][0-9a-f]{0,3}:/i.test(address);
}

function documentUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" ||
      net.isIP(url.hostname.replace(/[\[\]]/g, "")) || !url.hostname.includes(".") ||
      /\.(localhost|local|internal)$/i.test(url.hostname)) throw failure("UNSAFE_URL", "仅允许公开 HTTPS 资料地址");
  url.hash = "";
  return url;
}

function textLines(items) {
  const lines = [];
  let line = "", previous;
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const [,, skew, scale, x, y] = item.transform;
    if (previous && item.str && (Math.abs(y - previous.y) > 1 || x < previous.end - 1 ||
        x - previous.end > Math.max(4, Math.abs(scale) * 0.75))) {
      if (line.trim()) lines.push(line.trim());
      line = "";
    }
    if (!skew) line += item.str;
    previous = { y, end: x + item.width };
    if (item.hasEOL) {
      if (line.trim()) lines.push(line.trim());
      line = ""; previous = null;
    }
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}

async function extractPdf(file, includeLines) {
  const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");
  const document = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0,
    isEvalSupported: false, disableFontFace: true }).promise;
  try {
    if (document.numPages > 200) throw failure("PDF_LIMIT", "资料页数超过本次读取限制");
    const pages = [];
    let length = 0;
    for (let pageNo = 1; pageNo <= document.numPages; pageNo++) {
      const page = await document.getPage(pageNo);
      const content = await page.getTextContent();
      const text = content.items.map(item => item.str).join(" ");
      length += Buffer.byteLength(text);
      if (length > 4 * 1024 * 1024) throw failure("PDF_LIMIT", "资料文本超过本次读取限制");
      pages.push({ page: pageNo, text, ...(includeLines ? { lines: textLines(content.items) } : {}) });
      page.cleanup();
    }
    return { num_pages: document.numPages, pages };
  } finally { await document.destroy(); }
}

function parseDocument(file, signal, timeoutMs = 10000, { includeLines = false } = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { datasheet: file, includeLines }, stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 192 } });
    worker.stdout.resume(); worker.stderr.resume();
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", cancel);
      worker.terminate().then(() => error ? reject(error) : resolve(value), reject);
    };
    const cancel = () => finish(signal.reason || failure("CANCELLED", "资料读取已取消"));
    const timer = setTimeout(() => finish(failure("PARSE_TIMEOUT", "PDF 解析超时")), timeoutMs);
    worker.once("message", message => message.error ? finish(failure(message.code || "INVALID_PDF", message.error)) : finish(null, message));
    worker.once("error", error => finish(error));
    worker.once("exit", code => { if (!settled) finish(failure("INVALID_PDF", "PDF 解析进程意外结束: " + code)); });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
  });
}

class DatasheetCache {
  constructor({ root, request = https.request, resolve = hostname => dns.lookup(hostname, { all: true }),
    parse = parseDocument, totalMs = 30000, idleMs = 10000, connectMs = 5000, maxBytes = 25 * 1024 * 1024 } = {}) {
    this.root = root; this.request = request; this.resolve = resolve; this.parse = parse;
    this.totalMs = totalMs; this.idleMs = idleMs; this.connectMs = connectMs; this.maxBytes = maxBytes;
    this.inflight = new Map();
  }

  cached(url) {
    const id = digest(url.href);
    const file = path.join(this.root, id + ".pdf");
    const metadata = path.join(this.root, id + ".json");
    try {
      const record = JSON.parse(fs.readFileSync(metadata, "utf8"));
      const bytes = fs.readFileSync(file);
      if (record.url !== url.href || record.sha256 !== digest(bytes) || !Array.isArray(record.pages) ||
          bytes.subarray(0, 5).toString() !== "%PDF-") return null;
      return { ...record, file, cached: true };
    } catch { return null; }
  }

  async get(urls, { signal, onProgress = () => {} } = {}) {
    const choices = [...new Set(urls.map(value => documentUrl(value).href))].slice(0, 2);
    if (!choices.length) throw failure("MISSING_URL", "未提供资料地址");
    signal?.throwIfAborted();
    for (const choice of choices) {
      const cached = this.cached(new URL(choice));
      if (cached) { onProgress({ stage: "cached", url: choice, received: cached.bytes, total: cached.bytes, elapsed_ms: 0 }); return cached; }
    }
    fs.mkdirSync(this.root, { recursive: true });
    let lastError;
    for (const [index, choice] of choices.entries()) {
      signal?.throwIfAborted();
      try { return await this.shared(choice, signal, progress => onProgress({ ...progress, attempt: index + 1, attempts: choices.length })); }
      catch (error) {
        if (signal?.aborted) throw signal.reason;
        lastError = error;
        onProgress({ stage: "failed", url: choice, code: error.code || "DOWNLOAD_FAILED", message: error.message, attempt: index + 1, attempts: choices.length });
      }
    }
    throw lastError;
  }

  shared(choice, signal, onProgress) {
    const key = choice;
    let active = this.inflight.get(key);
    if (!active) {
      const controller = new AbortController();
      active = { controller, listeners: new Map() };
      active.promise = Promise.resolve().then(() => this.download(new URL(choice), controller.signal, progress => {
        active.progress = progress;
        for (const listener of active.listeners.values()) listener(progress);
      })).finally(() => this.inflight.delete(key));
      active.promise.catch(() => {});
      this.inflight.set(key, active);
    }
    return new Promise((resolve, reject) => {
      const token = Symbol();
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        active.listeners.delete(token); signal?.removeEventListener("abort", cancel);
        if (!active.listeners.size) active.controller.abort(failure("CANCELLED", "资料下载已取消"));
        error ? reject(error) : resolve(value);
      };
      const cancel = () => finish(signal.reason || failure("CANCELLED", "资料下载已取消"));
      active.listeners.set(token, onProgress);
      active.promise.then(value => finish(null, value), error => finish(error));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else if (active.progress) onProgress(active.progress);
    });
  }

  async importFile(value, sourceFile, { signal = new AbortController().signal } = {}) {
    const url = documentUrl(value);
    const cached = this.cached(url);
    if (cached) return cached;
    fs.mkdirSync(this.root, { recursive: true });
    const bytes = fs.readFileSync(sourceFile);
    if (bytes.length > this.maxBytes || bytes.subarray(0, 5).toString() !== "%PDF-" ||
        !bytes.subarray(-2048).toString().includes("%%EOF")) throw failure("INVALID_PDF", "现有文件不是完整 PDF");
    const temporary = path.join(this.root, digest(url.href) + "." + crypto.randomUUID() + ".part");
    try {
      fs.copyFileSync(sourceFile, temporary);
      const parsed = await this.parse(temporary, signal);
      signal.throwIfAborted();
      return this.publish(url, temporary, bytes, parsed, { final_url: url.href, imported: true });
    } finally { fs.rmSync(temporary, { force: true }); }
  }

  publish(url, temporary, bytes, parsed, extra) {
    const record = { url: url.href, bytes: bytes.length, sha256: digest(bytes), fetched_at: new Date().toISOString(), ...extra, ...parsed };
    const file = path.join(this.root, digest(url.href) + ".pdf");
    const metadata = path.join(this.root, digest(url.href) + ".json");
    fs.renameSync(temporary, file);
    const pending = metadata + "." + crypto.randomUUID() + ".tmp";
    try { fs.writeFileSync(pending, JSON.stringify(record), "utf8"); fs.renameSync(pending, metadata); }
    finally { fs.rmSync(pending, { force: true }); }
    return { ...record, file, cached: false };
  }

  async download(url, signal, onProgress) {
    const started = Date.now();
    const controller = new AbortController();
    const combined = AbortSignal.any([signal, controller.signal]);
    const stop = (code, message) => controller.abort(failure(code, message));
    const totalTimer = setTimeout(() => stop("TOTAL_TIMEOUT", "单份资料下载已达总时限"), this.totalMs);
    let connectTimer;
    let idleTimer;
    let request;
    let response;
    const temporary = path.join(this.root, digest(url.href) + "." + crypto.randomUUID() + ".part");
    const idle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => stop("IDLE_TIMEOUT", "资料传输长时间没有新数据"), this.idleMs); };
    try {
      let current = url;
      for (let redirects = 0; ; redirects++) {
        connectTimer = setTimeout(() => stop("CONNECT_TIMEOUT", "连接资料网站超时"), this.connectMs);
        const addresses = await new Promise((resolve, reject) => {
          const cancelled = () => reject(combined.reason);
          combined.addEventListener("abort", cancelled, { once: true });
          Promise.resolve().then(() => this.resolve(current.hostname)).then(resolve, reject)
            .finally(() => combined.removeEventListener("abort", cancelled));
          if (combined.aborted) cancelled();
        });
        if (!addresses.length || addresses.some(entry => !publicAddress(entry.address))) throw failure("UNSAFE_URL", "资料地址解析到非公开网络");
        combined.throwIfAborted();
        onProgress({ stage: "connecting", url: current.href, received: 0, total: null, elapsed_ms: Date.now() - started });
        response = await new Promise((resolve, reject) => {
          request = this.request(current, { signal: combined, headers: { "User-Agent": "WCCA-Agent/0.1 Datasheet", "Accept": "application/pdf", "Accept-Encoding": "identity" },
            lookup: (_hostname, options, callback) => options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family) }, resolve);
          request.once("error", reject); request.end();
        });
        clearTimeout(connectTimer);
        if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
          response.destroy();
          if (redirects >= 4) throw failure("REDIRECT_LIMIT", "资料地址重定向次数过多");
          current = documentUrl(new URL(response.headers.location, current).href); continue;
        }
        break;
      }
      if (response.statusCode !== 200) throw failure("HTTP_" + response.statusCode, "资料网站返回 HTTP " + response.statusCode);
      const total = Number(response.headers["content-length"]) || null;
      if (total > this.maxBytes) throw failure("SIZE_LIMIT", "PDF 超过下载大小限制");
      let received = 0;
      let lastUpdate = 0;
      idle();
      const progress = new Transform({ transform: (chunk, _encoding, callback) => {
        received += chunk.length; idle();
        if (received > this.maxBytes) { callback(failure("SIZE_LIMIT", "PDF 超过下载大小限制")); return; }
        if (Date.now() - lastUpdate >= 200) {
          lastUpdate = Date.now();
          onProgress({ stage: "downloading", url: current.href, received, total, elapsed_ms: Date.now() - started });
        }
        callback(null, chunk);
      } });
      await pipeline(response, progress, fs.createWriteStream(temporary, { flags: "wx" }), { signal: combined });
      clearTimeout(totalTimer); clearTimeout(idleTimer);
      const bytes = fs.readFileSync(temporary);
      if (bytes.subarray(0, 5).toString() !== "%PDF-" || !bytes.subarray(-2048).toString().includes("%%EOF")) throw failure("INVALID_PDF", "下载内容不是完整 PDF");
      onProgress({ stage: "parsing", url: current.href, received, total: received, elapsed_ms: Date.now() - started });
      const parsed = await this.parse(temporary, signal);
      signal.throwIfAborted();
      const result = this.publish(url, temporary, bytes, parsed, { final_url: current.href,
        etag: response.headers.etag || "", last_modified: response.headers["last-modified"] || "" });
      onProgress({ stage: "complete", url: current.href, received, total: received, elapsed_ms: Date.now() - started });
      return result;
    } catch (error) { throw controller.signal.aborted ? controller.signal.reason : signal.aborted ? signal.reason : error; }
    finally {
      clearTimeout(totalTimer); clearTimeout(connectTimer); clearTimeout(idleTimer);
      request?.destroy(); response?.destroy(); fs.rmSync(temporary, { force: true });
    }
  }
}

if (!isMainThread && workerData?.datasheet) {
  extractPdf(workerData.datasheet, workerData.includeLines).then(value => parentPort.postMessage(value), error =>
    parentPort.postMessage({ error: error.message, code: error.code }));
}

module.exports = { DatasheetCache, documentUrl, parseDocument };