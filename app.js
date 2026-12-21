import { openStore } from "./store.js";
import { createMap } from "./map.js";
import { buildGraph, nearestNode, shortestFrom, pathTo, directions, walkMinutes } from "./graph.js";

{
const CFG = self.OPENROOMS_CONFIG || {};
const DAY_END = CFG.DAY_END ?? 22 * 60, FRI_END = CFG.FRIDAY_END ?? 14 * 60, DAY_START = CFG.DAY_START ?? 8 * 60;
const EXAM_MIN = 180;            // exam rooms are assumed busy for 3 hours
const MIN_FREE = 30;             // show rooms that stay free at least this long
const DETOUR = 1.3;              // straight line -> walking path, when there is no path data
const DAYS = ["", "ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const hm = m => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const dur = m => m < 60 ? `${m} דק'` : m % 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")} שעות` : m === 60 ? "שעה" : `${m / 60} שעות`;
const wide = () => matchMedia("(min-width: 900px)").matches;

// ---------------- state ----------------
const saved = (() => { try { return JSON.parse(localStorage.getItem("openrooms.prefs") || "{}"); } catch { return {}; } })();
const state = Object.assign({ building: "", nick: "", shown: 20 }, saved, self.claude?.hot?.data || {}, { selected: null, space: null, place: null, when: null });
self.claude?.hot?.snapshot?.(() => ({ building: state.building, nick: state.nick, shown: state.shown }));
const persist = () => { try { localStorage.setItem("openrooms.prefs", JSON.stringify({ building: state.building, nick: state.nick })); } catch {} };

let D = null;              // data.json: schedule
let S = [];                // studyspaces.json: libraries and study rooms
let C = null, G = null;    // campus.json: map + walking graph
let M = null;              // map view
let busy = [], schedule = [], examsByDate = {};
let presence = [];
let store = null;
let geoYou = null, geoWatch = null, geoRendered = null;
let lastList = [];

// ---------------- time ----------------
function israelNow(offsetMin = 0) {
  const d = new Date(Date.now() + offsetMin * 60000);
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).map(x => [x.type, x.value]));
  const day = { Sun: 1, Mon: 2, Tue: 3, Wed: 4, Thu: 5, Fri: 6, Sat: 7 }[p.weekday];
  return { day, min: +p.hour * 60 + +p.minute, date: `${p.year}-${p.month}-${p.day}` };
}
// the time being searched: now, or a weekday and time the viewer picked (its next date, for exams)
function moment() {
  const now = israelNow();
  if (!state.when) return now;
  const ahead = (state.when.day - now.day + 7) % 7;
  return { day: state.when.day, min: state.when.min, date: israelNow(ahead * 1440).date, custom: true };
}
const dayEnd = day => day === 6 ? FRI_END : DAY_END;
const isOpen = t => t.day !== 7 && t.min >= DAY_START && t.min < dayEnd(t.day);

// ---------------- places ----------------
const bById = id => D.buildings.find(b => String(b.id) === String(id));
const bName = id => bById(id)?.name || S.find(x => String(x.building) === String(id) && x.bname)?.bname || C?.doors?.[id]?.name || `בניין ${id}`;
// buildings with classrooms plus buildings that only have study spaces
const allBuildings = () => {
  const out = D.buildings.map(b => ({ id: b.id, name: b.name }));
  for (const x of S) if (!out.some(b => String(b.id) === String(x.building))) out.push({ id: x.building, name: bName(x.building) });
  return out.sort((a, b) => a.id - b.id);
};
const toLocal = (lat, lon) => C ? [(lon - C.origin[1]) * C.kx, (lat - C.origin[0]) * C.ky] : null;
function bpos(id) {
  const d = C?.doors?.[id];
  if (d) return d.c;
  const b = bById(id);
  return b?.lat && C ? toLocal(b.lat, b.lon) : null;
}
const doorCache = {};
function bdoor(id) {
  if (!G) return null;
  if (id in doorCache) return doorCache[id];
  const d = C.doors?.[id], p = bpos(id);
  return (doorCache[id] = d ? d.door : p ? nearestNode(G, p[0], p[1]).node : null);
}
function meters(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// where the walk starts: the viewer's position if shared and on campus, else the chosen building
function origin() {
  if (geoYou && G) {
    const p = toLocal(geoYou.lat, geoYou.lon), nn = nearestNode(G, p[0], p[1]);
    if (nn.gap < 250) return { kind: "geo", node: nn.node, extra: nn.gap, pt: p, id: state.building };
  }
  if (state.building) {
    const node = bdoor(state.building), pt = bpos(state.building);
    if (node != null) return { kind: "b", node, extra: 0, pt, id: state.building };
    const b = bById(state.building);
    if (b?.lat) return { kind: "ll", b, id: state.building };
  }
  return null;
}
let tree = null;
function treeFor(node) {
  if (tree?.src !== node) tree = shortestFrom(G, node);
  return tree;
}
// walking distance (m) and stairs (m) from the origin to a building
function walkTo(o, bid) {
  if (!o) return null;
  if (o.kind !== "geo" && String(o.id) === String(bid)) return { m: 0, stairs: 0 };
  if (o.kind === "ll" || !G) {
    const a = o.b || (o.pt && geoYou), b = bById(bid);
    return a && b?.lat ? { m: meters(a, b) * DETOUR, stairs: 0 } : null;
  }
  const door = bdoor(bid);
  if (door == null) return null;
  const T = treeFor(o.node);
  return isFinite(T.len[door]) ? { m: T.len[door] + o.extra, stairs: T.stairs[door] } : null;
}

// ---------------- schedule ----------------
function index() {
  busy = D.rooms.map(() => Array.from({ length: 8 }, () => []));
  schedule = D.rooms.map(() => Array.from({ length: 8 }, () => []));
  for (const [ri, day, s, e, course, kind] of D.sessions) {
    busy[ri][day].push([s, e]);
    schedule[ri][day].push([s, e, course, kind]);
  }
  for (const r of busy) for (const d of r) d.sort((a, b) => a[0] - b[0]);
  for (const r of schedule) for (const d of r) d.sort((a, b) => a[0] - b[0]);
  for (const [date, s, ri] of D.exams) ((examsByDate[date] ||= {})[ri] ||= []).push(s);
}
const roomKey = ri => `${D.rooms[ri][0]}|${D.rooms[ri][1]}`;
function intervals(ri, t) {
  const list = busy[ri][t.day].slice();
  for (const s of (examsByDate[t.date]?.[ri] || [])) list.push([s, s + EXAM_MIN]);
  return list.sort((a, b) => a[0] - b[0]);
}
function freeUntil(ri, t) {
  let until = dayEnd(t.day);
  for (const [s, e] of intervals(ri, t)) {
    if (s <= t.min && t.min < e) return null;
    if (s > t.min) { until = Math.min(until, s); break; }
  }
  return until;
}
function counts() {
  const c = {};
  for (const p of presence) c[p.room] = (c[p.room] || 0) + 1;
  return c;
}
function freeRooms(t) {
  if (!isOpen(t)) return [];
  const o = origin(), c = counts(), out = [], walk = {};
  D.rooms.forEach(([bid, room], ri) => {
    const u = freeUntil(ri, t);
    if (u == null || u - t.min < MIN_FREE) return;
    if (!(bid in walk)) walk[bid] = walkTo(o, bid);
    out.push({ ri, bid, b: bById(bid), room, until: u, left: u - t.min, walk: walk[bid], people: c[roomKey(ri)] || 0 });
  });
  const dist = r => r.walk ? r.walk.m : 1e9;
  return out.sort((a, b) => dist(a) - dist(b) || a.people - b.people || b.left - a.left);
}
// ---------------- study spaces ----------------
function spaceHours(sp, t) {
  const per = (sp.periods || []).find(p => t.date >= p.from && t.date <= p.to);
  const h = per ? per.hours : sp.hours;
  return { list: h ? (h[t.day] || []) : null, label: per?.label || "" };
}
function spaceStatus(sp, t) {
  const { list, label } = spaceHours(sp, t);
  if (!list) return { unknown: true, label };
  for (const [a, b] of list) if (a <= t.min && t.min < b) return { open: true, until: b, label };
  const next = list.find(([a]) => a > t.min);
  return { open: false, opens: next?.[0], label };
}
const statusText = st => st.unknown ? "שעות לא פורסמו" : st.open ? `פתוח עד ${hm(st.until)}` : st.opens != null ? `סגור, נפתח ב-${hm(st.opens)}` : "סגור";

// "קומה 3" from room 311: a common numbering, so it is a guess
function floorHint(room) {
  const m = /^(\d)\d\d$/.exec(String(room).trim());
  return m ? (m[1] === "0" ? "כנראה בקומת הקרקע או במרתף" : `כנראה בקומה ${m[1]}`) : "";
}
const walkText = w => !w ? "" : w.m < 15 ? "באותו בניין" : `${walkMinutes(w.m, w.stairs)} דק' הליכה · ${Math.round(w.m / 10) * 10} מ'`;

// ---------------- render ----------------
function render() {
  if (!D) return;
  const t = moment(), list = freeRooms(t);
  lastList = list;
  const when = `יום ${DAYS[t.day]}, ${hm(t.min)}`;
  $("clock").textContent = t.custom ? `חיפוש: ${when}` : `עכשיו: ${when}`;
  $("summary").innerHTML = t.day === 7 ? "שבת: הקמפוס סגור" : !isOpen(t) ? "מחוץ לשעות הפעילות" : `<b>${list.length}</b> כיתות פנויות`;
  renderWhen(t);
  renderMap(list);
  const o = origin();
  $("listtitle").textContent = !list.length ? "" : (t.custom ? `כיתות פנויות ביום ${DAYS[t.day]} ב-${hm(t.min)}` : o ? "הכיתות הפנויות הקרובות אליך" : "כיתות פנויות. בחר בניין כדי לראות מה הכי קרוב");
  $("list").innerHTML = list.length ? list.slice(0, state.shown).map(card).join("")
    : `<li class="empty">${t.day === 7 ? "בשבת הקמפוס סגור." : !isOpen(t) ? `הקמפוס פתוח בין ${hm(DAY_START)} ל-${hm(dayEnd(t.day))}.` : t.custom ? "אין כיתה פנויה לחצי שעה בזמן הזה." : "כרגע אין כיתה פנויה לחצי השעה הקרובה."}</li>`;
  $("more").hidden = list.length <= state.shown;
  $("building").value = state.building;
  renderMine();
  if (detailOpen()) renderDetail(false);
  persist();
}

// "now" or a chosen weekday and hour: day pills and a row of hour pills
const hoursOf = day => { const out = []; for (let m = DAY_START; m <= dayEnd(day) - 60; m += 60) out.push(m); return out; };
function renderWhen(t) {
  $("wnow").setAttribute("aria-pressed", String(!t.custom));
  $("whenbtn").setAttribute("aria-pressed", String(!!t.custom));
  $("whenrow").hidden = !t.custom;
  if (!t.custom) return;
  const today = israelNow().day;
  $("wdays").innerHTML = [1, 2, 3, 4, 5, 6].map(d => `<button type="button" data-day="${d}" aria-pressed="${d === t.day}">${DAYS[d]}${d === today ? "<small>היום</small>" : d === today % 7 + 1 ? "<small>מחר</small>" : ""}</button>`).join("");
  const hour = Math.floor(t.min / 60) * 60;
  $("whours").innerHTML = hoursOf(t.day).map(m => `<button type="button" data-min="${m}" aria-pressed="${m === hour}">${hm(m)}</button>`).join("");
  $("whours").querySelector("[aria-pressed=true]")?.scrollIntoView({ block: "nearest", inline: "center" });
}
function card(r) {
  const people = state.when ? "" : r.people ? `<span class="people">${r.people === 1 ? "סטודנט אחד לומד" : r.people + " סטודנטים לומדים"} כאן</span>` : "אף אחד לא רשום כאן";
  const w = walkText(r.walk);
  return `<li class="room" data-ri="${r.ri}" tabindex="0" role="button">
    <h3>${esc(r.b?.name || "בניין " + r.bid)} · חדר ${esc(r.room)}</h3>
    <div class="until">עד ${hm(r.until)}<small>${dur(r.left)}</small></div>
    <p class="meta">${w ? `<span class="walk">${w}</span> · ` : ""}בניין ${esc(r.bid)}${people ? "<br>" + people : ""}</p></li>`;
}

function renderMap(list) {
  if (!M) return;
  const per = {};
  for (const r of list) per[r.bid] = (per[r.bid] || 0) + 1;
  const o = origin(), sel = selBuilding();
  const study = {};
  for (const x of S) study[x.building] = x.building === 22 ? "ספרייה" : "חדר לימוד";
  const pins = [];
  const pinB = allBuildings();
  for (const id of [o && o.kind !== "geo" ? o.id : null, state.place?.bid])
    if (id != null && !pinB.some(b => String(b.id) === String(id))) pinB.push({ id, name: bName(id) });
  for (const b of pinB) {
    const p = bpos(b.id);
    if (!p) continue;
    const id = String(b.id), me = o && o.kind !== "geo" && String(o.id) === id, to = sel === id;
    pins.push({ id, x: p[0], y: p[1], n: per[b.id] || 0, name: b.name,
      cls: [per[b.id] ? "" : "zero", me ? "me" : "", to ? "to" : "", study[id] ? "study" : ""].join(" "),
      tag: to ? "יעד" : me ? "אתה כאן" : study[id] || "" });
  }
  pins.sort((a, b) => (a.cls.includes("me") || a.cls.includes("to")) - (b.cls.includes("me") || b.cls.includes("to")));
  M.setPins(pins);
  M.setYou(geoYou && o?.kind === "geo" ? o.pt : null);
}

const detailOpen = () => state.selected != null || !!state.space || !!state.place;
const selBuilding = () => state.place ? String(state.place.bid) : state.space ? String(S.find(x => x.id === state.space)?.building)
  : state.selected != null ? String(D.rooms[state.selected][0]) : null;

function overview() {
  if (!M || detailOpen()) return;
  const pts = D.buildings.map(b => bpos(b.id)).filter(Boolean);
  M.fit(M.bounds(pts), 30);
}

function renderMine() {
  const m = store?.mine(), box = $("mine");
  if (!m) { box.hidden = true; box.innerHTML = ""; return; }
  const until = new Intl.DateTimeFormat("he-IL", { timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit" }).format(m.until);
  const sp = m.room.startsWith("S|") ? S.find(x => x.id === m.room.slice(2)) : null;
  const ri = sp ? -1 : D.rooms.findIndex((_, i) => roomKey(i) === m.room);
  const [bid, room] = ri >= 0 ? D.rooms[ri] : m.room.split("|");
  const where = sp ? sp.name : `${bName(bid)}, חדר ${room}`;
  box.hidden = false;
  box.innerHTML = `<div class="wrap"><span>אתה רשום ב${esc(where)}, עד ${until}</span>
    <span class="mineact">${ri >= 0 || sp ? `<button type="button" id="minego">למסלול</button>` : ""}<button type="button" id="checkout">יצאתי</button></span></div>`;
  $("checkout").onclick = async () => { await store.checkOut(); render(); };
  if ($("minego")) $("minego").onclick = () => sp ? openSpace(sp.id) : openRoom(ri);
}

// ---------------- room detail + route ----------------
let route = null;   // {pts, steps, offset}
let lastRouteKey = "";
function openSpace(id) {
  state.space = id; state.selected = null; state.place = null;
  showDetail();
}
function openRoom(ri) {
  state.selected = ri; state.space = null; state.place = null;
  showDetail();
}
function showDetail() {
  $("listview").hidden = true;
  $("detail").hidden = false;
  renderMap(lastList);
  renderDetail(true);
  $("detail").scrollTop = 0;
  if (!wide()) document.querySelector(".mapcard").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  else $("dback")?.focus({ preventScroll: true });
}
function closeRoom() {
  state.selected = null; state.space = null; state.place = null;
  route = null; lastRouteKey = "";
  $("detail").hidden = true;
  $("listview").hidden = false;
  $("routechip").hidden = true;
  M?.showRoute(null);
  renderMap(lastList);
  overview();
  if (!wide()) $("listview").scrollIntoView({ block: "start" });
}

function buildRoute(bid) {
  bid = String(bid);
  const o = origin();
  if (!o || !G) return { none: !o, o };
  if (o.kind !== "geo" && String(o.id) === bid) return { same: true, o };
  const door = bdoor(bid);
  if (door == null || o.kind === "ll") return { o, nopath: true };
  const T = treeFor(o.node), path = pathTo(T, door);
  if (!path) return { o, nopath: true };
  const pts = path.map(i => [G.X[i], G.Y[i]]);
  const dest = bpos(bid);
  let offset = 0;
  if (o.kind === "geo" && o.extra > 3) { pts.unshift(o.pt); offset = 1; }
  if (dest) pts.push(dest);
  const landmarks = Object.entries(C.doors).map(([id, d]) => ({ id, x: d.c[0], y: d.c[1] }));
  const steps = directions(G, path, {
    landmarks, skip: [bid, o.kind === "geo" ? "" : String(o.id)],
    fromLabel: o.kind === "geo" ? "" : `בניין ${o.id}`, toLabel: `${bName(bid)} (${bid})`,
  });
  return { o, pts, steps, offset, m: T.len[door] + o.extra, stairs: T.stairs[door] };
}

// route block + map for a destination building; returns the HTML of the block
function routeSection(bid, selKey, refit, sameText) {
  const R = buildRoute(bid);
  route = R;
  const key = `${selKey}:${R.o ? (R.o.kind === "geo" ? "geo" : R.o.id) : "none"}`;
  if (key !== lastRouteKey) refit = true;
  lastRouteKey = key;
  // map
  if (R.pts) {
    M?.showRoute(R.pts, refit);
    $("routechip").hidden = false;
    $("routechip").innerHTML = `<b>${walkMinutes(R.m, R.stairs)} דק'</b> הליכה · ${Math.round(R.m / 10) * 10} מ'`;
  } else {
    M?.showRoute(null);
    $("routechip").hidden = true;
    const p = bpos(bid);
    if (refit && p) M?.focus(p[0], p[1], 2.4);
  }
  let routeHtml;
  if (R.none) routeHtml = `<div class="routebox empty"><p><strong>מאיפה יוצאים?</strong> לחץ על הבניין שלך במפה, בחר אותו כאן או השתמש במיקום.</p>
      <div class="where"><select id="dfrom" aria-label="הבניין שלי"><option value="">בחר בניין</option>${buildingOptions()}</select>
      <button type="button" class="ghost" id="dlocate">המיקום שלי</button></div></div>`;
  else if (R.same) routeHtml = `<div class="routebox"><p class="big">${sameText}</p></div>`;
  else if (R.nopath) routeHtml = `<div class="routebox"><p>אין לבניין הזה מיקום מדויק במפה. אפשר לנסות את Google Maps.</p></div>`;
  else routeHtml = `<div class="routebox">
      <p class="big"><b>${walkMinutes(R.m, R.stairs)} דק' הליכה</b> · ${Math.round(R.m / 10) * 10} מ'${R.stairs > 4 ? " · יש מדרגות בדרך" : ""}</p>
      <p class="from">${R.o.kind === "geo" ? "מהמיקום שלך" : `מבניין ${esc(R.o.id)}`} <button type="button" class="link" id="dchange">שינוי</button></p>
      <ol class="steps">${R.steps.map((s, i) => `<li><button type="button" data-step="${i}">${esc(s.text)}</button></li>`).join("")}</ol>
    </div>`;
  return routeHtml;
}
const mapsBtn = bid => {
  const p = bpos(bid);
  if (!p || !C) return "";
  const lat = C.origin[0] + p[1] / C.ky, lon = C.origin[1] + p[0] / C.kx;
  return `<a class="btn ghostbtn" href="https://www.google.com/maps/dir/?api=1&destination=${lat.toFixed(6)},${lon.toFixed(6)}&travelmode=walking" target="_blank" rel="noopener">פתיחה ב-Google Maps</a>`;
};
function whoText(key) {
  const here = presence.filter(p => p.room === key);
  const named = here.filter(p => p.nick).map(p => esc(p.nick)), anon = here.length - named.length;
  return here.length
    ? `${here.length === 1 ? "סטודנט אחד רשום" : here.length + " סטודנטים רשומים"} כאן עכשיו${named.length ? ": " + named.join(", ") + (anon ? ` ועוד ${anon}` : "") : ""}`
    : "אף אחד לא רשום כאן עכשיו.";
}
// fixed lengths that end at least 15 minutes before the room stops being free; "until" covers the rest
const STAY_LABEL = { 30: "חצי שעה", 60: "שעה", 90: "שעה וחצי", 120: "שעתיים", 180: "3 שעות" };
const stayOptions = leftNow => [30, 60, 90, 120, 180].filter(m => m <= leftNow - 15)
  .filter((m, i, a) => !(m === 90 && a.includes(120)) && !(m === 30 && a.includes(90)));
function checkinHtml(key, leftNow, untilMin) {
  const mine = store?.mine(), keepNick = $("nick")?.value;
  return `
    <fieldset class="checkin">
      <legend>${mine?.room === key ? "אתה רשום כאן. לעדכן את הזמן?" : "אני הולך לשם"}</legend>
      <div class="chips" id="stay">
        ${stayOptions(leftNow).map(m => `<button type="button" data-v="${m}">${STAY_LABEL[m]}</button>`).join("")}
        ${untilMin != null ? `<button type="button" data-v="until">עד ${hm(untilMin)} (${dur(leftNow)})</button>` : ""}
      </div>
      <input id="nick" class="nick" maxlength="24" placeholder="שם להצגה (לא חובה)" value="${esc(keepNick ?? state.nick)}" aria-label="שם להצגה, לא חובה">
      <p class="note">אחרים יראו רק כמה סטודנטים רשומים ואת השם שבחרת, אם בחרת. הרישום נמחק בסוף הזמן.</p>
    </fieldset>`;
}

function renderDetail(refit) {
  if (state.place) return renderPlace(refit);
  if (state.space) return renderSpace(refit);
  const ri = state.selected, t = moment();
  const [bid, room] = D.rooms[ri], b = bById(bid);
  const u = isOpen(t) ? freeUntil(ri, t) : null, leftNow = u == null ? 0 : u - t.min;
  const routeHtml = routeSection(bid, `r${ri}`, refit, "הכיתה בבניין שבו אתה נמצא.");
  const floor = floorHint(room);
  const day = schedule[ri][t.day];
  const span = dayEnd(t.day === 7 ? 1 : t.day) - DAY_START;
  const bars = intervals(ri, t).map(([s, e]) => `<i style="left:${((s - DAY_START) / span) * 100}%;width:${((e - s) / span) * 100}%"></i>`).join("");
  const nowMark = isOpen(t) ? `<b style="left:${((t.min - DAY_START) / span) * 100}%"></b>` : "";
  const dayWord = t.custom ? `ביום ${DAYS[t.day]}` : "היום";
  $("detail").innerHTML = `
    <button type="button" class="back" id="dback">→ כל הכיתות</button>
    <h2 id="dtitle">חדר ${esc(room)}</h2>
    <p class="sub">${esc(b?.name || "")} · בניין ${esc(bid)}${floor ? ` · ${floor}` : ""}</p>
    <p class="status ${u == null ? "busy" : ""}">${t.custom ? `ביום ${DAYS[t.day]} ב-${hm(t.min)}: ` : ""}${u == null ? (isOpen(t) ? (t.custom ? "תפוסה" : "תפוסה עכשיו") : "הקמפוס סגור") : `פנויה עד ${hm(u)} · ${dur(leftNow)}`}</p>
    ${routeHtml}
    ${u == null || t.custom ? "" : checkinHtml(roomKey(ri), leftNow, u)}
    ${t.custom ? "" : `<p class="who">${whoText(roomKey(ri))}</p>`}
    <h3 class="h3">${dayWord} בחדר</h3>
    <div class="tl" aria-hidden="true">${bars}${nowMark}</div>
    <div class="tlx"><span>${hm(DAY_START)}</span><span>${hm(dayEnd(t.day === 7 ? 1 : t.day))}</span></div>
    <ul class="sched">${day.length ? day.map(([s, e, c, k]) => `<li><time>${hm(s)}–${hm(e)}</time><span>${esc(c)}${k ? " · " + esc(k) : ""}</span></li>`).join("") : `<li>אין שיעורים בחדר הזה ${dayWord}.</li>`}</ul>
    ${mapsBtn(bid) || (b?.lat ? `<a class="btn ghostbtn" href="https://www.google.com/maps/dir/?api=1&destination=${b.lat},${b.lon}&travelmode=walking" target="_blank" rel="noopener">פתיחה ב-Google Maps</a>` : "")}
    <p class="note" id="dmsg" role="status"></p>`;
}

// a building and room from the course search, which may be outside the free-classroom list
function openPlace(place) {
  state.place = place; state.selected = null; state.space = null;
  showDetail();
}
function renderPlace(refit) {
  const pl = state.place;
  const routeHtml = routeSection(pl.bid, `p${pl.bid}`, refit, "הכיתה בבניין שבו אתה נמצא.");
  const floor = pl.room ? floorHint(pl.room) : "";
  $("detail").innerHTML = `
    <button type="button" class="back" id="dback">→ כל הכיתות</button>
    <h2 id="dtitle">${esc(pl.title)}</h2>
    <p class="sub">${esc(bName(pl.bid))} · בניין ${esc(pl.bid)}${pl.room ? ` · חדר ${esc(pl.room)}` : ""}${floor ? ` · ${floor}` : ""}</p>
    ${pl.when ? (([d, a, b, k]) => `<p class="status">יום ${esc(d)} <bdi dir="ltr">${esc(a)}–${esc(b)}</bdi>${k ? " · " + esc(k) : ""}</p>`)(pl.when.split("|")) : ""}
    ${routeHtml}
    <p><button type="button" class="link" id="dcourse">חזרה לפרטי הקורס</button></p>
    ${mapsBtn(pl.bid)}
    <p class="note" id="dmsg" role="status"></p>`;
}

function renderSpace(refit) {
  const sp = S.find(x => x.id === state.space), t = moment();
  if (!sp) return closeRoom();
  const st = spaceStatus(sp, t), key = `S|${sp.id}`;
  const routeHtml = routeSection(sp.building, `s${sp.id}`, refit, "המקום נמצא בבניין שבו אתה נמצא.");
  const days = [1, 2, 3, 4, 5, 6].map(d => [d, spaceHours(sp, { ...t, day: d }).list]);
  const week = days.every(([, list]) => list == null) ? "" : days.map(([d, list]) => {
    return `<li><span>${DAYS[d]}</span><time>${list == null ? "לא פורסם" : list.length ? list.map(([a, b]) => `${hm(a)}–${hm(b)}`).join(", ") : "סגור"}</time></li>`;
  }).join("");
  // hours not published: assume the campus hours
  const untilMin = st.open ? st.until : st.unknown ? dayEnd(t.day) : null;
  const leftNow = untilMin == null ? 0 : untilMin - t.min;
  const others = S.filter(x => x.building === sp.building && x.id !== sp.id);
  $("detail").innerHTML = `
    <button type="button" class="back" id="dback">→ כל הכיתות</button>
    <h2 id="dtitle">${esc(sp.name)}</h2>
    <p class="sub">${esc(bName(sp.building))} · בניין ${esc(sp.building)} · ${esc(sp.where)}</p>
    ${st.unknown ? "" : `<p class="status ${st.open ? "" : "busy"}">${t.custom ? `ביום ${DAYS[t.day]} ב-${hm(t.min)}: ` : ""}${esc(statusText(st))}</p>`}
    ${st.label ? `<p class="note">${esc(st.label)}</p>` : ""}
    <p>${esc(sp.kind)}. ${esc(sp.info || "")}</p>
    ${sp.link ? `<a class="btn" href="${esc(sp.link)}" target="_blank" rel="noopener">${esc(sp.linkText || "לאתר")}</a>` : ""}
    ${routeHtml}
    ${t.custom || !isOpen(t) || leftNow < 15 ? "" : checkinHtml(key, leftNow, untilMin)}
    ${t.custom ? "" : `<p class="who">${whoText(key)}</p>`}
    ${others.length ? `<p class="note">באותו בניין: ${others.map(o => `<button type="button" class="link" data-other="${esc(o.id)}">${esc(o.name)}</button>`).join(", ")}</p>` : ""}
    ${week ? `<h3 class="h3">שעות פתיחה ${spaceHours(sp, t).label ? "בתקופה הזאת" : ""}</h3>
    <ul class="sched week">${week}</ul>` : ""}
    ${mapsBtn(sp.building)}
    <p class="note">מקור: <a href="${esc(sp.source)}" target="_blank" rel="noopener">${esc(new URL(sp.source).hostname)}</a>. כדאי לבדוק שינויים לפני שמגיעים.</p>
    <p class="note" id="dmsg" role="status"></p>`;
}

function onDetailClick(e) {
  const el = e.target.closest("button,select"); if (!el) return;
  if (el.id === "dback") return closeRoom();
  if (el.dataset.other) return openSpace(el.dataset.other);
  if (el.id === "dcourse") return openCourses(state.place?.code);
  if (el.id === "dlocate") return locate();
  if (el.id === "dchange") {
    state.building = ""; geoYou = null; stopWatch();
    render(); return;
  }
  if (el.dataset.step != null && route?.steps) {
    const s = route.steps[+el.dataset.step], off = route.offset;
    for (const li of $("detail").querySelectorAll(".steps button")) li.classList.toggle("on", li === el);
    const a = s.from === 0 ? 0 : s.from + off, b = s.to + off + (s.to + off >= route.pts.length - 2 ? 1 : 0);
    M?.highlight(route.pts.slice(a, Math.max(b, a + 1) + 1));
    return;
  }
  const v = el.closest("#stay") && el.dataset.v;
  if (v) checkIn(v);
}
async function checkIn(v) {
  const t = israelNow();
  let key, u;
  if (state.space) {
    const sp = S.find(x => x.id === state.space), st = spaceStatus(sp, t);
    key = `S|${sp.id}`; u = st.open ? st.until : st.unknown && isOpen(t) ? dayEnd(t.day) : null;
  } else {
    key = roomKey(state.selected); u = freeUntil(state.selected, t);
  }
  if (!store || u == null || state.when) return;
  state.nick = ($("nick")?.value || "").trim().slice(0, 24);
  const minutes = v === "until" ? Math.max(15, u - t.min) : Math.min(+v, Math.max(15, u - t.min));
  try {
    await store.checkIn(key, Date.now() + minutes * 60000, state.nick);
    render();
    $("dmsg").textContent = "נרשמת. אחרים יראו שיש כאן סטודנט.";
  } catch (err) {
    $("dmsg").textContent = "הרישום לא נשמר. נסה שוב.";
    console.warn(err);
  }
}
// every numbered campus building can be a starting point, also ones without open classrooms
const buildingOptions = () => {
  const all = new Map(allBuildings().map(b => [String(b.id), b.name]));
  for (const [n, d] of Object.entries(C?.doors || {})) if (!all.has(n)) all.set(n, d.name || `בניין ${n}`);
  return [...all].map(([id, name]) => ({ id, name })).sort((a, b) => a.id - b.id)
  .map(b => `<option value="${esc(b.id)}">${esc(b.id)} · ${esc(b.name)}</option>`).join("");
};

// ---------------- where is my course ----------------
const SITE_URL = CFG.SITE_URL || location.href.split(/[?#]/)[0];
const SHARE_TEXT = `מחפשים כיתה פנויה ללמוד בה בבן גוריון? 📚
האתר מראה אילו כיתות פנויות עכשיו לפי מערכת השעות, עד מתי, ואיך מגיעים אליהן הכי מהר. יש בו גם את הספרייה וחדרי הלימוד, וחיפוש של המיקום של כל קורס.
${SITE_URL}`;
let COURSES = null, courseView = null;
const MY_KEY = "openrooms.mycourses";
const myCourses = () => { try { return JSON.parse(localStorage.getItem(MY_KEY) || "[]"); } catch { return []; } };
const norm = x => String(x).replace(/["'״׳`\-–.,()]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

