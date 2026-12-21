// Presence store: who is studying in which room right now.
// One active check-in per person: { room: "35|311", until: ms, at: ms, nick: "" }.
// Three backends, chosen at runtime:
//   1. Claude artifact db   (when the page runs as a claude.ai artifact)
//   2. Supabase             (when config.js sets SUPABASE_URL and SUPABASE_ANON_KEY)
//   3. Local                (this browser only; a demo fallback)
// Each backend exposes: kind, label, onChange(cb), checkIn(room, until, nick), checkOut(), mine()

const listeners = new Set();
let rows = [];          // all active check-ins [{id, room, until, nick}]
let myId = null;

function emit() {
  const now = Date.now();
  const live = rows.filter(r => r.until > now);
  listeners.forEach(cb => cb(live));
}
setInterval(emit, 60_000); // expire old check-ins without waiting for the server

function clean(d, id) {
  return {
    id,
    room: String(d.room || ""),
    until: Number(d.until) || 0,
    nick: String(d.nick || "").slice(0, 24),
  };
}

// ---------- 1. Claude artifact db ------------------------------------------
async function claudeStore() {
  if (!self.claude?.use) return null;
  const timeout = new Promise(r => setTimeout(() => r(null), 8000));
  const db = await Promise.race([self.claude.use("db"), timeout]);
  const user = db && await Promise.race([self.claude.use("user"), timeout]);
  if (!db || !user) return null;
  myId = await user.id();
  if (!myId) return null;
  db.collection("checkins").onSnapshot(snap => {
    rows = snap.docs.map(d => clean(d.data(), d.id));
    emit();
  }, () => {});
  const ref = db.doc("checkins/" + myId);
  return {
    kind: "claude",
    label: "שיתוף בין משתמשי Claude שנכנסו לדף",
    async checkIn(room, until, nick) { await ref.set({ room, until, at: Date.now(), nick: nick || "" }); },
    async checkOut() { await ref.delete(); },
  };
}

// ---------- 2. Supabase -----------------------------------------------------
// Table (see docs/architecture.md):
//   create table checkins (user_id uuid primary key default auth.uid(), room text not null,
//     until timestamptz not null, nick text default '', at timestamptz default now());
// RLS: everyone may select; a user may insert/update/delete only where user_id = auth.uid().
async function supabaseStore() {
  const cfg = self.OPENROOMS_CONFIG || {};
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY || !self.supabase?.createClient) return null;
  const sb = self.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  let { data: { session } } = await sb.auth.getSession();
  if (!session) ({ data: { session } } = await sb.auth.signInAnonymously());
  if (!session) return null;
  myId = session.user.id;
  const load = async () => {
    const { data } = await sb.from("checkins").select("user_id,room,until,nick").gt("until", new Date().toISOString());
    rows = (data || []).map(d => clean({ ...d, until: Date.parse(d.until) }, d.user_id));
    emit();
  };
  await load();
  sb.channel("checkins").on("postgres_changes", { event: "*", schema: "public", table: "checkins" }, load).subscribe();
  return {
    kind: "supabase",
    label: "משותף לכל הסטודנטים",
    async checkIn(room, until, nick) {
      await sb.from("checkins").upsert({ user_id: myId, room, until: new Date(until).toISOString(), nick: nick || "" });
      await load();
    },
    async checkOut() { await sb.from("checkins").delete().eq("user_id", myId); await load(); },
  };
}

// ---------- 3. Local (demo) ------------------------------------------------
function localStore() {
  const KEY = "openrooms.checkin";
  myId = "me";
  try { const d = JSON.parse(localStorage.getItem(KEY) || "null"); if (d) rows = [clean(d, myId)]; } catch {}
  queueMicrotask(emit);
  return {
    kind: "local",
    label: "נשמר רק בדפדפן הזה (מצב הדגמה)",
    async checkIn(room, until, nick) {
      rows = [clean({ room, until, nick }, myId)];
      try { localStorage.setItem(KEY, JSON.stringify(rows[0])); } catch {}
      emit();
    },
    async checkOut() {
      rows = [];
      try { localStorage.removeItem(KEY); } catch {}
      emit();
    },
  };
}

export async function openStore() {
  let s = null;
  try { s = await supabaseStore(); } catch (e) { console.warn("supabase store", e); }
  if (!s) try { s = await claudeStore(); } catch (e) { console.warn("claude store", e); }
  if (!s) s = localStore();
  return {
    ...s,
    onChange(cb) { listeners.add(cb); emit(); },
    mine() { const now = Date.now(); return rows.find(r => r.id === myId && r.until > now) || null; },
  };
}
