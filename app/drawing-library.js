const fs = require("node:fs");
const path = require("node:path");
const { assessmentSummary, latestAssessmentSnapshot, assessmentRevision } = require("./component-workspace");
const { savedRecognition } = require("./recognition");

const validFingerprint = value => typeof value === "string" && /^[0-9a-f]{12}$/.test(value);
const imageFingerprint = /^[0-9a-f]{64}$/;
const imageExtension = /\.(?:png|jpe?g|bmp)$/i;
const validPage = page => Number.isSafeInteger(page) && page > 0;

function fileName(value) {
  return typeof value === "string" && !/[\r\n]/.test(value) ? path.win32.basename(value.trim()) : "";
}

function indexedPdfName(entry) {
  const saved = fileName(entry?.doc_name);
  if (/\.pdf$/i.test(saved)) return saved;
  const source = typeof entry?.source_path === "string" ? entry.source_path.replace(/#pages?=[\d,]+$/, "") : "";
  const name = fileName(source);
  return /\.pdf$/i.test(name) ? name : "";
}

function pdfDocument(pdf, page) {
  return { id: `pdf:${pdf.doc_fp}`, kind: "pdf", name: fileName(pdf.name), page };
}

function drawingSources(extraction, entry, key, fp) {
  const sources = Array.isArray(extraction?.sources) ? extraction.sources : [];
  const circuit = sources.filter(source => source && source.purpose !== "bom");
  if (circuit.length) return circuit.map((source, index) => {
    if (validFingerprint(source.pdf?.doc_fp)) return pdfDocument(source.pdf, source.pdf.page_no);
    const id = !source.pdf && typeof source.fingerprint === "string" && imageFingerprint.test(source.fingerprint)
      ? `image:${source.fingerprint.slice(0, 12)}` : `${key}:${index}`;
    return { id, name: fileName(source.pdf?.name) || fileName(source.name), page: source.pdf?.page_no };
  });
  const original = entry?.drawing_source || entry;
  if (!entry?.joint && validFingerprint(original?.doc_fp)) {
    return [pdfDocument({ doc_fp: original.doc_fp, name: indexedPdfName(original) }, original.page_no)];
  }
  const name = indexedPdfName(original) || fileName(original?.source_path);
  const id = !entry?.joint && imageExtension.test(name) ? `image:${validFingerprint(original?.image_fp) ? original.image_fp : fp}` : key;
  return [{ id, name }];
}

function describeScope(localSources, totalDrawings, bomSources) {
  const pages = [...new Set(localSources.map(source => source.page).filter(validPage))].sort((a, b) => a - b);
  const scope = [pages.length ? `第 ${pages.join("、")} 页` : "图纸"];
  if (totalDrawings > 1) scope.push(`联合 ${totalDrawings} 份原图`);
  if (bomSources.length) {
    const names = bomSources.map(source => {
      const name = fileName(source.pdf?.name) || fileName(source.name);
      return name && validPage(source.pdf?.page_no) ? `${name} 第 ${source.pdf.page_no} 页` : name;
    });
    scope.push(names.every(Boolean) ? `BOM：${names.join("、")}` : `含 BOM（${bomSources.length} 个来源）`);
  }
  return scope.join(" · ");
}

function savedAssessment(store, extractionPath) {
  const { workspace, legacy } = store.open(extractionPath);
  const current = latestAssessmentSnapshot(workspace);
  const snapshot = current || legacy.snapshot;
  if (!snapshot) return { assessment: { kind: legacy.reportPath ? "report-only" : legacy.notice ? "unavailable" : "recognized" } };
  const summary = assessmentSummary(snapshot);
  return {
    mtime: Date.parse(snapshot.completed_at) || 0,
    assessment: {
      kind: "assessed", risks: summary.risks.length, unassessed: summary.unassessed.length,
      stale: Boolean(current && assessmentRevision(workspace, current) !== workspace.revision),
    },
  };
}

function listDrawingLibrary(dataRoot, entries, store) {
  const drawings = new Map();
  const indexedNames = new Map();
  let archiveCount = 0;
  for (const entry of Object.values(entries)) {
    const name = indexedPdfName(entry);
    if (!name || !validFingerprint(entry?.doc_fp)) continue;
    const id = `pdf:${entry.doc_fp}`;
    if (!indexedNames.has(id)) indexedNames.set(id, new Set());
    indexedNames.get(id).add(name);
  }
  for (const [folder, where] of [["copilot_outbox", "workbench"], ["library", "library"]]) {
    const root = path.join(dataRoot, folder);
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      const fp = dir.name;
      if (!dir.isDirectory() || !validFingerprint(fp)) continue;
      const extractionPath = path.join(root, fp, "extraction.json");
      if (!fs.existsSync(extractionPath)) continue;
      const key = `${where}:${fp}`;
      let extraction, mtime = 0, assessment;
      try {
        if (!savedRecognition(extractionPath).published) continue;
        mtime = fs.statSync(extractionPath).mtimeMs;
        extraction = JSON.parse(fs.readFileSync(extractionPath, "utf8"));
        if (!Array.isArray(extraction?.blocks)) throw new Error("识图结果缺少有效的模块列表");
        const saved = savedAssessment(store, extractionPath);
        assessment = saved.assessment;
        mtime = Math.max(mtime, saved.mtime || 0);
      } catch (error) {
        console.warn(`图纸库无法读取档案 ${key}:`, error.message);
        assessment = { kind: "unavailable" };
      }

      const sources = drawingSources(extraction, entries[fp], key, fp);
      const byDrawing = new Map();
      for (const source of sources) {
        if (!byDrawing.has(source.id)) byDrawing.set(source.id, []);
        byDrawing.get(source.id).push(source);
      }
      const bom = Array.isArray(extraction?.sources) ? extraction.sources.filter(source => source?.purpose === "bom") : [];
      for (const [id, local] of byDrawing) {
        const primary = local[0];
        if (!drawings.has(id)) drawings.set(id, { id, kind: primary.kind, names: new Set(), archives: [], mtime: 0 });
        const drawing = drawings.get(id);
        for (const source of local) if (source.name) drawing.names.add(source.name);
        drawing.archives.push({ key, fp, where, mtime, assessment, scope: describeScope(local, byDrawing.size, bom) });
        drawing.mtime = Math.max(drawing.mtime, mtime);
      }
      archiveCount++;
    }
  }
  const recentFirst = (a, b) => b.mtime - a.mtime;
  const catalog = Array.from(drawings.values(), ({ id, kind, names, archives, mtime }) => {
    const aliases = [...new Set([...names, ...(indexedNames.get(id) || [])])];
    const name = aliases[0] || (kind === "pdf" ? "未记录原文件名的 PDF" : "未记录原文件名的图纸");
    return { id, name, aliases, mtime, archives: archives.sort(recentFirst) };
  }).sort((a, b) => recentFirst(a, b) || a.name.localeCompare(b.name, "zh-CN"));
  return { drawings: catalog, archiveCount };
}

module.exports = { listDrawingLibrary };
