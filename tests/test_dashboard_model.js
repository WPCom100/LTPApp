#!/usr/bin/env node
// Dashboard model — components/dashboard-model.js, everything the Dashboard
// says: what needs attention, current projects, waiting quotes, what is owed,
// and the profit & loss arithmetic on QuickBooks' figures. Pure Node, zero deps.
//   Run:  node tests/test_dashboard_model.js
"use strict";
process.env.TZ = "America/Chicago";
const fs = require("fs");
const path = require("path");
const { ROOT, loadDomain } = require("./_load_domain.js");
const w = loadDomain();
(0, eval)(fs.readFileSync(path.join(ROOT, "components/dashboard-model.js"), "utf8"));
const D = w.LTP_DASH;

let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) { if (c) pass++; else { fail++; fails.push(n + (d ? "  [" + d + "]" : "")); } }
function eq(n, a, b) { ok(n, JSON.stringify(a) === JSON.stringify(b), "got " + JSON.stringify(a) + " want " + JSON.stringify(b)); }

const TODAY = "2026-12-29";
const line = (price) => ({ sections: [{ items: [{ qty: 1, unitPrice: price }] }] });
const inv = (id, o) => Object.assign({ id, status: "sent", invoiceDate: "2026-12-01", dueDate: "2027-01-15", companyId: 1, projectId: null, projectIds: [], payments: [], activity: [] }, line(1000), o);
const quote = (id, o) => Object.assign({ id, status: "sent", createdDate: "2026-12-01", sentDate: "2026-12-20", companyId: 1, projectId: null, projectIds: [], activity: [] }, line(1000), o);
const proj = (id, o) => Object.assign({ id, name: "Project " + id, status: "upcoming", category: "Rental", companyId: 1, internal: false, startDate: "2027-01-04", endDate: "2027-01-10", schedule: [] }, o);
const shift = (date, positions) => ({ date, positions });
const companies = [{ id: 1, name: "Frisco ISD" }, { id: 2, name: "Cara Mia Theatre" }];
const contacts = [{ id: 7, firstName: "Cole", lastName: "Vernon" }];
const base = (o) => Object.assign({ companies, contacts, projects: [], quotes: [], invoices: [], crewRequests: [] }, o);
const ids = (rows) => rows.map((r) => r.id);
const find = (rows, id) => rows.filter((r) => r.id === id)[0];

// ── Dates and numbers ───────────────────────────────────────────────────────
eq("day", [D.day("2027-01-04", TODAY), D.day("2027-01-04", TODAY, { weekday: true }), D.day("", TODAY)], ["Jan 4", "Mon, Jan 4", ""]);
eq("day adds the year only when far from today", [D.day("2025-08-26", TODAY), D.day("2026-08-26", TODAY)], ["Aug 26, 2025", "Aug 26"]);
eq("range", [D.range("2026-12-01", "2026-12-31", TODAY), D.range("2027-02-22", "2027-03-06", TODAY), D.range("2027-02-05", "2027-02-05", TODAY), D.range("2027-02-05", "", TODAY)],
  ["Dec 1\u201331", "Feb 22\u2013Mar 6", "Feb 5", "Feb 5"]);
eq("addDays over New Year", D.addDays("2026-12-29", 14), "2027-01-12");
eq("money is whole dollars with a true minus", [D.money(142288.4), D.money(-2545.2), D.money(0), D.money("x")], ["$142,288", "\u2212$2,545", "$0", "$0"]);
eq("signed", [D.signed(37970), D.signed(-2249), D.signed(0.2)], ["+$37,970", "\u2212$2,249", "$0"]);
eq("change up", D.change(90737, 44193), { up: true, pct: 105, text: "105%" });
eq("change down", D.change(78189, 137086), { up: false, pct: 43, text: "43%" });
eq("change against nothing or a loss is not a percentage", [D.change(100, 0), D.change(100, -50)], [null, null]);
eq("listNames", [D.listNames(["A"]), D.listNames(["A", "B"]), D.listNames(["A", "B", "C"]), D.listNames(["A", "B", "C", "D", "E"])],
  ["A", "A and B", "A, B and C", "A, B and 3 more"]);

