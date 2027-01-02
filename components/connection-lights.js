// LTP connection status lights — the small dots at the right of the top bar.
//
// One light per outside connection the app depends on:
//
//   QuickBooks  the workspace's QuickBooks Online company (one for everyone)
//   Google      the signed-in user's OWN Google sign-in, which sends their mail
//   Live        this window's live-update stream to the app server
//
// The first two come from GET /api/connections (backend/routes/connections.py),
// which answers in one shape — { state, label, detail, action } — so a new
// service added there shows up here with one more entry in SERVICES. The third
// never touches the network: it reads window.LTP_LIVE.status().
//
//   green  working            amber  working, but needs a look
//   red    needs reconnecting grey   not set up / not checked yet
//
// Colour is never the only signal: clicking the lights opens a panel that says
// each state in words and offers the fix (Settings for QuickBooks, signing in
// again for Google).
//
// Depends on: React, window.LTP_THEME, window.LTP_NAV_REGISTRY (sign-in return).
(function() {
  var STATUS_URL = "/api/connections";

  // The server checks are cheap, but nothing about a connection changes fast.
  // Poll slowly while the tab is visible, and re-check on return to the tab —
  // that is when someone has just reconnected something in another tab.
  var POLL_MS = 120000;
  var FOCUS_MIN_GAP_MS = 20000;
  // The live light is a local read, so it can follow the stream closely.
  var LIVE_TICK_MS = 3000;

  var SERVICES = [
    { key: "quickbooks", name: "QuickBooks", short: "QBO" },
    { key: "google",     name: "Google",     short: "Google" },
    { key: "live",       name: "Live updates", short: "Live" },
  ];

  var UNKNOWN = { state: "off", label: "Checking\u2026", detail: "", action: null };

  function colorFor(B, state) {
    if (state === "ok") return B.success;
    if (state === "warn") return B.warn;
    if (state === "down") return B.danger;
    return B.textMut;
  }

  // Pure: the Live light's verdict from LTP_LIVE.status() and navigator.onLine.
  function liveVerdict(status, online) {
    if (online === false) {
      return { state: "down", label: "Offline", action: null,
               detail: "This device is offline. Changes made elsewhere won't show until it reconnects." };
    }
    if (!status) return UNKNOWN;
    if (status.live) {
      return { state: "ok", label: "Connected", action: null,
               detail: "Changes made in other windows and by crew show up here right away." };
    }
    if (status.polling) {
      return { state: "warn", label: "Checking every 15s", action: null,
               detail: "The live stream isn't staying open, so this window is checking for changes every 15 seconds instead." };
    }
    return { state: "warn", label: "Connecting\u2026", action: null,
             detail: "Connecting to the app server for live updates." };
  }

  // Pure: the one-line summary read out for the button (and shown as its tooltip).
  function summarize(verdicts) {
    return SERVICES.map(function(s) {
      return s.name + ": " + ((verdicts[s.key] || UNKNOWN).label);
    }).join(". ");
  }

  // Pure: what the server verdicts become when the status call itself fails.
  function unreachable() {
    var v = { state: "warn", label: "Couldn't check", action: null,
              detail: "The app server didn't answer the status check." };
    return { quickbooks: v, google: v };
  }

  function LTPConnectionLights(props) {
    var h = React.createElement;
    var useState = React.useState, useEffect = React.useEffect, useRef = React.useRef;
    var B = window.LTP_THEME;
    var isMobile = props.isMobile;

    var serverPair = useState(null);
    var server = serverPair[0], setServer = serverPair[1];
    var livePair = useState(UNKNOWN);
    var live = livePair[0], setLive = livePair[1];
    var openPair = useState(false);
    var open = openPair[0], setOpen = openPair[1];
    var rootRef = useRef(null);
    var lastCheckRef = useRef(0);

    // ── Server-side connections ───────────────────────────────────────────
    useEffect(function() {
      var alive = true;
      function check() {
        lastCheckRef.current = Date.now();
        fetch(STATUS_URL, { credentials: "include" })
          .then(function(r) {
            // 401 = the session ended; the data layer already sends the user
            // to sign in, so just leave the lights as they were.
            if (r.status === 401) return null;
            return r.ok ? r.json() : unreachable();
          })
          .then(function(s) {
            if (!alive || !s) return;
            setServer(s);
            // Keep the Send modals' gate in step: if Google just turned out to
            // be dead, they should show their reconnect banner too.
            if (s.google && s.google.state === "down") window.LTP_GMAIL_CONNECTED = false;
          })
          .catch(function() { if (alive) setServer(unreachable()); });
      }
      function onReturn() {
        if (document.visibilityState === "hidden") return;
        if (Date.now() - lastCheckRef.current >= FOCUS_MIN_GAP_MS) check();
      }
      check();
      var t = setInterval(function() { if (document.visibilityState !== "hidden") check(); }, POLL_MS);
      window.addEventListener("focus", onReturn);
      document.addEventListener("visibilitychange", onReturn);
      window.addEventListener("online", check);
      return function() {
        alive = false;
        clearInterval(t);
        window.removeEventListener("focus", onReturn);
        document.removeEventListener("visibilitychange", onReturn);
        window.removeEventListener("online", check);
      };
    }, []);

    // ── Live-update stream ────────────────────────────────────────────────
    useEffect(function() {
      function read() {
        var st = null;
        try { st = window.LTP_LIVE && window.LTP_LIVE.status ? window.LTP_LIVE.status() : null; } catch (e) { st = null; }
        var v = liveVerdict(st, typeof navigator !== "undefined" ? navigator.onLine : true);
        // Same verdict → same object, so an unchanged tick does not re-render.
        setLive(function(prev) { return prev.state === v.state && prev.label === v.label ? prev : v; });
      }
      read();
      var t = setInterval(read, LIVE_TICK_MS);
      window.addEventListener("online", read);
      window.addEventListener("offline", read);
      return function() {
        clearInterval(t);
        window.removeEventListener("online", read);
        window.removeEventListener("offline", read);
      };
    }, []);

    // Close on outside click / Escape — same pattern as the user menu.
    useEffect(function() {
      if (!open) return;
      function outside(e) { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false); }
      function esc(e) { if (e.key === "Escape") setOpen(false); }
      document.addEventListener("mousedown", outside);
      document.addEventListener("keydown", esc);
      return function() {
        document.removeEventListener("mousedown", outside);
        document.removeEventListener("keydown", esc);
      };
    }, [open]);

    var verdicts = {
      quickbooks: (server && server.quickbooks) || UNKNOWN,
      google: (server && server.google) || UNKNOWN,
      live: live,
    };

    function dot(state, size) {
      var c = colorFor(B, state);
      return h("span", { "aria-hidden": "true", style: {
        width: size, height: size, borderRadius: "50%", background: c, flexShrink: 0, display: "inline-block",
        // A soft halo on the lit states so a 7px dot still reads as a light;
        // grey ("off") stays flat.
        boxShadow: state === "off" ? "none" : "0 0 0 2px " + c + "2E",
      } });
    }

    function actionFor(key, v) {
      if (v.action === "signin") {
        return { text: "Sign in with Google again", run: function() {
          if (window.LTP_NAV_REGISTRY) window.LTP_NAV_REGISTRY.stashReturnTo();
          window.location.href = "/auth/login";
        } };
      }
      if (v.action === "settings") {
        if (!props.isAdmin) return { note: "Ask an admin to reconnect it in Settings." };
        return { text: "Open Settings", run: function() { setOpen(false); props.nav("settings"); } };
      }
      return null;
    }

    var summary = summarize(verdicts);

    return h("div", { ref: rootRef, style: { position: "relative", display: "flex", alignItems: "center" } },
      h("button", {
        type: "button",
        className: "ltp-conn-lights",
        onClick: function() { setOpen(!open); },
        "aria-label": "Connection status. " + summary,
        "aria-expanded": open ? "true" : "false",
        title: summary,
        style: { display: "flex", alignItems: "center", gap: isMobile ? 7 : 12, background: open ? B.raised : "transparent",
                 border: "1px solid " + (open ? B.border : "transparent"), borderRadius: "999px",
                 // Phones get a taller hit area; the dots themselves stay small.
                 padding: isMobile ? "10px 8px" : "5px 10px", cursor: "pointer", fontFamily: "inherit" },
        onMouseOver: function(e) { e.currentTarget.style.background = B.raised; },
        onMouseOut:  function(e) { if (!open) e.currentTarget.style.background = "transparent"; },
      },
        SERVICES.map(function(s) {
          var v = verdicts[s.key];
          return h("span", { key: s.key, "data-conn": s.key, "data-state": v.state,
            style: { display: "flex", alignItems: "center", gap: 5 } },
            dot(v.state, 7),
            !isMobile && h("span", { style: { fontSize: "10px", fontWeight: 600, letterSpacing: "0.04em", color: B.textMut } }, s.short));
        })
      ),
      open && h("div", { role: "dialog", "aria-label": "Connection status",
        style: { position: "absolute", top: "calc(100% + 6px)", right: isMobile ? -40 : 0, width: 300, maxWidth: "calc(100vw - 24px)",
                 background: B.surface, border: "1px solid " + B.border, borderRadius: "8px", boxShadow: "0 8px 24px rgba(0,0,0,0.4)",
                 zIndex: 2500, overflow: "hidden", textAlign: "left" } },
        h("div", { style: { padding: "10px 14px", borderBottom: "1px solid " + B.border, fontSize: "10px", fontWeight: 700, letterSpacing: "0.1em", textTransform: "uppercase", color: B.textMut } }, "Connections"),
        SERVICES.map(function(s, i) {
          var v = verdicts[s.key];
          var act = actionFor(s.key, v);
          return h("div", { key: s.key, style: { padding: "11px 14px", borderBottom: i < SERVICES.length - 1 ? "1px solid " + B.border : "none" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: 9 } },
              dot(v.state, 8),
              h("span", { style: { fontSize: "12px", fontWeight: 700, color: B.text, flex: 1 } }, s.name),
              h("span", { style: { fontSize: "11px", fontWeight: 600, color: colorFor(B, v.state) } }, v.label)),
            v.detail && h("div", { style: { fontSize: "11px", color: B.textSec, lineHeight: 1.45, marginTop: 5, paddingLeft: 17, overflowWrap: "anywhere" } }, v.detail),
            act && act.note && h("div", { style: { fontSize: "11px", color: B.textMut, marginTop: 5, paddingLeft: 17 } }, act.note),
            act && act.run && h("button", { type: "button", onClick: act.run,
              style: { marginTop: 8, marginLeft: 17, background: "transparent", border: "1px solid " + B.border, borderRadius: "6px", padding: "5px 11px", color: B.accent, fontSize: "11px", fontWeight: 700, fontFamily: "inherit", cursor: "pointer" } }, act.text));
        })
      )
    );
  }

  window.LTPConnectionLights = LTPConnectionLights;
  // Exposed for tests/test_connection_lights.js.
  window.LTP_CONNECTION_LIGHTS = { liveVerdict: liveVerdict, summarize: summarize, unreachable: unreachable, SERVICES: SERVICES };
})();
