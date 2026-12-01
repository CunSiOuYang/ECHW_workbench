const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { requestHints, hintSummary } = require("./pdf-evidence");
const { VERSION: RECOGNITION_VERSION, prepareRecognition, recognitionSlot } = require("./recognition");

function savedJoint(dataRoot, fingerprint) {
  for (const folder of ["copilot_outbox", "library"]) {
    const archiveDir = path.join(dataRoot, folder, fingerprint);
    const existingJson = path.join(archiveDir, "extraction.json");
    if (fs.existsSync(existingJson)) {
      return { existingJson, archiveDir, task: JSON.parse(fs.readFileSync(path.join(archiveDir, "task.json"), "utf8")) };
    }
  }
  return null;
}

function submitJointTask(dataRoot, imagePaths, readSize, pdf = null, purposes = null, provenance = null, crop) {
  if (!Array.isArray(imagePaths) || imagePaths.length < 2) {
    throw new Error("联合分析至少需要两张图片");
  }
  if (purposes && (!Array.isArray(purposes) || purposes.length !== imagePaths.length ||
      purposes.some(purpose => !["circuit", "bom"].includes(purpose)) || !purposes.includes("circuit"))) {
    throw new Error("请指定至少一张电路图，并为每张来源选择电路图或 BOM 用途");
  }
  if (provenance && (!Array.isArray(provenance) || provenance.length !== imagePaths.length || provenance.some(source =>
    source.pdf && (!/^[0-9a-f]{12}$/.test(source.pdf.doc_fp) || !Number.isSafeInteger(source.pdf.page_no) ||
      source.pdf.page_no < 1 || typeof source.pdf.name !== "string")))) throw new Error("来源文档身份无效");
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
    const origin = provenance?.[i]?.pdf;
    const key = (pdf ? `${pdf.doc_fp}:${pdf.page_nos[i]}:${hash}` : origin
      ? `${origin.doc_fp}:${origin.page_no}:${hash}` : hash) + (purposes ? `:${purposes[i]}` : "");
    if (unique.has(key)) continue;
    const size = readSize(imagePath, bytes);
    if (!size.width || !size.height) throw new Error(`无法读取图片尺寸: ${imagePath}`);
    const sourceHash = pdf || origin || purposes ? crypto.createHash("sha256").update(key).digest("hex") : hash;
    unique.set(key, { imagePath, bytes, hash, sourceHash, pageNo: pdf?.page_nos[i], origin, localHint: provenance?.[i]?.localHint,
      sourceName: provenance?.[i]?.name, purpose: purposes?.[i], ...size });
  }
  if (unique.size < 2) throw new Error("去除相同内容后不足两张图片,请使用单图分析");
  const identity = crypto.createHash("sha256")
    .update((pdf ? "joint-pdf-v2:" : "joint-v2:") + [...unique.keys()].sort().join(":"));
  const boundaries = [...unique.values()].filter(image => image.origin?.upstream_unresolved?.length)
    .map(image => JSON.stringify([image.sourceHash, image.origin.upstream_unresolved])).sort();
  if (boundaries.length) identity.update(JSON.stringify(boundaries));
  let fingerprint = identity.digest("hex").slice(0, 12);
  let saved;
  if (crop) {
    const slot = recognitionSlot(dataRoot, fingerprint);
    fingerprint = slot.fingerprint;
    if (slot.existingJson) saved = savedJoint(dataRoot, fingerprint);
  } else saved = savedJoint(dataRoot, fingerprint);
  if (!crop && saved && !saved.task.recognition_version) {
    const { blocks } = JSON.parse(fs.readFileSync(saved.existingJson, "utf8").replace(/^\uFEFF/, ""));
    if (Array.isArray(blocks) && !blocks.length) {
      // Re-submitting an old empty result gets one new recognition without rewriting the previous archive.
      fingerprint = crypto.createHash("sha256").update(`joint-detail-v1:${fingerprint}`).digest("hex").slice(0, 12);
      saved = savedJoint(dataRoot, fingerprint);
    }
  }
  if (saved) {
    return { fingerprint, alreadyDone: true, existingJson: saved.existingJson,
      sources: saved.task.sources, archiveDir: saved.archiveDir };
  }
  const inbox = path.join(dataRoot, "copilot_inbox");
  const outbox = path.join(dataRoot, "copilot_outbox", fingerprint);
  const reqPath = path.join(inbox, `${fingerprint}.request.json`);
  if (fs.existsSync(reqPath)) {
    const task = JSON.parse(fs.readFileSync(path.join(outbox, "task.json"), "utf8"));
    return { fingerprint, alreadyDone: false, alreadyQueued: true, sources: task.sources, archiveDir: outbox };
  }
  const sources = [...unique.values()].map(image => ({
    id: "S" + image.sourceHash.slice(0, 12),
    file: path.join("sources", image.sourceHash.slice(0, 12) + path.extname(image.imagePath).toLowerCase()),
    name: pdf ? `${pdf.name} · 第 ${image.pageNo} 页` : image.sourceName || path.basename(image.imagePath),
    fingerprint: image.hash,
    width: image.width, height: image.height,
    ...(image.purpose ? { purpose: image.purpose } : {}),
    ...(pdf ? { pdf: { doc_fp: pdf.doc_fp, name: pdf.name, page_no: image.pageNo } } : {}),
    ...(image.origin ? { pdf: image.origin } : {}),
  }));
  if (new Set(sources.map(source => source.id)).size !== sources.length) {
    throw new Error("原图短指纹冲突,未创建联合任务");
  }
  fs.mkdirSync(path.join(outbox, "sources"), { recursive: true });
  [...unique.values()].forEach((image, i) => {
    fs.writeFileSync(path.join(outbox, sources[i].file), image.bytes);
  });
  const hints = [...unique.values()].map(image => image.localHint);
  const recognition = crop ? prepareRecognition(outbox, sources, crop, hints) : null;
  const task = { schema_version: 2, recognition_version: recognition ? RECOGNITION_VERSION : 1, fingerprint, sources,
    ...(recognition ? { recognition } : {}) };
  fs.writeFileSync(path.join(outbox, "task.json"), JSON.stringify(task, null, 2), "utf8");
  fs.mkdirSync(inbox, { recursive: true });
  const localPdf = requestHints(sources, hints);
  const request = {
    type: "joint", fingerprint, schema_version: 2,
    sources: sources.map(source => ({ ...source, image: path.join(outbox, source.file) })),
    ...(recognition ? { recognition } : {}),
    ...(localPdf ? { local_pdf: localPdf } : {}),
    created_at: new Date().toISOString(),
    ...(recognition ? { note: "先通看 recognition 计划内全部电路整页的供电关系，再核查每个分块。自动补看的页只是范围线索，仍需两端证据确认连接。提交候选，由软件决定复核与归档，不直接写正式模型。" }
      : { output: `copilot_outbox/${fingerprint}/extraction.json`,
        note: "联合读取全部 sources；电路页整页看不清或未找到电源模块时，先用 ImageDetails 分块核对，不能用 PDF 位号清单代替读图。电路结构有明确证据时，料号不明仍保留相应模块，未知参数留空。BOM 页不建电路模块。先保存 bom.json，再原子保存 extraction.json（含独立 inventory）；保留全部来源身份。跨图连接需证据且先标 pending；按 README.md 执行。" }),
  };
  const temp = reqPath + ".tmp";
  fs.writeFileSync(temp, JSON.stringify(request, null, 2), "utf8");
  fs.renameSync(temp, reqPath);
  return { fingerprint, alreadyDone: false, alreadyQueued: false, sources, archiveDir: outbox,
    ...(localPdf ? { pdf_hints_summary: hintSummary(localPdf) } : {}) };
}

module.exports = { submitJointTask };
