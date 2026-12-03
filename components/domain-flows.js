// Domain — document and schedule compositions
// =============================================================================
// The pieces of the quote, invoice and schedule screens that BUILD records:
// a catalog line, a blank quote, the schedule-save change log, a labor document
// from a schedule, an invoice drawn from a quote. They lived inside the screen
// components (modules/quotes-builder.js, modules/schedule-builder.js), where
// only a browser could run them.
//
// They live here so there is ONE copy for two callers:
//   - the screens, which call these exactly where the inline code used to be;
//   - the Claude connector (backend/flows/runner.js), which loads this file
//     with the rest of the domain layer under Node, so a quote line or an
//     invoice Claude drafts is built by the same code a click builds it with.
//
// Everything here is pure: no React, no fetch, no state. What a screen read
// from a closure (the signed-in user, today's date, the id generator, the next
// document id, the workspace defaults) is passed in, defaulting to the same
// window globals the screens use.
// =============================================================================
(function () {
  function _genId(o) { return (o && o.genId) || window.LTP_genId; }
  function _today(o) { return (o && o.today) || window.LTP_todayISO(); }
  function _now(o) { return (o && o.now) || new Date().toTimeString().substring(0, 5); }
  function _user(o) { return (o && o.user) || window.LTP_CURRENT_USER || "User"; }
  // The screens computed a due date as `new Date()` plus the terms, read back
  // as a UTC date. o.dueDate lets the server pass the same value it computed
  // for the same clock; otherwise it is computed here exactly as before.
  function _due(o) {
    if (o && o.dueDate) return o.dueDate;
    // o.from: the invoice builder's net30(today) counts from the invoice date.
    var d = new Date((o && o.from) || Date.now()); d.setDate(d.getDate() + (window.LTP_DEFAULT_TERMS || 30));
    return d.toISOString().substring(0, 10);
  }

  // ── Catalog lines ─────────────────────────────────────────────────────────
  // The line the Add Item picker drops into a section (quotes-builder.js
  // AddItemPicker). `row` is the catalog row; for a service it is the row AS
  // THIS CLIENT SEES IT (LTP_servicesForClient), so a negotiated rate prices
  // the line. opts:
  //   equipment: { qty, rental: calcRentalPrice(start, end, eq.rates) }
  //   product:   { variant } — a normalized LTP_productVariants entry, or none
  //   customFee: row is { name, amount }
  //   note:      row is { text }
  window.LTP_catalogLine = function (kind, row, opts) {
    opts = opts || {};
    var genId = _genId(opts);
    if (kind === "equipment") {
      var rp = opts.rental || { rateType: "threeDay", label: "", totalPrice: 0 };
      return {
        id: genId("item"), type: "equipment",
        equipmentId: row.id, name: row.name, qty: opts.qty || 1,
        rateType: rp.rateType, rentalLabel: rp.label, unitPrice: rp.totalPrice, adjustedPrice: null,
        cost: 0, notes: "", taxable: true,
      };
    }
    if (kind === "product") {
      // The variant label is baked into the line name; the id lets draft lines
      // re-price on variant switch.
      var variant = opts.variant;
      return {
        id: genId("item"), type: "product",
        productId: row.id, productVariantId: variant ? variant.id : null,
        name: window.LTP_productVariantName(row, variant), qty: 1,
        unitPrice: variant ? variant.unitPrice : (row.unitPrice || 0), adjustedPrice: null,
        cost: variant ? variant.cost : (row.cost || 0), notes: "", taxable: true,
      };
    }
    if (kind === "service") {
      // An hourly role (row.hourly) lands as an hourly line, a day-rate role as
      // a day line — priced off the same maps the rate-type switch uses, so
      // the two can never disagree.
      var rt = row.hourly ? "hourly" : "day";
      var maps = window.LTP_serviceRateMaps(row);
      return {
        id: genId("item"), type: "service",
        serviceId: row.id, name: row.role + " — " + row.description, qty: 1,
        rateType: rt,
        unitPrice: maps.priceMap[rt] || 0, adjustedPrice: null,
        cost: maps.costMap[rt] || 0, notes: "", taxable: true,
      };
    }
    if (kind === "fee") {
      // Fee lines carry the catalog default amount as their unitPrice; the
      // price is then edited DIRECTLY on the line per project (adjustedPrice
      // stays null, so a fee never registers as a line adjustment).
      return {
        id: genId("item"), type: "fee",
        feeId: row.id, name: row.name, category: row.category || "", unit: row.unit || "flat", qty: 1,
        unitPrice: Number(row.unitPrice) || 0, adjustedPrice: null,
        cost: Number(row.cost) || 0, notes: "", taxable: true,
      };
    }
    if (kind === "customFee") {
      // An ad-hoc fee with no catalog row (feeId null).
      return {
        id: genId("item"), type: "fee",
        feeId: null, name: row.name, category: "", unit: "flat", qty: 1,
        unitPrice: Number(row.amount) || 0, adjustedPrice: null,
        cost: 0, notes: "", taxable: true,
      };
    }
    if (kind === "note") {
      // Stored with its authored spacing and newlines intact (LTP_noteText).
      return { id: genId("item"), type: "note", text: window.LTP_noteText(row.text) };
    }
    throw new Error("LTP_catalogLine: unknown kind " + kind);
  };

  // ── An invoice line from the catalog ──────────────────────────────────────
  // What the invoice builder's Add Item picker adds (invoices.js
  // InvAddItemPicker) — a simpler shape than a quote line: equipment at its
  // three-day rate, and the delivered/invoiced counters every invoice line
  // carries. Same kinds and options as LTP_catalogLine.
  window.LTP_invoiceCatalogLine = function (kind, row, opts) {
    opts = opts || {};
    var genId = _genId(opts);
    if (kind === "equipment") {
      return { id: genId("item"), type: "equipment", equipmentId: row.id, name: row.name, qty: 1,
               unitPrice: (row.rates && row.rates.threeDay) || 0, adjustedPrice: null, cost: 0, notes: "", deliveredQty: 0, invoicedQty: 0 };
    }
    if (kind === "product") {
      var variant = opts.variant;
      return { id: genId("item"), type: "product", productId: row.id,
               productVariantId: variant ? variant.id : null,
               name: window.LTP_productVariantName(row, variant), qty: 1,
               unitPrice: variant ? variant.unitPrice : (row.unitPrice || 0), adjustedPrice: null,
               cost: variant ? variant.cost : (row.cost || 0), notes: "", deliveredQty: 0, invoicedQty: 0 };
    }
    if (kind === "service") {
      // An hourly role lands as an hourly line, a day-rate role as a day line.
      var rt = row.hourly ? "hourly" : "day", maps = window.LTP_serviceRateMaps(row);
      return { id: genId("item"), type: "service", serviceId: row.id, name: row.role + " \u2014 " + row.description, rateType: rt, qty: 1,
               unitPrice: maps.priceMap[rt] || 0, adjustedPrice: null, cost: maps.costMap[rt] || 0, notes: "", deliveredQty: 0, invoicedQty: 0 };
    }
    if (kind === "fee") {
      return { id: genId("item"), type: "fee", feeId: row.id, name: row.name, category: row.category || "", unit: row.unit || "flat", qty: 1,
               unitPrice: Number(row.unitPrice) || 0, adjustedPrice: null, cost: Number(row.cost) || 0, notes: "", deliveredQty: 0, invoicedQty: 0 };
    }
    if (kind === "customFee") {
      return { id: genId("item"), type: "fee", feeId: null, name: row.name, category: "", unit: "flat", qty: 1,
               unitPrice: Number(row.amount) || 0, adjustedPrice: null, cost: 0, notes: "", deliveredQty: 0, invoicedQty: 0 };
    }
    if (kind === "note") {
      return { id: genId("item"), type: "note", text: window.LTP_noteText(row.text) };
    }
    throw new Error("LTP_invoiceCatalogLine: unknown kind " + kind);
  };

  // ── A blank invoice ───────────────────────────────────────────────────────
  // What "New Invoice" opens (invoices.js emptyInvoice). id is null until the
  // save gives it the next number.
  window.LTP_newInvoiceDraft = function (opts) {
    opts = opts || {};
    var genId = _genId(opts), today = _today(opts);
    return {
      id: null, quoteId: null,
      clientType: "company", companyId: null, clientContactId: null, projectId: null, projectIds: [],
      customName: "", status: "draft",
      invoiceDate: today, createdDate: today, sentDate: null, dueDate: _due(Object.assign({}, opts, { from: today })), paidDate: null,
      globalDiscount: { type: "none", value: 0 },
      sections: [{ id: genId("sec"), label: "Items", customDates: false, startDate: "", endDate: "", items: [] }],
      notes: window.LTP_DEFAULT_INVOICE_NOTES || "",
      terms: "",
      payments: [],
      activity: [{ id: genId("act"), date: today, time: _now(opts), type: "created", message: "Invoice created", user: _user(opts) }],
    };
  };

  // What an invoice save writes (invoices.js save): the "Invoice saved"
  // entry and the date check. Returns { doc, entry } or throws when the due
  // date falls before the invoice date (the screen refuses that save too).
  window.LTP_invoiceSaveRecord = function (clean, draft, projects, companies, opts) {
    opts = opts || {};
    if (draft.dueDate && draft.invoiceDate && draft.dueDate < draft.invoiceDate) {
      throw new Error("The due date (" + draft.dueDate + ") is before the invoice date (" + draft.invoiceDate + ").");
    }
    var changes = window.LTP_invoiceChanges(clean, draft, projects, companies);
    var n = changes ? changes.length : 0;
    var entry = { id: _genId(opts)("act"), date: _today(opts), time: _now(opts), type: "saved",
                  message: "Invoice saved" + (n > 0 ? " (" + n + " change" + (n > 1 ? "s" : "") + ")" : ""),
                  user: _user(opts), changes: changes };
    return { doc: Object.assign({}, draft, { activity: (draft.activity || []).concat([entry]) }), entry: entry };
  };

  // ── CRM records ───────────────────────────────────────────────────────────
  // The duplicate guard the CRM add form and the quick-create form both run
  // before a new contact: same first and last name, or same email (case
  // ignored). Returns the existing contacts that match.
  window.LTP_similarContacts = function (contacts, d) {
    return (contacts || []).filter(function (c) {
      if (d.firstName && d.lastName && c.firstName && c.lastName
          && c.firstName.toLowerCase() === d.firstName.toLowerCase()
          && c.lastName.toLowerCase() === d.lastName.toLowerCase()) return true;
      if (d.email && c.email && c.email.toLowerCase() === d.email.toLowerCase()) return true;
      return false;
    });
  };

  // The contact form's checks (crm-contacts.js): first and last name, email,
  // phone and role are required, and the email and phone must read as one.
  // Returns a list of problems, empty when the record can be saved.
  window.LTP_contactProblems = function (d) {
    var out = [];
    ["firstName", "lastName", "email", "phone", "role"].forEach(function (k) {
      if (!String(d[k] || "").trim()) out.push(k + " is required");
    });
    if (d.email && !window.LTP_isValidEmail(d.email)) out.push("email doesn't look like an email address");
    if (d.phone && !window.LTP_isValidPhone(d.phone)) out.push("phone needs 7, 10 or 11 digits");
    return out;
  };

  // A new crew member as the roster's "+ Add Crew" form starts them
  // (labor.js), with the given fields laid over it. Only the name is required.
  window.LTP_newCrewRecord = function (f) {
    var rec = Object.assign({ firstName: "", lastName: "", email: "", phone: "", role: "", crewDepartments: [], crewRoles: [],
                              crewNotes: "", crewStatus: "active", minDayCost: 0, isCrew: true, companyIds: [] }, f || {});
    rec.isCrew = true;
    rec.companyIds = rec.companyIds || [];
    return rec;
  };

  // The project form's save check (crm-projects.js): a name and a company,
  // and a saved schedule that still fits inside the project's dates. Returns
  // the problem as the form words it, or null.
  window.LTP_projectProblem = function (initial, d) {
    if (!String(d.name || "").trim()) return "A project needs a name.";
    if (d.companyId == null) return "A project needs a company.";
    var start = d.startDate, end = d.endDate;
    if (!start || !end) return null;
    var rows = window.LTP_normalizeScheduleRows(((initial && initial.schedule) || []).filter(window.LTP_scheduleRowHasContent));
    for (var i = 0; i < rows.length; i++) {
      var s = rows[i];
      if (s.date && (s.date < start || s.date > end)) {
        return "\"" + s.title + "\" starts on " + s.date + ", outside the project dates (" + start + " to " + end + "). Widen the dates or move that day first.";
      }
      if (s.endDate && (s.endDate < start || s.endDate > end)) {
        return "\"" + s.title + "\" ends on " + s.endDate + ", outside the project dates (" + start + " to " + end + "). Widen the dates or move that day first.";
      }
    }
    return null;
  };

  // ── A blank quote ─────────────────────────────────────────────────────────
  // What "New Quote" opens (quotes-builder.js emptyDraft). Not yet saved: id
  // is null until the save gives it the next number.
  window.LTP_newQuoteDraft = function (opts) {
    opts = opts || {};
    var genId = _genId(opts), today = _today(opts);
    return {
      id: null,
      clientType: "company",        // "company" | "contact"
      // projectId is the PRIMARY project; projectIds is every project this
      // quote bills work for (see window.LTP_docProjectIds).
      projectId: null, projectIds: [], companyId: null, clientContactId: null,
      customName: "", customStartDate: today, customEndDate: today,
      rentalStartDate: null, rentalEndDate: null,
      status: "draft", createdDate: today, sentDate: null,
      expiryDate: window.LTP_quoteExpiry({}, today) || "",
      globalDiscount: { type: "none", value: 0 },
      sections: [{ id: genId("sec"), label: "Equipment", items: [], customDates: false, startDate: "", endDate: "", pricedStartDate: "", pricedEndDate: "" }],
      notes: window.LTP_DEFAULT_QUOTE_NOTES || "",
      // "" = follow the workspace / built-in terms (window.LTP_docTerms).
      terms: "",
      activity: [{ id: genId("act"), date: today, time: _now(opts), type: "created", message: "Quote created", user: _user(opts) }],
    };
  };

  // ── Quote save ────────────────────────────────────────────────────────────
  // The record a quote save writes (quotes-builder.js save): rental windows
  // stamped, and a "Quote saved (N changes)" history entry listing what moved
  // since `clean` (the last saved version, or the blank draft for a new one).
  // Returns { doc, entry }. Labor-review entries, the share token and the id
  // are the caller's: they depend on the screen's session.
  window.LTP_quoteSaveRecord = function (clean, draft, projects, companies, opts) {
    opts = opts || {};
    var stampedSections = window.LTP_stampRentalWindows(draft, projects);
    var doc = stampedSections === draft.sections ? draft : Object.assign({}, draft, { sections: stampedSections });
    var changes = window.LTP_quoteChanges(clean, doc, projects, companies);
    var changeCount = changes ? changes.length : 0;
    var saveMsg = "Quote saved" + (changeCount > 0 ? " (" + changeCount + " change" + (changeCount > 1 ? "s" : "") + ")" : "");
    var entry = { id: _genId(opts)("act"), date: _today(opts), time: _now(opts), type: "saved", message: saveMsg, user: _user(opts), changes: changes };
    return { doc: doc, entry: entry };
  };

  // ── Schedule save: the change log ─────────────────────────────────────────
  // The "Schedule saved (N changes)" detail (schedule-builder.js). `before` /
  // `after` are { schedule, fixedPositions, scheduleNotes }. ctx.contacts is
  // the contact list, ctx.services the project's client card (svcs).
  window.LTP_scheduleChanges = function (before, after, ctx) {
    if (!before || !after) return null;
    ctx = ctx || {};
    var contacts = ctx.contacts || [], svcs = ctx.services || [];
    var fmt = window.LTP_formatDate, ft = window.LTP_formatTime;
    function crewNameOf(id) { var c = id != null ? contacts.find(function(x) { return x.id === id; }) : null; return c ? c.firstName + " " + c.lastName : ""; }
    var changes = [];
    var bs = before.schedule || [], as = after.schedule || [];
    if (bs.length !== as.length) changes.push({ cat: "Schedule Days", detail: bs.length + " → " + as.length });
    var bMap = {}; bs.forEach(function(s) { bMap[s.id] = s; });
    // Every position that was there before, and where each sits now — so a
    // cancelled position left behind on its own row when its day moved
    // (LTP_updateShiftRow) reads as the record it is, not as a day added
    // and a position removed.
    var bPos = {}, bPosRow = {}; bs.forEach(function(s) { (s.positions || []).forEach(function(p) { bPos[p.id] = p; bPosRow[p.id] = s.id; }); });
    var aPos = {}; as.forEach(function(s) { (s.positions || []).forEach(function(p) { aPos[p.id] = p; }); });
    as.forEach(function(s) {
      var dayLabel = (s.title || "Untitled") + (s.date ? " (" + fmt(s.date) + ")" : "");
      if (!bMap[s.id]) {
        var kept = window.LTP_isCancelledCall(s) && (s.positions || []).every(function(p) { return bPosRow[p.id] && bPosRow[p.id] !== s.id; });
        if (!kept) { changes.push({ cat: "Day Added", detail: dayLabel }); return; }
        // A position cancelled in this same save, then left behind when
        // its day moved, is still logged as the cancellation it is.
        (s.positions || []).forEach(function(p) {
          var kcx = window.LTP_cancelChange(bPos[p.id], p, crewNameOf(p.crewId));
          if (kcx) changes.push({ cat: dayLabel + " — " + (p.role || "?") + " " + kcx.what, detail: kcx.detail });
        });
        changes.push({ cat: "Cancelled Call Kept", detail: dayLabel + " stays on record as it was" });
        return;
      }
      var b = bMap[s.id];
      if (b.title !== s.title) changes.push({ cat: dayLabel + " Renamed", detail: "\"" + (b.title || "?") + "\" → \"" + (s.title || "?") + "\"" });
      if (b.date !== s.date) changes.push({ cat: dayLabel + " Date", detail: (fmt(b.date) || "Not set") + " → " + (fmt(s.date) || "Not set") });
      if (b.time !== s.time || b.endTime !== s.endTime) changes.push({ cat: dayLabel + " Times", detail: (ft(b.time) || "?") + "-" + (ft(b.endTime) || "?") + " → " + (ft(s.time) || "?") + "-" + (ft(s.endTime) || "?") });
      var bBreaks = (b.breaks || []).length, aBreaks = (s.breaks || []).length;
      if (bBreaks !== aBreaks) changes.push({ cat: dayLabel + " Breaks", detail: bBreaks + " → " + aBreaks + " meal break" + (aBreaks !== 1 ? "s" : "") });
      var bpMap = {}; (b.positions || []).forEach(function(p) { bpMap[p.id] = p; });
      (s.positions || []).forEach(function(p) {
        if (!bpMap[p.id]) { changes.push({ cat: dayLabel + " — Position Added", detail: p.role || "?" }); return; }
        var bp = bpMap[p.id];
        if (bp.role !== p.role || bp.serviceId !== p.serviceId) {
          changes.push({ cat: dayLabel + " — Role Changed", detail: (bp.role || "None") + " → " + (p.role || "None") });
        }
        if (bp.crewId !== p.crewId) {
          var bcn = bp.crewId ? contacts.find(function(c) { return c.id === bp.crewId; }) : null;
          var acn = p.crewId ? contacts.find(function(c) { return c.id === p.crewId; }) : null;
          changes.push({ cat: dayLabel + " — " + (p.role || "?"), detail: (bcn ? bcn.firstName + " " + bcn.lastName : "Unassigned") + " → " + (acn ? acn.firstName + " " + acn.lastName : "Unassigned") });
        }
        // A cancellation reads as one: who, and the shares — not a bare
        // status flip.
        var cxc = window.LTP_cancelChange(bp, p, crewNameOf(p.crewId));
        if (cxc) changes.push({ cat: dayLabel + " — " + (p.role || "?") + " " + cxc.what, detail: cxc.detail });
        else if (bp.status !== p.status) changes.push({ cat: dayLabel + " — " + (p.role || "?") + " Status", detail: bp.status + " → " + p.status });
      });
      (b.positions || []).forEach(function(p) {
        if ((s.positions || []).find(function(sp) { return sp.id === p.id; })) return;
        if (aPos[p.id] && aPos[p.id].status === "cancelled") return;   // kept on its own row (above)
        changes.push({ cat: dayLabel + " — Position Removed", detail: p.role || "?" });
      });
    });
    bs.forEach(function(s) { if (!as.find(function(a) { return a.id === s.id; })) changes.push({ cat: "Day Removed", detail: (s.title || "?") + (s.date ? " (" + fmt(s.date) + ")" : "") }); });
    // Flat-rate positions — same shape of entries, keyed on the role.
    var bf = before.fixedPositions || [], af = after.fixedPositions || [];
    var bfMap = {}; bf.forEach(function(p) { bfMap[p.id] = p; });
    var money = window.LTP_money;
    function roleName(p) { var sv = p.serviceId ? svcs.find(function(x) { return x.id === p.serviceId; }) : null; return sv ? sv.role : (p.role || "?"); }
    function crewName(id) { var c = id ? contacts.find(function(x) { return x.id === id; }) : null; return c ? c.firstName + " " + c.lastName : "Unassigned"; }
    af.forEach(function(p) {
      var label = "Flat-rate " + roleName(p);
      var bp = bfMap[p.id];
      if (!bp) { changes.push({ cat: "Flat-rate Position Added", detail: roleName(p) + (Number(p.fee) ? " · fee $" + money(p.fee) : "") }); return; }
      if (bp.serviceId !== p.serviceId) changes.push({ cat: label + " — Role Changed", detail: roleName(bp) + " → " + roleName(p) });
      if (bp.crewId !== p.crewId) changes.push({ cat: label, detail: crewName(bp.crewId) + " → " + crewName(p.crewId) });
      var fcx = window.LTP_cancelChange(bp, p, p.crewId != null ? crewName(p.crewId) : "");
      if (fcx) changes.push({ cat: label + " " + fcx.what, detail: fcx.detail });
      else if (bp.status !== p.status) changes.push({ cat: label + " Status", detail: bp.status + " → " + p.status });
      if ((Number(bp.fee) || 0) !== (Number(p.fee) || 0)) changes.push({ cat: label + " Fee", detail: "$" + money(bp.fee) + " → $" + money(p.fee) });
      if ((Number(bp.bill) || 0) !== (Number(p.bill) || 0)) changes.push({ cat: label + " Bill", detail: "$" + money(bp.bill) + " → $" + money(p.bill) });
      if (!!bp.fullMargin !== !!p.fullMargin) changes.push({ cat: label + " Cost", detail: p.fullMargin ? "Full margin ($0 cost)" : "Costed at the fee" });
      if ((bp.note || "") !== (p.note || "")) changes.push({ cat: label + " Note", detail: "Updated" });
    });
    bf.forEach(function(p) { if (!af.find(function(a) { return a.id === p.id; })) changes.push({ cat: "Flat-rate Position Removed", detail: roleName(p) }); });
    if ((before.scheduleNotes || "") !== (after.scheduleNotes || "")) changes.push({ cat: "Notes", detail: "Updated" });
    return changes.length > 0 ? changes : null;
  };

  // ── Schedule save: the record ─────────────────────────────────────────────
  // What a schedule save persists (schedule-builder.js doSave): empty rows and
  // untouched flat-rate rows dropped, and one "Schedule saved" entry appended
  // to the schedule history. `clean` is the saved { schedule, fixedPositions,
  // scheduleNotes, scheduleActivity }, `draft` the edited one. Returns the
  // patch to apply to the project.
  window.LTP_scheduleSaveRecord = function (clean, draft, ctx, opts) {
    opts = opts || {};
    var changes = window.LTP_scheduleChanges(clean, draft, ctx);
    var changeCount = changes ? changes.length : 0;
    var saveMsg = "Schedule saved" + (changeCount > 0 ? " (" + changeCount + " change" + (changeCount > 1 ? "s" : "") + ")" : "");
    var saveEntry = { id: _genId(opts)("act"), date: _today(opts), time: _now(opts), type: "saved", message: saveMsg, user: _user(opts), changes: changes };
    // Keep any row with real content (title/date/crew/breaks), not just
    // titled rows — unlabeled-but-real days were being dropped on save.
    var cleanSchedule = (draft.schedule || []).filter(window.LTP_scheduleRowHasContent);
    // A flat-rate row survives once anything was entered into it; a pristine
    // "+ Flat-rate position" row that was never touched is dropped.
    var cleanFixed = (draft.fixedPositions || []).filter(function(p) {
      return p && (p.serviceId || p.crewId != null || (Number(p.fee) || 0) > 0 || (Number(p.bill) || 0) > 0 || (p.note || "").trim());
    });
    return {
      schedule: cleanSchedule, fixedPositions: cleanFixed, scheduleNotes: draft.scheduleNotes,
      scheduleActivity: (draft.scheduleActivity || []).concat([saveEntry]),
      changes: changes,
    };
  };

  function _changeList(secs) {
    return secs.map(function(sec) {
      return { cat: sec.label, detail: sec.items.map(function(i) { return i.name + " ×" + i.qty; }).join(", ") };
    });
  }

  // ── Labor document from a schedule ────────────────────────────────────────
  // Send to Quote / Invoice (schedule-builder.js executeSend). `sections` come
  // from LTP_scheduleLaborSections. With o.target (an existing draft) the
  // lines arrive as NEW sections labeled with the project's name — never
  // merged into what the user arranged — and the updated document is
  // returned. Without it a new draft is returned, numbered o.newId; an invoice
  // also takes o.shareToken.
  window.LTP_laborDocument = function (o) {
    var kind = o.kind, project = o.project, projects = o.projects || [], sections = o.sections;
    var genId = _genId(o), today = _today(o), now = _now(o), user = _user(o);
    var label = kind === "quote" ? "Quote" : "Invoice";
    if (o.target) {
      var doc = o.target;
      // This job usually runs on different dates than the document's, so its
      // sections carry their own rental window (null when they match, or when
      // this IS the document's primary job).
      var dateStamp = window.LTP_sectionDateStamp(doc, project, projects);
      var labeled = sections.map(function(sec) {
        return Object.assign({}, sec, {
          label: window.LTP_projectSectionLabel(sec.label, project.name),
          projectId: project.id,
        }, dateStamp || {});
      });
      // Records this project as a contributor; the document's PRIMARY project
      // (its title on the PDF) is never rewritten.
      var link = window.LTP_linkDocProject(doc, project.id);
      return Object.assign({}, doc, {
        projectId: link.projectId, projectIds: link.projectIds,
        sections: window.LTP_appendDocSections(doc.sections, labeled, genId),
        activity: (doc.activity || []).concat([{
          id: genId("act"), date: today, time: now, type: "updated", user: user,
          message: "Labor added from " + project.name + " schedule",
          changes: _changeList(labeled),
        }]),
      });
    }
    var stamped = sections.map(function(sec) { return Object.assign({}, sec, { projectId: project.id }); });
    var common = {
      clientType: "company", companyId: project.companyId, clientContactId: null,
      projectId: project.id, projectIds: [project.id], customName: "",
      status: "draft", createdDate: today, sentDate: null,
      globalDiscount: { type: "none", value: 0 },
      sections: stamped,
      notes: "Generated from " + project.name + " schedule.",
      activity: [{
        id: genId("act"), date: today, time: now, type: "created", user: user,
        message: label + " created from project schedule",
        changes: _changeList(stamped),
      }],
    };
    if (kind === "quote") {
      return Object.assign({}, common, {
        id: o.newId,
        customStartDate: "", customEndDate: "",
        rentalStartDate: null, rentalEndDate: null,
      });
    }
    // Schedule-billed lines carry no sourceItemId / sourceQuoteId — there is
    // no quote line behind them — so they are a direct bill and the
    // invoicedQty rollback in modules/invoices.js correctly skips them.
    return Object.assign({}, common, {
      id: o.newId, quoteId: null,
      shareToken: o.shareToken,
      invoiceDate: today, dueDate: _due(o), paidDate: null,
      payments: [],
      notes: window.LTP_DEFAULT_INVOICE_NOTES || common.notes,
    });
  };

  // ── Invoice drawn from a quote ────────────────────────────────────────────
  // Create Invoice on a quote (quotes-builder.js executeSendToInvoice). `data`
  // is LTP_quoteToInvoiceDraft(quote, genId) — the billing math. With o.target
  // (an existing draft invoice for the same client) the lines are appended as
  // new sections; otherwise a new draft numbered o.newId is made. Returns
  // { invoice, quote, allInvoiced }: the invoice to write and the quote with
  // its lines marked invoiced (and converted once every line is).
  window.LTP_invoiceFromQuote = function (o) {
    var quote = o.quote, data = o.data, projects = o.projects || [];
    var genId = _genId(o), today = _today(o), now = _now(o), user = _user(o);
    var invSections = data.invSections;
    var invoice;
    if (o.target) {
      var inv = o.target;
      var quoteProject = quote.projectId != null
        ? projects.find(function(p) { return p.id === quote.projectId; }) : null;
      // A quote whose job runs on different dates than the target invoice
      // brings its own rental window on its sections. Null when the windows
      // already agree or this is the invoice's primary job.
      var dateStamp = window.LTP_sectionDateStamp(inv, quoteProject, projects);
      var labeledSections = invSections.map(function(sec) {
        return Object.assign({}, sec, {
          label: window.LTP_projectSectionLabel(sec.label, quoteProject ? quoteProject.name : (quote.customName || "")),
          projectId: quote.projectId != null ? quote.projectId : null,
        }, dateStamp || {});
      });
      // Record this quote's project as a contributor. The invoice's PRIMARY
      // project — its title on the PDF — is never rewritten.
      var link = window.LTP_linkDocProject(inv, quote.projectId);
      invoice = Object.assign({}, inv, {
        projectId: link.projectId, projectIds: link.projectIds,
        sections: window.LTP_appendDocSections(inv.sections, labeledSections, genId),
        activity: (inv.activity || []).concat([{ id: genId("act"), date: today, time: now, type: "updated",
          message: "Items added from " + window.LTP_QUOTE_REF(quote), user: user,
          changes: _changeList(labeledSections) }]),
      });
    } else {
      var creationChanges = _changeList(invSections);
      if (data.discountNote) creationChanges.push({ cat: "Discount", detail: data.discountNote });
      invoice = {
        id: o.newId, quoteId: quote.id,
        shareToken: o.shareToken,
        clientType: quote.clientType, companyId: quote.companyId, clientContactId: quote.clientContactId,
        projectId: quote.projectId,
        projectIds: quote.projectId != null ? [quote.projectId] : [],
        customName: "", status: "draft",
        invoiceDate: today, createdDate: today, sentDate: null,
        dueDate: _due(o), paidDate: null,
        globalDiscount: data.invoiceDiscount,
        sections: invSections, notes: "", payments: [],
        activity: [{ id: genId("act"), date: today, time: now, type: "created",
          message: "Invoice created from " + window.LTP_QUOTE_REF(quote), user: user, changes: creationChanges }],
      };
    }

    // Mark the quote's items invoiced; convert it once every line is.
    var updatedQuoteSections = data.updatedQuoteSections;
    var allInvoiced = updatedQuoteSections.every(function(sec) {
      return sec.items.every(function(it) {
        if (it.type === "note") return true;
        return (Number(it.invoicedQty) || 0) >= (Number(it.qty) || 0);
      });
    });
    var yr = (quote.createdDate || "").substring(0, 4) || String(new Date().getFullYear());
    var invRef = o.target
      ? window.LTP_INVOICE_REF(o.target)
      : "INV-" + yr + "-" + String(o.newId).padStart(3, "0");
    var actEntry = {
      id: genId("act"), date: today, time: now,
      type: "invoiced", user: user, message: (o.target ? "Items added to " : "Invoice created: ") + invRef + (allInvoiced ? " — all items invoiced" : ""),
      changes: _changeList(invSections)
        .concat(allInvoiced ? [{ cat: "Status", detail: "accepted → converted" }] : []),
    };
    var updatedQuote = Object.assign({}, quote, {
      sections: updatedQuoteSections,
      status: allInvoiced ? "converted" : quote.status,
      activity: (quote.activity || []).concat([actEntry]),
    });
    return { invoice: invoice, quote: updatedQuote, allInvoiced: allInvoiced };
  };

  // ── Confirm positions (a direct book) ─────────────────────────────────────
  // After POST /api/crew-requests/send with `silent` (book directly, no
  // email) the server has the positions confirmed; this writes what the server
  // never does: the pay lock agreed at hire (LTP_stampPay / LTP_stampFixedPay)
  // and the history entry (modules/labor.js confirmPositionsLocal). Returns
  // the project, unchanged when nothing matched. o: { contactId, posIds,
  // fromStatuses, crewName, message, cat, services, clientRates, contacts }.
  window.LTP_confirmPositions = function (p, o) {
    var ids = {}; (o.posIds || []).forEach(function(id) { ids[id] = true; });
    var from = {}; (o.fromStatuses || []).forEach(function(st) { from[st] = true; });
    var changed = 0;
    var confirmDates = {};
    var confirmedFlat = [];
    var updated = Object.assign({}, p, { schedule: (p.schedule || []).map(function(s) {
      return Object.assign({}, s, { positions: (s.positions || []).map(function(ps) {
        if (ids[ps.id] && from[ps.status] && ps.crewId === o.contactId) {
          changed++;
          if (s.date) confirmDates[s.date] = true;
          return Object.assign({}, ps, { status: "confirmed" });
        }
        return ps;
      })});
    }), fixedPositions: (p.fixedPositions || []).map(function(ps) {
      if (ids[ps.id] && from[ps.status] && ps.crewId === o.contactId) {
        changed++;
        confirmedFlat.push(ps.id);
        return Object.assign({}, ps, { status: "confirmed" });
      }
      return ps;
    }) });
    if (changed === 0) return updated;
    var lockedAt = o.lockedAt || new Date().toISOString();
    var svcs = window.LTP_servicesForClient(o.services, o.clientRates, window.LTP_clientRef(p));
    updated = Object.assign({}, updated, { schedule: window.LTP_stampPay(
      updated.schedule, o.contactId, svcs, window.LTP_crewMinMap(o.contacts),
      lockedAt, Object.keys(confirmDates)) });
    // A flat-rate position locks the fee agreed at hire the same way a day
    // locks its computed pay (LTP_stampFixedPay).
    if (confirmedFlat.length) {
      updated = Object.assign({}, updated, { fixedPositions: window.LTP_stampFixedPay(updated.fixedPositions, o.contactId, lockedAt, confirmedFlat) });
    }
    var actEntry = { id: _genId(o)("act"), date: _today(o), time: _now(o),
      type: "saved", user: _user(o),
      message: o.message + ": " + o.crewName + " (" + changed + " position" + (changed > 1 ? "s" : "") + ")",
      changes: [{ cat: o.cat, detail: o.crewName + " → confirmed across " + changed + " position" + (changed > 1 ? "s" : "") }] };
    return Object.assign({}, updated, { scheduleActivity: (updated.scheduleActivity || []).concat([actEntry]) });
  };

  // ── Mark every line delivered ─────────────────────────────────────────────
  // Only delivered quantities are billed (LTP_quoteToInvoiceDraft), so Create
  // Invoice on a job that is done starts here (quotes-builder.js
  // markAllDelivered).
  window.LTP_markAllDelivered = function (sections) {
    return (sections || []).map(function(sec) {
      return Object.assign({}, sec, {
        items: (sec.items || []).map(function(it) {
          if (it.type === "note") return it;
          var qty = Number(it.qty) || 0;
          if ((Number(it.deliveredQty) || 0) >= qty) return it;
          return Object.assign({}, it, { deliveredQty: qty });
        }),
      });
    });
  };
})();