async function openCourses(code) {
  const dlg = $("courses");
  if (!dlg.open) dlg.showModal();
  courseView = code || courseView;
  if (!COURSES) {
    $("cbody").innerHTML = `<p class="note">טוען את רשימת הקורסים…</p>`;
    try {
      COURSES = (await fetch("courses.json").then(r => r.json())).courses
        .map(c => ({ code: c[0], name: c[1], groups: c[2], exams: c[3], key: norm(c[1]), digits: c[0].replace(/\D/g, "") }));
    } catch {
      $("cbody").innerHTML = `<p class="note">לא הצלחתי לטעון את רשימת הקורסים.</p>`;
      return;
    }
  }
  renderCourses();
  if (!courseView) $("cq").focus();
}

function renderCourses() {
  if (!COURSES) return;
  if (courseView) return renderCourse(COURSES.find(c => c.code === courseView));
  const q = norm($("cq").value), qd = $("cq").value.replace(/\D/g, "");
  let list, title;
  if (!q) {
    const mine = myCourses();
    list = COURSES.filter(c => mine.includes(c.code));
    title = list.length ? "הקורסים שלי" : "";
  } else {
    const words = q.split(" ");
    list = COURSES.filter(c => (qd.length >= 3 && c.digits.includes(qd)) || words.every(w => c.key.includes(w)))
      .sort((a, b) => (b.key.startsWith(q) - a.key.startsWith(q)) || a.name.length - b.name.length);
    title = list.length ? `${list.length > 40 ? "40 מתוך " + list.length : list.length} תוצאות` : "";
  }
  $("cbody").innerHTML = (title ? `<h3 class="h3">${title}</h3>` : "") + (list.length
    ? `<ul class="clist">${list.slice(0, 40).map(c => `<li><button type="button" data-code="${esc(c.code)}"><b>${esc(c.name)}</b><small>${esc(c.code)}</small></button></li>`).join("")}</ul>`
    : `<p class="note">${q ? "לא נמצא קורס. אפשר לחפש לפי חלק מהשם או לפי מספר הקורס." : "חפשו קורס לפי שם או מספר, למשל \"מבוא\" או 202.1.1011. קורס ששומרים בכוכב יופיע כאן בפעם הבאה."}</p>`);
}