// ── What is owed ────────────────────────────────────────────────────────────
eq("an invoice QuickBooks has not seen is owed its app balance", D.invoiceFigures(inv(1)).owed, 1000);
eq("QuickBooks' balance wins when it has one", D.invoiceFigures(inv(1, Object.assign(line(17112), { qbInvoiceId: "9", qbBalance: 8556 }))).owed, 8556);
eq("the balance is ignored without a QuickBooks link", D.invoiceFigures(inv(1, { qbBalance: 10 })).owed, 1000);
eq("a draft is owed nothing, whatever QuickBooks still holds", D.invoiceFigures(inv(1, { status: "draft", qbInvoiceId: "9", qbBalance: 10256 })).owed, 0);
eq("a paid invoice is owed nothing", D.invoiceFigures(inv(1, { status: "paid" })).owed, 0);
eq("payments recorded in the app count", D.invoiceFigures(inv(1, { payments: [{ amount: 400 }] })).owed, 600);
{
  const s = D.owedStats(base({
    invoices: [inv(1), inv(2, { dueDate: "2026-12-25" }), inv(3, { status: "draft" }), inv(4, { status: "paid" }), inv(5, { qbInvoiceId: "5", qbBalance: 0 })],
    quotes: [quote(1, { status: "accepted" }), quote(2, { status: "converted" }), quote(3)],
  }), TODAY);
  eq("owed: sent invoices with money outstanding", [s.total, s.count], [2000, 2]);
  eq("owed: overdue is past its due date", [s.overdueTotal, s.overdueCount], [1000, 1]);
  eq("owed: not yet billed is accepted quotes only", [s.notBilledTotal, s.notBilledCount], [1000, 1]);
}
eq("due today is not overdue", D.owedStats(base({ invoices: [inv(1, { dueDate: TODAY })] }), TODAY).overdueCount, 0);

// ── Crew gaps ───────────────────────────────────────────────────────────────
const filled = { crewId: 3, status: "confirmed" }, asked = { crewId: 4, status: "requested" }, open = { crewId: null, status: "open" };
const declined = { crewId: 5, status: "declined" }, cancelled = { crewId: null, status: "cancelled" };
eq("a Labor job with no shifts has no crew", D.crewGap(proj(1, { category: "Labor" }), TODAY, "2027-01-12"), { kind: "none", open: 0, total: 0, shifts: 0 });
eq("a Rental job with no shifts may not need crew", D.crewGap(proj(1), TODAY, "2027-01-12"), null);
eq("every position filled or asked: nothing to say", D.crewGap(proj(1, { schedule: [shift("2027-01-04", [filled, asked])] }), TODAY, "2027-01-12"), null);
eq("some open", D.crewGap(proj(1, { schedule: [shift("2027-01-04", [filled, open, declined, cancelled])] }), TODAY, "2027-01-12"),
  { kind: "some", open: 2, total: 3, firstDate: "2027-01-04" });
eq("all open", D.crewGap(proj(1, { schedule: [shift("2027-01-05", [open]), shift("2027-01-04", [open])] }), TODAY, "2027-01-12").kind, "all");
eq("shifts outside the window are not counted", D.crewGap(proj(1, { schedule: [shift("2027-03-04", [open])] }), TODAY, "2027-01-12"), null);

// ── Projects ────────────────────────────────────────────────────────────────
{
  const data = base({
    projects: [
      proj(1, { name: "Services - December", status: "in-progress", category: "Service", startDate: "2026-12-01", endDate: "2026-12-31" }),
      proj(2, { name: "Panther Creek", status: "ended", endDate: "2026-12-22" }),
      proj(3, { name: "Hocketts", status: "ended", endDate: "2026-12-03", companyId: 2 }),
      proj(4, { name: "Orchestra", status: "ended", endDate: "2026-12-15" }),
      proj(5, { name: "Elevator Project", category: "Labor" }),
      proj(6, { name: "Spring Show", startDate: "2027-03-08", endDate: "2027-04-01", category: "Labor" }),
      proj(7, { name: "Manual shift", internal: true, status: "in-progress" }),
      proj(8, { name: "Called off", status: "cancelled" }),
      proj(9, { name: "Done", status: "completed" }),
      proj(10, { name: "No dates", startDate: "", endDate: "" }),
    ],
    invoices: [inv(1, { status: "draft", projectId: 2, projectIds: [2] })],
    quotes: [quote(1, { status: "accepted", projectId: 4, projectIds: [4] })],
  });
  const g = D.projectGroups(data, TODAY);
  eq("in progress leaves out internal shifts", g.inProgress.map((p) => [p.name, p.company, p.dates]), [["Services - December", "Frisco ISD", "Dec 1\u201331"]]);
  eq("ended, most recent first", g.ended.map((p) => [p.name, p.endedLabel]), [["Panther Creek", "ended Dec 22"], ["Orchestra", "ended Dec 15"], ["Hocketts", "ended Dec 3"]]);
  eq("ended with a draft invoice opens it", g.ended[0].billing, { label: "Open draft invoice", to: "invoices/1" });
  eq("ended with an accepted quote bills the quote", g.ended[1].billing, { label: "Bill accepted quote", to: "quotes/1" });
  eq("ended with neither starts an invoice for the project", g.ended[2].billing, { label: "Create invoice", to: "invoices/new?project=3" });
  eq("coming up, soonest first, dated ones only", g.upcoming.map((p) => p.name), ["Elevator Project", "Spring Show"]);
  eq("a job starting within two weeks says it has no crew", g.upcoming[0].crew, { label: "No crew", to: "projects/5/schedule" });
  eq("a job months away is not chased for crew yet", g.upcoming[1].crew, undefined);
}
{
  const many = [];
  for (let i = 1; i <= 12; i++) many.push(proj(i, { startDate: "2027-02-" + String(i).padStart(2, "0") }));
  const g = D.projectGroups(base({ projects: many }), TODAY);
  eq("coming up shows the next eight", [g.upcoming.length, g.upcomingTotal, g.upcoming[7].id], [8, 12, 8]);
}
eq("partly crewed says how many are open",
  D.projectGroups(base({ projects: [proj(1, { schedule: [shift("2027-01-04", [filled, open])] })] }), TODAY).upcoming[0].crew.label, "1 open");

