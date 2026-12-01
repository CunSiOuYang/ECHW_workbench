const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { conditionConfirmed, drawingAreas, drawingDeviceKinds, hasPowerModel } = require("./component-workspace");
const { bomAuditPages } = require("./pdf-evidence");
const { auditBomPage } = require("./bom-audit");

const VERSION = 2;
const INLET_EVIDENCE_VERSION = 1;
const POWER_EVIDENCE_VERSION = 1;
const FIXED_DC_DC_VERSION = 1;
const BOM_EVIDENCE_VERSION = 1;
const fixedConverter = "isolated_dc_dc_fixed";
const enableWirings = new Set(["no_pin", "open", "input_return", "input_positive", "controlled", "unclear"]);
const outputModes = new Set(["default", "select_low", "select_high", "unsupported", "unclear"]);
const MAX_CANDIDATE_BYTES = 12 * 1024 * 1024;
const taskId = /^[a-f0-9]{12}$/;
const dispatchId = /^[a-f0-9-]{36}$/;
const object = value => Boolean(value && typeof value === "object" && !Array.isArray(value));
const text = (value, limit = 160) => typeof value === "string" && value.trim().length > 0 && value.length <= limit;
const list = (value, limit) => Array.isArray(value) && value.length <= limit;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const read = file => {
  try { return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
};

function write(file, value) {
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, value, { flag: "wx" });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

function coveragePlan(sources) {
  return {
    version: VERSION,
    pages: sources.map(source => {
      const { id, width, height, purpose } = source;
      const overview = { id: `${id}.overview`, rect: [0, 0, width, height], kind: "overview", image: source.file };
      const regions = [overview];
      if (purpose !== "bom") {
        const cols = Math.min(4, Math.ceil(width / 900)), rows = Math.min(4, Math.ceil(height / 900));
        if (cols * rows > 1) {
          for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
            const x = Math.max(0, Math.floor(col * width / cols) - 48);
            const y = Math.max(0, Math.floor(row * height / rows) - 48);
            const right = Math.min(width, Math.floor((col + 1) * width / cols) + 48);
            const bottom = Math.min(height, Math.floor((row + 1) * height / rows) + 48);
            const regionId = `${id}.${row}-${col}`;
            regions.push({ id: regionId, rect: [x, y, right - x, bottom - y], kind: "tile",
              image: path.join(".recognition-images", `${regionId}.png`) });
          }
        }
      }
      return { source_id: id, name: source.name, purpose: purpose || "circuit", width, height, regions };
    }),
  };
}

function prepareRecognition(archive, sources, crop, hints) {
  const plan = { ...coveragePlan(sources), power_evidence_version: POWER_EVIDENCE_VERSION,
    fixed_dc_dc_version: FIXED_DC_DC_VERSION };
  const bomAudit = bomAuditPages(sources, hints);
  if (bomAudit.length) Object.assign(plan, { bom_evidence_version: BOM_EVIDENCE_VERSION, bom_audit: bomAudit });
  for (const page of plan.pages) {
    const [overview, ...details] = page.regions;
    if (details.length) crop(archive, overview.image, details);
  }
  return plan;
}

function savedRecognition(file) {
  const dir = path.dirname(file);
  const manifest = read(path.join(dir, "task.json"));
  if (manifest?.recognition_version !== VERSION) return { published: fs.existsSync(file), legacy: true };
  const receipt = read(path.join(dir, "recognition-commit.json"));
  if (!receipt || receipt.version !== VERSION || receipt.fingerprint !== manifest.fingerprint ||
      !["accepted", "partial", "unconfirmed"].includes(receipt.status) || !fs.existsSync(file)) return { published: false };
  return { published: hash(fs.readFileSync(file)) === receipt.digest, status: receipt.status };
}

function recognitionSlot(dataRoot, scope) {
  for (let attempt = 0; ; attempt++) {
    const fingerprint = hash(`drawing-recognition:${VERSION}:catalog-tp-1:${scope}:${attempt}`).slice(0, 12);
    const directories = ["copilot_outbox", "library"].map(root => path.join(dataRoot, root, fingerprint));
    for (const archiveDir of directories) {
      const existingJson = path.join(archiveDir, "extraction.json");
      if (!fs.existsSync(existingJson)) continue;
      const saved = savedRecognition(existingJson);
      if (saved.published && !saved.legacy && saved.status === "accepted") {
        const model = read(existingJson);
        const needsConverterReading = model?.recognition?.fixed_dc_dc_version !== FIXED_DC_DC_VERSION &&
          model?.drawing_structure?.stages?.some(stage => ["isolated_dc_dc", fixedConverter].includes(stage.topology));
        const needsBomReading = model?.recognition?.bom_evidence_version !== BOM_EVIDENCE_VERSION &&
          model?.sources?.some(source => source.purpose === "bom");
        if (!needsConverterReading && !needsBomReading && model?.recognition?.power_evidence_version === POWER_EVIDENCE_VERSION &&
            (Array.isArray(model.power_entries) || model.recognition.inlet_evidence_version === INLET_EVIDENCE_VERSION))
          return { fingerprint, archiveDir, existingJson };
      }
    }
    if (directories.some(dir => fs.existsSync(path.join(dir, "extraction.json")))) continue;
    return { fingerprint, archiveDir: directories[0] };
  }
}

function within(box, bounds) {
  return list(box, 4) && box.length === 4 && box.every(Number.isFinite) &&
    box[0] >= bounds[0] && box[1] >= bounds[1] && box[2] > 0 && box[3] > 0 &&
    box[0] + box[2] <= bounds[0] + bounds[2] && box[1] + box[3] <= bounds[1] + bounds[3];
}

function expand(rect, page) {
  const [x, y, w, h] = rect;
  const left = Math.max(0, x - Math.ceil(w / 3)), top = Math.max(0, y - Math.ceil(h / 3));
  const right = Math.min(page.width, x + w + Math.ceil(w / 3));
  const bottom = Math.min(page.height, y + h + Math.ceil(h / 3));
  return [left, top, right - left, bottom - top];
}

const keyOf = value => String(value || "").trim().toUpperCase();
const finite = value => typeof value === "number" && Number.isFinite(value);
const optional = (value, limit) => text(value, limit) ? value.trim() : "";
const decimal = value => finite(value) ? value : null;
const copy = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const sourceMap = value => object(value) ? Object.fromEntries(Object.entries(value).filter(([, source]) => object(source))) : {};

function quotedOperatingRange(quote, low, high) {
  const original = quote.normalize("NFKC");
  if (/absolute|绝对|transient|浪涌|surge|(?:^|\W)abs\.?\s*max/i.test(original) ||
      !/(?:\binput\b|\bvin\b|\bin\b|输入)/i.test(original)) return false;
  const matches = [...original.matchAll(/([+-]?\d+(?:\.\d+)?)\s*(V(?:DC)?\b)?\s*(?:[-‐‑–—−~～〜]|至|\bto\b)\s*([+-]?\d+(?:\.\d+)?)\s*(V(?:DC)?\b)?/gi)];
  if (!matches.length && /min(?:imum)?\.?|最低|下限/i.test(original) && /max(?:imum)?\.?|最高|上限/i.test(original) &&
      /\bV(?:DC)?\b/i.test(original)) {
    const values = [...original.matchAll(/[+-]?\d+(?:\.\d+)?/g)].map(item => Number(item[0]));
    return values.length === 2 && values[0] === low && values[1] === high;
  }
  return matches.length === 1 && (matches[0][2] || matches[0][4]) && Number(matches[0][1]) === low && Number(matches[0][3]) === high;
}