const dateText = d => { const [y, m, dd] = d.split("-"); return `${+dd}.${+m}.${y}`; };
function renderCourse(c) {
  if (!c) { courseView = null; return renderCourses(); }
  const saved = myCourses().includes(c.code);
  const meet = c.groups.filter(g => g[3].length);
  $("cbody").innerHTML = `
    <button type="button" class="back" id="cback">→ לחיפוש</button>
    <div class="chead"><div><h3 class="ctitle">${esc(c.name)}</h3><p class="sub">${esc(c.code)}</p></div>
      <button type="button" class="ghost star" id="cstar" aria-pressed="${saved}">${saved ? "★ שמור" : "☆ שמירה"}</button></div>
    ${meet.length ? meet.map(([gno, kind, lect, ms]) => `
      <section class="cgroup"><h4>${esc(kind || "קבוצה")} · קבוצה ${esc(gno)}${lect ? ` · ${esc(lect)}` : ""}</h4>
      <ul>${ms.map(([day, st, en, b, room, where]) => {
        const go = b != null && C?.doors?.[b];
        const place = b != null ? `${esc(bName(b))} (${b})${room ? `, חדר ${esc(room)}` : ""}` : esc(where || "לא צוין מקום");
        return `<li><span><b>${DAYS[day] || ""} <bdi dir="ltr">${hm(st)}–${hm(en)}</bdi></b><br>${place}</span>${go ? `<button type="button" class="ghost" data-go="${b}" data-room="${esc(room)}" data-when="${esc([DAYS[day], hm(st), hm(en), kind || ""].join("|"))}">ניווט</button>` : ""}</li>`;
      }).join("")}</ul></section>`).join("") : `<p class="note">לקורס הזה אין מפגשים קבועים בקמפוס במערכת השעות.</p>`}
    ${c.exams.length ? `<section class="cgroup"><h4>מבחנים</h4><ul>${c.exams.map(([moed, d, st, place]) => `<li><span><b>מועד ${esc(moed)} · ${dateText(d)}${st != null ? " · " + hm(st) : ""}</b><br>${esc(place || "המקום עוד לא פורסם")}</span></li>`).join("")}</ul></section>` : ""}`;
}

