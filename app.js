/* Workout Lab: log workouts on your phone, synced through Supabase.
   Everything is saved on the phone first, then synced in the background,
   so it works with no signal and never hits a rate limit mid-workout. */
{
const CFG = window.WL_CONFIG;
const DAYS = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"], WK = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
const TYPES = [["Working","W"],["Warm-up","U"],["Drop set","D"],["Failure","F"]];
const GROUPS = ["Chest","Back","Shoulders","Biceps","Triceps","Quads","Hamstrings","Glutes","Calves","Core","Forearms","Full body"];
const EQUIP = ["Dumbbell","Bodyweight","Barbell","Machine","Cable","Kettlebell","EZ bar","Smith machine","Band"];
const $ = id => document.getElementById(id);
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const ls = { get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d } catch (e) { return d } },
             set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) {} } };
const p2 = n => String(n).padStart(2, "0");
const fmtKg = v => v == null || v === "" ? "" : (+v % 1 ? (+v).toFixed(1).replace(/\.0$/, "") : String(+v));
const mmss = s => `${Math.floor(s / 60)}:${p2(Math.max(0, s % 60))}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- local store ---------- */
let DB = ls.get("wl2.db", { exercise: {}, plan: {}, session: {}, set: {}, setting: {} });
let dirty = ls.get("wl2.dirty", {});
let seq = ls.get("wl2.seq", 0);
let code = ls.get("wl2.code", "");
const saveDB = () => { ls.set("wl2.db", DB); ls.set("wl2.dirty", dirty) };
function put(kind, id, data, del) {
  DB[kind][id] = { data, u: new Date().toISOString(), del: !!del };
  dirty[kind + "/" + id] = 1; saveDB(); schedSync();
}
const rows = kind => Object.entries(DB[kind]).filter(([, r]) => !r.del).map(([id, r]) => ({ id, ...r.data }));
const ex = id => { const r = DB.exercise[id]; return r ? { id, ...r.data } : null };

/* ---------- sync with Supabase ---------- */
let syncing = false, syncState = "idle", syncTimer = null, lastErr = "";
function schedSync(ms = 1200) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms) }
async function rpc(fn, body) {
  const r = await fetch(`${CFG.supabaseUrl}/rest/v1/rpc/${fn}`, { method: "POST",
    headers: { apikey: CFG.supabaseKey, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn} ${r.status}: ${(await r.text()).slice(0, 160)}`);
  return r.json();
}
async function sync() {
  if (!code || syncing) return;
  syncing = true; syncState = "saving"; renderSync();
  let changed = false;
  try {
    const keys = Object.keys(dirty);
    for (let i = 0; i < keys.length; i += 500) {
      const chunk = keys.slice(i, i + 500);
      const snap = chunk.map(k => { const [kind, id] = k.split("/"); const r = DB[kind][id]; return r && { kind, id, data: r.data, deleted: r.del, updated_at: r.u } }).filter(Boolean);
      await rpc("wk_push", { p_space: code, p_rows: snap });
      for (const s of snap) { const r = DB[s.kind][s.id]; if (r && r.u === s.updated_at) delete dirty[s.kind + "/" + s.id] }
    }
    for (;;) {
      const got = await rpc("wk_pull", { p_space: code, p_after: seq });
      for (const r of got) {
        const k = r.kind + "/" + r.id, loc = DB[r.kind] && DB[r.kind][r.id];
        if (!DB[r.kind]) continue;
        seq = Math.max(seq, r.seq);
        if (dirty[k] && loc && loc.u >= r.updated_at) continue;
        if (loc && loc.u === r.updated_at) continue;
        DB[r.kind][r.id] = { data: r.data, u: r.updated_at, del: r.deleted }; delete dirty[k]; changed = true;
      }
      if (got.length < 2000) break;
    }
    ls.set("wl2.seq", seq); saveDB();
    syncState = Object.keys(dirty).length ? "saving" : "ok"; lastErr = "";
    notionKick();
  } catch (e) {
    syncState = navigator.onLine === false ? "offline" : "error"; lastErr = String(e.message || e);
  }
  syncing = false;
  if (Object.keys(dirty).length && syncState === "ok") schedSync(500);
  if (changed && !editing()) render(); else renderSync();
}
const editing = () => { const a = document.activeElement; return a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA") };
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync() });
window.addEventListener("online", () => sync());
setInterval(() => { if (!document.hidden) sync() }, 60000);

/* Notion copy: a small server function copies finished workouts to Notion and brings plan
   changes back. It stays quiet until a Notion key is set up. */
