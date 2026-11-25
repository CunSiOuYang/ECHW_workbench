const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const VERSION = 2;
const MAX_CANDIDATE_BYTES = 12 * 1024 * 1024;
const taskId = /^[a-f0-9]{12}$/;
const dispatchId = /^[a-f0-9-]{36}$/;
const topologies = new Set(["buck_adj", "ldo_fixed", "charge_pump_inverter"]);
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

function prepareRecognition(archive, sources, crop) {
  const plan = coveragePlan(sources);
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
    const fingerprint = hash(`drawing-recognition:${VERSION}:${scope}:${attempt}`).slice(0, 12);
    const directories = ["copilot_outbox", "library"].map(root => path.join(dataRoot, root, fingerprint));
    for (const archiveDir of directories) {
      const existingJson = path.join(archiveDir, "extraction.json");
      if (!fs.existsSync(existingJson)) continue;
      const saved = savedRecognition(existingJson);
      if (saved.published && !saved.legacy && saved.status === "accepted") {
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
  const pages = new Map(plan.pages.map(page => [page.source_id, page]));
  const regions = new Map(plan.pages.flatMap(page => page.regions.map(region => [region.id, { ...region, page }])));
  const targeted = new Map(targets.map(region => [region.id, region]));
  const coverage = readCoverage(initial?.coverage, regions);
  if (review) {
    const revised = readCoverage(review.coverage, targeted);
    for (const [id] of targeted) coverage.set(id, revised.get(id) || "unclear");
  }
  const pageBox = page => [0, 0, page.width, page.height];
  const pageFor = id => pages.get(id || (pages.size === 1 ? plan.pages[0].source_id : ""));
  const usable = page => page?.purpose === "circuit";
  const unresolved = [];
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
  function evidence(anchor, page, net, checkingReview) {
    if (!object(anchor) || !text(anchor.pin) || keyOf(anchor.net) !== keyOf(net)) return false;
    if (!within(anchor.bbox, pageBox(page))) return false;
    const region = regions.get(anchor.region_id);
    if (!region || region.page !== page || coverage.get(region.id) !== "readable") return false;
    const span = checkingReview ? targeted.get(region.id)?.rect : region.rect;
    return span && within(anchor.bbox, span);
  }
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
      if (!topologies.has(raw.topology)) { diagnostic("unsupported_topology"); continue; }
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
  const bom = bomSources.length ? { schema_version: 1,
    rows: [...(originalBom?.rows || []).filter(row => !revisedSources.has(row.source.source_id)), ...reviewedRows] } : null;
  for (const source of bomSources) {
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
    }
  }
  const keptIds = new Set(kept.map(row => row.model.id));
  const inputs = new Map(), extra = data => list(data.external_inputs, 3000) ? data.external_inputs : [];
  for (const input of [...extra(firstModel), ...extra(secondModel)]) {
    if (!object(input) || !keptIds.has(input.block_id) || dependents.get(input.block_id)?.length) continue;
    const next = { block_id: input.block_id, nominal: decimal(input.nominal), tolerance: decimal(input.tolerance),
      reference: optional(input.reference, 500), ...(object(input.source) ? { source: input.source } : {}) };
    if (!next.nominal || !finite(next.tolerance) || next.tolerance < 0 || next.tolerance >= 1 || !next.reference) continue;
    if (!inputs.has(input.block_id)) inputs.set(input.block_id, next);
    else if (JSON.stringify(inputs.get(input.block_id)) !== JSON.stringify(next)) inputs.set(input.block_id, null);
  }
  const result = {
    schema_version: request.type === "joint" ? 2 : 1,
    source_image: request.fingerprint,
    vin_nom: null, blocks: kept.map(row => row.model),
    connections: [...resolvedLinks.values(), ...rejectedLinks.values()]
      .filter(link => keptIds.has(link.to.block_id) && keptIds.has(link.from.block_id)),
    external_inputs: [...inputs.values()].filter(Boolean),
    inventory: [...inventory.values()], analysis_note: optional(review?.extraction?.analysis_note || initial?.extraction?.analysis_note, 2000),
    recognition: {
      version: VERSION, status: !kept.length ? "unconfirmed" : unresolved.length ? "partial" : "accepted",
      total_regions: regions.size, readable_regions: [...coverage.values()].filter(value => value === "readable").length,
      review_rounds: review ? 1 : 0, unresolved,
      evidence: kept.map(row => ({ block_id: row.model.id, source_id: row.page.source_id, anchors: row.anchors })),
    },
  };
  const targetIds = new Set(unresolved.flatMap(issue => issue.region_ids));
  const reviewTargets = [...targetIds].map(id => regions.get(id)).filter(Boolean).map(({ page, ...region }) => ({
    ...region, source_id: page.source_id, rect: expand(region.rect, page),
  }));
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
  const { result, reviewTargets, bom } = analyzeCandidate(request, initial, round === 2 ? candidate : null, firstDecision?.regions);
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
