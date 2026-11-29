// Small iCalendar reader: turns .ics text into a flat list of events inside a time window.
const DEFAULT_TZ = "Australia/Brisbane";
const DAY = 86400000;
const WD = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function tzOffset(ts, tz) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const p = {};
  for (const x of f.formatToParts(new Date(ts))) p[x.type] = Number(x.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ts;
}
function safeTz(tz) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch (_e) { return DEFAULT_TZ; }
}
// Wall-clock time in a zone -> UTC milliseconds.
function zonedToUtc(c, tz) {
  const guess = Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi, c.s);
  const first = guess - tzOffset(guess, tz);
  return guess - tzOffset(first, tz);
}
function parseDate(value, params) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return null;
  const c = { y: +m[1], m: +m[2], d: +m[3], h: +(m[4] || 0), mi: +(m[5] || 0), s: +(m[6] || 0) };
  if (!m[4]) return { allDay: true, c, tz: "UTC", utc: Date.UTC(c.y, c.m - 1, c.d) };
  if (m[7]) return { allDay: false, c, tz: "UTC", utc: Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi, c.s) };
  const tz = safeTz((params.TZID || DEFAULT_TZ).replace(/^"|"$/g, ""));
  return { allDay: false, c, tz, utc: zonedToUtc(c, tz) };
}
function unescapeText(t) {
  return (t || "").replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").trim();
}
function readEvents(text) {
  const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
  const out = []; let cur = null, depth = 0;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") { cur = { ex: [] }; depth = 0; continue; }
    if (!cur) continue;
    if (line.startsWith("BEGIN:")) { depth++; continue; }
    if (line.startsWith("END:") && line !== "END:VEVENT") { depth--; continue; }
    if (line === "END:VEVENT") { out.push(cur); cur = null; continue; }
    if (depth > 0) continue; // skip alarms and other nested blocks
    const i = line.indexOf(":"); if (i < 0) continue;
    const head = line.slice(0, i).split(";"), value = line.slice(i + 1), name = head[0].toUpperCase(), params = {};
    for (const h of head.slice(1)) { const j = h.indexOf("="); if (j > 0) params[h.slice(0, j).toUpperCase()] = h.slice(j + 1); }
    if (name === "SUMMARY") cur.title = unescapeText(value);
    else if (name === "LOCATION") cur.location = unescapeText(value);
    else if (name === "UID") cur.uid = value;
    else if (name === "STATUS") cur.status = value.toUpperCase();
    else if (name === "DTSTART") cur.start = parseDate(value, params);
    else if (name === "DTEND") cur.end = parseDate(value, params);
    else if (name === "RRULE") { cur.rrule = {}; for (const kv of value.split(";")) { const [k, v] = kv.split("="); if (k) cur.rrule[k.toUpperCase()] = v || ""; } }
    else if (name === "EXDATE") { for (const v of value.split(",")) { const d = parseDate(v, params); if (d) cur.ex.push(d.utc); } }
    else if (name === "RECURRENCE-ID") cur.recId = parseDate(value, params);
  }
  return out;
}
function addDays(c, n) {
  const t = new Date(Date.UTC(c.y, c.m - 1, c.d + n));
  return { ...c, y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
function toUtc(c, st) { return st.allDay || st.tz === "UTC" ? Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi, c.s) : zonedToUtc(c, st.tz); }

// Every start time (UTC ms) of a repeating event that could fall inside the window.
function occurrences(ev, from, to) {
  const st = ev.start, r = ev.rrule, res = [];
  if (!r) return [st.utc];
  const interval = Math.max(1, parseInt(r.INTERVAL || "1", 10) || 1);
  const until = r.UNTIL ? (parseDate(r.UNTIL, {})?.utc ?? Infinity) + (/T/.test(r.UNTIL) ? 0 : DAY - 1) : Infinity;
  const count = r.COUNT ? parseInt(r.COUNT, 10) : Infinity;
  const freq = (r.FREQ || "").toUpperCase();
  let n = 0;
  const push = (c) => {
    const u = toUtc(c, st);
    if (u < st.utc) return true;
    if (u > until || n >= count || u > to) return false;
    n++; if (u >= from - 7 * DAY) res.push(u);
    return true;
  };
  const base = st.c;
  if (freq === "DAILY") {
    for (let i = 0; i < 20000; i += interval) if (!push(addDays(base, i))) break;
  } else if (freq === "WEEKLY") {
    const startDow = new Date(Date.UTC(base.y, base.m - 1, base.d)).getUTCDay();
    let days = (r.BYDAY || "").split(",").map((x) => WD.indexOf(x.slice(-2).toUpperCase())).filter((x) => x >= 0);
    if (!days.length) days = [startDow];
    const wkst = Math.max(0, WD.indexOf((r.WKST || "MO").toUpperCase()));
    const weekStart = addDays(base, -((startDow - wkst + 7) % 7));
    days = days.map((d) => (d - wkst + 7) % 7).sort((a, b) => a - b);
    outer: for (let w = 0; w < 3000; w += interval) for (const d of days) if (!push(addDays(weekStart, w * 7 + d))) break outer;
  } else if (freq === "MONTHLY") {
    for (let i = 0; i < 1200; i += interval) {
      const t = new Date(Date.UTC(base.y, base.m - 1 + i, 1));
      const c = { ...base, y: t.getUTCFullYear(), m: t.getUTCMonth() + 1 };
      if (new Date(Date.UTC(c.y, c.m, 0)).getUTCDate() < c.d) continue; // month too short
      if (!push(c)) break;
    }
  } else if (freq === "YEARLY") {
    for (let i = 0; i < 200; i += interval) {
      const c = { ...base, y: base.y + i };
      if (c.m === 2 && c.d === 29 && new Date(Date.UTC(c.y, 2, 0)).getUTCDate() < 29) continue;
      if (!push(c)) break;
    }
  } else return [st.utc];
  return res;
}

export function eventsInWindow(text, from, to) {
  const raw = readEvents(text).filter((e) => e.start && e.status !== "CANCELLED");
  const overrides = new Set(raw.filter((e) => e.recId).map((e) => e.uid + "|" + e.recId.utc));
  const out = [];
  for (const ev of raw) {
    const dur = ev.end ? Math.max(0, ev.end.utc - ev.start.utc) : (ev.start.allDay ? DAY : 0);
    const starts = ev.recId ? [ev.start.utc] : occurrences(ev, from, to);
    for (const s of starts) {
      if (!ev.recId && (ev.ex.includes(s) || overrides.has(ev.uid + "|" + s))) continue;
      const e = s + dur;
      if (e < from || s > to) continue;
      out.push({
        title: ev.title || "Untitled", location: ev.location || "", allDay: !!ev.start.allDay,
        start: ev.start.allDay ? new Date(s).toISOString().slice(0, 10) : new Date(s).toISOString(),
        end: ev.start.allDay ? new Date(e).toISOString().slice(0, 10) : new Date(e).toISOString(),
      });
    }
  }
  return out;
}
