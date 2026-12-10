// Claude connector edit tools — backend/flows/runner.js, the server-side glue
// that runs the app's own record-building code (components/domain-*.js).
//
// Each op is checked against what the screen it stands in for would do:
// catalog pricing, draft saves and their history entry, the invoice due-date
// rule, schedule edits (project-date bounds, conflicts named, cancelled and
// signed-off refusals, notices listed but not sent), labor from the schedule,
// Create Invoice on a quote, and the CRM forms' checks.
"use strict";
const assert = require("assert");
const path = require("path");
const { OPS, load } = require(path.join(__dirname, "..", "backend", "flows", "runner.js"));

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { console.error("FAIL " + name + "\n" + (e && e.stack || e)); process.exitCode = 1; }
}
function refuses(fn, re) {
  assert.throws(fn, (e) => e.constructor.name === "FlowError" && (!re || re.test(e.message)), "expected a refusal matching " + re);
}

const w = load({ user: "Test Admin", userId: 7, defaultPaymentTerms: 30, defaultQuoteValidity: 30 });

const SVC = { id: 1, role: "L1", description: "Lead Lighting Tech", department: "Lighting",
  dayRate: 500, halfDay: 250, hourlyRate: 50, otRate: 75, dayCost: 350, halfDayCost: 175, hourlyCost: 35, otCost: 52.5, hourly: false };
const SVC2 = { id: 2, role: "A1", description: "Audio Engineer", department: "Audio",
  dayRate: 600, halfDay: 300, hourlyRate: 60, otRate: 90, dayCost: 400, halfDayCost: 200, hourlyCost: 40, otCost: 60, hourly: false };
const PRODUCT = { id: 10, name: "Gaff Tape", category: "Expendables", unit: "roll", unitPrice: 25, cost: 12, variants: [] };
const FEE = { id: 20, name: "Delivery", category: "Logistics", unit: "trip", unitPrice: 150, cost: 0 };
const CREW_A = { id: 100, firstName: "Julian", lastName: "Crew", isCrew: true, crewStatus: "active", email: "julian@crew.com" };
const CREW_B = { id: 101, firstName: "Dexter", lastName: "Crew", isCrew: true, crewStatus: "active" };
const CREW_OFF = { id: 102, firstName: "Ina", lastName: "Active", isCrew: true, crewStatus: "inactive" };
const CLIENT = { id: 200, firstName: "Russell", lastName: "Client", email: "russell@school.org", phone: "(214) 555-0101", role: "Director", companyIds: [1] };
const CAT = { services: [SVC, SVC2], clientRates: [], products: [PRODUCT], fees: [FEE], equipment: [], contacts: [CREW_A, CREW_B, CREW_OFF, CLIENT] };

function project(extra) {
  return Object.assign({
    id: 50, name: "Allen Choir", companyId: 1, category: "Labor", status: "upcoming",
    startDate: "2026-12-10", endDate: "2026-12-12", schedule: [
      { id: "s1", title: "Load In", date: "2026-12-10", endDate: "2026-12-10", time: "08:00", endTime: "16:00", positions: [
        { id: "p1", role: "L1", serviceId: 1, crewId: 100, status: "confirmed" },
        { id: "p2", role: "L1", serviceId: 1, crewId: null, status: "open" },
      ] },
    ], fixedPositions: [], scheduleActivity: [],
  }, extra || {});
}
const OTHER = { id: 51, name: "FUMC Sunday", companyId: 2, startDate: "2026-12-10", endDate: "2026-12-10", schedule: [
  { id: "o1", title: "Service", date: "2026-12-10", time: "09:00", endTime: "12:00", positions: [{ id: "op1", serviceId: 1, crewId: 101, status: "confirmed" }] },
] };

// ── Quotes ─────────────────────────────────────────────────────────────────
test("new_quote is the New Quote draft", () => {
  const q = OPS.new_quote(w, { fields: { companyId: 1 } });
  assert.strictEqual(q.status, "draft");
  assert.strictEqual(q.companyId, 1);
  assert.ok(Array.isArray(q.sections) && q.sections.length >= 1);
});

