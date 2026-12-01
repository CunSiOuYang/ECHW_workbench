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
  const auditRef = /^[A-Z]{1,6}\d{1,6}[A-Z]{0,2}$/i;
  const maxAuditRows = 400;
  const headerRoles = new Map(Object.entries({
    refs: ["ref", "refdes", "reference", "references", "designator", "designators", "partreference",
      "referencedesignator", "referencedesignators", "位号", "器件位号", "参考位号"],
    quantity: ["qty", "quantity", "数量", "用量"],
    manufacturer_part: ["mpn", "mfrpartnumber", "mfrpartno", "manufacturerpartnumber", "manufacturerpartno",
      "制造商料号", "厂商料号", "原厂料号", "制造商型号", "厂家型号"],
    internal_part: ["internalpartnumber", "materialnumber", "materialno", "erpcode", "物料编号", "物料编码", "内部料号"],
    listed_part: ["partnumber", "partno", "part#", "pn", "料号"],
    item: ["item", "itemnumber", "itemno", "no", "序号", "行号"],
    description: ["description", "specification", "specifications", "物料描述", "描述", "规格", "规格描述"],
    notes: ["notes", "bomnotes", "remarks", "备注", "物料备注"],
    value: ["value", "nominalvalue", "标称值", "电气值", "阻值", "容值", "感值"],
    tolerance: ["tolerance", "tol", "容差", "精度"],
    package: ["package", "footprint", "封装", "焊盘"],
    rated_power: ["power", "ratedpower", "功率", "额定功率"],
    rated_voltage: ["voltage", "ratedvoltage", "电压", "额定电压"],
    rated_current: ["current", "ratedcurrent", "电流", "额定电流"],
    tcr: ["tcr", "temperaturecoefficient", "温漂", "温度系数"],
  }).flatMap(([role, names]) => names.map(name => [name, role])));
  const fallbackReasons = new Set(["no_text", "no_designators", "unrecognized_table", "read_error", "read_limit", "invalid_hints", "payload_limit"]);
  const clean = value => typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  const sheetId = "[A-Z0-9][A-Z0-9_.-]{0,23}";
  const sheetTitle = new RegExp(`^(SHEET|PAGE)(?:\\s+|\\s*[:#]\\s*)(${sheetId})(?:\\s+OF\\s+\\d{1,5})?$`, "i");
  const sheetFrom = new RegExp(`^(?:[A-Z0-9_+./-]{1,48}(?:\\s*:\\s*|\\s+))?FROM\\s+(SHEET|PAGE)\\s+(${sheetId})$`, "i");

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

  function upstreamMarks(rows, height) {
    const labels = new Set(), references = new Map();
    let bomTitle = false;
    const inspect = (text, y) => {
      const titleBlock = y < height * 0.2 || y >= height * 0.8;
      const title = titleBlock && (sheetTitle.exec(text) || /^第\s*(\d{1,5})\s*页(?:\s*共\s*\d{1,5}\s*页)?$/.exec(text));
      if (title) labels.add(title.length === 3 ? `${title[1]}:${title[2]}`.toUpperCase() : `PAGE:${title[1]}`);
      if (titleBlock && /^(?:BILL OF MATERIALS|BOM|物料表)(?:\s*[:：].*)?$/i.test(text)) bomTitle = true;
      const from = sheetFrom.exec(text) || /^(?:[A-Z0-9_+./-]{1,48}\s*[:：]?\s*)?来自\s*第\s*(\d{1,5})\s*页$/i.exec(text);
      if (from && references.size < 32) {
        const key = from.length === 3 ? `${from[1]}:${from[2]}`.toUpperCase() : `PAGE:${from[1]}`;
        if (!references.has(key)) references.set(key, { key, text });
      }
    };
    for (const row of rows) {
      let run = "", previous;
      for (const cell of row.cells) {
        if (previous && cell.x - previous.right > Math.min(previous.fontScale, cell.fontScale)) {
          inspect(run, row.y);
          run = "";
        }
        run = run ? `${run} ${cell.text}` : cell.text;
        previous = cell;
      }
      if (run) inspect(run, row.y);
    }
    return labels.size || references.size || bomTitle
      ? { labels: [...labels], references: [...references.values()], bomTitle } : undefined;
  }

  function upstreamPagePlan(initialPages, contents, maxAdditions) {
    const selected = new Set(initialPages);
    const queue = [...selected], additions = [], unresolved = [];
    const byLabel = new Map();
    for (const [page, text] of contents) {
      for (const label of text.upstream?.labels || []) {
        if (!byLabel.has(label)) byLabel.set(label, []);
        byLabel.get(label).push(page);
      }
    }
    for (let index = 0; index < queue.length; index++) {
      const from = queue[index];
      for (const reference of contents.get(from)?.upstream?.references || []) {
        const targets = byLabel.get(reference.key) || [];
        const page = targets[0];
        if (targets.length === 1 && selected.has(page)) continue;
        let reason;
        if (targets.length !== 1) reason = targets.length ? "ambiguous" : "unavailable";
        else {
          const text = contents.get(page);
          const family = reference.key.split(":")[0] + ":";
          if (text.bom?.recognized || text.upstream.bomTitle || !text.refs?.length ||
              text.upstream.labels.filter(label => label.startsWith(family)).length !== 1) reason = "not_circuit";
          else if (additions.length >= maxAdditions) reason = "limit";
        }
        if (reason) {
          unresolved.push({ from, reference: reference.text, reason });
        } else {
          selected.add(page);
          queue.push(page);
          additions.push({ from, page, reference: reference.text });
        }
      }
    }
    return { additions, unresolved };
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
    const pairs = new Map(), positioned = new Map();
    let matrix = [1, 0, 0, 1, 0, 0], pending = [], charSpacing = 0, wordSpacing = 0;
    let textAt, fontSize = 0, horizontalScale = 1, rise = 0, positionedCount = 0;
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
      if (command === OPS.save) transforms.push([matrix, charSpacing, wordSpacing, fontSize, horizontalScale, rise]);
      else if (command === OPS.restore && transforms.length) [matrix, charSpacing, wordSpacing, fontSize, horizontalScale, rise] = transforms.pop();
      else if (command === OPS.transform) matrix = Util.transform(matrix, args);
      else if (command === OPS.setCharSpacing) charSpacing = args[0];
      else if (command === OPS.setWordSpacing) wordSpacing = args[0];
      else if (command === OPS.setFont) fontSize = args[1];
      else if (command === OPS.setHScale) horizontalScale = args[0] / 100;
      else if (command === OPS.setTextRise) rise = args[0];
      else if (command === OPS.setTextMatrix) textAt = args;
      else if ([OPS.beginText, OPS.endText, OPS.moveText, OPS.setLeadingMoveText, OPS.nextLine,
        OPS.nextLineShowText, OPS.nextLineSetSpacingShowText].includes(command)) textAt = null;
      else if (command === OPS.showText) {
        const glyphs = args[0];
        if (charSpacing === 0 && wordSpacing === 0 && glyphs.length <= 4000 && pairs.size < 2000) collectWordGaps(glyphs, pairs);
        if (textAt && positionedCount < 4000 && glyphs.length <= 130 && charSpacing === 0 && wordSpacing === 0 &&
            rise === 0 && fontSize > 0 && horizontalScale > 0) {
          // PDF.js can join independently positioned text objects into one span.
          const text = clean(glyphs.map(glyph => typeof glyph === "number" ? "" : glyph?.unicode || "").join(""));
          if (text && glyphs.every(glyph => Number.isFinite(glyph) || Number.isFinite(glyph?.width))) {
            const [a, b, , , left, bottom] = textAt;
            const units = glyphs.reduce((sum, glyph) => sum + (typeof glyph === "number" ? -glyph : glyph.width), 0);
            const width = units / 1000 * fontSize * horizontalScale;
            const [x, y] = point(left, bottom), [right, dy] = point(left + a * width, bottom + b * width);
            if (right > x && Math.abs(y - dy) < 0.1) {
              const occurrences = positioned.get(text) || [];
              occurrences.push({ x, y, right });
              positioned.set(text, occurrences);
              positionedCount++;
            }
          }
        }
        textAt = null;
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
    return { rules, pairs, positioned };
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

  function positionedSplit(span, grid, positioned) {
    if (!positioned || span.text.length > 300) return null;
    const column = grid.xs.findIndex((left, i) => span.x >= left - 0.5 && span.x < grid.xs[i + 1]);
    const boundary = grid.xs[column + 1], end = grid.xs[column + 2];
    if (column < 0 || !end || span.right <= boundary || span.right > end + 0.5) return null;
    const compatible = (run) => Math.abs(run.y - span.y) <= 0.5;
    const splits = [];
    for (const match of span.text.matchAll(/ /g)) {
      const start = span.text.slice(0, match.index), finish = span.text.slice(match.index + 1);
      const left = (positioned.get(start) || []).filter(run => compatible(run) && Math.abs(run.x - span.x) <= 0.5 &&
        run.right <= boundary + 0.5);
      const right = (positioned.get(finish) || []).filter(run => compatible(run) && run.x >= boundary - 0.5 &&
        Math.abs(run.right - span.right) <= 0.8);
      if (left.length === 1 && right.length === 1 && left[0].right < right[0].x) splits.push([[column, start], [column + 1, finish]]);
    }
    return splits.length === 1 ? splits[0] : null;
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

  function originalBomRows(rows, viewport, { rules = [], pairs, positioned } = {}) {
    const header = findHeader(rows);
    if (!header) return null;
    const grid = rules.length && gridBands(header, rules);
    const data = rows.slice(header.index + 1);
    const bands = grid ? grid.ys.slice(0, -1).map((top, index) => {
      const bottom = grid.ys[index + 1];
      return { top, bottom, lines: data.filter(line => line.y > top && line.y < bottom) };
    }) : data.map(line => ({
      top: Math.max(0, line.y - Math.max(...line.cells.map(cell => cell.fontScale))),
      bottom: Math.min(viewport.height, line.y + 2), lines: [line],
    }));
    const columns = new Map(header.columns.map((cell, index) => [grid ? grid.columnIndex(cell) : index, cell]));
    const tableLeft = grid ? grid.xs[0] : header.columns[0].x;
    const tableRight = grid ? grid.xs.at(-1) : viewport.width;
    let incomplete = !grid || Boolean(grid && data.some(line =>
      (line.y > grid.ys.at(-1) && line.y < grid.ys.at(-1) + 2 ||
        line.y >= grid.ys[0] && line.y <= grid.ys.at(-1) && !bands.some(band => line.y > band.top && line.y < band.bottom)) &&
      line.cells.some(cell => cell.x >= tableLeft && cell.right <= tableRight)));
    const auditRows = [];
    for (const [index, band] of bands.entries()) {
      const cells = new Map();
      let ambiguous = false;
      const add = (column, text, span) => {
        const existing = cells.get(column) || [];
        existing.push({ text, span });
        cells.set(column, existing);
      };
      for (const line of band.lines) for (const span of line.cells) {
        if (grid && (span.right <= tableLeft || span.x >= tableRight)) continue;
        const column = grid ? grid.columnIndex(span)
          : header.columns.findIndex(cell => Math.abs(span.x - cell.x) <= 2);
        if (column < 0 || !grid && header.columns[column + 1] && span.right > header.columns[column + 1].x + 1) {
          const split = grid && (positionedSplit(span, grid, positioned) ||
            fusedQuantityPart(span, grid, pairs)?.map(([role, text]) => [
              [...columns].find(([, cell]) => cell.role === role)?.[0], text]));
          if (!split) ambiguous = true;
          else for (const [column, text] of split) {
            if (column === undefined || cells.has(column)) ambiguous = true;
            else add(column, text, span);
          }
        } else add(column, span.text, span);
      }
      if (!cells.size && !ambiguous) {
        // An empty ruled band can also be image-only text in an otherwise vector PDF.
        if (grid) incomplete = true;
        continue;
      }
      const raw = [...cells].sort(([a], [b]) => a - b).map(([column, parts]) => ({
        key: columns.get(column)?.role || `column_${column + 1}`,
        label: columns.get(column)?.text || `Column ${column + 1}`,
        text: parts.map(part => part.text).join(" "),
        left: grid ? grid.xs[column] : Math.min(...parts.map(part => part.span.x)),
        right: grid ? grid.xs[column + 1] : Math.max(...parts.map(part => part.span.right)),
      }));
      const refs = (raw.find(cell => cell.key === "refs")?.text || "").toUpperCase().split(/[\s,;，；]+/).filter(Boolean);
      if (ambiguous || !refs.length || !refs.every(ref => auditRef.test(ref)) ||
          refs.length > maxRefs || new Set(refs).size !== refs.length || raw.some(cell => cell.text.length > 3000) ||
          auditRows.length >= maxAuditRows) { incomplete = true; continue; }
      auditRows.push({ index: index + 1, refs,
        bounds: [tableLeft / viewport.width, band.top / viewport.height, tableRight / viewport.width, band.bottom / viewport.height],
        cells: raw.map(({ left, right, ...cell }) => ({
          ...cell, bounds: [left / viewport.width, band.top / viewport.height, right / viewport.width, band.bottom / viewport.height],
        })) });
    }
    return { status: auditRows.length ? incomplete ? "partial" : "verified" : "unverified", rows: auditRows };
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
    const rows = horizontalRows(items, viewport);
    const upstream = upstreamMarks(rows, viewport.height);
    const bom = bomTable(rows, viewport.height, layout);
    return { refs, explicit_parts: [...explicitParts].slice(0, 32), bom,
      ...(bom.recognized ? { bom_audit: originalBomRows(rows, viewport, layout) } : {}),
      ...(upstream ? { upstream } : {}) };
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

  function bomAuditPages(sources, hints = []) {
    let budget = 180000;
    return sources.flatMap((source, index) => {
      if (source.purpose !== "bom") return [];
      const unfounded = { source_id: source.id, status: "unverified", rows: [] };
      const hint = hints[index];
      if (!source.pdf || hint?.doc_fp !== source.pdf.doc_fp || hint?.page_no !== source.pdf.page_no)
        return [{ ...unfounded, reason: "no_independent_rows" }];
      const audit = hint.text?.bom_audit;
      if (!audit || !["verified", "partial"].includes(audit.status) ||
          !Array.isArray(audit.rows) || audit.rows.length === 0 || audit.rows.length > maxAuditRows)
        return [{ ...unfounded, reason: hint.text?.reason || "no_independent_rows" }];
      const box = bounds => {
        if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(value => Number.isFinite(value) && value >= 0 && value <= 1) ||
            bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return null;
        const x = Math.floor(bounds[0] * source.width), y = Math.floor(bounds[1] * source.height);
        return [x, y, Math.ceil(bounds[2] * source.width) - x, Math.ceil(bounds[3] * source.height) - y];
      };
      const rows = [], indexes = new Set();
      let status = audit.status;
      for (const row of audit.rows) {
        const bbox = box(row?.bounds);
        if (!bbox || !Number.isSafeInteger(row.index) || row.index <= 0 || indexes.has(row.index) ||
            !Array.isArray(row.refs) || !row.refs.length || row.refs.length > maxRefs || !row.refs.every(ref => typeof ref === "string" && auditRef.test(ref)) ||
            !Array.isArray(row.cells) || !row.cells.length || row.cells.length > 24) { status = "partial"; continue; }
        const cells = [];
        for (const cell of row.cells) {
          const location = box(cell?.bounds);
          if (!location || location[0] < bbox[0] || location[1] < bbox[1] ||
              location[0] + location[2] > bbox[0] + bbox[2] || location[1] + location[3] > bbox[1] + bbox[3] ||
              !/^(?:[a-z][a-z0-9_]{0,31})$/.test(cell.key) || cells.some(prior => prior.key === cell.key) ||
              !clean(cell.text) || cell.text.length > 3000 || !clean(cell.label) || cell.label.length > 160) break;
          cells.push({ key: cell.key, label: clean(cell.label), text: clean(cell.text), bbox: location });
        }
        if (cells.length !== row.cells.length || cells.find(cell => cell.key === "refs")?.text.toUpperCase()
          .split(/[\s,;，；]+/).join(",") !== row.refs.map(ref => ref.toUpperCase()).join(",")) { status = "partial"; continue; }
        indexes.add(row.index);
        const entry = { id: `${source.id}.row-${row.index}`, refs: row.refs.map(ref => ref.toUpperCase()), bbox, cells };
        const cost = JSON.stringify(entry).length;
        if (cost > budget) { status = "partial"; break; }
        budget -= cost;
        rows.push(entry);
      }
      return [rows.length ? { source_id: source.id, status, rows } : { ...unfounded, reason: "invalid_or_bounded_rows" }];
    });
  }

  function hintSummary(localPdf) {
    return { pages: localPdf.pages.length, usable: localPdf.pages.filter(page => page.status !== "fallback").length,
      bomRows: localPdf.pages.reduce((sum, page) => sum + (page.rows?.length || 0), 0) };
  }

  return { summarizePage, readPage, requestHints, bomAuditPages, hintSummary, upstreamPagePlan };
});
