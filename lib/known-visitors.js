// Which of today's visitors HubSpot already knows.
//
// HubSpot keeps its own ID for a browser in a cookie on the website, and ties
// it to a contact once that person has clicked an outreach link or filled in a
// form. The website sends that ID here, and HubSpot says whose it is. The ID
// is never stored or logged: today's answers are kept under a scrambled code
// made with the day's random key, and they expire on their own.
//
// The website's requests are public, so nothing here ever tells the caller
// whether there was a match, and nobody can name a contact or an email.
const crypto = require("crypto");
const { kvCommand, claimOnce, getRecords } = require("./kv.js");
const { hubspotOn, contactIdByVisitor, contactsByIds, createNote } = require("./hubspot.js");
const { dayOf, keyFor, clicksToday, KEEP_SECONDS, NOW_MS } = require("./site-stats.js");

const VISITOR = /^[0-9a-f]{32}$/i;
const MAX_LOOKUPS_A_DAY = 3000;
const MINUTE = 60 * 1000;
// Someone HubSpot doesn't know can still fill in a form later, so ask again, less and less often.
const ASK_AGAIN_MS = [2 * MINUTE, 10 * MINUTE, 60 * MINUTE];

const knownKey = (day) => `site:known:${day}`;

// The contact number for a visitor ID, or null when there is none or HubSpot
// can't be asked right now.
async function contactFor(visitor, now) {
  if (!hubspotOn() || typeof visitor !== "string" || !VISITOR.test(visitor)) return null;
  const day = dayOf(now);
  const code = crypto.createHmac("sha256", await keyFor(day)).update(`hubspot\n${visitor.toLowerCase()}`).digest("hex").slice(0, 32);
  const key = `site:utk:${day}:${code}`;
  const saved = (await kvCommand("GET", key)) || "";
  if (saved.startsWith("c:")) return saved.slice(2);
  const [, tries, next] = saved.split(":").map(Number);
  if (saved && now < next) return null;
  const count = `site:lookups:${day}`;
  const asked = await kvCommand("INCR", count);
  if (asked === 1) await kvCommand("EXPIRE", count, KEEP_SECONDS);
  if (asked > MAX_LOOKUPS_A_DAY) return null;
  let id = null;
  let value;
  try {
    id = await contactIdByVisitor(visitor.toLowerCase());
    const done = tries || 0;
    value = id ? `c:${id}` : `n:${done + 1}:${now + ASK_AGAIN_MS[Math.min(done, ASK_AGAIN_MS.length - 1)]}`;
  } catch (err) {
    console.error("HubSpot visitor lookup failed:", err.status === undefined ? err.name : err.status);
    value = `n:${tries || 0}:${now + MINUTE}`;
  }
  await kvCommand("SET", key, value, "EX", KEEP_SECONDS);
  return id;
}

async function markSeen(contactId, now) {
  const key = knownKey(dayOf(now));
  if (await kvCommand("ZADD", key, now, contactId)) await kvCommand("EXPIRE", key, KEEP_SECONDS);
}

// A page of the website is open in this visitor's browser.
async function visitorSeen(visitor, now = Date.now()) {
  const id = await contactFor(visitor, now);
  if (id) await markSeen(id, now);
}

// Someone pressed Talk now. `ping` is the click as it was already saved here.
async function visitorClicked(visitor, ping, now = Date.now()) {
  const id = await contactFor(visitor, now);
  if (!id) return;
  await markSeen(id, now);
  const [person] = await contactsByIds([id]).catch(() => []);
  // So the control room can show who clicked. XX: an entry deleted in the
  // meantime stays deleted.
  const contact = { id, name: person ? person.name : "HubSpot contact", company: person ? person.company : "" };
  await kvCommand("SET", `talknow:ping:${ping.id}`, JSON.stringify({ ...ping, contact }), "XX");
  // One note for a burst of clicks.
  if (!(await claimOnce(`talknow:click:${id}`, 600))) return;
  const where = pathOf(ping.page);
  await createNote(id, `Clicked Talk now on robert-lamb.com${where && ` (${where})`}. This shows a click, not that they joined.` +
    (!ping.wasAvailable ? " You were away at the time." : ""), new Date(now).toISOString());
}

// The page without its ?..., which can hold an email address.
function pathOf(page) {
  try { return new URL(page).pathname.slice(0, 200); } catch { return ""; }
}

// ---- For the control room ----

// The contact behind a click: whoever Rob matched it to in the notes, or else
// the visitor's own ID.
function clickContact(click) {
  const link = click.note && click.note.hubspot;
  return (link && link.matched && link.contactId) || (click.contact && click.contact.id) || null;
}

async function answeredKnown(day) {
  const clicks = (await clicksToday(day)).filter((c) => c.wasAvailable);
  const notes = await getRecords(clicks.map((c) => `talknow:note:${c.id}`));
  const seen = new Map(); // newest click of each contact
  clicks.forEach((c, i) => {
    const id = clickContact({ ...c, note: notes[i] });
    if (id && !seen.has(id)) seen.set(id, Date.parse(c.timestamp));
  });
  return seen;
}

const LISTS = {
  now: (now) => seenSince(now, now - NOW_MS),
  visitors: (now) => seenSince(now, "-inf"),
  answered: (now) => answeredKnown(dayOf(now)),
};

async function seenSince(now, from) {
  const flat = (await kvCommand("ZREVRANGEBYSCORE", knownKey(dayOf(now)), "+inf", from, "WITHSCORES")) || [];
  const seen = new Map();
  for (let i = 0; i < flat.length; i += 2) seen.set(String(flat[i]), Number(flat[i + 1]));
  return seen;
}

// How many of each number HubSpot knows. Null, so nothing shows, without a key
// and for a number that couldn't be read.
async function countKnown(now = Date.now()) {
  if (!hubspotOn()) return null;
  const names = Object.keys(LISTS);
  const sizes = await Promise.all(names.map((name) => LISTS[name](now).then((m) => m.size).catch((err) => {
    console.error("known visitors failed:", err.name);
    return null;
  })));
  return Object.fromEntries(names.map((name, i) => [name, sizes[i]]));
}

// Newest first. A contact deleted from HubSpot since then is left out.
async function listKnown(list, now = Date.now()) {
  const seen = [...(await LISTS[list](now))];
  const people = await contactsByIds(seen.map(([id]) => id));
  return people.map((p, i) => p && { id: p.id, name: p.name, company: p.company, lastSeen: new Date(seen[i][1]).toISOString() }).filter(Boolean);
}

module.exports = { VISITOR, visitorSeen, visitorClicked, countKnown, listKnown, isList: (name) => Object.hasOwn(LISTS, name) };
