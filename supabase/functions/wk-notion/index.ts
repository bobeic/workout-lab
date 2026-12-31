// wk-notion: keeps Notion as a light copy of Workout Lab.
// - Copies each finished workout (session marked notionPending) to the Notion Sessions and Sets databases.
// - Brings Exercises and Plan slots back from Notion, so plan edits made in Notion reach the app.
// Called by the app with {space}. Does nothing until the NOTION_TOKEN secret exists.

const DS = {
  sessions: "432cfe2d-6cd6-8193-8cf7-000b31cd877d",
  exercises: "432cfe2d-6cd6-8169-8962-000ba459ca82",
  sets: "432cfe2d-6cd6-819b-95b1-000b4ad4a05a",
  plan: "437cfe2d-6cd6-81de-a224-000b202ea14e",
};
const SB = Deno.env.get("SUPABASE_URL")!, KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TOKEN = Deno.env.get("NOTION_TOKEN");
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "apikey, authorization, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const out = (b: unknown) => new Response(JSON.stringify(b), { headers: { ...cors, "Content-Type": "application/json" } });

async function rpc(fn: string, body: unknown) {
  const r = await fetch(`${SB}/rest/v1/rpc/${fn}`, { method: "POST", headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${fn} ${r.status} ${await r.text()}`);
  return r.json();
}

// Notion calls, one at a time, ~350 ms apart, retrying when rate limited.
let last = 0;
async function notion(path: string, method = "GET", body?: unknown): Promise<any> {
  for (let i = 0; i < 5; i++) {
    const wait = last + 350 - Date.now(); if (wait > 0) await new Promise(r => setTimeout(r, wait));
    last = Date.now();
    const r = await fetch(`https://api.notion.com/v1/${path}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 429 || r.status >= 500) { await new Promise(res => setTimeout(res, (+(r.headers.get("retry-after") || 1)) * 1000 + i * 500)); continue }
    const j = await r.json();
    if (!r.ok) throw Object.assign(new Error(j.message || r.statusText), { code: j.code, status: r.status });
    return j;
  }
  throw new Error("Notion kept rate limiting");
}
async function queryAll(ds: string) {
  const res: any[] = []; let cursor: string | undefined;
  do { const j = await notion(`data_sources/${ds}/query`, "POST", { page_size: 100, ...(cursor ? { start_cursor: cursor } : {}) }); res.push(...j.results); cursor = j.has_more ? j.next_cursor : undefined } while (cursor);
  return res;
}

// Read a Notion property into a plain value.
function val(p: any): any {
  if (!p) return null;
  switch (p.type) {
    case "title": case "rich_text": return (p[p.type] || []).map((t: any) => t.plain_text).join("");
    case "number": return p.number;
    case "select": return p.select?.name ?? "";
    case "status": return p.status?.name ?? "";
    case "multi_select": return (p.multi_select || []).map((o: any) => o.name);
    case "checkbox": return p.checkbox;
    case "relation": return (p.relation || []).map((r: any) => r.id.replace(/-/g, ""));
    case "date": return p.date?.start ?? null;
    default: return null;
  }
}
// Write a plain value as whatever type the Notion property is.
function prop(schema: any, name: string, v: any): [string, any] | null {
  const s = schema[name]; if (!s || v === null || v === undefined || v === "") return null;
  switch (s.type) {
    case "title": return [name, { title: [{ text: { content: String(v).slice(0, 1900) } }] }];
    case "rich_text": return [name, { rich_text: [{ text: { content: String(v).slice(0, 1900) } }] }];
    case "number": return isFinite(+v) ? [name, { number: +v }] : null;
    case "select": return [name, { select: { name: String(v) } }];
    case "status": return [name, { status: { name: String(v) } }];
    case "multi_select": return [name, { multi_select: (Array.isArray(v) ? v : [v]).map((x: string) => ({ name: x })) }];
    case "checkbox": return [name, { checkbox: !!v }];
    case "relation": return [name, { relation: (Array.isArray(v) ? v : [v]).map((id: string) => ({ id })) }];
    case "date": return [name, { date: { start: String(v) } }];
    default: return null;
  }
}
const props = (schema: any, o: Record<string, any>) => Object.fromEntries(Object.entries(o).map(([k, v]) => prop(schema, k, v)).filter(Boolean) as [string, any][]);
const same = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b);

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { space } = await req.json().catch(() => ({}));
    if (typeof space !== "string" || space.length < 20) return out({ ok: false, reason: "bad_space" });
    if (!TOKEN) return out({ ok: false, reason: "no_token" });

    // Load this space's rows.
    const rows: any[] = []; let after = 0;
    for (;;) { const page = await rpc("wk_pull", { p_space: space, p_after: after }); if (!page?.length) break; rows.push(...page); after = page[page.length - 1].seq; if (page.length < 2000) break }
    if (!rows.length) return out({ ok: false, reason: "unknown_space" });
    const live = (k: string) => rows.filter(r => r.kind === k && !r.deleted);
    const exById = new Map(live("exercise").map(r => [r.id, r]));
    const now = () => new Date().toISOString();
    const push: any[] = [];
    let copied = 0, refreshed = 0;

    // 1. Copy finished workouts.
    const pending = live("session").filter(r => r.data.status === "done" && r.data.notionPending);
    if (pending.length) {
      const [sSch, eSch, tSch] = await Promise.all([DS.sessions, DS.exercises, DS.sets].map(async id => (await notion(`data_sources/${id}`)).properties));
      for (const s of pending) {
        const d = s.data;
        const sets = live("set").filter(r => r.data.session === s.id).sort((a, b) => (a.data.logged || "").localeCompare(b.data.logged || ""));
        // Make sure every exercise used exists in Notion.
        for (const st of sets) {
          const e = exById.get(st.data.exercise); if (!e || e.data.notion) continue;
          const pg = await notion("pages", "POST", { parent: { type: "data_source_id", data_source_id: DS.exercises }, properties: props(eSch, { "Exercise": e.data.name, "Muscle group": e.data.group, "Secondary muscles": e.data.secondary?.length ? e.data.secondary : null, "Equipment": e.data.equip, "Tracking": e.data.track }) });
          e.data = { ...e.data, notion: pg.id.replace(/-/g, "") };
          push.push({ kind: "exercise", id: e.id, data: e.data, deleted: false, updated_at: now() });
        }
        let page = d.notion;
        if (!page) {
          const pg = await notion("pages", "POST", { parent: { type: "data_source_id", data_source_id: DS.sessions }, properties: props(sSch, {
            "Session": d.name, "Date": d.start, "Type": d.type || "Strength", "Duration (min)": d.duration, "Bodyweight (kg)": d.bw, "Notes": d.notes, "Status": "Done" }) });
          page = pg.id.replace(/-/g, "");
          // Save the page id straight away so a retry never makes a second copy.
          await rpc("wk_push", { p_space: space, p_rows: [{ kind: "session", id: s.id, data: { ...d, notion: page }, deleted: false, updated_at: now() }] });
        }
        for (const st of sets) {
          if (st.data.notion) continue;
          const e = exById.get(st.data.exercise), x = st.data;
          const pg = await notion("pages", "POST", { parent: { type: "data_source_id", data_source_id: DS.sets }, properties: props(tSch, {
            "Set": `${e?.data.name || "Exercise"} · ${x.n}`, "Session": [page], "Exercise": e?.data.notion ? [e.data.notion] : null, "Set #": x.n,
            "Weight (kg)": x.kg, "Reps": x.reps, "RPE": x.rpe, "Seconds": x.sec, "Set type": x.type || "Working", "Logged at": x.logged }) });
          push.push({ kind: "set", id: st.id, data: { ...x, notion: pg.id.replace(/-/g, "") }, deleted: false, updated_at: now() });
        }
        push.push({ kind: "session", id: s.id, data: { ...d, notion: page, notionPending: false, notionSynced: true }, deleted: false, updated_at: now() });
        copied++;
      }
    }

    // 2. Bring Exercises and Plan slots back from Notion.
    for (const pg of await queryAll(DS.exercises)) {
      const p = pg.properties, id = pg.id.replace(/-/g, ""), old = exById.get(id);
      if (pg.in_trash || pg.archived) continue;
      const data = { ...(old?.data || {}), name: val(p["Exercise"]), group: val(p["Muscle group"]), secondary: val(p["Secondary muscles"]) || [], equip: val(p["Equipment"]), track: val(p["Tracking"]) || "Weight and reps", notion: id };
      if (!data.name) continue;
      if (!old || !same(old.data, data)) { push.push({ kind: "exercise", id, data, deleted: false, updated_at: now() }); refreshed++ }
    }
    const planById = new Map(rows.filter(r => r.kind === "plan").map(r => [r.id, r]));
    for (const pg of await queryAll(DS.plan)) {
      const p = pg.properties, id = pg.id.replace(/-/g, ""), old = planById.get(id);
      const data = { ...(old?.data || {}), slot: val(p["Slot"]), routine: val(p["Routine"]), day: val(p["Weekday"]) || "", order: val(p["Order"]), pair: val(p["Pair"]) || "",
        ex: (val(p["Exercise"]) || [])[0] || "", sets: val(p["Sets"]), min: val(p["Rep min"]), max: val(p["Rep max"]), rest: val(p["Rest (s)"]), rir: val(p["Target RIR"]),
        notes: val(p["Notes"]) || "", active: !!val(p["Active"]), tier: val(p["Short tier"]) || "", ssets: val(p["Short sets"]), notion: id };
      if (!old || old.deleted || !same(old.data, data)) { push.push({ kind: "plan", id, data, deleted: false, updated_at: now() }); refreshed++ }
    }

    if (push.length) await rpc("wk_push", { p_space: space, p_rows: push });
    return out({ ok: true, copied, refreshed });
  } catch (e) {
    console.error(e);
    const code = (e as any).code;
    return out({ ok: false, reason: code === "unauthorized" ? "bad_token" : code === "object_not_found" ? "not_shared" : "error", detail: String((e as Error).message || e).slice(0, 200) });
  }
});
