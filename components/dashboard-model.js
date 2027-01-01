// Dashboard model — the pure half of the Dashboard screen.
//
// Everything the dashboard SAYS is decided here: which things need attention,
// which projects are current, which quotes are waiting, what is owed, and the
// profit & loss arithmetic on the figures QuickBooks sent. No React, no DOM, no
// fetch — `today` and the data are passed in, so tests/test_dashboard_model.js
// can drive every rule under Node and modules/dashboard.js is left with drawing.
//
// One rule above the rest: the dashboard only states what the data shows. A
// rule that would need a guess (why a client has not paid, whether a contract
// exists) does not belong here.
//
// Dates are "YYYY-MM-DD" strings, compared as strings, and only ever turned
// into a Date through their year/month/day parts — see components/calendar-model.js.
(function() {
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  var DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  var ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

  // ── Dates ────────────────────────────────────────────────────────────────
  function pad2(n) { return String(n).padStart(2, "0"); }
  function isISO(s) { return typeof s === "string" && ISO_RE.test(s); }
  function parts(iso) { return { y: +iso.slice(0, 4), m: +iso.slice(5, 7) - 1, d: +iso.slice(8, 10) }; }
  function addDays(iso, n) {
    var p = parts(iso), dt = new Date(p.y, p.m, p.d + n, 12);
    return dt.getFullYear() + "-" + pad2(dt.getMonth() + 1) + "-" + pad2(dt.getDate());
  }
  function diffDays(a, b) {
    var pa = parts(a), pb = parts(b);
    return Math.round((Date.UTC(pb.y, pb.m, pb.d) - Date.UTC(pa.y, pa.m, pa.d)) / 86400000);
  }
  function dow(iso) { var p = parts(iso); return new Date(p.y, p.m, p.d, 12).getDay(); }

  // "Jan 4" / "Mon, Jan 4". The year is added only when the date is more than
  // ten months from today: a job next week across New Year does not need it,
  // a quote from the year before last does.
  function day(iso, today, opts) {
    if (!isISO(iso)) return "";
    var p = parts(iso), o = opts || {};
    var s = (o.weekday ? DAYS[dow(iso)] + ", " : "") + MONTHS[p.m] + " " + p.d;
    if (isISO(today) && Math.abs(diffDays(today, iso)) > 300) s += ", " + p.y;
    return s;
  }
  // "Dec 1–31" / "Feb 22–Mar 6" / "Feb 5".
  function range(start, end, today) {
    if (!isISO(start) && !isISO(end)) return "";
    if (!isISO(end) || start === end) return day(start, today);
    if (!isISO(start)) return day(end, today);
    var a = parts(start), b = parts(end);
    if (a.y === b.y && a.m === b.m) return MONTHS[a.m] + " " + a.d + "\u2013" + b.d + yearTail(end, today);
    return MONTHS[a.m] + " " + a.d + "\u2013" + MONTHS[b.m] + " " + b.d + yearTail(end, today);
  }
  function yearTail(iso, today) {
    return isISO(today) && Math.abs(diffDays(today, iso)) > 300 ? ", " + parts(iso).y : "";
  }

  // ── Numbers ──────────────────────────────────────────────────────────────
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  // Whole dollars with a true minus sign: the dashboard is for reading at a
  // glance, and every figure on it opens onto a screen that shows the cents.
  function money(n) {
    var v = Math.round(num(n));
    return (v < 0 ? "\u2212$" : "$") + Math.abs(v).toLocaleString("en-US");
  }
  function signed(n) { var v = Math.round(num(n)); return v === 0 ? "$0" : (v > 0 ? "+" : "") + money(v); }
  // Year-over-year change. Null when there is nothing sound to compare against:
  // a percentage of zero or of a loss means nothing.
  function change(cur, prev) {
    if (!(num(prev) > 0)) return null;
    var pct = Math.round((num(cur) - num(prev)) / num(prev) * 100);
    return { up: pct >= 0, pct: Math.abs(pct), text: Math.abs(pct) + "%" };
  }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }
  function sum(list, fn) { return (list || []).reduce(function(s, x) { return s + num(fn(x)); }, 0); }
  function byId(list) { var m = {}; (list || []).forEach(function(x) { if (x && x.id != null) m[x.id] = x; }); return m; }
  function listNames(names) {
    var n = names.filter(Boolean);
    if (n.length <= 1) return n[0] || "";
    if (n.length === 2) return n[0] + " and " + n[1];
    if (n.length === 3) return n[0] + ", " + n[1] + " and " + n[2];
    return n[0] + ", " + n[1] + " and " + (n.length - 2) + " more";
  }

  // ── Documents ────────────────────────────────────────────────────────────
  function docProjectIds(doc) {
    if (window.LTP_docProjectIds) return window.LTP_docProjectIds(doc) || [];
    var ids = Array.isArray(doc.projectIds) ? doc.projectIds.slice() : [];
    if (doc.projectId != null && ids.indexOf(doc.projectId) < 0) ids.unshift(doc.projectId);
    return ids;
  }
  function docHasProject(doc, projectId) { return docProjectIds(doc).indexOf(projectId) >= 0; }

  // Who a quote or invoice is for: the company, or the person on a document
  // made out to an individual.
  function clientName(doc, look) {
    if (doc.clientType === "contact" || (!doc.companyId && doc.clientContactId)) {
      var c = look.contacts[doc.clientContactId];
      return c ? ((c.firstName || "") + " " + (c.lastName || "")).trim() : "";
    }
    var co = look.companies[doc.companyId];
    return co ? co.name : "";
  }
  // What a quote or invoice is called: its project(s), else the typed name.
  function docName(doc, look) {
    var names = docProjectIds(doc).map(function(id) { return look.projects[id] ? look.projects[id].name : ""; }).filter(Boolean);
    return names.length ? names.join(" + ") : (doc.customName || "");
  }

  // What an invoice is still owed. QuickBooks is where payments land, and the
  // app polls each linked invoice's balance there (backend/qbo_receipts.py), so
  // that figure wins when there is one; the old dashboard ignored it and showed
  // a half-paid invoice as fully unpaid. A draft is owed nothing: it has not
  // been asked for.
  function invoiceFigures(inv) {
    var t = window.LTP_INVOICE_TOTALS(inv);
    var app = Math.max(0, num(t.balance));
    var open = inv.status !== "draft" && inv.status !== "paid";
    var qb = (inv.qbInvoiceId && inv.qbBalance != null && isFinite(Number(inv.qbBalance))) ? Number(inv.qbBalance) : null;
    var owed = !open ? 0 : (qb != null ? Math.max(0, qb) : app);
    return { total: num(t.total), appBalance: app, qbBalance: qb, owed: owed, open: open };
  }

  function owedStats(data, today) {
    var open = [], overdue = [];
    (data.invoices || []).forEach(function(inv) {
      var f = invoiceFigures(inv);
      if (!(f.owed > 0.005)) return;
      open.push(f.owed);
      if (inv.dueDate && inv.dueDate < today) overdue.push(f.owed);
    });
    var accepted = (data.quotes || []).filter(function(q) { return q.status === "accepted"; });
    return {
      total: sum(open, function(x) { return x; }), count: open.length,
      overdueTotal: sum(overdue, function(x) { return x; }), overdueCount: overdue.length,
      // Work the client has said yes to that no invoice has picked up yet.
      notBilledTotal: sum(accepted, function(q) { return window.LTP_QUOTE_TOTALS(q).total; }), notBilledCount: accepted.length,
    };
  }

  // ── Crew ─────────────────────────────────────────────────────────────────
  var CREWED = { "Labor": true, "Full Production": true };
  function positionsOf(shift) {
    return ((shift && shift.positions) || []).filter(function(p) { return p && p.status !== "cancelled"; });
  }
  function isUnfilled(p) { return !p.crewId || p.status === "open" || p.status === "declined"; }

  // What crew a project is short of, looking at shifts from `from` to `to`.
  // Null when there is nothing to say. A Labor or Full Production job with no
  // crew positions at all counts ("none"); a Rental or Service job without
  // shifts may simply not need crew, so it is left alone.
  function crewGap(project, from, to) {
    var shifts = (project.schedule || []).filter(function(s) { return s && isISO(s.date) && s.date >= from && s.date <= to; });
    var all = [], open = [];
    shifts.forEach(function(s) { positionsOf(s).forEach(function(p) { all.push(p); if (isUnfilled(p)) open.push({ date: s.date }); }); });
    var everything = [];
    (project.schedule || []).forEach(function(s) { positionsOf(s).forEach(function(p) { everything.push(p); }); });
    if (everything.length === 0) {
      return CREWED[project.category] ? { kind: "none", open: 0, total: 0, shifts: (project.schedule || []).length } : null;
    }
    if (open.length === 0) return null;
    open.sort(function(a, b) { return a.date < b.date ? -1 : 1; });
    return { kind: open.length === all.length ? "all" : "some", open: open.length, total: all.length, firstDate: open[0].date };
  }

  // ── Projects ─────────────────────────────────────────────────────────────
  var CREW_WINDOW_DAYS = 14;
  var COMING_UP_ROWS = 8;

  function live(projects) {
    return (projects || []).filter(function(p) { return p && !p.internal && p.status !== "cancelled"; });
  }

  function projectGroups(data, today) {
    var look = lookups(data), all = live(data.projects), soon = addDays(today, CREW_WINDOW_DAYS);
    function base(p) {
      var co = look.companies[p.companyId];
      return { id: p.id, name: p.name || "Untitled project", company: co ? co.name : "", category: p.category || "", startDate: p.startDate || "", endDate: p.endDate || p.startDate || "" };
    }
    var inProgress = all.filter(function(p) { return p.status === "in-progress"; }).map(function(p) {
      var r = base(p); r.dates = range(r.startDate, r.endDate, today); return r;
    }).sort(function(a, b) { return (a.endDate || "9") < (b.endDate || "9") ? -1 : 1; });

    // Ended and not yet complete: the job is over and the billing is not done.
    var ended = all.filter(function(p) { return p.status === "ended"; }).map(function(p) {
      var r = base(p);
      r.endedLabel = r.endDate ? "ended " + day(r.endDate, today) : "ended";
      var draft = (data.invoices || []).filter(function(i) { return i.status === "draft" && docHasProject(i, p.id); })[0];
      var accepted = (data.quotes || []).filter(function(q) { return q.status === "accepted" && docHasProject(q, p.id); })[0];
      // One next step, the nearest to done: finish the draft, bill the quote
      // the client accepted, or start an invoice for the project.
      if (draft) r.billing = { label: "Open draft invoice", to: "invoices/" + draft.id };
      else if (accepted) r.billing = { label: "Bill accepted quote", to: "quotes/" + accepted.id };
      else r.billing = { label: "Create invoice", to: "invoices/new?project=" + p.id };
      return r;
    }).sort(function(a, b) { return (a.endDate || "") > (b.endDate || "") ? -1 : 1; });

    var upcomingAll = all.filter(function(p) { return p.status === "upcoming" && isISO(p.startDate) && p.startDate >= today; })
      .sort(function(a, b) { return a.startDate < b.startDate ? -1 : (a.startDate > b.startDate ? 1 : (a.id < b.id ? -1 : 1)); });
    var upcoming = upcomingAll.slice(0, COMING_UP_ROWS).map(function(p) {
      var r = base(p); r.dates = range(r.startDate, r.endDate, today);
      // The chip is for jobs close enough that crew should be settled.
      if (p.startDate <= soon) {
        var gap = crewGap(p, today, "9999-12-31");
        if (gap) r.crew = { label: (gap.kind === "some") ? gap.open + " open" : "No crew", to: "projects/" + p.id + "/schedule" };
      }
      return r;
    });
    return { inProgress: inProgress, ended: ended, upcoming: upcoming, upcomingTotal: upcomingAll.length };
  }

  // ── Quotes ───────────────────────────────────────────────────────────────
  // A quote is declined by the client on its link (client_declined) or by
  // staff in the builder (a status change ending in "declined"). The date is
  // read from the activity log; there is no column for it.
  function isDeclineEntry(a) {
    if (!a) return false;
    if (a.type === "client_declined" || a.type === "declined") return true;
    return a.type === "status" && (a.changes || []).some(function(c) {
      return c && c.cat === "Status" && /\u2192\s*declined\s*$/.test(String(c.detail || ""));
    });
  }
  var DISMISS_TYPE = "dashboard_dismissed";
  function declineState(quote) {
    var log = quote.activity || [], at = -1, dismissed = -1;
    log.forEach(function(a, i) { if (isDeclineEntry(a)) at = i; if (a && a.type === DISMISS_TYPE) dismissed = i; });
    return { date: at >= 0 ? (log[at].date || "") : "", dismissed: dismissed > at };
  }
  // The activity entries the dashboard's two buttons write. `stamp` is
  // { id, date, time, user } from the caller, which owns clocks and ids.
  function dismissEntry(stamp) {
    return { id: stamp.id, date: stamp.date, time: stamp.time, type: DISMISS_TYPE, user: stamp.user,
      message: "Declined quote dismissed from the dashboard" };
  }
  function reopenEntry(stamp) {
    return { id: stamp.id, date: stamp.date, time: stamp.time, type: "status", user: stamp.user,
      message: "Quote reopened from declined", changes: [{ cat: "Status", detail: "declined \u2192 draft" }] };
  }

  function quoteGroups(data, today) {
    var look = lookups(data);
    function row(q) {
      return { id: q.id, name: docName(q, look) || window.LTP_QUOTE_REF(q), client: clientName(q, look), total: num(window.LTP_QUOTE_TOTALS(q).total) };
    }
    var awaiting = (data.quotes || []).filter(function(q) { return q.status === "sent"; }).map(function(q) {
      var r = row(q), exp = window.LTP_quoteExpiry(q) || "";
      r.sentDate = q.sentDate || ""; r.expiry = exp;
      r.sentLabel = r.sentDate ? "Sent " + day(r.sentDate, today) : "";
      r.expired = !!exp && exp < today;
      r.expiryLabel = !exp ? "" : (r.expired ? "Expired " : "Expires ") + day(exp, today);
      // Close enough to chase: inside a week of lapsing.
      r.expiringSoon = !!exp && !r.expired && exp <= addDays(today, 7);
      return r;
    }).sort(function(a, b) { return b.total - a.total; });
    var declined = [];
    (data.quotes || []).forEach(function(q) {
      if (q.status !== "declined") return;
      var st = declineState(q);
      if (st.dismissed) return;
      var r = row(q); r.declinedDate = st.date; declined.push(r);
    });
    declined.sort(function(a, b) { return a.declinedDate === b.declinedDate ? b.total - a.total : (a.declinedDate > b.declinedDate ? -1 : 1); });
    return {
      awaiting: awaiting, awaitingTotal: sum(awaiting, function(r) { return r.total; }),
      declined: declined, declinedTotal: sum(declined, function(r) { return r.total; }),
    };
  }

  function lookups(data) {
    return { companies: byId(data.companies), contacts: byId(data.contacts), projects: byId(data.projects) };
  }

  // ── Needs attention ──────────────────────────────────────────────────────
  // Each rule returns rows of { id, icon, tone, title, sub, action: { label, to } }.
  // The order of RULES is the order on screen: what costs money or a show
  // first, housekeeping last. Rental equipment to-dos are deliberately absent.
  var QUOTE_UNOPENED_DAYS = 3;
  var REQUEST_QUIET_DAYS = 2;
  var DRAFT_IDLE_DAYS = 7;
  var NO_QUOTE_DAYS = 30;
  var GROUP_OVER = 3;   // more rows than this from one rule fold into one line

  function invRef(inv) { return window.LTP_INVOICE_REF(inv); }
  function invWho(inv, look) { return clientName(inv, look) || docName(inv, look) || invRef(inv); }

  var RULES = [
    function quickbooksConnection(data) {
      var s = data.qboStatus;
      if (!s || !s.connected || !s.needsReconnect) return [];
      return [{ id: "qbo-reconnect", icon: "refresh", tone: "danger", title: "QuickBooks needs reconnecting",
        sub: "Invoices, payments and reports stop syncing until it is", action: { label: "Open settings", to: "settings" } }];
    },

    function crewGaps(data, today, look) {
      var to = addDays(today, CREW_WINDOW_DAYS), rows = [];
      live(data.projects).forEach(function(p) {
        if (p.status !== "upcoming" && p.status !== "in-progress") return;
        var starting = p.status === "upcoming";
        if (starting && !(isISO(p.startDate) && p.startDate >= today && p.startDate <= to)) return;
        var gap = crewGap(p, today, to);
        if (!gap) return;
        // A job already under way with no crew list is being run off the
        // schedule some other way; only a job about to start is asked about.
        if (gap.kind === "none" && !starting) return;
        var name = p.name || "A project", when = starting ? "Starts " + day(p.startDate, today, { weekday: true }) : "";
        var title, sub;
        if (gap.kind === "none") {
          title = name + " has no crew";
          sub = when + " \u00b7 " + (gap.shifts ? "no crew positions on its shifts" : "no shifts scheduled");
        } else {
          title = gap.kind === "all" && starting ? name + " has no crew" : name + " has " + plural(gap.open, "open crew position");
          sub = (when || "Next open shift " + day(gap.firstDate, today, { weekday: true })) + " \u00b7 " + gap.open + " of " + plural(gap.total, "position") + " unfilled";
        }
        rows.push({ id: "crew-" + p.id, sort: starting ? p.startDate : gap.firstDate, icon: "crew", tone: "warn", title: title, sub: sub,
          action: { label: "Open schedule", to: "projects/" + p.id + "/schedule" } });
      });
      return rows.sort(function(a, b) { return a.sort < b.sort ? -1 : 1; });
    },

    function overdueInvoices(data, today, look) {
      var late = [];
      (data.invoices || []).forEach(function(inv) {
        var f = invoiceFigures(inv);
        if (f.owed > 0.005 && inv.dueDate && inv.dueDate < today) late.push({ inv: inv, owed: f.owed, days: diffDays(inv.dueDate, today) });
      });
      late.sort(function(a, b) { return b.days - a.days; });
      if (late.length > GROUP_OVER) {
        return [{ id: "overdue", icon: "clock", tone: "danger", title: late.length + " invoices are overdue",
          sub: money(sum(late, function(l) { return l.owed; })) + " together \u00b7 the oldest by " + plural(late[0].days, "day"),
          action: { label: "Open invoices", to: "invoices" } }];
      }
      return late.map(function(l) {
        return { id: "overdue-" + l.inv.id, icon: "clock", tone: "danger", title: invWho(l.inv, look) + " is " + plural(l.days, "day") + " overdue",
          sub: invRef(l.inv) + " \u00b7 " + money(l.owed), action: { label: "Open invoice", to: "invoices/" + l.inv.id } };
      });
    },

    // Starting the day after a pay period ends, until every payout is in
    // QuickBooks (GET /api/qbo/payouts/pending).
    function payoutsNotExported(data, today) {
      var p = data.payouts;
      if (!p || !p.configured) return [];
      return (p.periods || []).map(function(per) {
        var bits = [];
        if (per.crewCount) bits.push(plural(per.crewCount, "crew member") + " \u00b7 " + money(per.total));
        if (per.unsignedDays) bits.push(plural(per.unsignedDays, "day") + " not signed off");
        var label = range(per.start, per.end, today) || per.label || "the last pay period";
        return { id: "payouts-" + per.index, icon: "refresh", tone: "warn",
          title: per.crewCount ? "Payouts for " + label + " are not in QuickBooks" : "Pay period " + label + " has days not signed off",
          sub: bits.join(" \u00b7 "), action: { label: "Open payouts", to: "labor/payouts" } };
      });
    },

    function invoiceSyncErrors(data, today, look) {
      return (data.invoices || []).filter(function(i) { return i.qbSyncStatus === "error"; }).map(function(inv) {
        return { id: "sync-" + inv.id, icon: "warn", tone: "danger", title: invRef(inv) + " did not reach QuickBooks",
          sub: invWho(inv, look) + (inv.qbLastError ? " \u00b7 " + clip(inv.qbLastError, 70) : ""),
          action: { label: "Open invoice", to: "invoices/" + inv.id } };
      });
    },

    // QuickBooks holds a payment the app has not recorded: the two balances
    // disagree and QuickBooks' is the lower. An invoice QuickBooks shows fully
    // paid is settled by the poller on its own, so this is the part-paid case.
    function paymentsNotInApp(data, today, look) {
      var rows = [];
      (data.invoices || []).forEach(function(inv) {
        var f = invoiceFigures(inv);
        if (!f.open || f.qbBalance == null || f.qbBalance <= 0.005) return;
        var paid = f.appBalance - f.qbBalance;
        if (paid > 0.5) rows.push({ id: "qbpay-" + inv.id, icon: "refresh", tone: "warn", title: "A QuickBooks payment is not in the app",
          sub: invRef(inv) + " \u00b7 " + money(paid) + " paid in QuickBooks", action: { label: "Open invoice", to: "invoices/" + inv.id } });
      });
      return rows;
    },

    function billsPastDue(data) {
      var b = data.qbo && data.qbo.connected !== false && data.qbo.bills;
      if (!b || !(b.pastDue || []).length) return [];
      var vendors = [];
      b.pastDue.forEach(function(x) { if (x.vendor && vendors.indexOf(x.vendor) < 0) vendors.push(x.vendor); });
      return [{ id: "bills", icon: "warn", tone: "danger",
        title: b.pastDue.length === 1 ? "1 bill is past due" : b.pastDue.length + " bills are past due",
        sub: money(b.pastDueTotal) + (vendors.length ? " to " + listNames(vendors) : ""),
        action: { label: "Open payouts", to: "labor/payouts" } }];
    },

    // A draft nobody has touched for a week, or one pulled back after sending.
    function idleDrafts(data, today, look) {
      var cut = addDays(today, -DRAFT_IDLE_DAYS), rows = [];
      (data.invoices || []).forEach(function(inv) {
        if (inv.status !== "draft") return;
        var recalled = !!String(inv.sentDate || "").trim();
        var last = lastTouched(inv);
        if (!recalled && !(last && last <= cut)) return;
        rows.push({ inv: inv, recalled: recalled, last: last, total: invoiceFigures(inv).total });
      });
      if (rows.length > GROUP_OVER) {
        return [{ id: "drafts", icon: "draft", tone: "warn", title: rows.length + " invoices are still drafts",
          sub: money(sum(rows, function(r) { return r.total; })) + " together \u00b7 not sent", action: { label: "Open invoices", to: "invoices" } }];
      }
      return rows.map(function(r) {
        var note = r.recalled ? "recalled after sending" : (r.last ? "last changed " + day(r.last, today) : "");
        return { id: "draft-" + r.inv.id, icon: "draft", tone: "warn", title: (invWho(r.inv, look)) + " invoice is still a draft",
          sub: [invRef(r.inv), money(r.total), note].filter(Boolean).join(" \u00b7 "), action: { label: "Open invoice", to: "invoices/" + r.inv.id } };
      });
    },

    function crewRequests(data, today, look) {
      var rows = [], declined = 0, where = [];
      live(data.projects).forEach(function(p) {
        if (p.status === "completed") return;
        var n = 0;
        (p.schedule || []).forEach(function(s) {
          if (!isISO(s.date) || s.date < today) return;
          positionsOf(s).forEach(function(pos) { if (pos.status === "declined") n++; });
        });
        if (n) { declined += n; where.push(p.name); }
      });
      if (declined) rows.push({ id: "crew-declined", icon: "crew", tone: "warn",
        title: declined === 1 ? "1 crew request was declined" : declined + " crew requests were declined",
        sub: listNames(where), action: { label: "Open crew requests", to: "labor/requests" } });

      var cut = addDays(today, -REQUEST_QUIET_DAYS), quiet = [];
      (data.crewRequests || []).forEach(function(r) {
        if (!r || r.status !== "pending" || r.silent || !r.sentAt) return;
        var p = look.projects[r.projectId];
        if (!p || p.status === "completed" || p.status === "cancelled" || p.status === "ended") return;
        var sent = (data.dateOf || defaultDateOf)(r.sentAt);
        if (isISO(sent) && sent <= cut) quiet.push(sent);
      });
      if (quiet.length) {
        quiet.sort();
        rows.push({ id: "crew-quiet", icon: "crew", tone: "warn",
          title: quiet.length === 1 ? "1 crew request has no answer yet" : quiet.length + " crew requests have no answer yet",
          sub: (quiet.length === 1 ? "Sent " : "The oldest was sent ") + day(quiet[0], today), action: { label: "Open crew requests", to: "labor/requests" } });
      }
      return rows;
    },

    function quotesWaiting(data, today, look) {
      var g = quoteGroups(data, today), rows = [];
      var expired = g.awaiting.filter(function(r) { return r.expired; });
      if (expired.length === 1) {
        rows.push({ id: "quote-expired-" + expired[0].id, icon: "quote", tone: "warn", title: "The quote for " + expired[0].name + " has expired",
          sub: [expired[0].client, money(expired[0].total), expired[0].expiryLabel].filter(Boolean).join(" \u00b7 "),
          action: { label: "Open quote", to: "quotes/" + expired[0].id } });
      } else if (expired.length > 1) {
        rows.push({ id: "quotes-expired", icon: "quote", tone: "warn", title: expired.length + " quotes are past their expiry date",
          sub: money(sum(expired, function(r) { return r.total; })) + " together \u00b7 no answer yet", action: { label: "Review quotes", to: "quotes" } });
      }
      var soon = g.awaiting.filter(function(r) { return r.expiringSoon; });
      if (soon.length === 1) {
        rows.push({ id: "quote-soon-" + soon[0].id, icon: "quote", tone: "warn", title: "The quote for " + soon[0].name + " expires " + day(soon[0].expiry, today, { weekday: true }),
          sub: [soon[0].client, money(soon[0].total)].filter(Boolean).join(" \u00b7 "), action: { label: "Open quote", to: "quotes/" + soon[0].id } });
      } else if (soon.length > 1) {
        rows.push({ id: "quotes-soon", icon: "quote", tone: "warn", title: soon.length + " quotes expire within a week",
          sub: money(sum(soon, function(r) { return r.total; })) + " together", action: { label: "Review quotes", to: "quotes" } });
      }
      // Sent, still live, and the client's link has never been opened.
      var cut = addDays(today, -QUOTE_UNOPENED_DAYS), unopened = [];
      (data.quotes || []).forEach(function(q) {
        if (q.status !== "sent" || !q.sentDate || q.sentDate > cut) return;
        var exp = window.LTP_quoteExpiry(q);
        if (exp && exp < today) return;
        if (!wasEmailed(q) || wasOpened(q)) return;
        unopened.push(q);
      });
      if (unopened.length === 1) {
        var q = unopened[0];
        rows.push({ id: "quote-unopened-" + q.id, icon: "quote", tone: "warn", title: "The quote for " + (docName(q, look) || window.LTP_QUOTE_REF(q)) + " has not been opened",
          sub: [clientName(q, look), "Sent " + day(q.sentDate, today)].filter(Boolean).join(" \u00b7 "), action: { label: "Open quote", to: "quotes/" + q.id } });
      } else if (unopened.length > 1) {
        rows.push({ id: "quotes-unopened", icon: "quote", tone: "warn", title: unopened.length + " sent quotes have not been opened",
          sub: listNames(unopened.map(function(x) { return docName(x, look) || window.LTP_QUOTE_REF(x); })), action: { label: "Review quotes", to: "quotes" } });
      }
      return rows;
    },

    // About to start with nothing agreed: no accepted quote and no invoice.
    function startingWithoutQuote(data, today, look) {
      var to = addDays(today, NO_QUOTE_DAYS), rows = [];
      live(data.projects).forEach(function(p) {
        if (p.status !== "upcoming" || !isISO(p.startDate) || p.startDate < today || p.startDate > to) return;
        var agreed = (data.quotes || []).some(function(q) { return (q.status === "accepted" || q.status === "converted") && docHasProject(q, p.id); });
        var billed = (data.invoices || []).some(function(i) { return docHasProject(i, p.id); });
        if (agreed || billed) return;
        rows.push({ p: p });
      });
      rows.sort(function(a, b) { return a.p.startDate < b.p.startDate ? -1 : 1; });
      if (rows.length > GROUP_OVER) {
        return [{ id: "noquote", icon: "quote", tone: "warn", title: rows.length + " projects start soon with no accepted quote",
          sub: listNames(rows.map(function(r) { return r.p.name; })), action: { label: "Open projects", to: "projects" } }];
      }
      return rows.map(function(r) {
        return { id: "noquote-" + r.p.id, icon: "quote", tone: "warn", title: (r.p.name || "A project") + " has no accepted quote",
          sub: "Starts " + day(r.p.startDate, today, { weekday: true }), action: { label: "Open project", to: "projects/" + r.p.id } };
      });
    },

    function projectsWithoutDates(data) {
      var none = live(data.projects).filter(function(p) { return p.status === "upcoming" && !isISO(p.startDate) && !isISO(p.endDate); });
      if (!none.length) return [];
      if (none.length > GROUP_OVER) {
        return [{ id: "nodates", icon: "clock", tone: "warn", title: none.length + " projects have no dates",
          sub: listNames(none.map(function(p) { return p.name; })), action: { label: "Open projects", to: "projects" } }];
      }
      return none.map(function(p) {
        return { id: "nodates-" + p.id, icon: "clock", tone: "warn", title: (p.name || "A project") + " has no dates",
          sub: "It will not show on the calendar or start on its own", action: { label: "Open project", to: "projects/" + p.id } };
      });
    },
  ];

  function clip(s, n) { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "\u2026" : s; }
  function defaultDateOf(stamp) { return String(stamp || "").slice(0, 10); }
  function lastTouched(doc) {
    var last = doc.invoiceDate || doc.createdDate || "";
    (doc.activity || []).forEach(function(a) { if (a && isISO(a.date) && a.date > last) last = a.date; });
    return last;
  }
  function wasEmailed(doc) { return (doc.activity || []).some(function(a) { return a && a.type === "email_sent"; }); }
  function wasOpened(doc) {
    return (doc.activity || []).some(function(a) {
      return a && (a.type === "client_viewed" || a.type === "recipient_opened" || a.type === "viewed" || a.type === "client_downloaded_pdf");
    });
  }

  function attention(data, today) {
    var look = lookups(data), out = [];
    RULES.forEach(function(rule) {
      rule(data, today, look).forEach(function(row) { delete row.sort; out.push(row); });
    });
    return out;
  }

  // ── Profit & loss ────────────────────────────────────────────────────────
  // `qbo` is GET /api/qbo/dashboard (backend/qbo_reports.py): this year's
  // months up to today, and each earlier year whole, January to December.
  // Only the current period is ever "so far"; what it is compared with is the
  // complete month, quarter or year (Landry, 2027-01-01).
  var PL_KEYS = ["income", "direct", "gross", "overhead", "other", "net"];
  function plOf(months) {
    var t = { income: 0, direct: 0, gross: 0, overhead: 0, other: 0, net: 0 };
    (months || []).forEach(function(m) {
      t.income += num(m.income); t.direct += num(m.cogs); t.gross += num(m.gross);
      t.overhead += num(m.expenses); t.other += num(m.other); t.net += num(m.net);
    });
    return t;
  }
  function monthIndex(m) { return isISO(m.month + "-01") ? +m.month.slice(5, 7) - 1 : -1; }
  function monthsFrom(months, from, to) {
    return (months || []).filter(function(m) { var i = monthIndex(m); return i >= from && i <= to; });
  }
  function priorYear(qbo, year) {
    return ((qbo && qbo.priorYears) || []).filter(function(p) { return p && p.year === year; })[0] || null;
  }

  function spanHead(from, last, d, y) {
    if (from === last && d === 1) return MONTHS[from] + " 1, " + y;
    return MONTHS[from] + " 1\u2013" + (from === last ? "" : MONTHS[last] + " ") + d + ", " + y;
  }

  // An earlier year's months, January to December. (`fullMonths` is the same
  // list under the name an older server gave it.)
  function wholeYear(py) { return (py && (Array.isArray(py.fullMonths) ? py.fullMonths : py.months)) || []; }
  // True when the period ending with month `end` of that year falls before the
  // books begin: it is the oldest year held and nothing is posted in it up to
  // then. (The books start in June 2024: January 2024 is not a month with no
  // income, it is a month QuickBooks has nothing for, and is left out.)
  function beforeBooks(qbo, py, end) {
    var oldest = ((qbo && qbo.priorYears) || []).reduce(function(a, b) { return !a || (b && b.year < a.year) ? b : a; }, null);
    if (!py || py !== oldest) return false;
    return !monthsFrom(wholeYear(py), 0, end).some(function(m) {
      return ["income", "cogs", "expenses", "other", "net"].some(function(k) { return Math.abs(num(m[k])) >= 0.005; });
    });
  }
  // A complete period by name: "Jan 2026", "Jan–Mar 2026", "2026".
  function wholeHead(from, end, y) {
    if (from === 0 && end === 11) return String(y);
    return MONTHS[from] + (end === from ? "" : "\u2013" + MONTHS[end]) + " " + y;
  }

  // The table beside the chart, for "month" | "quarter" | "year". Only the
  // current period is "so far" (Jan 1–14, 2027). The column beside it is the
  // WHOLE same period one year earlier (all of January 2026, all of its first
  // quarter, all of 2026), never that period cut off at today's date: a
  // cut-off figure is one nobody recognises and no QuickBooks report shows.
  // `prevHead` names the complete period, so it is never taken for a partial one.
  function plPeriod(qbo, period) {
    var asOf = (qbo && qbo.asOf) || "";
    if (!isISO(asOf)) return null;
    var p = parts(asOf), last = p.m;
    var from = period === "year" ? 0 : (period === "quarter" ? last - (last % 3) : last);
    var end = period === "year" ? 11 : (period === "quarter" ? from + 2 : last);
    var cur = plOf(monthsFrom(qbo.months, from, last));
    var py = priorYear(qbo, p.y - 1);
    if (beforeBooks(qbo, py, end)) py = null;
    var prev = py ? plOf(monthsFrom(wholeYear(py), from, end)) : null;
    var prevHead = py ? wholeHead(from, end, py.year) : "";
    var rows = {};
    PL_KEYS.forEach(function(k) {
      var c = cur[k], v = prev ? prev[k] : null;
      var ch = prev ? change(c, v) : null;
      rows[k] = { cur: c, prev: v, change: prev ? c - v : null,
        pct: ch ? (ch.up ? (ch.pct === 0 ? "" : "+") : "\u2212") + ch.pct + "%" : "" };
    });
    return { period: period, from: from, to: last, year: p.y, prevYear: py ? py.year : null, prevHead: prevHead,
      head: spanHead(from, last, p.d, p.y), rows: rows };
  }

  // The two headline figures and their year lines. Income is this month so far
  // against the WHOLE same month of every earlier year held ("Jan 2026"); net
  // profit is this year so far against each whole earlier year ("2026"). As in
  // the table, only the current figure is "so far", and the two agree with it.
  function headline(qbo) {
    var asOf = (qbo && qbo.asOf) || "";
    if (!isISO(asOf)) return null;
    var p = parts(asOf);
    function build(from, end, key) {
      var cur = plOf(monthsFrom(qbo.months, from, p.m))[key];
      var years = ((qbo.priorYears) || []).slice().sort(function(a, b) { return b.year - a.year; })
        .filter(function(py) { return !beforeBooks(qbo, py, end); }).map(function(py) {
          return { year: py.year, label: wholeHead(from, end, py.year), value: plOf(monthsFrom(wholeYear(py), from, end))[key] };
        });
      var last = years.filter(function(y) { return y.year === p.y - 1; })[0];
      return { value: cur, change: last ? change(cur, last.value) : null, years: years };
    }
    return { income: build(p.m, p.m, "income"), net: build(0, 11, "net") };
  }

  // A round axis: four equal steps that reach `max`, the step one of
  // 1 / 2 / 2.5 / 5 times a power of ten.
  function niceStep(max, steps) {
    var n = steps || 4, raw = Math.max(num(max), n) / n, pow = Math.pow(10, Math.floor(Math.log10(raw)));
    var pick = [1, 2, 2.5, 5, 10].filter(function(k) { return k * pow >= raw - 1e-9; })[0];
    return pick * pow;
  }
  function axisLabel(v) {
    var a = Math.abs(v), s;
    if (a === 0) return "0";
    if (a >= 1e6) s = trim(a / 1e6) + "M";
    else if (a >= 1e3) s = trim(a / 1e3) + "K";
    else s = String(Math.round(a));
    return (v < 0 ? "\u2212" : "") + s;
  }
  function trim(n) { return String(Math.round(n * 10) / 10).replace(/\.0$/, ""); }

  // Twelve columns for the year in view, the months not reached yet empty, and
  // the two axes: income and costs from zero up, net profit either side of zero.
  function plChart(qbo, period) {
    var per = plPeriod(qbo, period || "year");
    if (!per) return null;
    var byIdx = {};
    (qbo.months || []).forEach(function(m) { var i = monthIndex(m); if (i >= 0) byIdx[i] = m; });
    var asOfDay = parts(qbo.asOf).d;
    var months = MONTHS.map(function(label, i) {
      var m = byIdx[i], has = !!m && i <= per.to;
      var direct = has ? num(m.cogs) : 0, overhead = has ? num(m.expenses) : 0;
      return { index: i, label: label, short: label.charAt(0), has: has, lit: i >= per.from && i <= per.to,
        // The month in progress says so, so half a month is not read as a whole one.
        title: MONTHS_LONG[i] + " " + per.year + (has && i === per.to ? ", to the " + ordinal(asOfDay) : ""),
        tableLabel: label + (has && i === per.to ? (asOfDay === 1 ? " 1" : " 1\u2013" + asOfDay) : ""),
        income: has ? num(m.income) : 0, direct: direct, overhead: overhead, costs: direct + overhead, net: has ? num(m.net) : 0 };
    });
    var top = 0, gain = 0, loss = 0;
    months.forEach(function(m) { top = Math.max(top, m.income, m.costs); gain = Math.max(gain, m.net); loss = Math.max(loss, -m.net); });
    var step = niceStep(top, 4), max = step * 4;
    // Net profit shares the scale above it (a dollar is the same height in
    // both), with room for the largest gain and the largest loss to the
    // nearest half step.
    var half = step / 2;
    var up = Math.max(step, Math.ceil(gain / half - 1e-9) * half);
    var down = loss > 0 ? Math.ceil(loss / half - 1e-9) * half : 0;
    var netStep = up >= step * 2 ? step * 2 : step;
    var lossStep = down >= netStep * 2 ? netStep : netStep / 2;
    var ticks = [0, 1, 2, 3, 4].map(function(k) { return k * step; });
    var netTicks = [0];
    for (var v = netStep; v <= up + 1e-9; v += netStep) netTicks.push(v);
    for (var w = lossStep; w <= down + 1e-9; w += lossStep) netTicks.push(-w);
    return { year: per.year, months: months, max: max, step: step, ticks: ticks, netUp: up, netDown: down, netTicks: netTicks };
  }
  function ordinal(n) {
    var s = ["th", "st", "nd", "rd"], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }

  // Income by type: one bar per income account that brought money in, and the
  // accounts that take it away (discounts) as lines under the bars.
  function incomeByType(qbo) {
    var rows = ((qbo && qbo.incomeByType) || []).filter(function(r) { return r && num(r.amount) !== 0; });
    var bars = rows.filter(function(r) { return num(r.amount) > 0; }).sort(function(a, b) { return b.amount - a.amount; });
    var less = rows.filter(function(r) { return num(r.amount) < 0; });
    return { bars: bars, less: less, max: bars.length ? num(bars[0].amount) : 0, total: num(qbo && qbo.incomeTotal) };
  }
  function topClients(qbo, limit) {
    var rows = ((qbo && qbo.topClients) || []).filter(function(r) { return r && num(r.amount) > 0; })
      .sort(function(a, b) { return b.amount - a.amount; }).slice(0, limit || 7);
    return { bars: rows, max: rows.length ? num(rows[0].amount) : 0 };
  }

  window.LTP_DASH = {
    // dates and numbers
    addDays: addDays, diffDays: diffDays, day: day, range: range, money: money, signed: signed, change: change,
    plural: plural, listNames: listNames, axisLabel: axisLabel, niceStep: niceStep,
    // the app's own records
    invoiceFigures: invoiceFigures, owedStats: owedStats, crewGap: crewGap,
    projectGroups: projectGroups, quoteGroups: quoteGroups, attention: attention,
    declineState: declineState, dismissEntry: dismissEntry, reopenEntry: reopenEntry, DISMISS_TYPE: DISMISS_TYPE,
    // QuickBooks figures
    plPeriod: plPeriod, plChart: plChart, headline: headline, incomeByType: incomeByType, topClients: topClients,
    COMING_UP_ROWS: COMING_UP_ROWS, CREW_WINDOW_DAYS: CREW_WINDOW_DAYS,
  };
})();