let notionBusy = false;
async function notionKick(force) {
  if (notionBusy || !code) return;
  const pending = rows("session").some(s => s.status === "done" && s.notionPending);
  const refreshDue = Date.now() - ls.get("wl2.notionAt", 0) > 6 * 3600e3;
  if (!force && !pending && !refreshDue) return;
  notionBusy = true;
  try {
    const r = await fetch(`${CFG.supabaseUrl}/functions/v1/wk-notion`, { method: "POST",
      headers: { apikey: CFG.supabaseKey, "Content-Type": "application/json" }, body: JSON.stringify({ space: code }) });
    const j = await r.json().catch(() => ({}));
    ls.set("wl2.notionAt", Date.now()); ls.set("wl2.notion", j.ok ? "on" : (j.reason || "off"));
    if (j.ok && (j.copied || j.refreshed)) { notionBusy = false; schedSync(300); return }
  } catch (e) {}
  notionBusy = false;
}

/* ---------- plan ---------- */
let MODE = ls.get("wl2.mode", "short"), pickRoutine = null;
const PLAN = () => rows("plan").filter(x => x.active).sort((a, b) => a.order - b.order);
const routines = () => [...new Set(PLAN().filter(x => x.day).sort((a, b) => WK.indexOf(a.day) - WK.indexOf(b.day)).map(x => x.routine))];
const addons = () => [...new Set(PLAN().filter(x => !x.day).map(x => x.routine))].filter(r => !routines().includes(r));
const allRoutines = () => routines().concat(addons());
const todayRoutine = () => { const d = DAYS[new Date().getDay()]; const sl = PLAN().find(x => x.day === d); return sl ? sl.routine : null };
const isLower = r => /lower|leg/i.test(r || "");
function slotsFor(r, mode, extras) {
  return PLAN().filter(x => x.routine === r && (mode === "full" || x.tier === "Core" || (extras && x.tier === "Extra")))
    .map(x => mode === "full" ? x : { ...x, sets: x.ssets || x.sets });
}
const totalSets = sl => sl.reduce((a, x) => a + x.sets, 0);
const dbStep = () => +ls.get("wl2.dbstep", 2.5) || 2.5;

/* ---------- history lookups (all local, no network) ---------- */
function lastTime(exId, notSession) {
  const sets = rows("set").filter(s => s.exercise === exId && s.session !== notSession);
  if (!sets.length) return [];
  const sesStart = id => { const s = DB.session[id]; return s ? s.data.start || "" : "" };
  sets.sort((a, b) => (sesStart(b.session) + b.logged).localeCompare(sesStart(a.session) + a.logged));
  const first = sets[0].session;
  return sets.filter(s => s.session === first).sort((a, b) => a.n - b.n);
}
function suggest(it, cur) {
  const P = it.plan, last = lastTime(it.exId, cur);
  if (!P || !last.length) return null;
  const e = ex(it.exId) || {}, track = e.track || "Weight and reps";
  const work = last.filter(x => x.type !== "Warm-up"); if (!work.length) return null;
  if (track === "Time") { const best = Math.max(...work.map(x => +x.sec || 0)); const hit = work.every(x => (+x.sec || 0) >= P.max);
    return { sec: hit ? P.max : Math.min(P.max, best + 5), why: hit ? `You held ${P.max}s on every set. Keep it, or make it harder.` : `Aim for ${Math.min(P.max, best + 5)}s.` } }
  const kg = Math.max(...work.map(x => +x.kg || 0)), top = work.filter(x => (+x.kg || 0) === kg);
  const hit = top.length >= Math.min(P.sets, work.length) && top.every(x => (+x.reps || 0) >= P.max);
  if (track === "Bodyweight reps" && !kg) return hit ? { reps: P.max, why: `You hit ${P.max} reps on every set. Time to add weight or a harder version.` }
    : { reps: Math.min(P.max, Math.max(...work.map(x => +x.reps || 0))), why: "Same again, try for one more rep per set." };
  if (hit) { const db = /dumbbell/i.test(e.equip || ""), inc = db ? dbStep() : (P.lower ? 5 : 2.5);
    return { kg: kg + inc, reps: P.min, why: db ? `You hit ${P.max} on every set last time, so go up one dumbbell setting (${fmtKg(kg + inc)} kg) and build back up from ${P.min}.` : `You hit ${P.max} on every set last time, so go up to ${fmtKg(kg + inc)} kg and build back up from ${P.min}.` } }
  return { kg, why: `Stay at ${fmtKg(kg)} kg and beat last time's reps (top of range is ${P.max}).` };
}

