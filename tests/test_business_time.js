// Every date and time of day the app stamps or decides is Central, whatever
// zone the device is in. The checks run on a device in Tokyo, where both the
// local day and the UTC day differ from the business's for much of the day.
process.env.TZ = "Asia/Tokyo";
const { loadDomain } = require("./_load_domain.js");
const w = loadDomain();

let failed = 0;
function eq(label, got, want) {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${label}${ok ? "" : `  (got ${got}, want ${want})`}`);
}

const RealDate = Date;
function at(iso) {
  global.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [iso])); }
    static now() { return new RealDate(iso).getTime(); }
  };
}

at("2026-12-04T02:18:00Z");   // 8:18 PM Dec 3 in Chicago
eq("evening in Chicago is still the 3rd", w.LTP_todayISO(), "2026-12-03");
eq("and pairs with the Central time", w.LTP_nowTime(), "20:18");
eq("the calendar's today is the 3rd", w.LTP_todayDate().getDate(), 3);
eq("a new invoice is dated the 3rd", w.LTP_newInvoiceDraft().invoiceDate, "2026-12-03");
eq("and due 30 days after that", w.LTP_newInvoiceDraft().dueDate, "2027-01-02");
at("2027-01-01T05:59:00Z");   // 11:59 PM Dec 31 in Chicago
eq("year end stays in the old year", w.LTP_todayISO(), "2026-12-31");
at("2026-12-04T06:00:00Z");   // midnight in Chicago
eq("midnight reads 00:00, not 24:00", w.LTP_nowTime(), "00:00");
at("2026-07-02T04:30:00Z");   // 11:30 PM Jul 1 in Chicago (daylight time)
eq("summer evening", w.LTP_todayISO() + " " + w.LTP_nowTime(), "2026-07-01 23:30");
global.Date = RealDate;

eq("a stored timestamp reads in Central", JSON.stringify(w.LTP_businessTime("2026-12-24T05:13:09+00:00")),
  JSON.stringify({ date: "2026-12-23", time: "23:13", seconds: "09" }));
eq("an unreadable timestamp is null", w.LTP_businessTime("nope"), null);

// Counting days never slips across a daylight saving change, in any zone.
for (const tz of ["America/Chicago", "Asia/Tokyo", "UTC"]) {
  process.env.TZ = tz;
  let wrong = 0;
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2028, 0, 1); t += 86400000) {
    const from = new Date(t).toISOString().slice(0, 10), want = new Date(t + 30 * 86400000).toISOString().slice(0, 10);
    if (w.LTP_isoAddDays(from, 30) !== want) wrong++;
    if (w.LTP_quoteExpiry({ sentDate: from }, "", 30) !== want) wrong++;
  }
  eq("30 days on, every day of 2027, " + tz, wrong, 0);
}
eq("no date, no answer", w.LTP_isoAddDays("", 30), "");

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log("\nall passed");