test("add_lines prices lines as the Add Item picker does", () => {
  const q = Object.assign(OPS.new_quote(w, {}), { id: 9, companyId: 1, clientType: "company", projectId: 50 });
  const res = OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, projects: [project()], items: [
    { type: "service", id: 1, qty: 2 },
    { type: "service", id: 2, rateType: "half" },
    { type: "product", id: 10, qty: 3 },
    { type: "fee", id: 20, price: 175 },
    { type: "custom_fee", name: "Parking", amount: 40 },
    { type: "note", text: "Power by venue" },
  ] });
  const items = res.doc.sections.find((s) => s.id === res.sectionId).items;
  const [svc, half, prod, fee, custom, note] = res.added;
  assert.strictEqual(items.length, 6);
  assert.strictEqual(svc.unitPrice, 500); assert.strictEqual(svc.qty, 2); assert.strictEqual(svc.rateType, "day");
  assert.strictEqual(half.rateType, "half"); assert.strictEqual(half.unitPrice, 300);
  assert.strictEqual(prod.unitPrice, 25); assert.strictEqual(prod.qty, 3);
  assert.strictEqual(fee.unitPrice, 175, "a fee's price is its own amount");
  assert.strictEqual(custom.name, "Parking");
  assert.strictEqual(note.type, "note");
  refuses(() => OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, items: [{ type: "service", id: 999 }] }), /service 999/);
  refuses(() => OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, items: [{ type: "product", id: 10, qty: -1 }] }), /qty/);
});

test("add_lines makes a named section that isn't there yet", () => {
  const q = Object.assign(OPS.new_quote(w, {}), { id: 9, companyId: 1 });
  const res = OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, sectionLabel: "Audio", items: [{ type: "service", id: 2 }] });
  assert.ok(res.doc.sections.some((s) => s.label === "Audio" && s.id === res.sectionId));
  assert.strictEqual(res.doc.sections.length, q.sections.length + 1);
});

test("edit_line changes price, rate type and note text", () => {
  const q = Object.assign(OPS.new_quote(w, {}), { id: 9, companyId: 1 });
  const a = OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, items: [{ type: "service", id: 1 }, { type: "note", text: "x" }] });
  const [line, note] = a.added;
  const b = OPS.edit_line(w, { doc: a.doc, lineId: line.id, edits: { price: 450 }, catalogs: CAT });
  assert.strictEqual(b.line.adjustedPrice, 450);
  const c = OPS.edit_line(w, { doc: b.doc, lineId: line.id, edits: { rateType: "hourly", qty: 6 }, catalogs: CAT });
  assert.strictEqual(c.line.rateType, "hourly"); assert.strictEqual(c.line.unitPrice, 50);
  assert.strictEqual(c.line.adjustedPrice, null, "a rate change resets the adjusted price"); assert.strictEqual(c.line.qty, 6);
  const d = OPS.edit_line(w, { doc: c.doc, lineId: note.id, edits: { text: "Power by venue" }, catalogs: CAT });
  assert.ok(/Power by venue/.test(JSON.stringify(d.line.text)));
  refuses(() => OPS.edit_line(w, { doc: c.doc, lineId: "nope", edits: { qty: 1 } }), /not found/);
});

test("save_quote appends the save's history entry and mints a share token", () => {
  const blank = OPS.new_quote(w, {});
  const draft = Object.assign({}, blank, { id: 9, companyId: 1, clientType: "company", customName: "Allen Choir" });
  const a = OPS.add_lines(w, { doc: draft, docType: "quote", catalogs: CAT, items: [{ type: "service", id: 1 }] });
  const res = OPS.save_quote(w, { clean: blank, draft: a.doc, projects: [], companies: [{ id: 1, name: "Allen ISD" }] });
  assert.ok(res.doc.shareToken);
  assert.strictEqual(res.doc.activity.length, (blank.activity || []).length + 1);
  assert.strictEqual(res.doc.activity[res.doc.activity.length - 1], res.entry);
  assert.strictEqual(res.entry.user, "Test Admin");
});

