// Campus map: OpenStreetMap shapes drawn as SVG in local meters, with pan/zoom, building pins,
// a walking route and an optional satellite layer (Esri World Imagery tiles).

const NS = "http://www.w3.org/2000/svg";
const SAT_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const SAT_ATTR = "צילום לוויין: Esri, Maxar, Earthstar Geographics";
const OSM_ATTR = "© OpenStreetMap contributors";

const ring = (pts, close) => pts.length ? "M" + pts.map(p => `${p[0]},${-p[1]}`).join("L") + (close ? "Z" : "") : "";

export function createMap(box, C, { onPin, onSatFail, onHome } = {}) {
  const svg = box.querySelector("svg"), pinsEl = box.querySelector(".pins");
  const [lat0, lon0] = C.origin, kx = C.kx, ky = C.ky;
  const toLocal = (lat, lon) => [(lon - lon0) * kx, (lat - lat0) * ky];
  const toLatLon = (x, y) => [lat0 + y / ky, lon0 + x / kx];

  // ---------- static layers ----------
  const lines = { 1: [], 2: [], 3: [], 4: [], 5: [] };
  for (const [cls, pts] of C.lines) lines[cls].push(ring(pts, false));
  const numbered = {};
  const others = [];
  for (const [n, pts] of C.buildings) (n != null ? (numbered[n] ||= []) : others).push(ring(pts, true));
  const area = C.area?.length ? ring(C.area, true) : "";
  svg.innerHTML = `
    <defs><clipPath id="campusclip"><path d="${area}"/></clipPath></defs>
    <g clip-path="${area ? "url(#campusclip)" : ""}">
    <path class="area" d="${area}"/>
    <g class="satl"></g>
    <g class="base">
      <path class="green" d="${C.green.map(p => ring(p, true)).join("")}"/>
      <path class="parking" d="${C.parking.map(p => ring(p, true)).join("")}"/>
      <path class="road-case r1" d="${lines[1].join("")}"/><path class="road-case r2" d="${lines[2].join("")}"/><path class="road-case r3" d="${lines[3].join("")}"/>
      <path class="road r1" d="${lines[1].join("")}"/><path class="road r2" d="${lines[2].join("")}"/><path class="road r3" d="${lines[3].join("")}"/>
      <path class="foot" d="${lines[4].join("")}"/>
      <path class="steps" d="${lines[5].join("")}"/>
      <path class="bother" d="${others.join("")}"/>
    </g>
    </g>
    <path class="edge" d="${area}"/>
    <g class="blds">${Object.entries(numbered).map(([n, rs]) => `<path class="bnum" data-n="${n}" d="${rs.join("")}"/>`).join("")}</g>
    <g class="route"><path class="rcase"/><path class="rline"/><path class="rflow"/><path class="rhl"/></g>`;
  for (const p of svg.querySelectorAll("path")) p.setAttribute("vector-effect", "non-scaling-stroke");
  const sat = svg.querySelector(".satl");
  const bpath = {};
  for (const p of svg.querySelectorAll(".bnum")) bpath[p.dataset.n] = p;

  // bounds: the campus area (or the walking graph when there is no area)
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  const bpts = C.area?.length ? C.area.flat() : C.nodes;
  for (let i = 0; i < bpts.length; i += 2) {
    minx = Math.min(minx, bpts[i]); maxx = Math.max(maxx, bpts[i]);
    miny = Math.min(miny, bpts[i + 1]); maxy = Math.max(maxy, bpts[i + 1]);
  }
  const world = { minx, miny, maxx, maxy };

  // ---------- view ----------
  let W = 1, H = 1;
  const v = { cx: (minx + maxx) / 2, cy: (miny + maxy) / 2, s: 1 };
  const S_MIN = () => Math.min(W / (maxx - minx), H / (maxy - miny)) * 0.92, S_MAX = 9;
  let pins = [], you = null, layer = "map", raf = 0, anim = 0;

  function apply() {
    if (W <= 1) return;
    if (!isFinite(v.s) || !isFinite(v.cx) || !isFinite(v.cy)) Object.assign(v, { cx: (minx + maxx) / 2, cy: (miny + maxy) / 2, s: S_MIN() });
    v.s = Math.max(S_MIN(), Math.min(S_MAX, v.s));
    v.cx = Math.max(minx, Math.min(maxx, v.cx));
    v.cy = Math.max(miny, Math.min(maxy, v.cy));
    svg.setAttribute("viewBox", `${v.cx - W / 2 / v.s} ${-v.cy - H / 2 / v.s} ${W / v.s} ${H / v.s}`);
    box.style.setProperty("--zoom", v.s.toFixed(3));
    box.classList.toggle("far", v.s < 1.15);
    for (const p of pins) place(p.el, p.x, p.y);
    if (you) place(you.el, you.x, you.y);
    if (layer === "sat") { cancelAnimationFrame(raf); raf = requestAnimationFrame(tiles); }
  }
  const screen = (x, y) => [(x - v.cx) * v.s + W / 2, (v.cy - y) * v.s + H / 2];
  function place(el, x, y) {
    const [px, py] = screen(x, y);
    el.style.transform = `translate(${px.toFixed(1)}px,${py.toFixed(1)}px)`;
  }
  function resize() {
    const r = box.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const first = W === 1;
    W = r.width; H = r.height;
    if (first) v.s = S_MIN();
    apply();
    if (first && pendingFit) { const [b, p] = pendingFit; pendingFit = null; fit(b, p); }
  }
  new ResizeObserver(resize).observe(box);

  function animateTo(cx, cy, s) {
    cancelAnimationFrame(anim);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) { Object.assign(v, { cx, cy, s }); apply(); return; }
    const a = { ...v }, t0 = performance.now(), T = 420;
    const step = now => {
      const t = Math.min(1, (now - t0) / T), e = t < .5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      v.cx = a.cx + (cx - a.cx) * e; v.cy = a.cy + (cy - a.cy) * e;
      v.s = Math.exp(Math.log(a.s) + (Math.log(s) - Math.log(a.s)) * e);
      apply();
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  let pendingFit = null;
  function fit(b, pad = 48) {
    if (!b) b = world;
    if (W <= 1) { pendingFit = [b, pad]; return; }
    const w = Math.max(60, b.maxx - b.minx), h = Math.max(60, b.maxy - b.miny);
    const s = Math.max(0.05, Math.min((W - 2 * pad) / w, (H - 2 * pad) / h));
    animateTo((b.minx + b.maxx) / 2, (b.miny + b.maxy) / 2, Math.min(s, 3.2));
  }
  function zoomAt(px, py, f) {
    const wx = v.cx + (px - W / 2) / v.s, wy = v.cy - (py - H / 2) / v.s;
    const s = Math.max(S_MIN(), Math.min(S_MAX, v.s * f));
    v.cx = wx - (px - W / 2) / s; v.cy = wy + (py - H / 2) / s; v.s = s;
    apply();
  }

  // ---------- gestures ----------
  const ptr = new Map();
  let pinch = null, dragged = 0;
  box.addEventListener("pointerdown", e => {
    if (e.target.closest(".mapui")) return;
    ptr.set(e.pointerId, [e.clientX, e.clientY]);
    dragged = 0;
    if (ptr.size === 2) {
      const [a, b] = [...ptr.values()];
      pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), s: v.s };
    }
  });
  box.addEventListener("pointermove", e => {
    const last = ptr.get(e.pointerId); if (!last) return;
    const r = box.getBoundingClientRect();
    if (ptr.size === 1) {
      const dx = e.clientX - last[0], dy = e.clientY - last[1];
      dragged += Math.abs(dx) + Math.abs(dy);
      if (dragged > 4 && !box.hasPointerCapture(e.pointerId)) box.setPointerCapture(e.pointerId);
      v.cx -= dx / v.s; v.cy += dy / v.s;
      cancelAnimationFrame(anim); apply();
    }
    ptr.set(e.pointerId, [e.clientX, e.clientY]);
    if (ptr.size === 2 && pinch) {
      const [a, b] = [...ptr.values()];
      const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      dragged = 99;
      zoomAt((a[0] + b[0]) / 2 - r.left, (a[1] + b[1]) / 2 - r.top, (pinch.s * d / pinch.d) / v.s);
    }
  });
  const up = e => { ptr.delete(e.pointerId); if (ptr.size < 2) pinch = null; };
  box.addEventListener("pointerup", up);
  box.addEventListener("pointercancel", up);
  box.addEventListener("click", e => { if (dragged > 6) { e.stopPropagation(); e.preventDefault(); } }, true);
  box.addEventListener("wheel", e => {
    e.preventDefault();
    const r = box.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.deltaMode ? 0.05 : 0.0018)));
  }, { passive: false });
  box.addEventListener("dblclick", e => {
    if (e.target.closest(".pin,.mapui")) return;
    const r = box.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, 2);
  });
  pinsEl.addEventListener("click", e => {
    const p = e.target.closest(".pin[data-b]"); if (p) onPin?.(p.dataset.b);
  });

  // ---------- satellite tiles ----------
  const tileCache = new Map();
  let satOk = null;
  function tiles() {
    const mpp = 1 / (v.s * (devicePixelRatio || 1));
    const z = Math.max(14, Math.min(18, Math.ceil(Math.log2(156543.03 * Math.cos(lat0 * Math.PI / 180) / mpp))));
    const [n, w] = toLatLon(v.cx - W / 2 / v.s, v.cy + H / 2 / v.s), [s, e] = toLatLon(v.cx + W / 2 / v.s, v.cy - H / 2 / v.s);
    const Z = 2 ** z;
    const tx = lon => (lon + 180) / 360 * Z;
    const ty = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Z; };
    const lon = x => x / Z * 360 - 180, lat = y => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / Z))) * 180 / Math.PI;
    const x0 = Math.floor(tx(w)), x1 = Math.floor(tx(e)), y0 = Math.floor(ty(n)), y1 = Math.floor(ty(s));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 80) return;
    const want = new Set();
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const key = `${z}/${x}/${y}`; want.add(key);
      if (tileCache.has(key)) continue;
      const [ax, ay] = toLocal(lat(y), lon(x)), [bx, by] = toLocal(lat(y + 1), lon(x + 1));
      const im = document.createElementNS(NS, "image");
      im.setAttribute("x", ax); im.setAttribute("y", -ay);
      im.setAttribute("width", bx - ax + 0.3); im.setAttribute("height", ay - by + 0.3);
      im.setAttribute("preserveAspectRatio", "none");
      im.addEventListener("load", () => { satOk = true; }, { once: true });
      im.addEventListener("error", () => { if (!satOk) { satOk = false; setLayer("map"); onSatFail?.(); } }, { once: true });
      im.setAttribute("href", SAT_URL(z, x, y));
      tileCache.set(key, im);
    }
    // draw coarser tiles first so finer ones cover them
    const keep = [...tileCache.entries()].filter(([k]) => want.has(k) || (+k.split("/")[0] < z && tileCache.size < 300));
    sat.replaceChildren(...keep.sort((a, b) => +a[0].split("/")[0] - +b[0].split("/")[0]).map(x => x[1]));
  }
  // probe one tile: inside a Claude artifact remote images are blocked, so mark the button
  const satBtn = box.querySelector("[data-layer=sat]");
  const probe = new Image();
  const markSat = ok => {
    satOk = ok;
    satBtn?.setAttribute("aria-disabled", String(!ok));
    if (satBtn) satBtn.title = ok ? "" : "צילום לוויין לא זמין בדף הזה";
  };
  const probeTimer = setTimeout(() => satOk == null && markSat(false), 6000);
  probe.onload = () => { clearTimeout(probeTimer); markSat(true); };
  probe.onerror = () => { clearTimeout(probeTimer); markSat(false); };
  probe.src = SAT_URL(17, 78206, 53542);
  function setLayer(l) {
    if (l === "sat" && satOk === false) { onSatFail?.(); l = "map"; }
    layer = l;
    box.classList.toggle("sat", l === "sat");
    box.querySelector(".attr").textContent = l === "sat" ? `${SAT_ATTR} · ${OSM_ATTR}` : OSM_ATTR;
    for (const b of box.querySelectorAll("[data-layer]")) b.setAttribute("aria-pressed", String(b.dataset.layer === l));
    if (l === "sat") tiles(); else sat.replaceChildren();
  }

  // ---------- pins, route, you ----------
  function setPins(list) {
    // list: [{id, x, y, n, name, cls}]
    pinsEl.querySelectorAll(".pin[data-b]").forEach(el => el.remove());
    for (const b of Object.values(bpath)) b.setAttribute("class", "bnum");
    pins = list.map(p => {
      const el = document.createElement("button");
      el.type = "button";
      el.className = `pin ${p.cls || ""}`;
      el.dataset.b = p.id;
      el.setAttribute("aria-label", `${p.name} (בניין ${p.id}): ${p.n} כיתות פנויות`);
      el.innerHTML = `<span class="dot"><b>${p.id}</b>${p.n ? `<i>${p.n}</i>` : ""}</span>${p.tag ? `<em>${p.tag}</em>` : ""}`;
      pinsEl.append(el);
      bpath[p.id]?.setAttribute("class", `bnum ${p.n ? "has" : ""} ${p.cls || ""}`);
      return { el, x: p.x, y: p.y };
    });
    apply();
  }
  function setYou(pt) {
    you?.el.remove(); you = null;
    if (!pt) return;
    const el = document.createElement("div");
    el.className = "you";
    el.setAttribute("aria-label", "המיקום שלך");
    pinsEl.append(el);
    you = { el, x: pt[0], y: pt[1] };
    apply();
  }
  const routeEls = {
    cas: svg.querySelector(".rcase"), line: svg.querySelector(".rline"), flow: svg.querySelector(".rflow"), hl: svg.querySelector(".rhl"),
  };
  function showRoute(pts, refit = true) {
    const d = pts?.length > 1 ? ring(pts, false) : "";
    routeEls.cas.setAttribute("d", d); routeEls.line.setAttribute("d", d); routeEls.flow.setAttribute("d", d);
    routeEls.hl.setAttribute("d", "");
    box.classList.toggle("routing", !!d);
    if (d && refit) fit(bounds(pts), 56);
  }
  function highlight(pts) {
    routeEls.hl.setAttribute("d", pts?.length > 1 ? ring(pts, false) : "");
    if (pts?.length) fit(bounds(pts), 70);
  }
  const bounds = pts => pts.reduce((b, [x, y]) => ({
    minx: Math.min(b.minx, x), miny: Math.min(b.miny, y), maxx: Math.max(b.maxx, x), maxy: Math.max(b.maxy, y),
  }), { minx: Infinity, miny: Infinity, maxx: -Infinity, maxy: -Infinity });

  // ---------- controls ----------
  box.querySelector("[data-z=in]").onclick = () => zoomAt(W / 2, H / 2, 1.6);
  box.querySelector("[data-z=out]").onclick = () => zoomAt(W / 2, H / 2, 1 / 1.6);
  box.querySelector("[data-z=home]").onclick = () => (onHome ? onHome() : fit());
  for (const b of box.querySelectorAll("[data-layer]")) b.onclick = () => setLayer(b.dataset.layer);
  setLayer("map");
  resize();
  requestAnimationFrame(resize);
  setTimeout(resize, 300);

  return { toLocal, fit, bounds, setPins, setYou, showRoute, highlight, setLayer, focus: (x, y, s = 2.2) => animateTo(x, y, s), world };
}