function readCoverage(entries, allowed, coverage = new Map()) {
  if (!list(entries, 10000)) return coverage;
  const seen = new Set();
  for (const entry of entries) {
    if (!object(entry) || !allowed.has(entry.region_id)) continue;
    const readable = entry.status === "readable" && !seen.has(entry.region_id);
    coverage.set(entry.region_id, readable ? "readable" : "unclear");
    seen.add(entry.region_id);
  }
  return coverage;
}

function analyzeCandidate(request, initial, review, targets = []) {
  const plan = request.recognition;
  const needsPowerEvidence = plan.power_evidence_version === POWER_EVIDENCE_VERSION;
  const needsBomEvidence = plan.bom_evidence_version === BOM_EVIDENCE_VERSION;
  const readsFixedConverters = needsPowerEvidence && plan.fixed_dc_dc_version === FIXED_DC_DC_VERSION;
  const supports = topology => hasPowerModel(topology) && (topology !== fixedConverter || readsFixedConverters);
  const pages = new Map(plan.pages.map(page => [page.source_id, page]));
  const regions = new Map(plan.pages.flatMap(page => page.regions.map(region => [region.id, { ...region, page }])));
  const targeted = new Map(targets.map(region => [region.id, region]));
  const coverage = readCoverage(initial?.coverage, regions);
  if (review) {
    const revised = readCoverage(review.coverage, targeted);
    for (const [id] of targeted) if (regions.has(id)) coverage.set(id, revised.get(id) || "unclear");
  }
  const pageBox = page => [0, 0, page.width, page.height];
  const pageFor = id => pages.get(id || (pages.size === 1 ? plan.pages[0].source_id : ""));
  const usable = page => page?.purpose === "circuit";
  const unresolved = [];
  const bomStatuses = [], bomReviews = new Map();
  const report = (page, code, regionIds = [], label = "") => {
    const existing = unresolved.find(item => item.source_id === page?.source_id && item.code === code && item.label === label);
    if (existing) existing.region_ids = [...new Set([...existing.region_ids, ...regionIds])];
    else unresolved.push({ source_id: page?.source_id || "", name: page?.name || "图纸", code, label, region_ids: regionIds });
  };
  const location = (item, fallback) => {
    const page = pageFor(item?.source_id || fallback?.source_id);
    if (!usable(page) || (item.bbox != null && !within(item.bbox, pageBox(page)))) return null;
    return { source_id: page.source_id, bbox: item.bbox ?? null };
  };
  function locatedItems(items, page, idKey, itemKeys) {
    if (!list(items, 1500)) return null;
    const output = [];
    for (const item of items) {
      if (!object(item) || !text(item[idKey]) || (idKey === "id" && !text(item.net))) return null;
      const anchor = location(item, page);
      if (!anchor || (item.locations != null && !list(item.locations, 30))) return null;
      const locations = (item.locations || []).map(loc => object(loc) && location(loc));
      if (locations.includes(null) || locations.includes(false)) return null;
      output.push({ ...copy(item, itemKeys), ...anchor, locations });
    }
    return output;
  }
  const compKeys = ["ref", "part", "value", "role", "tol", "tcr_ppm", "aging", "parameters", "parameter_sources", "board_id"];
  const component = item => ({
    ...item, part: optional(item.part), role: optional(item.role),
    ...Object.fromEntries(["value", "tol", "tcr_ppm", "aging"].map(key => [key, decimal(item[key])])),
    parameters: object(item.parameters) ? item.parameters : {},
    parameter_sources: sourceMap(item.parameter_sources),
    board_id: optional(item.board_id),
  });
  function coveredLocation(anchor, page, checkingReview, allowBom = false) {
    if (!object(anchor) || !page || (!usable(page) && !(allowBom && page.purpose === "bom"))) return false;
    if (!within(anchor.bbox, pageBox(page))) return false;
    const region = regions.get(anchor.region_id);
    if (!region || region.page !== page || coverage.get(region.id) !== "readable") return false;
    const span = checkingReview ? targeted.get(region.id)?.rect : region.rect;
    return span && within(anchor.bbox, span);
  }
  const evidence = (anchor, page, net, checkingReview) => coveredLocation(anchor, page, checkingReview) &&
    text(anchor.pin) && keyOf(anchor.net) === keyOf(net);
  const idsFor = page => page?.regions.map(region => region.id) || [];
  const sourceFallback = request.type === "joint" ? null : plan.pages[0];
  const blocks = new Map(), withheld = new Map();
  const firstModel = object(initial?.extraction) ? initial.extraction : {};
  const secondModel = object(review?.extraction) ? review.extraction : {};
  function seeBlocks(data, reviewing) {
    if (!list(data.blocks, 1500)) return;
    for (const raw of data.blocks) {
      if (!object(raw)) { report(null, "invalid_model", [...regions.keys()]); continue; }
      const page = pageFor(raw.source_id) || sourceFallback;
      if (!usable(page)) { report(null, "invalid_model"); continue; }
      const id = raw.id;
      const label = optional(raw.name) || optional(id);
      const candidates = Array.isArray(raw.anchors) ? raw.anchors : [];
      const input = candidates.find(anchor => anchor?.kind === "input");
      const output = candidates.find(anchor => anchor?.kind === "output");
      const cited = [input, output].map(anchor => anchor?.region_id).filter(regionId => regions.get(regionId)?.page === page);
      if (reviewing && !cited.some(regionId => targeted.has(regionId))) continue;
      const diagnostic = (code) => {
        const regionIds = cited.length ? cited : idsFor(page);
        if (text(id) && !blocks.has(id)) withheld.set(id, { page, code, regionIds, label, raw });
        else report(page, code, regionIds, label);
      };
      if (!text(id) || id.startsWith("_") || !text(raw.input_net) || !text(raw.output_net) ||
          keyOf(raw.input_net) === keyOf(raw.output_net)) { diagnostic("invalid_model"); continue; }
      const parts = locatedItems(raw.components, page, "ref", compKeys);
      const points = locatedItems(raw.test_points, page, "id", ["id", "net"]);
      if (!supports(raw.topology)) { diagnostic("unsupported_topology"); continue; }
      const regulators = parts?.filter(part => part.role === "regulator");
      if (!parts || !points || new Set(points.map(point => point.id)).size !== points.length ||
          regulators.length !== 1 || regulators[0].source_id !== page.source_id || !regulators[0].bbox ||
          raw.topology === "buck_adj" && (!parts.some(part => part.role === "fb_top") || !parts.some(part => part.role === "fb_bottom")) ||
          !evidence(input, page, raw.input_net, reviewing && targeted.has(input?.region_id)) ||
          !evidence(output, page, raw.output_net, reviewing && targeted.has(output?.region_id)) ||
          JSON.stringify(input.bbox) === JSON.stringify(output.bbox)) { diagnostic("insufficient_evidence"); continue; }
      if (blocks.has(id)) {
        const earlier = blocks.get(id);
        if (reviewing && !earlier.cited.some(regionId => targeted.has(regionId))) continue;
        const fingerprint = model => [model.source_id, model.topology, keyOf(model.input_net), keyOf(model.output_net),
          keyOf(model.components.find(item => item.role === "regulator")?.ref)].join("\t");
        if (!reviewing || earlier.reviewed || fingerprint(earlier.model) !== fingerprint({ ...raw, source_id: page.source_id })) {
          blocks.delete(id);
          diagnostic("conflicting_model");
          continue;
        }
      } else if (withheld.get(id)?.code === "conflicting_model" || !reviewing && withheld.has(id)) {
        diagnostic("conflicting_model");
        continue;
      }
      const valid = {
        ...copy(raw, ["id", "topology", "input_net", "output_net"]),
        name: optional(raw.name) || id, source_id: page.source_id, board_id: optional(raw.board_id),
        load_current_a: decimal(raw.load_current_a), parameter_sources: sourceMap(raw.parameter_sources),
        components: parts.map(component), test_points: points,
      };
      if (raw.topology === fixedConverter) {
        const setup = raw.fixed_dc_dc;
        if (coveredLocation(setup, page, reviewing && targeted.has(setup?.region_id)) &&
            enableWirings.has(setup.enable_wiring) && outputModes.has(setup.output_mode) && text(setup.evidence, 500)) {
          valid.fixed_dc_dc = { ...copy(setup, ["enable_wiring", "output_mode", "evidence", "region_id", "bbox"]),
            part: optional(regulators[0].part), paired_ports: false };
        } else {
          valid.fixed_dc_dc = { part: optional(regulators[0].part), paired_ports: false,
            enable_wiring: "unclear", output_mode: "unclear" };
          report(page, "power_evidence_pending", cited, `${label} · 固定输出接法`);
        }
      }
      blocks.set(id, { model: valid, page, cited, label, reviewed: reviewing,
        anchors: [input, output].map(anchor => copy(anchor, ["kind", "region_id", "pin", "net", "bbox"])) });
      withheld.delete(id);
    }
  }
  seeBlocks(firstModel, false);
  if (review) seeBlocks(secondModel, true);

  const bomSources = (request.sources || []).filter(source => source.purpose === "bom");
  const reviewedBomSources = new Set(targets.map(region => region.source_id));
  const originalBom = validBom(initial?.bom, bomSources);
  const reviewedRows = validBom(review?.bom, bomSources.filter(source => reviewedBomSources.has(source.id)))?.rows || [];
  const revisedSources = new Set(reviewedRows.map(row => row.source.source_id));
  const rowKey = row => JSON.stringify([row.source.source_id, row.id || row.source.reference || row.refs]);
  const revisedKeys = new Set(reviewedRows.map(rowKey));
  let bom = bomSources.length ? { schema_version: 1,
    rows: [...(originalBom?.rows || []).filter(row => needsPowerEvidence ? !revisedKeys.has(rowKey(row))
      : !revisedSources.has(row.source.source_id)), ...reviewedRows] } : null;
  if (needsBomEvidence && bom) {
    const auditPlans = new Map((plan.bom_audit || []).map(page => [page.source_id, page]));
    bom = { schema_version: 1, rows: [] };
    const readableReview = review ? readCoverage(review.coverage, targeted) : new Map();
    const reviewedTargets = targets.filter(target => readableReview.get(target.id) === "readable");
    for (const source of bomSources) {
      const onPage = row => row.source.source_id === source.id;
      const audit = auditBomPage(auditPlans.get(source.id), source, (originalBom?.rows || []).filter(onPage),
        reviewedRows.filter(onPage), reviewedTargets);
      bom.rows.push(...audit.rows);
      bomStatuses.push({ source_id: source.id, status: audit.findings.length ? "partial" : "verified",
        expected_rows: audit.expected, verified_rows: audit.verified });
      for (const finding of audit.findings) {
        const page = pages.get(source.id);
        const overview = `${source.id}.overview`;
        unresolved.push({ source_id: source.id, name: page?.name || "BOM", region_ids: [overview], ...finding });
        if (!bomReviews.has(source.id)) bomReviews.set(source.id, []);
        bomReviews.get(source.id).push(finding);
      }
    }
  }
  for (const source of needsBomEvidence ? [] : bomSources) {
    if (!bom.rows.some(row => row.source.source_id === source.id)) {
      const page = pages.get(source.id);
      report(page, "unconfirmed_bom", idsFor(page));
    }
  }

  const occurrences = new Map();
  const terminals = new Map();
  for (const [id, row] of blocks) {
    const { model, page, cited, label } = row;
    for (const item of [...model.components, ...model.test_points]) {
      for (const loc of [item, ...item.locations]) {
        const key = `${loc.source_id}:${keyOf(item.ref || item.id)}`;
        if (occurrences.has(key)) {
          for (const bid of [id, occurrences.get(key)]) {
            const conflict = blocks.get(bid);
            withheld.set(bid, { ...conflict, code: "conflicting_model", regionIds: conflict.cited, raw: conflict.model });
          }
        } else occurrences.set(key, id);
      }
    }
    const term = `${page.source_id}:${keyOf(model.output_net)}`;
    if (terminals.has(term)) {
      const earlier = blocks.get(terminals.get(term));
      withheld.set(earlier.model.id, { ...earlier, code: "conflicting_model", regionIds: earlier.cited, raw: earlier.model });
      withheld.set(id, { page, code: "conflicting_model", regionIds: cited, label, raw: model });
    } else terminals.set(term, id);
  }
  const dependents = new Map();
  const resolvedLinks = new Map();
  const conflictingLinks = new Set();
  const rejectedLinks = new Map();
  const linkKey = (up, down) => JSON.stringify([up, down]);
  const proposals = [...(list(firstModel.connections, 3000) ? firstModel.connections : []),
    ...(list(secondModel.connections, 3000) ? secondModel.connections : [])];
  for (const link of proposals) {
    if (!object(link) || !link.to || !link.from) continue;
    const up = blocks.get(link.from.block_id), down = blocks.get(link.to.block_id);
    if (!down) continue;
    const sameEnds = up && up !== down && link.from.source_id === up.page.source_id &&
      link.to.source_id === down.page.source_id && link.from.net === up.model.output_net && link.to.net === down.model.input_net;
    if (link.status === "rejected") {
      if (sameEnds && text(link.evidence, 500) && within(link.from.bbox, pageBox(up.page)) &&
          within(link.to.bbox, pageBox(down.page))) {
        rejectedLinks.set(linkKey(up.model.id, down.model.id), {
          id: `excluded-${rejectedLinks.size + 1}`, kind: "net_name", status: "rejected", evidence: link.evidence,
          from: copy(link.from, ["block_id", "source_id", "net", "bbox"]), to: copy(link.to, ["block_id", "source_id", "net", "bbox"]),
        });
      }
      continue;
    }
    if (sameEnds && up.page === down.page && up.model.output_net === down.model.input_net) continue;
    const cross = sameEnds && up.page !== down.page && ["connector", "cross_reference"].includes(link.kind) &&
      text(link.from.cross_ref) && link.from.cross_ref === link.to.cross_ref &&
      text(link.from.ref) && text(link.to.ref) && text(link.evidence, 500) &&
      evidence(link.from, up.page, up.model.output_net, false) && evidence(link.to, down.page, down.model.input_net, false);
    if (!cross) {
      if (resolvedLinks.has(down.model.id) && Array.isArray(secondModel.connections) && secondModel.connections.includes(link)) conflictingLinks.add(down.model.id);
      if (!withheld.has(down.model.id)) withheld.set(down.model.id, { ...down, code: "unconfirmed_connection", regionIds: down.cited, raw: down.model });
      if (up && up.page !== down.page) report(up.page, "unconfirmed_connection", up.cited, up.label);
      continue;
    }
    const next = {
      id: `cross-${resolvedLinks.size + 1}`, kind: link.kind, status: "confirmed", evidence: link.evidence,
      from: copy(link.from, ["block_id", "source_id", "net", "ref", "pin", "bbox"]),
      to: copy(link.to, ["block_id", "source_id", "net", "ref", "pin", "bbox"]),
    };
    const previous = resolvedLinks.get(down.model.id);
    if (previous && (previous.from.block_id !== next.from.block_id ||
        previous.from.ref !== next.from.ref || previous.from.pin !== next.from.pin ||
        previous.to.ref !== next.to.ref || previous.to.pin !== next.to.pin)) {
      conflictingLinks.add(down.model.id);
      withheld.set(down.model.id, { ...down, code: "unconfirmed_connection", regionIds: down.cited, raw: down.model });
    } else if (!conflictingLinks.has(down.model.id)) {
      next.id = previous?.id || next.id;
      resolvedLinks.set(down.model.id, next);
      if (withheld.get(down.model.id)?.code === "unconfirmed_connection") withheld.delete(down.model.id);
    }
  }
  const candidates = [...blocks.values(), ...withheld.values()];
  for (const [id, row] of blocks) {
    const owners = candidates.filter(up => (up.model || up.raw)?.id !== id &&
      !rejectedLinks.has(linkKey((up.model || up.raw)?.id, id)) &&
      keyOf((up.model || up.raw)?.output_net) === keyOf(row.model.input_net));
    const local = owners.filter(up => up.page === row.page);
    const resolved = resolvedLinks.get(id);
    if ((resolved && (local.length || rejectedLinks.has(linkKey(resolved.from.block_id, id))) ||
        !resolved && !local.length && owners.length) && !withheld.has(id)) {
      withheld.set(id, { ...row, code: "unconfirmed_connection", regionIds: row.cited, raw: row.model });
    }
    dependents.set(id, resolved ? [resolved.from.block_id] : [...new Set(local.map(up => (up.model || up.raw).id).filter(Boolean))]);
  }
  for (const start of blocks.keys()) {
    const seen = new Set();
    let tail = start;
    while (tail && !seen.has(tail) && dependents.get(tail)?.length === 1) {
      seen.add(tail);
      tail = dependents.get(tail)[0];
    }
    if (seen.has(tail)) for (const id of seen) {
      const row = blocks.get(id);
      if (row && !withheld.has(id)) withheld.set(id, { ...row, code: "unconfirmed_connection", regionIds: row.cited, raw: row.model });
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, row] of blocks) {
      if (withheld.has(id)) continue;
      const upstream = dependents.get(id);
      if (upstream.length > 1 || upstream.some(parent => withheld.has(parent))) {
        withheld.set(id, { ...row, code: "unconfirmed_connection", regionIds: row.cited, raw: row.model });
        changed = true;
      }
    }
  }
  for (const issue of withheld.values()) report(issue.page, issue.code, issue.regionIds, issue.label);

  const kept = [...blocks.values()].filter(row => !withheld.has(row.model.id));
  for (const page of plan.pages) {
    const missing = page.regions.filter(region => coverage.get(region.id) !== "readable").map(region => region.id);
    if (missing.length) report(page, "unreadable_regions", missing);
    if (usable(page) && !kept.some(row => row.page === page) && !review) {
      report(page, "no_module_on_page", idsFor(page));
    }
  }
  if (!kept.length && review) report(null, "no_supported_power_blocks");
  if (!list(firstModel.blocks, 1500) && !list(secondModel.blocks, 1500)) report(null, "invalid_model", [...regions.keys()]);

  const inventory = new Map();
  for (const model of [firstModel, secondModel]) {
    if (!list(model.inventory, 5000)) continue;
    for (const raw of model.inventory) {
      const page = pageFor(raw?.source_id);
      if (!usable(page)) continue;
      const item = locatedItems([raw], page, "ref", [...compKeys, "properties"]);
      if (!item) continue;
      const key = `${page.source_id}:${optional(raw.board_id)}:${keyOf(raw.ref)}:${JSON.stringify(item[0].bbox)}`;
      if (!inventory.has(key)) inventory.set(key, component(item[0]));
      const stored = inventory.get(key);
      if (!coveredLocation(raw, page, model === secondModel)) continue;
      if (typeof raw.drawing_kind === "string" && Object.hasOwn(drawingDeviceKinds, raw.drawing_kind)) {
        stored.drawing_kind = stored.drawing_kind && stored.drawing_kind !== raw.drawing_kind ? "unknown" : raw.drawing_kind;
      }
      if (list(raw.functional_areas, 12)) stored.functional_areas = [...new Set([
        ...(stored.functional_areas || []), ...raw.functional_areas.filter(area =>
          typeof area === "string" && Object.hasOwn(drawingAreas, area)),
      ])];
    }
  }
  const points = new Map(), conflictingPoints = new Set(), conflictingBindings = new Set();
  for (const [index, model] of [firstModel, secondModel].entries()) {
    if (!list(model.test_points, 5000)) continue;
    for (const raw of model.test_points) {
      const page = pageFor(raw?.source_id);
      if (!text(raw?.id, 80) || raw.id.trim().startsWith("__") || !coveredLocation(raw, page, index === 1)) continue;
      const point = { id: raw.id.trim(), source_id: page.source_id, bbox: raw.bbox, region_id: raw.region_id,
        board_id: optional(raw.board_id), net: optional(raw.net), reference_net: optional(raw.reference_net) };
      const described = raw.binding;
      if (object(described) && text(described.stage_id) && ["input", "output"].includes(described.port) &&
          text(described.evidence, 500) && point.reference_net && point.reference_net === optional(described.reference_net)) {
        point.binding = copy(described, ["stage_id", "port", "evidence"]);
        point.binding.reference_net = point.reference_net;
      } else if (described != null) report(page, "unconfirmed_test_point_binding", [raw.region_id], point.id);
      const key = JSON.stringify([point.source_id, point.board_id, keyOf(point.id)]);
      if (conflictingPoints.has(key)) continue;
      const prior = points.get(key);
      if (prior && (JSON.stringify(prior.bbox) !== JSON.stringify(point.bbox) ||
          ["net", "reference_net"].some(field => prior[field] && point[field] && keyOf(prior[field]) !== keyOf(point[field])))) {
        points.delete(key);
        conflictingPoints.add(key);
        report(page, "conflicting_test_point", [raw.region_id], point.id);
      } else {
        const merged = prior ? { ...prior, net: prior.net || point.net, reference_net: prior.reference_net || point.reference_net,
          binding: prior.binding || point.binding } : point;
        if (prior?.binding && point.binding &&
            ["stage_id", "port", "reference_net"].some(key => prior.binding[key] !== point.binding[key])) {
          conflictingBindings.add(key);
          report(page, "unconfirmed_test_point_binding", [raw.region_id], point.id);
        }
        if (conflictingBindings.has(key)) delete merged.binding;
        points.set(key, merged);
      }
    }
  }
  const keptIds = new Set(kept.map(row => row.model.id));
  const stages = new Map();
  const addStage = (raw, page, status, checkingReview = false) => {
    if (!text(raw?.id) || raw.id.startsWith("_") || !usable(page) || !list(raw.anchors, 12) ||
        !text(raw.input_net) || !text(raw.output_net)) return;
    const input = raw.anchors.find(anchor => anchor?.kind === "input");
    const output = raw.anchors.find(anchor => anchor?.kind === "output");
    if (!evidence(input, page, raw.input_net, checkingReview && targeted.has(input?.region_id)) ||
        !evidence(output, page, raw.output_net, checkingReview && targeted.has(output?.region_id)) ||
        JSON.stringify(input.bbox) === JSON.stringify(output.bbox) ||
        checkingReview && ![input, output].some(anchor => targeted.has(anchor.region_id))) return;
    const stage = { id: raw.id, name: optional(raw.name) || raw.id, source_id: page.source_id,
      board_id: optional(raw.board_id), topology: optional(raw.topology), status,
      input_net: raw.input_net, output_net: raw.output_net, bbox: output.bbox,
      anchors: [input, output].map(anchor => copy(anchor, ["kind", "region_id", "pin", "net", "bbox"])) };
    const existing = stages.get(stage.id);
    if (!existing) stages.set(stage.id, stage);
    else if (["source_id", "board_id", "input_net", "output_net", "topology"].some(key => existing[key] !== stage[key])) {
      if (existing.status === "observed_only" || existing.status === "unsupported_topology") {
        stages.set(stage.id, { ...existing, status: "conflicting_model", input_net: "", output_net: "" });
        report(page, "conflicting_model", [input.region_id, output.region_id], stage.name);
      }
    }
  };
  for (const row of blocks.values()) {
    const issue = withheld.get(row.model.id);
    if (issue?.code !== "conflicting_model") addStage({ ...row.model, anchors: row.anchors }, row.page, issue?.code || "model");
  }
  for (const row of withheld.values()) {
    if (row.code === "unsupported_topology" || row.code === "insufficient_evidence") addStage(row.raw, row.page, row.code);
  }
  const observedLinks = [...proposals];
  for (const [index, model] of [firstModel, secondModel].entries()) {
    const rows = list(model.observed_stages, 1500) ? model.observed_stages : [];
    for (const raw of rows) {
      if (!blocks.has(raw?.id) && !withheld.has(raw?.id)) {
        const status = text(raw?.topology) && !supports(raw.topology) ? "unsupported_topology" : "observed_only";
        addStage(raw, pageFor(raw?.source_id) || sourceFallback, status, index === 1);
      }
    }
    if (list(model.observed_connections, 3000)) observedLinks.push(...model.observed_connections);
  }

  const powerChecks = new Map();
  const powerFields = ["input", "output", "control", "input_limit"];
  const bomRows = new Map((bom?.rows || []).filter(row => text(row.id)).map(row => [JSON.stringify([row.source.source_id, row.id]), row]));
  const devicesAt = new Set([...inventory.values(), ...[...blocks.values()].flatMap(row => row.model.components.map(item =>
    ({ ...item, board_id: item.board_id || row.model.board_id })))].filter(item => item.bbox)
    .map(item => JSON.stringify([item.source_id, item.board_id || "", keyOf(item.ref)])));
  function normalizePowerField(field, raw, stage, ref, reviewing) {
    if (!object(raw)) return null;
    if (raw.status === "unclear" || raw.status === "not_applicable" && ["control", "input_limit"].includes(field) ||
        raw.status === "not_provided" && field === "input_limit") return { status: raw.status };
    if (raw.status !== "confirmed") return null;
    const page = pages.get(stage.source_id);
    if (field === "input_limit") {
      const citation = raw.source;
      const citedPage = pages.get(citation?.source_id);
      if (raw.kind !== "operating_input_voltage" || raw.unit !== "V" || !finite(raw.min_v) || !finite(raw.max_v) ||
          raw.min_v > raw.max_v || !ref || !text(citation?.quote, 500) || !quotedOperatingRange(citation.quote, raw.min_v, raw.max_v) ||
          !coveredLocation(citation, citedPage, reviewing, true)) return null;
      if (citedPage.purpose === "bom") {
        const row = bomRows.get(JSON.stringify([citedPage.source_id, citation.bom_row_id]));
        if (!row?.refs.some(item => keyOf(item) === keyOf(ref)) || optional(row.board_id) !== stage.board_id) return null;
        if (needsBomEvidence && row.source_cells &&
            (row.visual_evidence || !row.source_cells.some(cell => cell.text.includes(citation.quote.trim().replace(/\s+/g, " "))))) return null;
      } else if (citedPage !== page) return null;
      return { ...copy(raw, ["status", "kind", "min_v", "max_v", "unit"]), source: {
        ...copy(citation, ["source_id", "region_id", "bbox", "quote", "bom_row_id"]),
        kind: citedPage.purpose === "bom" ? "bom" : "schematic",
        page_no: (request.sources || []).find(item => item.id === citedPage.source_id)?.pdf?.page_no,
        reference: citedPage.purpose === "bom"
          ? bomRows.get(JSON.stringify([citedPage.source_id, citation.bom_row_id])).source.reference || `${citedPage.name || citedPage.source_id} · BOM`
          : citedPage.name || citedPage.source_id,
      } };
    }
    const key = field === "control" ? "terminal" : "reference";
    const terminal = raw[key];
    if (!coveredLocation(terminal, page, reviewing) || !text(terminal.pin) || !text(raw.evidence, 500)) return null;
    const net = optional(terminal.net);
    const positive = stage.anchors.find(item => item.kind === field);
    if (positive && (keyOf(positive.pin) === keyOf(terminal.pin) || JSON.stringify(positive.bbox) === JSON.stringify(terminal.bbox) ||
        net && keyOf(net) === keyOf(positive.net))) return null;
    return { status: "confirmed", [key]: { ...copy(terminal, ["pin", "region_id", "bbox"]),
      source_id: stage.source_id, ...(net ? { net } : {}) }, ...(positive ? { signal: positive } : {}), evidence: raw.evidence.trim() };
  }
  if (needsPowerEvidence) {
    const unique = rows => {
      const map = new Map();
      for (const raw of rows) if (object(raw)) map.set(raw.stage_id, map.has(raw.stage_id) ? null : raw);
      return map;
    };
    const originals = unique(list(firstModel.power_checks, 1500) ? firstModel.power_checks : []);
    const corrections = unique(list(secondModel.power_checks, 1500) ? secondModel.power_checks : []);
    for (const stage of stages.values()) {
      const page = pages.get(stage.source_id);
      const refs = (row) => row?.source_id === stage.source_id && text(row.component_ref) &&
        devicesAt.has(JSON.stringify([stage.source_id, stage.board_id, keyOf(row.component_ref)])) ? keyOf(row.component_ref) : "";
      const original = originals.get(stage.id), correction = corrections.get(stage.id);
      const stageRegions = stage.anchors.map(item => item.region_id);
      const ref = refs(original) || (stageRegions.some(id => targeted.has(id)) ? refs(correction) : "");
      const check = { stage_id: stage.id, source_id: stage.source_id, ...(ref ? { component_ref: ref } : {}) };
      for (const field of powerFields) {
        const first = original?.source_id === stage.source_id ? normalizePowerField(field, original[field], stage, ref, false) : null;
        const rawFix = correction?.source_id === stage.source_id ? correction[field] : null;
        const rawRegion = item => item?.reference?.region_id || item?.terminal?.region_id || item?.source?.region_id;
        const ownRegions = field === "input_limit" ? [...stageRegions, ...bomSources.map(source => `${source.id}.overview`)]
          : field === "control" ? stageRegions : [stage.anchors.find(item => item.kind === field)?.region_id].filter(Boolean);
        const fix = rawFix && (targeted.has(rawRegion(rawFix)) || ownRegions.some(id => targeted.has(id)))
          ? normalizePowerField(field, rawFix, stage, ref, true) : null;
        const conflicting = first?.status === "confirmed" && fix?.status === "confirmed" && (
          field === "input_limit" ? first.min_v !== fix.min_v || first.max_v !== fix.max_v
            : keyOf((first.reference || first.terminal).pin) !== keyOf((fix.reference || fix.terminal).pin) ||
              keyOf((first.reference || first.terminal).net) !== keyOf((fix.reference || fix.terminal).net));
        check[field] = conflicting ? { status: "unclear" }
          : fix || first || { status: original?.[field] != null ? "unclear" : "not_checked" };
        if (["unclear", "not_checked"].includes(check[field].status)) {
          const cited = rawRegion(rawFix || original?.[field]);
          const known = regions.get(cited);
          const area = known && (known.page === page || field === "input_limit" && known.page.purpose === "bom") ? [cited] : ownRegions;
          report(page, "power_evidence_pending", area, `${stage.name} · ${({ input: "输入回流", output: "输出参考端", control: "控制条件", input_limit: "输入工作范围" })[field]}`);
        }
      }
      powerChecks.set(stage.id, check);
    }
  }
  for (const { model } of kept) {
    if (model.topology !== fixedConverter) continue;
    const check = powerChecks.get(model.id), setup = model.fixed_dc_dc;
    const regulator = model.components.find(item => item.role === "regulator");
    const input = check?.input?.reference, output = check?.output?.reference;
    setup.paired_ports = Boolean(keyOf(regulator?.ref) === check?.component_ref &&
      check?.input?.status === "confirmed" && check.output?.status === "confirmed" &&
      keyOf(input.pin) !== keyOf(output.pin) && JSON.stringify(input.bbox) !== JSON.stringify(output.bbox));
    if (check?.control?.status !== (setup.enable_wiring === "no_pin" ? "not_applicable" : "confirmed")) {
      setup.enable_wiring = "unclear";
    }
  }
  for (const point of points.values()) {
    if (!point.binding) continue;
    const stage = stages.get(point.binding.stage_id);
    if (!stage || stage.source_id !== point.source_id || stage.board_id !== point.board_id ||
        !point.net || stage[`${point.binding.port}_net`] !== point.net) {
      delete point.binding;
      report(pageFor(point.source_id), "unconfirmed_test_point_binding", [point.region_id], point.id);
    }
  }
  const drawingLinks = new Map(), incoming = new Map();
  const revisedLinks = new Set([...(list(secondModel.connections, 3000) ? secondModel.connections : []),
    ...(list(secondModel.observed_connections, 3000) ? secondModel.observed_connections : [])]);
  for (const link of observedLinks) {
    const from = stages.get(link?.from?.block_id), to = stages.get(link?.to?.block_id);
    if (!from || !to || from === to || keptIds.has(from.id) && keptIds.has(to.id) && !needsPowerEvidence ||
        !from.output_net || !to.input_net || link.from.source_id !== from.source_id || link.to.source_id !== to.source_id ||
        link.from.net !== from.output_net || link.to.net !== to.input_net ||
        from.board_id && to.board_id && from.board_id !== to.board_id && link.kind !== "connector" ||
        !text(link.evidence, 500)) continue;
    const sourceProof = evidence(link.from, pageFor(from.source_id), from.output_net, false);
    const targetProof = evidence(link.to, pageFor(to.source_id), to.input_net, false);
    if (!sourceProof && !targetProof) continue;
    if (link.status === "rejected" || rejectedLinks.has(linkKey(from.id, to.id))) continue;
    const samePage = from.source_id === to.source_id;
    const connected = sourceProof && targetProof && !conflictingLinks.has(to.id) && link.status !== "pending" &&
      (samePage ? link.kind === "net_name" && from.output_net === to.input_net
        : ["cross_reference", "connector"].includes(link.kind) && text(link.from.cross_ref) &&
          link.from.cross_ref === link.to.cross_ref && text(link.from.ref) && text(link.to.ref));
    const key = linkKey(from.id, to.id);
    const previous = drawingLinks.get(key);
    const proof = JSON.stringify([link.kind, link.from.ref, link.from.pin, link.from.cross_ref,
      link.to.ref, link.to.pin, link.to.cross_ref]);
    const endpoint = item => ({ ...copy(item, ["source_id", "net", "ref", "pin", "cross_ref", "region_id", "bbox"]),
      ...(!needsPowerEvidence && text(item.reference_net) ? { reference_net: item.reference_net.trim() } : {}) });
    const output = powerChecks.get(from.id)?.output, input = powerChecks.get(to.id)?.input;
    const referenceConflict = output?.reference?.net && input?.reference?.net &&
      keyOf(output.reference.net) !== keyOf(input.reference.net);
    const returnTargeted = [output?.reference?.region_id, input?.reference?.region_id, link.from.region_id, link.to.region_id]
      .some(id => targeted.has(id));
    const returnEvidence = needsPowerEvidence && connected && samePage && from.board_id === to.board_id &&
      output?.status === "confirmed" && input?.status === "confirmed" && !referenceConflict &&
      (!revisedLinks.has(link) || returnTargeted) && text(link.return_evidence, 500)
      ? link.return_evidence.trim() : "";
    drawingLinks.set(key, { from: from.id, to: to.id, status: connected &&
      (!previous || previous.status === "observed" && previous.proof === proof) ? "observed" : "pending", proof,
      ...(returnEvidence || previous?.return_evidence ? { return_evidence: returnEvidence || previous.return_evidence } : {}),
      evidence: link.evidence,
      ...(sourceProof ? { from_anchor: { ...endpoint(link.from), ...(returnEvidence && output.reference.net && input.reference.net
        ? { reference_net: output.reference.net } : {}) } } : {}),
      ...(targetProof ? { to_anchor: { ...endpoint(link.to), ...(returnEvidence && output.reference.net && input.reference.net
        ? { reference_net: output.reference.net } : {}) } } : {}) });
    if (!incoming.has(to.id)) incoming.set(to.id, new Set());
    incoming.get(to.id).add(from.id);
  }
  const drawingStructure = {
    stages: [...stages.values()].filter(stage => !keptIds.has(stage.id)),
    connections: [...drawingLinks.values()].map(({ proof, ...link }) =>
      ({ ...link, status: incoming.get(link.to).size > 1 ? "pending" : link.status })),
    page_notices: (request.sources || []).flatMap(source => (source.pdf?.upstream_unresolved || []).map(notice =>
      ({ reference: notice.reference, reason: notice.reason, source_id: source.id, page_no: source.pdf.page_no }))),
  };
  const pairedModelLinks = drawingStructure.connections.flatMap(link => {
    const from = stages.get(link.from), to = stages.get(link.to);
    if (link.status !== "observed" || !link.return_evidence || !keptIds.has(from.id) || !keptIds.has(to.id) ||
        ![from.topology, to.topology].includes(fixedConverter)) return [];
    return [{ id: `paired-${hash(linkKey(from.id, to.id)).slice(0, 12)}`, kind: "net_name", status: "confirmed",
      evidence: link.evidence, return_evidence: link.return_evidence,
      from: { block_id: from.id, ...link.from_anchor }, to: { block_id: to.id, ...link.to_anchor } }];
  });
  if (needsPowerEvidence) for (const link of drawingStructure.connections) {
    if (link.status !== "observed" || link.return_evidence) continue;
    const from = stages.get(link.from), to = stages.get(link.to);
    if (from.source_id !== to.source_id || from.board_id !== to.board_id) continue;
    const area = [powerChecks.get(from.id)?.output?.reference?.region_id, powerChecks.get(to.id)?.input?.reference?.region_id]
      .filter(Boolean);
    report(pages.get(to.source_id), "power_return_path_pending", area.length ? area :
      [...from.anchors, ...to.anchors].map(item => item.region_id), `${from.name} → ${to.name}`);
  }
  const entries = new Map(), conflictingEntries = new Set(), stageOutputs = new Map();
  const outputKey = (source, board, net) => JSON.stringify([source, board, keyOf(net)]);
  for (const stage of stages.values()) {
    const key = outputKey(stage.source_id, stage.board_id, stage.output_net);
    if (!stageOutputs.has(key)) stageOutputs.set(key, []);
    stageOutputs.get(key).push(stage.id);
  }
  for (const [index, model] of [firstModel, secondModel].entries()) {
    if (!list(model.power_entries, 200)) continue;
    for (const raw of model.power_entries) {
      const page = pageFor(raw?.source_id);
      if (!coveredLocation(raw, page, index === 1) || !text(raw.ref, 80) ||
          !text(raw.pin, 80) || !text(raw.return_pin, 80) || keyOf(raw.pin) === keyOf(raw.return_pin) ||
          !text(raw.net) || !text(raw.reference_net) || keyOf(raw.net) === keyOf(raw.reference_net) ||
          !text(raw.evidence, 500) || !list(raw.target_ids, 200)) continue;
      const board_id = optional(raw.board_id);
      const connector = inventory.get(`${page.source_id}:${board_id}:${keyOf(raw.ref)}:${JSON.stringify(raw.bbox)}`);
      if (connector?.drawing_kind !== "connector" || !connector.functional_areas?.includes("input_power")) continue;
      const producers = stageOutputs.get(outputKey(page.source_id, board_id, raw.net)) || [];
      const target_ids = [...new Set(raw.target_ids)].filter(id => {
        const stage = stages.get(id);
        return stage?.source_id === page.source_id && stage.board_id === board_id && keyOf(stage.input_net) === keyOf(raw.net) &&
          stage.status !== "unconfirmed_connection" && !incoming.has(id) && !dependents.get(id)?.length &&
          !conflictingLinks.has(id) && !producers.some(parent => parent !== id);
      });
      if (!target_ids.length) continue;
      const identity = JSON.stringify([page.source_id, board_id, keyOf(raw.ref), keyOf(raw.pin), keyOf(raw.return_pin)]);
      if (conflictingEntries.has(identity)) continue;
      const previous = entries.get(identity);
      if (previous && (keyOf(previous.net) !== keyOf(raw.net) || keyOf(previous.reference_net) !== keyOf(raw.reference_net) ||
          JSON.stringify(previous.bbox) !== JSON.stringify(raw.bbox))) {
        entries.delete(identity); conflictingEntries.add(identity); continue;
      }
      if (previous) previous.target_ids = [...new Set([...previous.target_ids, ...target_ids])];
      else entries.set(identity, { id: `supply-${hash(identity).slice(0, 16)}`, source_id: page.source_id, board_id,
        ...copy(raw, ["ref", "pin", "return_pin", "net", "reference_net", "bbox", "region_id", "evidence"]), target_ids });
    }
  }
  const entryClaims = new Map();
  for (const entry of entries.values()) for (const id of entry.target_ids) entryClaims.set(id, (entryClaims.get(id) || 0) + 1);
  const powerEntries = [...entries.values()].map(entry => ({ ...entry,
    target_ids: entry.target_ids.filter(id => entryClaims.get(id) === 1) })).filter(entry => entry.target_ids.length);
  const tracedSupply = Array.isArray(firstModel.power_entries) || Array.isArray(secondModel.power_entries);
  const temperatures = [firstModel, secondModel].flatMap((model, index) => {
    const row = model.project_temperature;
    const page = pageFor(row?.source_id);
    if (row?.scope !== "project" || !coveredLocation(row, page, index === 1) || !text(row.quote, 500) ||
        !finite(row.tempMin) || !finite(row.tempMax) || row.tempMin < -273.15 || row.tempMin > row.tempMax) return [];
    const values = { tempMin: row.tempMin, tempMax: row.tempMax };
    return [{ values, source: { kind: "schematic", verified: true, reference: `${page.name || page.source_id} · ${row.quote.trim()}`,
      source_id: page.source_id, region_id: row.region_id, bbox: row.bbox, quote: row.quote.trim(), values } }];
  });
  const temperature = temperatures[0];
  const projectConditions = temperature && temperatures.every(item => item.values.tempMin === temperature.values.tempMin &&
    item.values.tempMax === temperature.values.tempMax) ? { temperature } : null;
  const inputs = new Map(), extra = data => list(data.external_inputs, 3000) ? data.external_inputs : [];
  for (const input of [...extra(firstModel), ...extra(secondModel)]) {
    if (!object(input) || !keptIds.has(input.block_id) || dependents.get(input.block_id)?.length) continue;
    const next = { block_id: input.block_id, nominal: decimal(input.nominal), tolerance: decimal(input.tolerance),
      reference: optional(input.reference, 500), ...(object(input.source) ? { source: input.source } : {}) };
    if (!next.nominal || !finite(next.tolerance) || next.tolerance < 0 || next.tolerance >= 1 || !next.reference) continue;
    if (tracedSupply && (next.source?.kind !== "schematic" ||
        !conditionConfirmed(next.source, { nominal: next.nominal, tolerance: next.tolerance }))) continue;
    if (!inputs.has(input.block_id)) inputs.set(input.block_id, next);
    else if (JSON.stringify(inputs.get(input.block_id)) !== JSON.stringify(next)) inputs.set(input.block_id, null);
  }
  const result = {
    schema_version: request.type === "joint" ? 2 : 1,
    source_image: request.fingerprint,
    vin_nom: null, blocks: kept.map(row => row.model),
    connections: [...resolvedLinks.values(), ...rejectedLinks.values(), ...pairedModelLinks]
      .filter(link => keptIds.has(link.to.block_id) && keptIds.has(link.from.block_id)),
    external_inputs: [...inputs.values()].filter(Boolean),
    inventory: [...inventory.values()], analysis_note: optional(review?.extraction?.analysis_note || initial?.extraction?.analysis_note, 2000),
    ...(tracedSupply ? { power_entries: powerEntries } : {}),
    ...(projectConditions ? { project_conditions: projectConditions } : {}),
    ...(points.size ? { test_points: [...points.values()] } : {}),
    ...(drawingStructure.stages.length || drawingStructure.connections.length || drawingStructure.page_notices.length
      ? { drawing_structure: drawingStructure } : {}),
    recognition: {
      version: VERSION, inlet_evidence_version: INLET_EVIDENCE_VERSION,
      ...(readsFixedConverters ? { fixed_dc_dc_version: FIXED_DC_DC_VERSION } : {}),
      ...(needsBomEvidence ? { bom_evidence_version: BOM_EVIDENCE_VERSION, bom_audit: bomStatuses } : {}),
      ...(needsPowerEvidence ? { power_evidence_version: POWER_EVIDENCE_VERSION, power_checks: [...powerChecks.values()] } : {}),
      status: !kept.length ? "unconfirmed" : unresolved.length ? "partial" : "accepted",
      total_regions: regions.size, readable_regions: [...coverage.values()].filter(value => value === "readable").length,
      review_rounds: review ? 1 : 0, unresolved,
      evidence: kept.map(row => ({ block_id: row.model.id, source_id: row.page.source_id, anchors: row.anchors })),
    },
  };
  const targetIds = new Map();
  for (const { code, label, region_ids } of unresolved) for (const id of region_ids) {
    if (code.startsWith("bom_")) continue;
    if (!targetIds.has(id)) targetIds.set(id, []);
    if (code === "power_evidence_pending" || code === "power_return_path_pending")
      targetIds.get(id).push({ code, label });
  }
  const reviewTargets = [...targetIds].filter(([id]) => regions.has(id)).map(([id, checks]) => {
    const { page, ...region } = regions.get(id);
    return { ...region, source_id: page.source_id, rect: expand(region.rect, page), ...(checks.length ? { checks } : {}) };
  });
  for (const [sourceId, findings] of bomReviews) {
    const page = pages.get(sourceId);
    if (!page) continue;
    const { page: _page, ...region } = regions.get(`${sourceId}.overview`);
    if (findings.some(finding => !finding.bbox)) {
      const existing = reviewTargets.find(target => target.id === region.id);
      if (existing) existing.checks = [...(existing.checks || []), ...findings];
      else reviewTargets.push({ ...region, source_id: sourceId, checks: findings });
      continue;
    }
    const groups = new Map();
    for (const finding of findings) {
      if (!groups.has(finding.audit_row_id)) groups.set(finding.audit_row_id, []);
      groups.get(finding.audit_row_id).push(finding);
    }
    const rows = [...groups.values()].sort(([a], [b]) => a.bbox[1] - b.bbox[1]);
    // Keep visual review bounded even if an entire table was omitted.
    const chunkSize = Math.ceil(rows.length / 12);
    for (let i = 0; i < rows.length; i += chunkSize) {
      const checks = rows.slice(i, i + chunkSize).flat();
      const left = Math.min(...checks.map(check => check.bbox[0]));
      const top = Math.min(...checks.map(check => check.bbox[1]));
      const right = Math.max(...checks.map(check => check.bbox[0] + check.bbox[2]));
      const bottom = Math.max(...checks.map(check => check.bbox[1] + check.bbox[3]));
      reviewTargets.push({ id: `${sourceId}.bom-review-${i + 1}`, kind: "tile", source_id: sourceId,
        rect: expand([left, top, right - left, bottom - top], page), checks });
    }
  }
  return { result, reviewTargets, bom };
}

