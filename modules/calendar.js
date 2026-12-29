// Calendar Module — top-level view. Owns the calendar's state and hands
// modules/calendar-grid.js a ctx to draw from.
//
// Where each piece of state lives, and why:
//   view, anchor date   LTP_useNavState — remembered on the history entry, so
//                       opening a project from March and pressing Back lands
//                       on March again, not on today (docs/NAVIGATION_DESIGN.md
//                       decision 4: list state is restored, not put in the URL).
//   the day panel       the URL: #/calendar/day/2026-12-29. It is a detail
//                       view, so it is bookmarkable and Back closes it.
//   layers, hidden      localStorage — "I never want to see the month-long
//   projects, last view  maintenance job" is a preference of this device, not
//                       of one visit.
window.CalendarView = function({ projects }) {
  var h = React.createElement, C = window.LTP_CAL, R = window.LTPRouter;
  var useState = React.useState, useEffect = React.useEffect, useRef = React.useRef;
  var isMobile = window.LTP_useIsMobile();

  function load(key, fallback) {
    try { var v = JSON.parse(window.localStorage.getItem(key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function save(key, value) { try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode: this visit only */ } }

  var route = R.useRoute();
  // #/calendar/day/<iso>: the router reads a non-numeric third segment as
  // `action`. Anything that is not a real date is simply no day.
  var day = route.module === "calendar" && route.sub === "day" && C.isISO(route.action) ? route.action : null;

  var [view, setViewState] = window.LTP_useNavState("calView", function() {
    var v = load("ltp.cal.view", "month"); return v === "week" || v === "list" ? v : "month";
  }());
  var [anchor, setAnchor] = window.LTP_useNavState("calAnchor", day || C.today());
  var [selected, setSelected] = window.LTP_useNavState("calSelected", null);   // phone: the tapped day
  var [layers, setLayersState] = useState(function() { return Object.assign({ projects: true, schedule: true, meetings: true }, load("ltp.cal.layers", {})); });
  var [hidden, setHiddenState] = useState(function() { var v = load("ltp.cal.hidden", {}); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; });

  function setView(v) { setViewState(v); save("ltp.cal.view", v); }
  function setLayers(v) { setLayersState(v); save("ltp.cal.layers", v); }
  function setHidden(v) { setHiddenState(v); save("ltp.cal.hidden", v); }

  // Is `iso` on screen in the current view? A day opened from outside it (the
  // panel's ‹ ›, a bookmark) brings the grid along.
  function inView(iso, a, v) {
    if (v === "week") { var w = C.weekOf(a); return iso >= w[0] && iso <= w[6]; }
    if (v === "list") return C.sameMonth(iso, a);
    var weeks = C.monthWeeks(a); return iso >= weeks[0][0] && iso <= weeks[weeks.length - 1][6];
  }
  function step(dir) { setAnchor(view === "week" && !isMobile ? C.addDays(anchor, dir * 7) : C.addMonths(anchor, dir)); }
  function goToday() { setAnchor(C.today()); setSelected(C.today()); }
  // First day opened pushes an entry (Back closes the panel); moving between
  // days with the panel open replaces it, so Back is still one step.
  function openDay(iso) {
    if (iso === day) return;
    if (!inView(iso, anchor, isMobile ? "month" : view)) setAnchor(iso);
    if (day) R.replace("calendar/day/" + iso); else R.navigate("calendar/day/" + iso);
  }
  function closeDay() { R.goBack(); }

  // A bookmarked or stepped-to day outside the grid: follow it.
  useEffect(function() {
    if (day && !inView(day, anchor, isMobile ? "month" : view)) setAnchor(day);
  }, [day]);   // eslint-disable-line react-hooks/exhaustive-deps

  var ctx = {
    projects: projects,
    view: view, setView: setView, anchor: anchor, step: step, goToday: goToday,
    day: day, openDay: openDay, closeDay: closeDay,
    // Phone: the day spelled out under the month. A tap is not a new screen,
    // so it is remembered state — unless a day is already in the URL, which
    // then has to move with it or it would keep winning.
    selected: selected, selectDay: function(iso) {
      setSelected(iso);
      if (!C.sameMonth(iso, anchor)) setAnchor(iso);
      if (day && day !== iso) R.replace("calendar/day/" + iso);
    },
    layers: layers, setLayers: setLayers, hidden: hidden, setHidden: setHidden,
    // Bars open the project, a call opens its schedule, a meeting its meetings.
    openProject: function(id, tab) { R.navigate("projects/" + id + (tab && tab !== "overview" ? "/" + tab : "")); },
    // The Labor tab's crew-by-day grid for the week `iso` falls in.
    openCrewWeek: function(iso) { window.LTP_weeklyFocusDate = iso; R.navigate("labor/schedule"); },
  };

  // ← → move through time, T is today, M / W / L pick the view, Esc closes the
  // day panel. Ignored while typing and whenever a modifier is held, so the
  // browser's own shortcuts (and the search box) keep working.
  var live = useRef(null); live.current = { step: step, goToday: goToday, setView: setView, closeDay: closeDay, day: day };
  useEffect(function() {
    function onKey(e) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      var t = e.target, tag = t && t.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (t && t.isContentEditable)) return;
      var L = live.current, k = e.key;
      if (k === "ArrowLeft") L.step(-1);
      else if (k === "ArrowRight") L.step(1);
      else if (k === "t" || k === "T") L.goToday();
      else if (k === "m" || k === "M") L.setView("month");
      else if (k === "w" || k === "W") L.setView("week");
      else if (k === "l" || k === "L") L.setView("list");
      else if (k === "Escape" && L.day) L.closeDay();
      else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return function() { window.removeEventListener("keydown", onKey); };
  }, []);

  return h(window.CalendarGrid, { ctx: ctx });
};