function onCourseClick(e) {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.code) { courseView = b.dataset.code; renderCourses(); $("courses").scrollTop = 0; return; }
  if (b.id === "cback") { courseView = null; renderCourses(); $("cq").focus(); return; }
  if (b.id === "cstar") {
    const mine = myCourses(), i = mine.indexOf(courseView);
    if (i >= 0) mine.splice(i, 1); else mine.push(courseView);
    try { localStorage.setItem(MY_KEY, JSON.stringify(mine)); } catch {}
    return renderCourses();
  }
  if (b.dataset.go) {
    const c = COURSES.find(x => x.code === courseView);
    $("courses").close();
    openPlace({ bid: +b.dataset.go, room: b.dataset.room, title: c.name, when: b.dataset.when, code: c.code });
  }
}

// ---------------- location ----------------
function stopWatch() { if (geoWatch != null) navigator.geolocation?.clearWatch(geoWatch); geoWatch = null; }
function toast(msg) {
  const el = $("maptoast");
  el.textContent = msg; el.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { el.hidden = true; }, 6000);
}
function locate() {
  const say = m => { $("locmsg").hidden = false; $("locmsg").textContent = m; toast(m); };
  if (!navigator.geolocation) { say("הדפדפן לא מאפשר מיקום. בחר בניין מהרשימה או לחץ עליו במפה."); return; }
  say("מאתר מיקום…");
  stopWatch();
  const onPos = p => {
    const g = { lat: p.coords.latitude, lon: p.coords.longitude };
    let best = null, bd = Infinity;
    for (const b of D.buildings) if (b.lat) { const d = meters(g, b); if (d < bd) { bd = d; best = b; } }
    if (!best || bd > 1200) { geoYou = null; stopWatch(); say("נראה שאתה לא בקמפוס. בחר בניין מהרשימה או לחץ עליו במפה."); render(); return; }
    const first = !geoYou;
    geoYou = g;
    state.building = String(best.id);
    if (first) say(`אתה ליד ${best.name} (${best.id}).`);
    // re-rank when the viewer has moved about 20 m
    if (!geoRendered || meters(geoRendered, g) > 20 || first) { geoRendered = g; tree = null; render(); }
  };
  const onErr = () => { stopWatch(); if (!geoYou) say("אין גישה למיקום כאן. בחר בניין מהרשימה או לחץ עליו במפה."); };
  geoWatch = navigator.geolocation.watchPosition(onPos, onErr, { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 });
}
function pickBuilding(id) {
  state.building = String(id || "");
  geoYou = null; stopWatch();
  state.shown = 20;
  render();
}

