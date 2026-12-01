const identityKeys = ["item", "refs", "quantity", "listed_part", "internal_part", "manufacturer_part"];
const partKeys = identityKeys.slice(3);
const visualProblems = new Set(["conflict", "unreadable"]);
const normalizedColumns = { value: "value", tolerance: "tol", rated_power: "rated_power_w",
  rated_voltage: "rated_voltage_v", rated_current: "rated_current_a", tcr: "tcr_ppm" };
const trim = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
const number = "(?:\\d+(?:\\.\\d+)?|\\.\\d+)";
const pureNumber = new RegExp(`^${number}$`);
const refKey = refs => JSON.stringify([...refs].map(ref => trim(ref).toUpperCase()).sort());
const scalar = value => value && typeof value === "object" ? value.value : value;
const equal = (a, b) => typeof a === "number" && typeof b === "number"
  ? Number.isFinite(a) && Math.abs(a - b) <= 1e-10 * Math.max(1e-12, Math.abs(b))
  : a === b;

function originalFields(row) {
  const cells = new Map(row.cells.map(cell => [cell.key, cell]));
  const found = new Map(), conflicting = new Set();
  const family = row.refs.every(ref => /^R\d/i.test(ref)) ? "R" :
    row.refs.every(ref => /^C\d/i.test(ref)) ? "C" : row.refs.every(ref => /^L\d/i.test(ref)) ? "L" : "";
  const add = (field, value, cell) => {
    if (typeof value !== "string" && !Number.isFinite(value)) return;
    if (found.has(field) && !equal(found.get(field).value, value)) conflicting.add(field);
    if (!found.has(field)) found.set(field, { value, cell });
  };
  const matches = (text, re, convert, key, cell) => {
    for (const match of text.matchAll(re)) add(key, convert(match), cell);
  };
  const dimensions = { p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, "": 1 };
  for (const role of ["value", "tolerance", "rated_power", "package", "rated_voltage", "rated_current", "tcr", "description"]) {
    const cell = cells.get(role);
    if (!cell) continue;
    const raw = cell.text.normalize("NFKC");
    const text = role === "description" ? raw.replace(/\([^)]*\)/g, " ") : raw;
    if (["value", "description"].includes(role)) {
      if (family === "R") {
        matches(text, new RegExp(`(?:^|\\s)(${number})\\s*(M|[kK])\\s*(?:Ω|ohms?)?(?=\\s|$|[,;])`, "g"),
          m => Number(m[1]) * (m[2] === "M" ? 1e6 : 1000), "value", cell);
        matches(text, new RegExp(`(?:^|\\s)(${number})\\s*(?:Ω|ohms?|欧姆)(?=\\s|$|[,;])`, "gi"),
          m => Number(m[1]), "value", cell);
        if (role === "value") {
          const compact = /^(\d*)([RrKkM])(\d+)$/.exec(text);
          if (compact) add("value", Number(`${compact[1] || 0}.${compact[3]}`) *
            ({ R: 1, K: 1000, M: 1e6 })[compact[2].toUpperCase()], cell);
          if (pureNumber.test(text) && /阻值|ohm|Ω/i.test(cell.label)) add("value", Number(text), cell);
        }
      } else if (family) {
        const unit = family === "C" ? "f" : "h";
        matches(text, new RegExp(`(?:^|\\s)(${number})\\s*([pnumµμ]?)${unit}(?=\\s|$|[,;])`, "gi"),
          m => Number(m[1]) * dimensions[m[2].toLowerCase()], "value", cell);
      }
    }
    if (role === "tolerance" || role === "description" && family) {
      matches(text, new RegExp(`(?:^|\\s)[±+\\-/ ]*(${number})\\s*%(?=\\s|$|[,;])`, "g"),
        m => Number(m[1]) / 100, "tol", cell);
    }
    if (role === "rated_power" || role === "description" && family === "R") {
      matches(text, new RegExp(`(?:^|\\s)(${number})(?:\\s*\\/\\s*(${number}))?\\s*(W|mW)(?=\\s|$|[,;])`, "gi"),
        m => Number(m[1]) / (m[2] === undefined ? 1 : Number(m[2])) * (m[3].toLowerCase() === "mw" ? 0.001 : 1), "rated_power_w", cell);
    }
    if (role === "package") add("package", cell.text, cell);
    if (role === "description" && family) {
      matches(text, /(?:^|\s)(01005|0201|0402|0603|0805|1206|1210|1812|2010|2512)\s+(?:SMT|SMD)(?=\s|$|[,;])/gi,
        m => m[1], "package", cell);
    }
    if (role === "rated_voltage" || role === "description" && family === "C") {
      matches(text, new RegExp(`(?:^|\\s)(${number})\\s*(kV|V)(?=\\s|$|[,;])`, "gi"),
        m => Number(m[1]) * (m[2].toLowerCase() === "kv" ? 1000 : 1), "rated_voltage_v", cell);
    }
    if (role === "rated_current" || role === "description" && family === "L") {
      matches(text, new RegExp(`(?:^|\\s)(${number})\\s*(mA|A)(?=\\s|$|[,;])`, "gi"),
        m => Number(m[1]) * (m[2].toLowerCase() === "ma" ? 0.001 : 1), "rated_current_a", cell);
    }
    if (role === "tcr" || role === "description" && family === "R") {
      const basis = role === "tcr" ? "(?:\\s*\\/\\s*°?[CK])?" : "\\s*\\/\\s*°?[CK]";
      matches(text, new RegExp(`(?:^|\\s)±?(${number})\\s*ppm${basis}(?=\\s|$|[,;])`, "gi"),
        m => Number(m[1]), "tcr_ppm", cell);
    }
  }
  return { cells, found, conflicting };
}

