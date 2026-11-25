(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PdfEvidence = factory();
})(globalThis, function () {
  const maxItems = 10000;
  const maxTextLength = 160000;
  const maxRefs = 256;
  const maxRows = 80;
  const designator = /^(?:R|C|L|D|CR|Q|U|IC|TP|J|P|F|FB|LED|SW|X|Y|JP|CN|RN|RP|VR|T|K|Z)\d{1,6}[A-Z]{0,2}$/i;
  const partCode = /^[a-z0-9][a-z0-9._/+()-]{0,63}$/i;
  const printedPart = (field, value) => typeof value === "string" && (partCode.test(value) ||
    field !== "manufacturer_part" && /^\d{1,4}(?: \d{3,8}){1,4}$/.test(value));
  const partFields = ["manufacturer_part", "internal_part", "listed_part"];
  const headerRoles = new Map(Object.entries({
    refs: ["ref", "refdes", "reference", "references", "designator", "designators", "partreference",
      "referencedesignator", "referencedesignators", "位号", "器件位号", "参考位号"],
    quantity: ["qty", "quantity", "数量", "用量"],
    manufacturer_part: ["mpn", "mfrpartnumber", "mfrpartno", "manufacturerpartnumber", "manufacturerpartno",
      "制造商料号", "厂商料号", "原厂料号", "制造商型号", "厂家型号"],
    internal_part: ["internalpartnumber", "materialnumber", "materialno", "erpcode", "物料编号", "物料编码", "内部料号"],
    listed_part: ["partnumber", "partno", "part#", "pn", "料号"],
  }).flatMap(([role, names]) => names.map(name => [name, role])));
  const fallbackReasons = new Set(["no_text", "no_designators", "unrecognized_table", "read_error", "read_limit", "invalid_hints", "payload_limit"]);
  const clean = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";

  function horizontalRows(items, viewport) {
    const spans = [];
    for (const item of items) {
      const text = clean(item.str);
      if (!text || !Array.isArray(item.transform) || item.transform.length !== 6 ||
          !item.transform.every(Number.isFinite) || !Number.isFinite(item.width) || item.width <= 0) continue;
      const [a, b, , , left, bottom] = item.transform;
      const [x, y] = viewport.convertToViewportPoint(left, bottom);
      const [dx, dy] = viewport.convertToViewportPoint(left + a, bottom + b);
      if (dx <= x || Math.abs(dy - y) > (dx - x) * 0.05 ||
          x < 0 || y < 0 || x > viewport.width || y > viewport.height) continue;
      spans.push({ text, x, y, right: x + item.width, fontScale: dx - x });
    }
    spans.sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    for (const span of spans) {
      const row = rows.at(-1);
      if (row && span.y - row.y <= 1.5) row.cells.push(span);
      else rows.push({ y: span.y, cells: [span] });
    }
    for (const row of rows) row.cells.sort((a, b) => a.x - b.x);
    return rows;
  }

  function findHeader(rows) {
    const headers = rows.flatMap((row, index) => {
      const columns = row.cells.map(cell => ({ ...cell, role: headerRoles.get(cell.text.toLowerCase().replace(/[\s./:_-]/g, "")) }));
      const roles = columns.filter(column => column.role).map(column => column.role);
      if (!roles.includes("refs") || !roles.includes("quantity") || !partFields.some(field => roles.includes(field))) return [];
      return [{ index, y: row.y, columns, ambiguous: new Set(roles).size !== roles.length ||
        columns.some((column, i) => i > 0 && columns[i - 1].right >= column.x) }];
    });
    return headers.length === 1 && !headers[0].ambiguous ? headers[0] : null;
  }

  // Real printed tables can center headings while right-aligning row values. In that
  // case only visible grid rules, not heading positions, establish cell membership.
  function gridBands(header, rules) {
    const leftText = header.columns[0].x;
    const rightText = header.columns.at(-1).right;
    const horizontal = rules.filter(rule => rule.axis === "y" && rule.start <= leftText && rule.end >= rightText);
    const top = horizontal.filter(rule => rule.at < header.y - 1).sort((a, b) => b.at - a.at)[0];
    const bottom = horizontal.filter(rule => rule.at > header.y + 1).sort((a, b) => a.at - b.at)[0];
    if (!top || !bottom || bottom.at - top.at > 64 ||
        Math.abs(top.start - bottom.start) > 2 || Math.abs(top.end - bottom.end) > 2) return null;
    const bounds = values => values.sort((a, b) => a - b).filter((value, i, all) => !i || value - all[i - 1] > 1.5);
    const vertical = rules.filter(rule => rule.axis === "x" && rule.at >= top.start - 2 && rule.at <= top.end + 2 &&
      rule.start <= bottom.at + 2 && rule.end >= bottom.at + 8);
    const xs = bounds(vertical.map(rule => rule.at));
    if (xs.length < 4 || xs.length > 24 || Math.abs(xs[0] - top.start) > 2 || Math.abs(xs.at(-1) - top.end) > 2) return null;
    const columnIndex = cell => xs.findIndex((x, i) => i < xs.length - 1 && cell.x >= x - 1 && cell.right <= xs[i + 1] + 1);
    const roles = new Map();
    for (const column of header.columns) {
      const i = columnIndex(column);
      if (i < 0 || roles.has(i)) return null;
      roles.set(i, column.role);
    }
    const end = Math.min(...vertical.map(rule => rule.end));
    const ys = bounds(horizontal.filter(rule => rule.at >= bottom.at - 1.5 && rule.at <= end + 2 &&
      Math.abs(rule.start - top.start) <= 2 && Math.abs(rule.end - top.end) <= 2).map(rule => rule.at));
    return ys.length >= 2 && ys.length <= 401 ? { xs, ys, roles, columnIndex } : null;
  }

  function collectWordGaps(glyphs, pairs) {
    let word = "", width = 0, previous = null;
    const finish = gap => {
      if (previous && /^\d{1,4}$/.test(previous.word) && partCode.test(word) && previous.gap >= 100 && previous.gap <= 1000) {
        const key = `${previous.word} ${word}`;
        const proof = { quantity: previous.word, part: word, prefix: previous.width, gap: previous.gap, suffix: width };
        const others = pairs.get(key) || [];
        if (!others.some(item => item.prefix === proof.prefix && item.gap === proof.gap && item.suffix === proof.suffix)) {
          if (others.length < 8) others.push(proof);
          pairs.set(key, others);
        }
      }
      previous = word ? { word, width, gap } : null;
      word = ""; width = 0;
    };
    for (const glyph of glyphs) {
      if (typeof glyph === "number") {
        if (glyph <= -100) finish(-glyph);
        else if (word) width -= glyph;
        else if (previous) previous.gap -= glyph;
      } else if (/^[a-z0-9._/+()-]$/i.test(glyph?.unicode) && Number.isFinite(glyph.width) && glyph.width > 0) {
        word += glyph.unicode; width += glyph.width;
      } else finish(0);
    }
    finish(0);
  }

  function vectorLayout(operatorList, viewport, pdfjs) {
    const { OPS, Util } = pdfjs;
    if (operatorList.fnArray.length > 20000) return {};
    const rules = [], transforms = [];
    const pairs = new Map();
    let matrix = [1, 0, 0, 1, 0, 0], pending = [], charSpacing = 0, wordSpacing = 0;
    const point = (x, y) => viewport.convertToViewportPoint(...Util.applyTransform([x, y], matrix));
    function segment(a, b) {
      if (!a || !b) return;
      if (Math.abs(a[0] - b[0]) < 0.2 && Math.abs(a[1] - b[1]) >= 10)
        pending.push({ axis: "x", at: a[0], start: Math.min(a[1], b[1]), end: Math.max(a[1], b[1]) });
      if (Math.abs(a[1] - b[1]) < 0.2 && Math.abs(a[0] - b[0]) >= 20)
        pending.push({ axis: "y", at: a[1], start: Math.min(a[0], b[0]), end: Math.max(a[0], b[0]) });
    }
    for (const [i, command] of operatorList.fnArray.entries()) {
      const args = operatorList.argsArray[i];
      if (command === OPS.save) transforms.push([matrix, charSpacing, wordSpacing]);
      else if (command === OPS.restore && transforms.length) [matrix, charSpacing, wordSpacing] = transforms.pop();
      else if (command === OPS.transform) matrix = Util.transform(matrix, args);
      else if (command === OPS.setCharSpacing) charSpacing = args[0];
      else if (command === OPS.setWordSpacing) wordSpacing = args[0];
      else if (command === OPS.showText && charSpacing === 0 && wordSpacing === 0 && pairs.size < 2000 && args[0].length <= 4000) {
        collectWordGaps(args[0], pairs);
      }
      else if (command === OPS.paintFormXObjectBegin) return {};
      else if (command === OPS.constructPath) {
        let cursor = 0, last = null, first = null;
        if (args[0].length > 4000) return {};
        for (const op of args[0]) {
          if (op === OPS.moveTo) first = last = point(args[1][cursor++], args[1][cursor++]);
          else if (op === OPS.lineTo) {
            const next = point(args[1][cursor++], args[1][cursor++]);
            segment(last, next); last = next;
          } else if (op === OPS.rectangle) {
            const [x, y, w, h] = args[1].slice(cursor, cursor + 4); cursor += 4;
            const corners = [point(x, y), point(x + w, y), point(x + w, y + h), point(x, y + h)];
            for (let n = 0; n < 4; n++) segment(corners[n], corners[(n + 1) % 4]);
            first = last = null;
          } else if (op === OPS.closePath) { segment(last, first); last = first; }
          else if ([OPS.curveTo, OPS.curveTo2, OPS.curveTo3].includes(op)) {
            cursor += op === OPS.curveTo ? 6 : 4;
            last = point(args[1][cursor - 2], args[1][cursor - 1]);
          } else return {};
        }
      } else if ([OPS.fill, OPS.eoFill, OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke].includes(command)) {
        if (rules.length + pending.length > 2400) return {};
        rules.push(...pending); pending = [];
      } else if (command === OPS.endPath) pending = [];
    }
    return { rules, pairs };
  }

  function fusedQuantityPart(cell, grid, pairs) {
    const col = grid.xs.findIndex((x, i) => cell.x > x && cell.x < grid.xs[i + 1]);
    const field = grid.roles.get(col + 1);
    if (grid.roles.get(col) !== "quantity" || !partFields.includes(field) ||
        cell.right <= grid.xs[col + 1] || cell.right > grid.xs[col + 2] + 1) return null;
    const boundary = grid.xs[col + 1];
    const em = cell.fontScale / 1000;
    // PDF.js may join text across the quantity and part cells. Require the
    // original glyph widths and spacing to actually fit on opposite sides.
    const matches = (pairs?.get(cell.text) || []).filter(proof => {
      const endQty = cell.x + proof.prefix * em;
      const startPart = endQty + proof.gap * em;
      return endQty <= boundary + 0.3 && startPart >= boundary - 0.3 &&
        Math.abs(startPart + proof.suffix * em - cell.right) <= 0.5;
    });
    return matches.length === 1 ? [["quantity", matches[0].quantity], [field, matches[0].part]] : null;
  }

  function bomTable(rows, height, { rules = [], pairs } = {}) {
    const header = findHeader(rows);
    if (!header) return { rows: [], skipped: 0, recognized: false };
    const grid = rules.length ? gridBands(header, rules) : null;
    const data = rows.slice(header.index + 1);
    const candidateRows = grid ? grid.ys.slice(0, -1).map((y, i) => ({
      y, cells: data.filter(line => line.y > y && line.y < grid.ys[i + 1]).flatMap(line => line.cells),
    })) : data;
    const parsed = [];
    const counts = new Map();
    let skipped = 0;
    for (const line of candidateRows) {
      const cells = Object.create(null);
      let overlap = false;
      for (const cell of line.cells) {
        const i = grid ? grid.columnIndex(cell) : header.columns.findIndex(column => Math.abs(cell.x - column.x) <= 2);
        const role = grid ? grid.roles.get(i) : header.columns[i]?.role;
        if (i < 0) {
          if (grid) {
            const split = fusedQuantityPart(cell, grid, pairs);
            if (!split || split.some(([field]) => cells[field])) overlap = true;
            else for (const [field, value] of split) cells[field] = value;
          }
          continue;
        }
        if (!role) continue;
        if (cells[role] && (role !== "refs" || !grid) ||
            !grid && header.columns[i + 1] && cell.right > header.columns[i + 1].x + 1) overlap = true;
        cells[role] = cells[role] ? `${cells[role]} ${cell.text}` : cell.text;
      }
      if (!cells.refs && !cells.quantity && !partFields.some(field => cells[field])) continue;
      const refs = cells.refs?.toUpperCase().split(/[\s,;]+/).filter(Boolean) || [];
      const validRefs = refs.length && new Set(refs).size === refs.length && refs.every(ref => designator.test(ref));
      if (validRefs) for (const ref of refs) counts.set(ref, (counts.get(ref) || 0) + 1);
      const carriesQty = cells.quantity !== undefined;
      const qty = /^\d+$/.test(cells.quantity || "") ? Number(cells.quantity) : null;
      const parts = partFields.filter(field => printedPart(field, cells[field]));
      if (overlap || !parts.length || (!grid || carriesQty) && (!qty || refs.length !== qty) ||
          !validRefs || refs.length > maxRefs ||
          parts.length !== partFields.filter(field => cells[field]).length || parsed.length >= maxRows) {
        skipped++;
        continue;
      }
      parsed.push({ refs, ...(carriesQty ? { quantity: qty } : {}), ...Object.fromEntries(parts.map(field => [field, cells[field]])),
        row_y: Math.round(line.y / height * 10000) / 10000 });
    }
    // Repeated refs on the same page are not a safe row-to-part association.
    const unique = parsed.filter(row => row.refs.every(ref => counts.get(ref) === 1));
    return { rows: unique, skipped: skipped + parsed.length - unique.length, recognized: true, ruled: Boolean(grid) };
  }

  function summarizePage(items, viewport, layout) {
    if (!Array.isArray(items) || items.length > maxItems ||
        items.reduce((length, item) => length + (item.str?.length || 0), 0) > maxTextLength) return { reason: "read_limit" };
    const text = items.map(item => clean(item.str)).filter(Boolean);
    if (!text.length) return { reason: "no_text" };
    const refs = [...new Set(text.filter(token => designator.test(token)).map(token => token.toUpperCase()))].slice(0, maxRefs);
    const explicitParts = new Set();
    for (const token of text) {
      const listed = /^(?:MPN|MFR(?:\.?\s+PART\s+(?:NUMBER|NO\.?))?|MANUFACTURER\s+PART\s+(?:NUMBER|NO\.?)|制造商料号|原厂料号)\s*[:：]\s*(.+)$/i.exec(token)?.[1];
      if (listed && partCode.test(listed)) explicitParts.add(listed);
    }
    return { refs, explicit_parts: [...explicitParts].slice(0, 32),
      bom: bomTable(horizontalRows(items, viewport), viewport.height, layout) };
  }

  async function readPage(page, waitMs, pdfjs) {
    if (!(waitMs > 0)) return { reason: "read_limit" };
    const reader = page.streamTextContent().getReader();
    let timer, complete = false;
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs); });
    try {
      const items = [];
      let textLength = 0;
      for (;;) {
        const chunk = await Promise.race([reader.read(), timeout]);
        if (!chunk) return { reason: "read_limit" };
        if (chunk.done) { complete = true; break; }
        textLength += chunk.value.items.reduce((length, item) => length + (item.str?.length || 0), 0);
        if (items.length + chunk.value.items.length > maxItems || textLength > maxTextLength) return { reason: "read_limit" };
        items.push(...chunk.value.items);
      }
      const viewport = page.getViewport({ scale: 1 });
      const result = summarizePage(items, viewport);
      if (result.bom?.recognized && pdfjs) {
        const operators = await Promise.race([page.getOperatorList(), timeout]);
        if (operators) return summarizePage(items, viewport, vectorLayout(operators, viewport, pdfjs));
      }
      return result;
    } finally {
      clearTimeout(timer);
      if (complete) reader.releaseLock();
      else void reader.cancel().catch(error => console.warn("PDF text stream could not be canceled:", error.message));
    }
  }

  function safeList(value, max, predicate) {
    if (!Array.isArray(value) || value.length > max || !value.every(predicate)) throw new Error("Invalid PDF hint list");
    return value;
  }

  function project(source, hint) {
    const page = { source_id: source.id, doc_fp: source.pdf.doc_fp, page_no: source.pdf.page_no,
      purpose: source.purpose || "circuit" };
    const fallback = reason => ({ ...page, status: "fallback", reason });
    if (!hint || hint.doc_fp !== page.doc_fp || hint.page_no !== page.page_no || typeof hint.text !== "object" || !hint.text) {
      return fallback("invalid_hints");
    }
    const text = hint.text;
    if (text.reason) return fallback(fallbackReasons.has(text.reason) ? text.reason : "invalid_hints");
    try {
      const ref = value => typeof value === "string" && designator.test(value);
      const part = value => typeof value === "string" && partCode.test(value);
      if (page.purpose === "bom") {
        const rows = safeList(text.bom?.rows, maxRows, value => value && typeof value === "object").map(row => {
          const refs = safeList(row.refs, maxRefs, ref);
          const fields = Object.fromEntries(partFields.filter(field => printedPart(field, row[field]))
            .map(field => [field, row[field]]));
          if (!refs.length || (row.quantity !== undefined || !text.bom.ruled) && row.quantity !== refs.length || new Set(refs).size !== refs.length ||
              !Object.keys(fields).length || partFields.some(field => row[field] !== undefined && !Object.hasOwn(fields, field)) ||
              !Number.isFinite(row.row_y) || row.row_y < 0 || row.row_y > 1) {
            throw new Error("Invalid PDF BOM hint row");
          }
          return { refs, ...(row.quantity !== undefined ? { quantity: row.quantity } : {}), ...fields, row_y: row.row_y };
        });
        if (!rows.length) return fallback("unrecognized_table");
        if (!Number.isSafeInteger(text.bom.skipped) || text.bom.skipped < 0 || text.bom.skipped > maxItems) throw new Error("Invalid skipped BOM row count");
        return { ...page, status: text.bom.skipped ? "partial" : "ready", rows, skipped_lines: text.bom.skipped };
      }
      const refs = safeList(text.refs, maxRefs, ref);
      const explicit = safeList(text.explicit_parts, 32, part);
      return refs.length || explicit.length ? { ...page, status: "ready", refs, explicit_manufacturer_parts: explicit }
        : fallback("no_designators");
    } catch (error) {
      console.warn("Ignoring invalid optional PDF evidence:", error.message);
      return fallback("invalid_hints");
    }
  }

  function requestHints(sources, hints) {
    const pages = [];
    let available = 160000;
    for (const [index, source] of sources.entries()) {
      if (!source.pdf || hints[index] === undefined) continue;
      let page = project(source, hints[index]);
      const bytes = JSON.stringify(page).length;
      if (bytes > available) {
        const { source_id, doc_fp, page_no, purpose } = page;
        page = { source_id, doc_fp, page_no, purpose, status: "fallback", reason: "payload_limit" };
      } else available -= bytes;
      pages.push(page);
    }
    return pages.length ? { schema_version: 1, pages } : null;
  }

  function hintSummary(localPdf) {
    return { pages: localPdf.pages.length, usable: localPdf.pages.filter(page => page.status !== "fallback").length,
      bomRows: localPdf.pages.reduce((sum, page) => sum + (page.rows?.length || 0), 0) };
  }

  return { summarizePage, readPage, requestHints, hintSummary };
});
