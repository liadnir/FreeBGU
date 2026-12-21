// Walking graph over the campus paths (OpenStreetMap), shortest routes and spoken-style directions.
// Coordinates are local meters: x east, y north (see scraper/campus_map.py).

// edge classes from campus_map.py: 1 main road, 2 road, 3 service/residential, 4 footpath, 5 steps,
// 6 indoor passage between connected buildings
const COST = [0, 1.6, 1.25, 1.05, 1, 1.4, 1];
const INDOOR = 6;
export const WALK_M_PER_MIN = 75;
const STEPS_EXTRA = 0.5;   // stairs take about 1.5x as long as flat walking

export function buildGraph(C) {
  const N = C.nodes.length / 2;
  const X = new Float64Array(N), Y = new Float64Array(N);
  for (let i = 0; i < N; i++) { X[i] = C.nodes[2 * i]; Y[i] = C.nodes[2 * i + 1]; }
  const adj = Array.from({ length: N }, () => []);
  for (let k = 0; k < C.edges.length; k += 3) {
    const a = C.edges[k], b = C.edges[k + 1], c = C.edges[k + 2];
    const len = Math.hypot(X[a] - X[b], Y[a] - Y[b]);
    adj[a].push(b, len, c);
    adj[b].push(a, len, c);
  }
  // nodes inside a building (ends of an indoor passage): {node: building number}
  return { N, X, Y, adj, inside: C.inside || {} };
}

export function nearestNode(G, x, y) {
  let best = -1, bd = Infinity;
  for (let i = 0; i < G.N; i++) {
    if (G.inside[i] != null) continue;   // never start or end inside a passage
    const d = (G.X[i] - x) ** 2 + (G.Y[i] - y) ** 2;
    if (d < bd) { bd = d; best = i; }
  }
  return { node: best, gap: Math.sqrt(bd) };
}

// Dijkstra from src. dist = cost, len = real meters along the chosen route, stairs = meters of steps.
export function shortestFrom(G, src) {
  const dist = new Float64Array(G.N).fill(Infinity);
  const len = new Float64Array(G.N).fill(Infinity);
  const stairs = new Float64Array(G.N);
  const prev = new Int32Array(G.N).fill(-1);
  dist[src] = 0; len[src] = 0;
  const hv = [0], hn = [src];                      // binary heap of (cost, node)
  const push = (v, n) => {
    let i = hv.length; hv.push(v); hn.push(n);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hv[p] <= hv[i]) break;
      [hv[p], hv[i]] = [hv[i], hv[p]]; [hn[p], hn[i]] = [hn[i], hn[p]]; i = p;
    }
  };
  const pop = () => {
    const v = hv[0], n = hn[0], lv = hv.pop(), ln = hn.pop();
    if (hv.length) {
      hv[0] = lv; hn[0] = ln;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < hv.length && hv[l] < hv[m]) m = l;
        if (r < hv.length && hv[r] < hv[m]) m = r;
        if (m === i) break;
        [hv[m], hv[i]] = [hv[i], hv[m]]; [hn[m], hn[i]] = [hn[i], hn[m]]; i = m;
      }
    }
    return [v, n];
  };
  while (hv.length) {
    const [d, u] = pop();
    if (d > dist[u]) continue;
    const a = G.adj[u];
    for (let k = 0; k < a.length; k += 3) {
      const v = a[k], l = a[k + 1], c = a[k + 2], nd = d + l * COST[c];
      if (nd < dist[v]) {
        dist[v] = nd; len[v] = len[u] + l; stairs[v] = stairs[u] + (c === 5 ? l : 0); prev[v] = u;
        push(nd, v);
      }
    }
  }
  return { src, dist, len, stairs, prev };
}

export const walkMinutes = (meters, stairs = 0) => Math.max(1, Math.round((meters + stairs * STEPS_EXTRA) / WALK_M_PER_MIN));

export function pathTo(T, dst) {
  if (!isFinite(T.len[dst])) return null;
  const p = [];
  for (let v = dst; v !== -1; v = T.prev[v]) p.push(v);
  return p.reverse();
}

function edgeClass(G, a, b) {
  const adj = G.adj[a];
  for (let k = 0; k < adj.length; k += 3) if (adj[k] === b) return adj[k + 2];
  return 4;
}

const COMPASS = ["צפונה", "לכיוון צפון מזרח", "מזרחה", "לכיוון דרום מזרח", "דרומה", "לכיוון דרום מערב", "מערבה", "לכיוון צפון מערב"];
const round10 = m => Math.max(10, Math.round(m / 10) * 10);

