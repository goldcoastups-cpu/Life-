import { createClient } from "npm:@supabase/supabase-js@2";
import { eventsInWindow } from "./ics.js";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Only fetch ordinary public https calendar links.
function safeUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim().replace(/^webcal:\/\//i, "https://"));
    if (u.protocol !== "https:") return null;
    const h = u.hostname.toLowerCase();
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
    return u.toString();
  } catch (_e) { return null; }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const auth = req.headers.get("Authorization") ?? "";
  const key = req.headers.get("apikey") ?? Deno.env.get("SUPABASE_ANON_KEY") ?? "";
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, key, { global: { headers: { Authorization: auth } } });
  const { data: who } = await sb.auth.getUser();
  if (!who?.user) return json({ error: "Not signed in" }, 401);

  // Row-level security returns feeds only to people on the member list.
  const { data: feeds, error } = await sb.from("calendar_feeds").select("name,owner,url").order("created_at");
  if (error) return json({ error: "Could not read the calendar list" }, 500);

  const from = Date.now() - 86400000, to = Date.now() + 31 * 86400000;
  const events: Record<string, unknown>[] = [], problems: { feed: string; message: string }[] = [];
  await Promise.all((feeds ?? []).map(async (f) => {
    const url = safeUrl(f.url);
    if (!url) { problems.push({ feed: f.name, message: "The link is not a valid calendar link" }); return; }
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 12000);
      const res = await fetch(url, { signal: ctl.signal, headers: { "User-Agent": "FamilyDashboard/1.0" } });
      clearTimeout(timer);
      if (!res.ok) { problems.push({ feed: f.name, message: "The calendar answered with error " + res.status }); return; }
      const text = (await res.text()).slice(0, 8_000_000);
      if (!text.includes("BEGIN:VCALENDAR")) { problems.push({ feed: f.name, message: "The link did not return a calendar" }); return; }
      for (const e of eventsInWindow(text, from, to)) events.push({ ...e, feed: f.name, owner: f.owner });
    } catch (_e) { problems.push({ feed: f.name, message: "Could not reach the calendar" }); }
  }));
  events.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return json({ events: events.slice(0, 400), problems });
});