// ---------------- boot ----------------
function bind() {
  $("building").addEventListener("change", e => pickBuilding(e.target.value));
  $("locate").addEventListener("click", locate);
  $("more").addEventListener("click", () => { state.shown += 20; render(); });
  const pickRoom = e => {
    const li = e.target.closest(".room"); if (!li) return;
    if (li.dataset.space) openSpace(li.dataset.space); else openRoom(+li.dataset.ri);
  };
  $("list").addEventListener("click", pickRoom);
  $("list").addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pickRoom(e); } });
  // search by weekday and hour
  $("whenbtn").addEventListener("click", () => {
    if (state.when) return;
    // start from the next full hour, or tomorrow 10:00 when the campus is closed by then
    const now = israelNow(), next = Math.ceil((now.min + 1) / 60) * 60;
    state.when = now.day < 7 && next <= dayEnd(now.day) - 60 ? { day: now.day, min: next }
      : { day: now.day >= 6 ? 1 : now.day + 1, min: 10 * 60 };
    state.shown = 20; render();
  });
  $("wnow").addEventListener("click", () => { if (!state.when) return; state.when = null; state.shown = 20; render(); });
  $("wdays").addEventListener("click", e => {
    const b = e.target.closest("[data-day]"); if (!b) return;
    const day = +b.dataset.day, hs = hoursOf(day);
    state.when = { day, min: Math.min(state.when.min, hs[hs.length - 1]) };
    state.shown = 20; render();
  });
  $("whours").addEventListener("click", e => {
    const b = e.target.closest("[data-min]"); if (!b) return;
    state.when = { ...state.when, min: +b.dataset.min };
    state.shown = 20; render();
  });
  // course search and sharing
  $("coursebtn").addEventListener("click", () => openCourses());
  $("cclose").addEventListener("click", () => $("courses").close());
  $("courses").addEventListener("click", e => { if (e.target === $("courses")) $("courses").close(); else onCourseClick(e); });
  $("cq").addEventListener("input", () => { courseView = null; renderCourses(); });
  $("share").href = "https://wa.me/?text=" + encodeURIComponent(SHARE_TEXT);
  $("detail").addEventListener("click", onDetailClick);
  $("detail").addEventListener("change", e => { if (e.target.id === "dfrom") pickBuilding(e.target.value); });
  addEventListener("keydown", e => { if (e.key === "Escape" && detailOpen() && !$("courses").open) closeRoom(); });
  setInterval(() => { if (!state.when) render(); }, 60_000);
  addEventListener("claude:export", e => e.detail.setRows("#list", lastList.map(r => ({
    "בניין": `${r.b?.name || ""} (${r.bid})`, "חדר": r.room, "פנויה עד": hm(r.until),
    "הליכה (מ')": r.walk ? Math.round(r.walk.m) : "", "סטודנטים": r.people,
  }))));
}

