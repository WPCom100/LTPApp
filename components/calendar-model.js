// Calendar model — the pure half of the Calendar screen.
//
// Everything here is arithmetic on ISO date strings and project rows: which
// weeks a month covers, which lane a project's bar sits in, what is on a given
// day. No React, no DOM, no theme — so tests/test_calendar_model.js can drive it
// under Node, and modules/calendar-grid.js is left with nothing but drawing.
//
// Dates are "YYYY-MM-DD" strings end to end and are compared AS strings. They
// are only ever turned into a Date through local year/month/day parts (never
// Date.parse, never toISOString), so a bare "2026-12-29" stays the calendar
// day it names in every time zone.
(function() {
  function pad2(n) { return String(n).padStart(2, "0"); }
  var ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
  function isISO(s) { return typeof s === "string" && ISO_RE.test(s) && fromParts(parts(s).y, parts(s).m, parts(s).d) === s; }
  function parts(iso) { return { y: +iso.slice(0, 4), m: +iso.slice(5, 7) - 1, d: +iso.slice(8, 10) }; }
  // Normalises overflow the way Date does: (2026, 11, 32) → 2027-01-01.
  function fromParts(y, m, d) {
    var dt = new Date(y, m, d, 12);
    return dt.getFullYear() + "-" + pad2(dt.getMonth() + 1) + "-" + pad2(dt.getDate());
  }
  function addDays(iso, n) { var p = parts(iso); return fromParts(p.y, p.m, p.d + n); }
  function addMonths(iso, n) {
    var p = parts(iso);
    var last = new Date(p.y, p.m + n + 1, 0, 12).getDate();   // clamp Jan 31 → Feb 28
    return fromParts(p.y, p.m + n, Math.min(p.d, last));
  }
  function dow(iso) { var p = parts(iso); return new Date(p.y, p.m, p.d, 12).getDay(); }
  function diffDays(a, b) {
    var pa = parts(a), pb = parts(b);
    return Math.round((Date.UTC(pb.y, pb.m, pb.d) - Date.UTC(pa.y, pa.m, pa.d)) / 86400000);
  }
  // The app's own "today" (domain-util.js) when it is loaded, so the calendar
  // marks the same day as the rest of the app whatever rule that follows.
  function today() {
    var app = typeof window.LTP_todayISO === "function" ? window.LTP_todayISO() : "";
    if (isISO(app)) return app;
    var d = new Date(); return fromParts(d.getFullYear(), d.getMonth(), d.getDate());
  }
  // The Sunday on or before `iso`. Weeks run Sunday → Saturday, as the old
  // calendar's did.
  function weekStart(iso) { return addDays(iso, -dow(iso)); }
  function weekOf(iso) { var s = weekStart(iso), out = []; for (var i = 0; i < 7; i++) out.push(addDays(s, i)); return out; }
  // Whole weeks covering the month `iso` falls in: 4–6 rows of 7 dates, with
  // the neighbouring months' days filling the first and last rows.
  function monthWeeks(iso) {
    var p = parts(iso);
    var first = fromParts(p.y, p.m, 1), last = fromParts(p.y, p.m + 1, 0);
    var weeks = [], s = weekStart(first);
    while (s <= last) { weeks.push(weekOf(s)); s = addDays(s, 7); }
    return weeks;
  }
  function sameMonth(a, b) { return a.slice(0, 7) === b.slice(0, 7); }

  // ── Projects ──────────────────────────────────────────────────────────────
  // The dates a project's bar covers, or null when it has none. One date alone
  // is a one-day span; a reversed pair is read the right way round rather than
  // dropped (a bar that silently vanishes is worse than one drawn generously).
  function projectSpan(p) {
    var a = isISO(p.startDate) ? p.startDate : null, b = isISO(p.endDate) ? p.endDate : null;
    if (!a && !b) return null;
    if (!a) a = b; if (!b) b = a;
    return a <= b ? { start: a, end: b } : { start: b, end: a };
  }
  // Internal projects are manual one-off shifts (warehouse days) — they belong
  // to the Labor calendar, not this one.
  function calendarProjects(projects) {
    return (projects || []).filter(function(p) { return p && !p.internal; });
  }

  // A stable colour per project, so a bar, its event chips and its row in the
  // filter all read as one thing. Each project has a "home" hue from its id;
  // when a project that overlaps it in time already holds that hue, it takes
  // the next free one — so two jobs on screen together are never the same
  // colour unless there are more of them than hues.
  var PALETTE = ["#6FA8F5", "#5FD08A", "#F5B83D", "#C792EA", "#4FD1C5", "#F27BA7",
                 "#A3D65C", "#8E9BFF", "#FF9B71", "#56C2E6", "#E0C95A", "#D99BE0"];
  function assignColors(projects) {
    var list = calendarProjects(projects).map(function(p) { return { p: p, span: projectSpan(p) }; });
    list.sort(function(a, b) {
      var sa = a.span ? a.span.start : "9999", sb = b.span ? b.span.start : "9999";
      if (sa !== sb) return sa < sb ? -1 : 1;
      return (a.p.id > b.p.id) - (a.p.id < b.p.id);
    });
    var out = {}, placed = [];
    list.forEach(function(row) {
      var n = PALETTE.length, home = ((Number(row.p.id) || 0) % n + n) % n, taken = {};
      if (row.span) placed.forEach(function(o) {
        if (o.span.start <= row.span.end && o.span.end >= row.span.start) taken[o.color] = 1;
      });
      var pick = home;
      for (var i = 0; i < n; i++) { if (!taken[(home + i) % n]) { pick = (home + i) % n; break; } }
      out[row.p.id] = PALETTE[pick];
      if (row.span) placed.push({ span: row.span, color: pick });
    });
    return out;
  }

  // ── Events ────────────────────────────────────────────────────────────────
  // Who is on a shift, for the "3 of 4 confirmed" line. A cancelled position
  // fills no slot, so it is left out of both numbers (as the Labor calendar does).
  function crewSummary(shift) {
    var total = 0, confirmed = 0, unfilled = 0;
    (shift.positions || []).forEach(function(pos) {
      if (!pos || pos.status === "cancelled") return;
      total++;
      if (pos.status === "confirmed") confirmed++;
      if (!pos.crewId || pos.status === "open" || pos.status === "declined") unfilled++;
    });
    return { total: total, confirmed: confirmed, unfilled: unfilled };
  }

  // Everything dated on a project, flattened: schedule rows flagged "show on
  // calendar" (kind "shift") and meetings (kind "meeting"). A row that runs
  // past midnight into later days carries its endDate so byDay can repeat it.
  function projectEvents(p) {
    var out = [];
    (p.schedule || []).forEach(function(s) {
      if (!s || !s.showOnCalendar || !isISO(s.date)) return;
      out.push({ kind: "shift", id: "s" + s.id, date: s.date,
                 endDate: isISO(s.endDate) && s.endDate > s.date ? s.endDate : s.date,
                 time: s.time || "", endTime: s.endTime || "", title: (s.title || "").trim() || "Untitled",
                 project: p, crew: crewSummary(s) });
    });
    (p.meetings || []).forEach(function(m) {
      if (!m || !isISO(m.date)) return;
      out.push({ kind: "meeting", id: "m" + m.id, date: m.date, endDate: m.date,
                 time: m.time || "", endTime: "", title: (m.title || "").trim() || "Meeting",
                 project: p, crew: null });
    });
    return out;
  }

  // The calendar's whole picture for a window of dates:
  //   byDay[iso]  events on that day, earliest first (untimed ones lead)
  //   spans       [{ project, start, end }] for every project touching the window
  // opts.hidden   { [projectId]: true } — projects switched off in the filter
  // opts.layers   { projects, schedule, meetings } — any false drops that layer
  //
  // An event is shown on the day it is dated whether or not the project's own
  // dates cover it: a truck unload the day after closing night is still work
  // someone has to turn up for.
  function build(projects, from, to, opts) {
    opts = opts || {};
    var hidden = opts.hidden || {}, layers = opts.layers || {};
    var byDay = {}, spans = [];
    calendarProjects(projects).forEach(function(p) {
      if (hidden[p.id]) return;
      var span = projectSpan(p);
      if (layers.projects !== false && span && span.start <= to && span.end >= from) {
        spans.push({ project: p, start: span.start, end: span.end });
      }
      projectEvents(p).forEach(function(ev) {
        if (ev.kind === "shift" && layers.schedule === false) return;
        if (ev.kind === "meeting" && layers.meetings === false) return;
        if (ev.endDate < from || ev.date > to) return;
        var d = ev.date < from ? from : ev.date, stop = ev.endDate > to ? to : ev.endDate;
        for (; d <= stop; d = addDays(d, 1)) {
          // part: where this day falls in a multi-day row — the drawing code
          // shows the start time on the first day and the end time on the last.
          var part = ev.date === ev.endDate ? "only" : d === ev.date ? "first" : d === ev.endDate ? "last" : "middle";
          (byDay[d] = byDay[d] || []).push(Object.assign({}, ev, { day: d, part: part }));
        }
      });
    });
    Object.keys(byDay).forEach(function(d) { byDay[d].sort(compareEvents); });
    spans.sort(compareSpans);
    return { byDay: byDay, spans: spans };
  }
  function sortTime(ev) { return ev.part === "middle" || ev.part === "last" ? "" : (ev.time || ""); }
  function compareEvents(a, b) {
    var ta = sortTime(a), tb = sortTime(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    if (a.kind !== b.kind) return a.kind === "shift" ? -1 : 1;
    var na = a.project.name || "", nb = b.project.name || "";
    if (na !== nb) return na < nb ? -1 : 1;
    return (a.id > b.id) - (a.id < b.id);
  }
  // Earliest start first, and the longer job first among those: the
  // long-running projects settle into the top lanes and stay there week after
  // week instead of hopping about as shorter jobs come and go.
  function compareSpans(a, b) {
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    if (a.end !== b.end) return a.end > b.end ? -1 : 1;
    return (a.project.id > b.project.id) - (a.project.id < b.project.id);
  }

  // Lay one week's project bars out in lanes. `week` is 7 ascending ISO dates;
  // `spans` is build().spans. Returns
  //   { lanes: N, segs: [{ project, lane, col, len, startsHere, endsHere }],
  //     through: [span, …] }
  // where col is 0–6, len is days covered inside this week, and startsHere /
  // endsHere say whether the bar's real first / last day is in this week (so
  // the drawing can square off the edge that runs on into the next row).
  //
  // `through` is the jobs that neither start nor end this week — they were
  // running before Sunday and still are after Saturday. A full-width bar for
  // each says nothing a name would not, and on a month with four long-running
  // jobs they were four lanes of every row; the grid lists them on ONE line
  // instead ("All week: …"). A job still gets a real bar in the week it starts
  // and the week it ends, so where it begins and stops is always drawn.
  function weekLanes(week, spans) {
    var w0 = week[0], w6 = week[week.length - 1], laneEnd = [], segs = [], through = [];
    spans.forEach(function(sp) {
      if (sp.start > w6 || sp.end < w0) return;
      if (sp.start < w0 && sp.end > w6) { through.push(sp); return; }
      var a = sp.start < w0 ? w0 : sp.start, b = sp.end > w6 ? w6 : sp.end;
      var col = diffDays(w0, a), endCol = diffDays(w0, b);
      var lane = 0;
      while (lane < laneEnd.length && laneEnd[lane] >= col) lane++;
      laneEnd[lane] = endCol;
      segs.push({ project: sp.project, lane: lane, col: col, len: endCol - col + 1,
                  startsHere: sp.start >= w0, endsHere: sp.end <= w6 });
    });
    return { lanes: laneEnd.length, segs: segs, through: through };
  }

  // Projects whose dates cover `iso` (for the day panel's "active projects").
  function activeOn(spans, iso) {
    return spans.filter(function(sp) { return sp.start <= iso && sp.end >= iso; });
  }

  // ── Labels ────────────────────────────────────────────────────────────────
  // "16:00" → "4p", "17:30" → "5:30p", "00:00" → "12a". The month grid has
  // room for the event or for "5:30 PM", not both.
  function shortTime(t) {
    if (!t || t.indexOf(":") < 0) return "";
    var hr = parseInt(t, 10), min = t.split(":")[1];
    if (isNaN(hr)) return "";
    var h12 = hr % 12 || 12;
    return h12 + (min === "00" ? "" : ":" + min) + (hr >= 12 ? "p" : "a");
  }
  function longTime(t) {
    if (!t || t.indexOf(":") < 0) return "";
    var hr = parseInt(t, 10), min = t.split(":")[1];
    if (isNaN(hr)) return "";
    return (hr % 12 || 12) + ":" + min + " " + (hr >= 12 ? "PM" : "AM");
  }
  // "4:00 – 9:00 PM" when both ends share a half of the day, "11:00 AM – 6:00
  // PM" when they do not, and just the one time when only one is set. A call
  // that runs to or past midnight always spells both halves out: "11:00 –
  // 12:00 AM" would read as an hour before midnight, not thirteen.
  function timeRange(a, b) {
    var la = longTime(a), lb = longTime(b);
    if (!la || !lb) return la || lb;
    if (la.slice(-2) === lb.slice(-2) && b > a) return la.slice(0, -3) + " \u2013 " + lb;
    return la + " \u2013 " + lb;
  }
  // What an event shows for its time on `ev.day`, given a row can span days.
  function eventTime(ev, short) {
    var f = short ? shortTime : longTime;
    if (ev.part === "middle") return short ? "" : "All day";
    if (ev.part === "last") return ev.endTime ? (short ? "\u2192" + f(ev.endTime) : "Until " + f(ev.endTime)) : "";
    if (ev.part === "first") return ev.time ? (short ? f(ev.time) : "From " + f(ev.time)) : "";
    return short ? f(ev.time) : timeRange(ev.time, ev.endTime);
  }
  var MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var MON = MONTHS.map(function(m) { return m.slice(0, 3); });
  var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  function monthTitle(iso) { var p = parts(iso); return MONTHS[p.m] + " " + p.y; }
  // "Dec 27 – Jan 2, 2027" / "Dec 13 – 19, 2026"
  function weekTitle(week) {
    var a = parts(week[0]), b = parts(week[week.length - 1]);
    if (a.y !== b.y) return MON[a.m] + " " + a.d + ", " + a.y + " \u2013 " + MON[b.m] + " " + b.d + ", " + b.y;
    if (a.m !== b.m) return MON[a.m] + " " + a.d + " \u2013 " + MON[b.m] + " " + b.d + ", " + b.y;
    return MON[a.m] + " " + a.d + " \u2013 " + b.d + ", " + b.y;
  }
  // "Dec 1 – 31" / "Nov 21 – Dec 7" / "Dec 16". The year is added when it is
  // not refYear, and on both ends when the span crosses New Year.
  function spanLabel(start, end, refYear) {
    var a = parts(start), b = parts(end);
    var yr = function(p) { return refYear != null && p.y !== refYear ? ", " + p.y : ""; };
    if (start === end) return MON[a.m] + " " + a.d + yr(a);
    if (a.y !== b.y) return MON[a.m] + " " + a.d + ", " + a.y + " \u2013 " + MON[b.m] + " " + b.d + ", " + b.y;
    if (a.m === b.m) return MON[a.m] + " " + a.d + " \u2013 " + b.d + yr(b);
    return MON[a.m] + " " + a.d + " \u2013 " + MON[b.m] + " " + b.d + yr(b);
  }

  window.LTP_CAL = {
    isISO: isISO, parts: parts, fromParts: fromParts, addDays: addDays, addMonths: addMonths,
    dow: dow, diffDays: diffDays, today: today, weekStart: weekStart, weekOf: weekOf,
    monthWeeks: monthWeeks, sameMonth: sameMonth,
    projectSpan: projectSpan, calendarProjects: calendarProjects, assignColors: assignColors, PALETTE: PALETTE,
    crewSummary: crewSummary, projectEvents: projectEvents, build: build, weekLanes: weekLanes, activeOn: activeOn,
    shortTime: shortTime, longTime: longTime, timeRange: timeRange, eventTime: eventTime,
    monthTitle: monthTitle, weekTitle: weekTitle, spanLabel: spanLabel,
    MONTHS: MONTHS, MON: MON, DAYS: DAYS,
  };
})();
