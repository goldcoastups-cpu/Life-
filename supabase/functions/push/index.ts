// Sends reminder notifications to phones that have turned them on.
// Called once a minute by the database when a reminder is due (x-cron-secret),
// or by a signed-in member to send themselves a test.
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
const ALIAS: Record<string, string> = { harry: "dad", brook: "mum" };
const APP = "https://goldcoastups-cpu.github.io/Life-/";

type Sub = { endpoint: string; p256dh: string; auth: string; email: string; name: string | null };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const { data: cfg, error: cerr } = await admin.rpc("push_config");
  if (cerr || !cfg?.vapid_private) return json({ error: "not configured" }, 500);
  webpush.setVapidDetails(APP, cfg.vapid_public, cfg.vapid_private);

  async function send(s: Sub, payload: unknown) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 3600, urgency: "high" });
      return true;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, (e as Error).message);
      return false;
    }
  }

  // Due reminders, from the database's own timer
  if (req.headers.get("x-cron-secret") && req.headers.get("x-cron-secret") === cfg.cron_secret) {
    const now = new Date(), floor = new Date(now.getTime() - 12 * 3600 * 1000);
    const { data: due } = await admin.from("items").select("id,title,tag,section").like("section", "reminders.%")
      .lte("due_at", now.toISOString()).gt("due_at", floor.toISOString()).is("notified_at", null).eq("done", false).limit(50);
    const { data: subs } = await admin.from("push_subs").select("*");
    let sent = 0;
    for (const it of due ?? []) {
      const who = String(it.tag ?? "").trim().toLowerCase();
      let to = (subs ?? []) as Sub[];
      if (who && !/^(family|everyone|all|both)$/.test(who)) {
        const want = [who, ALIAS[who]].filter(Boolean);
        const hit = to.filter((s) => want.some((w) => (s.name ?? "").toLowerCase().includes(w) || s.email.toLowerCase().includes(w)));
        if (hit.length) to = hit; // nobody matched: tell everyone instead of no one
      }
      for (const s of to) if (await send(s, { title: "Reminder", body: String(it.title).slice(0, 180), url: APP + "#reminders", tag: it.id })) sent++;
      await admin.from("items").update({ notified_at: now.toISOString() }).eq("id", it.id);
    }
    return json({ due: (due ?? []).length, sent });
  }

  // A member asking for a test on their own phone
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(token);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return json({ error: "sign in first" }, 401);
  const { data: member } = await admin.from("members").select("email").ilike("email", email).maybeSingle();
  if (!member) return json({ error: "not a member" }, 403);
  const { data: mine } = await admin.from("push_subs").select("*").ilike("email", email);
  let sent = 0;
  for (const s of (mine ?? []) as Sub[]) if (await send(s, { title: "Family Dashboard", body: "Notifications are on for this phone.", url: APP, tag: "test" })) sent++;
  return json({ sent });
});