// ── Quotes ──────────────────────────────────────────────────────────────────
const staffDecline = { id: "a1", date: "2026-12-10", type: "status", changes: [{ cat: "Status", detail: "sent \u2192 declined" }] };
const clientDecline = { id: "a2", date: "2026-12-12", type: "client_declined" };
eq("declined by staff", D.declineState(quote(1, { status: "declined", activity: [staffDecline] })), { date: "2026-12-10", dismissed: false });
eq("declined by the client", D.declineState(quote(1, { status: "declined", activity: [clientDecline] })).date, "2026-12-12");
eq("an accept is not a decline", D.declineState(quote(1, { activity: [{ type: "status", changes: [{ cat: "Status", detail: "sent \u2192 accepted" }] }] })).date, "");
{
  const stamp = { id: "act-9", date: TODAY, time: "08:00", user: "Landry" };
  const dismissed = quote(2, { status: "declined", activity: [staffDecline, D.dismissEntry(stamp)] });
  ok("dismissed after the decline", D.declineState(dismissed).dismissed);
  // Reopened, sent again and declined again: the earlier dismissal is spent.
  const again = quote(3, { status: "declined", activity: [staffDecline, D.dismissEntry(stamp), D.reopenEntry(stamp), clientDecline] });
  ok("a later decline shows again", !D.declineState(again).dismissed);
  eq("reopen writes the entry the builder writes", D.reopenEntry(stamp),
    { id: "act-9", date: TODAY, time: "08:00", type: "status", user: "Landry", message: "Quote reopened from declined", changes: [{ cat: "Status", detail: "declined \u2192 draft" }] });
  const g = D.quoteGroups(base({
    projects: [proj(1, { name: "Spring Show" })],
    quotes: [
      quote(1, { projectId: 1, projectIds: [1], sentDate: "2026-10-31", expiryDate: "2026-11-25" }),
      quote(4, Object.assign(line(5000), { customName: "Mover Maintenance", companyId: 2, sentDate: "2026-12-24" })),
      quote(5, { clientType: "contact", companyId: null, clientContactId: 7, status: "declined", activity: [clientDecline] }),
      quote(6, Object.assign(line(3000), { status: "declined", activity: [staffDecline] })),
      dismissed, quote(7, { status: "draft" }), quote(8, { status: "accepted" }),
    ],
  }), TODAY);
  eq("awaiting a reply is sent quotes, largest first", g.awaiting.map((r) => [r.name, r.client, r.total]), [["Mover Maintenance", "Cara Mia Theatre", 5000], ["Spring Show", "Frisco ISD", 1000]]);
  eq("awaiting total", g.awaitingTotal, 6000);
  eq("an expired quote says so", [g.awaiting[1].expired, g.awaiting[1].sentLabel, g.awaiting[1].expiryLabel], [true, "Sent Oct 31", "Expired Nov 25"]);
  eq("a live quote gets its expiry from the sent date", [g.awaiting[0].expired, g.awaiting[0].expiryLabel], [false, "Expires Jan 23"]);
  eq("declined, newest first, without the dismissed one", g.declined.map((r) => [r.id, r.client]), [[5, "Cole Vernon"], [6, "Frisco ISD"]]);
  eq("declined total", g.declinedTotal, 4000);
}

