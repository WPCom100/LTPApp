// ═══════════════════════════════════════════════════════════════════════════
//   SETTINGS MODULE — company info, branding, defaults
// ═══════════════════════════════════════════════════════════════════════════
(function() {
  "use strict";
  var h = React.createElement, B = window.LTP_THEME;
  var useState = React.useState, useEffect = React.useEffect, useRef = React.useRef;

  var sectionStyle = { background: B.surface, border: "1px solid " + B.border, borderRadius: "8px", padding: "18px 20px", marginBottom: 14 };
  var sectionTitle = { fontSize: "13px", fontWeight: 700, color: B.text, marginBottom: 14 };

  // Circular team-member avatar. Renders the cached/Google photo, but falls back
  // to the initial-letter placeholder BOTH when there's no usable http(s) URL
  // AND when the image fails to load (a rotted Google URL, an uncached user) —
  // so a broken photo shows a clean initial, never a broken-image icon. Resets
  // its error state when the URL changes (e.g. after an admin re-pull succeeds).
  function TeamAvatar(props) {
    var u = props.u, size = props.size || 32;
    var failedState = useState(false);
    var failed = failedState[0], setFailed = failedState[1];
    useEffect(function() { setFailed(false); }, [u.pictureUrl]);
    var canShow = u.pictureUrl && /^https?:\/\//i.test(u.pictureUrl) && !failed;
    if (canShow) {
      return h("img", { src: u.pictureUrl, alt: u.name || u.email, referrerPolicy: "no-referrer",
        onError: function() { setFailed(true); },
        style: { width: size, height: size, borderRadius: "50%", objectFit: "cover", flexShrink: 0, border: "1px solid " + B.border } });
    }
    return h("div", { style: { width: size, height: size, borderRadius: "50%", background: B.bg, border: "1px solid " + B.border, display: "flex", alignItems: "center", justifyContent: "center", color: B.textMut, fontSize: "11px", fontWeight: 700, flexShrink: 0 } },
      (u.name || u.email || "?").charAt(0).toUpperCase());
  }

  // A settings section. On desktop it renders exactly as before (a bordered
  // card with a heading). On mobile the long settings page becomes unwieldy, so
  // each section collapses into a tap-to-expand accordion panel — the first one
  // starts open. Every section header is a full-width tap target.
  function AccordionSection(props) {
    var isMobile = window.LTP_useIsMobile();
    var kids = React.Children.toArray(props.children);
    var openState = useState(props.defaultOpen != null ? props.defaultOpen : !isMobile);
    var open = openState[0], setOpen = openState[1];
    if (!isMobile) {
      // break-inside:avoid keeps a card from splitting across the desktop
      // two-column masonry (a harmless no-op when the page is a single
      // column, i.e. narrow desktop and the full-width sections below).
      var cardStyle = Object.assign({}, sectionStyle, {
        breakInside: "avoid",
        WebkitColumnBreakInside: "avoid",
      });
      return h("div", { style: cardStyle }, h("div", { style: sectionTitle }, props.title), kids);
    }
    return h("div", { style: { background: B.surface, border: "1px solid " + B.border, borderRadius: "8px", marginBottom: 12, overflow: "hidden" } },
      h("button", { onClick: function() { setOpen(!open); }, className: "ltp-tap",
        style: { width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, background: "transparent", border: "none", padding: "16px 18px", cursor: "pointer", fontFamily: "inherit", textAlign: "left" } },
        h("span", { style: { fontSize: "14px", fontWeight: 700, color: B.text } }, props.title),
        h("span", { style: { fontSize: "16px", lineHeight: 1, color: B.textMut, transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s", flexShrink: 0 } }, "›")),
      open && h("div", { style: { padding: "0 18px 18px" } }, kids));
  }

  // ── Notifications panel ────────────────────────────────────────────────────
  // Per-DEVICE push toggle (this browser's subscription), rendered inside the
  // Settings "Notifications" accordion. Push on iOS only works from a
  // home-screen install, so this walks the user through the gate:
  //   • no API / not standalone  → explain what's needed (add to Home Screen)
  //   • server not configured    → "not set up yet" (admin sets VAPID vars)
  //   • otherwise                → an Enable / Disable toggle
  // All work goes through window.LTP_Push (components/push.js); enable() is
  // called straight from the button's onClick so it counts as a user gesture.
  function NotificationsPanel() {
    var stateHook = useState(null);       // null = loading
    var st = stateHook[0], setSt = stateHook[1];
    var busyHook = useState(false);
    var busy = busyHook[0], setBusy = busyHook[1];

    function refresh() {
      if (!window.LTP_Push) { setSt({ unsupported: true }); return; }
      window.LTP_Push.getState().then(setSt).catch(function() { setSt({ unsupported: true }); });
    }
    useEffect(function() { refresh(); }, []);

    function toast(title, opts) { if (window.LTP_toast) window.LTP_toast(title, opts); }

    function onEnable() {
      setBusy(true);
      window.LTP_Push.enable().then(function(res) {
        setBusy(false);
        if (res.ok) {
          toast("Notifications on", { message: "This device will receive alerts.", variant: "success" });
        } else {
          var reasons = {
            "not-standalone": "Add LTPApp to your Home Screen first, then open it from there.",
            "not-configured": "Push isn't set up on the server yet.",
            "denied": "Notification permission was blocked. Enable it in your device settings for LTPApp.",
            "unsupported": "This browser doesn't support notifications.",
            "network": "Subscribed, but couldn't reach the server — try again.",
            "server-error": "The server rejected the subscription — try again.",
          };
          toast("Couldn't enable notifications", { message: reasons[res.reason] || ("Error: " + res.reason), variant: "error" });
        }
        refresh();
      });
    }

    function onDisable() {
      setBusy(true);
      window.LTP_Push.disable().then(function() {
        setBusy(false);
        toast("Notifications off", { message: "This device won't receive alerts.", variant: "info" });
        refresh();
      });
    }

    var note = { fontSize: "11px", color: B.textMut, lineHeight: 1.5 };

    if (st === null) {
      return h("div", { style: note }, "Checking notification status…");
    }
    // Browser genuinely can't do Web Push.
    if (st.unsupported || !st.apisPresent) {
      return h("div", { style: note }, "This browser doesn't support push notifications.");
    }
    // APIs exist but the app isn't installed to the Home Screen (the iOS gate).
    if (!st.standalone) {
      return h("div", null,
        h("div", { style: Object.assign({}, note, { marginBottom: 8 }) },
          "To get notifications on iPhone or iPad, add LTPApp to your Home Screen and open it from there:"),
        h("ol", { style: { margin: 0, paddingLeft: 18, fontSize: "11px", color: B.textSec, lineHeight: 1.7 } },
          h("li", null, "Tap the Share button in Safari."),
          h("li", null, "Choose “Add to Home Screen”."),
          h("li", null, "Open LTPApp from the new icon, then come back here.")));
    }
    // Server hasn't been given VAPID keys.
    if (!st.configured) {
      return h("div", { style: note },
        "Push notifications aren’t set up on the server yet. Once the VAPID keys are configured, this device can subscribe.");
    }

    var on = !!st.subscribed;
    return h("div", null,
      h("div", { style: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" } },
        h("span", { style: { display: "inline-flex", alignItems: "center", gap: 7, fontSize: "12px", fontWeight: 700, color: on ? B.success : B.textMut } },
          h("span", { style: { width: 8, height: 8, borderRadius: "50%", background: on ? B.success : B.textMut, display: "inline-block" } }),
          on ? "On for this device" : "Off for this device"),
        on
          ? h(window.Btn, { small: true, variant: "ghost", onClick: onDisable, disabled: busy }, busy ? "Working…" : "Turn Off")
          : h(window.Btn, { small: true, onClick: onEnable, disabled: busy }, busy ? "Working…" : "Turn On")),
      h("div", { style: Object.assign({}, note, { marginTop: 10 }) },
        "Notifications are per-device — turn them on for each phone or tablet you want alerted. You’ll get a push when a crew member responds to a request."));
  }

  window.SettingsView = function({ settings, setSettings, invoices, quotes, services }) {
    var isMobile = window.LTP_useIsMobile();
    // Wide-desktop two-column layout. Below this width — tablets, split
    // windows, and smaller laptops (especially with the sidebar open) — the
    // page stays the original single centered column; only genuinely wide
    // screens get the denser two-column masonry that cuts the scrolling.
    var isWide = window.LTP_useMediaQuery("(min-width: 1200px)");
    var [draft, setDraft] = useState(Object.assign({}, settings));
    // Owned-state guard — see theme.js. Synchronous global mirror prevents
    // a save+nav from flashing a bogus "unsaved changes" prompt.
    var unsavedPair = window.LTP_useUnsavedGuard();
    var isDirty = unsavedPair[0];
    var setIsDirty = unsavedPair[1];
    var [saved, setSaved] = useState(false);
    var [dlg, setDlg] = useState(null);
    var cleanRef = useRef(settings);
    // Clean snapshot of the team-member rows — used to diff which users
    // changed on Save and to revert them on Discard. Team-member edits now
    // flow through the page's Save button instead of auto-saving on blur.
    var usersCleanRef = useRef(null);
    // Team Members section — fetched from /api/users (admin-only on the
    // backend so a non-admin reaching this view sees a graceful empty list
    // + a 403 message, not a crash). users is null while loading, [] for
    // empty, otherwise an array of user dicts.
    var [users, setUsers] = useState(null);
    var [usersErr, setUsersErr] = useState(null);
    // QuickBooks Online connection status (non-secret booleans + masked
    // metadata from /api/qbo/status). null while loading.
    var [qbo, setQbo] = useState(null);
    // Claude connector (read-only MCP endpoint) status + approved connections
    // from /api/mcp/status. null while loading, "forbidden" for non-admins.
    var [mcp, setMcp] = useState(null);
    // Bump to force a re-render after clearing the (non-React) error-log global,
    // without writing a junk key into the persisted settings draft.
    var [, bumpErrLog] = useState(0);

    useEffect(function() { setDraft(Object.assign({}, settings)); cleanRef.current = settings; setIsDirty(false); }, []);

    // Settings is a real draft editor (it owns a dirty flag), so it gets the
    // full treatment rather than the warn-only watch: adopt a newer blob when
    // nothing is unsaved, keep the local edits and warn once when there is.
    // Having a dirty flag is also what stops it warning about its OWN save —
    // save() clears the flag first, so the write coming back reads as an adopt.
    //
    // Note the server SHALLOW-MERGES settings, so two admins editing different
    // keys compose rather than collide; this covers the same-key case.
    window.LTP_useRemoteEdits(
      settings, function(s) { return s; }, isDirty,
      function(fresh) { setDraft(Object.assign({}, fresh)); cleanRef.current = fresh; },
      { title: "Settings changed elsewhere",
        message: "Another window updated settings while you were editing. Your unsaved changes are kept \u2014 saving will replace the newer values." },
      "settings", "settings");

    function loadUsers() {
      fetch("/api/users")
        .then(function(r) {
          if (r.status === 403) { setUsers([]); setUsersErr("Admin access required to manage team members."); return null; }
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function(data) { if (data) { setUsers(data); usersCleanRef.current = data.map(function(u) { return Object.assign({}, u); }); setUsersErr(null); } })
        .catch(function(e) { setUsers([]); setUsersErr("Could not load users: " + String(e.message || e)); });
    }
    useEffect(loadUsers, []);

    function patchUser(userId, patch) {
      // Optimistic update — apply the patch locally so the UI doesn't feel
      // laggy, then reconcile with the server response. On error, reload
      // the canonical list so the optimistic change doesn't stick.
      setUsers(function(prev) {
        if (!Array.isArray(prev)) return prev;
        return prev.map(function(u) { return u.id === userId ? Object.assign({}, u, patch) : u; });
      });
      fetch("/api/users/" + userId, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      })
        .then(function(r) {
          if (!r.ok) return r.json().then(function(err) { throw new Error(err.detail && err.detail.reason ? err.detail.reason : "HTTP " + r.status); });
          return r.json();
        })
        .then(function(saved) {
          setUsers(function(prev) {
            if (!Array.isArray(prev)) return prev;
            return prev.map(function(u) { return u.id === userId ? saved : u; });
          });
          // Reconcile the clean snapshot to the authoritative server row so a
          // later edit diffs against what's actually persisted.
          if (Array.isArray(usersCleanRef.current)) {
            usersCleanRef.current = usersCleanRef.current.map(function(u) { return u.id === userId ? saved : u; });
          }
          setUsersErr(null);
        })
        .catch(function(e) {
          setUsersErr("Save failed: " + String(e.message || e));
          loadUsers();  // reload to drop the stale optimistic patch
        });
    }

    // Apply a team-member edit to local state and mark the page dirty (the PUT
    // is deferred to Save, so title/phone/role join the page's Save/Discard
    // flow instead of auto-saving on blur).
    function editUser(userId, patch) {
      setUsers(function(prev) {
        if (!Array.isArray(prev)) return prev;
        return prev.map(function(u) { return u.id === userId ? Object.assign({}, u, patch) : u; });
      });
      setIsDirty(true);
    }

    // Re-pull a user's profile photo. Fires IMMEDIATELY (own POST, not deferred
    // to the page Save) — it doesn't touch title/phone/role, so it shouldn't
    // ride the Save/Discard flow. The backend first tries a live server-side
    // download from the stored Google URL (often works even when the browser
    // can't load it); if that succeeds the photo updates right now, otherwise it
    // queues a re-pull for the user's next sign-in. We merge only the changed
    // fields into BOTH users and the clean snapshot so unsaved title/phone/role
    // edits on that row are preserved and no spurious dirty diff is introduced.
    function repullPhoto(userId) {
      fetch("/api/users/" + userId + "/refresh-photo", { method: "POST", credentials: "include" })
        .then(function(r) {
          if (!r.ok) return r.json().then(function(err) { throw new Error(err.detail && err.detail.reason ? err.detail.reason : "HTTP " + r.status); });
          return r.json();
        })
        .then(function(saved) {
          // On an immediate cache, adopt the fresh pictureUrl (new ?v= busts the
          // browser cache so the new image shows at once); otherwise just mark
          // it queued.
          var patch = saved.photoCachedNow
            ? { pictureUrl: saved.pictureUrl, photoRefreshRequested: false }
            : { photoRefreshRequested: true };
          var apply = function(u) { return u.id === userId ? Object.assign({}, u, patch) : u; };
          setUsers(function(prev) { return Array.isArray(prev) ? prev.map(apply) : prev; });
          if (Array.isArray(usersCleanRef.current)) usersCleanRef.current = usersCleanRef.current.map(apply);
          if (window.LTP_toast) {
            if (saved.photoCachedNow) {
              window.LTP_toast("Photo updated", {
                message: (saved.name || saved.email || "This user") + "'s profile photo has been refreshed.",
                variant: "success" });
            } else {
              window.LTP_toast("Photo re-pull queued", {
                message: "Couldn't fetch it right now — it'll refresh on " + (saved.name || saved.email || "the user") + "'s next sign-in.",
                variant: "info" });
            }
          }
        })
        .catch(function(e) {
          if (window.LTP_toast) window.LTP_toast("Couldn't queue photo re-pull", { message: String(e.message || e), variant: "error" });
        });
    }

    function loadQbo() {
      fetch("/api/qbo/status", { credentials: "include" })
        .then(function(r) { return r.ok ? r.json() : null; })
        .then(function(s) { if (s) setQbo(s); })
        .catch(function() {});
    }
    useEffect(loadQbo, []);

    function loadMcp() {
      fetch("/api/mcp/status", { credentials: "include" })
        .then(function(r) {
          if (r.status === 403) return "forbidden";
          return r.ok ? r.json() : null;
        })
        .then(function(s) { if (s) setMcp(s); })
        .catch(function() {});
    }
    useEffect(loadMcp, []);
    function revokeMcp(conn) {
      setDlg({ title: "Disconnect Claude",
        message: "Remove " + (conn.clientName || "this Claude connection") + "? It stops reading LTPApp right away. Connecting again means signing in and approving it again.",
        variant: "danger", confirmLabel: "Disconnect",
        onConfirm: function() {
          fetch("/api/mcp/grants/" + encodeURIComponent(conn.id) + "/revoke", { method: "POST", credentials: "include" })
            .then(function(r) {
              setDlg(null); loadMcp();
              if (window.LTP_toast) window.LTP_toast(r.ok ? "Claude disconnected" : "Disconnect failed",
                r.ok ? { variant: "info" } : { message: "The server refused — try again.", variant: "error" });
            })
            .catch(function() { setDlg(null); loadMcp(); if (window.LTP_toast) window.LTP_toast("Disconnect failed", { message: "Could not reach the server — try again.", variant: "error" }); });
        } });
    }

    // Per-connection "Allow edits" (mcp_grants.allow_writes): off by default.
    // When on, Claude's edit tools (backend/mcp_writes.py) can create and change
    // projects, schedules, draft quotes and invoices, companies, contacts and
    // crew through the same server routes the screens use. They never send,
    // sync to QuickBooks or delete.
    function setMcpWrites(conn, allow) {
      function go() {
        fetch("/api/mcp/grants/" + encodeURIComponent(conn.id) + "/allow-writes",
          { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ allow: allow }) })
          .then(function(r) {
            setDlg(null); loadMcp();
            if (window.LTP_toast) window.LTP_toast(r.ok ? (allow ? "Claude can now make edits" : "Claude is read-only again") : "Change failed",
              r.ok ? { variant: "info" } : { message: "The server refused — try again.", variant: "error" });
          })
          .catch(function() { setDlg(null); loadMcp(); if (window.LTP_toast) window.LTP_toast("Change failed", { message: "Could not reach the server — try again.", variant: "error" }); });
      }
      if (!allow) { go(); return; }
      setDlg({ title: "Allow Claude to make edits",
        message: "Claude will be able to create and change projects, schedules, draft quotes and invoices, companies, contacts and crew, as " + (conn.approvedBy || "the admin who connected it") + ", with the same checks as the app's screens. It can't send quotes, invoices or crew emails, sync to QuickBooks, delete, or cancel bookings. Every change is marked \"via Claude\" in the history.",
        confirmLabel: "Allow edits", onConfirm: go });
    }

    function connectQbo() { window.location.href = "/api/qbo/connect"; }
    // Income-account list refresh — explicitly button-driven (the chart of
    // accounts is near-static, so there's no background sync; see
    // backend/routes/qbo.py POST /api/qbo/accounts/refresh).
    var [refreshingAccounts, setRefreshingAccounts] = useState(false);
    function refreshAccounts() {
      setRefreshingAccounts(true);
      fetch("/api/qbo/accounts/refresh", { method: "POST", credentials: "include" })
        .then(function(r) { return r.json().then(function(body) { return { ok: r.ok, body: body }; }); })
        .then(function(res) {
          setRefreshingAccounts(false);
          if (!res.ok) throw new Error((res.body && res.body.error) || "HTTP error");
          setQbo(function(prev) { return Object.assign({}, prev, {
            incomeAccounts: res.body.incomeAccounts,
            incomeAccountsUpdatedAt: res.body.incomeAccountsUpdatedAt,
          }); });
          if (window.LTP_toast) window.LTP_toast("Account list updated", {
            message: res.body.incomeAccounts.length + " income account" + (res.body.incomeAccounts.length === 1 ? "" : "s") + " loaded from QuickBooks.",
            variant: "success" });
        })
        .catch(function(e) {
          setRefreshingAccounts(false);
          if (window.LTP_toast) window.LTP_toast("Account list update failed", { message: String(e.message || e), variant: "error" });
        });
    }
    // Options for an income-account select: the default choice, the cached
    // account list, and (defensively) the currently-saved id when it's missing
    // from the cache — so an existing mapping never silently displays as the
    // default just because the list hasn't been refreshed.
    function incomeAccountOptions(currentVal, defaultLabel) {
      var accounts = (qbo && qbo.incomeAccounts) || [];
      var opts = [{ value: "", label: defaultLabel }];
      var seen = false;
      accounts.forEach(function(a) {
        if (String(a.id) === String(currentVal || "")) seen = true;
        opts.push({ value: String(a.id), label: a.name || ("Account #" + a.id) });
      });
      if (currentVal && !seen) opts.push({ value: String(currentVal), label: "Account #" + currentVal + " (not in list — update the account list)" });
      return opts;
    }
    // Generic account-select options (expense / AP), same defensive shape.
    function acctOptions(accounts, currentVal, defaultLabel) {
      accounts = accounts || [];
      var opts = [{ value: "", label: defaultLabel }];
      var seen = false;
      accounts.forEach(function(a) {
        if (String(a.id) === String(currentVal || "")) seen = true;
        opts.push({ value: String(a.id), label: a.name || ("Account #" + a.id) });
      });
      if (currentVal && !seen) opts.push({ value: String(currentVal), label: "Account #" + currentVal + " (not in list — update the account list)" });
      return opts;
    }
    function disconnectQbo() {
      setDlg({ title: "Disconnect QuickBooks",
        message: "Disconnect QuickBooks? Invoices already pushed stay in QuickBooks, but you won't be able to push or update invoices until you reconnect.",
        variant: "danger", confirmLabel: "Disconnect",
        onConfirm: function() {
          fetch("/api/qbo/disconnect", { method: "POST", credentials: "include" })
            .then(function() { setDlg(null); loadQbo(); if (window.LTP_toast) window.LTP_toast("QuickBooks disconnected", { variant: "info" }); })
            .catch(function() { setDlg(null); loadQbo(); if (window.LTP_toast) window.LTP_toast("Disconnect failed", { message: "Could not reach the server — try again.", variant: "error" }); });
        } });
    }

    function set(key, val) {
      setDraft(function(d) { var n = Object.assign({}, d); n[key] = val; return n; });
      setIsDirty(true);
    }

    function save() {
      setSettings(draft);
      cleanRef.current = draft;
      // Persist team-member edits (title/phone/role) that differ from the
      // loaded snapshot. Each PUT goes through patchUser, which reconciles
      // users + usersCleanRef on success and surfaces an error + reloads on
      // failure (e.g. a rejected role change).
      var clean = usersCleanRef.current;
      if (Array.isArray(users) && Array.isArray(clean)) {
        users.forEach(function(u) {
          var c = clean.find(function(x) { return x.id === u.id; });
          if (!c) return;
          var patch = {};
          if ((u.title || "") !== (c.title || "")) patch.title = u.title || "";
          if ((u.phone || "") !== (c.phone || "")) patch.phone = u.phone || "";
          if ((u.role || "member") !== (c.role || "member")) patch.role = u.role || "member";
          if (Object.keys(patch).length > 0) patchUser(u.id, patch);
        });
      }
      setIsDirty(false);
      setSaved(true);
      setTimeout(function() { setSaved(false); }, 2000);
    }

    function discard() {
      setDraft(Object.assign({}, cleanRef.current));
      // Revert team-member edits to the loaded snapshot as well.
      if (Array.isArray(usersCleanRef.current)) {
        setUsers(usersCleanRef.current.map(function(u) { return Object.assign({}, u); }));
      }
      setIsDirty(false);
    }

    // Email delivery faults gathered from invoice/quote activity logs (already
    // loaded in memory) so the Error Log is one place to see why an email didn't
    // go out — a receipt that keeps failing surfaces here, not just as a
    // transient "Send Failed" toast. See window.LTP_collectEmailFaults (theme.js).
    var emailFaults = window.LTP_collectEmailFaults(invoices, quotes);
    // QuickBooks faults: per-invoice sync failures (qbo_sync_failed activity),
    // per-payout-bill faults (sync errors + amount mismatches, delivered via
    // /api/qbo/status since payout bills aren't loaded client-side), plus a
    // connection-level error from a background context (the pollers).
    var qboFaults = window.LTP_collectQboFaults(invoices, quotes)
      .concat((qbo && qbo.payoutErrors) || [])
      .sort(function(a, b) { return ((b.date || "") + (b.time || "")) > ((a.date || "") + (a.time || "")) ? 1 : -1; });
    var qboConnError = (qbo && qbo.lastError)
      ? { message: qbo.lastError, at: qbo.lastErrorAt } : null;

    return h("div", { style: { maxWidth: isWide ? 1400 : 800, margin: "0 auto" } },
      // Header
      h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 18 } },
        h("h2", { style: { fontSize: "18px", fontWeight: 700, color: B.text, margin: 0 } }, "Company Settings"),
        h("div", { style: { display: "flex", gap: 8, alignItems: "center" } },
          saved && h("span", { style: { fontSize: "11px", fontWeight: 700, color: B.success, background: B.successBg, border: "1px solid " + B.successBd, padding: "5px 10px", borderRadius: "6px" } }, "\u2713 Saved"),
          isDirty && h(window.Btn, { small: true, variant: "ghost", onClick: discard }, "Discard"),
          isDirty && h(window.Btn, { small: true, onClick: save }, "Save Settings"))
      ),

      // Compact settings sections. On a wide desktop these short cards flow
      // into a balanced two-column masonry (columnCount:2) so they take up
      // half the vertical space; each card sets break-inside:avoid so it
      // never splits across the gap. On mobile / narrow desktop the wrapper
      // is a plain block and the cards stack in order. The taller, wider
      // sections (Team Members, QuickBooks, the HTML-editor panels, …) are
      // rendered full-width below this wrapper where they have room to breathe.
      h("div", { style: isWide ? { columnCount: 2, columnGap: 16 } : null },

      // ── Company Info ───────────────────────────────────────────────────────
      h(AccordionSection, { title: "Company Information", defaultOpen: true },
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
          h(window.LTPInput, { label: "Company Name", value: draft.companyName || "", onChange: function(v) { set("companyName", v); } }),
          h(window.LTPInput, { label: "Short Name", value: draft.companyShort || "", onChange: function(v) { set("companyShort", v); }, placeholder: "e.g. LTP" })
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr", gap: 12, marginTop: 12 } },
          h(window.LTPInput, { label: "Tagline", value: draft.tagline || "", onChange: function(v) { set("tagline", v); }, placeholder: "e.g. Technical Production & Lighting Design" })
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 12 } },
          h(window.LTPInput, { label: "Company Phone", value: draft.phone || "", onChange: function(v) { set("phone", v); },
            validate: function(v) { return v && !window.LTP_isValidPhone(v) ? "Enter a valid phone" : null; },
            onBlur: function() { if (draft.phone) set("phone", window.LTP_formatPhone(draft.phone)); } }),
          h(window.LTPInput, { label: "Website", value: draft.website || "", onChange: function(v) { set("website", v); } })
        )
      ),

      // ── Notifications ──────────────────────────────────────────────────────
      // Per-device Web Push toggle (this browser's subscription). Panel manages
      // its own state via window.LTP_Push; see NotificationsPanel above.
      h(AccordionSection, { title: "Notifications" },
        h(NotificationsPanel, null)
      ),

      // ── Address ────────────────────────────────────────────────────────────
      h(AccordionSection, { title: "Address" },
        h("div", { style: { display: "grid", gridTemplateColumns: "2fr 1fr", gap: 12 } },
          h(window.LTPInput, { label: "Street", value: draft.street || "", onChange: function(v) { set("street", v); } }),
          h(window.LTPInput, { label: "Suite / Unit", value: draft.suite || "", onChange: function(v) { set("suite", v); } })
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "2fr 1fr 1fr", gap: 12, marginTop: 12 } },
          h(window.LTPInput, { label: "City", value: draft.city || "", onChange: function(v) { set("city", v); } }),
          h(window.LTPInput, { label: "State", value: draft.state || "", onChange: function(v) { set("state", v); } }),
          h(window.LTPInput, { label: "Zip", value: draft.zip || "", onChange: function(v) { set("zip", v); } })
        )
      ),

      // ── Branding ───────────────────────────────────────────────────────────
      h(AccordionSection, { title: "Branding" },
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
          h("div", null,
            h(window.LTPInput, { label: "Accent Color", value: draft.accentColor || "#EF5822", onChange: function(v) { set("accentColor", v); } }),
            h("div", { style: { display: "flex", gap: 8, marginTop: 6, alignItems: "center" } },
              h("div", { style: { width: 32, height: 32, borderRadius: "6px", background: draft.accentColor || "#EF5822", border: "1px solid " + B.border } }),
              h("input", { type: "color", value: draft.accentColor || "#EF5822", onChange: function(e) { set("accentColor", e.target.value); },
                style: { width: 32, height: 32, border: "none", padding: 0, cursor: "pointer", background: "transparent" } })
            )
          ),
          h(window.LTPInput, { label: "Logo URL (for PDFs & portal)", value: draft.logoUrl || "", onChange: function(v) { set("logoUrl", v); }, placeholder: "https://... or uploaded after backend" })
        ),
        // Preview card
        h("div", { style: { marginTop: 14, padding: 16, background: B.bg, borderRadius: "8px", border: "1px solid " + B.border } },
          h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 600 } }, "Preview"),
          h("div", { style: { display: "flex", alignItems: "center", gap: 14 } },
            draft.logoUrl
              ? h("img", { src: draft.logoUrl, style: { width: 48, height: 48, objectFit: "contain", borderRadius: "6px" } })
              : h("div", { style: { width: 48, height: 48, background: draft.accentColor || B.accent, borderRadius: "6px", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "16px", fontWeight: 700, color: B.btnInk } }, (draft.companyShort || "LTP").substring(0, 3)),
            h("div", null,
              h("div", { style: { fontSize: "15px", fontWeight: 700, color: B.text } }, draft.companyName || "Company Name"),
              h("div", { style: { fontSize: "11px", color: B.textMut } }, draft.tagline || ""),
              h("div", { style: { fontSize: "10px", color: B.textMut, marginTop: 2 } },
                (draft.street || "") + (draft.suite ? ", " + draft.suite : "") + " \u00b7 " +
                (draft.city || "") + ", " + (draft.state || "") + " " + (draft.zip || "")),
              h("div", { style: { fontSize: "10px", color: draft.accentColor || B.accent, marginTop: 1 } },
                (draft.phone || "") + " \u00b7 " + (draft.email || ""))
            )
          )
        )
      ),

      // ── Crew Options ──────────────────────────────────────────────────────
      h(AccordionSection, { title: "Crew Options" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 14, lineHeight: 1.5 } },
          "Crew roles come from your labor rate card (Quotes → Services): every role a crew member can be tagged with is backed by a real service, so nothing appears that you didn't create. One-off roles can still be typed directly on an individual crew member. Departments are managed here."),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 } },
          // Roles \u2014 derived (read-only) from the labor rate card. This used to be
          // a free-text list seeded with hardcoded codes; those surfaced on the
          // crew form as roles nobody had entered and that linked to no service.
          // Roles now have a single source of truth (the Services rate card), so
          // this panel just mirrors it \u2014 add or rename a role by editing its service.
          h("div", null,
            h("div", { style: { fontSize: "10px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 } }, "Roles \u00b7 from rate card"),
            (function() {
              var roles = Array.from(new Set((services || []).map(function(s) { return s.role; }).filter(Boolean))).sort(window.LTP_compareRoleCodes);
              if (roles.length === 0) {
                return h("div", { style: { fontSize: "10px", color: B.textMut, fontStyle: "italic", lineHeight: 1.5 } },
                  "No roles yet. Add services under Quotes \u2192 Services and they'll appear on the crew form automatically.");
              }
              return h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
                roles.map(function(r) {
                  return h("span", { key: r, title: "Defined by a service on the labor rate card (Quotes \u2192 Services)",
                    style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "4px", padding: "3px 8px", fontSize: "10px", fontWeight: 600, color: B.text } }, r);
                }));
            }())),
          // Departments
          h("div", null,
            h("div", { style: { fontSize: "10px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 } }, "Departments"),
            h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 } },
              (draft.crewDepartmentOptions || []).map(function(d) {
                return h("span", { key: d, style: { display: "flex", alignItems: "center", gap: 4, background: window.LTP_deptColor(d) + "18", border: "1px solid " + window.LTP_deptColor(d) + "44", borderRadius: "4px", padding: "3px 8px", fontSize: "10px", fontWeight: 600, color: window.LTP_deptColor(d) } },
                  d,
                  h("button", { onClick: function() { set("crewDepartmentOptions", (draft.crewDepartmentOptions || []).filter(function(x) { return x !== d; })); },
                    style: { background: "none", border: "none", color: B.textMut, cursor: "pointer", fontSize: "12px", padding: "0 0 0 4px", lineHeight: 1 } }, "\u00d7"));
              })
            ),
            h("div", { style: { display: "flex", gap: 4 } },
              h("input", { id: "newDept", placeholder: "New department\u2026",
                style: { flex: 1, background: B.bg, border: "1px solid " + B.border, borderRadius: "4px", padding: "4px 8px", color: B.text, fontSize: "10px", fontFamily: "inherit", outline: "none" },
                onKeyDown: function(e) {
                  if (e.key === "Enter" && e.target.value.trim()) {
                    var v = e.target.value.trim();
                    if ((draft.crewDepartmentOptions || []).indexOf(v) === -1) set("crewDepartmentOptions", (draft.crewDepartmentOptions || []).concat([v]));
                    e.target.value = "";
                  }
                } }),
              h("button", { onClick: function() {
                var inp = document.getElementById("newDept"); if (!inp || !inp.value.trim()) return;
                var v = inp.value.trim();
                if ((draft.crewDepartmentOptions || []).indexOf(v) === -1) set("crewDepartmentOptions", (draft.crewDepartmentOptions || []).concat([v]));
                inp.value = "";
              }, style: { background: B.accent, border: "none", borderRadius: "4px", padding: "4px 10px", color: B.btnInk, fontSize: "10px", fontWeight: 700, cursor: "pointer" } }, "+")))
        )
      ),

      // ── Document Defaults ───────────────────────────────────────────────────
      h(AccordionSection, { title: "Document Defaults" },
        // No tax-rate field: sales tax is QuickBooks-authoritative end to end.
        // QuickBooks computes it from the customer and the addresses (see
        // backend/qbo_sync.py), and every reader — the builders, the client view
        // and the PDF — takes the figure it returns. A flat percentage here
        // would have nothing to apply itself to, and offering one invited an
        // admin to set a rate that silently did nothing.
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
          h(window.LTPSelect, { label: "Default Payment Terms", value: String(draft.defaultPaymentTerms || 30), onChange: function(v) { set("defaultPaymentTerms", Number(v)); },
            options: [{ value: "0", label: "Due on Receipt" }, { value: "15", label: "Net 15" }, { value: "20", label: "Net 20" }, { value: "30", label: "Net 30" }, { value: "45", label: "Net 45" }, { value: "60", label: "Net 60" }] }),
          // A FALLBACK now, not the rule: each quote carries its own expiry date
          // (set in the quote builder, stamped on send), and this is only what
          // a quote without one resolves to. Said out loud so nobody expects
          // changing it to move the deadline on quotes already sent.
          h("div", { style: { minWidth: 0 } },
            h(window.LTPInput, { label: "Default Quote Validity (days)", value: draft.defaultQuoteValidity || "", onChange: function(v) { set("defaultQuoteValidity", Number(v) || 30); }, type: "number" }),
            h("div", { style: { fontSize: "9px", color: B.textMut, marginTop: 4, lineHeight: 1.5 } },
              "Starting point for a new quote's expiration date. Each quote can override it, and sending stamps the date onto the quote \u2014 so changing this never moves a deadline a client already has."))
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 12 } },
          h("div", null,
            h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "Default Quote Notes"),
            h("textarea", { value: draft.defaultQuoteNotes || "", onChange: function(e) { set("defaultQuoteNotes", e.target.value); },
              style: { width: "100%", minHeight: 70, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none", resize: "vertical" } })),
          h("div", null,
            h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "Default Invoice Notes"),
            h("textarea", { value: draft.defaultInvoiceNotes || "", onChange: function(e) { set("defaultInvoiceNotes", e.target.value); },
              style: { width: "100%", minHeight: 70, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none", resize: "vertical" } }))
        ),
        // House terms — the bullets printed at the foot of every document that
        // hasn't had its own edited in the builder. Notes above are INTERNAL;
        // these are the ones the client reads, hence the warning.
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 12 } },
          [{ key: "defaultQuoteTerms", label: "Default Quote Terms", kind: "quote" },
           { key: "defaultInvoiceTerms", label: "Default Invoice Terms", kind: "invoice" }].map(function(t) {
            var custom = !!(draft[t.key] || "").trim();
            return h("div", { key: t.key },
              h("div", { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 4 } },
                h("div", { style: { fontSize: "10px", color: B.textMut, fontWeight: 600 } }, t.label),
                h("span", { style: { fontSize: "9px", color: custom ? B.accent : B.textMut } },
                  custom ? "customized" : "using the built-in")),
              h("textarea", { value: draft[t.key] || "", onChange: function(e) { set(t.key, e.target.value); },
                placeholder: window.LTP_BUILTIN_TERMS[t.kind],
                style: { width: "100%", minHeight: 96, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none", resize: "vertical", lineHeight: 1.6 } }),
              h("div", { style: { fontSize: "9px", color: B.textMut, marginTop: 4, lineHeight: 1.5 } },
                "Printed on the client's copy \u2014 one line per term. Leave empty to keep the built-in wording shown above. Available: "
                + (t.kind === "quote" ? "{{expiryDate}} \u00b7 {{validityDays}}" : "{{dueDate}} \u00b7 {{paymentTerms}}")
                + " \u00b7 {{companyName}}. A document that has had its own terms edited keeps those."));
          })
        )
      ),

      // ── Email Settings ─────────────────────────────────────────────────────
      h(AccordionSection, { title: "Email Settings" },
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
          h(window.LTPInput, { label: "Send From Email", value: draft.emailFrom || "", onChange: function(v) { set("emailFrom", v); }, type: "email",
            validate: function(v) { return v && !window.LTP_isValidEmail(v) ? "Enter a valid email" : null; } }),
          h(window.LTPInput, { label: "Reply-To Email", value: draft.emailReplyTo || "", onChange: function(v) { set("emailReplyTo", v); }, type: "email",
            validate: function(v) { return v && !window.LTP_isValidEmail(v) ? "Enter a valid email" : null; } })
        )
      ),

      // ── QuickBooks Online ──────────────────────────────────────────────────
      // Company-wide accounting connection (admin-managed). Tokens live
      // encrypted server-side; this panel only ever sees booleans + masked
      // metadata. See backend/routes/qbo.py.
      h(AccordionSection, { title: "QuickBooks Online" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 12, lineHeight: 1.5 } },
          "Connect your QuickBooks Online company to push generated invoices. Customers and products/services are created in QuickBooks automatically if they're missing, and QuickBooks calculates sales tax. The connection is company-wide."),
        qbo === null && h("div", { style: { fontSize: "11px", color: B.textMut, fontStyle: "italic" } }, "Checking connection…"),
        qbo && qbo.configured === false && h("div", { style: { background: B.warn + "10", border: "1px solid " + B.warn + "33", borderRadius: "6px", padding: "8px 12px", fontSize: "11px", color: B.warn, marginBottom: 10 } },
          "QuickBooks credentials are not configured on the server. Set QBO_CLIENT_ID, QBO_CLIENT_SECRET, QBO_REDIRECT_URI and QBO_ENVIRONMENT, then redeploy."),
        qbo && !qbo.connected && h("button", { onClick: connectQbo, disabled: qbo.configured === false,
          style: { background: qbo.configured === false ? B.raised : "#2CA01C", border: "1px solid " + (qbo.configured === false ? B.border : "#2CA01C"), borderRadius: "6px", padding: "8px 16px", color: qbo.configured === false ? B.textMut : "#fff", fontSize: "12px", fontWeight: 700, fontFamily: "inherit", cursor: qbo.configured === false ? "not-allowed" : "pointer" } }, "Connect QuickBooks"),
        qbo && qbo.connected && h("div", { style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "6px", padding: "12px 14px" } },
          h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8 } },
            h("span", { style: { width: 8, height: 8, borderRadius: "50%", background: qbo.needsReconnect ? B.warn : B.success, display: "inline-block" } }),
            h("span", { style: { fontSize: "12px", fontWeight: 700, color: B.text } }, qbo.needsReconnect ? "Reconnect required" : "Connected"),
            h("span", { style: { fontSize: "9px", fontWeight: 700, color: qbo.environment === "production" ? B.success : B.warn, background: (qbo.environment === "production" ? B.success : B.warn) + "18", border: "1px solid " + (qbo.environment === "production" ? B.success : B.warn) + "44", padding: "2px 7px", borderRadius: "4px", textTransform: "uppercase", letterSpacing: "0.05em" } }, qbo.environment || "sandbox")),
          h("div", { style: { fontSize: "11px", color: B.textMut, lineHeight: 1.6 } },
            h("div", null, "Company (realm): ", h("span", { style: { color: B.textSec } }, qbo.realmMasked || "—")),
            qbo.connectedBy && h("div", null, "Connected by ", h("span", { style: { color: B.textSec } }, qbo.connectedBy), qbo.connectedAt ? " on " + qbo.connectedAt.substring(0, 10) : ""),
            qbo.refreshTokenExpiresAt && h("div", null, "Authorization valid until ", h("span", { style: { color: B.textSec } }, qbo.refreshTokenExpiresAt.substring(0, 10))),
            // Auto-receipts: emailed from the connector's Gmail when QuickBooks marks an invoice paid.
            h("div", { style: { marginTop: 6 } }, "Payment receipts: ",
              h("span", { style: { color: B.textSec } },
                "auto-sent" + (qbo.connectedBy ? " from " + qbo.connectedBy + "'s Gmail" : "") + " when QuickBooks marks an invoice paid"))),
          // Warn when receipts are queued but the sender's Gmail is disconnected — they'll
          // send automatically once it's reconnected (no action needed beyond reconnecting Gmail).
          qbo.pendingReceipts > 0 && h("div", { style: { background: B.warn + "12", border: "1px solid " + B.warn + "33", borderRadius: "6px", padding: "8px 12px", fontSize: "11px", color: B.warn, marginTop: 10, lineHeight: 1.5 } },
            qbo.pendingReceipts + " payment receipt" + (qbo.pendingReceipts === 1 ? " is" : "s are") + " waiting to send"
            + (qbo.senderGmailConnected ? " and will go out on the next sync." : ". Reconnect " + (qbo.connectedBy || "the connector") + "'s Google sign-in (gmail.send) to release them.")),
          // ── Income account mapping ─────────────────────────────────────────
          // Which QuickBooks income account each kind of line item posts to.
          // Values are settings keys (saved with the page's Save button);
          // the selectable list is the admin-refreshed cache from /status.
          h("div", { style: { marginTop: 12, paddingTop: 12, borderTop: "1px solid " + B.border } },
            h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.text, marginBottom: 4 } }, "Income Accounts"),
            h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 10, lineHeight: 1.5 } },
              "Choose which QuickBooks income account services, products, and equipment rentals post to. Individual services and products can override this in their edit forms. Changes take effect the next time an invoice is pushed — QuickBooks history stays put unless an old invoice is re-pushed."),
            h("div", { style: { display: "flex", alignItems: "center", gap: 10, marginBottom: 10, flexWrap: "wrap" } },
              h(window.Btn, { small: true, variant: "ghost", onClick: refreshAccounts, disabled: refreshingAccounts }, refreshingAccounts ? "Updating…" : "Update Account List"),
              h("span", { style: { fontSize: "10px", color: B.textMut } },
                (qbo.incomeAccounts && qbo.incomeAccounts.length > 0)
                  ? qbo.incomeAccounts.length + " income account" + (qbo.incomeAccounts.length === 1 ? "" : "s")
                    + (qbo.incomeAccountsUpdatedAt ? " · updated " + qbo.incomeAccountsUpdatedAt.substring(0, 10) : "")
                  : "No account list loaded yet — update it to fill the dropdowns.")),
            h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
              h(window.LTPSelect, { label: "Services (Labor)", value: draft.qboServiceIncomeAccountId || "",
                onChange: function(v) { set("qboServiceIncomeAccountId", v || null); },
                options: incomeAccountOptions(draft.qboServiceIncomeAccountId, "Use default income account") }),
              h(window.LTPSelect, { label: "Products", value: draft.qboProductIncomeAccountId || "",
                onChange: function(v) { set("qboProductIncomeAccountId", v || null); },
                options: incomeAccountOptions(draft.qboProductIncomeAccountId, "Use default income account") }),
              h(window.LTPSelect, { label: "Equipment Rentals", value: draft.qboEquipmentIncomeAccountId || "",
                onChange: function(v) { set("qboEquipmentIncomeAccountId", v || null); },
                options: incomeAccountOptions(draft.qboEquipmentIncomeAccountId, "Use default income account") }),
              h(window.LTPSelect, { label: "Fees (Lodging, Travel, …)", value: draft.qboFeeIncomeAccountId || "",
                onChange: function(v) { set("qboFeeIncomeAccountId", v || null); },
                options: incomeAccountOptions(draft.qboFeeIncomeAccountId, "Use default income account") }),
              h(window.LTPSelect, { label: "Default Income Account", value: draft.qboIncomeAccountId || "",
                onChange: function(v) { set("qboIncomeAccountId", v || null); },
                options: incomeAccountOptions(draft.qboIncomeAccountId, "Auto — first income account in QuickBooks") }))),
          // ── Sales tax exemption ────────────────────────────────────────────
          // QuickBooks rejects a customer marked not-taxable unless an exemption
          // reason rides along, and that rejection fails the whole invoice
          // export. This is the reason used for any tax-exempt client that has
          // not picked its own on its company record.
          h("div", { style: { marginTop: 12, paddingTop: 12, borderTop: "1px solid " + B.border } },
            h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.text, marginBottom: 4 } }, "Sales Tax Exemption"),
            h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 10, lineHeight: 1.5 } },
              "QuickBooks requires a reason on every tax-exempt customer. This one is used for clients whose company record doesn't set its own — override it per client in CRM → Companies → Edit."),
            h(window.LTPSelect, { label: "Default Exemption Reason",
              value: draft.qboTaxExemptionReasonId || "",
              onChange: function(v) { set("qboTaxExemptionReasonId", v || null); },
              options: [{ value: "", label: window.LTP_qboExemptionReasonLabel(window.LTP_QBO_DEFAULT_TAX_EXEMPTION_REASON) + " (default)" }]
                .concat(window.LTP_QBO_TAX_EXEMPTION_REASONS) })),
          h("div", { style: { display: "flex", gap: 8, marginTop: 12 } },
            qbo.needsReconnect && h("button", { onClick: connectQbo, style: { background: "#2CA01C", border: "none", borderRadius: "6px", padding: "6px 14px", color: "#fff", fontSize: "11px", fontWeight: 700, fontFamily: "inherit", cursor: "pointer" } }, "Reconnect"),
            h("button", { onClick: disconnectQbo, style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "6px", padding: "6px 14px", color: B.danger, fontSize: "11px", fontWeight: 600, fontFamily: "inherit", cursor: "pointer" } }, "Disconnect")))
      ),

      // ── Claude Connector ────────────────────────────────────────────────────
      // MCP endpoint (backend/mcp_server.py) that lets an admin's Claude read
      // quotes, invoices, the crew schedule and crew requests, and, per
      // connection with Allow edits on, make edits (backend/mcp_writes.py).
      // Off unless LTP_MCP_ENABLED is set on the server. Each approved
      // connection is listed here with a Disconnect that cuts it off at once.
      h(AccordionSection, { title: "Claude Connector" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 12, lineHeight: 1.5 } },
          "Lets Claude read your quotes, invoices, crew schedule and crew requests. With Allow edits on for a connection, it can also create and change projects, schedules, draft quotes and invoices, companies, contacts and crew, through the same checks as the app's screens; it never sends, syncs to QuickBooks or deletes. It never sees client share links, crew request links or QuickBooks and Gmail sign-ins. Only admins can connect it, by signing in with Google and approving."),
        mcp === null && h("div", { style: { fontSize: "11px", color: B.textMut, fontStyle: "italic" } }, "Checking connector…"),
        mcp === "forbidden" && h("div", { style: { fontSize: "11px", color: B.textMut } }, "Only admins can see or manage Claude connections."),
        mcp && mcp !== "forbidden" && !mcp.enabled && h("div", { style: { background: B.warn + "10", border: "1px solid " + B.warn + "33", borderRadius: "6px", padding: "8px 12px", fontSize: "11px", color: B.warn, marginBottom: 10, lineHeight: 1.5 } },
          "The connector is off. Set LTP_MCP_ENABLED=1 on the server and redeploy to turn it on."),
        mcp && mcp !== "forbidden" && mcp.enabled && h("div", { style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "6px", padding: "12px 14px", marginBottom: 10 } },
          h("div", { style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 6 } },
            h("span", { style: { width: 8, height: 8, borderRadius: "50%", background: B.success, display: "inline-block" } }),
            h("span", { style: { fontSize: "12px", fontWeight: 700, color: B.text } }, "On")),
          h("div", { style: { fontSize: "11px", color: B.textMut, lineHeight: 1.6 } },
            "In Claude, add a custom connector with this URL: ",
            h("span", { style: { color: B.textSec, fontFamily: "monospace", userSelect: "all" } }, mcp.connectorUrl))),
        mcp && mcp !== "forbidden" && Array.isArray(mcp.connections) && (
          mcp.connections.length === 0
            ? (mcp.enabled && h("div", { style: { fontSize: "11px", color: B.textMut, fontStyle: "italic" } }, "No Claude connections yet."))
            : h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
                mcp.connections.map(function(c) {
                  return h("div", { key: c.id,
                    style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "6px", padding: "10px 12px", display: "flex", alignItems: "center", gap: 10 } },
                    h("div", { style: { flex: 1, minWidth: 0 } },
                      h("div", { style: { fontSize: "12px", fontWeight: 600, color: B.text } }, c.clientName || "Claude"),
                      h("div", { style: { fontSize: "10px", color: B.textMut, lineHeight: 1.5 } },
                        "Approved by " + (c.approvedBy || "an admin") + (c.approvedAt ? " on " + c.approvedAt.substring(0, 10) : ""),
                        " · ", c.lastUsedAt ? "last used " + c.lastUsedAt.substring(0, 10) : "not used yet")),
                    h("label", { title: "Let this connection create and change records",
                      style: { display: "flex", alignItems: "center", gap: 6, fontSize: "11px", color: c.allowWrites ? B.text : B.textMut, cursor: "pointer", whiteSpace: "nowrap" } },
                      h("input", { type: "checkbox", checked: !!c.allowWrites,
                        onChange: function(e) { setMcpWrites(c, e.target.checked); } }),
                      "Allow edits"),
                    h("button", { onClick: function() { revokeMcp(c); },
                      style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "6px", padding: "6px 14px", color: B.danger, fontSize: "11px", fontWeight: 600, fontFamily: "inherit", cursor: "pointer" } }, "Disconnect"));
                })))
      ),

      // ── Crew Payouts & Pay Periods ──────────────────────────────────────────
      // Drives the Payouts tab's pay-period presets and the QuickBooks vendor-bill
      // export (one bill per crew member per period). Pay-period fields show
      // regardless of the QuickBooks connection; the account mapping needs it.
      h(AccordionSection, { title: "Crew Payouts & Pay Periods" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 14, lineHeight: 1.5 } },
          "Set your payroll cycle and where crew payouts post in QuickBooks. The Payouts tab groups pay into these periods, and Export to QuickBooks creates one vendor bill per person per period."),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 12 } },
          h(window.LTPInput, { label: "Pay period start (anchor)", type: "date",
            value: draft.payPeriodAnchor || "", onChange: function(v) { set("payPeriodAnchor", v || null); } }),
          h(window.LTPInput, { label: "Period length (days)", type: "number",
            value: draft.payPeriodLengthDays == null ? 14 : draft.payPeriodLengthDays,
            // Clamp to the range the pay-period helpers actually honor (1..31, else
            // they fall back to 14) so the stored value can't disagree with behavior.
            onChange: function(v) { set("payPeriodLengthDays", Math.max(1, Math.min(31, Number(v) || 14))); } }),
          h(window.LTPInput, { label: "Pay day offset (days after end)", type: "number",
            value: draft.payPeriodPayDayOffsetDays == null ? 0 : draft.payPeriodPayDayOffsetDays,
            onChange: function(v) { set("payPeriodPayDayOffsetDays", Math.max(0, Number(v) || 0)); } })),
        h("div", { style: { fontSize: "10px", color: B.textMut, marginTop: 8, lineHeight: 1.5 } },
          "Any known cycle start works — periods repeat every N days from it. Example: 2026-07-06, 14, 5 → the Jul 6–19 period is paid Fri Jul 24."),
        // What the cancel dialog pre-fills (components/cancel-labor.js).
        h("div", { style: { marginTop: 14, paddingTop: 12, borderTop: "1px solid " + B.border } },
          h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.text, marginBottom: 8 } }, "Cancellation Defaults"),
          h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
            h(window.LTPInput, { label: "Charge client (%)", type: "number",
              value: draft.cancellationDefaultBillPct == null ? 50 : draft.cancellationDefaultBillPct,
              onChange: function(v) { set("cancellationDefaultBillPct", Math.max(0, Number(v) || 0)); } }),
            // A cancellation never pays more than the shift was worth.
            h(window.LTPInput, { label: "Pay crew (%)", type: "number",
              value: draft.cancellationDefaultPayPct == null ? 50 : draft.cancellationDefaultPayPct,
              onChange: function(v) { set("cancellationDefaultPayPct", Math.max(0, Math.min(100, Number(v) || 0))); } }))),
        qbo && qbo.connected
          ? h("div", { style: { marginTop: 14, paddingTop: 12, borderTop: "1px solid " + B.border } },
              h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.text, marginBottom: 4 } }, "Vendor Bill Accounts"),
              h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 10, lineHeight: 1.5 } },
                "Which QuickBooks accounts a payout bill posts to. Individual roles can override the expense account in the labor rate card (Quotes → Services). Update the account list from the QuickBooks section above."),
              h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
                h(window.LTPSelect, { label: "Default Expense Account", value: draft.qboPayoutExpenseAccountId || "",
                  onChange: function(v) { set("qboPayoutExpenseAccountId", v || null); },
                  options: acctOptions(qbo.expenseAccounts, draft.qboPayoutExpenseAccountId, "Choose an expense account") }),
                h(window.LTPSelect, { label: "Accounts Payable Account", value: draft.qboPayoutApAccountId || "",
                  onChange: function(v) { set("qboPayoutApAccountId", v || null); },
                  options: acctOptions(qbo.apAccounts, draft.qboPayoutApAccountId, "QuickBooks default A/P account") })))
          : h("div", { style: { fontSize: "10px", color: B.textMut, marginTop: 14, fontStyle: "italic" } },
              "Connect QuickBooks above to map the payout expense and Accounts-Payable accounts.")
      ),
      ),  // ← end of the two-column compact wrapper

      // ── Tag & Badge Colors ─────────────────────────────────────────────────
      // Full-width: the color chips wrap across the whole page (shorter and
      // tidier than squeezed into one masonry column).
      h(AccordionSection, { title: "Tag & Badge Colors" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 14, lineHeight: 1.5 } },
          "Customize colors for departments, statuses, and categories. Changes apply immediately across the app."),
        function() {
          var tc = draft.tagColors || {};
          function setTagColor(key, val) {
            var updated = Object.assign({}, tc);
            updated[key] = val;
            set("tagColors", updated);
          }
          var groups = [
            { label: "Departments", keys: ["Lighting", "Audio", "Video", "Stage", "Rigging", "Production"] },
            { label: "Document Status", keys: ["draft", "sent", "accepted", "declined", "paid", "partial", "overdue", "converted", "invoiced"] },
            { label: "Crew Status", keys: ["open", "requested", "confirmed"] },
            { label: "CRM", keys: ["active", "inactive", "client", "vendor", "prospect"] },
            { label: "Project Categories", keys: ["rental", "labor", "service", "full-production"] },
          ];
          return h("div", { style: { display: "flex", flexDirection: "column", gap: 14 } },
            groups.map(function(g) {
              return h("div", { key: g.label },
                h("div", { style: { fontSize: "10px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 } }, g.label),
                h("div", { style: { display: "flex", flexWrap: "wrap", gap: 6 } },
                  g.keys.map(function(k) {
                    var color = tc[k] || "#666666";
                    return h("div", { key: k, style: { display: "flex", alignItems: "center", gap: 6, background: B.raised, border: "1px solid " + B.border, borderRadius: "6px", padding: "4px 8px" } },
                      h("input", { type: "color", value: color, onChange: function(e) { setTagColor(k, e.target.value); },
                        style: { width: 20, height: 20, border: "none", padding: 0, cursor: "pointer", background: "transparent", borderRadius: "3px" } }),
                      h("span", { style: { fontSize: "10px", fontWeight: 600, color: color } }, k),
                      h("span", { style: { background: color + "1F", color: color, border: "1px solid " + color + "59", padding: "1px 6px", borderRadius: "3px", fontSize: "9px", fontWeight: 700, textTransform: "uppercase" } }, k)
                    );
                  })
                )
              );
            })
          );
        }()
      ),

      // ── Email Signature Template ───────────────────────────────────────────
      // Single workspace-wide HTML template. The send pipeline substitutes
      // {{userName}}/{{userEmail}}/{{userTitle}}/{{userPhone}}/{{userPhoto}} against the
      // sender's User row when an email body contains {{signature}}. Stored
      // pre-sanitized server-side (PUT /api/settings runs email_html on it).
      h(AccordionSection, { title: "Email Signature Template" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 10, lineHeight: 1.5 } },
          "HTML signature rendered per-user when a template body uses ",
          h("code", { style: { background: B.raised, padding: "1px 4px", borderRadius: "3px", fontSize: "10px" } }, "{{signature}}"),
          ". Per-user values come from each team member's Title and Phone (edit below)."),
        h("div", { style: { background: B.bg, borderRadius: "6px", padding: "6px 10px", marginBottom: 10, border: "1px solid " + B.border } },
          h("div", { style: { fontSize: "9px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 } }, "Available variables"),
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
            ["userName", "userEmail", "userTitle", "userPhone", "userPhoto"].map(function(v) {
              return h("span", { key: v, style: { fontSize: "9px", background: B.accent + "22", color: B.accent, border: "1px solid " + B.accent + "44", padding: "2px 6px", borderRadius: "3px", fontFamily: "monospace", fontWeight: 600 } }, "{{" + v + "}}");
            }))
        ),
        h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } },
          // Left: raw HTML textarea
          h("div", null,
            h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "HTML"),
            h("textarea", { value: draft.emailSignatureTemplate || "",
              onChange: function(e) { set("emailSignatureTemplate", e.target.value); },
              style: { width: "100%", minHeight: 140, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", fontFamily: "monospace", outline: "none", resize: "vertical", lineHeight: 1.5 } })
          ),
          // Right: sanitized preview rendered with placeholder values so the
          // admin sees what a real send will look like
          h("div", null,
            h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "Preview (sample values)"),
            h("div", {
              style: { width: "100%", minHeight: 140, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", lineHeight: 1.5, overflowY: "auto" },
              dangerouslySetInnerHTML: { __html: window.LTP_SANITIZE.emailHtml(window.LTP_textToHtml(
                // Fall back to the data/settings.js default when the draft
                // signature is empty/missing, so admins editing a fresh
                // install see the rich starter template they'll get sent.
                // Sample values for name/title/phone/email; {{userPhoto}}
                // uses the admin's OWN photo so they see a real image
                // (their own) rather than a placeholder.
                (draft.emailSignatureTemplate || (window.LTP_DATA_SETTINGS || {}).emailSignatureTemplate || "")
                  .replace(/\{\{userName\}\}/g, "Sarah Chen")
                  .replace(/\{\{userTitle\}\}/g, "Production Manager")
                  .replace(/\{\{userPhone\}\}/g, "(555) 123-4567")
                  .replace(/\{\{userEmail\}\}/g, "sarah@example.com")
                  .replace(/\{\{userPhoto\}\}/g, window.LTP_SENDER_PHOTO || window.LTP_SIGNATURE_PHOTO_FALLBACK)
              )) }
            })
          )
        )
      ),

      // ── Team Members ───────────────────────────────────────────────────────
      // Admin-only roster of users who have signed in. Editable: title,
      // phone, role. Identity fields (name/email/picture) come from Google
      // and refresh on every login — not editable here. Self-demotion is
      // blocked server-side.
      h(AccordionSection, { title: "Team Members" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 10, lineHeight: 1.5 } },
          "Title and Phone feed the email signature template above. Role changes take effect on the user's next request — they don't need to sign out."),
        usersErr && h("div", { style: { background: B.danger + "08", border: "1px solid " + B.danger + "22", borderRadius: "6px", padding: "8px 12px", fontSize: "11px", color: B.danger, marginBottom: 10 } }, usersErr),
        users === null && !usersErr && h("div", { style: { padding: "12px 0", display: "flex", justifyContent: "flex-start" } },
          h(window.LTPLoadingBar, { label: "Loading team members…" })),
        Array.isArray(users) && users.length === 0 && !usersErr && h("div", { style: { fontSize: "11px", color: B.textMut, fontStyle: "italic" } }, "No team members yet."),
        // Team Members rows use raw <input> / <select> instead of LTPInput /
        // LTPSelect deliberately: LTPInput renders an above-the-field label
        // wrapper, which would break the single-row grid alignment. Raw
        // controls keep all five cells on the same visual baseline.
        Array.isArray(users) && users.length > 0 && h("div", { style: { display: "flex", flexDirection: "column", gap: 8 } },
          users.map(function(u) {
            return h("div", { key: u.id,
              style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "6px", padding: "10px 12px", display: "grid", gridTemplateColumns: "1.4fr 1fr 1fr 0.8fr 0.8fr", gap: 8, alignItems: "center" } },
              // Identity (read-only): circular Google profile photo + name/email.
              // The photo is the same image that feeds {{userPhoto}} in the
              // email signature template — showing it here makes it visible to
              // the admin which photo each team member's signature will use.
              h("div", { style: { display: "flex", alignItems: "center", gap: 10, minWidth: 0 } },
                // Avatar: cached/Google photo with a graceful initial-letter
                // fallback on any load failure (see TeamAvatar).
                h(TeamAvatar, { u: u }),
                h("div", { style: { display: "flex", flexDirection: "column", minWidth: 0, flex: 1 } },
                  h("div", { style: { fontSize: "12px", fontWeight: 600, color: B.text, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, u.name || u.email),
                  h("div", { style: { fontSize: "10px", color: B.textMut, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, u.email),
                  u.gmailConnected === false && h("div", { style: { fontSize: "9px", color: B.warn, marginTop: 2 } }, "Gmail not connected"),
                  // Re-pull the Google profile photo. The app caches the image
                  // so a rotted/rate-limited Google URL stops breaking the
                  // avatar; this queues a fresh download on the user's next
                  // sign-in. Link-style button, kept next to the photo it acts on.
                  h("button", {
                    onClick: function() { if (!u.photoRefreshRequested) repullPhoto(u.id); },
                    disabled: !!u.photoRefreshRequested,
                    title: u.photoRefreshRequested
                      ? "Queued — this photo will refresh on the user's next sign-in"
                      : "Re-download this user's Google profile photo on their next sign-in",
                    style: { alignSelf: "flex-start", marginTop: 3, background: "transparent", border: "none",
                      padding: 0, color: u.photoRefreshRequested ? B.textMut : B.accent, fontSize: "9px",
                      fontFamily: "inherit", cursor: u.photoRefreshRequested ? "default" : "pointer", textAlign: "left" } },
                    u.photoRefreshRequested ? "↻ Photo re-pull queued" : "↻ Re-pull photo")
                )
              ),
              // Title (editable — joins the page's Save/Discard flow)
              h("input", { type: "text", value: u.title || "", placeholder: "Title",
                onChange: function(e) { editUser(u.id, { title: e.target.value }); },
                style: { background: B.bg, border: "1px solid " + B.border, borderRadius: "4px", padding: "5px 8px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none" }
              }),
              // Phone (editable — joins the page's Save/Discard flow)
              h("input", { type: "text", value: u.phone || "", placeholder: "Phone",
                onChange: function(e) { editUser(u.id, { phone: e.target.value }); },
                style: { background: B.bg, border: "1px solid " + B.border, borderRadius: "4px", padding: "5px 8px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none" }
              }),
              // Role (editable — joins the page's Save/Discard flow)
              h("select", { value: u.role || "member",
                onChange: function(e) { editUser(u.id, { role: e.target.value }); },
                style: { background: B.bg, border: "1px solid " + B.border, borderRadius: "4px", padding: "5px 6px", color: B.text, fontSize: "11px", fontFamily: "inherit", outline: "none" } },
                h("option", { value: "member" }, "Member"),
                h("option", { value: "admin" }, "Admin")
              ),
              // Last login (read-only display, helps admins spot stale accounts)
              h("div", { style: { fontSize: "10px", color: B.textMut, textAlign: "right", whiteSpace: "nowrap" } },
                u.lastLogin ? "Last seen " + u.lastLogin.substring(0, 10) : "Never signed in")
            );
          })
        )
      ),

      // ── Email Templates ────────────────────────────────────────────────────
      h(AccordionSection, { title: "Email Templates" },
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 14, lineHeight: 1.5 } },
          "Customize email templates for quotes, invoices, and crew. Use ", h("code", { style: { background: B.raised, padding: "1px 4px", borderRadius: "3px", fontSize: "10px" } }, "{{variable}}"), " placeholders for dynamic content. Each template lists the variables it supports below."),
        h("div", { style: { display: "flex", flexDirection: "column", gap: 10 } },
          function() {
            var templates = draft.emailTemplates || {};
            var groups = [
              { label: "Quotes", keys: ["quoteSent", "quoteFollowUp"] },
              { label: "Invoices", keys: ["invoiceSent", "invoiceReminder", "paymentReceipt"] },
              { label: "Crew", keys: ["crewRequest", "crewConfirmed", "crewCancelled", "crewCancelledWithPay", "crewNotSelected", "crewWithdrawn", "crewScheduleChanged", "crewShiftNote"] },
              { label: "Crew Portal", keys: ["crewInvite", "crewPasswordReset", "crewEmailChange"] },
            ];
            var elements = [];
            groups.forEach(function(group) {
              elements.push(h("div", { key: "h_" + group.label, style: { fontSize: "10px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.06em", padding: "6px 0 2px" } }, group.label));
              group.keys.forEach(function(key) {
                var tmpl = templates[key] || { label: key, subject: "", body: "" };
                elements.push(h("details", { key: key, style: { background: B.raised, border: "1px solid " + B.border, borderRadius: "6px" } },
                  h("summary", { style: { padding: "10px 14px", cursor: "pointer", fontSize: "12px", fontWeight: 600, color: B.text, display: "flex", justifyContent: "space-between", alignItems: "center" } },
                    h("span", null, tmpl.label || key),
                    h("span", { style: { fontSize: "9px", color: B.textMut, fontWeight: 400 } }, key)),
                  h("div", { style: { padding: "0 14px 14px" } },
                    // Variables THIS template supports — exactly what its send
                    // path resolves (data/settings.js LTP_TEMPLATE_VARIABLES).
                    h("div", { style: { background: B.bg, borderRadius: "6px", padding: "6px 10px", marginBottom: 8, border: "1px solid " + B.border } },
                      h("div", { style: { fontSize: "9px", fontWeight: 700, color: B.textMut, textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 } }, "Available variables"),
                      h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
                        ((window.LTP_TEMPLATE_VARIABLES || {})[key] || []).map(function(v) {
                          return h("span", { key: v, style: { fontSize: "9px", background: B.accent + "22", color: B.accent, border: "1px solid " + B.accent + "44", padding: "2px 6px", borderRadius: "3px", fontFamily: "monospace", fontWeight: 600 } }, "{{" + v + "}}");
                        })
                      )
                    ),
                    h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginBottom: 8 } },
                      h(window.LTPInput, { label: "Subject", value: tmpl.subject || "",
                        onChange: function(v) {
                          var t2 = Object.assign({}, templates);
                          t2[key] = Object.assign({}, tmpl, { subject: v });
                          set("emailTemplates", t2);
                        }, placeholder: "Email subject with {{variables}}" }),
                      h(window.LTPInput, { label: "CC (optional)", value: tmpl.cc || "",
                        onChange: function(v) {
                          var t2 = Object.assign({}, templates);
                          t2[key] = Object.assign({}, tmpl, { cc: v });
                          set("emailTemplates", t2);
                        }, placeholder: "comma-separated emails" })
                    ),
                    // Split-pane body editor: raw HTML on the left, sanitized
                    // live preview on the right. Preview pipes through
                    // LTP_SANITIZE.emailHtml so what the admin sees matches
                    // what the recipient will actually get (backend re-sanitizes
                    // at send time using a near-identical allowlist).
                    h("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 } },
                      h("div", null,
                        h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "Body (HTML)"),
                        h("textarea", { value: tmpl.body || "",
                          onChange: function(e) {
                            var t2 = Object.assign({}, templates);
                            t2[key] = Object.assign({}, tmpl, { body: e.target.value });
                            set("emailTemplates", t2);
                          },
                          style: { width: "100%", minHeight: 160, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", fontFamily: "monospace", outline: "none", resize: "vertical", lineHeight: 1.5 } })
                      ),
                      h("div", null,
                        h("div", { style: { fontSize: "10px", color: B.textMut, marginBottom: 4, fontWeight: 600 } }, "Preview"),
                        h("div", {
                          style: { width: "100%", minHeight: 160, background: B.bg, border: "1px solid " + B.border, borderRadius: "6px", padding: "8px", color: B.text, fontSize: "11px", lineHeight: 1.5, overflowY: "auto" },
                          // textToHtml first so plain-text templates keep
                          // their paragraph spacing (admin can type
                          // newlines without authoring <p> tags by hand).
                          dangerouslySetInnerHTML: { __html: window.LTP_SANITIZE.emailHtml(window.LTP_textToHtml(tmpl.body || "")) }
                        })
                      )
                    )
                  )
                ));
              });
            });
            return elements;
          }()
        )
      ),

      // Confirmation dialogs
      // ── Error Log ──────────────────────────────────────────────────────────
      h(AccordionSection, { title: "Error Log" },
        // Email delivery faults, gathered from invoice/quote activity logs.
        h("div", { style: { marginBottom: 18 } },
          h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.textSec, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.04em" } }, "Email Delivery Faults"),
          h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: emailFaults.length ? 12 : 0, lineHeight: 1.5 } },
            emailFaults.length === 0
              ? "No failed email sends recorded. ✓"
              : (emailFaults.length + " failed email send" + (emailFaults.length !== 1 ? "s" : "") + " recorded across invoices and quotes.")),
          emailFaults.length > 0 && h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
            emailFaults.slice(0, 20).map(function(a, i) {
              var detail = a.errorDetail;
              return h("div", { key: "ef-" + i, style: { background: B.danger + "08", border: "1px solid " + B.danger + "22", borderRadius: "6px", padding: "8px 12px" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: 4, gap: 8 } },
                  h("span", { style: { fontSize: "10px", fontWeight: 700, color: B.danger } }, a.context || "Email"),
                  h("span", { style: { fontSize: "9px", color: B.textMut, whiteSpace: "nowrap" } }, (a.date || "") + (a.time ? " " + a.time : ""))),
                h("div", { style: { fontSize: "10px", color: B.textSec, wordBreak: "break-word" } }, a.message || "Email failed"),
                detail && h("div", { style: { fontSize: "9px", color: B.textMut, marginTop: 3, wordBreak: "break-word" } }, detail));
            }),
            h("div", { style: { display: "flex", gap: 8, marginTop: 8 } },
              h("button", { onClick: function() {
                var text = emailFaults.map(function(a) {
                  return "[" + (a.date || "") + " " + (a.time || "") + "] " + (a.context || "") + ": " + (a.message || "") + (a.errorDetail ? "\n  " + a.errorDetail : "");
                }).join("\n---\n");
                if (navigator.clipboard) navigator.clipboard.writeText(text);
              }, style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "4px", padding: "4px 12px", color: B.textMut, fontSize: "10px", cursor: "pointer", fontFamily: "inherit" } }, "Copy Email Faults"))
          )),
        // QuickBooks faults: connection-level error (from poll status) + per-invoice sync failures.
        h("div", { style: { marginBottom: 18 } },
          h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.textSec, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.04em" } }, "QuickBooks Faults"),
          h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: (qboConnError || qboFaults.length) ? 12 : 0, lineHeight: 1.5 } },
            (function() {
              var parts = [];
              if (qboConnError) parts.push("a connection error");
              if (qboFaults.length) parts.push(qboFaults.length + " failed sync" + (qboFaults.length !== 1 ? "s" : ""));
              return parts.length ? ("QuickBooks reported " + parts.join(" and ") + ".") : "No QuickBooks faults recorded. ✓";
            })()),
          qboConnError && h("div", { style: { background: B.danger + "08", border: "1px solid " + B.danger + "22", borderRadius: "6px", padding: "8px 12px", marginBottom: qboFaults.length ? 6 : 0 } },
            h("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: 4, gap: 8 } },
              h("span", { style: { fontSize: "10px", fontWeight: 700, color: B.danger } }, "Connection"),
              h("span", { style: { fontSize: "9px", color: B.textMut, whiteSpace: "nowrap" } }, qboConnError.at ? String(qboConnError.at).substring(0, 19).replace("T", " ") : "")),
            h("div", { style: { fontSize: "10px", color: B.textSec, wordBreak: "break-word" } }, qboConnError.message)),
          qboFaults.length > 0 && h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
            qboFaults.slice(0, 20).map(function(a, i) {
              return h("div", { key: "qf-" + i, style: { background: B.danger + "08", border: "1px solid " + B.danger + "22", borderRadius: "6px", padding: "8px 12px" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: 4, gap: 8 } },
                  h("span", { style: { fontSize: "10px", fontWeight: 700, color: B.danger } }, a.context || "QuickBooks"),
                  h("span", { style: { fontSize: "9px", color: B.textMut, whiteSpace: "nowrap" } }, (a.date || "") + (a.time ? " " + a.time : ""))),
                h("div", { style: { fontSize: "10px", color: B.textSec, wordBreak: "break-word" } }, a.message || "QuickBooks sync failed"),
                a.errorDetail && h("div", { style: { fontSize: "9px", color: B.textMut, marginTop: 3, wordBreak: "break-word" } }, a.errorDetail));
            }),
            h("div", { style: { display: "flex", gap: 8, marginTop: 8 } },
              h("button", { onClick: function() {
                var text = (qboConnError ? ("[" + (qboConnError.at || "") + "] Connection: " + qboConnError.message + "\n---\n") : "") + qboFaults.map(function(a) {
                  return "[" + (a.date || "") + " " + (a.time || "") + "] " + (a.context || "") + ": " + (a.message || "") + (a.errorDetail ? "\n  " + a.errorDetail : "");
                }).join("\n---\n");
                if (navigator.clipboard) navigator.clipboard.writeText(text);
              }, style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "4px", padding: "4px 12px", color: B.textMut, fontSize: "10px", cursor: "pointer", fontFamily: "inherit" } }, "Copy QuickBooks Faults"))
          )),
        h("div", { style: { fontSize: "11px", fontWeight: 700, color: B.textSec, marginBottom: 6, textTransform: "uppercase", letterSpacing: "0.04em" } }, "Application Errors"),
        h("div", { style: { fontSize: "11px", color: B.textMut, marginBottom: 14, lineHeight: 1.5 } },
          "Recent application errors are captured here for diagnostics. " + ((window.__LTP_ERROR_LOG || []).length === 0 ? "No errors recorded." : (window.__LTP_ERROR_LOG || []).length + " error" + ((window.__LTP_ERROR_LOG || []).length !== 1 ? "s" : "") + " recorded.")),
        (window.__LTP_ERROR_LOG || []).length > 0 && h("div", { style: { display: "flex", flexDirection: "column", gap: 6 } },
          (window.__LTP_ERROR_LOG || []).slice().reverse().slice(0, 10).map(function(err, i) {
            return h("div", { key: i, style: { background: B.danger + "08", border: "1px solid " + B.danger + "22", borderRadius: "6px", padding: "8px 12px" } },
              h("div", { style: { display: "flex", justifyContent: "space-between", marginBottom: 4 } },
                h("span", { style: { fontSize: "10px", fontWeight: 700, color: B.danger } }, err.module),
                h("span", { style: { fontSize: "9px", color: B.textMut } }, err.timestamp ? err.timestamp.substring(0, 19).replace("T", " ") : "")),
              h("div", { style: { fontSize: "10px", color: B.textSec, wordBreak: "break-word" } }, err.message));
          }),
          h("div", { style: { display: "flex", gap: 8, marginTop: 8 } },
            h("button", { onClick: function() {
              var text = (window.__LTP_ERROR_LOG || []).map(function(e) {
                return "[" + e.timestamp + "] " + e.module + ": " + e.message + "\n" + (e.stack || "") + "\n" + (e.componentStack || "");
              }).join("\n---\n");
              if (navigator.clipboard) navigator.clipboard.writeText(text);
            }, style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "4px", padding: "4px 12px", color: B.textMut, fontSize: "10px", cursor: "pointer", fontFamily: "inherit" } }, "Copy All"),
            h("button", { onClick: function() { window.__LTP_ERROR_LOG = []; bumpErrLog(function(n) { return n + 1; }); },
              style: { background: "transparent", border: "1px solid " + B.border, borderRadius: "4px", padding: "4px 12px", color: B.textMut, fontSize: "10px", cursor: "pointer", fontFamily: "inherit" } }, "Clear Log"))
        )
      ),

      dlg && h(window.LTPConfirmDialog, { dlg: dlg, onCancel: function() { setDlg(null); } })
    );
  };
})();