/* ---------- the active workout ---------- */
const active = () => { const a = rows("session").filter(s => s.status === "active").sort((a, b) => b.start.localeCompare(a.start)); return a[0] || null };
let resumedNote = "";
function saveActive(s) { const { id, ...data } = s; put("session", id, data) }
function newSet(it, sid) {
  const prev = it.sets[it.sets.length - 1], last = lastTime(it.exId, sid)[it.sets.length], src = prev || last || {};
  return { k: uid(), n: it.sets.length + 1, type: prev ? (prev.type === "Warm-up" ? "Working" : prev.type) : (last?.type || "Working"),
    kg: src.kg ?? "", reps: src.reps ?? "", sec: src.sec ?? "", rpe: "", done: false, auto: !prev };
}
function prefill(it, sid) {
  const sg = suggest(it, sid), last = lastTime(it.exId, sid), e = ex(it.exId) || {};
  it.sets.forEach((st, j) => { if (st.done || !st.auto) return; const l = last.filter(x => x.type !== "Warm-up")[j] || last[j];
    if (sg) { st.kg = sg.kg ?? (l ? l.kg : "") ?? ""; st.reps = sg.reps ?? (l ? l.reps : it.plan.min) ?? ""; st.sec = sg.sec ?? (l ? l.sec : "") ?? "" }
    else if (l) { st.kg = l.kg ?? ""; st.reps = l.reps ?? ""; st.sec = l.sec ?? "" }
    else if (it.plan) { if (e.track === "Time") st.sec = it.plan.min; else st.reps = it.plan.min } });
}
function planItem(sl) { return { exId: sl.ex, plan: { sets: sl.sets, min: sl.min, max: sl.max, rest: sl.rest, rir: sl.rir, pair: sl.pair, notes: sl.notes, lower: isLower(sl.routine) }, sets: [] } }
function planSets(it, sid) { const n = it.plan ? it.plan.sets : 1; while (it.sets.length < n) { const st = newSet(it, sid); st.auto = true; it.sets.push(st) } }
function startSession(name, routine) {
  const id = uid(), type = routine && addons().includes(routine) ? "Mobility" : "Strength";
  const s = { id, name, routine: routine || null, mode: MODE, type, start: new Date().toISOString(), status: "active", items: [] };
  if (routine) { s.items = slotsFor(routine, MODE, false).map(planItem); s.items.forEach(it => { planSets(it, id); prefill(it, id) }) }
  resumedNote = ""; saveActive(s); render(); if (!routine) openPicker();
}
function addExtras(s) {
  s.extras = true;
  for (const sl of slotsFor(s.routine, "short", true).filter(x => x.tier === "Extra" && !s.items.some(i => i.exId === x.ex))) {
    const it = planItem(sl); planSets(it, s.id); prefill(it, s.id); s.items.push(it) }
  saveActive(s); render();
}
function addExercise(s, e) { const it = { exId: e.id, sets: [] }; it.sets.push(newSet(it, s.id)); s.items.push(it); saveActive(s); render() }
function logSet(s, it, st) {
  const p = { session: s.id, exercise: it.exId, n: st.n, type: st.type, kg: st.kg === "" ? null : +st.kg, reps: st.reps === "" ? null : +st.reps,
    sec: st.sec === "" ? null : +st.sec, rpe: st.rpe === "" ? null : +st.rpe, logged: st.logged || new Date().toISOString() };
  st.logged = p.logged; put("set", st.k, p);
}