function boundsInside(box, [x, y, w, h]) {
  return Array.isArray(box) && box.length === 4 && box.every(Number.isFinite) &&
    box[0] >= x && box[1] >= y && box[2] > 0 && box[3] > 0 && box[0] + box[2] <= x + w && box[1] + box[3] <= y + h;
}

function auditBomPage(plan, source, candidates, reviewed, targets) {
  const findings = [];
  const unknown = (reason = "") => findings.push({ code: "bom_source_unverified",
    label: `BOM 行列覆盖无法独立确认${reason ? `（${reason}）` : ""}`, fields: [] });
  if (!plan || plan.status !== "verified") unknown();
  const expected = plan?.rows || [];
  const resultRows = [];
  const attached = new Set();
  const matches = (list, row, taken) => list.filter(entry => {
    const id = entry.source?.audit_row_id;
    return !taken.has(entry) && (id ? id === row.id : refKey(entry.refs) === refKey(row.refs));
  });
  for (const sourceRow of expected) {
    const { cells, found, conflicting } = originalFields(sourceRow);
    const targeted = targets.some(region => region.source_id === source.id &&
      region.checks?.some(check => check.audit_row_id === sourceRow.id || check.code === "bom_source_unverified") &&
      boundsInside(sourceRow.bbox, region.rect));
    const first = matches(candidates, sourceRow, attached), corrections = targeted ? matches(reviewed, sourceRow, attached) : [];
    first.forEach(entry => attached.add(entry));
    corrections.forEach(entry => attached.add(entry));
    const firstRow = first.length === 1 ? first[0] : null;
    const corrected = corrections.length === 1 ? corrections[0] : null;
    const row = corrected ? { ...firstRow, ...corrected, properties: { ...firstRow?.properties, ...corrected.properties } } : firstRow;
    const visualProblem = corrected?.source?.visual_status !== "matched" &&
      [corrected, firstRow].find(candidate => visualProblems.has(candidate?.source?.visual_status));
    const printedItem = cells.get("item")?.text;
    const label = `${printedItem ? `BOM 第 ${printedItem} 项` : "BOM 行"} · ${sourceRow.refs.slice(0, 6).join("/")}`;
    const record = (code, fields = []) => findings.push({ code, label: fields.length ? `${label}：${fields.join("、")}` : label,
      audit_row_id: sourceRow.id, bbox: sourceRow.bbox, fields });
    const reviewFields = [];
    const properties = {}, fieldConflicts = {};
    for (const [key, { value, cell }] of found) {
      const originalSource = { kind: "bom", verified: true, source_id: source.id, page_no: source.pdf?.page_no,
        bbox: cell.bbox, quote: cell.text, reference: `${label} · ${cell.label}` };
      const supplied = scalar(row?.properties?.[key]);
      if (conflicting.has(key) || visualProblem) {
        fieldConflicts[key] = originalSource;
        continue;
      }
      if (row && !equal(supplied, value)) reviewFields.push(key);
      properties[key] = { value, source: originalSource };
    }
    const facts = Object.fromEntries(partKeys.filter(key => cells.has(key)).map(key => [key, cells.get(key).text]));
    const rawQuantity = cells.get("quantity")?.text;
    const quantity = /^\d{1,6}$/.test(rawQuantity || "") ? Number(rawQuantity) : undefined;
    const description = cells.get("description")?.text, notes = cells.get("notes")?.text;
    const identityOkay = row && refKey(row.refs) === refKey(sourceRow.refs) &&
      (quantity === undefined ? row.quantity === undefined : row.quantity === quantity) &&
      partKeys.every(key => trim(row[key]) === (facts[key] || ""));
    if (!row) record(first.length > 1 || corrections.length > 1 ? "bom_row_conflict" : "bom_row_missing");
    else if (!identityOkay || corrections.length > 1) record("bom_row_conflict");
    else {
      if (description && trim(row.description) !== description) reviewFields.unshift("规格原文");
      if (notes && trim(row.notes) !== notes) reviewFields.unshift("备注原文");
      if (reviewFields.length) record("bom_fields_missing", reviewFields);
    }
    if (conflicting.size) record("bom_spec_conflict", [...conflicting]);
    if (visualProblem) record("bom_visual_conflict");
    const unparsed = Object.entries(normalizedColumns)
      .filter(([column, key]) => cells.has(column) && !found.has(key)).map(([column]) => cells.get(column).label);
    if (unparsed.length) record("bom_field_unparsed", unparsed);
    const valid = Boolean(row && identityOkay && corrections.length <= 1);
    const dnp = quantity === 0 ? sourceRow.refs : Array.isArray(row?.dnp_refs) ?
      row.dnp_refs.filter(ref => sourceRow.refs.includes(ref)) : [];
    resultRows.push({ ...(valid ? row : { id: sourceRow.id }), refs: sourceRow.refs, ...facts, ...(quantity === undefined ? {} : { quantity }),
      ...(description ? { description } : {}), ...(notes ? { notes } : {}),
      dnp_refs: valid ? dnp : quantity === 0 ? sourceRow.refs : [], properties,
      ...(valid && Object.keys(row.properties || {}).some(key => !found.has(key)) ? {
        unverified_properties: Object.fromEntries(Object.entries(row.properties).filter(([key]) => !found.has(key))) } : {}),
      ...(Object.keys(fieldConflicts).length ? { unresolved_properties: fieldConflicts } : {}),
      ...(visualProblem ? { visual_evidence: { status: visualProblem.source.visual_status,
        quote: trim(visualProblem.source.visual_quote).slice(0, 1000) } } : {}),
      source_cells: sourceRow.cells, source: { ...(valid ? row.source : {}), source_id: source.id,
        page_no: source.pdf?.page_no, bbox: sourceRow.bbox, audit_row_id: sourceRow.id,
        reference: label, grade: visualProblem ? "unverified"
          : !valid || reviewFields.length || conflicting.size || unparsed.length ? "partial" : "verified" } });
  }
  // Only an independently matched row may supply numeric BOM facts. Unchecked
  // image rows remain visible but cannot turn inferred values into guarantees.
  const remaining = [...candidates, ...reviewed.filter(row => targets.some(region => region.source_id === source.id &&
    region.checks?.some(check => check.code === "bom_source_unverified") && boundsInside(row.source?.bbox, region.rect)))]
    .filter(row => !attached.has(row));
  if (remaining.length && plan?.status === "verified") unknown("候选含未对账行");
  const knownRefs = new Set(expected.flatMap(row => row.refs));
  for (const row of remaining) {
    if (row.refs.some(ref => knownRefs.has(trim(ref).toUpperCase()))) continue;
    resultRows.push({ ...row, unverified_properties: row.properties || {}, properties: {},
      source: { ...row.source, grade: "unverified" } });
  }
  return { findings, rows: resultRows, expected: expected.length, verified: resultRows.filter(row => row.source.grade === "verified").length };
}

module.exports = { auditBomPage };
