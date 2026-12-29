#!/usr/bin/env node
// Calendar model — components/calendar-model.js, the arithmetic under the
// Calendar screen: month weeks, project bars and their lanes, what is on a
// day, colours, labels. Pure Node, zero deps.
//   Run:  node tests/test_calendar_model.js
"use strict";
// The model must read a bare ISO date as the day it names wherever the device
// is; run it somewhere west of UTC, where Date.parse("2026-12-01") is Nov 30.
process.env.TZ = "America/Chicago";
global.window = global;
require("../components/calendar-model.js");
const C = window.LTP_CAL;

let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) { if (c) pass++; else { fail++; fails.push(n + (d ? "  [" + d + "]" : "")); } }
function eq(n, a, b) { ok(n, JSON.stringify(a) === JSON.stringify(b), "got " + JSON.stringify(a) + " want " + JSON.stringify(b)); }

// ── Dates ────────────────────────────────────────────────────────────────────
eq("addDays crosses a year", C.addDays("2026-12-31", 1), "2027-01-01");
eq("addDays backwards over a leap day", C.addDays("2028-03-01", -1), "2028-02-29");
eq("addDays over the spring DST change", C.addDays("2027-03-13", 1), "2027-03-14");
eq("addDays over the autumn DST change", C.addDays("2026-10-31", 2), "2026-11-02");
eq("addMonths clamps the 31st", C.addMonths("2027-01-31", 1), "2027-02-28");
eq("addMonths backwards over a year", C.addMonths("2027-01-15", -1), "2026-12-15");
eq("diffDays", C.diffDays("2026-12-27", "2027-01-02"), 6);
eq("dow of a Tuesday", C.dow("2026-12-29"), 2);
eq("weekStart is the Sunday", C.weekStart("2026-12-29"), "2026-12-27");
eq("weekStart of a Sunday is itself", C.weekStart("2026-12-27"), "2026-12-27");
ok("isISO accepts a date", C.isISO("2026-12-29"));
ok("isISO rejects Feb 30", !C.isISO("2026-02-30"));
ok("isISO rejects junk", !C.isISO("day") && !C.isISO("") && !C.isISO(null) && !C.isISO("2026-1-5"));

const dec = C.monthWeeks("2026-12-29");
eq("December 2026 is five whole weeks", dec.map((w) => w[0] + ".." + w[6]),
  ["2026-11-29..2026-12-05", "2026-12-06..2026-12-12", "2026-12-13..2026-12-19", "2026-12-20..2026-12-26", "2026-12-27..2027-01-02"]);
eq("February 2026 starts on a Sunday: four weeks", C.monthWeeks("2026-02-10").length, 4);
eq("August 2026 needs six", C.monthWeeks("2026-08-01").length, 6);
ok("every week has seven days", dec.every((w) => w.length === 7));

// ── Spans ────────────────────────────────────────────────────────────────────
eq("span", C.projectSpan({ startDate: "2026-12-01", endDate: "2026-12-31" }), { start: "2026-12-01", end: "2026-12-31" });
eq("only a start is one day", C.projectSpan({ startDate: "2026-12-05", endDate: "" }), { start: "2026-12-05", end: "2026-12-05" });
eq("only an end is one day", C.projectSpan({ startDate: null, endDate: "2026-12-05" }), { start: "2026-12-05", end: "2026-12-05" });
eq("a reversed pair is read the right way round", C.projectSpan({ startDate: "2026-12-09", endDate: "2026-12-02" }), { start: "2026-12-02", end: "2026-12-09" });
eq("no dates, no span", C.projectSpan({ startDate: null, endDate: null }), null);

