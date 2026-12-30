// Thin wrapper around Upstash's REST API (what Vercel KV is backed by).
// Uses plain fetch — no @vercel/kv dependency needed, keeping this project
// dependency-free. Requires KV_REST_API_URL and KV_REST_API_TOKEN, which
// Vercel injects automatically once a KV database is attached to the
// project (Storage tab -> Create Database -> KV).

const CONVERSATION_INDEX_KEY = "conversation:index";
const CONVERSATION_COUNTER_KEY = "conversation:counter";
const MAX_INDEXED_CONVERSATIONS = 500;

const AVAILABILITY_KEY = "talknow:availability";
const PING_INDEX_KEY = "talknow:ping:index";
const PING_COUNTER_KEY = "talknow:ping:counter";
const MAX_INDEXED_PINGS = 50;
const NOTED_PINGS_KEY = "talknow:note:ids";

function kvConfigured() {
  return Boolean(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
}

async function kvCommand(...args) {
  const res = await fetch(process.env.KV_REST_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.KV_REST_API_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`KV command failed: ${res.status} ${text}`);
  }
  const data = await res.json();
  return data.result;
}

// True for the first caller in each window, false for the rest. If storage is
// unavailable it returns true, so an alert is repeated rather than lost.
async function claimOnce(key, seconds) {
  if (!kvConfigured()) return true;
  try {
    return (await kvCommand("SET", key, "1", "NX", "EX", seconds)) === "OK";
  } catch (err) {
    console.error("claimOnce failed:", err.name);
    return true;
  }
}

function formatConversationId(n) {
  return String(n).padStart(5, "0");
}

// Creates a new conversation record, assigns it the next sequential ID, and
// adds it to the recency-ordered index. Returns the zero-padded ID (e.g.
// "00004"). Never throws to the caller — logging is best-effort and must
// never break the actual chat response.
async function startConversation(firstUserMessage) {
  if (!kvConfigured()) return null;
  try {
    const n = await kvCommand("INCR", CONVERSATION_COUNTER_KEY);
    const id = formatConversationId(n);
    const record = {
      id,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      exchanges: [],
    };
    await kvCommand("SET", `conversation:${id}`, JSON.stringify(record));
    await kvCommand("LPUSH", CONVERSATION_INDEX_KEY, id);
    await kvCommand("LTRIM", CONVERSATION_INDEX_KEY, 0, MAX_INDEXED_CONVERSATIONS - 1);
    return id;
  } catch (err) {
    console.error("startConversation failed:", err);
    return null;
  }
}

// Appends one exchange to an existing conversation record. Best-effort —
// logging failures must never break the actual chat response.
async function logExchange(conversationId, userMessage, assistantReply, meta) {
  if (!kvConfigured() || !conversationId) return;
  try {
    const raw = await kvCommand("GET", `conversation:${conversationId}`);
    const record = raw
      ? JSON.parse(raw)
      : { id: conversationId, startedAt: new Date().toISOString(), exchanges: [] };
    record.exchanges.push({
      turn: record.exchanges.length + 1,
      userMessage,
      assistantReply,
      timestamp: new Date().toISOString(),
      ...meta,
    });
    record.updatedAt = new Date().toISOString();
    await kvCommand("SET", `conversation:${conversationId}`, JSON.stringify(record));
  } catch (err) {
    console.error("logExchange failed:", err);
  }
}

async function listConversations(limit) {
  if (!kvConfigured()) return [];
  const ids = await kvCommand("LRANGE", CONVERSATION_INDEX_KEY, 0, (limit || 50) - 1);
  if (!ids || !ids.length) return [];
  const records = await Promise.all(
    ids.map(async (id) => {
      const raw = await kvCommand("GET", `conversation:${id}`);
      return raw ? JSON.parse(raw) : null;
    })
  );
  return records.filter(Boolean);
}

async function getConversation(id) {
  if (!kvConfigured()) return null;
  const raw = await kvCommand("GET", `conversation:${id}`);
  return raw ? JSON.parse(raw) : null;
}

// Rob's "I'm at my computer and available for a live call" toggle, flipped
// from the control room page. Defaults to unavailable (fail closed) when KV
// isn't configured or the key has never been set, so the widget never
// offers a live call nobody will answer.
// `by` is "claude" when Rob asked Claude to move it, so the control room can say so.
async function setAvailability(available, by) {
  if (!kvConfigured()) return;
  const record = { available: Boolean(available), updatedAt: new Date().toISOString(), ...(by ? { by } : {}) };
  await kvCommand("SET", AVAILABILITY_KEY, JSON.stringify(record));
}

// One visitor at a time in Rob's meeting room: a click on Join turns the
// switch off, and only Rob turns it on again. There is no timer on purpose,
// because it could show him as available while he is away. `call` is how the
// control room knows why it is off; moving the switch clears it.
async function switchOffForCall() {
  const now = new Date().toISOString();
  await kvCommand("SET", AVAILABILITY_KEY, JSON.stringify({ available: false, updatedAt: now, call: { since: now } }));
}