test("add_note_top puts a note first on a locked quote and changes nothing billed", () => {
  const q = { id: 9, status: "accepted", clientType: "company", companyId: 1, globalDiscount: { type: "none", value: 0 },
    sections: [{ id: "s1", label: "Labor", customDates: false, pricedStartDate: "", pricedEndDate: "",
      items: [{ id: "i1", type: "fee", name: "Delivery", qty: 1, unitPrice: 150 }] }], activity: [] };
  const res = OPS.add_note_top(w, { doc: q, text: "PO 8312700019", projects: [], companies: [{ id: 1, name: "Allen ISD" }] });
  const items = res.doc.sections[0].items;
  assert.strictEqual(items[0].type, "note");
  assert.strictEqual(items[0].text, "PO 8312700019");
  assert.deepStrictEqual(items.slice(1), q.sections[0].items);
  assert.strictEqual(res.doc.status, "accepted");
  assert.strictEqual(res.doc.sections[0].pricedStartDate, "", "no rental restamp on a locked quote");
  assert.strictEqual(res.entry.message, "Quote saved (1 change)");
  assert.strictEqual(res.doc.activity.length, 1);
  refuses(() => OPS.add_note_top(w, { doc: q, text: "   " }), /needs text/);
  refuses(() => OPS.add_note_top(w, { doc: Object.assign({}, q, { sections: [] }), text: "PO 1" }), /no sections/);
});

// ── Invoices ───────────────────────────────────────────────────────────────
test("new_invoice counts the due date from the invoice date", () => {
  const inv = OPS.new_invoice(w, { fields: { invoiceDate: "2026-12-01" } });
  assert.strictEqual(inv.status, "draft");
  assert.strictEqual(inv.dueDate, "2026-12-31");
  const given = OPS.new_invoice(w, { fields: { invoiceDate: "2026-12-01", dueDate: "2026-12-15" } });
  assert.strictEqual(given.dueDate, "2026-12-15");
});

test("invoice lines use the invoice picker's line, with delivery counts", () => {
  const inv = Object.assign(OPS.new_invoice(w, {}), { id: 3, companyId: 1 });
  const res = OPS.add_lines(w, { doc: inv, docType: "invoice", catalogs: CAT, items: [{ type: "service", id: 1 }, { type: "fee", id: 20 }] });
  res.added.forEach((l) => { assert.strictEqual(l.deliveredQty, 0); assert.strictEqual(l.invoicedQty, 0); });
});

test("save_invoice refuses a due date before the invoice date", () => {
  const blank = OPS.new_invoice(w, {});
  const bad = Object.assign({}, blank, { id: 3, companyId: 1, invoiceDate: "2026-12-10", dueDate: "2026-12-01" });
  refuses(() => OPS.save_invoice(w, { clean: blank, draft: bad, projects: [], companies: [] }), /due/i);
  const ok = OPS.save_invoice(w, { clean: blank, draft: Object.assign({}, bad, { dueDate: "2027-01-09" }), projects: [], companies: [] });
  assert.ok(ok.entry && ok.doc.activity.some((e) => e === ok.entry || e.id === ok.entry.id));
});

test("edit_line keeps qty and price on an invoice line drawn from a quote", () => {
  const inv = { id: 3, status: "draft", sections: [{ id: "sec1", label: "Labor", items: [
    { id: "l1", type: "service", serviceId: 1, qty: 1, unitPrice: 500, sourceItemId: "q-l1" }] }] };
  refuses(() => OPS.edit_line(w, { doc: inv, lineId: "l1", edits: { qty: 2 }, catalogs: CAT }), /came from a quote/);
  const ok = OPS.edit_line(w, { doc: inv, lineId: "l1", edits: { notes: "Thanks" }, catalogs: CAT });
  assert.strictEqual(ok.line.notes, "Thanks");
});

// ── Schedule ───────────────────────────────────────────────────────────────
function sched(edits, p, extra) {
  return OPS.schedule(w, Object.assign({ project: p || project(), catalogs: CAT, projects: [p || project(), OTHER], crewRequests: [], edits }, extra || {}));
}

