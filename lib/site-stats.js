// The "Today's website activity" numbers in the control room.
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
const KEEP_SECONDS = 26 * 60 * 60; // a little over the longest day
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
  await kvCommand("SET", name, crypto.randomBytes(32).toString("hex"), "NX", "EX", KEEP_SECONDS);
  const value = await kvCommand("GET", name);
  if (!value) throw new Error("no key for today");
  dayKey = { day, value };
  return value;
}

async function record(ip, browser, now) {
  const day = dayOf(now);
  const code = crypto.createHmac("sha256", await keyFor(day)).update(`${ip}\n${browser}`).digest("hex").slice(0, 24);
  const isNew = await kvCommand("ZADD", `site:last:${day}`, now, code);
  if (!isNew) return;
  await Promise.all([
    kvCommand("EXPIRE", `site:last:${day}`, KEEP_SECONDS),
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
  if (!started) return { now: null, visitors: null, startedToday: false };
  const day = dayOf(now);
  const [active, visitors] = await Promise.all([
    kvCommand("ZCOUNT", `site:last:${day}`, now - NOW_MS, "+inf"),
    kvCommand("ZCARD", `site:last:${day}`),
  ]);
  return { now: Number(active), visitors: Number(visitors), startedToday: started === day };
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

function clicksToday(day) {
  return recordsFromToday("talknow:ping:index", (id) => `talknow:ping:${id}`, (r) => r.timestamp, day);
}

async function answeredToday(day) {
  return (await clicksToday(day)).filter((c) => c.wasAvailable).length;
}

function firstMessage(chat) {
  return String(((chat.exchanges && chat.exchanges[0]) || {}).userMessage || "");
}

async function chatsToday(day) {
  const chats = await recordsFromToday("conversation:index", (id) => `conversation:${id}`, (r) => r.startedAt, day);
  return chats.filter((c) => !OWN_CHAT_CHECK.test(firstMessage(c)));
}

// The chats behind the "AI chats started" number, newest first. The number is
// the length of this same list, so the two always agree.
async function listChatsToday(now = Date.now()) {
  return (await chatsToday(dayOf(now))).map((c) => ({ id: c.id, startedAt: c.startedAt, first: firstMessage(c).slice(0, 300) }));
}

// A number that can't be read is null, so the page can say so instead of
// showing zero. One failing doesn't take the others with it.
async function readSiteStats(now = Date.now()) {
  const day = dayOf(now);
  const orNull = (work) => work.catch((err) => { console.error("site stats failed:", err.name); return null; });
  const [site, answered, chats] = await Promise.all([
    orNull(visitorStats(now)), orNull(answeredToday(day)), orNull(chatsToday(day).then((list) => list.length)),
  ]);
  return { ...(site || { now: null, visitors: null, startedToday: false }), answered, chats };
}

module.exports = {
  countVisit, readSiteStats, listChatsToday,
  // for the part that asks HubSpot who a visitor is
  dayOf, keyFor, clicksToday, tooMany, SITE_ORIGINS, BOTS, KEEP_SECONDS, NOW_MS,
};
