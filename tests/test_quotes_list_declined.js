#!/usr/bin/env node
// Declined quotes stay out of the quote list unless the Declined chip is picked.
//
// USAGE  node tests/test_quotes_list_declined.js
"use strict";
const fs = require("fs"), path = require("path"), assert = require("assert");
const ROOT = path.join(__dirname, "..");

let state = {};
global.window = global;
global.React = {
  useState: (v) => [v, () => {}],
  createElement: (type, props) => ({ type: type, props: props || {} }),
};
window.LTP_THEME = {};
window.LTPRouter = { navigate: () => {} };
window.LTP_formatDate = window.LTP_formatDateShort = (d) => d;
window.LTP_QUOTE_TOTALS = () => ({ total: 100 });
window.LTP_QUOTE_REF = (q) => "Q-" + q.id;
window.LTP_money = String;
window.LTP_quoteExpiry = () => "";
window.LTP_isQuoteExpired = () => false;
window.LTP_useIsMobile = () => false;
window.LTP_useNavState = (key, init) => [key in state ? state[key] : init, () => {}];
window.LTP_sortRows = (rows) => rows;
window.LTP_useTableView = () => ({});

// The desktop list reads its rows off the LTPTable element.
let rows = null;
window.LTPTable = "LTPTable";
const createElement = React.createElement;
React.createElement = function (type, props) {
  if (type === "LTPTable") rows = props.rows;
  return createElement(type, props);
};

(0, eval)(fs.readFileSync(path.join(ROOT, "modules", "quotes-list.js"), "utf8"));

const quotes = ["draft", "sent", "accepted", "declined", "converted"].map((status, i) => (
  { id: i + 1, status: status, createdDate: "2026-08-01", companyId: "co1", customName: "Gala " + status }));
function shown(navState) {
  state = navState; rows = null;
  window.QuotesList({ quotes: quotes, companies: [{ id: "co1", name: "Acme" }], contacts: [], projects: [] });
  return rows.map((r) => quotes.find((q) => q.id === r.key).status);
}

const cases = [
  ["All hides declined", {}, ["draft", "sent", "accepted"]],
  ["Declined shows only declined", { filter: "declined" }, ["declined"]],
  ["Another status chip is unaffected", { filter: "sent" }, ["sent"]],
  ["Show Converted does not bring declined back", { showConverted: true }, ["draft", "sent", "accepted", "converted"]],
  ["Searching All does not surface a declined quote", { search: "gala declined" }, []],
  ["Searching inside Declined finds it", { filter: "declined", search: "gala" }, ["declined"]],
];
cases.forEach(([name, navState, want]) => {
  assert.deepStrictEqual(shown(navState), want, name);
  console.log("ok - " + name);
});