/* ---------- rendering ---------- */
function renderSync() {
  const el = $("sync"); if (!el) return;
  const n = Object.keys(dirty).length;
  const t = !code ? ["p", "Not syncing yet"] : syncState === "offline" ? ["p", "No signal: saved on this phone, will sync later"]
    : syncState === "error" ? ["e", "Couldn't sync, will keep trying"] : n || syncState === "saving" ? ["p", "Syncing…"] : ["", "All saved"];
  el.innerHTML = `<span class="dot ${t[0]}"></span>${esc(t[1])}`;
  if (syncState === "error" && lastErr) el.title = lastErr;
}
function render() {
  if (view === "hist") return renderHist();
  const m = $("main"); const s = active();
  $("title").textContent = s ? s.name : "Workout Lab";
  if (!code) return renderSetup();
  if (!s) { m.innerHTML = startHTML() + `<div class="sync" id="sync"></div>`; renderSync(); return }
  let h = `<div class="sync" id="sync"></div>`;
  if (resumedNote) h += `<div class="banner" style="border-color:var(--line)">${esc(resumedNote)}</div>`;
  s.items.forEach((it, i) => {
    const e = ex(it.exId) || { name: "Exercise", track: "Weight and reps" }, tr = e.track || "Weight and reps", last = lastTime(it.exId, s.id), P = it.plan;
    const lastTxt = !last.length ? "First time logging this one." : "Last time: " + last.map(x => `<b>${tr === "Time" ? esc(x.sec ?? "–") + "s" : (tr === "Bodyweight reps" && !x.kg ? "BW" : esc(fmtKg(x.kg))) + "×" + esc(x.reps ?? "–")}</b>`).join(", ");
    const c1 = tr === "Bodyweight reps" ? "+kg" : "kg", c2 = tr === "Time" ? "sec" : "reps", sg = suggest(it, s.id);
    h += `<section class="card" data-i="${i}"><div class="ch">${P && P.pair ? `<span class="pp">${esc(P.pair)}</span>` : ""}<h2>${esc(e.name)}</h2><button class="x" data-act="rmEx" aria-label="Remove exercise">⋯</button></div>
    <div class="meta">${esc([e.group, e.equip].filter(Boolean).join(" · "))}</div>
    ${P ? `<p class="tgt">Target <b>${P.sets} × ${P.min === P.max ? P.min : P.min + "–" + P.max}${tr === "Time" ? "s" : ""}</b> · ${P.rir != null && P.rir !== "" ? "RIR " + esc(P.rir) + " · " : ""}rest ${P.rest}s${pairNote(s, it)}</p>${P.notes ? `<p class="meta" style="margin:2px 0">${esc(P.notes)}</p>` : ""}` : ""}
    <p class="last">${lastTxt}</p>${sg ? `<p class="sug">${esc(sg.why)}</p>` : ""}
    <div class="rhead"><span style="text-align:center">Set</span><span>Type</span><span style="text-align:center">${c1}</span><span style="text-align:center">${c2}</span><span style="text-align:center">RPE</span><span></span><span></span></div>
    ${it.sets.map(st => { const ty = TYPES.find(t => t[0] === st.type) || TYPES[0]; const pend = dirty["set/" + st.k];
      return `<div class="row${st.done ? " d" : ""}" data-k="${st.k}"><span class="n">${st.n}${st.done ? `<span class="dot${pend ? " p" : ""}"></span>` : ""}</span>
      <button class="ty ${ty[1]}" data-act="type" aria-label="Set type ${esc(ty[0])}">${ty[1]}</button>
      <input inputmode="decimal" data-f="kg" value="${esc(st.kg)}" placeholder="${tr === "Bodyweight reps" ? "BW" : "0"}" aria-label="${c1}">
      <input inputmode="numeric" data-f="${tr === "Time" ? "sec" : "reps"}" value="${esc(tr === "Time" ? st.sec : st.reps)}" placeholder="0" aria-label="${c2}">
      <input inputmode="decimal" data-f="rpe" value="${esc(st.rpe)}" placeholder="–" aria-label="RPE">
      <button class="ck" data-act="done" aria-label="${st.done ? "Logged" : "Log set"}">✓</button>
      <button class="x" data-act="rmSet" aria-label="Remove set">×</button></div>` }).join("")}
    <button class="addset" data-act="addSet">+ Add set</button></section>`;
  });
  const extraLeft = s.routine && (s.mode || "short") === "short" && !s.extras ? PLAN().filter(x => x.routine === s.routine && x.tier === "Extra" && !s.items.some(i => i.exId === x.ex)) : [];
  if (extraLeft.length) h += `<button class="btn ghost wide" id="addExtras" style="margin:6px 0 0">+ Add extras (${extraLeft.map(x => esc((ex(x.ex) || {}).name || x.slot)).join(", ")})</button>`;
  h += `<button class="btn ghost wide" id="addEx" style="margin:6px 0 12px">+ Add exercise</button>
  <button class="btn red wide" id="finish">Finish workout</button>
  <p class="meta" style="text-align:center">Type: W working · U warm-up · D drop set · F failure. Tap to change.</p>`;
  m.innerHTML = h; renderSync();
}
function pairNote(s, it) {
  const P = it.plan; if (!P || !/^[A-Z]\d$/.test(P.pair)) return "";
  const mates = s.items.filter(o => o !== it && o.plan && /^[A-Z]\d$/.test(o.plan.pair) && o.plan.pair[0] === P.pair[0]).map(o => o.plan.pair + " " + ((ex(o.exId) || {}).name || ""));
  return mates.length ? ` · superset with ${esc(mates.join(", "))}` : "";
}
function startHTML() {
  const plates = `<div class="plates" aria-hidden="true"><i class="bar"></i><i class="r" style="width:22px;height:110px"></i><i style="width:16px;height:96px"></i><i style="width:12px;height:70px"></i><i style="width:10px;height:50px"></i><i class="bar" style="flex:.35"></i></div>`;
  let h = `<section class="hero">${plates}`;
  if (!PLAN().length) h += `<h2 class="big">Ready to lift?</h2><p>Start a session, add exercises and tick off each set.</p>`;
  else {
    const today = todayRoutine(), r = (pickRoutine && routines().includes(pickRoutine) ? pickRoutine : null) || today || routines()[0];
    const slots = slotsFor(r, MODE, false), nExtra = MODE === "short" ? PLAN().filter(x => x.routine === r && x.tier === "Extra").length : 0;
    h += `<h2 class="big">${today ? esc(today) + " today" : "Rest day today"}</h2><p>${today ? "Your plan for today is below. Tap another to swap." : "Nothing on the plan today. You can still pick a session."}</p>
    <div class="chips">${routines().map(x => `<button data-rt="${esc(x)}" aria-pressed="${x === r}">${esc(x)}${x === today ? " · today" : ""}</button>`).join("")}</div>
    <div class="chips" role="group" aria-label="Session length"><button data-mode="short" aria-pressed="${MODE === "short"}">Short</button><button data-mode="full" aria-pressed="${MODE === "full"}">Full</button></div>
    <p class="meta" style="margin:0">${totalSets(slots)} sets${MODE === "short" ? " · the short version" + (nExtra ? `, with ${nExtra} extra exercise${nExtra > 1 ? "s" : ""} you can add during the session` : "") : " · the full version"}</p>
    <ol class="plan">${slots.map(sl => { const e = ex(sl.ex); return `<li><span class="pp">${esc(sl.pair)}</span><span>${esc(e ? e.name : sl.slot)}</span><span class="meta">${sl.sets}×${sl.min === sl.max ? sl.min : sl.min + "–" + sl.max}${e && e.track === "Time" ? "s" : ""}</span></li>` }).join("")}</ol>
    ${/^Lower/.test(r) && addons().includes("Handstand") ? `<button class="btn ghost wide" data-addon="Handstand" style="margin:6px 0">Handstand first (${slotsFor("Handstand", MODE, false).length} exercises, before you lift)</button>` : ""}
    <button class="btn red wide" id="startPlan" data-r="${esc(r)}">Start ${esc(r)}</button>`;
    const A = addons();
    if (A.length) h += `<h3 style="font:800 22px/1.1 'Barlow Condensed';margin:26px 0 2px">Add-on sessions</h3><p class="meta" style="margin:0 0 8px">Short extras you can do on any day, before or after your main session. Each one is logged as its own session.</p>
    ${A.map(a => { const sl = slotsFor(a, MODE, false); return `<button class="btn ghost wide" data-addon="${esc(a)}" style="margin:6px 0;display:flex;justify-content:space-between;align-items:center"><span>${esc(a)}</span><span class="meta">${sl.length} exercise${sl.length === 1 ? "" : "s"} · ${totalSets(sl)} sets</span></button>` }).join("")}`;
  }
  h += `<details style="margin-top:14px"${PLAN().length ? "" : " open"}><summary class="meta" style="cursor:pointer;min-height:44px;display:flex;align-items:center">Start a workout without the plan</summary>
  <label class="field"><span>Session name</span><input id="sName" value="${esc(DAYS[new Date().getDay()].replace(/^(\w+)$/, m => ({Sun:"Sunday",Mon:"Monday",Tue:"Tuesday",Wed:"Wednesday",Thu:"Thursday",Fri:"Friday",Sat:"Saturday"})[m]) + " workout")}" autocomplete="off"></label>
  <button class="btn ${PLAN().length ? "ghost" : "red"} wide" id="start">Start empty workout</button></details>
  <button class="btn ghost" id="settings" style="margin-top:18px">Settings</button></section>`;
  return h;
}
function renderSetup() {
  $("main").innerHTML = `<section class="hero syncbox"><h2 class="big">Connect your log</h2>
  <p>Paste your private sync code. It links this phone to your workout history. Keep it to yourself: anyone with the code can see your log.</p>
  <label class="field"><span>Sync code</span><input id="codeIn" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
  <button class="btn red wide" id="codeGo">Connect</button></section>`;
}
let view = "log";
function renderHist() {
  const m = $("main"); $("title").textContent = "History";
  const ses = rows("session").filter(s => s.status === "done").sort((a, b) => b.start.localeCompare(a.start));
  const sets = rows("set");
  if (!ses.length) { m.innerHTML = `<p class="empty">No workouts yet. Your first one will show up here.</p>`; return }
  m.innerHTML = `<ul class="hist">${ses.map(s => {
    const ss = sets.filter(x => x.session === s.id), vol = ss.reduce((a, x) => a + (+x.kg || 0) * (+x.reps || 0), 0);
    const d = new Date(s.start), when = d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
    const byEx = {}; for (const x of ss.sort((a, b) => a.n - b.n)) (byEx[x.exercise] = byEx[x.exercise] || []).push(x);
    const detail = Object.entries(byEx).map(([eid, xs]) => `<div class="meta"><b style="color:var(--ink)">${esc((ex(eid) || {}).name || "Exercise")}</b> ${xs.map(x => x.sec ? esc(x.sec) + "s" : (x.kg ? esc(fmtKg(x.kg)) : "BW") + "×" + esc(x.reps ?? "–")).join(", ")}</div>`).join("");
    return `<li><details><summary style="list-style:none;cursor:pointer;display:grid;grid-template-columns:1fr auto;gap:2px 10px"><span style="font-weight:600">${esc(s.name)}</span><span class="v">${vol ? esc(fmtKg(Math.round(vol))) + " kg" : ""}</span><span class="meta">${esc(when)} · ${ss.length} sets${s.duration ? " · " + esc(s.duration) + " min" : ""}${s.type && s.type !== "Strength" ? " · " + esc(s.type) : ""}</span></summary>
    <div style="padding-top:8px">${detail || `<div class="meta">${esc(s.notes || "No sets logged.")}</div>`}${s.notes && detail ? `<p class="meta">${esc(s.notes)}</p>` : ""}</div></details></li>` }).join("")}</ul><div class="sync" id="sync"></div>`;
  renderSync();
}