// ── Needs attention ─────────────────────────────────────────────────────────
eq("nothing to say about an empty company", D.attention(base({}), TODAY), []);
{
  const rows = D.attention(base({ qboStatus: { connected: true, needsReconnect: true } }), TODAY);
  eq("QuickBooks needing a reconnect comes first", [rows[0].id, rows[0].action.to], ["qbo-reconnect", "settings"]);
  eq("a healthy or absent connection says nothing", [D.attention(base({ qboStatus: { connected: true } }), TODAY), D.attention(base({ qboStatus: { connected: false } }), TODAY)], [[], []]);
}
{
  const rows = D.attention(base({ projects: [
    proj(1, { name: "Elevator Project", category: "Labor" }),
    proj(2, { name: "Nutcracker", status: "in-progress", startDate: "2026-12-20", endDate: "2027-01-02", schedule: [shift("2026-12-30", [filled, open]), shift("2026-12-20", [open])] }),
    proj(3, { name: "Far off", category: "Labor", startDate: "2027-03-01" }),
    proj(4, { name: "Shift", category: "Labor", internal: true }),
    proj(5, { name: "Running", category: "Labor", status: "in-progress", startDate: "2026-12-20", endDate: "2027-01-02" }),
    proj(6, { name: "Gala", startDate: "2027-01-02", schedule: [shift("2027-01-02", [open, open])] }),
  ], quotes: [1, 2, 3, 5, 6].map((p) => quote(p, { status: "accepted", projectId: p, projectIds: [p] })) }), TODAY);
  eq("crew gaps, soonest first", ids(rows), ["crew-2", "crew-6", "crew-1"]);
  eq("no shifts at all", [find(rows, "crew-1").title, find(rows, "crew-1").sub, find(rows, "crew-1").action], ["Elevator Project has no crew", "Starts Mon, Jan 4 \u00b7 no shifts scheduled", { label: "Open schedule", to: "projects/1/schedule" }]);
  eq("a job under way counts its coming shifts only", [find(rows, "crew-2").title, find(rows, "crew-2").sub], ["Nutcracker has 1 open crew position", "Next open shift Wed, Dec 30 \u00b7 1 of 2 positions unfilled"]);
  eq("every position open is no crew", [find(rows, "crew-6").title, find(rows, "crew-6").sub], ["Gala has no crew", "Starts Sat, Jan 2 \u00b7 2 of 2 positions unfilled"]);
}
{
  const data = base({ invoices: [
    inv(56, Object.assign(line(3882), { dueDate: "2026-12-25" })),
    inv(60, { dueDate: "2026-12-25", status: "paid" }),
    inv(61, { dueDate: "2026-12-25", status: "draft", invoiceDate: "2026-12-27" }),
  ] });
  const rows = D.attention(data, TODAY);
  eq("one overdue invoice names the client", rows.map((r) => [r.id, r.title, r.sub, r.action.to]), [["overdue-56", "Frisco ISD is 4 days overdue", "INV-2026-056 \u00b7 $3,882", "invoices/56"]]);
  const lots = base({ invoices: [1, 2, 3, 4].map((i) => inv(i, { dueDate: "2026-12-2" + i })) });
  eq("many overdue fold into one line", D.attention(lots, TODAY).map((r) => [r.id, r.title, r.sub]), [["overdue", "4 invoices are overdue", "$4,000 together \u00b7 the oldest by 8 days"]]);
}
{
  const p = { configured: true, periods: [{ index: 12, start: "2026-12-14", end: "2026-12-27", label: "x", crewCount: 4, total: 3210.5, unsignedDays: 2 }, { index: 11, start: "2026-11-30", end: "2026-12-13", crewCount: 0, total: 0, unsignedDays: 1 }] };
  eq("payouts waiting after a pay period", D.attention(base({ payouts: p }), TODAY).map((r) => [r.id, r.title, r.sub, r.action.to]), [
    ["payouts-12", "Payouts for Dec 14\u201327 are not in QuickBooks", "4 crew members \u00b7 $3,211 \u00b7 2 days not signed off", "labor/payouts"],
    ["payouts-11", "Pay period Nov 30\u2013Dec 13 has days not signed off", "1 day not signed off", "labor/payouts"]]);
  eq("pay periods not set up: nothing", D.attention(base({ payouts: { configured: false, periods: [] } }), TODAY), []);
}
{
  const rows = D.attention(base({ invoices: [
    inv(22, { qbInvoiceId: "1", qbSyncStatus: "error", qbLastError: "Business Validation Error:   customer is inactive" }),
    inv(71, Object.assign(line(17112), { qbInvoiceId: "2", qbBalance: 8556 })),
    inv(72, { qbInvoiceId: "3", qbBalance: 1000 }),
  ] }), TODAY);
  eq("an invoice that failed to sync", [find(rows, "sync-22").title, find(rows, "sync-22").sub], ["INV-2026-022 did not reach QuickBooks", "Frisco ISD \u00b7 Business Validation Error: customer is inactive"]);
  eq("a QuickBooks payment the app does not have", [find(rows, "qbpay-71").sub, find(rows, "qbpay-72")], ["INV-2026-071 \u00b7 $8,556 paid in QuickBooks", undefined]);
}
{
  const bills = { total: 2998, count: 2, pastDueTotal: 2998, pastDue: [{ vendor: "James Childress", balance: 1500 }, { vendor: "Roki Lucy", balance: 1498 }] };
  eq("bills past due", D.attention(base({ qbo: { connected: true, bills } }), TODAY).map((r) => [r.title, r.sub]), [["2 bills are past due", "$2,998 to James Childress and Roki Lucy"]]);
  eq("no bills past due", D.attention(base({ qbo: { connected: true, bills: { total: 10, pastDueTotal: 0, pastDue: [] } } }), TODAY), []);
}
{
  const rows = D.attention(base({ invoices: [
    inv(22, Object.assign(line(10256), { status: "draft", sentDate: "2026-10-01", invoiceDate: "2026-12-28" })),
    inv(23, { status: "draft", invoiceDate: "2026-12-10" }),
    inv(24, { status: "draft", invoiceDate: "2026-12-10", activity: [{ date: "2026-12-27", type: "saved" }] }),
  ] }), TODAY);
  eq("a recalled draft, and one untouched for a week", rows.map((r) => [r.id, r.sub]), [
    ["draft-22", "INV-2026-022 \u00b7 $10,256 \u00b7 recalled after sending"], ["draft-23", "INV-2026-023 \u00b7 $1,000 \u00b7 last changed Dec 10"]]);
}
{
  const rows = D.attention(base({
    projects: [proj(1, { name: "Gala", status: "in-progress", startDate: "2026-12-01", endDate: "2027-02-01", schedule: [shift("2027-01-20", [declined, declined]), shift("2026-12-02", [declined])] }),
      proj(2, { name: "Over", status: "ended" })],
    crewRequests: [
      { id: 1, projectId: 1, status: "pending", sentAt: "2026-12-22T15:00:00Z" },
      { id: 2, projectId: 1, status: "pending", sentAt: "2026-12-28T15:00:00Z" },
      { id: 3, projectId: 1, status: "accepted", sentAt: "2026-12-01T15:00:00Z" },
      { id: 4, projectId: 1, status: "pending", silent: true, sentAt: "2026-12-01T15:00:00Z" },
      { id: 5, projectId: 2, status: "pending", sentAt: "2026-12-01T15:00:00Z" },
    ],
  }), TODAY);
  eq("declined requests on shifts still to come", [find(rows, "crew-declined").title, find(rows, "crew-declined").sub, find(rows, "crew-declined").action.to], ["2 crew requests were declined", "Gala", "labor/requests"]);
  eq("requests two days without an answer", [find(rows, "crew-quiet").title, find(rows, "crew-quiet").sub], ["1 crew request has no answer yet", "Sent Dec 22"]);
}
{
  const emailed = { type: "email_sent", date: "2026-12-20" };
  const rows = D.attention(base({ quotes: [
    quote(1, { customName: "Old One", sentDate: "2026-10-31", expiryDate: "2026-11-25" }),
    quote(2, { customName: "Old Two", sentDate: "2026-10-31", expiryDate: "2026-11-25" }),
    quote(3, { customName: "Closing", sentDate: "2026-12-05", expiryDate: "2027-01-02", activity: [emailed, { type: "client_viewed" }] }),
    quote(4, { customName: "Unread", sentDate: "2026-12-20", activity: [emailed] }),
    quote(5, { customName: "Handed over", sentDate: "2026-12-20" }),
    quote(6, { customName: "Fresh", sentDate: "2026-12-28", activity: [emailed] }),
  ] }), TODAY);
  eq("quotes: expired, expiring, unopened", rows.map((r) => [r.id, r.title, r.sub]), [
    ["quotes-expired", "2 quotes are past their expiry date", "$2,000 together \u00b7 no answer yet"],
    ["quote-soon-3", "The quote for Closing expires Sat, Jan 2", "Frisco ISD \u00b7 $1,000"],
    ["quote-unopened-4", "The quote for Unread has not been opened", "Frisco ISD \u00b7 Sent Dec 20"]]);
}
{
  const rows = D.attention(base({
    projects: [proj(1, { name: "Bare" }), proj(2, { name: "Agreed" }), proj(3, { name: "Billed" }), proj(4, { name: "Later", startDate: "2027-03-01" }), proj(5, { name: "Undated", startDate: "", endDate: "" })],
    quotes: [quote(1, { status: "accepted", projectId: 2, projectIds: [2] }), quote(2, { projectId: 1, projectIds: [1], sentDate: "2026-12-28" })],
    invoices: [inv(1, { status: "paid", projectId: 9, projectIds: [9, 3] })],
  }), TODAY);
  eq("starting soon with nothing agreed, and no dates", rows.map((r) => [r.id, r.title, r.sub, r.action.to]), [
    ["noquote-1", "Bare has no accepted quote", "Starts Mon, Jan 4", "projects/1"],
    ["nodates-5", "Undated has no dates", "It will not show on the calendar or start on its own", "projects/5"]]);
}
{
  // The order on screen: QuickBooks, crew, overdue, payouts, sync, bills, drafts, quotes.
  const rows = D.attention(base({
    qboStatus: { connected: true, needsReconnect: true },
    qbo: { connected: true, bills: { pastDueTotal: 5, pastDue: [{ vendor: "V", balance: 5 }] } },
    payouts: { configured: true, periods: [{ index: 1, start: "2026-12-14", end: "2026-12-27", crewCount: 1, total: 5 }] },
    projects: [proj(1, { category: "Labor" })],
    quotes: [quote(1, { status: "accepted", projectId: 1, projectIds: [1] }), quote(2, { sentDate: "2026-10-31", expiryDate: "2026-11-25" })],
    invoices: [inv(1, { dueDate: "2026-12-01" }), inv(2, { status: "draft", invoiceDate: "2026-12-01" }), inv(3, { qbSyncStatus: "error" })],
  }), TODAY);
  eq("order", ids(rows), ["qbo-reconnect", "crew-1", "overdue-1", "payouts-1", "sync-3", "bills", "draft-2", "quote-expired-2"]);
  ok("every row can be drawn", rows.every((r) => r.icon && r.tone && r.title && r.action && r.action.label && r.action.to && !("sort" in r)));
}