async function boot() {
  bind();
  try {
    const [d, c, s] = await Promise.all([
      fetch("data.json").then(r => r.json()),
      fetch("campus.json").then(r => r.ok ? r.json() : null).catch(() => null),
      fetch("studyspaces.json").then(r => r.ok ? r.json() : null).catch(() => null),
    ]);
    D = d; C = c; S = s?.spaces || [];
  } catch (e) {
    $("clock").textContent = "לא הצלחתי לטעון את מערכת השעות.";
    return;
  }
  index();
  if (C) {
    G = buildGraph(C);
    M = createMap($("mapbox"), C, {
      // a library or study-room pin opens that place; any other pin sets "I'm near"
      onPin: id => {
        const sp = S.find(x => String(x.building) === String(id));
        if (sp) openSpace(sp.id); else pickBuilding(id);
      },
      onSatFail: () => toast("צילום לוויין לא זמין בתוך Claude, כי הדף חוסם תמונות מאתרים אחרים. כשהאפליקציה תעלה לאתר רגיל, השכבה תעבוד."),
      onHome: () => (route?.pts ? M.fit(M.bounds(route.pts), 56) : overview()),
    });
  } else {
    document.querySelector(".mapcard").hidden = true;
  }
  $("building").insertAdjacentHTML("beforeend", buildingOptions());
  const sem = { 1: "סתיו", 2: "אביב", 3: "קיץ" }[D.semester] || D.semester;
  const heYear = { 2026: 'תשפ"ו', 2027: 'תשפ"ז', 2028: 'תשפ"ח' }[D.year] || D.year;
  const partial = D.coursesFetched < D.coursesFound ? ` הנתונים חלקיים: ${D.coursesFetched} מתוך ${D.coursesFound} קורסים.` : "";
  $("source").textContent = `מערכת השעות של סמסטר ${sem} ${heYear}, מקובץ הקורסים של האוניברסיטה. עודכן ${String(D.generated || "").slice(0, 10)}.${partial}`;
  render();
  requestAnimationFrame(overview);
  store = await openStore();
  $("storemode").textContent = `רישום סטודנטים בכיתות: ${store.label}.`;
  store.onChange(p => { presence = p; render(); });
}

boot();
}