/* ---------- events ---------- */
document.addEventListener("click", async ev => {
  const b = ev.target.closest("button"); if (!b) return;
  if (b.id === "codeGo") { const v = $("codeIn").value.trim(); if (v.length < 20) { $("codeIn").focus(); return } setCode(v); return }
  if (b.id === "tLog" || b.id === "tHist") { view = b.id === "tLog" ? "log" : "hist"; $("tLog").setAttribute("aria-pressed", view === "log"); $("tHist").setAttribute("aria-pressed", view === "hist"); render(); return }
  if (b.dataset.r != null && b.closest(".rest")) { const d = +b.dataset.r; if (d === 0) stopRest(); else { restEnd += d * 1000; restDur = Math.max(15, restDur + d) } return }
  if (b.dataset.rt != null) { pickRoutine = b.dataset.rt; render(); return }
  if (b.dataset.mode) { MODE = b.dataset.mode; ls.set("wl2.mode", MODE); render(); return }
  if (b.dataset.addon) { startSession(b.dataset.addon, b.dataset.addon); return }
  if (b.id === "startPlan") { startSession(b.dataset.r, b.dataset.r); return }
  if (b.id === "start") { startSession(($("sName").value || "Workout").trim(), null); return }
  if (b.id === "settings") { openSettings(); return }
  const s = active(); if (!s) return;
  if (b.id === "addEx") { openPicker(); return }
  if (b.id === "addExtras") { addExtras(s); return }
  if (b.id === "finish") { openFinish(s); return }
  const act = b.dataset.act; if (!act) return;
  const card = b.closest(".card"), it = card && s.items[+card.dataset.i]; if (!it) return;
  const row = b.closest(".row"), st = row && it.sets.find(x => x.k === row.dataset.k);
  const tr = (ex(it.exId) || {}).track;
  if (act === "addSet") { const n = newSet(it, s.id); n.auto = false; it.sets.push(n); saveActive(s); render() }
  else if (act === "type") { const i = TYPES.findIndex(t => t[0] === st.type); st.type = TYPES[(i + 1) % 4][0]; if (st.done) logSet(s, it, st); saveActive(s); render() }
  else if (act === "done") {
    if (st.done) return;
    const bad = tr === "Time" ? !(+st.sec > 0) : !(+st.reps > 0);
    if (bad) { row.querySelector(`[data-f=${tr === "Time" ? "sec" : "reps"}]`).focus(); return }
    st.done = true; st.auto = false; logSet(s, it, st); saveActive(s); render(); startRest(restFor(s, it));
  }
  else if (act === "rmSet") {
    if (st.done && !(await confirmBox(`Remove set ${st.n} of ${(ex(it.exId) || {}).name}?`))) return;
    if (st.done) put("set", st.k, {}, true);
    it.sets = it.sets.filter(x => x !== st); it.sets.forEach((x, j) => { if (x.n !== j + 1) { x.n = j + 1; if (x.done) logSet(s, it, x) } });
    saveActive(s); render();
  }
  else if (act === "rmEx") {
    if (it.sets.some(x => x.done) && !(await confirmBox(`Remove ${(ex(it.exId) || {}).name} and its logged sets?`))) return;
    for (const x of it.sets) if (x.done) put("set", x.k, {}, true);
    s.items.splice(+card.dataset.i, 1); saveActive(s); render();
  }
});
document.addEventListener("change", ev => {
  const inp = ev.target;
  if (inp.id === "dbStep") { const v = +inp.value.replace(",", "."); if (v > 0) ls.set("wl2.dbstep", v); return }
  if (!inp.dataset || !inp.dataset.f) return;
  const row = inp.closest(".row"), card = inp.closest(".card"), s = active(); if (!row || !card || !s) return;
  const it = s.items[+card.dataset.i], st = it.sets.find(x => x.k === row.dataset.k);
  st[inp.dataset.f] = inp.value.replace(",", ".").trim(); st.auto = false;
  if (st.done) logSet(s, it, st); saveActive(s);
});

