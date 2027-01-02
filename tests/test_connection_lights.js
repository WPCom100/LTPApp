#!/usr/bin/env node
// Connection status lights — the client half (components/connection-lights.js).
//
// The QuickBooks and Google verdicts arrive ready-made from the server
// (tests/test_connections.py). What is decided in the browser is the Live
// light, the fallback when the status call itself fails, and the sentence a
// screen reader gets for the whole group.
//
// Pure Node, zero deps.   Run:  node tests/test_connection_lights.js
"use strict";
const fs = require("fs");
const path = require("path");
const root = path.join(__dirname, "..");

let pass = 0, fail = 0; const fails = [];
function ok(n, c, d) { if (c) pass++; else { fail++; fails.push(n + (d ? "  [" + d + "]" : "")); } }
function eq(n, g, e) { ok(n, JSON.stringify(g) === JSON.stringify(e), "got " + JSON.stringify(g) + " exp " + JSON.stringify(e)); }

global.window = {};
global.React = {};
eval(fs.readFileSync(path.join(root, "components/connection-lights.js"), "utf8"));
const L = window.LTP_CONNECTION_LIGHTS;

ok("component is exported", typeof window.LTPConnectionLights === "function");

// ── Live light ──────────────────────────────────────────────────────────────
eq("open stream is green", L.liveVerdict({ live: true, connected: true, polling: false }, true).state, "ok");
// `connected` only means a stream was REQUESTED — not green until it is open.
eq("requested-but-not-open stream is amber", L.liveVerdict({ live: false, connected: true, polling: false }, true).state, "warn");
eq("fallback polling is amber", L.liveVerdict({ live: false, connected: false, polling: true }, true).state, "warn");
ok("fallback polling says how often", /15/.test(L.liveVerdict({ live: false, polling: true }, true).label));
eq("offline beats everything", L.liveVerdict({ live: true, polling: false }, false).state, "down");
eq("no live-sync module yet is grey", L.liveVerdict(null, true).state, "off");

// ── Status call failed ──────────────────────────────────────────────────────
const u = L.unreachable();
eq("unreachable server: QuickBooks amber", u.quickbooks.state, "warn");
eq("unreachable server: Google amber", u.google.state, "warn");
ok("unreachable offers no reconnect", u.quickbooks.action === null && u.google.action === null);

// ── Spoken summary ──────────────────────────────────────────────────────────
const s = L.summarize({
  quickbooks: { label: "Connected" }, google: { label: "Reconnect needed" }, live: { label: "Connected" },
});
eq("summary names every service in order",
   s, "QuickBooks: Connected. Google: Reconnect needed. Live updates: Connected");
ok("summary survives a missing verdict", /Google: Checking/.test(L.summarize({})));

// ── Wiring ──────────────────────────────────────────────────────────────────
const index = fs.readFileSync(path.join(root, "index.html"), "utf8");
const app = fs.readFileSync(path.join(root, "app.js"), "utf8");
ok("index.html loads the component", index.includes('src="components/connection-lights.js"'));
ok("component loads before app.js",
   index.indexOf("components/connection-lights.js") < index.indexOf('src="app.js"'));
ok("top bar renders the lights", app.includes("window.LTPConnectionLights"));
ok("live-sync reports an open stream", fs.readFileSync(path.join(root, "components/live-sync.js"), "utf8").includes("source.readyState === 1"));

console.log(pass + " passed, " + fail + " failed");
if (fail) { fails.forEach(function(f) { console.log("  FAIL " + f); }); process.exit(1); }
