// Calendar Grid — the drawing half of the Calendar screen.
//
// Three views over one model (components/calendar-model.js):
//   Month  a week-row grid. A project is ONE bar across the days it runs,
//          named once per week — not a block repeated in every day cell — and
//          each scheduled call is a one-line chip under it. A row grows to
//          fit its busiest day, so nothing is ever clipped; the grid scrolls.
//   Week   the same seven days with room for every call's full detail.
//   List   the month as a ruled agenda.
// plus a day panel (everything on one date) and, on a phone, a compact month
// of dots over that day's agenda.
//
// Colour is per PROJECT, not per category: on a busy month nearly every job is
// the same category, and a calendar of identically coloured rows is exactly
// what this screen replaced. The bar, its chips and its row in the filter
// share one hue.
//
// State lives in modules/calendar.js (ctx): the view and the date it is
// anchored on are remembered per history entry (LTP_useNavState), the day
// panel is a URL (#/calendar/day/<iso>), and the filter is per device.
(function() {
  var B = window.LTP_THEME, C = window.LTP_CAL, h = React.createElement;
  var useState = React.useState, useEffect = React.useEffect, useRef = React.useRef, useMemo = React.useMemo;

  var DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var CAPS = { fontSize: "10.5px", fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase", color: B.textMut };
  var PANEL = { background: B.surface, border: "1px solid " + B.border, borderRadius: 12, overflow: "hidden" };
  var ELLIPSIS = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };
  var LANE_H = 21, HEAD_H = 28, CHIP_H = 20, MAX_CHIPS = 4;
  var VIEWS = [{ k: "month", l: "Month" }, { k: "week", l: "Week" }, { k: "list", l: "List" }];
  var LAYERS = [{ k: "projects", l: "Projects" }, { k: "schedule", l: "Schedule" }, { k: "meetings", l: "Meetings" }];

  function isCancelled(p) { return p.status === "cancelled"; }
  function companyName(p) {
    var list = (window.LTP_DATA_LIVE && window.LTP_DATA_LIVE.companies) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === p.companyId) return list[i].name || "";
    return "";
  }
  // "8 crew · all confirmed" — only worth a colour while it can still be acted on.
  function crewLine(crew, past) {
    if (!crew || !crew.total) return null;
    var n = crew.total + " crew";
    if (past) return { text: n, color: B.textMut };
    if (crew.unfilled > 0) return { text: n + " \u00b7 " + crew.unfilled + " unfilled", color: B.warn };
    if (crew.confirmed === crew.total) return { text: n + " \u00b7 all confirmed", color: B.success };
    return { text: n + " \u00b7 " + crew.confirmed + " confirmed", color: B.textSec };
  }

  // ── Small parts ───────────────────────────────────────────────────────────
  function Chevron(dir) {
    return h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
      h("path", { d: dir === "left" ? "M10 3L5 8l5 5" : dir === "down" ? "M3 6l5 5 5-5" : "M6 3l5 5-5 5" }));
  }
  function IconBtn(props) {
    return h("button", { onClick: props.onClick, "aria-label": props.label, title: props.label, className: "ltp-cg-btn ltp-tap",
      style: Object.assign({ width: 30, height: 30, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "transparent", border: "1px solid " + B.border, borderRadius: 8, color: B.textSec, cursor: "pointer", flexShrink: 0 }, props.style) }, props.children);
  }
  function TextBtn(props) {
    return h("button", { onClick: props.onClick, title: props.title, "aria-pressed": props.pressed, className: "ltp-cg-btn ltp-tap",
      style: Object.assign({ height: 30, display: "inline-flex", alignItems: "center", gap: 6, padding: "0 12px", background: "transparent", border: "1px solid " + B.border, borderRadius: 8, color: B.textSec, fontSize: "12px", fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 }, props.style) }, props.children);
  }
  // The mark an event wears everywhere: a dot in its project's colour for a
  // scheduled call, the app's ▲ for a meeting.
  function Mark(ev, color, size) {
    size = size || 7;
    if (ev.kind === "meeting") {
      return h("span", { "aria-hidden": true, style: { width: 0, height: 0, flexShrink: 0, borderLeft: (size / 2 + 0.5) + "px solid transparent", borderRight: (size / 2 + 0.5) + "px solid transparent", borderBottom: size + "px solid " + B.info } });
    }
    return h("span", { "aria-hidden": true, style: { width: size, height: size, borderRadius: "50%", background: color, flexShrink: 0 } });
  }
  function Segmented(props) {
    return h("div", { role: "group", "aria-label": props.label, style: { display: "inline-flex", background: B.bg, border: "1px solid " + B.border, borderRadius: 8, padding: 2, flexShrink: 0 } },
      props.options.map(function(o) {
        var on = props.value === o.k;
        return h("button", { key: o.k, onClick: function() { props.onChange(o.k); }, "aria-pressed": on, className: "ltp-cg-seg ltp-tap",
          style: { height: 24, padding: "0 12px", border: "none", borderRadius: 6, background: on ? B.raised : "transparent", color: on ? B.text : B.textMut, fontSize: "11.5px", fontWeight: 700, cursor: "pointer", boxShadow: on ? "0 1px 2px rgba(0,0,0,0.25)" : "none" } }, o.l);
      }));
  }

  // ── Toolbar ───────────────────────────────────────────────────────────────
  // What each layer looks like on the grid, so the switch doubles as the legend.
  function layerGlyph(k, on) {
    var c = on ? B.textSec : B.textMut;
    if (k === "projects") return h("span", { "aria-hidden": true, style: { width: 12, height: 6, borderRadius: 2, background: on ? c : "transparent", border: "1px solid " + c } });
    if (k === "schedule") return h("span", { "aria-hidden": true, style: { width: 7, height: 7, borderRadius: "50%", background: on ? c : "transparent", border: "1px solid " + c } });
    return h("span", { "aria-hidden": true, style: { width: 0, height: 0, borderLeft: "4px solid transparent", borderRight: "4px solid transparent", borderBottom: "7px solid " + (on ? B.info : B.textMut), opacity: on ? 1 : 0.6 } });
  }
  function LayerToggles(props) {
    return h("div", { role: "group", "aria-label": "Show on the calendar", style: { display: "inline-flex", gap: 4, flexShrink: 0 } },
      LAYERS.map(function(l) {
        var on = props.layers[l.k] !== false;
        return h(TextBtn, { key: l.k, pressed: on, title: (on ? "Hide " : "Show ") + l.l.toLowerCase(),
          onClick: function() { var next = Object.assign({}, props.layers); next[l.k] = !on; props.onChange(next); },
          style: { padding: "0 10px", background: on ? B.raised : "transparent", color: on ? B.text : B.textMut, borderColor: on ? "#3A4C58" : B.border } },
          layerGlyph(l.k, on), l.l);
      }));
  }

  // "All projects ▾" — a checklist of the jobs in view, to switch the
  // long-running ones off when they are in the way. The choice is per device.
  function ProjectFilter(props) {
    var [open, setOpen] = useState(false);
    var ref = useRef(null);
    useEffect(function() {
      if (!open) return;
      function away(e) { if (ref.current && !ref.current.contains(e.target)) setOpen(false); }
      // preventDefault marks the key as spent, so the same Escape does not
      // also close the day panel (modules/calendar.js checks defaultPrevented).
      function esc(e) { if (e.key === "Escape") { e.preventDefault(); setOpen(false); } }
      document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
      return function() { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
    }, [open]);
    var rows = props.rows, hidden = props.hidden;
    var off = rows.filter(function(r) { return hidden[r.project.id]; }).length;
    function setAll(hide) {
      var next = Object.assign({}, hidden);
      rows.forEach(function(r) { if (hide) next[r.project.id] = true; else delete next[r.project.id]; });
      props.onChange(next);
    }
    return h("div", { ref: ref, style: { position: "relative", flexShrink: 0 } },
      h(TextBtn, { onClick: function() { setOpen(!open); }, pressed: open,
        style: off ? { color: B.accentSoft, borderColor: B.accent + "66", background: B.accent + "14" } : null },
        off ? (rows.length - off) + " of " + rows.length + " projects" : "All projects", Chevron("down")),
      open && h("div", { role: "dialog", "aria-label": "Projects shown", style: { position: "absolute", top: 36, right: props.alignLeft ? "auto" : 0, left: props.alignLeft ? 0 : "auto", width: 340, maxWidth: "calc(100vw - 28px)", maxHeight: 420, display: "flex", flexDirection: "column", background: B.surface, border: "1px solid " + B.border, borderRadius: 12, boxShadow: "0 16px 40px rgba(0,0,0,0.45)", zIndex: 50, overflow: "hidden" } },
        h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 12px 8px", borderBottom: "1px solid " + B.border } },
          h("span", { style: CAPS }, "Projects in view"),
          h("span", { style: { display: "flex", gap: 12 } },
            h("button", { onClick: function() { setAll(false); }, className: "ltp-cg-link", style: { background: "none", border: "none", color: B.textSec, fontSize: "11.5px", fontWeight: 600, cursor: "pointer", padding: 0 } }, "Show all"),
            h("button", { onClick: function() { setAll(true); }, className: "ltp-cg-link", style: { background: "none", border: "none", color: B.textSec, fontSize: "11.5px", fontWeight: 600, cursor: "pointer", padding: 0 } }, "Hide all"))),
        h("div", { style: { overflowY: "auto", padding: "4px 0" } },
          rows.length === 0
            ? h("div", { style: { padding: "14px 12px", fontSize: "12px", color: B.textMut } }, "No projects in these dates.")
            : rows.map(function(r) {
                var p = r.project, on = !hidden[p.id], color = props.colors[p.id] || B.textMut, co = companyName(p);
                return h("button", { key: p.id, role: "checkbox", "aria-checked": on, className: "ltp-cg-row",
                  onClick: function() { var next = Object.assign({}, hidden); if (on) next[p.id] = true; else delete next[p.id]; props.onChange(next); },
                  style: { display: "flex", alignItems: "center", gap: 10, width: "100%", padding: "7px 12px", background: "transparent", border: "none", cursor: "pointer", textAlign: "left" } },
                  h("span", { "aria-hidden": true, style: { width: 14, height: 14, borderRadius: 4, flexShrink: 0, background: on ? color : "transparent", border: "1.5px solid " + (on ? color : B.textMut), display: "flex", alignItems: "center", justifyContent: "center", color: B.btnInk, fontSize: "10px", fontWeight: 900, lineHeight: 1 } }, on ? "\u2713" : ""),
                  h("span", { style: { flex: 1, minWidth: 0 } },
                    h("span", { style: Object.assign({ display: "block", fontSize: "12.5px", fontWeight: 600, color: on ? B.text : B.textMut, textDecoration: isCancelled(p) ? "line-through" : "none" }, ELLIPSIS) }, p.name),
                    h("span", { style: Object.assign({ display: "block", fontSize: "11px", color: B.textMut }, ELLIPSIS) },
                      [co, r.span ? C.spanLabel(r.span.start, r.span.end, props.refYear) : "No dates"].filter(Boolean).join(" \u00b7 "))));
              }))));
  }

  function Toolbar(props) {
    var ctx = props.ctx;
    return h("div", { style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", rowGap: 8, marginBottom: 12, flexShrink: 0 } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 6 } },
        h(IconBtn, { label: "Previous " + (ctx.view === "week" ? "week" : "month"), onClick: function() { ctx.step(-1); } }, Chevron("left")),
        h(IconBtn, { label: "Next " + (ctx.view === "week" ? "week" : "month"), onClick: function() { ctx.step(1); } }, Chevron("right")),
        h(TextBtn, { onClick: ctx.goToday, title: "Jump to today" }, "Today")),
      h("h2", { style: { fontSize: "20px", fontWeight: 700, color: B.text, margin: "0 4px", letterSpacing: "-0.01em", whiteSpace: "nowrap" } }, props.title),
      h("div", { style: { flex: 1 } }),
      h(ProjectFilter, { rows: props.filterRows, hidden: ctx.hidden, onChange: ctx.setHidden, colors: props.colors, refYear: props.refYear }),
      h(LayerToggles, { layers: ctx.layers, onChange: ctx.setLayers }),
      h(Segmented, { label: "View", options: VIEWS, value: ctx.view, onChange: ctx.setView }));
  }

  // ── Hover card ────────────────────────────────────────────────────────────
  // A bar or chip is one truncated line; resting the pointer on it shows the
  // rest (client, venue, the full time range, crew) without leaving the grid.
  function useHoverCard() {
    var [card, setCard] = useState(null);
    var timer = useRef(null);
    function hide() { if (timer.current) { clearTimeout(timer.current); timer.current = null; } setCard(null); }
    function show(e, payload) {
      var r = e.currentTarget.getBoundingClientRect();
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(function() { setCard({ rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom }, payload: payload }); }, 320);
    }
    useEffect(function() { return function() { if (timer.current) clearTimeout(timer.current); }; }, []);
    return { card: card, bind: function(payload) { return { onMouseEnter: function(e) { show(e, payload); }, onMouseLeave: hide, onMouseDown: hide }; }, hide: hide };
  }
  function HoverCard(props) {
    var card = props.card; if (!card) return null;
    var p = card.payload.project, ev = card.payload.event, color = props.colors[p.id] || B.textMut;
    var span = C.projectSpan(p), co = companyName(p), W = 290;
    var vw = window.innerWidth, vh = window.innerHeight;
    var left = Math.max(8, Math.min(card.rect.left, vw - W - 12));
    var below = card.rect.bottom + 190 < vh;
    var pos = below ? { top: card.rect.bottom + 6 } : { bottom: vh - card.rect.top + 6 };
    var crew = ev ? crewLine(ev.crew, ev.day < props.today) : null;
    return h("div", { role: "tooltip", style: Object.assign({ position: "fixed", left: left, width: W, background: B.raised, border: "1px solid #3A4C58", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.5)", padding: "11px 13px", zIndex: 900, pointerEvents: "none" }, pos) },
      ev && h("div", { style: { marginBottom: 9, paddingBottom: 9, borderBottom: "1px solid " + B.border } },
        h("div", { style: { fontSize: "13px", fontWeight: 700, color: B.text, lineHeight: 1.3 } }, ev.title),
        h("div", { style: { fontSize: "12px", color: B.textSec, marginTop: 2 } },
          [ev.kind === "meeting" ? "Meeting" : null, C.eventTime(ev, false)].filter(Boolean).join(" \u00b7 ")),
        crew && h("div", { style: { fontSize: "11.5px", color: crew.color, marginTop: 2 } }, crew.text)),
      h("div", { style: { display: "flex", alignItems: "flex-start", gap: 8 } },
        h("span", { style: { width: 9, height: 9, borderRadius: 3, background: color, flexShrink: 0, marginTop: 4 } }),
        h("div", { style: { minWidth: 0, flex: 1 } },
          h("div", { style: { fontSize: ev ? "12.5px" : "13px", fontWeight: ev ? 600 : 700, color: B.text, lineHeight: 1.3, textDecoration: isCancelled(p) ? "line-through" : "none" } }, p.name),
          co && h("div", { style: { fontSize: "11.5px", color: B.textSec, marginTop: 1 } }, co),
          h("div", { style: { fontSize: "11.5px", color: B.textMut, marginTop: 1 } },
            [span ? C.spanLabel(span.start, span.end, props.refYear) : null, (p.venue || "").trim() || null].filter(Boolean).join(" \u00b7 ")),
          h("div", { style: { display: "flex", gap: 6, marginTop: 6, alignItems: "center" } },
            p.status && h(window.Badge, { status: p.status }),
            p.category && h("span", { style: { fontSize: "10.5px", color: B.textMut } }, p.category)))));
  }

  // ── Shared: a project bar and a week's lanes ──────────────────────────────
  // One segment of a project's bar inside a week. The end that runs on into
  // the neighbouring row is cut square and flush to the edge; the end that is
  // the project's real first or last day is rounded and inset — so a job that
  // starts mid-week reads differently from one carried over from last week.
  function Bar(props) {
    var seg = props.seg, p = seg.project, color = props.color, gone = isCancelled(p);
    var st = {
      gridColumn: (seg.col + 1) + " / span " + seg.len, gridRow: seg.lane + props.rowOffset,
      alignSelf: "center", height: LANE_H - 3, minWidth: 0, zIndex: 1,
      marginLeft: seg.startsHere ? 4 : 0, marginRight: seg.endsHere ? 4 : 0,
      borderRadius: (seg.startsHere ? "5px " : "0 ") + (seg.endsHere ? "5px 5px " : "0 0 ") + (seg.startsHere ? "5px" : "0"),
      background: gone ? "transparent" : color + "38",
      border: gone ? "1px dashed " + B.border : "none",
      borderLeft: gone ? "1px dashed " + B.border : seg.startsHere ? "3px solid " + color : "none",
      padding: "0 7px", display: "flex", alignItems: "center", cursor: "pointer",
      fontSize: "11.5px", fontWeight: 600, color: gone ? B.textMut : B.text, textDecoration: gone ? "line-through" : "none",
    };
    return h("div", Object.assign({ className: "ltp-cg-bar", role: "button", tabIndex: 0, style: st,
      onClick: function(e) { e.stopPropagation(); props.onOpen(p.id, "overview"); },
      onKeyDown: function(e) { if (e.key === "Enter") props.onOpen(p.id, "overview"); } }, props.hover ? props.hover({ project: p }) : null),
      h("span", { style: ELLIPSIS }, p.name));
  }

  // The week's "all week" line: every job running straight through it, side by
  // side on one row (see weekLanes in the model for why they are not bars).
  function ThroughLane(props) {
    return h("div", { style: { gridColumn: "1 / -1", gridRow: props.row, display: "flex", alignItems: "center", gap: 5, padding: "0 6px", minWidth: 0, zIndex: 1, pointerEvents: "none" } },
      h("span", { style: Object.assign({}, CAPS, { fontSize: "9.5px", flexShrink: 0, marginRight: 3 }) }, "All week"),
      props.spans.map(function(sp) {
        var p = sp.project, color = props.colors[p.id] || B.textMut, gone = isCancelled(p);
        return h("div", Object.assign({ key: p.id, className: "ltp-cg-bar", role: "button", tabIndex: 0,
          onClick: function(e) { e.stopPropagation(); props.onOpen(p.id, "overview"); },
          onKeyDown: function(e) { if (e.key === "Enter") props.onOpen(p.id, "overview"); },
          style: { flex: "0 1 auto", minWidth: 40, height: LANE_H - 4, display: "flex", alignItems: "center", gap: 6, padding: "0 9px 0 7px", borderRadius: 9, pointerEvents: "auto", cursor: "pointer",
                   background: gone ? "transparent" : color + "24", border: gone ? "1px dashed " + B.border : "none",
                   fontSize: "11px", fontWeight: 600, color: gone ? B.textMut : B.textSec, textDecoration: gone ? "line-through" : "none" } }, props.hover ? props.hover({ project: p }) : null),
          h("span", { "aria-hidden": true, style: { width: 6, height: 6, borderRadius: "50%", background: color, flexShrink: 0 } }),
          h("span", { style: ELLIPSIS }, p.name));
      }));
  }

  // ── Month ─────────────────────────────────────────────────────────────────
  // One call on one line: mark, time, title, then the project's name in what is
  // left. The name is a hint, not the point — so when the column is too narrow
  // to give it a readable width it is dropped whole (it wraps to a second line
  // the chip's fixed height clips) rather than shown as a stray "N…".
  function Chip(props) {
    var ev = props.ev, p = ev.project, gone = isCancelled(p), t = C.eventTime(ev, true);
    var open = function() { props.onOpen(p.id, ev.kind === "meeting" ? "meetings" : "schedule"); };
    return h("div", Object.assign({ className: "ltp-cg-chip", role: "button", tabIndex: 0,
      onClick: function(e) { e.stopPropagation(); open(); },
      onKeyDown: function(e) { if (e.key === "Enter") open(); },
      style: { height: CHIP_H, display: "flex", flexWrap: "wrap", alignContent: "flex-start", columnGap: 6, overflow: "hidden", padding: "0 5px", borderRadius: 5, cursor: "pointer", fontSize: "11.5px", lineHeight: CHIP_H + "px", minWidth: 0, opacity: gone ? 0.55 : 1, textDecoration: gone ? "line-through" : "none" } }, props.hover ? props.hover({ project: p, event: ev }) : null),
      h("span", { style: { display: "flex", alignItems: "center", gap: 5, height: CHIP_H, minWidth: 0, maxWidth: "100%", flex: "0 1 auto" } },
        Mark(ev, props.color),
        t && h("span", { style: { color: B.textSec, fontWeight: 600, flexShrink: 0, fontVariantNumeric: "tabular-nums" } }, t),
        h("span", { style: Object.assign({ color: ev.kind === "meeting" ? B.info : B.text, fontWeight: 500, minWidth: 0 }, ELLIPSIS) }, ev.title)),
      h("span", { style: Object.assign({ color: B.textMut, flex: "1 0 4.5em", minWidth: 0, height: CHIP_H }, ELLIPSIS) }, p.name));
  }

  function MonthWeek(props) {
    var week = props.week, model = props.model, ctx = props.ctx;
    var L = C.weekLanes(week, model.spans);
    var thru = L.through.length ? 1 : 0, lanes = L.lanes + thru;
    var rows = HEAD_H + "px" + (lanes ? " repeat(" + lanes + ", " + LANE_H + "px)" : "") + " auto";
    // A day's chips start in the first lane no bar of ITS column uses, not
    // under the deepest bar of the week — so a quiet Sunday does not open on
    // four empty lanes. The row is as tall as its fullest day (bars + up to
    // MAX_CHIPS chips); a day with fewer bars may fill the same height with
    // more chips before it says "+N more".
    var used = [0, 0, 0, 0, 0, 0, 0];
    L.segs.forEach(function(seg) { for (var c = seg.col; c < seg.col + seg.len; c++) used[c] = Math.max(used[c], seg.lane + 1); });
    var units = 0;
    week.forEach(function(iso, i) { units = Math.max(units, used[i] + Math.min((model.byDay[iso] || []).length, MAX_CHIPS)); });
    var kids = [];
    week.forEach(function(iso, i) {
      var inMonth = C.sameMonth(iso, props.anchor), isToday = iso === props.today, sel = iso === ctx.day;
      var d = C.parts(iso).d;
      kids.push(h("div", { key: "c" + iso, className: "ltp-cg-cell", onClick: function() { ctx.openDay(iso); },
        style: { gridColumn: i + 1, gridRow: "1 / -1", borderRight: i < 6 ? "1px solid " + B.border : "none", cursor: "pointer", minWidth: 0,
                 background: sel ? B.accent + "14" : isToday ? B.accent + "0B" : inMonth ? "transparent" : B.bg,
                 boxShadow: sel ? "inset 0 0 0 1px " + B.accent + "88" : "none" } },
        h("div", { style: { height: HEAD_H, display: "flex", alignItems: "center", padding: "0 7px" } },
          h("span", { className: "ltp-cg-num", style: { minWidth: 22, height: 22, padding: d === 1 && !isToday ? "0 6px 0 0" : 0, display: "inline-flex", alignItems: "center", justifyContent: isToday ? "center" : "flex-start", borderRadius: 11,
            fontSize: "12px", fontWeight: isToday ? 800 : 600, fontVariantNumeric: "tabular-nums",
            background: isToday ? B.accent : "transparent", color: isToday ? B.btnInk : inMonth ? B.textSec : B.textMut, opacity: inMonth || isToday ? 1 : 0.7 } },
            d === 1 && !isToday ? C.MON[C.parts(iso).m] + " 1" : d))));
    });
    if (thru) kids.push(h(ThroughLane, { key: "through", row: 2, spans: L.through, colors: props.colors, onOpen: ctx.openProject, hover: props.hover }));
    L.segs.forEach(function(seg) {
      kids.push(h(Bar, { key: "b" + seg.project.id, seg: seg, rowOffset: 2 + thru, color: props.colors[seg.project.id], onOpen: ctx.openProject, hover: props.hover }));
    });
    week.forEach(function(iso, i) {
      var evs = model.byDay[iso] || [];
      if (!evs.length) return;
      var room = Math.max(MAX_CHIPS, units - used[i]);
      var shown = evs.length > room ? evs.slice(0, room - 1) : evs;
      kids.push(h("div", { key: "e" + iso, onClick: function() { ctx.openDay(iso); },
        style: { gridColumn: i + 1, gridRow: (2 + thru + used[i]) + " / -1", padding: "1px 3px 8px", display: "flex", flexDirection: "column", gap: 1, minWidth: 0, cursor: "pointer", zIndex: 1 } },
        shown.map(function(ev) { return h(Chip, { key: ev.id, ev: ev, color: props.colors[ev.project.id], onOpen: ctx.openProject, hover: props.hover }); }),
        evs.length > shown.length && h("div", { className: "ltp-cg-more", style: { height: CHIP_H, display: "flex", alignItems: "center", padding: "0 5px", fontSize: "11px", fontWeight: 700, color: B.textMut } },
          "+" + (evs.length - shown.length) + " more")));
    });
    return h("div", { ref: props.rowRef, style: { display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gridTemplateRows: rows, flex: "1 0 auto", minHeight: 104, borderTop: props.first ? "none" : "1px solid " + B.border } }, kids);
  }

  function DowHeader(props) {
    return h("div", { style: { display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", flexShrink: 0, borderBottom: "1px solid " + B.border, background: B.surface } },
      DOW.map(function(d, i) { return h("div", { key: d, style: Object.assign({}, CAPS, { padding: "8px 9px", color: props.todayDow === i ? B.accentSoft : B.textMut }) }, d); }));
  }

  function MonthView(props) {
    var weeks = props.weeks, scroller = useRef(null), todayRow = useRef(null);
    // Rows are as tall as their busiest day, so today's week can start below
    // the fold on a full month — bring it into view when the month opens.
    useEffect(function() {
      if (!scroller.current) return;
      if (todayRow.current) {
        var top = todayRow.current.offsetTop, bottom = top + todayRow.current.offsetHeight;
        scroller.current.scrollTop = bottom > scroller.current.clientHeight ? Math.max(0, bottom - scroller.current.clientHeight) : 0;
      } else scroller.current.scrollTop = 0;
    }, [weeks[0][0]]);
    var showsToday = props.today >= weeks[0][0] && props.today <= weeks[weeks.length - 1][6];
    return h("div", { style: Object.assign({}, PANEL, { flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }) },
      h(DowHeader, { todayDow: showsToday ? C.dow(props.today) : -1 }),
      h("div", { ref: scroller, onScroll: props.onScroll, style: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", position: "relative" } },
        weeks.map(function(week, wi) {
          var hasToday = props.today >= week[0] && props.today <= week[6];
          return h(MonthWeek, { key: week[0], week: week, first: wi === 0, rowRef: hasToday ? todayRow : null, model: props.model, anchor: props.anchor, today: props.today, colors: props.colors, ctx: props.ctx, hover: props.hover });
        })));
  }

  // ── Event rows shared by the week view, the list and the day panel ────────
  function EventCard(props) {
    var ev = props.ev, p = ev.project, color = props.colors[p.id] || B.textMut, gone = isCancelled(p);
    var crew = crewLine(ev.crew, ev.day < props.today), time = C.eventTime(ev, false);
    var where = (p.venue || "").trim();
    return h("div", Object.assign({ className: "ltp-cg-card", role: "button", tabIndex: 0,
      onClick: function(e) { e.stopPropagation(); props.onOpen(p.id, ev.kind === "meeting" ? "meetings" : "schedule"); },
      onKeyDown: function(e) { if (e.key === "Enter") props.onOpen(p.id, ev.kind === "meeting" ? "meetings" : "schedule"); },
      style: { background: B.raised, borderRadius: 8, borderLeft: "3px solid " + (ev.kind === "meeting" ? B.info : color), padding: "7px 9px 8px", cursor: "pointer", minWidth: 0, opacity: gone ? 0.55 : 1 } }, props.hover ? props.hover({ project: p, event: ev }) : null),
      h("div", { style: { display: "flex", alignItems: "center", gap: 6, fontSize: "11px", fontWeight: 600, color: B.textSec, fontVariantNumeric: "tabular-nums" } },
        ev.kind === "meeting" && Mark(ev, color, 7),
        h("span", { style: ELLIPSIS }, time || (ev.kind === "meeting" ? "Meeting" : "No time set"))),
      h("div", { style: { fontSize: "12.5px", fontWeight: 600, color: B.text, lineHeight: 1.3, marginTop: 2, textDecoration: gone ? "line-through" : "none", overflowWrap: "anywhere" } }, ev.title),
      h("div", { style: Object.assign({ fontSize: "11px", color: B.textSec, marginTop: 3 }, props.wrap ? { overflowWrap: "anywhere" } : ELLIPSIS) }, p.name),
      where && h("div", { style: Object.assign({ fontSize: "11px", color: B.textMut, marginTop: 1 }, ELLIPSIS) }, where),
      crew && h("div", { style: { fontSize: "10.5px", fontWeight: 600, color: crew.color, marginTop: 3 } }, crew.text));
  }

  // ── Week ──────────────────────────────────────────────────────────────────
  function WeekView(props) {
    var week = props.week, model = props.model, ctx = props.ctx;
    var L = C.weekLanes(week, model.spans), thru = L.through.length ? 1 : 0, lanes = L.lanes + thru;
    return h("div", { style: Object.assign({}, PANEL, { flex: 1, minWidth: 0, minHeight: 0, display: "flex", flexDirection: "column" }) },
      // Day headers
      h("div", { style: { display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", flexShrink: 0 } },
        week.map(function(iso, i) {
          var isToday = iso === props.today, sel = iso === ctx.day, p = C.parts(iso);
          return h("button", { key: iso, onClick: function() { ctx.openDay(iso); }, className: "ltp-cg-dayhead", title: "Open " + C.DAYS[i] + ", " + C.MON[p.m] + " " + p.d,
            style: { display: "flex", alignItems: "center", gap: 8, padding: "9px 10px", background: sel ? B.accent + "14" : isToday ? B.accent + "0B" : "transparent", border: "none", borderRight: i < 6 ? "1px solid " + B.border : "none", cursor: "pointer", textAlign: "left", minWidth: 0 } },
            h("span", { style: { minWidth: 28, height: 28, padding: "0 4px", borderRadius: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums", background: isToday ? B.accent : "transparent", color: isToday ? B.btnInk : B.text } }, p.d),
            h("span", { style: Object.assign({}, CAPS, { color: isToday ? B.accentSoft : B.textMut }) }, DOW[i] + (p.d === 1 || i === 0 ? " \u00b7 " + C.MON[p.m] : "")));
        })),
      // Project bars
      lanes > 0 && h("div", { style: { display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", gridTemplateRows: "repeat(" + lanes + ", " + LANE_H + "px)", flexShrink: 0, padding: "2px 0 6px", position: "relative" } },
        week.map(function(iso, i) {
          return h("div", { key: "g" + iso, style: { gridColumn: i + 1, gridRow: "1 / -1", margin: "-2px 0 -6px", borderRight: i < 6 ? "1px solid " + B.border : "none", background: iso === ctx.day ? B.accent + "14" : iso === props.today ? B.accent + "0B" : "transparent" } });
        }),
        thru > 0 && h(ThroughLane, { key: "through", row: 1, spans: L.through, colors: props.colors, onOpen: ctx.openProject, hover: props.hover }),
        L.segs.map(function(seg) { return h(Bar, { key: seg.project.id, seg: seg, rowOffset: 1 + thru, color: props.colors[seg.project.id], onOpen: ctx.openProject, hover: props.hover }); })),
      // Calls, a column per day
      h("div", { onScroll: props.onScroll, style: { flex: 1, minHeight: 0, overflowY: "auto", display: "grid", gridTemplateColumns: "repeat(7, minmax(0, 1fr))", borderTop: "1px solid " + B.border } },
        week.map(function(iso, i) {
          var evs = model.byDay[iso] || [];
          return h("div", { key: iso, onClick: function() { ctx.openDay(iso); }, className: "ltp-cg-col",
            style: { padding: "8px 6px 14px", display: "flex", flexDirection: "column", gap: 6, minWidth: 0, cursor: "pointer", borderRight: i < 6 ? "1px solid " + B.border : "none", background: iso === ctx.day ? B.accent + "14" : iso === props.today ? B.accent + "0B" : "transparent" } },
            evs.length === 0
              ? h("div", { style: { fontSize: "11px", color: B.textMut, padding: "4px 4px", opacity: 0.7 } }, "\u2014")
              : evs.map(function(ev) { return h(EventCard, { key: ev.id, ev: ev, colors: props.colors, today: props.today, onOpen: ctx.openProject, hover: props.hover, wrap: true }); }));
        })));
  }

  // ── List ──────────────────────────────────────────────────────────────────
  function ListView(props) {
    var model = props.model, ctx = props.ctx, todayRef = useRef(null), scroller = useRef(null);
    var days = [];
    for (var d = props.from; d <= props.to; d = C.addDays(d, 1)) {
      var evs = model.byDay[d] || [];
      var starts = model.spans.filter(function(sp) { return sp.start === d; });   // eslint-disable-line no-loop-func
      if (evs.length || starts.length || d === props.today) days.push({ iso: d, evs: evs, starts: starts });
    }
    useEffect(function() {
      if (!scroller.current) return;
      scroller.current.scrollTop = todayRef.current ? Math.max(0, todayRef.current.offsetTop - 8) : 0;
    }, [props.from]);
    var body;
    if (!days.length) body = h("div", { style: { padding: "48px 20px", textAlign: "center", color: B.textMut, fontSize: "13px" } }, "Nothing on the calendar this month.");
    else body = days.map(function(day, di) {
      var p = C.parts(day.iso), isToday = day.iso === props.today, past = day.iso < props.today;
      return h("div", { key: day.iso, ref: isToday ? todayRef : null, style: { display: "flex", borderTop: di ? "1px solid " + B.border : "none", background: isToday ? B.accent + "0B" : "transparent" } },
        h("button", { onClick: function() { ctx.openDay(day.iso); }, className: "ltp-cg-dayhead", title: "Open this day",
          style: { width: 132, flexShrink: 0, display: "flex", alignItems: "flex-start", gap: 10, padding: "12px 14px", background: "transparent", border: "none", cursor: "pointer", textAlign: "left" } },
          h("span", { style: { minWidth: 30, height: 30, borderRadius: 15, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: "15px", fontWeight: 700, fontVariantNumeric: "tabular-nums", background: isToday ? B.accent : "transparent", color: isToday ? B.btnInk : past ? B.textSec : B.text } }, p.d),
          h("span", { style: { paddingTop: 3 } },
            h("span", { style: Object.assign({ display: "block" }, CAPS, { color: isToday ? B.accentSoft : B.textMut }) }, DOW[C.dow(day.iso)]),
            h("span", { style: { display: "block", fontSize: "11px", color: B.textMut, marginTop: 1 } }, isToday ? "Today" : C.MON[p.m]))),
        h("div", { style: { flex: 1, minWidth: 0, padding: "6px 8px 6px 0" } },
          day.starts.map(function(sp) {
            var pr = sp.project, color = props.colors[pr.id] || B.textMut, co = companyName(pr), gone = isCancelled(pr);
            return h("div", { key: "st" + pr.id, className: "ltp-cg-row", role: "button", tabIndex: 0, onClick: function() { ctx.openProject(pr.id, "overview"); },
              style: { display: "flex", alignItems: "center", gap: 12, padding: "7px 10px", borderRadius: 8, cursor: "pointer", opacity: gone ? 0.55 : 1 } },
              h("span", { style: { width: 150, flexShrink: 0, fontSize: "12px", color: B.textMut } }, sp.start === sp.end ? "One day" : "Starts \u00b7 to " + C.spanLabel(sp.end, sp.end, p.y)),
              h("span", { "aria-hidden": true, style: { width: 14, height: 7, borderRadius: 2, background: color, flexShrink: 0 } }),
              h("span", { style: Object.assign({ fontSize: "13px", fontWeight: 600, color: B.text, flex: "0 1 auto", minWidth: 0, textDecoration: gone ? "line-through" : "none" }, ELLIPSIS) }, pr.name),
              h("span", { style: Object.assign({ fontSize: "12px", color: B.textMut, flex: "1 1 0", minWidth: 0 }, ELLIPSIS) }, [co, (pr.venue || "").trim()].filter(Boolean).join(" \u00b7 ")),
              pr.status && h(window.Badge, { status: pr.status }));
          }),
          day.evs.map(function(ev) {
            var pr = ev.project, color = props.colors[pr.id] || B.textMut, gone = isCancelled(pr), crew = crewLine(ev.crew, ev.day < props.today);
            return h("div", Object.assign({ key: ev.id, className: "ltp-cg-row", role: "button", tabIndex: 0,
              onClick: function() { ctx.openProject(pr.id, ev.kind === "meeting" ? "meetings" : "schedule"); },
              style: { display: "flex", alignItems: "center", gap: 12, padding: "7px 10px", borderRadius: 8, cursor: "pointer", opacity: gone ? 0.55 : 1 } }, props.hover ? props.hover({ project: pr, event: ev }) : null),
              h("span", { style: { width: 150, flexShrink: 0, fontSize: "12px", fontWeight: 600, color: B.textSec, fontVariantNumeric: "tabular-nums" } }, C.eventTime(ev, false) || "\u2014"),
              h("span", { style: { width: 14, display: "flex", justifyContent: "center", flexShrink: 0 } }, Mark(ev, color, 8)),
              h("span", { style: Object.assign({ fontSize: "13px", fontWeight: 600, color: ev.kind === "meeting" ? B.info : B.text, flex: "0 1 auto", minWidth: 0, textDecoration: gone ? "line-through" : "none" }, ELLIPSIS) }, ev.title),
              h("span", { style: Object.assign({ fontSize: "12px", color: B.textSec, flex: "1 1 0", minWidth: 0 }, ELLIPSIS) }, [pr.name, (pr.venue || "").trim()].filter(Boolean).join(" \u00b7 ")),
              crew && h("span", { style: { fontSize: "11.5px", fontWeight: 600, color: crew.color, flexShrink: 0 } }, crew.text));
          }),
          !day.evs.length && !day.starts.length && h("div", { style: { padding: "9px 10px", fontSize: "12px", color: B.textMut } }, "Nothing scheduled today.")));
    });
    return h("div", { ref: scroller, onScroll: props.onScroll, style: Object.assign({}, PANEL, { flex: 1, minWidth: 0, minHeight: 0, overflowY: "auto", position: "relative" }) }, body);
  }

  // ── Day panel ─────────────────────────────────────────────────────────────
  // Everything on one date: the calls in time order, then every project whose
  // dates cover the day — including the ones with nothing scheduled, which the
  // grid shows only as a bar.
  function DayAgenda(props) {
    var iso = props.iso, model = props.model, ctx = props.ctx;
    var evs = model.byDay[iso] || [], active = C.activeOn(model.spans, iso), y = C.parts(iso).y;
    var busy = {}; evs.forEach(function(ev) { busy[ev.project.id] = (busy[ev.project.id] || 0) + 1; });
    return h("div", null,
      h("div", { style: Object.assign({}, CAPS, { margin: "0 0 8px" }) }, evs.length ? "Schedule \u00b7 " + evs.length : "Schedule"),
      evs.length === 0
        ? h("div", { style: { fontSize: "12.5px", color: B.textMut, padding: "2px 0 4px" } }, "Nothing scheduled.")
        : h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
            evs.map(function(ev) { return h(EventCard, { key: ev.id, ev: ev, colors: props.colors, today: props.today, onOpen: ctx.openProject, wrap: true }); })),
      active.length > 0 && h("div", { style: Object.assign({}, CAPS, { margin: "20px 0 6px" }) }, "Active projects \u00b7 " + active.length),
      active.map(function(sp) {
        var p = sp.project, color = props.colors[p.id] || B.textMut, co = companyName(p), gone = isCancelled(p);
        return h("div", { key: p.id, className: "ltp-cg-row", role: "button", tabIndex: 0, onClick: function() { ctx.openProject(p.id, "overview"); },
          onKeyDown: function(e) { if (e.key === "Enter") ctx.openProject(p.id, "overview"); },
          style: { display: "flex", alignItems: "flex-start", gap: 9, padding: "7px 8px", margin: "0 -8px", borderRadius: 8, cursor: "pointer", opacity: gone ? 0.55 : 1 } },
          h("span", { "aria-hidden": true, style: { width: 4, alignSelf: "stretch", borderRadius: 2, background: color, flexShrink: 0 } }),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", { style: { fontSize: "12.5px", fontWeight: 600, color: B.text, lineHeight: 1.3, overflowWrap: "anywhere", textDecoration: gone ? "line-through" : "none" } }, p.name),
            h("div", { style: Object.assign({ fontSize: "11px", color: B.textMut, marginTop: 1 }, ELLIPSIS) },
              [co, C.spanLabel(sp.start, sp.end, y)].filter(Boolean).join(" \u00b7 "))),
          h("span", { style: { fontSize: "10.5px", color: busy[p.id] ? B.textSec : B.textMut, flexShrink: 0, paddingTop: 2, whiteSpace: "nowrap" } },
            busy[p.id] ? busy[p.id] + (busy[p.id] === 1 ? " call" : " calls") : "No calls"));
      }),
      h("button", { onClick: function() { ctx.openCrewWeek(iso); }, className: "ltp-cg-link",
        style: { marginTop: 18, background: "none", border: "none", padding: 0, color: B.textSec, fontSize: "12px", fontWeight: 600, cursor: "pointer" } }, "Crew schedule for this week \u2192"));
  }

  function DayPanel(props) {
    var iso = props.iso, ctx = props.ctx, p = C.parts(iso), isToday = iso === props.today;
    return h("aside", { "aria-label": "Day details", style: Object.assign({}, PANEL, { width: 320, flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 0 }) },
      h("div", { style: { padding: "12px 12px 12px 16px", borderBottom: "1px solid " + B.border, display: "flex", alignItems: "center", gap: 6, flexShrink: 0 } },
        h("div", { style: { flex: 1, minWidth: 0 } },
          h("div", { style: Object.assign({}, CAPS, { color: isToday ? B.accentSoft : B.textMut }) }, C.DAYS[C.dow(iso)] + (isToday ? " \u00b7 Today" : "")),
          h("div", { style: { fontSize: "17px", fontWeight: 700, color: B.text, marginTop: 2, letterSpacing: "-0.01em" } }, C.MONTHS[p.m] + " " + p.d + ", " + p.y)),
        h(IconBtn, { label: "Previous day", onClick: function() { ctx.openDay(C.addDays(iso, -1)); }, style: { width: 28, height: 28 } }, Chevron("left")),
        h(IconBtn, { label: "Next day", onClick: function() { ctx.openDay(C.addDays(iso, 1)); }, style: { width: 28, height: 28 } }, Chevron("right")),
        h(IconBtn, { label: "Close", onClick: ctx.closeDay, style: { width: 28, height: 28, border: "none", fontSize: "15px" } }, "\u2715")),
      h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: "14px 16px 18px" } },
        h(DayAgenda, { iso: iso, model: props.model, colors: props.colors, today: props.today, ctx: ctx })));
  }

  // ── Phone ─────────────────────────────────────────────────────────────────
  // Seven columns of readable text do not fit a phone, so the month is a grid
  // of day numbers with a dot per project that has a call that day, and the
  // day you tap is spelled out underneath.
  function MobileCalendar(props) {
    var ctx = props.ctx, model = props.model, weeks = props.weeks, sel = props.selected;
    return h("div", { style: { display: "flex", flexDirection: "column" } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 12 } },
        h(IconBtn, { label: "Previous month", onClick: function() { ctx.step(-1); }, style: { width: 40, height: 40 } }, Chevron("left")),
        h("h2", { style: { flex: 1, textAlign: "center", fontSize: "17px", fontWeight: 700, color: B.text, margin: 0 } }, props.title),
        h(IconBtn, { label: "Next month", onClick: function() { ctx.step(1); }, style: { width: 40, height: 40 } }, Chevron("right"))),
      // Wraps instead of scrolling sideways: a scrolling strip would clip the
      // project filter's dropdown.
      h("div", { style: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 } },
        // First in the row: its dropdown opens from the button's left edge,
        // and only from the screen's own left edge does it fit a phone.
        h(ProjectFilter, { rows: props.filterRows, hidden: ctx.hidden, onChange: ctx.setHidden, colors: props.colors, refYear: props.refYear, alignLeft: true }),
        h(TextBtn, { onClick: ctx.goToday, style: { height: 36 } }, "Today"),
        LAYERS.map(function(l) {
          var on = ctx.layers[l.k] !== false;
          return h(TextBtn, { key: l.k, pressed: on, onClick: function() { var next = Object.assign({}, ctx.layers); next[l.k] = !on; ctx.setLayers(next); },
            style: { height: 36, padding: "0 12px", background: on ? B.raised : "transparent", color: on ? B.text : B.textMut } }, layerGlyph(l.k, on), l.l);
        })),
      h("div", { style: Object.assign({}, PANEL, { padding: "8px 6px 6px" }) },
        h("div", { style: { display: "grid", gridTemplateColumns: "repeat(7, 1fr)", marginBottom: 4 } },
          DOW.map(function(d, i) { return h("div", { key: i, style: Object.assign({}, CAPS, { textAlign: "center", fontSize: "10px" }) }, d[0]); })),
        weeks.map(function(week) {
          return h("div", { key: week[0], style: { display: "grid", gridTemplateColumns: "repeat(7, 1fr)" } },
            week.map(function(iso) {
              var evs = model.byDay[iso] || [], inMonth = C.sameMonth(iso, props.anchor), isToday = iso === props.today, on = iso === sel;
              var seen = {}, dots = [];
              evs.forEach(function(ev) { var k = ev.kind === "meeting" ? "m" : ev.project.id; if (!seen[k]) { seen[k] = 1; dots.push(ev.kind === "meeting" ? B.info : props.colors[ev.project.id]); } });
              return h("button", { key: iso, onClick: function() { ctx.selectDay(iso); }, "aria-pressed": on, "aria-label": C.MON[C.parts(iso).m] + " " + C.parts(iso).d + (evs.length ? ", " + evs.length + " scheduled" : ""), className: "ltp-tap",
                style: { height: 48, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-start", gap: 3, padding: "4px 0 0", background: "transparent", border: "none", cursor: "pointer" } },
                h("span", { style: { width: 30, height: 30, borderRadius: 15, display: "flex", alignItems: "center", justifyContent: "center", fontSize: "14px", fontWeight: isToday || on ? 700 : 500, fontVariantNumeric: "tabular-nums",
                  background: on ? B.accent : "transparent", boxShadow: isToday && !on ? "inset 0 0 0 1.5px " + B.accent : "none",
                  color: on ? B.btnInk : isToday ? B.accentSoft : inMonth ? B.text : B.textMut, opacity: inMonth || on ? 1 : 0.6 } }, C.parts(iso).d),
                h("span", { style: { display: "flex", gap: 3, height: 5, alignItems: "center" } },
                  dots.slice(0, 4).map(function(c, di) { return h("span", { key: di, style: { width: 5, height: 5, borderRadius: "50%", background: c, opacity: inMonth ? 1 : 0.5 } }); })));
            }));
        })),
      h("div", { style: { margin: "16px 2px 0" } },
        h("div", { style: { display: "flex", alignItems: "baseline", gap: 8, marginBottom: 12 } },
          h("span", { style: { fontSize: "16px", fontWeight: 700, color: B.text } }, C.DAYS[C.dow(sel)] + ", " + C.MON[C.parts(sel).m] + " " + C.parts(sel).d),
          sel === props.today && h("span", { style: Object.assign({}, CAPS, { color: B.accentSoft }) }, "Today")),
        h(DayAgenda, { iso: sel, model: model, colors: props.colors, today: props.today, ctx: ctx })));
  }

  // ── The screen ────────────────────────────────────────────────────────────
  window.CalendarGrid = function({ ctx }) {
    var isMobile = window.LTP_useIsMobile();
    var today = C.today();
    var hover = useHoverCard();
    var view = isMobile ? "month" : ctx.view, anchor = ctx.anchor;

    var weeks = view === "week" ? [C.weekOf(anchor)] : C.monthWeeks(anchor);
    var ap = C.parts(anchor);
    var from = view === "list" ? C.fromParts(ap.y, ap.m, 1) : weeks[0][0];
    var to = view === "list" ? C.fromParts(ap.y, ap.m + 1, 0) : weeks[weeks.length - 1][6];

    var colors = useMemo(function() { return C.assignColors(ctx.projects); }, [ctx.projects]);
    var model = useMemo(function() { return C.build(ctx.projects, from, to, { hidden: ctx.hidden, layers: ctx.layers }); },
      [ctx.projects, from, to, ctx.hidden, ctx.layers]);
    // The filter lists every job touching these dates, hidden or not.
    var filterRows = useMemo(function() {
      var all = C.build(ctx.projects, from, to, {}), seen = {}, rows = [];
      all.spans.forEach(function(sp) { seen[sp.project.id] = 1; rows.push({ project: sp.project, span: { start: sp.start, end: sp.end } }); });
      Object.keys(all.byDay).forEach(function(d) {
        all.byDay[d].forEach(function(ev) { if (!seen[ev.project.id]) { seen[ev.project.id] = 1; rows.push({ project: ev.project, span: C.projectSpan(ev.project) }); } });
      });
      return rows;
    }, [ctx.projects, from, to]);

    // A card whose bar has just been swapped out from under the pointer (a new
    // month, another view, the panel opening) never gets its mouseleave.
    useEffect(function() { hover.hide(); }, [view, from, ctx.day]);   // eslint-disable-line react-hooks/exhaustive-deps

    var title = view === "week" ? C.weekTitle(weeks[0]) : C.monthTitle(anchor);
    var shared = { model: model, colors: colors, today: today, ctx: ctx };

    if (isMobile) {
      // The day spelled out under the grid: the one in the URL, else the one
      // tapped, else today (or the 1st of another month).
      var sel = ctx.day || ctx.selected;
      if (!sel || sel < weeks[0][0] || sel > weeks[weeks.length - 1][6]) sel = C.sameMonth(today, anchor) ? today : C.fromParts(ap.y, ap.m, 1);
      return h(MobileCalendar, Object.assign({ weeks: weeks, anchor: anchor, selected: sel, title: title, filterRows: filterRows, refYear: ap.y }, shared));
    }

    var body = view === "week" ? h(WeekView, Object.assign({ week: weeks[0], hover: hover.bind, onScroll: hover.hide }, shared))
             : view === "list" ? h(ListView, Object.assign({ from: from, to: to, hover: hover.bind, onScroll: hover.hide }, shared))
             : h(MonthView, Object.assign({ weeks: weeks, anchor: anchor, hover: hover.bind, onScroll: hover.hide }, shared));
    return h("div", { className: "ltp-cg", style: { display: "flex", flexDirection: "column", minHeight: 0 } },
      h(Toolbar, { ctx: ctx, title: title, filterRows: filterRows, colors: colors, refYear: ap.y }),
      h("div", { style: { flex: 1, minHeight: 0, display: "flex", gap: 12 } },
        body,
        ctx.day && h(DayPanel, Object.assign({ iso: ctx.day }, shared, { model: dayModel(ctx, model, from, to) }))),
      h(HoverCard, { card: hover.card, colors: colors, today: today, refYear: ap.y }));
  };

  // The day panel can be stepped past the edge of the grid's window (‹ › in
  // its header, or a bookmarked day): build just that day when it is outside.
  function dayModel(ctx, model, from, to) {
    if (ctx.day >= from && ctx.day <= to) return model;
    return C.build(ctx.projects, ctx.day, ctx.day, { hidden: ctx.hidden, layers: ctx.layers });
  }
})();
