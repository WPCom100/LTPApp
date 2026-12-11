// Claude connector — the app's own record-building code, run on the server.
// =============================================================================
// The edit tools in backend/mcp_writes.py never build a quote line, a schedule
// change log, a labor document or an invoice themselves: they hand the records
// to this script, which loads THE SAME domain files the browser loads (theme.js
// and components/domain-*.js, in index.html's order, plus the rentals pricing
// in modules/rentals-utils.js) and calls the functions the screens call —
// LTP_catalogLine, LTP_quoteSaveRecord, LTP_scheduleSaveRecord,
// LTP_laborDocument, LTP_invoiceFromQuote, LTP_confirmPositions and the rest.
// The result is then saved through the app's own routes (backend/mcp_writes.py).
//
// Protocol: one JSON object on stdin — { op, input, globals } — and one on
// stdout: { ok: true, result } or { ok: false, error }. Nothing else is
// written to stdout. `globals` seeds what app.js sets from the settings and the
// signed-in user (LTP_CURRENT_USER, LTP_DEFAULT_TERMS, ...).
//
// The ops below are glue only: they pick rows out of the input and call the
// domain functions in the order the screen does. Every rule lives in the
// domain files.
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");

function domainScripts() {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const srcs = [...html.matchAll(/<script\s+src="([^"]+)"/g)].map((m) => m[1]);
  const out = srcs.filter((s) => s === "theme.js" || /^components\/domain-[\w-]+\.js$/.test(s));
  if (!out.length || out[0] !== "theme.js") throw new Error("index.html: domain scripts not found");
  return out;
}

