// LTP_todayISO is the LOCAL calendar date. History entries pair it with the
// local clock time (toTimeString), so a UTC date stamped anything done after
// 6 PM Central with tomorrow's date beside tonight's time.
process.env.TZ = "America/Chicago";
global.window = global;
require("../components/domain-util.js");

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
eq("evening in Chicago is still the 3rd", window.LTP_todayISO(), "2026-12-03");
eq("and pairs with the local time", new Date().toTimeString().substring(0, 5), "20:18");
at("2026-12-04T15:00:00Z");   // 9 AM Dec 4 in Chicago
eq("morning reads the same day", window.LTP_todayISO(), "2026-12-04");
at("2027-01-01T05:59:00Z");   // 11:59 PM Dec 31 in Chicago
eq("year end stays in the old year", window.LTP_todayISO(), "2026-12-31");
global.Date = RealDate;

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log("\nall passed");