// ── Profit & loss ───────────────────────────────────────────────────────────
const m = (month, income, cogs, expenses, net) => ({ month, income, cogs, gross: income - cogs, expenses, other: net - (income - cogs - expenses), net });
const QBO = {
  connected: true, asOf: "2026-12-28",
  months: [m("2026-01", 17891, 5449, 13582, -1041), m("2026-02", 12938, 19535, 16941, -23650), m("2026-03", 29079, 4579, 32576, -8252),
    m("2026-04", 50793, 37719, 18961, -9070), m("2026-05", 89254, 14608, 25986, 47962), m("2026-06", 44081, 15911, 14725, 13473),
    m("2026-07", 38412, 10461, 21436, 6556), m("2026-08", 29605, 5960, 20162, 3373), m("2026-09", 28414, 10946, 29747, -21093),
    m("2026-10", 35098, 38107, 15250, -22662), m("2026-11", 90399, 17357, 13618, 59212), m("2026-12", 90737, 41754, 13058, 33380)],
  priorYears: [
    { year: 2024, asOf: "2024-12-31", months: [m("2024-06", 89034, 39900, 49900, -3766), m("2024-12", 60966, 100, 100, 56066)] },
    // Whole months: December 2025 ended on year-end entries (depreciation,
    // officers' pay) dated after the 28th.
    { year: 2025, asOf: "2025-12-31", months: [m("2025-01", 164434, 30264, 103645, 30525), m("2025-10", 30000, 10000, 12000, 8000), m("2025-11", 58730, 16187, 15310, 25481), m("2025-12", 44193, 33180, 13034, 480)] },
  ],
  incomeByType: [{ name: "Service", amount: 147491 }, { name: "Production", amount: 276677 }, { name: "Discounts given", amount: -14190 }, { name: "Unused", amount: 0 }],
  incomeTotal: 556701,
  topClients: [{ name: "B", amount: 5 }, { name: "A", amount: 9 }, { name: "Refunded", amount: -3 }].concat([1, 2, 3, 4, 5, 6, 7].map((i) => ({ name: "C" + i, amount: 1 }))),
};
{
  // Only the current period is "so far": the column beside it is the whole
  // same period of last year, named as such.
  const mo = D.plPeriod(QBO, "month");
  eq("month to date against the whole month last year", [mo.head, mo.prevYear, mo.prevHead, mo.rows.income, mo.rows.net],
    ["Dec 1\u201328, 2026", 2025, "Dec 2025", { cur: 90737, prev: 44193, change: 46544, pct: "+105%" }, { cur: 33380, prev: 480, change: 32900, pct: "+6854%" }]);
  eq("the rows add up", [mo.rows.direct.cur, mo.rows.gross.cur, mo.rows.overhead.cur, mo.rows.other.cur], [41754, 48983, 13058, -2545]);
  const q = D.plPeriod(QBO, "quarter");
  eq("quarter to date against the whole quarter", [q.head, q.prevHead, q.from, q.rows.income.cur, q.rows.income.prev, q.rows.net.cur], ["Oct 1\u2013Dec 28, 2026", "Oct\u2013Dec 2025", 9, 216234, 132923, 69930]);
  const y = D.plPeriod(QBO, "year");
  eq("year to date against the whole of last year", [y.head, y.prevHead, y.rows.income.cur, y.rows.income.prev, y.rows.net.cur, y.rows.net.prev, y.rows.net.pct],
    ["Jan 1\u2013Dec 28, 2026", "2025", 556701, 297357, 78188, 64486, "+21%"]);
  // Mid-period, the earlier column is still the complete period.
  const mid = Object.assign({}, QBO, { asOf: "2026-10-09", months: QBO.months.slice(0, 10) });
  eq("nine days into October against all of October and all of the quarter",
    [D.plPeriod(mid, "month").head, D.plPeriod(mid, "month").prevHead, D.plPeriod(mid, "month").rows.income.prev, D.plPeriod(mid, "quarter").head, D.plPeriod(mid, "quarter").prevHead, D.plPeriod(mid, "quarter").rows.income.prev, D.plPeriod(mid, "year").rows.net.prev],
    ["Oct 1\u20139, 2026", "Oct 2025", 30000, "Oct 1\u20139, 2026", "Oct\u2013Dec 2025", 132923, 64486]);
  const older = Object.assign({}, QBO, { priorYears: QBO.priorYears.map((p) => ({ year: p.year, fullMonths: p.months, months: [] })) });
  eq("an older server's whole-year list is read the same", [D.plPeriod(older, "month").rows.net.prev, D.plPeriod(older, "year").rows.net.prev], [480, 64486]);
  eq("no earlier year: nothing to compare", [D.plPeriod(Object.assign({}, QBO, { priorYears: [] }), "month").rows.income, D.plPeriod(Object.assign({}, QBO, { priorYears: [] }), "month").prevYear],
    [{ cur: 90737, prev: null, change: null, pct: "" }, null]);
  eq("no figures: no table", [D.plPeriod({ connected: false }, "month"), D.plPeriod(null, "month")], [null, null]);
  const jan1 = { asOf: "2027-01-01", months: [m("2027-01", 0, 0, 0, 0)], priorYears: [{ year: 2026, asOf: "2026-12-31", months: [m("2026-01", 70, 0, 0, 30), m("2026-12", 50, 0, 0, 20)] }] };
  eq("January 1 is one day, not a span, against all of last January", [D.plPeriod(jan1, "month").head, D.plPeriod(jan1, "month").prevHead, D.plPeriod(jan1, "month").rows.income.prev, D.plPeriod(jan1, "quarter").prevHead, D.plPeriod(jan1, "year").prevHead, D.plPeriod(jan1, "year").rows.net.prev, D.plChart(jan1, "year").months[0].tableLabel],
    ["Jan 1, 2027", "Jan 2026", 70, "Jan\u2013Mar 2026", "2026", 50, "Jan 1"]);
  const feb = D.plPeriod({ asOf: "2026-02-10", months: QBO.months.slice(0, 2), priorYears: [] }, "quarter");
  eq("a quarter starts on its first month", [feb.head, feb.from, feb.to], ["Jan 1\u2013Feb 10, 2026", 0, 1]);
}
{
  const hl = D.headline(QBO);
  eq("income this month against the whole month of each earlier year, newest first", [hl.income.value, hl.income.change.text, hl.income.change.up, hl.income.years],
    [90737, "105%", true, [{ year: 2025, label: "Dec 2025", value: 44193 }, { year: 2024, label: "Dec 2024", value: 60966 }]]);
  eq("net profit this year against whole years", [hl.net.value, hl.net.change.text, hl.net.change.up, hl.net.years], [78188, "21%", true, [{ year: 2025, label: "2025", value: 64486 }, { year: 2024, label: "2024", value: 52300 }]]);
  eq("the card and the table agree", [hl.net.years[0].value, hl.income.years[0].value], [D.plPeriod(QBO, "year").rows.net.prev, D.plPeriod(QBO, "month").rows.income.prev]);
  const early = D.headline(Object.assign({}, QBO, { asOf: "2026-10-09", months: QBO.months.slice(0, 10) }));
  eq("early in a month the earlier years are still whole months", [early.income.years.map((y) => [y.label, y.value]), early.net.years[0].label], [[["Oct 2025", 30000], ["Oct 2024", 0]], "2025"]);
  // The books start in June 2024: a month before that is left out, not shown as $0.
  const may = D.headline(Object.assign({}, QBO, { asOf: "2026-05-20", months: QBO.months.slice(0, 5) }));
  eq("a month before the books begin has no line", [may.income.years.map((y) => y.label), may.net.years.map((y) => y.label)], [["May 2025"], ["2025", "2024"]]);
  const first = { asOf: "2025-03-10", months: [m("2025-03", 500, 0, 0, 500)], priorYears: [QBO.priorYears[0]] };
  eq("nothing to compare with before the books begin", [D.plPeriod(first, "month").prevYear, D.plPeriod(first, "quarter").prevYear, D.plPeriod(first, "year").prevHead, D.headline(first).income.change], [null, null, "2024", null]);
  eq("no figures: no headline", D.headline({}), null);
}
{
  eq("niceStep", [D.niceStep(90737), D.niceStep(100000), D.niceStep(100001), D.niceStep(4200), D.niceStep(0)], [25000, 25000, 50000, 2000, 1]);
  eq("axisLabel", [D.axisLabel(0), D.axisLabel(25000), D.axisLabel(-25000), D.axisLabel(2500), D.axisLabel(1500000), D.axisLabel(500)], ["0", "25K", "\u221225K", "2.5K", "1.5M", "500"]);
  const c = D.plChart(QBO, "month");
  eq("the chart's axes", [c.year, c.max, c.ticks, c.netUp, c.netDown, c.netTicks], [2026, 100000, [0, 25000, 50000, 75000, 100000], 62500, 25000, [0, 50000, -25000]]);
  eq("twelve columns, the period's lit", [c.months.length, c.months.filter((x) => x.lit).map((x) => x.label)], [12, ["Dec"]]);
  eq("a month's figures", [c.months[1].income, c.months[1].costs, c.months[1].direct, c.months[1].overhead, c.months[1].net, c.months[1].title], [12938, 36476, 19535, 16941, -23650, "February 2026"]);
  eq("the month in progress says how far it runs", [c.months[11].title, c.months[11].tableLabel, c.months[10].tableLabel], ["December 2026, to the 28th", "Dec 1\u201328", "Nov"]);
  eq("quarter lights three", D.plChart(QBO, "quarter").months.filter((x) => x.lit).map((x) => x.label), ["Oct", "Nov", "Dec"]);
  const early = D.plChart({ asOf: "2026-02-10", months: QBO.months.slice(0, 2), priorYears: [] }, "year");
  eq("months not reached yet are empty", [early.months[1].has, early.months[2].has, early.months[2].income], [true, false, 0]);
  eq("a year with no loss has no room below zero", D.plChart({ asOf: "2026-01-10", months: [m("2026-01", 4000, 100, 100, 3800)], priorYears: [] }, "year").netDown, 0);
}
{
  const t = D.incomeByType(QBO);
  eq("income by type: bars largest first, discounts as lines", [t.bars.map((b) => b.name), t.less.map((b) => b.name), t.max, t.total], [["Production", "Service"], ["Discounts given"], 276677, 556701]);
  const c = D.topClients(QBO);
  eq("top clients: seven, largest first, no refunds", [c.bars.length, c.bars[0].name, c.bars[1].name, c.max], [7, "A", "B", 9]);
  eq("no figures: empty lists", [D.incomeByType(null).bars, D.topClients({}).bars], [[], []]);
}

console.log(`${pass} passed, ${fail} failed`);
if (fail) { fails.forEach((f) => console.log("  FAIL " + f)); process.exit(1); }