// Turn a node path into a short list of steps: [{text, from, to}] where from/to index the path.
// landmarks: [{id, x, y}] numbered campus buildings, used to say "ליד בניין 34".
export function directions(G, path, { landmarks = [], fromLabel = "", toLabel = "", skip = [] } = {}) {
  const P = path.map(i => [G.X[i], G.Y[i]]);
  const n = P.length;
  const cum = [0];
  for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  const total = cum[n - 1] || 0;
  if (n < 2 || total < 20) return [{ text: `${toLabel} קרוב מאוד, פחות מ-20 מטר.`, from: 0, to: n - 1 }];

  // point at distance d along the path
  const at = d => {
    d = Math.max(0, Math.min(total, d));
    let i = 1; while (i < n - 1 && cum[i] < d) i++;
    const t = (d - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
    return [P[i - 1][0] + (P[i][0] - P[i - 1][0]) * t, P[i - 1][1] + (P[i][1] - P[i - 1][1]) * t];
  };
  const heading = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
  const LOOK = 18, MIN_TURN = 40, MERGE = 26;
  const angle = (a1, a2) => { const d = (a2 - a1) * 180 / Math.PI; return ((d + 540) % 360) - 180; };  // + = left
  // indoor stretches: runs of passage edges, told as one step and never split by turns
  const indoor = path.slice(0, -1).map((v, i) => edgeClass(G, v, path[i + 1]) === INDOOR);
  const runs = [];
  for (let i = 0; i < n - 1; i++) {
    if (!indoor[i]) continue;
    if (runs.length && runs[runs.length - 1][1] === i) runs[runs.length - 1][1] = i + 1;
    else runs.push([i, i + 1]);
  }
  const cand = [];
  for (let i = 1; i < n - 1; i++) {
    if (cum[i] < 10 || total - cum[i] < 10 || indoor[i - 1] || indoor[i]) continue;
    const diff = angle(heading(at(cum[i] - LOOK), P[i]), heading(P[i], at(cum[i] + LOOK)));
    if (Math.abs(diff) >= MIN_TURN) cand.push({ i, diff });
  }
  // bends close together are one manoeuvre: measure the heading before the first and after the last.
  // A jog (left then right) nets out to "straight on" and is dropped.
  const turns = [];
  for (let k = 0; k < cand.length;) {
    let j = k;
    while (j + 1 < cand.length && cum[cand[j + 1].i] - cum[cand[j].i] < MERGE) j++;
    const a = cand[k].i, b = cand[j].i;
    const net = a === b ? cand[k].diff
      : angle(heading(at(cum[a] - LOOK), P[a]), heading(P[b], at(cum[b] + LOOK)));
    if (Math.abs(net) >= MIN_TURN) {
      const pick = cand.slice(k, j + 1).reduce((m, c) => Math.abs(c.diff) > Math.abs(m.diff) ? c : m);
      turns.push({ i: pick.i, diff: net });
    }
    k = j + 1;
  }

  const near = (pt, maxd) => {
    let best = null, bd = maxd;
    for (const L of landmarks) {
      if (skip.includes(String(L.id))) continue;
      const d = Math.hypot(L.x - pt[0], L.y - pt[1]);
      if (d < bd) { bd = d; best = L; }
    }
    return best;
  };
  const hasSteps = (a, b) => { let s = 0; for (let i = a; i < b; i++) if (edgeClass(G, path[i], path[i + 1]) === 5) s += cum[i + 1] - cum[i]; return s > 4; };

  const turnAt = new Map(turns.map(t => [t.i, t.diff]));
  const runAt = new Map(runs.map(r => [r[0], r[1]]));
  const runEnds = new Set(runs.map(r => r[1]));
  const cuts = [...new Set([0, ...turns.map(t => t.i), ...runs.flat(), n - 1])].sort((x, y) => x - y);
  const steps = [];
  const compassAt = i => {   // compass word for the first ~25 m after path index i, from north, clockwise
    const p2 = at(Math.min(cum[i] + 25, total));
    const h = Math.atan2(p2[0] - P[i][0], p2[1] - P[i][1]);
    return COMPASS[Math.round(((h * 180 / Math.PI + 360) % 360) / 45) % 8];
  };
  const comp = compassAt(0);
  for (let k = 0; k < cuts.length - 1; k++) {
    const a = cuts[k], b = cuts[k + 1], m = round10(cum[b] - cum[a]);
    const st = hasSteps(a, b) ? ", כולל מדרגות" : "";
    let text;
    if (runAt.get(a) === b) {
      const blds = [];
      for (let j = a; j <= b; j++) { const id = G.inside[path[j]]; if (id != null && blds[blds.length - 1] !== id) blds.push(id); }
      text = blds.length > 1
        ? `${a === 0 ? `מבניין ${blds[0]} עוברים` : `נכנסים לבניין ${blds[0]} ועוברים`} בפנים לבניין ${blds.slice(1).join(" ומשם לבניין ")}`
        : `עוברים דרך בניין ${blds[0] ?? ""}`;
    } else if (runEnds.has(a)) {
      const last = [...Array(a + 1).keys()].reverse().map(j => G.inside[path[j]]).find(id => id != null);
      text = `יוצאים מבניין ${last} והולכים ${compassAt(a)} ${m} מ'${st}`;
    } else if (k === 0) text = `יוצאים ${fromLabel ? "מ" + fromLabel + " " : ""}והולכים ${comp} ${m} מ'${st}`;
    else if (!turnAt.has(a)) text = `ממשיכים ${m} מ'${st}`;
    else {
      const d = turnAt.get(a), side = d > 0 ? "שמאלה" : "ימינה";
      const verb = Math.abs(d) < 60 ? `מטים קלות ${side}` : Math.abs(d) > 140 ? `פונים חדות ${side}` : `פונים ${side}`;
      const lm = near(P[a], 45);
      text = `${verb}${lm ? ` ליד בניין ${lm.id}` : ""} וממשיכים ${m} מ'${st}`;
    }
    steps.push({ text, from: a, to: b });
  }
  steps.push({ text: `מגיעים ${/^ה/.test(toLabel) ? "ל" + toLabel.slice(1) : "ל" + toLabel}`, from: n - 1, to: n - 1 });
  return steps;
}