// ── A month shaped like the real one ─────────────────────────────────────────
function shift(id, date, time, endTime, title, extra) {
  return Object.assign({ id, date, endDate: date, time, endTime, title, showOnCalendar: true, positions: [] }, extra || {});
}
const projects = [
  { id: 13, name: "Panther Creek", startDate: "2026-10-16", endDate: "2026-12-22", status: "in-progress",
    schedule: [shift("a", "2026-12-18", "10:00", "20:00", "Strike")], meetings: [] },
  { id: 79, name: "Allen PAC", startDate: "2026-12-01", endDate: "2026-12-31", status: "completed",
    schedule: [shift("b", "2026-12-16", "12:00", "22:00", "Load In"), shift("hid", "2026-12-16", "08:00", "09:00", "Not on the calendar", { showOnCalendar: false })], meetings: [] },
  { id: 74, name: "SCD", startDate: "2026-12-13", endDate: "2026-12-14", status: "completed",
    schedule: [shift("c", "2026-12-14", "21:00", "00:00", "Load-Out"), shift("d", "2026-12-14", "12:00", "00:00", "Show"), shift("e", "2026-12-13", "", "", "")],
    meetings: [{ id: 1, title: "Walkthrough", date: "2026-12-14", time: "09:00" }] },
  { id: 86, name: "Hockaday", startDate: "2026-12-14", endDate: "2026-12-15", status: "completed", schedule: [], meetings: [] },
  { id: 36, name: "Mover", startDate: "2026-12-16", endDate: "2026-12-16", status: "completed", schedule: [], meetings: [] },
  { id: 81, name: "Warehouse day", startDate: "2026-12-13", endDate: "2026-12-13", internal: true,
    schedule: [shift("w", "2026-12-13", "08:00", "18:00", "LED Repair")], meetings: [] },
  { id: 71, name: "No dates yet", startDate: null, endDate: null, status: "upcoming",
    schedule: [shift("f", "2026-12-15", "07:00", "08:00", "Site visit")] },
];
const w3 = C.weekOf("2026-12-13");
let m = C.build(projects, w3[0], w3[6]);
eq("spans: earliest start first, internal left out, undated left out", m.spans.map((s) => s.project.id), [13, 79, 74, 86, 36]);
eq("a day's events are in time order, untimed first", (m.byDay["2026-12-14"] || []).map((e) => e.id), ["m1", "sd", "sc"]);
eq("an untitled row still has a label", m.byDay["2026-12-13"][0].title, "Untitled");
ok("internal shifts are not on this calendar", !(m.byDay["2026-12-13"] || []).some((e) => e.title === "LED Repair"));
ok("a row not flagged for the calendar is left out", !(m.byDay["2026-12-16"] || []).some((e) => e.id === "shid"));
eq("an undated project's dated call still shows", (m.byDay["2026-12-15"] || []).map((e) => e.title), ["Site visit"]);
ok("a project with no schedule key does not throw", C.projectEvents({ id: 1 }).length === 0);

let L = C.weekLanes(w3, m.spans);
eq("jobs running straight through the week are listed, not barred", L.through.map((s) => s.project.id), [13, 79]);
eq("the rest get bars", L.segs.map((s) => [s.project.id, s.lane, s.col, s.len]), [[74, 0, 0, 2], [86, 1, 1, 2], [36, 0, 3, 1]]);
eq("two lanes hold three short jobs", L.lanes, 2);
ok("a job inside the week has both its real ends", L.segs.every((s) => s.startsHere && s.endsHere));

const w4 = C.weekOf("2026-12-20");
L = C.weekLanes(w4, C.build(projects, w4[0], w4[6]).spans);
eq("the week a long job ends it is a bar again", L.segs.map((s) => [s.project.id, s.col, s.len, s.startsHere, s.endsHere]), [[13, 0, 3, false, true]]);
eq("and the one still running stays on the line", L.through.map((s) => s.project.id), [79]);
const w1 = C.weekOf("2026-12-01");
L = C.weekLanes(w1, C.build(projects, w1[0], w1[6]).spans);
eq("the week it starts, too", L.segs.map((s) => [s.project.id, s.col, s.len, s.startsHere, s.endsHere]), [[79, 2, 5, true, false]]);
// A job that fills the week exactly (starts Sunday, ends Saturday) is a bar: both ends are in view.
L = C.weekLanes(w3, [{ project: { id: 1 }, start: w3[0], end: w3[6] }]);
eq("a job that is exactly the week is a bar", [L.segs.length, L.through.length], [1, 0]);

// Filters
m = C.build(projects, w3[0], w3[6], { hidden: { 74: true } });
ok("a hidden project loses its bar and its events", !m.spans.some((s) => s.project.id === 74) && !m.byDay["2026-12-14"]);
m = C.build(projects, w3[0], w3[6], { layers: { projects: false } });
ok("projects layer off: no bars, events stay", m.spans.length === 0 && m.byDay["2026-12-14"].length === 3);
m = C.build(projects, w3[0], w3[6], { layers: { schedule: false } });
eq("schedule layer off: meetings stay", m.byDay["2026-12-14"].map((e) => e.kind), ["meeting"]);
m = C.build(projects, w3[0], w3[6], { layers: { meetings: false } });
ok("meetings layer off", m.byDay["2026-12-14"].every((e) => e.kind === "shift"));

// A row that runs over several days appears on each, clipped to the window.
const tour = [{ id: 5, name: "Tour", startDate: "2026-12-10", endDate: "2026-12-20",
  schedule: [shift("t", "2026-12-12", "08:00", "17:00", "Load", { endDate: "2026-12-14" })] }];
