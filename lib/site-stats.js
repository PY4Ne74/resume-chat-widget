// The "Your website today" numbers in the control room.
//
// Every open page of the website already asks /api/availability when it loads
// and every 30 seconds after that, so visitors are counted from those requests
// and the website itself needs no change. A visitor is remembered only as a
// scrambled code made from their network address and browser with a random key
// that is new each day. The address itself is never stored, and the codes and
// keys expire on their own.
const crypto = require("crypto");
const { kvCommand, kvConfigured, getRecords } = require("./kv.js");

const SITE_ORIGINS = ["https://robert-lamb.com", "https://www.robert-lamb.com"];
const BOTS = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_SECONDS = 3 * 24 * 60 * 60; // today and yesterday, whatever the hour
const KEY_SECONDS = 26 * 60 * 60;
const NOW_MS = 2 * 60 * 1000; // browsers slow a tab in the background to about one request a minute
const MAX_WAIT_MS = 800;
const PAGE = 10; // chat records are long, so few are read at a time
const STARTED_KEY = "site:counting-since";

// Rob's own automatic check of the chat isn't a visitor.
const OWN_CHAT_CHECK = /^daily check from rob/i;

const nyDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
function dayOf(ms) { return nyDay.format(new Date(ms)); }
function dayBefore(day) {
  return new Date(Date.parse(`${day}T12:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
}

// ---- Counting ----

// Same per-instance approach as api/talk-now.js. It only limits what is
// counted; the website gets its answer either way.
const recentByIp = new Map();
function tooMany(ip, now) {
  if (recentByIp.size > 5000) recentByIp.clear();
  const recent = (recentByIp.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  recentByIp.set(ip, recent);
  return recent.length > 60;
}

let dayKey = { day: null, value: null };
async function keyFor(day) {
  if (dayKey.day === day) return dayKey.value;
  const name = `site:key:${day}`;
  await kvCommand("SET", name, crypto.randomBytes(32).toString("hex"), "NX", "EX", KEY_SECONDS);
  const value = await kvCommand("GET", name);
  if (!value) throw new Error("no key for today");
  dayKey = { day, value };
  return value;
}

async function record(ip, browser, now) {
  const day = dayOf(now);
  const code = crypto.createHmac("sha256", await keyFor(day)).update(`${ip}\n${browser}`).digest("hex").slice(0, 24);
  const [, isNew] = await Promise.all([
    kvCommand("ZADD", `site:last:${day}`, now, code),
    kvCommand("ZADD", `site:first:${day}`, "NX", now, code),
  ]);
  if (!isNew) return;
  await Promise.all([
    kvCommand("EXPIRE", `site:last:${day}`, KEEP_SECONDS),
    kvCommand("EXPIRE", `site:first:${day}`, KEEP_SECONDS),
    kvCommand("SET", STARTED_KEY, day, "NX"),
  ]);
}

// Never throws and never holds the website's answer up for long.
async function countVisit(req, now = Date.now()) {
  try {
    const headers = req.headers || {};
    if (!kvConfigured() || !SITE_ORIGINS.includes(headers.origin)) return;
    const browser = String(headers["user-agent"] || "").slice(0, 300);
    const ip = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (!ip || !browser || BOTS.test(browser) || tooMany(ip, now)) return;
    let timer;
    const work = record(ip, browser, now).catch((err) => console.error("countVisit failed:", err.name));
    await Promise.race([work, new Promise((done) => { timer = setTimeout(done, MAX_WAIT_MS); })]);
    clearTimeout(timer);
  } catch (err) {
    console.error("countVisit failed:", err.name);
  }
}

// ---- Reading ----

async function visitorStats(now) {
  const started = await kvCommand("GET", STARTED_KEY);
  if (!started) return { now: null, visitors: null, yesterday: null, since: null };
  const day = dayOf(now), before = dayBefore(day);
  // Yesterday is compared up to this hour, and only if it was counted from its start.
  const comparable = started < before;
  const [active, visitors, yesterday] = await Promise.all([
    kvCommand("ZCOUNT", `site:last:${day}`, now - NOW_MS, "+inf"),
    kvCommand("ZCARD", `site:first:${day}`),
    comparable ? kvCommand("ZCOUNT", `site:first:${before}`, "-inf", now - DAY_MS) : null,
  ]);
  return {
    now: Number(active), visitors: Number(visitors),
    yesterday: yesterday === null ? null : Number(yesterday),
    since: started === day ? "today" : comparable ? null : "yesterday",
  };
}

// Newest first, so reading stops at the first record from an earlier day.
async function recordsFromToday(index, recordKey, dateOf, day) {
  const found = [];
  for (let start = 0; start < 500; start += PAGE) {
    const ids = (await kvCommand("LRANGE", index, start, start + PAGE - 1)) || [];
    const records = (await getRecords(ids.map(recordKey))).filter(Boolean);
    const today = records.filter((r) => dayOf(Date.parse(dateOf(r))) === day);
    found.push(...today);
    if (ids.length < PAGE || today.length < records.length) break;
  }
  return found;
}

async function answeredToday(day) {
  const clicks = await recordsFromToday("talknow:ping:index", (id) => `talknow:ping:${id}`, (r) => r.timestamp, day);
  return clicks.filter((c) => c.wasAvailable).length;
}

async function chatsToday(day) {
  const chats = await recordsFromToday("conversation:index", (id) => `conversation:${id}`, (r) => r.startedAt, day);
  return chats.filter((c) => !OWN_CHAT_CHECK.test(((c.exchanges && c.exchanges[0]) || {}).userMessage || "")).length;
}

// A number that can't be read is null, so the page can say so instead of
// showing zero. One failing doesn't take the others with it.
async function readSiteStats(now = Date.now()) {
  const day = dayOf(now);
  const orNull = (work) => work.catch((err) => { console.error("site stats failed:", err.name); return null; });
  const [site, answered, chats] = await Promise.all([
    orNull(visitorStats(now)), orNull(answeredToday(day)), orNull(chatsToday(day)),
  ]);
  return { ...(site || { now: null, visitors: null, yesterday: null, since: null }), answered, chats };
}

module.exports = { countVisit, readSiteStats };
