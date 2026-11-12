const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function submitJointTask(dataRoot, imagePaths, readSize, pdf = null) {
  if (!Array.isArray(imagePaths) || imagePaths.length < 2) {
    throw new Error("联合分析至少需要两张图片");
  }
  if (pdf && (typeof pdf.doc_fp !== "string" || !/^[0-9a-f]{12}$/.test(pdf.doc_fp) || typeof pdf.name !== "string" ||
      !pdf.name || !Array.isArray(pdf.page_nos) || pdf.page_nos.length !== imagePaths.length ||
      pdf.page_nos.some(no => !Number.isSafeInteger(no) || no < 1) ||
      new Set(pdf.page_nos).size !== pdf.page_nos.length)) {
    throw new Error("PDF 联合任务的文档身份或页码无效");
  }
  const unique = new Map();
  for (const [i, imagePath] of imagePaths.entries()) {
    if (typeof imagePath !== "string" || !path.isAbsolute(imagePath)) {
      throw new Error("图片路径必须是本地绝对路径");
    }
    if (![".png", ".jpg", ".jpeg", ".bmp"].includes(path.extname(imagePath).toLowerCase())) {
      throw new Error(`不支持的图片格式: ${imagePath}`);
    }
    const bytes = fs.readFileSync(imagePath);
    const hash = crypto.createHash("sha256").update(bytes).digest("hex");
    const key = pdf ? `${pdf.doc_fp}:${pdf.page_nos[i]}:${hash}` : hash;
    if (unique.has(key)) continue;
    const size = readSize(imagePath, bytes);
    if (!size.width || !size.height) throw new Error(`无法读取图片尺寸: ${imagePath}`);
    const sourceHash = pdf ? crypto.createHash("sha256").update(key).digest("hex") : hash;
    unique.set(key, { imagePath, bytes, hash, sourceHash, pageNo: pdf?.page_nos[i], ...size });
  }
  if (unique.size < 2) throw new Error("去除相同内容后不足两张图片,请使用单图分析");
  const fingerprint = crypto.createHash("sha256")
    .update((pdf ? "joint-pdf-v2:" : "joint-v2:") + [...unique.keys()].sort().join(":"))
    .digest("hex").slice(0, 12);
  const inbox = path.join(dataRoot, "copilot_inbox");
  const outbox = path.join(dataRoot, "copilot_outbox", fingerprint);
  const library = path.join(dataRoot, "library", fingerprint);
  const reqPath = path.join(inbox, `${fingerprint}.request.json`);
  for (const dir of [outbox, library]) {
    if (fs.existsSync(path.join(dir, "extraction.json"))) {
      const task = JSON.parse(fs.readFileSync(path.join(dir, "task.json"), "utf8"));
      return { fingerprint, alreadyDone: true, existingJson: path.join(dir, "extraction.json"),
        sources: task.sources, archiveDir: dir };
    }
  }
  if (fs.existsSync(reqPath)) {
    const task = JSON.parse(fs.readFileSync(path.join(outbox, "task.json"), "utf8"));
    return { fingerprint, alreadyDone: false, alreadyQueued: true, sources: task.sources, archiveDir: outbox };
  }
  const sources = [...unique.values()].map(image => ({
    id: "S" + image.sourceHash.slice(0, 12),
    file: path.join("sources", image.sourceHash.slice(0, 12) + path.extname(image.imagePath).toLowerCase()),
    name: pdf ? `${pdf.name} · 第 ${image.pageNo} 页` : path.basename(image.imagePath),
    fingerprint: image.hash,
    width: image.width, height: image.height,
    ...(pdf ? { pdf: { doc_fp: pdf.doc_fp, name: pdf.name, page_no: image.pageNo } } : {}),
  }));
  if (new Set(sources.map(source => source.id)).size !== sources.length) {
    throw new Error("原图短指纹冲突,未创建联合任务");
  }
  fs.mkdirSync(path.join(outbox, "sources"), { recursive: true });
  [...unique.values()].forEach((image, i) => {
    fs.writeFileSync(path.join(outbox, sources[i].file), image.bytes);
  });
  const task = { schema_version: 2, fingerprint, sources };
  fs.writeFileSync(path.join(outbox, "task.json"), JSON.stringify(task, null, 2), "utf8");
  fs.mkdirSync(inbox, { recursive: true });
  const request = {
    type: "joint", fingerprint, schema_version: 2,
    sources: sources.map(source => ({ ...source, image: path.join(outbox, source.file) })),
    created_at: new Date().toISOString(),
    output: `copilot_outbox/${fingerprint}/extraction.json`,
    note: "联合读取全部 sources,按 README.md 的联合 schema 输出;同名网络不自动跨图连接,连接需 evidence 和 pending 状态;禁止逐图独立分析或编造连接。",
  };
  const temp = reqPath + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(request, null, 2), "utf8");
  fs.renameSync(temp, reqPath);
  return { fingerprint, alreadyDone: false, alreadyQueued: false, sources, archiveDir: outbox };
}

module.exports = { submitJointTask };