async function getAvailability() {
  if (!kvConfigured()) return { available: false, updatedAt: null };
  const raw = await kvCommand("GET", AVAILABILITY_KEY);
  if (!raw) return { available: false, updatedAt: null };
  try {
    return JSON.parse(raw);
  } catch {
    return { available: false, updatedAt: null };
  }
}

// Records a "talk now" button click so the control room page can alert Rob.
// Best-effort — a failure here must never block the visitor from reaching
// the Meet link, so callers should treat this as fire-and-forget.
async function recordTalkNowPing(meta) {
  if (!kvConfigured()) return null;
  try {
    const n = await kvCommand("INCR", PING_COUNTER_KEY);
    const record = { id: n, timestamp: new Date().toISOString(), ...meta };
    await kvCommand("SET", `talknow:ping:${n}`, JSON.stringify(record));
    await kvCommand("LPUSH", PING_INDEX_KEY, String(n));
    await kvCommand("LTRIM", PING_INDEX_KEY, 0, MAX_INDEXED_PINGS - 1);
    return record;
  } catch (err) {
    console.error("recordTalkNowPing failed:", err);
    return null;
  }
}

// Reads several JSON records in one command, in the order of the keys. A key
// that is missing gives null.
async function getRecords(keys) {
  if (!keys.length) return [];
  const values = await kvCommand("MGET", ...keys);
  return values.map((raw) => (raw ? JSON.parse(raw) : null));
}

// Click records with Rob's saved note, or null, on each as `note`.
async function getPingsWithNotes(ids) {
  const [pings, notes] = await Promise.all([
    getRecords(ids.map((id) => `talknow:ping:${id}`)),
    getRecords(ids.map((id) => `talknow:note:${id}`)),
  ]);
  return pings.map((ping, i) => (ping ? { ...ping, note: notes[i] } : null)).filter(Boolean);
}

async function listTalkNowPings(limit) {
  if (!kvConfigured()) return [];
  const ids = await kvCommand("LRANGE", PING_INDEX_KEY, 0, (limit || 20) - 1);
  return getPingsWithNotes(ids || []);
}

// Every click that has a note, newest first, however old. The recency index
// above is trimmed, so these are tracked in a set of their own.
async function listNotedTalkNowPings() {
  if (!kvConfigured()) return [];
  const ids = (await kvCommand("SMEMBERS", NOTED_PINGS_KEY)) || [];
  return getPingsWithNotes(ids.map(Number).sort((a, b) => b - a));
}

// Saves the note for one click, or removes it when every field is empty.
// Unlike click logging this throws on failure, so the page can say so.
async function saveTalkNowNote(id, fields) {
  if (!(await kvCommand("EXISTS", `talknow:ping:${id}`))) return { found: false };
  if (!Object.values(fields).some(Boolean)) {
    await kvCommand("DEL", `talknow:note:${id}`);
    await kvCommand("SREM", NOTED_PINGS_KEY, String(id));
    return { found: true, note: null };
  }
  const [old] = await getRecords([`talknow:note:${id}`]);
  const note = { ...fields, updatedAt: new Date().toISOString(), ...(old && old.hubspot ? { hubspot: old.hubspot } : {}) };
  await kvCommand("SADD", NOTED_PINGS_KEY, String(id));
  await kvCommand("SET", `talknow:note:${id}`, JSON.stringify(note));
  return { found: true, note };
}

// Remembers where a saved note is in HubSpot. A note deleted in the meantime
// stays deleted, and one saved again keeps its newer text.
async function setTalkNowNoteLink(id, hubspot) {
  const [note] = await getRecords([`talknow:note:${id}`]);
  if (!note) return null;
  const { hubspot: old, ...rest } = note;
  const next = hubspot ? { ...rest, hubspot } : rest;
  await kvCommand("SET", `talknow:note:${id}`, JSON.stringify(next), "XX");
  return next;
}

// The email Rob gave a chat, and where that chat is in HubSpot. Kept apart
// from the chat itself, which the website may still be adding to.
const chatContactKey = (id) => `conversation:hubspot:${id}`;
function getChatContacts(ids) { return getRecords(ids.map(chatContactKey)); }
async function setChatContact(id, contact) { await kvCommand("SET", chatContactKey(id), JSON.stringify(contact)); }

// Deletes one click and its note for good. Removing the two records in one
// command is what counts; the lists skip ids whose record is gone, so a
// failure while tidying those is only logged. Deleting twice is harmless.
async function deleteTalkNowPing(id) {
  await kvCommand("DEL", `talknow:ping:${id}`, `talknow:note:${id}`);
  try {
    await kvCommand("LREM", PING_INDEX_KEY, 0, String(id));
    await kvCommand("SREM", NOTED_PINGS_KEY, String(id));
  } catch (err) {
    console.error("deleteTalkNowPing tidy-up failed:", err.name);
  }
}

module.exports = {
  claimOnce,
  kvCommand,
  getRecords,
  kvConfigured,
  startConversation,
  logExchange,
  listConversations,
  getConversation,
  setAvailability,
  getAvailability,
  switchOffForCall,
  recordTalkNowPing,
  listTalkNowPings,
  listNotedTalkNowPings,
  saveTalkNowNote,
  setTalkNowNoteLink,
  getChatContacts,
  setChatContact,
  deleteTalkNowPing,
};
