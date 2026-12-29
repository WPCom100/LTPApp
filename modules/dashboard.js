// Dashboard — what needs attention, where the money is, and what is on.
//
// Top to bottom: Needs attention, four figures (cash, owed, income this month,
// net profit this year), Projects (in progress / ended and not billed / coming
// up), Quotes (awaiting a reply / declined), Profit & loss, Income by type and
// Top clients.
//
// This file only draws. Every sentence and number on the screen is decided in
// components/dashboard-model.js (window.LTP_DASH), which tests/test_dashboard_model.js
// drives under Node. The app's own records come in as props; the QuickBooks
// figures (cash, bills, profit & loss, income by type, top clients) come from
// GET /api/qbo/dashboard, admin-only and cached on the server for ten minutes.
// Someone who is not an admin, or a company not connected to QuickBooks, gets
// the dashboard without those sections rather than an error.
(function() {
  var h = React.createElement, useState = React.useState, useEffect = React.useEffect, useRef = React.useRef, useMemo = React.useMemo;

  // Chart inks. Income and costs are a categorical pair, profit and loss a
  // second one; each is told apart by position and a labelled legend as well as
  // hue, and the pairs were checked against the dark surface for colour-blind
  // separation. Text never wears them.
  var INK = { income: "#EF5822", costs: "#338CED", gain: "#2FB5A0", loss: "#E8695F", zero: "#4A5C67", total: "#5B6F7B", tip: "#3D505C" };

  function rgba(hex, a) {
    return "rgba(" + parseInt(hex.slice(1, 3), 16) + "," + parseInt(hex.slice(3, 5), 16) + "," + parseInt(hex.slice(5, 7), 16) + "," + a + ")";
  }

  // ── Icons ────────────────────────────────────────────────────────────────
  var ICONS = {
    crew: [["circle", { cx: 9, cy: 8, r: 3.2 }], ["path", { d: "M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6" }], ["path", { d: "M17 8v6M14 11h6" }]],
    draft: [["path", { d: "M6 3h8l4 4v14H6z" }], ["path", { d: "M14 3v4h4" }], ["path", { d: "M9 13h6M9 17h4" }]],
    clock: [["circle", { cx: 12, cy: 12, r: 9 }], ["path", { d: "M12 7v5l3 2" }]],
    quote: [["path", { d: "M5 4h14v16l-3.5-2-3.5 2-3.5-2L5 20z" }], ["path", { d: "M9 9h6M9 13h6" }]],
    warn: [["path", { d: "M12 4 2.8 20h18.4z" }], ["path", { d: "M12 10v4.5M12 17.4v.1" }]],
    refresh: [["path", { d: "M20 12a8 8 0 1 1-2.6-5.9" }], ["path", { d: "M20 4v5h-5" }]],
    up: [["path", { d: "M12 19V5M6 11l6-6 6 6" }]],
    down: [["path", { d: "M12 5v14M6 13l6 6 6-6" }]],
    arrow: [["path", { d: "M5 12h14M13 6l6 6-6 6" }]],
  };
  function Icon(name, color, size) {
    return h("svg", { "aria-hidden": "true", width: size || 20, height: size || 20, viewBox: "0 0 24 24", fill: "none", stroke: color, strokeWidth: 2,
      strokeLinecap: "round", strokeLinejoin: "round", style: { flexShrink: 0 } },
      ICONS[name].map(function(p, i) { return h(p[0], Object.assign({ key: i }, p[1])); }));
  }

  // ── Small pieces ─────────────────────────────────────────────────────────
  function Panel(props) {
    var B = window.LTP_THEME;
    return h("section", { "aria-label": props.label, style: Object.assign({ background: B.surface, border: "1px solid " + B.border, borderRadius: "12px",
      padding: props.pad + "px", boxSizing: "border-box", minWidth: 0 }, props.style) }, props.children);
  }
  function Title(text) {
    var B = window.LTP_THEME;
    return h("h2", { style: { margin: 0, fontSize: "18px", fontWeight: 700, color: B.text, letterSpacing: "-0.01em" } }, text);
  }
  function Count(n) {
    var B = window.LTP_THEME;
    return h("span", { style: { fontSize: "13px", fontWeight: 600, color: B.textSec, background: B.raised, borderRadius: "999px", padding: "2px 9px" } }, n);
  }
  function GroupHead(title, count, total) {
    var B = window.LTP_THEME;
    return h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, margin: "0 0 4px", minHeight: 23 } },
      h("div", { style: { display: "flex", alignItems: "center", gap: 8 } },
        h("h3", { style: { margin: 0, fontSize: "14px", fontWeight: 700, color: B.text } }, title),
        count != null && Count(count)),
      total != null && h("span", { style: { fontSize: "14px", fontWeight: 600, color: B.textSec, fontVariantNumeric: "tabular-nums" } }, total));
  }
  function Empty(text) {
    var B = window.LTP_THEME;
    return h("p", { style: { margin: 0, padding: "9px 0", borderTop: "1px solid " + B.border, fontSize: "14px", color: B.textSec } }, text);
  }
  function CatBadge(label) {
    var hex = (window.LTP_CAT_COLORS || {})[label];
    if (!label || !hex) return null;
    return h("span", { style: { display: "inline-block", fontSize: "13px", fontWeight: 600, lineHeight: 1, padding: "5px 9px", borderRadius: "6px", whiteSpace: "nowrap", flexShrink: 0,
      color: hex, background: rgba(hex, 0.12), border: "1px solid " + rgba(hex, 0.35) } }, label);
  }
  // Buttons. `kind` "primary" wears the brand gradient; everything else is the
  // quiet outline. Heights grow to a 44px touch target on a phone.
  function Btn(label, onClick, o) {
    var B = window.LTP_THEME; o = o || {};
    var primary = o.kind === "primary";
    return h("button", { type: "button", onClick: onClick, disabled: !!o.disabled, "aria-label": o.aria, "aria-pressed": o.pressed,
      className: "ltp-dash-btn " + (primary ? "ltp-dash-primary" : "ltp-dash-quiet"),
      style: Object.assign({ fontFamily: "inherit", cursor: o.disabled ? "default" : "pointer", boxSizing: "border-box", minHeight: o.height || 36, padding: "0 14px", borderRadius: "8px",
        fontSize: "14px", fontWeight: 700, whiteSpace: "nowrap", flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 7,
        opacity: o.disabled ? 0.6 : 1 },
        primary ? { background: B.gradBtn, color: B.btnInk, border: "1px solid transparent", boxShadow: "0 2px 10px rgba(239,88,34,0.22)" }
                : { background: "transparent", color: B.text, border: "1px solid " + B.border }, o.style) }, label);
  }
  // A name that opens something. A real link, so it can be opened in a new tab,
  // routed through the app's navigate so the unsaved-changes guard still runs.
  function Go(to, children, style, aria, plain) {
    var attrs = { href: "#/" + to, "aria-label": aria, className: plain ? "ltp-dash-row" : "ltp-dash-link",
      onClick: function(e) { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return; e.preventDefault(); window.LTPRouter.navigate(to); },
      style: Object.assign({ color: "inherit", textDecoration: "none" }, style) };
    return h.apply(null, ["a", attrs].concat(children));
  }

  // ── QuickBooks figures ───────────────────────────────────────────────────
  // Kept between visits to the dashboard so coming back to it paints at once;
  // the request still goes out, and the server decides whether to ask
  // QuickBooks again (it caches for ten minutes; Refresh insists).
  var kept = { qbo: null, payouts: null };

  function getJSON(url) {
    return fetch(url, { credentials: "include" }).then(function(r) {
      return r.json().catch(function() { return null; }).then(function(body) { return { ok: r.ok, status: r.status, body: body }; });
    });
  }

  // status: "hidden" (not an admin) | "loading" | "ready" | "off" (not connected) | "error".
  function useQuickBooks(isAdmin) {
    var alive = useRef(true);
    useEffect(function() { alive.current = true; return function() { alive.current = false; }; }, []);
    var first = !isAdmin ? { status: "hidden" } : (kept.qbo ? { status: "ready", data: kept.qbo } : { status: "loading" });
    var pair = useState(first), st = pair[0], setSt = pair[1];
    var busyPair = useState(false), busy = busyPair[0], setBusy = busyPair[1];
    function failed(message) {
      setSt(function(prev) { return prev.data ? { status: "ready", data: prev.data, problem: message } : { status: "error", problem: message }; });
    }
    function load(refresh) {
      if (!isAdmin) return;
      setBusy(true);
      getJSON("/api/qbo/dashboard" + (refresh ? "?refresh=true" : "")).then(function(res) {
        if (!alive.current) return;
        if (res.status === 401 || res.status === 403) { kept.qbo = null; setSt({ status: "hidden" }); return; }
        if (!res.ok || !res.body) { failed("QuickBooks did not answer. These are the last figures it sent."); return; }
        if (res.body.connected === false) { kept.qbo = null; setSt({ status: "off", reason: res.body.reason }); return; }
        kept.qbo = res.body; setSt({ status: "ready", data: res.body });
      }).catch(function() {
        if (alive.current) failed("Could not reach the server. These are the last figures it sent.");
      }).then(function() { if (alive.current) setBusy(false); });
    }
    useEffect(function() { if (isAdmin) load(false); else { kept.qbo = null; kept.payouts = null; setSt({ status: "hidden" }); } }, [isAdmin]);
    return { st: st, busy: busy, load: load };
  }

  // Payouts not yet in QuickBooks after a pay period (admin-only), and the
  // crew requests that changed without this window touching them.
  function useExtras(isAdmin) {
    var p = useState(isAdmin ? kept.payouts : null), payouts = p[0], setPayouts = p[1];
    var c = useState([]), crewRequests = c[0], setCrewRequests = c[1];
    useEffect(function() {
      var alive = true;
      if (isAdmin) getJSON("/api/qbo/payouts/pending").then(function(res) {
        if (alive && res.ok && res.body) { kept.payouts = res.body; setPayouts(res.body); }
      }).catch(function() {});
      getJSON("/api/crew-requests").then(function(res) {
        if (alive && res.ok && Array.isArray(res.body)) setCrewRequests(res.body);
      }).catch(function() {});
      return function() { alive = false; };
    }, [isAdmin]);
    return { payouts: payouts, crewRequests: crewRequests };
  }

  // ── Needs attention ──────────────────────────────────────────────────────
  var ATTENTION_ROWS = 8;
  function Attention(props) {
    var B = window.LTP_THEME, rows = props.rows, ph = props.isMobile, nav = window.LTPRouter.navigate;
    var morePair = useState(false), showAll = morePair[0], setShowAll = morePair[1];
    var shown = showAll ? rows : rows.slice(0, ATTENTION_ROWS);
    function tile(r) {
      var col = r.tone === "danger" ? B.danger : B.warn;
      return h("span", { style: { width: 32, height: 32, borderRadius: "8px", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, background: rgba(col, 0.12) } }, Icon(r.icon, col, 18));
    }
    var head = h("div", { style: { display: "flex", alignItems: "center", gap: 10 } }, Title("Needs attention"),
      rows.length > 0 && h("span", { style: { fontSize: "13px", fontWeight: 700, color: B.btnInk, background: B.accent, borderRadius: "999px", minWidth: 22, height: 22, padding: "0 6px", boxSizing: "border-box",
        display: "inline-flex", alignItems: "center", justifyContent: "center" } }, rows.length));
    var body;
    if (!rows.length) {
      body = h("p", { style: { margin: "10px 0 0", fontSize: "14px", color: B.textSec } }, "Nothing needs you right now.");
    } else if (ph) {
      body = h("ul", { style: { listStyle: "none", margin: "6px 0 -10px", padding: 0 } }, shown.map(function(r, i) {
        return h("li", { key: r.id, style: { borderTop: i ? "1px solid " + B.border : "none" } },
          Go(r.action.to, [tile(r),
            h("span", { style: { flex: 1, minWidth: 0, display: "block" } },
              h("span", { style: { display: "block", fontSize: "15px", fontWeight: 600, color: B.text } }, r.title),
              r.sub && h("span", { style: { display: "block", marginTop: 2, fontSize: "14px", lineHeight: 1.4, color: B.textSec } }, r.sub)),
            h("span", { style: { display: "flex" } }, Icon("arrow", B.textSec, 18))],
            { minHeight: 44, padding: "10px 0", display: "flex", gap: 12, alignItems: "center" }, r.title + ". " + r.action.label, true));
      }));
    } else {
      body = h("ul", { style: { listStyle: "none", margin: "14px 0 0", padding: 0, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 520px), 1fr))", gap: "8px 12px" } }, shown.map(function(r, i) {
        return h("li", { key: r.id, style: { background: rgba(B.raised, 0.55), borderRadius: "10px", padding: "9px 10px 9px 12px", display: "flex", gap: 12, alignItems: "center", minWidth: 0 } },
          tile(r),
          h("div", { style: { flex: 1, minWidth: 0 } },
            h("div", { style: { fontSize: "15px", fontWeight: 600, color: B.text } }, r.title),
            r.sub && h("div", { style: { marginTop: 1, fontSize: "14px", lineHeight: 1.4, color: B.textSec } }, r.sub)),
          // The first row is the most pressing one; it alone gets the loud button.
          Btn(r.action.label, function() { nav(r.action.to); }, { kind: i === 0 ? "primary" : "ghost", height: 32, style: { minWidth: 122 } }));
      }));
    }
    return h(Panel, { pad: ph ? 16 : 22, label: "Needs attention" }, head, body,
      rows.length > ATTENTION_ROWS && h("div", { style: { marginTop: ph ? 18 : 12 } },
        Btn(showAll ? "Show fewer" : "Show " + (rows.length - ATTENTION_ROWS) + " more", function() { setShowAll(!showAll); }, { height: ph ? 44 : 32 })));
  }

  // ── The four figures ─────────────────────────────────────────────────────
  function statBox(ph, extra) {
    var B = window.LTP_THEME;
    return Object.assign({ background: B.surface, border: "1px solid " + B.border, borderRadius: "12px", padding: ph ? "14px" : "18px 20px", boxSizing: "border-box", minWidth: 0 }, extra);
  }
  function statLabel(text) {
    var B = window.LTP_THEME;
    return h("div", { style: { fontSize: "14px", fontWeight: 600, color: B.textSec } }, text);
  }
  function statValue(text, ph) {
    var B = window.LTP_THEME;
    return h("div", { style: { fontSize: ph ? "26px" : "32px", fontWeight: 700, lineHeight: 1.1, letterSpacing: "-0.02em", color: B.text, marginBottom: 4, fontVariantNumeric: "tabular-nums" } }, text);
  }
  function statLine(label, value, ph, key, wrap) {
    var B = window.LTP_THEME;
    if (value == null) return h("div", { key: key, style: { fontSize: ph ? "13px" : "14px", lineHeight: 1.4, color: B.textSec } }, label);
    return h("div", { key: key, style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10, fontSize: ph ? "13px" : "14px", lineHeight: 1.4, color: B.textSec } },
      // An account's name is cut short to fit; a label of ours wraps instead.
      h("span", { style: wrap ? { minWidth: 0 } : { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, label),
      h("span", { style: { color: B.text, fontWeight: 600, fontVariantNumeric: "tabular-nums", flexShrink: 0 } }, value));
  }
  function Stat(label, value, lines, ph, to) {
    var head = to ? Go(to, statLabel(label)) : statLabel(label);
    return h("div", { style: statBox(ph, { display: "flex", flexDirection: "column", gap: 6 }) }, head, statValue(value, ph), lines);
  }
  // Income this month and net profit this year, each with its change on the
  // same days last year and a line per earlier year.
  function HeadlineStat(hl, year, ph) {
    var B = window.LTP_THEME, D = window.LTP_DASH;
    function half(label, part, first) {
      var ch = part.change, col = ch ? (ch.up ? B.success : B.danger) : B.textSec;
      return h("div", { style: Object.assign({ flex: "1 1 0", minWidth: 0, boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 6 },
        // Side by side on the desktop; one above the other on a phone, where
        // half the card is too narrow for "2025, to Dec 29" and its amount.
        ph ? (first ? { paddingBottom: 14 } : { borderTop: "1px solid " + B.border, paddingTop: 14 })
           : (first ? { paddingRight: 20 } : { borderLeft: "1px solid " + B.border, paddingLeft: 20 })) },
        statLabel(label), statValue(D.money(part.value), ph),
        ch && h("div", { style: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: "14px", fontWeight: 700, color: col } },
          Icon(ch.up ? "up" : "down", col, 15), h("span", { className: "ltp-dash-sr" }, ch.up ? "Up " : "Down "), ch.text + " YoY"),
        part.years.map(function(y) { return statLine(y.label, D.money(y.value), false, y.year, true); }));
    }
    return h("div", { style: statBox(ph, { gridColumn: "span 2", display: "flex", flexDirection: ph ? "column" : "row" }) },
      half("Income this month", hl.income, true), half("Net profit this year", hl.net, false));
  }
  function Notice(ph, title, text, action) {
    var B = window.LTP_THEME;
    return h("div", { style: statBox(ph, { gridColumn: "span 2", display: "flex", flexDirection: "column", gap: 6, justifyContent: "center" }) },
      statLabel(title), h("div", { style: { fontSize: "14px", lineHeight: 1.45, color: B.textSec } }, text),
      action && h("div", { style: { marginTop: 6 } }, action));
  }

  // ── Projects ─────────────────────────────────────────────────────────────
  function Projects(props) {
    var B = window.LTP_THEME, g = props.groups, ph = props.isMobile, nav = window.LTPRouter.navigate;
    function sub(text) { return h("div", { style: { marginTop: 1, fontSize: "14px", lineHeight: 1.4, color: B.textSec } }, text); }
    function row(p, line, right) {
      return h("li", { key: p.id, style: { borderTop: "1px solid " + B.border, padding: (ph ? 10 : 8) + "px 0", display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px 12px" } },
        h("div", { style: { flex: "1 1 " + (ph ? "100%" : "170px"), minWidth: 0 } },
          Go("projects/" + p.id, p.name, { display: "block", fontSize: "15px", fontWeight: 600, color: B.text }), sub(line)),
        h("span", { style: { display: "flex", gap: 6, flexShrink: 0, flexWrap: "wrap" } }, right));
    }
    var small = ph ? { height: 44, style: { padding: "0 12px" } } : { height: 30, style: { padding: "0 10px", fontSize: "13px" } };
    var left = h("div", { style: ph ? null : { flex: "1 1 440px", minWidth: 0 } },
      GroupHead("In progress", g.inProgress.length),
      h("div", { style: { margin: g.ended.length ? "0 0 16px" : 0 } },
        g.inProgress.length
          ? h("ul", { style: { listStyle: "none", margin: 0, padding: 0 } }, g.inProgress.map(function(p) {
              return row(p, [p.company, p.dates].filter(Boolean).join(" \u00b7 "), CatBadge(p.category)); }))
          : Empty("Nothing is in progress today.")),
      g.ended.length > 0 && GroupHead("Ended, needs billing", g.ended.length),
      g.ended.length > 0 && h("ul", { style: { listStyle: "none", margin: 0, padding: 0 } }, g.ended.map(function(p) {
        return row(p, [p.company, p.endedLabel].filter(Boolean).join(" \u00b7 "), [
          h(React.Fragment, { key: "b" }, Btn(p.billing.label, function() { nav(p.billing.to); }, small)),
          h(React.Fragment, { key: "c" }, Btn("Mark complete", function() { props.onComplete(p); }, small))]);
      })));

    var right = h("div", { style: ph ? { marginTop: 20 } : { flex: "1 1 440px", minWidth: 0 } },
      GroupHead("Coming up"),
      !g.upcoming.length ? Empty("Nothing is scheduled to start.") : h("ul", { style: { listStyle: "none", margin: 0, padding: 0 } }, g.upcoming.map(function(p) {
        var chip = p.crew && h("button", { type: "button", className: "ltp-dash-btn", onClick: function() { nav(p.crew.to); },
          style: { fontFamily: "inherit", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 6, minHeight: ph ? 44 : 28, padding: "0 10px", fontSize: "13px", fontWeight: 700, whiteSpace: "nowrap",
            flexShrink: 0, color: B.warn, background: rgba(B.warn, 0.10), border: "1px solid " + rgba(B.warn, 0.32), borderRadius: "7px" } }, Icon("warn", B.warn, 15), p.crew.label);
        if (ph) {
          return h("li", { key: p.id, style: { borderTop: "1px solid " + B.border, padding: "10px 0" } },
            h("div", { style: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 } },
              Go("projects/" + p.id, p.name, { minWidth: 0, fontSize: "15px", fontWeight: 600, color: B.text }), CatBadge(p.category)),
            h("div", { style: { marginTop: 2, fontSize: "14px", lineHeight: 1.4, color: B.textSec } },
              h("span", { style: { fontWeight: 600, color: B.text } }, p.dates), p.company ? " \u00b7 " + p.company : ""),
            chip && h("div", { style: { marginTop: 8 } }, chip));
        }
        return h("li", { key: p.id, style: { borderTop: "1px solid " + B.border, minHeight: 42, boxSizing: "border-box", padding: "6px 0", display: "flex", alignItems: "center", gap: 14 } },
          h("span", { style: { flex: "0 0 98px", fontSize: "14px", fontWeight: 600, color: B.text, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" } }, p.dates),
          Go("projects/" + p.id, [h("span", { style: { fontSize: "15px", fontWeight: 600, color: B.text } }, p.name),
            p.company ? h("span", { style: { fontSize: "14px", color: B.textSec } }, " \u00b7 " + p.company) : null],
            { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, p.name),
          chip, CatBadge(p.category));
      })));

    return h(Panel, { pad: ph ? 16 : 22, label: "Projects" }, Title("Projects"),
      ph ? h("div", { style: { marginTop: 16 } }, left, right)
         : h("div", { style: { display: "flex", flexWrap: "wrap", gap: "20px 40px", marginTop: 16 } }, left, right));
  }

  // ── Quotes ───────────────────────────────────────────────────────────────
  function Quotes(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, g = props.groups, ph = props.isMobile;
    var hasDeclined = g.declined.length > 0;
    function amount(v) { return h("span", { style: { fontSize: "15px", fontWeight: 700, color: B.text, fontVariantNumeric: "tabular-nums", flexShrink: 0 } }, D.money(v)); }
    function name(q) { return Go("quotes/" + q.id, q.name, { display: "block", minWidth: 0, fontSize: "15px", fontWeight: 600, color: B.text }); }
    var left = h("div", { style: ph ? null : { flex: "7 1 500px", minWidth: 0 } },
      GroupHead("Awaiting a reply", g.awaiting.length, g.awaiting.length ? D.money(g.awaitingTotal) : null),
      !g.awaiting.length ? Empty("No quotes are waiting on a client.")
        // With nothing declined beside it, the list takes the full width in two columns.
        : h("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "grid", columnGap: 40,
            gridTemplateColumns: (ph || hasDeclined || g.awaiting.length < 2) ? "minmax(0, 1fr)" : "repeat(auto-fit, minmax(min(100%, 520px), 1fr))" } },
          g.awaiting.map(function(q) {
            return h("li", { key: q.id, style: { borderTop: "1px solid " + B.border, padding: "9px 0", display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 } },
              h("div", { style: { minWidth: 0 } }, name(q),
                h("div", { style: { marginTop: 1, fontSize: "14px", lineHeight: 1.4, color: B.textSec } },
                  [q.client, q.sentLabel].filter(Boolean).join(" \u00b7 "),
                  q.expiryLabel && (q.client || q.sentLabel) ? " \u00b7 " : "",
                  q.expiryLabel && h("span", { style: (q.expired || q.expiringSoon) ? { fontWeight: 600, color: B.warn, whiteSpace: "nowrap" } : { whiteSpace: "nowrap" } }, q.expiryLabel))),
              amount(q.total));
          })));
    var small = { height: ph ? 44 : 28, style: { padding: "0 10px", borderRadius: "7px", fontSize: "13px" } };
    var right = hasDeclined && h("div", { style: ph ? { marginTop: 22 } : { flex: "5 1 400px", minWidth: 0 } },
      GroupHead("Declined", g.declined.length, D.money(g.declinedTotal)),
      h("ul", { style: { listStyle: "none", margin: 0, padding: 0 } }, g.declined.map(function(q) {
        return h("li", { key: q.id, style: { borderTop: "1px solid " + B.border, padding: "9px 0" } },
          h("div", { style: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 } }, name(q), amount(q.total)),
          h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "6px 10px", marginTop: ph ? 8 : 3 } },
            h("span", { style: { fontSize: "14px", lineHeight: 1.4, color: B.textSec } }, q.client),
            h("span", { style: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, marginLeft: "auto" } },
              Btn("Move back to draft", function() { props.onReopen(q); }, small),
              Btn("Dismiss", function() { props.onDismiss(q); }, Object.assign({ aria: "Dismiss " + q.name }, small)))));
      })));
    return h(Panel, { pad: ph ? 16 : 22, label: "Quotes" }, Title("Quotes"),
      ph ? h("div", { style: { marginTop: 16 } }, left, right)
         : h("div", { style: { display: "flex", flexWrap: "wrap", gap: "24px 40px", marginTop: 16 } }, left, right));
  }

  // ── Profit & loss ────────────────────────────────────────────────────────
  var PL_ROWS = [["Income", "income", false], ["Direct job costs", "direct", false], ["Gross profit", "gross", true], ["Overhead", "overhead", false], ["Other, net", "other", false]];

  // The period so far against last year: the same days for a month or a
  // quarter, the whole year for the year view (see LTP_DASH.plPeriod; the
  // column heading says which). On the desktop its
  // heading rule sits level with the chart's top gridline beside it: the
  // heading row is 45px tall including its 1px rule, and the chart's title row
  // is 30px plus a 14px gap (see PLChart).
  function PLTable(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, pl = props.pl, ph = props.isMobile;
    var compare = pl.prevYear != null, showChange = compare && !ph;
    var cols = !compare ? ["60%", "40%"] : (ph ? ["40%", "30%", "30%"] : ["31%", "23%", "23%", "23%"]);
    var rule = "1px solid " + B.border, totalRule = "2px solid " + INK.total, pad = "11px 0 11px 10px";
    function th(text, width, align) {
      return h("th", { scope: "col", style: Object.assign({ width: width, padding: "0 0 10px " + (align === "left" ? "0" : "10px"), textAlign: align || "right", verticalAlign: "bottom", fontSize: "13px", fontWeight: 600,
        lineHeight: 1.3, color: B.textSec, borderBottom: rule }, ph ? null : { height: 45, boxSizing: "border-box" }) }, text);
    }
    function cell(text, o) {
      return h("td", { style: Object.assign({ padding: o.last ? "11px 0 22px 10px" : pad, textAlign: "right", fontSize: "14px", fontWeight: o.bold ? 700 : 500, color: o.muted ? B.textSec : B.text, fontVariantNumeric: "tabular-nums", borderBottom: rule }, o.style) }, text);
    }
    function changeCell(r, o) {
      return cell([h("div", { key: "a" }, D.signed(r.change)), h("div", { key: "p", style: { fontSize: "13px", fontWeight: 500, color: B.textSec } }, r.pct || "\u00a0")], o);
    }
    // The last row before the total gives the thick rule some air above it.
    var noRule = { borderBottom: "none" };
    var body = PL_ROWS.map(function(def, i) {
      var r = pl.rows[def[1]], last = i === PL_ROWS.length - 1, sx = last ? noRule : null;
      return h("tr", { key: def[1] },
        h("th", { scope: "row", style: Object.assign({ padding: last ? "11px 0 22px" : "11px 0", textAlign: "left", fontSize: "14px", fontWeight: def[2] ? 700 : 500, color: B.text, borderBottom: rule }, sx) }, def[0]),
        cell(D.money(r.cur), { bold: def[2], style: sx, last: last }),
        compare && cell(D.money(r.prev), { bold: def[2], muted: true, style: sx, last: last }),
        showChange && changeCell(r, { bold: def[2], style: sx, last: last }));
    });
    var net = pl.rows.net, total = { borderTop: totalRule, borderBottom: "none", padding: "12px 0 0 10px", fontSize: "16px" };
    return h("table", { style: { width: "100%", borderCollapse: "separate", borderSpacing: 0, tableLayout: "fixed" } },
      h("caption", { className: "ltp-dash-sr" }, "Profit and loss, " + pl.head + (compare ? ", against " + (pl.prevWhole ? "all of " + pl.prevYear : pl.prevHead) : "")),
      h("thead", null, h("tr", null, th("\u00a0", cols[0], "left"), th(pl.head, cols[1]), compare && th(pl.prevHead, cols[2]), showChange && th("Change", cols[3]))),
      h("tbody", null, body),
      h("tfoot", null, h("tr", null,
        h("th", { scope: "row", style: { borderTop: totalRule, padding: "12px 0 0", textAlign: "left", fontSize: "16px", fontWeight: 700, color: B.text } }, "Net profit"),
        cell(D.money(net.cur), { bold: true, style: total }),
        compare && cell(D.money(net.prev), { bold: true, muted: true, style: total }),
        showChange && changeCell(net, { bold: true, style: total }))));
  }

  function Swatch(color) { return h("span", { style: { width: 10, height: 10, borderRadius: "3px", background: color, flexShrink: 0 } }); }
  function Legend(color, text) {
    var B = window.LTP_THEME;
    return h("span", { style: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: "13px", color: B.textSec, whiteSpace: "nowrap" } }, Swatch(color), text);
  }
  function ChartTitle(text) {
    var B = window.LTP_THEME;
    return h("span", { style: { fontSize: "14px", fontWeight: 700, color: B.text, whiteSpace: "nowrap" } }, text);
  }

  // Income beside costs for each month of the year, and under it the month's
  // net profit either side of zero. Two charts on one scale, never two scales
  // on one chart. Hover (or tab to) a month for its figures; on a phone, tap.
  function PLChart(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, c = props.chart, ph = props.isMobile;
    var topH = ph ? 110 : 160, scale = topH / c.max;
    var gap = 46, up = Math.round(c.netUp * scale), dn = c.netDown > 0 ? Math.round(c.netDown * scale) + 6 : 6;
    var zero = topH + gap + up, total = zero + dn, axw = 44, bw = ph ? 8 : 14, nw = ph ? 12 : 20;
    var lastHas = -1; c.months.forEach(function(m) { if (m.has) lastHas = m.index; });
    var hoverPair = useState(-1), hover = hoverPair[0], setHover = hoverPair[1];
    var pickPair = useState(-1), picked = pickPair[0], setPicked = pickPair[1];
    var sel = picked >= 0 && c.months[picked].has ? picked : lastHas;

    function gridline(y, label, strong, key) {
      return h(React.Fragment, { key: key },
        h("div", { style: { position: "absolute", left: axw, right: 0, top: y, height: 1, background: strong ? INK.zero : B.border } }),
        h("div", { style: { position: "absolute", left: 0, top: y - 9, width: axw - 8, textAlign: "right", fontSize: "13px", lineHeight: "18px", color: B.textSec, fontVariantNumeric: "tabular-nums" } }, label));
    }
    var grid = c.ticks.filter(function(v, i) { return !ph || i % 2 === 0; }).map(function(v) { return gridline(Math.round(topH - v * scale), D.axisLabel(v), v === 0, "t" + v); })
      .concat(c.netTicks.map(function(v) { return gridline(Math.round(zero - v * scale), D.axisLabel(v), v === 0, "n" + v); }));

    function tipRow(swatch, label, value, o) {
      o = o || {};
      return h("span", { style: Object.assign({ display: "flex", justifyContent: "space-between", gap: 10 }, o.style) },
        h("span", { style: { display: "inline-flex", alignItems: "center", gap: 7 } }, swatch && Swatch(swatch), label),
        h("span", { style: { fontWeight: o.bold ? 700 : (o.plain ? 400 : 600), fontVariantNumeric: "tabular-nums" } }, value));
    }
    function tip(m) {
      var subRow = { fontSize: "13px", color: B.textSec, paddingLeft: 17 };
      return h("span", { style: { position: "absolute", top: 4, left: m.index < 7 ? "100%" : "auto", right: m.index < 7 ? "auto" : "100%", zIndex: 5, width: 216, boxSizing: "border-box", padding: "12px 14px",
        background: B.raised, border: "1px solid " + INK.tip, borderRadius: "10px", boxShadow: "0 10px 28px rgba(0,0,0,0.45)", textAlign: "left", pointerEvents: "none", display: "flex", flexDirection: "column", gap: 6,
        fontSize: "14px", color: B.text } },
        h("span", { style: { fontWeight: 700, marginBottom: 2 } }, m.title),
        tipRow(INK.income, "Income", D.money(m.income)),
        tipRow(INK.costs, "Costs", D.money(m.costs)),
        tipRow(null, "Direct job costs", D.money(m.direct), { plain: true, style: subRow }),
        tipRow(null, "Overhead", D.money(m.overhead), { plain: true, style: subRow }),
        tipRow(m.net >= 0 ? INK.gain : INK.loss, m.net >= 0 ? "Net profit" : "Net loss", D.money(m.net), { bold: true, style: { borderTop: "1px solid " + INK.tip, paddingTop: 7, marginTop: 2 } }));
    }
    function barH(v) { return v > 0 ? Math.max(1, Math.round(v * scale)) : 0; }
    var columns = c.months.map(function(m) {
      var active = m.has && (ph ? sel === m.index : hover === m.index), op = m.lit ? 1 : 0.42, netH = Math.max(2, Math.round(Math.abs(m.net) * scale));
      var events = !m.has ? {} : (ph ? { onClick: function() { setPicked(m.index); } }
        : { onMouseEnter: function() { setHover(m.index); }, onMouseLeave: function() { setHover(-1); }, onFocus: function() { setHover(m.index); }, onBlur: function() { setHover(-1); } });
      return h("button", Object.assign({ key: m.index, type: "button", className: "ltp-dash-btn", disabled: !m.has, "aria-pressed": ph && m.has ? sel === m.index : undefined,
        "aria-label": m.has ? m.title + ": income " + D.money(m.income) + ", costs " + D.money(m.costs) + ", net " + D.money(m.net) : m.title + ": no figures yet",
        style: { position: "relative", flex: "1 1 0", minWidth: 0, padding: 0, border: "none", borderRadius: "6px", background: active ? "rgba(147,163,171,0.12)" : "transparent", display: "block", color: "inherit",
          fontFamily: "inherit", cursor: m.has ? (ph ? "pointer" : "default") : "default" } }, events),
        h("span", { style: { height: topH, display: "flex", alignItems: "flex-end", justifyContent: "center", gap: 2, opacity: op } },
          m.has && h("span", { style: { width: bw, height: barH(m.income), background: INK.income, borderRadius: "4px 4px 0 0" } }),
          m.has && h("span", { style: { width: bw, height: barH(m.costs), background: INK.costs, borderRadius: "4px 4px 0 0" } })),
        h("span", { style: { position: "relative", display: "block", height: total - topH, opacity: op } },
          m.has && m.net >= 0 && h("span", { style: { position: "absolute", left: "50%", marginLeft: -nw / 2, width: nw, bottom: dn, height: netH, background: INK.gain, borderRadius: "4px 4px 0 0" } }),
          m.has && m.net < 0 && h("span", { style: { position: "absolute", left: "50%", marginLeft: -nw / 2, width: nw, top: gap + up + 1, height: netH, background: INK.loss, borderRadius: "0 0 4px 4px" } })),
        h("span", { style: { display: "block", padding: "8px 0 6px", textAlign: "center", fontSize: "13px", fontWeight: active ? 700 : 500, color: m.lit && m.has ? B.text : B.textSec } }, ph ? m.short : m.label),
        !ph && active && tip(m));
    });

    var legend = h("div", { style: { display: "flex", flexWrap: ph ? "wrap" : "nowrap", alignItems: "center", gap: "4px 14px", minHeight: 30, marginBottom: 14, paddingRight: ph ? 0 : 130 } },
      ChartTitle("Income and costs, " + c.year), Legend(INK.income, "Income"), Legend(INK.costs, "Costs"));
    var plot = h("div", { style: { position: "relative" } }, grid,
      h("div", { style: { position: "absolute", left: 0, top: topH + 18, display: "flex", alignItems: "center", gap: 14, pointerEvents: "none" } },
        ChartTitle("Net profit, " + c.year), Legend(INK.gain, "Profit"), Legend(INK.loss, "Loss")),
      h("div", { style: { position: "relative", display: "flex", marginLeft: axw } }, columns));
    var m = sel >= 0 ? c.months[sel] : null;
    var readout = ph && m && h("div", { "aria-live": "polite", style: { marginTop: 10, background: B.raised, borderRadius: "10px", padding: "12px 14px", display: "flex", flexDirection: "column", gap: 7, fontSize: "14px", color: B.text } },
      h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 10 } },
        h("span", { style: { fontWeight: 700 } }, m.title), h("span", { style: { fontSize: "13px", color: B.textSec, whiteSpace: "nowrap", flexShrink: 0 } }, "Tap a month to see it")),
      tipRow(INK.income, "Income", D.money(m.income)), tipRow(INK.costs, "Costs", D.money(m.costs)),
      tipRow(m.net >= 0 ? INK.gain : INK.loss, m.net >= 0 ? "Net profit" : "Net loss", D.money(m.net), { bold: true }));
    return h("div", null, legend, plot, readout);
  }

  // The same twelve months as a table, for reading exact figures.
  function MonthTable(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, c = props.chart, ph = props.isMobile, rule = "1px solid " + B.border;
    var heads = ph ? ["Month", "Income", "Costs", "Net profit"] : ["Month", "Income", "Direct job costs", "Overhead", "Net profit"];
    function td(text, key) { return h("td", { key: key, style: { padding: "7px 0", textAlign: "right", fontSize: "14px", color: B.text, fontVariantNumeric: "tabular-nums", borderBottom: rule } }, text); }
    return h("div", null,
      h("div", { style: { display: "flex", alignItems: "center", minHeight: 30, marginBottom: 14, paddingRight: ph ? 0 : 130 } }, ChartTitle("Profit & loss by month, " + c.year)),
      h("table", { style: { width: "100%", borderCollapse: "separate", borderSpacing: 0, tableLayout: "fixed" } },
        h("thead", null, h("tr", null, heads.map(function(t, i) {
          return h("th", { key: t, scope: "col", style: { padding: "0 0 8px", textAlign: i ? "right" : "left", verticalAlign: "bottom", fontSize: "13px", fontWeight: 600, lineHeight: 1.3, color: B.textSec, borderBottom: rule } }, t);
        }))),
        h("tbody", null, c.months.filter(function(m) { return m.has; }).map(function(m) {
          return h("tr", { key: m.index },
            h("th", { scope: "row", style: { padding: "7px 0", textAlign: "left", fontSize: "14px", fontWeight: 500, color: B.text, borderBottom: rule, whiteSpace: "nowrap" } }, m.tableLabel),
            td(D.money(m.income), "i"), ph ? td(D.money(m.costs), "c") : [td(D.money(m.direct), "d"), td(D.money(m.overhead), "o")], td(D.money(m.net), "n"));
        }))));
  }

  function ProfitLoss(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, ph = props.isMobile, qbo = props.qbo;
    // Which period and which view are remembered on this history entry, like a
    // list's filter: Back returns to the dashboard as it was left.
    var periodPair = window.LTP_useNavState("plPeriod", "month"), period = periodPair[0], setPeriod = periodPair[1];
    var viewPair = window.LTP_useNavState("plView", "chart"), view = viewPair[0], setView = viewPair[1];
    var pl = D.plPeriod(qbo, period), chart = D.plChart(qbo, period);
    if (!pl || !chart) return null;

    var seg = h("div", { role: "group", "aria-label": "Period", style: Object.assign({ display: "flex", gap: 3, padding: 3, background: B.bg, border: "1px solid " + B.border, borderRadius: "10px" }, ph ? { width: "100%", boxSizing: "border-box" } : null) },
      [["month", "Month"], ["quarter", "Quarter"], ["year", "Year"]].map(function(p) {
        var on = period === p[0];
        return h("button", { key: p[0], type: "button", className: "ltp-dash-btn" + (on ? "" : " ltp-dash-seg"), "aria-pressed": on, onClick: function() { setPeriod(p[0]); },
          style: { fontFamily: "inherit", cursor: "pointer", flex: "1 1 0", minHeight: ph ? 44 : 34, padding: "0 16px", border: "none", borderRadius: "7px", fontSize: "14px", fontWeight: 700,
            background: on ? B.accent : "transparent", color: on ? B.btnInk : B.text } }, p[1]);
      }));
    var refresh = Btn([h("span", { key: "i", className: props.busy ? "ltp-dash-spin" : undefined, style: { display: "inline-flex" } }, Icon("refresh", B.text, 15)), "Refresh"],
      function() { props.onRefresh(); }, { height: ph ? 44 : 30, disabled: props.busy, style: { padding: "0 11px", fontWeight: 600 } });
    var head = h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "12px 14px" } },
      h("div", { style: { minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px 14px" } },
        Title("Profit & loss"),
        h("span", { "aria-live": "polite", style: { fontSize: "14px", color: B.textSec } }, props.busy ? "Updating\u2026" : props.updated), refresh),
      seg);
    var toggle = Btn(view === "table" ? "Show chart" : "Show as table", function() { setView(view === "table" ? "chart" : "table"); },
      { height: ph ? 44 : 30, style: { padding: "0 11px", fontWeight: 600 } });
    // The toggle rides in the chart's own title row (30px), at its right edge.
    var chartBlock = h("div", { style: { position: "relative" } },
      h("div", { style: ph ? { display: "flex", justifyContent: "flex-end", marginBottom: 10 } : { position: "absolute", right: 0, top: 0, zIndex: 2 } }, toggle),
      view === "table" ? h(MonthTable, { chart: chart, isMobile: ph }) : h(PLChart, { chart: chart, isMobile: ph }));
    var table = h(PLTable, { pl: pl, isMobile: ph });
    return h(Panel, { pad: ph ? 16 : 22, label: "Profit and loss" }, head,
      props.problem && h("p", { role: "status", style: { margin: "10px 0 0", fontSize: "14px", color: B.warn } }, props.problem),
      ph ? h("div", null, h("div", { style: { marginTop: 18 } }, table), h("div", { style: { marginTop: 22 } }, chartBlock))
         : h("div", { style: { display: "flex", flexWrap: "wrap", gap: "28px 40px", marginTop: 10 } },
             h("div", { style: { flex: "5 1 520px", minWidth: 0 } }, chartBlock), h("div", { style: { flex: "4 1 420px", minWidth: 0 } }, table)));
  }

  // ── Income by type, top clients ──────────────────────────────────────────
  // One measure, one hue: the bar's length is the amount, and the amount is
  // printed beside every name.
  function Bars(rows, max) {
    var B = window.LTP_THEME, D = window.LTP_DASH;
    return rows.map(function(r, i) {
      var pct = max > 0 ? Math.max(0.6, Math.round(r.amount / max * 1000) / 10) : 0;
      return h("li", { key: i, style: { padding: "9px 0" } },
        h("div", { style: { display: "flex", justifyContent: "space-between", gap: 12, fontSize: "14px", color: B.text } },
          h("span", { style: { fontWeight: 500, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, r.name),
          h("span", { style: { fontWeight: 600, fontVariantNumeric: "tabular-nums", flexShrink: 0 } }, D.money(r.amount))),
        h("div", { "aria-hidden": "true", style: { marginTop: 7, height: 8, borderRadius: "4px", background: B.raised } },
          h("div", { style: { width: pct + "%", height: 8, borderRadius: "4px", background: INK.income } })));
    });
  }
  function IncomeByType(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH, t = props.data, ph = props.isMobile;
    if (!t.bars.length) return null;
    return h(Panel, { pad: ph ? 16 : 22, label: "Income by type", style: ph ? null : { flex: "1 1 440px" } }, Title("Income by type, " + props.year),
      h("ul", { style: { listStyle: "none", margin: "10px 0 0", padding: 0 } }, Bars(t.bars, t.max),
        t.less.map(function(r, i) {
          return h("li", { key: "l" + i, style: Object.assign({ display: "flex", justifyContent: "space-between", gap: 12, fontSize: "14px", color: B.text },
            i === 0 ? { padding: "11px 0 0", marginTop: 6, borderTop: "1px solid " + B.border } : { padding: "9px 0 0" }) },
            h("span", { style: { fontWeight: 500 } }, r.name), h("span", { style: { fontWeight: 600, fontVariantNumeric: "tabular-nums" } }, D.money(r.amount)));
        }),
        h("li", { style: Object.assign({ display: "flex", justifyContent: "space-between", gap: 12, fontSize: "15px", fontWeight: 700, color: B.text },
          t.less.length ? { padding: "9px 0 0" } : { padding: "11px 0 0", marginTop: 6, borderTop: "1px solid " + B.border }) },
          h("span", null, "Total income"), h("span", { style: { fontVariantNumeric: "tabular-nums" } }, D.money(t.total)))));
  }
  function TopClients(props) {
    var t = props.data, ph = props.isMobile;
    if (!t.bars.length) return null;
    return h(Panel, { pad: ph ? 16 : 22, label: "Top clients", style: ph ? null : { flex: "1 1 440px" } }, Title("Top clients, " + props.year),
      h("ul", { style: { listStyle: "none", margin: "10px 0 0", padding: 0 } }, Bars(t.bars, t.max)));
  }

  // ── The screen ───────────────────────────────────────────────────────────
  window.DashboardView = function(props) {
    var B = window.LTP_THEME, D = window.LTP_DASH;
    var ph = window.LTP_useIsMobile();
    var today = window.LTP_todayISO();
    var isAdmin = !!props.isAdmin;
    var q = useQuickBooks(isAdmin), extras = useExtras(isAdmin);
    var qbo = q.st.status === "ready" ? q.st.data : null;

    var data = useMemo(function() {
      return { companies: props.companies || [], contacts: props.contacts || [], projects: props.projects || [], quotes: props.quotes || [], invoices: props.invoices || [],
        crewRequests: extras.crewRequests, payouts: extras.payouts, qbo: qbo, qboStatus: props.qbo,
        // A request's "sent" moment on the business clock, so "two days ago"
        // means the same thing here as everywhere else in the app.
        dateOf: function(stamp) { var t = window.LTP_businessTime(stamp); return t ? t.date : ""; } };
    }, [props.companies, props.contacts, props.projects, props.quotes, props.invoices, extras.crewRequests, extras.payouts, qbo, props.qbo]);
    var rows = useMemo(function() { return D.attention(data, today); }, [data, today]);
    var projects = useMemo(function() { return D.projectGroups(data, today); }, [data, today]);
    var quotes = useMemo(function() { return D.quoteGroups(data, today); }, [data, today]);
    var owed = useMemo(function() { return D.owedStats(data, today); }, [data, today]);

    function stamp() { return { id: window.LTP_genId("act"), date: window.LTP_todayISO(), time: window.LTP_nowTime(), user: window.LTP_CURRENT_USER || "User" }; }
    // A job that will never meet the fully-billed rule is completed by hand,
    // exactly as the project's own Mark Complete does (modules/crm-projects.js).
    function completeProject(p) {
      props.setProjects(function(prev) { return prev.map(function(x) { return x.id === p.id ? Object.assign({}, x, { status: "completed" }) : x; }); });
      window.LTP_toast("Project marked complete", { message: p.name, variant: "success" });
    }
    function reopenQuote(row) {
      var entry = D.reopenEntry(stamp());
      props.setQuotes(function(prev) { return prev.map(function(x) { return x.id === row.id ? Object.assign({}, x, { status: "draft", activity: (x.activity || []).concat([entry]) }) : x; }); });
      window.LTP_toast("Quote moved back to draft", { message: row.name, variant: "success" });
    }
    // Dismissing leaves the quote declined and only takes it off this list; the
    // note in its history is what remembers that, on every device.
    function dismissQuote(row) {
      var entry = D.dismissEntry(stamp());
      props.setQuotes(function(prev) { return prev.map(function(x) { return x.id === row.id ? Object.assign({}, x, { activity: (x.activity || []).concat([entry]) }) : x; }); });
      window.LTP_toast("Dismissed", { message: row.name + " stays declined, under the Declined filter in Quotes.", variant: "success" });
    }

    // The four figures. Owed comes from the app's invoices; the rest is QuickBooks'.
    var hl = qbo ? D.headline(qbo) : null, year = qbo && qbo.asOf ? qbo.asOf.slice(0, 4) : today.slice(0, 4);
    var cards = [];
    if (qbo && qbo.cash) {
      var accounts = (qbo.cash.accounts || []).slice(0, 3).map(function(a, i) { return statLine(a.name, D.money(a.balance), ph, "a" + i); });
      cards.push(h(React.Fragment, { key: "cash" }, Stat("Cash in the bank", D.money(qbo.cash.total),
        accounts.concat(qbo.bills ? [statLine("Bills to pay", D.money(qbo.bills.total), ph, "bills")] : []), ph)));
    }
    cards.push(h(React.Fragment, { key: "owed" }, Stat("Owed to you", D.money(owed.total), [
      statLine(D.plural(owed.count, "sent invoice"), null, ph, "n"),
      statLine("Overdue, " + D.plural(owed.overdueCount, "invoice"), D.money(owed.overdueTotal), ph, "o", true),
      statLine("Not yet billed", D.money(owed.notBilledTotal), ph, "u", true)], ph)));
    if (hl) cards.push(h(React.Fragment, { key: "hl" }, HeadlineStat(hl, year, ph)));
    else if (q.st.status === "loading") cards.push(h(React.Fragment, { key: "wait" }, Notice(ph, "QuickBooks", "Getting cash, income and profit from QuickBooks\u2026")));
    else if (q.st.status === "off") cards.push(h(React.Fragment, { key: "off" }, Notice(ph, q.st.reason === "reconnect" ? "QuickBooks needs reconnecting" : "QuickBooks is not connected",
      "Cash, income, profit and the reports below come from QuickBooks.", Btn("Open settings", function() { window.LTPRouter.navigate("settings"); }, { height: ph ? 44 : 32 }))));
    else if (q.st.status === "error") cards.push(h(React.Fragment, { key: "err" }, Notice(ph, "QuickBooks did not answer",
      "Cash, income and profit could not be loaded just now.", Btn(q.busy ? "Trying\u2026" : "Try again", function() { q.load(true); }, { height: ph ? 44 : 32, disabled: q.busy }))));

    var updated = "";
    if (qbo && qbo.fetchedAt) {
      var at = window.LTP_businessTime(qbo.fetchedAt);
      if (at) updated = "Updated " + (at.date === today ? "today" : D.day(at.date, today)) + ", " + window.LTP_formatTime(at.time);
    }
    var problem = q.st.problem || (qbo && (qbo.errors || []).length ? "QuickBooks did not send every figure, so part of this page is missing. Refresh to try again." : "");

    return h("div", { className: "ltp-dash", style: { maxWidth: 1400, boxSizing: "border-box", display: "flex", flexDirection: "column", gap: ph ? 16 : 20, paddingBottom: ph ? 12 : 18, color: B.text } },
      h("h1", { className: "ltp-dash-sr" }, "Dashboard"),
      h(Attention, { rows: rows, isMobile: ph }),
      h("div", { style: { display: "grid", gap: ph ? 12 : 16, gridTemplateColumns: cards.length === 1 ? (ph ? "minmax(0, 1fr)" : "minmax(230px, 360px)") : (ph ? "repeat(2, minmax(0, 1fr))" : "repeat(auto-fit, minmax(230px, 1fr))") } },
        cards),
      h(Projects, { groups: projects, isMobile: ph, onComplete: completeProject }),
      h(Quotes, { groups: quotes, isMobile: ph, onReopen: reopenQuote, onDismiss: dismissQuote }),
      qbo && h(ProfitLoss, { qbo: qbo, isMobile: ph, busy: q.busy, updated: updated, problem: problem, onRefresh: function() { q.load(true); } }),
      qbo && h("div", { style: ph ? { display: "flex", flexDirection: "column", gap: 16 } : { display: "flex", flexWrap: "wrap", gap: 20, alignItems: "stretch" } },
        h(IncomeByType, { data: D.incomeByType(qbo), year: year, isMobile: ph }),
        h(TopClients, { data: D.topClients(qbo, 7), year: year, isMobile: ph })));
  };
})();