function recognitionDir(dataRoot, requestId, dispatch) {
  if (!taskId.test(requestId) || !dispatchId.test(dispatch)) throw new Error("识图交接标识无效");
  return path.join(dataRoot, "copilot_outbox", requestId, ".recognition", dispatch);
}

function sameClaim(receipt, claim, round) {
  return receipt?.session_id === claim.session_id && receipt.request_id === claim.request_id &&
    receipt.dispatch_id === claim.dispatch_id && receipt.claim_id === claim.claim_id && receipt.round === round;
}

function readCandidate(file) {
  let info;
  try { info = fs.statSync(file); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
  if (!info.isFile() || info.size > MAX_CANDIDATE_BYTES) throw new Error("识图候选不是有效文件或超过大小限制");
  const candidate = read(file);
  if (!object(candidate)) throw new Error("识图候选必须为 JSON 对象");
  return candidate;
}

function validBom(value, sources) {
  if (!list(value?.rows, 5000)) return null;
  const allowed = new Map(sources.filter(source => source.purpose === "bom").map(source => [source.id, source]));
  if (!allowed.size) return null;
  const rows = value.rows.filter(row => {
    const source = allowed.get(row?.source?.source_id);
    return source && (!source.pdf || row.source.page_no === source.pdf.page_no) &&
      list(row.refs, 300) && row.refs.length && row.refs.every(ref => text(ref));
  });
  return { schema_version: 1, rows };
}

function reconcileRecognition(dataRoot, sessionId, active, crop) {
  if (!active || active.system_state !== "extracting" || active.session_id !== sessionId) return null;
  const status = active.task_progress;
  if (!status || !taskId.test(status.request_id) || !dispatchId.test(status.dispatch_id)) return null;
  const requestId = status.request_id;
  const inbox = path.join(dataRoot, "copilot_inbox");
  const requestFile = path.join(inbox, `${requestId}.request.json`);
  const request = read(requestFile);
  if (request?.recognition?.version !== VERSION) return null;
  const archive = path.join(dataRoot, "copilot_outbox", requestId);
  const manifest = read(path.join(archive, "task.json"));
  if (manifest?.recognition_version !== VERSION || manifest.fingerprint !== requestId ||
      JSON.stringify(manifest.recognition) !== JSON.stringify(request.recognition)) throw new Error("原图验收清单已变化");
  const modelPath = path.join(archive, "extraction.json");
  if (fs.existsSync(modelPath)) throw new Error("新版识图不能直接写入正式模型，请重载 VS Code 后使用新版 Skill");
  const directory = recognitionDir(dataRoot, requestId, status.dispatch_id);
  const claim = read(path.join(inbox, `.${requestId}.progress.json`));
  if (!claim?.claim_id || claim.session_id !== sessionId || claim.request_id !== requestId ||
      claim.dispatch_id !== status.dispatch_id || claim.stage === "error") return null;
  const identity = copy(claim, ["session_id", "request_id", "dispatch_id", "claim_id"]);
  const roundOneFile = path.join(directory, "decision-1.json");
  const firstDecision = read(roundOneFile);
  const round = firstDecision?.result === "REVIEW_REQUIRED" ? 2 : 1;
  if (firstDecision && !sameClaim(firstDecision, claim, 1)) throw new Error("识图复核记录不属于当前任务");
  const decisionFile = path.join(directory, `decision-${round}.json`);
  if (fs.existsSync(decisionFile)) return null;
  const candidate = readCandidate(path.join(directory, `candidate-${round}.json`));
  if (!candidate) return null;
  if (!sameClaim(candidate, claim, round)) throw new Error("识图候选不属于当前接管或复核轮次");
  const initial = round === 1 ? candidate : readCandidate(path.join(directory, "candidate-1.json"));
  if (!sameClaim(initial, claim, 1) || round === 2 && hash(JSON.stringify(initial)) !== firstDecision.candidate_digest) {
    throw new Error("首轮识图候选已变化，不能与复核结果合并");
  }
  for (const source of manifest.sources) {
    if (source.fingerprint && hash(fs.readFileSync(path.join(archive, source.file))) !== source.fingerprint) {
      throw new Error("识图原图已变化，须重新提交");
    }
  }
  const { result, reviewTargets, bom } = analyzeCandidate({ ...request, sources: manifest.sources },
    initial, round === 2 ? candidate : null, firstDecision?.regions);
  if (round === 1 && reviewTargets.length) {
    const regions = reviewTargets.map(region => ({ ...region,
      image: path.relative(archive, path.join(directory, "review", `${region.id}.png`)) }));
    for (const page of manifest.recognition.pages) {
      const selected = regions.filter(region => region.source_id === page.source_id);
      if (selected.length) crop(archive, page.regions[0].image, selected);
    }
    write(decisionFile, JSON.stringify({ ...identity, round, result: "REVIEW_REQUIRED", regions,
      candidate_digest: hash(JSON.stringify(initial)) }));
    return { review: true, requestId, regions: reviewTargets.length };
  }
  if (request.type === "joint") result.sources = manifest.sources;
  if (bom) write(path.join(archive, "bom.json"), JSON.stringify(bom));
  const data = JSON.stringify(result);
  write(path.join(archive, "recognition-commit.json"), JSON.stringify({
    version: VERSION, fingerprint: requestId, status: result.recognition.status, digest: hash(data),
  }));
  write(modelPath, data);
  write(decisionFile, JSON.stringify({ ...identity, round, result: "DRAWING_ACCEPTED",
    recognition_status: result.recognition.status, modules: result.blocks.length }));
  fs.rmSync(requestFile);
  if (request.type !== "joint") fs.rmSync(path.join(inbox, `${requestId}.png`), { force: true });
  return { requestId, status: result.recognition.status, modules: result.blocks.length };
}

module.exports = { VERSION, coveragePlan, prepareRecognition, savedRecognition, recognitionSlot, analyzeCandidate, reconcileRecognition };