m = C.build(tour, "2026-12-13", "2026-12-19");
eq("multi-day row: clipped to the window", Object.keys(m.byDay).sort(), ["2026-12-13", "2026-12-14"]);
eq("multi-day row: parts", [m.byDay["2026-12-13"][0].part, m.byDay["2026-12-14"][0].part], ["middle", "last"]);
eq("multi-day row: last day shows when it ends", C.eventTime(m.byDay["2026-12-14"][0], false), "Until 5:00 PM");
eq("activeOn", C.activeOn(C.build(projects, w3[0], w3[6]).spans, "2026-12-14").map((s) => s.project.id), [13, 79, 74, 86]);

// ── Crew ─────────────────────────────────────────────────────────────────────
eq("crew counts leave cancelled positions out",
  C.crewSummary({ positions: [{ crewId: 1, status: "confirmed" }, { crewId: 2, status: "accepted" }, { crewId: null, status: "open" },
                              { crewId: 3, status: "declined" }, { crewId: 4, status: "cancelled" }] }),
  { total: 4, confirmed: 1, unfilled: 2 });
eq("no positions", C.crewSummary({}), { total: 0, confirmed: 0, unfilled: 0 });

// ── Colours ──────────────────────────────────────────────────────────────────
const colors = C.assignColors(projects);
ok("every calendar project has a colour", [13, 79, 74, 86, 36, 71].every((id) => C.PALETTE.includes(colors[id])));
ok("internal projects get none", !(81 in colors));
// ids 1 and 13 share a home hue (12 hues); overlapping, they must not share a colour.
const clash = C.assignColors([{ id: 1, startDate: "2026-12-01", endDate: "2026-12-10" }, { id: 13, startDate: "2026-12-05", endDate: "2026-12-20" }]);
ok("overlapping projects never share a colour", clash[1] !== clash[13]);
const apart = C.assignColors([{ id: 1, startDate: "2026-11-01", endDate: "2026-11-10" }, { id: 13, startDate: "2026-12-05", endDate: "2026-12-20" }]);
ok("projects apart in time keep their home hue", apart[1] === apart[13]);
eq("colours do not depend on list order", C.assignColors(projects.slice().reverse()), colors);
const crowd = []; for (let i = 0; i < 30; i++) crowd.push({ id: i, startDate: "2026-12-01", endDate: "2026-12-31" });
ok("more jobs than hues still all get one", Object.keys(C.assignColors(crowd)).length === 30);

// ── Labels ───────────────────────────────────────────────────────────────────
eq("shortTime", ["16:00", "17:30", "00:00", "12:00", "08:05", "", "tbd"].map(C.shortTime), ["4p", "5:30p", "12a", "12p", "8:05a", "", ""]);
eq("timeRange in one half of the day", C.timeRange("16:00", "21:00"), "4:00 \u2013 9:00 PM");
eq("timeRange across noon", C.timeRange("11:00", "18:00"), "11:00 AM \u2013 6:00 PM");
eq("timeRange to midnight spells both out", C.timeRange("11:00", "00:00"), "11:00 AM \u2013 12:00 AM");
eq("timeRange overnight spells both out", C.timeRange("21:00", "20:00"), "9:00 PM \u2013 8:00 PM");
eq("timeRange with one end", [C.timeRange("09:00", ""), C.timeRange("", "17:00"), C.timeRange("", "")], ["9:00 AM", "5:00 PM", ""]);
eq("monthTitle", C.monthTitle("2026-12-29"), "December 2026");
eq("weekTitle in one month", C.weekTitle(C.weekOf("2026-12-15")), "Dec 13 \u2013 19, 2026");
eq("weekTitle across months", C.weekTitle(C.weekOf("2026-12-01")), "Nov 29 \u2013 Dec 5, 2026");
eq("weekTitle across years", C.weekTitle(C.weekOf("2026-12-29")), "Dec 27, 2026 \u2013 Jan 2, 2027");
eq("spanLabel", [C.spanLabel("2026-12-01", "2026-12-31", 2026), C.spanLabel("2026-11-21", "2026-12-07", 2026), C.spanLabel("2026-12-16", "2026-12-16", 2026),
                 C.spanLabel("2026-12-28", "2027-01-03", 2026), C.spanLabel("2026-10-16", "2026-12-22", 2027)],
  ["Dec 1 \u2013 31", "Nov 21 \u2013 Dec 7", "Dec 16", "Dec 28, 2026 \u2013 Jan 3, 2027", "Oct 16 \u2013 Dec 22, 2026"]);

console.log(`${pass} passed, ${fail} failed`);
if (fail) { fails.forEach((f) => console.log("  FAIL " + f)); process.exit(1); }