/* ---------- sheets ---------- */
function sheet(html) { $("sheetIn").innerHTML = html; $("sheet").classList.add("on") }
function closeSheet() { $("sheet").classList.remove("on") }
$("sheet").addEventListener("click", e => { if (e.target.id === "sheet") closeSheet() });
function confirmBox(msg) { return new Promise(res => { sheet(`<p style="margin:6px 0 16px">${esc(msg)}</p><div class="two"><button class="btn ghost" id="cNo">Cancel</button><button class="btn red" id="cYes">Remove</button></div>`);
  $("cNo").onclick = () => { closeSheet(); res(false) }; $("cYes").onclick = () => { closeSheet(); res(true) } }) }
let pick = { q: "", g: "" };
function openPicker() {
  pick = { q: "", g: "" };
  sheet(`<div class="ch"><h2>Add exercise</h2><button class="x" id="pClose" aria-label="Close">×</button></div>
  <input id="pQ" placeholder="Search exercises" autocomplete="off"><div class="chips" id="pG">${["All", ...GROUPS].map(g => `<button data-g="${g === "All" ? "" : esc(g)}" aria-pressed="${g === "All"}">${esc(g)}</button>`).join("")}</div>
  <div class="list" id="pL"></div>`);
  $("pClose").onclick = closeSheet; $("pQ").oninput = e => { pick.q = e.target.value.toLowerCase(); fillPicker() };
  $("pG").onclick = e => { const b = e.target.closest("button"); if (!b) return; pick.g = b.dataset.g; for (const x of $("pG").children) x.setAttribute("aria-pressed", x === b); fillPicker() };
  fillPicker();
}
function fillPicker() {
  const L = rows("exercise").filter(e => (!pick.g || e.group === pick.g) && (!pick.q || e.name.toLowerCase().includes(pick.q))).sort((a, b) => a.name.localeCompare(b.name));
  $("pL").innerHTML = (L.length ? L.map((e, i) => `<button data-x="${i}"><span>${esc(e.name)}</span><small>${esc(e.group)} · ${esc(e.equip)}</small></button>`).join("") : `<p class="empty">No match.</p>`)
    + `<button id="pNew"><span>+ New exercise${pick.q ? ": " + esc(pick.q) : ""}</span><small>adds it to your library</small></button>`;
  $("pL").onclick = e => { const b = e.target.closest("button"); if (!b) return; if (b.id === "pNew") { openNewEx(); return } closeSheet(); const s = active(); if (s) addExercise(s, L[+b.dataset.x]) };
}
function openNewEx() {
  const q = $("pQ").value;
  sheet(`<div class="ch"><h2>New exercise</h2><button class="x" id="nClose" aria-label="Close">×</button></div>
  <label class="field"><span>Name</span><input id="nN" value="${esc(q)}"></label>
  <div class="two"><label class="field"><span>Muscle group</span><select id="nG">${GROUPS.map(g => `<option>${g}</option>`).join("")}</select></label>
  <label class="field"><span>Equipment</span><select id="nE">${EQUIP.map(g => `<option>${g}</option>`).join("")}</select></label></div>
  <label class="field"><span>Track</span><select id="nT"><option>Weight and reps</option><option>Bodyweight reps</option><option>Time</option></select></label>
  <button class="btn red wide" id="nSave">Add exercise</button>`);
  $("nClose").onclick = closeSheet;
  $("nSave").onclick = () => { const name = $("nN").value.trim(); if (!name) { $("nN").focus(); return }
    const id = uid(), d = { name, group: $("nG").value, secondary: [], equip: $("nE").value, track: $("nT").value };
    put("exercise", id, d); closeSheet(); const s = active(); if (s) addExercise(s, { id, ...d }) };
}
function openFinish(s) {
  const min = Math.max(1, Math.round((Date.now() - new Date(s.start)) / 60000));
  const done = s.items.reduce((a, it) => a + it.sets.filter(x => x.done).length, 0);
  const vol = s.items.reduce((a, it) => a + it.sets.filter(x => x.done).reduce((b, x) => b + (+x.kg || 0) * (+x.reps || 0), 0), 0);
  sheet(`<div class="ch"><h2>Finish workout</h2><button class="x" id="fClose" aria-label="Close">×</button></div>
  <div class="two" style="margin:8px 0"><div><div class="big" style="font-size:40px">${done}</div><div class="meta">sets logged</div></div><div><div class="big" style="font-size:40px">${esc(fmtKg(Math.round(vol)))}</div><div class="meta">kg volume</div></div></div>
  <label class="field"><span>Session name</span><input id="fN" value="${esc(s.name)}"></label>
  <div class="two"><label class="field"><span>Duration (min)</span><input id="fM" inputmode="numeric" value="${min}"></label><label class="field"><span>Bodyweight (kg)</span><input id="fB" inputmode="decimal" placeholder="optional" value="${esc(ls.get("wl2.bw", ""))}"></label></div>
  <label class="field"><span>Notes</span><textarea id="fT" rows="3" placeholder="How did it feel?"></textarea></label>
  <button class="btn red wide" id="fGo">${done ? "Save and finish" : "End without saving sets"}</button>`);
  $("fClose").onclick = closeSheet;
  $("fGo").onclick = () => {
    const bw = $("fB").value.replace(",", ".").trim(); if (bw) ls.set("wl2.bw", bw);
    const { id, items, ...rest } = s;
    if (!done) { put("session", id, { ...rest, status: "discarded" }, true) }
    else put("session", id, { ...rest, name: $("fN").value.trim() || s.name, status: "done", end: new Date().toISOString(), duration: +$("fM").value || min,
      bw: bw ? +bw : null, notes: $("fT").value.trim(), notionPending: true });
    closeSheet(); stopRest(); resumedNote = ""; sync();
    $("main").innerHTML = `<section class="hero"><h2 class="big">${done ? "Workout saved." : "Workout ended."}</h2><p>${done ? "It's in your history" + (ls.get("wl2.notion", "") === "on" ? " and will be copied to Notion." : ".") : "Nothing was saved."}</p><button class="btn red" id="again">Done</button></section>`;
    $("again").onclick = () => render(); $("title").textContent = "Workout Lab";
  };
}
function openSettings() {
  const n = ls.get("wl2.notion", "");
  sheet(`<div class="ch"><h2>Settings</h2><button class="x" id="sClose" aria-label="Close">×</button></div>
  <label class="field" style="max-width:240px"><span>Dumbbell weight step (kg)</span><input id="dbStep" inputmode="decimal" value="${esc(dbStep())}"></label>
  <p class="meta">Notion copy: ${n === "on" ? "on. Finished workouts are copied to Notion, and plan changes come back from it." : "off until a Notion key is set up. Everything is still saved and synced."}</p>
  <button class="btn ghost wide" id="nNow" style="margin:6px 0">Check Notion for plan changes now</button>
  <p class="meta" style="margin-top:16px">Sync code (keep it private): <code>${esc(code.slice(0, 4))}…${esc(code.slice(-4))}</code></p>
  <button class="btn ghost wide" id="codeShow">Show the full code</button>
  <button class="btn ghost wide" id="codeOut" style="margin-top:6px">Disconnect this phone</button>`);
  $("sClose").onclick = closeSheet;
  $("nNow").onclick = async () => { $("nNow").textContent = "Checking…"; await notionKick(true); await sync(); $("nNow").textContent = ls.get("wl2.notion", "") === "on" ? "Done" : "Notion isn't set up yet" };
  $("codeShow").onclick = () => { $("codeShow").textContent = code };
  $("codeOut").onclick = async () => { if (Object.keys(dirty).length) { await sync(); if (Object.keys(dirty).length) { $("codeOut").textContent = "Some changes haven't synced yet. Try again with signal."; return } }
    for (const k of Object.keys(localStorage)) if (k.startsWith("wl2.")) localStorage.removeItem(k); location.reload() };
}
function setCode(v) {
  code = v; ls.set("wl2.code", code); seq = 0; ls.set("wl2.seq", 0);
  $("main").innerHTML = `<p class="meta" style="padding:30px 0">Loading your log…</p>`; sync().then(render);
}