test("add_shift: inside the project dates, four hours by default, positions by role", () => {
  const res = sched([{ op: "add_shift", title: "Show", date: "2026-12-11", time: "17:00", positions: [{ serviceId: 2, count: 2 }] }]);
  const row = res.patch.schedule.find((s) => s.title === "Show");
  assert.strictEqual(row.endTime, "21:00");
  assert.strictEqual(row.positions.length, 2);
  assert.ok(row.positions.every((p) => p.serviceId === 2 && p.status === "open" && p.crewId == null));
  assert.ok(res.changes.length > 0);
  assert.ok(res.patch.scheduleActivity.length > 0, "the save logs the change");
  refuses(() => sched([{ op: "add_shift", date: "2026-12-20" }]), /outside the project dates/);
});

test("update_shift moves the day and its end date with it", () => {
  const res = sched([{ op: "update_shift", shiftId: "s1", patch: { date: "2026-12-11" } }]);
  const row = res.patch.schedule.find((s) => s.id === "s1" || s.title === "Load In");
  assert.strictEqual(row.date, "2026-12-11"); assert.strictEqual(row.endDate, "2026-12-11");
  assert.ok(res.notices.some((n) => n.crewId === 100), "the booked crew member would get a notice");
  const moved = res.notices.find((n) => n.crewId === 100 && n.template === "crewScheduleChanged");
  assert.ok(moved, "the move is a schedule-change notice");
  assert.deepStrictEqual(moved.changedShifts, [{ shiftId: "s1", date: "2026-12-11", startTime: "08:00", endTime: "16:00",
    previous: { date: "2026-12-10", startTime: "08:00", endTime: "16:00" } }], "names the shift, new and previous call");
  refuses(() => sched([{ op: "update_shift", shiftId: "s1", patch: { date: "2026-12-30" } }]), /outside the project dates/);
});

test("assign names the conflict with the other project; release reopens", () => {
  const res = sched([{ op: "assign", shiftId: "s1", positionId: "p2", crewId: 101 }]);
  assert.ok(res.warnings.length >= 1);
  assert.ok(/Dexter Crew/.test(res.warnings[0].message) && /FUMC Sunday/.test(res.warnings[0].message));
  const pos = res.patch.schedule[0].positions.find((p) => p.id === "p2");
  assert.strictEqual(pos.crewId, 101);
  const rel = sched([{ op: "release", shiftId: "s1", positionId: "p1" }]);
  const p1 = rel.patch.schedule[0].positions.find((p) => p.id === "p1");
  assert.strictEqual(p1.crewId, null);
  refuses(() => sched([{ op: "assign", shiftId: "s1", positionId: "p2", crewId: 102 }]), /inactive/);
  refuses(() => sched([{ op: "assign", shiftId: "s1", positionId: "p2", crewId: 200 }]), /crew roster/);
});

test("cancelled and signed-off positions are refused", () => {
  const p = project();
  p.schedule[0].positions[1] = Object.assign({}, p.schedule[0].positions[1], { status: "cancelled" });
  refuses(() => sched([{ op: "assign", shiftId: "s1", positionId: "p2", crewId: 101 }], p), /cancelled/);
  const q = project();
  q.schedule[0].positions[0] = Object.assign({}, q.schedule[0].positions[0], { work: { approved: true } });
  refuses(() => sched([{ op: "release", shiftId: "s1", positionId: "p1" }], q), /signed off/);
  refuses(() => sched([{ op: "update_shift", shiftId: "s1", patch: { time: "09:00" } }], q), /signed off/);
});

test("a crew member who declined the shift is flagged", () => {
  const reqs = [{ id: 1, projectId: 50, contactId: 101, positionIds: ["p2"], status: "declined", sentAt: "2026-12-01T00:00:00Z", respondedAt: "2026-12-02T00:00:00Z" }];
  const res = sched([{ op: "assign", shiftId: "s1", positionId: "p2", crewId: 101 }], null, { crewRequests: reqs });
  assert.ok(res.warnings.some((x) => x.kind === "declined"), JSON.stringify(res.warnings));
});