function load(globals) {
  // rentals-utils.js is a screen module: it reads React at load time but only
  // calls it to render, which nothing here does.
  global.React = {
    createElement() { return null; }, useState(v) { return [v, function () {}]; },
    useEffect() {}, useMemo(f) { return f(); }, useRef(v) { return { current: v }; }, useCallback(f) { return f; },
  };
  global.window = {};
  for (const rel of domainScripts()) (0, eval)(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  (0, eval)(fs.readFileSync(path.join(ROOT, "modules", "rentals-utils.js"), "utf8"));
  const w = global.window;
  const g = globals || {};
  // The same globals app.js sets on sign-in.
  w.LTP_CURRENT_USER = g.user || "User";
  w.LTP_CURRENT_USER_ID = g.userId;
  w.LTP_COMPANY_NAME = g.companyName || "LTP";
  w.LTP_DEFAULT_TERMS = g.defaultPaymentTerms || 30;
  w.LTP_DEFAULT_QUOTE_VALIDITY = g.defaultQuoteValidity || 30;
  w.LTP_DEFAULT_QUOTE_NOTES = g.defaultQuoteNotes || "";
  w.LTP_DEFAULT_INVOICE_NOTES = g.defaultInvoiceNotes || "";
  return w;
}

class FlowError extends Error {}
function fail(msg) { throw new FlowError(msg); }

function byId(list, id, what) {
  const row = (list || []).find((r) => r && r.id === id);
  if (!row) fail(what + " " + id + " not found");
  return row;
}

// A section by id, or by label (case-insensitive); a new section when
// `label` names none and `create` is set.
function findSection(w, sections, sel, create) {
  if (sel && sel.sectionId) return sections.find((s) => s.id === sel.sectionId) || fail("section " + sel.sectionId + " not found");
  if (sel && sel.sectionLabel) {
    const want = String(sel.sectionLabel).trim().toLowerCase();
    const hit = sections.find((s) => (s.label || "").trim().toLowerCase() === want);
    if (hit) return hit;
    if (!create) fail("no section named \"" + sel.sectionLabel + "\"");
    return null;
  }
  return sections[0] || null;
}

const OPS = {
  // A blank quote (New Quote) with the given header fields laid over it.
  new_quote(w, inp) {
    return Object.assign(w.LTP_newQuoteDraft(), inp.fields || {});
  },

  // The CRM forms' checks before a save.
  //   { kind: "contact", record, contacts }   → { record (phone formatted), similar }
  //   { kind: "crew", record }                → { record }
  //   { kind: "project", initial, record, quotes } → { drift }
  crm_check(w, inp) {
    const rec = Object.assign({}, inp.record || {});
    if (inp.kind === "contact") {
      const probs = w.LTP_contactProblems(rec);
      if (probs.length) fail("Can't save the contact: " + probs.join("; ") + ".");
      // The form tidies the phone on blur.
      rec.phone = w.LTP_formatPhone(rec.phone);
      const similar = w.LTP_similarContacts(inp.contacts || [], rec).map((c) => ({ id: c.id, name: c.firstName + " " + c.lastName, email: c.email || null }));
      return { record: rec, similar };
    }
    if (inp.kind === "crew") {
      const out = w.LTP_newCrewRecord(rec);
      if (!String(out.firstName).trim() || !String(out.lastName).trim()) fail("A crew member needs a first and last name.");
      if (out.email && !w.LTP_isValidEmail(out.email)) fail("That email doesn't look like an email address.");
      if (out.phone && !w.LTP_isValidPhone(out.phone)) fail("That phone number needs 7, 10 or 11 digits.");
      if (out.phone) out.phone = w.LTP_formatPhone(out.phone);
      const similar = w.LTP_similarContacts(inp.contacts || [], out).map((c) => ({ id: c.id, name: c.firstName + " " + c.lastName, email: c.email || null, isCrew: !!c.isCrew }));
      return { record: out, similar };
    }
    if (inp.kind === "company") {
      // crm-companies.js CRMCompanyForm: a name is all it needs.
      if (!String(rec.name || "").trim()) fail("A company needs a name.");
      const status = rec.status || "prospect";
      if (["active", "inactive", "one-time", "prospect"].indexOf(status) < 0) fail("Status must be active, inactive, one-time or prospect.");
      const taxable = !!rec.taxable;
      const reason = taxable ? "" : String(rec.taxExemptionReason || "");
      if (reason && !w.LTP_QBO_TAX_EXEMPTION_REASONS.some((r) => r.value === reason)) {
        fail("Tax exemption reason must be one of: " + w.LTP_QBO_TAX_EXEMPTION_REASONS.map((r) => r.value + " " + r.label).join(", ") + ".");
      }
      return { record: { name: String(rec.name).trim(), isClient: rec.isClient == null ? true : !!rec.isClient, isVendor: !!rec.isVendor, status,
        address: rec.address || "", city: rec.city || "", state: rec.state || "", zip: rec.zip || "", taxable, taxExemptionReason: reason,
        website: rec.website || "", logo: "", notes: rec.notes || "" } };
    }
    if (inp.kind === "project") {
      if (rec.category != null && w.LTP_PROJECT_CATS.indexOf(rec.category) < 0) fail("Category must be one of " + w.LTP_PROJECT_CATS.join(", ") + ".");
      if (rec.startDate && rec.endDate && rec.endDate < rec.startDate) fail("The end date is before the start date.");
      const prob = w.LTP_projectProblem(inp.initial || null, rec);
      if (prob) fail(prob);
      // Moved dates: the heads-up the screen raises about quotes priced on them.
      const before = inp.initial;
      let drift = null;
      if (before && ((before.startDate || "") !== (rec.startDate || "") || (before.endDate || "") !== (rec.endDate || ""))) {
        drift = w.LTP_rentalDriftNotice(rec, inp.quotes || []) || null;
      }
      return { drift };
    }
    fail("unknown record kind " + inp.kind);
  },

  // A blank invoice (New Invoice) with the given header fields laid over it.
  new_invoice(w, inp) {
    const doc = Object.assign(w.LTP_newInvoiceDraft(), inp.fields || {});
    if (inp.fields && inp.fields.invoiceDate && !inp.fields.dueDate) {
      // The builder's Net 30 counts from the invoice date.
      doc.dueDate = (function () { const d = new Date(doc.invoiceDate); d.setDate(d.getDate() + (w.LTP_DEFAULT_TERMS || 30)); return d.toISOString().substring(0, 10); })();
    }
    return doc;
  },

  // Lines priced from the catalog the way the Add Item picker prices them,
  // added to one section of `doc`. Returns { doc, added }.
  add_lines(w, inp) {
    const doc = inp.doc, cat = inp.catalogs || {};
    // An invoice's Add Item picker builds a simpler line (LTP_invoiceCatalogLine).
    const isInvoice = inp.docType === "invoice";
    const mk = isInvoice ? w.LTP_invoiceCatalogLine : w.LTP_catalogLine;
    const sections = (doc.sections || []).slice();
    let sec = findSection(w, sections, inp, true);
    if (!sec) {
      // A section the user named that isn't there yet: what "+ Section" adds.
      sec = { id: w.LTP_genId("sec"), label: String(inp.sectionLabel).trim(), items: [], customDates: false, startDate: "", endDate: "", pricedStartDate: "", pricedEndDate: "" };
      sections.push(sec);
    }
    // The rate card AS THIS CLIENT SEES IT (quotes-builder.js svcs).
    const svcs = w.LTP_servicesForClient(cat.services || [], cat.clientRates || [], w.LTP_clientRef(doc));
    // Equipment prices on the section's own window, else the document's
    // (quotes-builder.js pickerDates). A section waiting on a stale-dates
    // decision is the screen's to settle.
    const stale = !isInvoice && w.LTP_staleRentalSections(doc, inp.projects || []).some((s) => s.id === sec.id);
    const proj = doc.projectId != null ? (inp.projects || []).find((p) => p.id === doc.projectId) : null;
    const docDates = proj ? { start: proj.startDate, end: proj.endDate }
      : (doc.customStartDate && doc.customEndDate) ? { start: doc.customStartDate, end: doc.customEndDate } : null;
    const dates = sec.customDates && sec.startDate && sec.endDate ? { start: sec.startDate, end: sec.endDate } : docDates;
    const added = [];
    for (const it of inp.items || []) {
      let line;
      if (it.type === "service") {
        const row = byId(svcs, it.id, "service");
        line = mk("service", row);
        if (it.rateType && it.rateType !== line.rateType) {
          // The line's rate-type switch (quotes-builder.js rateSel).
          if (["day", "half", "hourly", "ot"].indexOf(it.rateType) < 0) fail("rate type must be day, half, hourly or ot");
          const maps = w.LTP_serviceRateMaps(row);
          Object.assign(line, { rateType: it.rateType, unitPrice: maps.priceMap[it.rateType] || 0, cost: maps.costMap[it.rateType] || 0, adjustedPrice: null });
        }
      } else if (it.type === "product") {
        const row = byId(cat.products, it.id, "product");
        let variant;
        if (it.variantId != null) {
          variant = w.LTP_productVariants(row).find((v) => v.id === it.variantId);
          if (!variant) fail("product " + row.id + " has no variant " + it.variantId);
        }
        line = mk("product", row, { variant });
      } else if (it.type === "fee") {
        line = mk("fee", byId(cat.fees, it.id, "fee"));
      } else if (it.type === "custom_fee") {
        if (!String(it.name || "").trim()) fail("a custom fee needs a name");
        line = mk("customFee", { name: String(it.name).trim(), amount: it.amount });
      } else if (it.type === "equipment") {
        if (stale) fail("section \"" + (sec.label || "") + "\" is priced for dates the project has moved away from; settle that in the app first");
        const eq = byId(cat.equipment, it.id, "equipment");
        if (isInvoice) line = mk("equipment", eq);
        else {
          const rp = w.LTP_RENTALS.calcRentalPrice(dates ? dates.start : null, dates ? dates.end : null, eq.rates);
          line = mk("equipment", eq, { qty: 1, rental: rp });
        }
      } else if (it.type === "note") {
        if (!w.LTP_noteHasText(it.text || "")) fail("a note needs text");
        line = mk("note", { text: it.text });
      } else {
        fail("unknown line type " + it.type);
      }
      if (line.type !== "note") applyLineEdits(line, it);
      added.push(line);
    }
    let out = sections;
    for (const line of added) out = w.LTP_SECTIONS.addItem(out, sec.id, line);
    return { doc: Object.assign({}, doc, { sections: out }), added, sectionId: sec.id };
  },

  // Change one line: qty, price, rate type (services), notes.
  edit_line(w, inp) {
    const doc = inp.doc;
    let found = null, secId = null;
    (doc.sections || []).forEach((s) => (s.items || []).forEach((it) => { if (it.id === inp.lineId) { found = it; secId = s.id; } }));
    if (!found) fail("line " + inp.lineId + " not found");
    // An invoice line drawn from a quote keeps its link to the quote's
    // invoiced count; changing its qty or price is the invoice screen's job.
    if (found.sourceItemId && (inp.edits.qty != null || inp.edits.price !== undefined || inp.edits.rateType != null)) {
      fail("that line came from a quote; change its quantity or price in the app so the quote's invoiced count follows");
    }
    if (found.type === "note") {
      if (inp.edits.text == null) fail("a note line only takes text");
      if (!w.LTP_noteHasText(inp.edits.text)) fail("a note needs text");
      const patch = { text: w.LTP_noteText(inp.edits.text) };
      return { doc: Object.assign({}, doc, { sections: w.LTP_SECTIONS.patchItem(doc.sections, secId, found.id, patch) }), line: Object.assign({}, found, patch) };
    }
    const patch = {};
    if (inp.edits.rateType != null) {
      if (found.type !== "service") fail("only a service line has a rate type");
      if (["day", "half", "hourly", "ot"].indexOf(inp.edits.rateType) < 0) fail("rate type must be day, half, hourly or ot");
      const svcs = w.LTP_servicesForClient((inp.catalogs || {}).services || [], (inp.catalogs || {}).clientRates || [], w.LTP_clientRef(doc));
      const row = byId(svcs, found.serviceId, "service");
      const maps = w.LTP_serviceRateMaps(row);
      Object.assign(patch, { rateType: inp.edits.rateType, unitPrice: maps.priceMap[inp.edits.rateType] || 0, cost: maps.costMap[inp.edits.rateType] || 0, adjustedPrice: null });
    }
    const probe = Object.assign({}, found, patch);
    applyLineEdits(probe, inp.edits);
    ["qty", "unitPrice", "adjustedPrice", "notes"].forEach((k) => { if (probe[k] !== found[k]) patch[k] = probe[k]; });
    return { doc: Object.assign({}, doc, { sections: w.LTP_SECTIONS.patchItem(doc.sections, secId, found.id, patch) }), line: Object.assign({}, found, patch) };
  },

  // What a quote save writes (LTP_quoteSaveRecord) — and, for a new quote,
  // the share token the screen mints at the same moment.
  save_quote(w, inp) {
    const rec = w.LTP_quoteSaveRecord(inp.clean, inp.draft, inp.projects || [], inp.companies || []);
    const doc = Object.assign({}, rec.doc, { activity: (inp.draft.activity || []).concat([rec.entry]) });
    if (!doc.shareToken) doc.shareToken = w.LTP_genShareToken();
    return { doc, entry: rec.entry };
  },

  // A note line at the top of a quote that is no longer a draft (sent,
  // accepted or converted), for a reference the client's paperwork needs, such
  // as a PO number. The screens lock those quotes; this adds a note and nothing
  // else: no price, qty, discount, section dates or status change. A note is
  // outside the totals and the QuickBooks tax signature (quotes-builder.js
  // quoteQbSignature skips notes). The history entry is the save's own
  // (LTP_quoteSaveRecord), but the record keeps the quote's sections as they
  // were plus the note: the rental-window restamp a draft save applies is not
  // applied to a locked quote.
  add_note_top(w, inp) {
    const doc = inp.doc;
    if (!w.LTP_noteHasText(inp.text || "")) fail("a note needs text");
    const sections = (doc.sections || []).slice();
    if (!sections.length) fail("the quote has no sections to put a note in");
    const line = w.LTP_catalogLine("note", { text: inp.text });
    sections[0] = Object.assign({}, sections[0], { items: [line].concat(sections[0].items || []) });
    const after = Object.assign({}, doc, { sections });
    const rec = w.LTP_quoteSaveRecord(doc, after, inp.projects || [], inp.companies || []);
    const changes = w.LTP_quoteChanges(doc, after, inp.projects || [], inp.companies || []) || [];
    const n = changes.length;
    const entry = Object.assign({}, rec.entry, {
      message: "Quote saved" + (n ? " (" + n + " change" + (n > 1 ? "s" : "") + ")" : ""), changes });
    return { doc: Object.assign({}, after, { activity: (doc.activity || []).concat([entry]) }), line, entry };
  },

  // What an invoice save writes (LTP_invoiceSaveRecord).
  save_invoice(w, inp) {
    let rec;
    try { rec = w.LTP_invoiceSaveRecord(inp.clean, inp.draft, inp.projects || [], inp.companies || []); }
    catch (e) { fail(e.message); }
    return { doc: rec.doc, entry: rec.entry };
  },

  // Schedule edits applied in order, then the save record. Edits:
  //   { op: "add_shift", title, date, endDate, time, endTime, positions: [{serviceId, count}] }
  //   { op: "update_shift", shiftId, patch: {title,date,endDate,time,endTime} }
  //   { op: "add_positions", shiftId, serviceId, count }
  //   { op: "assign", shiftId, positionId, crewId }
  //   { op: "release", shiftId, positionId }
  //   { op: "add_flat_rate", serviceId, count, fee, bill, note }
  // Returns { patch, changes, warnings, notices, touched }.
  schedule(w, inp) {
    const project = inp.project, cat = inp.catalogs || {};
    const svcs = w.LTP_servicesForClient(cat.services || [], cat.clientRates || [], w.LTP_clientRef(project));
    const contacts = cat.contacts || [];
    const clean = { schedule: project.schedule || [], fixedPositions: project.fixedPositions || [], scheduleNotes: project.scheduleNotes, scheduleActivity: project.scheduleActivity || [] };
    let schedule = clean.schedule.slice();
    let fixed = clean.fixedPositions.slice();
    const warnings = [], touched = [];
    // Who declined which shift (the latest ask wins), as the editor reads it.
    const declinedIdx = w.LTP_declinedCrewIndex(inp.crewRequests || [], [project]);
    function row(id) { return schedule.find((s) => s.id === id) || fail("shift " + id + " not found on this project"); }
    function setRow(id, fn) { schedule = schedule.map((s) => (s.id === id ? fn(s) : s)); }
    function crewName(id) { const c = contacts.find((x) => x.id === id); return c ? c.firstName + " " + c.lastName : "crew " + id; }
    function newPositions(serviceId, count) {
      const svc = byId(svcs, serviceId, "service");
      const n = Math.max(1, Math.min(20, Number(count) || 1));
      const out = [];
      // schedule-editor.js addPosition, with the role picked.
      for (let i = 0; i < n; i++) out.push({ id: w.LTP_genId("pos"), role: svc.role, serviceId: svc.id, crewId: null, status: "open", fullMargin: false });
      return out;
    }
    for (const e of inp.edits || []) {
      if (e.op === "add_shift") {
        // schedule-editor.js "+ Add Day".
        // A new day ends four hours after it starts unless told otherwise
        // (schedule-editor.js addItem / _addTime).
        if (!e.date) fail("a new shift needs a date");
        if (project.startDate && project.endDate && (e.date < project.startDate || (e.endDate || e.date) > project.endDate)) {
          fail("that day falls outside the project dates (" + project.startDate + " to " + project.endDate + "); widen the project dates first");
        }
        const start = e.time || "08:00";
        const r = { id: w.LTP_genId("sch"), title: e.title || "", date: e.date, time: start, endDate: e.endDate || e.date,
          endTime: e.endTime || addTime(start, 240), showOnCalendar: true, positions: [], breaks: [] };
        (e.positions || []).forEach((p) => { r.positions = r.positions.concat(newPositions(p.serviceId, p.count)); });
        schedule = schedule.concat([r]);
        touched.push({ shiftId: r.id, positionIds: r.positions.map((p) => p.id) });
      } else if (e.op === "update_shift") {
        const r = row(e.shiftId);
        if (w.LTP_isCancelledCall(r)) fail("shift " + r.id + " is a cancelled call; it stays as it was");
        if ((r.positions || []).some((p) => p && p.work)) fail("a position on that shift is signed off for payroll; change it in the app");
        const allowed = {};
        ["title", "date", "endDate", "time", "endTime"].forEach((k) => { if (e.patch && e.patch[k] !== undefined) allowed[k] = e.patch[k]; });
        // The end date follows a moved single-day row (schedule-editor.js updateItem).
        if (allowed.date !== undefined && allowed.endDate === undefined && (!r.endDate || r.endDate === r.date || r.endDate < allowed.date)) allowed.endDate = allowed.date;
        const nd = allowed.date !== undefined ? allowed.date : r.date, ne = allowed.endDate !== undefined ? allowed.endDate : r.endDate;
        if (project.startDate && project.endDate && nd && (nd < project.startDate || (ne || nd) > project.endDate)) {
          fail("that would move the shift outside the project dates (" + project.startDate + " to " + project.endDate + "); widen the project dates first");
        }
        // LTP_updateShiftRow: cancelled positions stay on a frozen copy of
        // the row as it stood; the live ones follow the edit.
        schedule = w.LTP_updateShiftRow(schedule, r.id, allowed, w.LTP_genId);
        touched.push({ shiftId: r.id });
      } else if (e.op === "add_positions") {
        const r = row(e.shiftId);
        if (w.LTP_isCancelledCall(r)) fail("shift " + r.id + " is a cancelled call");
        const ps = newPositions(e.serviceId, e.count);
        setRow(r.id, (s) => Object.assign({}, s, { positions: (s.positions || []).concat(ps) }));
        touched.push({ shiftId: r.id, positionIds: ps.map((p) => p.id) });
      } else if (e.op === "assign" || e.op === "release") {
        const r = row(e.shiftId);
        const pos = (r.positions || []).find((p) => p.id === e.positionId) || fail("position " + e.positionId + " not found on that shift");
        if (pos.status === "cancelled") fail("that position is cancelled; it's a locked record");
        if (pos.work) fail("that position's day is signed off for payroll; change it in the app");
        if (e.op === "assign") {
          const c = byId(contacts, e.crewId, "contact");
          if (!c.isCrew) fail(crewName(e.crewId) + " isn't on the crew roster");
          if (c.crewStatus === "inactive") fail(crewName(e.crewId) + " is set to inactive");
          if (pos.crewId === e.crewId) { touched.push({ shiftId: r.id, positionIds: [pos.id] }); continue; }
          warnings.push.apply(warnings, assignWarnings(w, schedule, r, pos, e.crewId, inp.projects || [], project.id, svcs,
            declinedIdx.declinedFor(project.id, [{ schedItemId: r.id }])).map((x) => Object.assign(x, {
            crewId: e.crewId, shiftId: r.id, message: crewName(e.crewId) + " " + x.message + " (" + (r.title || "Untitled") + ", " + r.date + ")" })));
          setRow(r.id, (s) => Object.assign({}, s, { positions: s.positions.map((p) => (p.id === pos.id ? Object.assign({}, p, w.LTP_reassignPatch(p, e.crewId)) : p)) }));
        } else {
          if (pos.crewId == null) fail("that position has nobody on it");
          // Clearing the crew reopens the slot and takes the previous
          // holder's pay lock, sign-off and adjustments with it.
          setRow(r.id, (s) => Object.assign({}, s, { positions: s.positions.map((p) => (p.id === pos.id ? Object.assign({}, p, w.LTP_reassignPatch(p, null)) : p)) }));
        }
        touched.push({ shiftId: r.id, positionIds: [pos.id] });
      } else if (e.op === "add_flat_rate") {
        // schedule-builder.js FixedPositionsPanel "+ Flat-rate position", with
        // the role picked (role follows the service, as the role picker sets
        // it) and the fee / bill / note typed in. Always open, nobody on it:
        // crew go on through Labor, as they do from the panel.
        const svc = byId(svcs, e.serviceId, "service");
        const n = Math.max(1, Math.min(20, Number(e.count) || 1));
        const ids = [];
        for (let i = 0; i < n; i++) {
          const id = w.LTP_genId("fpos");
          ids.push(id);
          fixed = fixed.concat([{ id, serviceId: svc.id, role: svc.role, crewId: null, status: "open",
            fee: Number(e.fee) || 0, bill: Number(e.bill) || 0, fullMargin: false, note: e.note || "" }]);
        }
        touched.push({ flatRatePositionIds: ids });
      } else {
        fail("unknown schedule edit " + e.op);
      }
    }
    const draft = Object.assign({}, clean, { schedule, fixedPositions: fixed });
    const rec = w.LTP_scheduleSaveRecord(clean, draft, { contacts, services: svcs });
    // The notices a save in the app parks in the notify tray: crew pulled off
    // a shift, and crew whose held shift moved. Nothing is sent from here.
    const removed = w.LTP_diffRemovedCrew(clean.schedule, rec.schedule, contacts, svcs);
    const moved = w.LTP_diffChangedShifts(clean.schedule, rec.schedule, contacts, svcs);
    // A schedule change also names each moved shift with its new and previous
    // date and times, which send_schedule_change takes to send the notice.
    const shiftOf = {};
    (rec.schedule || []).forEach((s) => (s.positions || []).forEach((p) => { shiftOf[p.id] = s.id; }));
    const notices = removed.concat(moved).map((g) => {
      const n = { crewId: g.crewId, crewName: g.crewName, template: g.template, shifts: (g.shifts || []).length };
      if (g.template === "crewScheduleChanged") {
        const seen = {};
        n.changedShifts = [];
        (g.shifts || []).forEach((s) => {
          const id = shiftOf[s.positionId];
          if (!id || seen[id]) return;
          seen[id] = true;
          n.changedShifts.push({ shiftId: id, date: s.date || "", startTime: s.startTime || "", endTime: s.endTime || "",
            previous: { date: s.prevDate || "", startTime: s.prevStartTime || "", endTime: s.prevEndTime || "" } });
        });
      }
      return n;
    });
    const patch = { schedule: rec.schedule, fixedPositions: rec.fixedPositions, scheduleNotes: rec.scheduleNotes, scheduleActivity: rec.scheduleActivity };
    return { patch, changes: rec.changes, warnings, notices, touched };
  },

  // Send to Quote / Invoice from a project's schedule.
  labor_document(w, inp) {
    const project = inp.project, cat = inp.catalogs || {};
    const svcs = w.LTP_servicesForClient(cat.services || [], cat.clientRates || [], w.LTP_clientRef(project));
    const sections = w.LTP_scheduleLaborSections(project.schedule || [], svcs, w.LTP_crewMinMap(cat.contacts || []),
      inp.grouping === "department" ? "department" : "one", w.LTP_formatDate, w.LTP_genId, project.fixedPositions || [], project.id);
    if (!sections.length) fail("nothing to bill: no schedule day has both a start and an end time, or no position has a role");
    const t = inp.target;
    if (t) {
      // schedule-builder.js clientDrafts: this client's drafts, billed to the company.
      if (!(t.status === "draft" && t.clientType !== "contact" && project.companyId != null && t.companyId === project.companyId)) {
        fail("that " + inp.kind + " can't take this labor: it has to be a draft billed to this project's company");
      }
      // A draft already carrying this project's labor is brought up to date
      // through its review in the app, not given a second copy.
      if (w.LTP_laborMarkedLines(t, project.id).length > 0 && !inp.appendAnyway) {
        fail("that " + inp.kind + " already has this project's schedule labor; open it in the app to review the changes, or ask again with append_anyway to add a second copy");
      }
    }
    const doc = w.LTP_laborDocument({ kind: inp.kind, project, projects: inp.projects || [], sections, target: inp.target || null,
      newId: inp.newId, shareToken: inp.kind === "invoice" && !inp.target ? w.LTP_genShareToken() : undefined, dueDate: inp.dueDate });
    return { doc, sections: sections.map((s) => ({ label: s.label, lines: s.items.length })) };
  },

  // Create Invoice on a quote. `deliverAll` first marks every line
  // delivered, as the screen's Mark All Delivered does.
  invoice_from_quote(w, inp) {
    let quote = inp.quote;
    if (inp.deliverAll) quote = Object.assign({}, quote, { sections: w.LTP_markAllDelivered(quote.sections) });
    if (quote.status !== "accepted") fail("only an accepted quote can be invoiced (this one is " + quote.status + ")");
    const data = w.LTP_quoteToInvoiceDraft(quote, w.LTP_genId);
    if (!data) fail("nothing on this quote is delivered and not yet invoiced; mark the lines delivered first");
    if (inp.target && !w.LTP_eligibleInvoiceTargets(inp.invoices || [inp.target], quote).some((i) => i.id === inp.target.id)) {
      fail("that invoice can't take these lines: it has to be a draft for the same client");
    }
    const res = w.LTP_invoiceFromQuote({ quote, data, projects: inp.projects || [], target: inp.target || null,
      newId: inp.newId, shareToken: inp.target ? undefined : w.LTP_genShareToken(), dueDate: inp.dueDate });
    return { invoice: res.invoice, quote: res.quote, allInvoiced: res.allInvoiced, discountNote: data.discountNote || null };
  },

  // The pay lock and history entry after a direct book.
  confirm_positions(w, inp) {
    const cat = inp.catalogs || {};
    return { project: w.LTP_confirmPositions(inp.project, Object.assign({}, inp.options, {
      services: cat.services || [], clientRates: cat.clientRates || [], contacts: cat.contacts || [] })) };
  },
};

// schedule-editor.js _addTime.
function addTime(timeStr, minutes) {
  if (!timeStr) return "";
  const p = timeStr.split(":");
  let h = parseInt(p[0], 10), m = parseInt(p[1], 10) + minutes;
  h += Math.floor(m / 60); m = m % 60;
  return String(h % 24).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

// qty / price / notes on a priced line. A fee's price is its unit price (it
// is edited directly per project); every other line's is the adjusted price,
// as the line editor sets it.
function applyLineEdits(line, e) {
  if (e.qty != null) {
    const q = Number(e.qty);
    if (!(q > 0) || q > 100000) fail("qty must be a positive number");
    line.qty = q;
  }
  if (e.price !== undefined) {
    if (e.price === null) { if (line.type !== "fee") line.adjustedPrice = null; }
    else {
      const v = Number(e.price);
      if (!isFinite(v) || v < 0) fail("price must be zero or more");
      if (line.type === "fee") line.unitPrice = v; else line.adjustedPrice = v;
    }
  }
  if (e.notes != null) line.notes = String(e.notes);
}

// The warnings the schedule editor raises before an assignment
// (schedule-editor.js assignCrew): someone who declined this day, the same
// person elsewhere on this project that day, and their bookings on other
// projects that day (schedule-builder.js checkCrewConflict).
function assignWarnings(w, schedule, item, pos, crewId, projects, projectId, svcs, declined) {
  const out = [];
  if ((declined || []).some((d) => d.contactId === crewId)) {
    out.push({ kind: "declined", message: "declined a request for this shift before" });
  }
  if (item.date) {
    schedule.forEach((s) => {
      if (s.date !== item.date) return;
      (s.positions || []).forEach((p) => {
        if (p.id === pos.id || p.crewId !== crewId) return;
        const svc = p.serviceId ? svcs.find((sv) => sv.id === p.serviceId) : null;
        out.push({ kind: w.LTP_shiftTimesOverlap(item, s) ? "overlap" : "same_day",
          message: "already on this project as " + (svc ? svc.role + " — " + svc.description : p.role || "?") + " on " + (s.title || "Untitled") });
      });
    });
    projects.forEach((pr) => {
      if (pr.id === projectId) return;
      (pr.schedule || []).forEach((sc) => {
        if (sc.date !== item.date) return;
        (sc.positions || []).forEach((ps) => {
          if (ps.crewId === crewId && ps.status !== "declined" && ps.status !== "cancelled") {
            out.push({ kind: w.LTP_shiftTimesOverlap(item, sc) ? "overlap" : "same_day",
              message: "booked on " + pr.name + " (" + (sc.title || "Untitled") + ") that day, " + ps.status });
          }
        });
      });
    });
  }
  return out;
}

function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { raw += c; });
  process.stdin.on("end", () => {
    let reply;
    try {
      const req = JSON.parse(raw);
      const fn = OPS[req.op];
      if (!fn) throw new FlowError("unknown op " + req.op);
      const w = load(req.globals);
      reply = { ok: true, result: fn(w, req.input || {}) };
    } catch (e) {
      reply = { ok: false, error: e instanceof FlowError ? e.message : "internal: " + (e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : String(e)), user: e instanceof FlowError };
    }
    // JSON drops undefined values — exactly what a save from the browser does
    // (LTP_SNAPSHOT_CLEAR relies on it).
    process.stdout.write(JSON.stringify(reply));
  });
}

if (require.main === module) main();
module.exports = { OPS, load };