/* ---------- rest timer ---------- */
let restTick = null, restEnd = 0, restDur = 90;
function restFor(s, it) {
  const P = it.plan; if (!P) return 90;
  if (/^[A-Z]\d$/.test(P.pair)) { const mates = s.items.filter(o => o.plan && /^[A-Z]\d$/.test(o.plan.pair) && o.plan.pair[0] === P.pair[0]).map(o => o.plan.pair).sort(); if (P.pair !== mates[mates.length - 1]) return 15 }
  return P.rest || 0;
}
function startRest(sec) { if (!sec) return; restDur = sec; restEnd = Date.now() + sec * 1000; $("rest").classList.add("on"); clearInterval(restTick); restTick = setInterval(tickRest, 250); tickRest() }
function stopRest() { clearInterval(restTick); $("rest").classList.remove("on") }
function tickRest() {
  const left = Math.ceil((restEnd - Date.now()) / 1000);
  $("restT").textContent = mmss(Math.max(0, left)); $("restFill").style.width = Math.max(0, Math.min(100, 100 * left / restDur)) + "%";
  if (left <= 0) { stopRest(); try { navigator.vibrate && navigator.vibrate([200, 100, 200]) } catch (e) {} }
}
setInterval(() => { const s = active(); if (s) { const t = Math.floor((Date.now() - new Date(s.start)) / 1000); $("clock").textContent = (t >= 3600 ? Math.floor(t / 3600) + ":" : "") + p2(Math.floor(t / 60) % 60) + ":" + p2(t % 60) } else $("clock").textContent = "" }, 1000);

/* ---------- boot ---------- */
{
  const m = location.hash.match(/^#sync=([\w-]{20,})$/);
  if (m) { history.replaceState(null, "", location.pathname); code = m[1]; ls.set("wl2.code", code) }
}
{ const s = active(); if (s && s.items.some(it => it.sets.some(x => x.done))) resumedNote = "Continuing your unfinished workout. Press Finish when you're done." }
render();
sync().then(() => { const s = active(); if (s && !resumedNote && s.items.some(it => it.sets.some(x => x.done))) resumedNote = "Continuing your unfinished workout. Press Finish when you're done."; if (!editing()) render() });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
}