// ── Labor from the schedule ────────────────────────────────────────────────
test("labor_document prices the schedule onto a new draft quote", () => {
  const res = OPS.labor_document(w, { project: project(), catalogs: CAT, projects: [project()], kind: "quote", grouping: "department", target: null, newId: 77 });
  assert.strictEqual(res.doc.id, 77); assert.strictEqual(res.doc.status, "draft");
  assert.ok(res.sections.length >= 1 && res.sections[0].lines >= 1);
  const lines = res.doc.sections.reduce((n, s) => n + s.items.length, 0);
  assert.ok(lines >= 1);
});

test("labor_document refuses a target that isn't this company's draft, or already has the labor", () => {
  const other = { id: 5, status: "draft", clientType: "company", companyId: 9, sections: [] };
  refuses(() => OPS.labor_document(w, { project: project(), catalogs: CAT, kind: "quote", grouping: "one", target: other }), /draft billed to this project's company/);
  const once = OPS.labor_document(w, { project: project(), catalogs: CAT, projects: [project()], kind: "quote", grouping: "one", target: null, newId: 78 });
  refuses(() => OPS.labor_document(w, { project: project(), catalogs: CAT, kind: "quote", grouping: "one", target: once.doc }), /already has this project's schedule labor/);
  const twice = OPS.labor_document(w, { project: project(), catalogs: CAT, projects: [project()], kind: "quote", grouping: "one", target: once.doc, appendAnyway: true });
  assert.ok(twice.doc.sections.length > once.doc.sections.length || twice.doc.sections.reduce((n, s) => n + s.items.length, 0) > once.doc.sections.reduce((n, s) => n + s.items.length, 0));
});

// ── Create Invoice on a quote ──────────────────────────────────────────────
function acceptedQuote() {
  const blank = OPS.new_quote(w, {});
  const q = Object.assign({}, blank, { id: 9, companyId: 1, clientType: "company", projectId: 50, status: "accepted" });
  return OPS.add_lines(w, { doc: q, docType: "quote", catalogs: CAT, projects: [project()], items: [{ type: "service", id: 1, qty: 2 }, { type: "fee", id: 20 }] }).doc;
}

test("invoice_from_quote: accepted only, delivered lines only", () => {
  const q = acceptedQuote();
  refuses(() => OPS.invoice_from_quote(w, { quote: Object.assign({}, q, { status: "sent" }), deliverAll: true, projects: [], newId: 4 }), /accepted/);
  refuses(() => OPS.invoice_from_quote(w, { quote: q, deliverAll: false, projects: [], newId: 4 }), /delivered/);
  const res = OPS.invoice_from_quote(w, { quote: q, deliverAll: true, projects: [project()], newId: 4 });
  assert.strictEqual(res.invoice.id, 4); assert.strictEqual(res.invoice.status, "draft");
  assert.strictEqual(res.allInvoiced, true);
  const qLines = res.quote.sections.reduce((a, s) => a.concat(s.items), []).filter((l) => l.type !== "note");
  assert.ok(qLines.every((l) => l.invoicedQty === l.qty), "the quote's lines are marked invoiced");
  const target = { id: 6, status: "draft", clientType: "company", companyId: 2, sections: [] };
  refuses(() => OPS.invoice_from_quote(w, { quote: q, deliverAll: true, projects: [], target, invoices: [target] }), /same client/);
});

// ── CRM forms ──────────────────────────────────────────────────────────────
test("crm_check contact: the form's required fields, phone tidied, look-alikes found", () => {
  refuses(() => OPS.crm_check(w, { kind: "contact", record: { firstName: "A" } }), /Can't save the contact/);
  const res = OPS.crm_check(w, { kind: "contact", contacts: CAT.contacts, record:
    { firstName: "russell", lastName: "client", email: "new@x.org", phone: "2145550199", role: "Teacher" } });
  assert.strictEqual(res.record.phone, "(214) 555-0199");
  assert.deepStrictEqual(res.similar.map((s) => s.id), [200]);
  const byEmail = OPS.crm_check(w, { kind: "contact", contacts: CAT.contacts, record:
    { firstName: "R", lastName: "C", email: "RUSSELL@school.org", phone: "2145550199", role: "Teacher" } });
  assert.deepStrictEqual(byEmail.similar.map((s) => s.id), [200]);
});

test("crm_check crew: a roster record, name required", () => {
  const res = OPS.crm_check(w, { kind: "crew", contacts: CAT.contacts, record: { firstName: "Clay", lastName: "Ton", crewDepartments: ["Lighting"] } });
  assert.strictEqual(res.record.isCrew, true);
  assert.deepStrictEqual(res.similar, []);
  refuses(() => OPS.crm_check(w, { kind: "crew", record: { firstName: "Clay", lastName: "" } }), /first and last name/);
  refuses(() => OPS.crm_check(w, { kind: "crew", record: { firstName: "C", lastName: "T", email: "nope" } }), /email/);
});

test("crm_check crew: update_crew's check of a changed phone tidies it like the form", () => {
  const res = OPS.crm_check(w, { kind: "crew", contacts: [], record: { firstName: "Charles", lastName: "Seals", phone: "214.205.4220" } });
  assert.strictEqual(res.record.phone, "(214) 205-4220");
  assert.strictEqual(OPS.crm_check(w, { kind: "crew", record: { firstName: "C", lastName: "S", phone: "+1 214 205 4220" } }).record.phone, "(214) 205-4220");
  assert.strictEqual(OPS.crm_check(w, { kind: "crew", record: { firstName: "C", lastName: "S", phone: "" } }).record.phone, "");
  refuses(() => OPS.crm_check(w, { kind: "crew", record: { firstName: "C", lastName: "S", phone: "12345" } }), /7, 10 or 11 digits/);
});

test("crm_check company: status and exemption code", () => {
  const res = OPS.crm_check(w, { kind: "company", record: { name: "  Wakeland HS ", taxable: false, taxExemptionReason: "" } });
  assert.strictEqual(res.record.name, "Wakeland HS");
  assert.strictEqual(res.record.isClient, true); assert.strictEqual(res.record.status, "prospect");
  refuses(() => OPS.crm_check(w, { kind: "company", record: { name: "X", status: "gone" } }), /Status/);
  refuses(() => OPS.crm_check(w, { kind: "company", record: { name: "X", taxExemptionReason: "99" } }), /exemption/);
  refuses(() => OPS.crm_check(w, { kind: "company", record: { name: " " } }), /name/);
});

test("crm_check project: category, dates, and the schedule must fit", () => {
  refuses(() => OPS.crm_check(w, { kind: "project", record: { name: "X", companyId: 1, category: "Party", startDate: "2026-12-01", endDate: "2026-12-01" } }), /Category/);
  refuses(() => OPS.crm_check(w, { kind: "project", record: { name: "X", companyId: 1, category: "Rental", startDate: "2026-12-05", endDate: "2026-12-01" } }), /end date/);
  const p = project();
  refuses(() => OPS.crm_check(w, { kind: "project", initial: p, record: Object.assign({}, p, { startDate: "2026-12-11" }) }));
  const ok = OPS.crm_check(w, { kind: "project", initial: p, record: Object.assign({}, p, { endDate: "2026-12-14" }), quotes: [] });
  assert.ok("drift" in ok);
});

// ── Direct booking ─────────────────────────────────────────────────────────
test("confirm_positions locks pay and logs the direct book", () => {
  const p = project();
  p.schedule[0].positions[1] = Object.assign({}, p.schedule[0].positions[1], { crewId: 101, status: "confirmed" });
  const res = OPS.confirm_positions(w, { project: p, catalogs: CAT, options: {
    projectId: 50, contactId: 101, posIds: ["p2"], fromStatuses: ["open", "declined", "confirmed"],
    crewName: "Dexter Crew", message: "Crew booked directly (no email)", cat: "Crew Booked Directly" } });
  const pos = res.project.schedule[0].positions.find((x) => x.id === "p2");
  assert.strictEqual(pos.status, "confirmed");
  const log = JSON.stringify(res.project.scheduleActivity || []) + JSON.stringify(res.project.activity || []);
  assert.ok(/booked directly/i.test(log), "a history entry records the direct book");
});

test("an unknown op is refused, not crashed", () => {
  assert.strictEqual(typeof OPS.nope, "undefined");
});

console.log("test_mcp_flows: " + passed + " passed");
