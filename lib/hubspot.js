// HubSpot, for Rob's private control room.
//
// The key comes from HUBSPOT_KEY and needs two permissions only:
// crm.objects.contacts.read and crm.objects.contacts.write (HubSpot uses the
// contact permissions for notes on contacts too). Without the key every
// HubSpot feature is off and nothing else changes.
//
// Contacts are never created here, only found by an exact match.
const crypto = require("crypto");

const API = "https://api.hubapi.com";
const TIMEOUT_MS = 4000;
const NOTE_TO_CONTACT = 202; // HubSpot's own number for "this note is about this contact"
const MAX_NOTE = 60000; // HubSpot allows 65,536 characters
const CONTACT_FIELDS = ["firstname", "lastname", "email", "company", "website", "rl_chat_engagements", "rl_last_site_event", "rl_last_site_event_at"];

function hubspotOn() { return Boolean(process.env.HUBSPOT_KEY); }

// Errors carry only the status. The address and answer can hold an email.
async function ask(method, path, body, triesLeft = 1) {
  let res;
  try {
    res = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${process.env.HUBSPOT_KEY}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw Object.assign(new Error("HubSpot didn't answer"), { status: 0 });
  }
  if (res.status === 429 && triesLeft) {
    await new Promise((done) => setTimeout(done, 1000));
    return ask(method, path, body, triesLeft - 1);
  }
  if (!res.ok) throw Object.assign(new Error(`HubSpot answered ${res.status}`), { status: res.status });
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

const orNone = (work) => work.catch((err) => { if (err.status === 404) return null; throw err; });

function toContact(c) {
  const p = c.properties || {};
  return {
    id: String(c.id),
    name: [p.firstname, p.lastname].filter(Boolean).join(" ").trim() || p.email || "A contact with no name",
    company: p.company || "",
    fields: p,
  };
}

// The contact with exactly this email address, or null.
async function contactByEmail(email) {
  const c = await orNone(ask("GET", `/crm/v3/objects/contacts/${encodeURIComponent(email)}?idProperty=email&properties=${CONTACT_FIELDS.join(",")}`));
  return c && toContact(c);
}

async function contactById(id) {
  const c = await orNone(ask("GET", `/crm/v3/objects/contacts/${id}?properties=${CONTACT_FIELDS.join(",")}`));
  return c && toContact(c);
}

// The number of the contact HubSpot has already tied to this visitor ID (the
// value of HubSpot's own cookie), or null. HubSpot supports this address until
// September 2027 and has not announced what replaces it.
async function contactIdByVisitor(visitor) {
  const c = await orNone(ask("GET", `/contacts/v1/contact/utk/${visitor}/profile?property=email&propertyMode=value_only&formSubmissionMode=none&showListMemberships=false`));
  const id = c && (c["canonical-vid"] || c.vid);
  return id ? String(id) : null;
}

// In the order of the ids. One that is no longer in HubSpot gives null.
async function contactsByIds(ids) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const answer = await ask("POST", "/crm/v3/objects/contacts/batch/read", {
      properties: ["firstname", "lastname", "email", "company"],
      inputs: ids.slice(i, i + 100).map((id) => ({ id })),
    });
    for (const c of answer.results || []) found.set(String(c.id), toContact(c));
  }
  return ids.map((id) => found.get(String(id)) || null);
}

async function setFields(contactId, properties) {
  await ask("PATCH", `/crm/v3/objects/contacts/${contactId}`, { properties });
}

// ---- Notes ----

function escapeHtml(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Plain text as a HubSpot note. The text can come from a visitor, so nothing
// in it counts as HTML.
function noteHtml(text) {
  let html = "";
  for (const line of String(text).split(/\r?\n/)) {
    const next = (html && "<br>") + escapeHtml(line);
    if (html.length + next.length > MAX_NOTE) {
      const room = Math.max(0, MAX_NOTE - html.length - 10);
      return html + (html && "<br>") + escapeHtml(line.slice(0, Math.floor(room / 6))) + "<br>[Cut here. The rest is in the control room.]";
    }
    html += next;
  }
  return html;
}

// A note on this contact with this in its first line, or null. It finds a note
// written earlier even when the answer to that write never arrived.
async function findNote(contactId, marker) {
  const c = await ask("GET", `/crm/v3/objects/contacts/${contactId}?properties=email&associations=notes`);
  const ids = [...new Set((((c.associations || {}).notes || {}).results || []).map((n) => String(n.id)))];
  for (let i = 0; i < ids.length; i += 100) {
    const answer = await ask("POST", "/crm/v3/objects/notes/batch/read", {
      properties: ["hs_note_body"], inputs: ids.slice(i, i + 100).map((id) => ({ id })),
    });
    // First line only: further down is what a visitor typed.
    const hit = (answer.results || []).find((n) => String((n.properties || {}).hs_note_body || "").split(/<br|<\/p|\n/)[0].includes(marker));
    if (hit) return String(hit.id);
  }
  return null;
}

async function createNote(contactId, text, at) {
  const note = await ask("POST", "/crm/v3/objects/notes", {
    properties: { hs_note_body: noteHtml(text), hs_timestamp: at },
    associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_TO_CONTACT }] }],
  });
  return String(note.id);
}

// Keeps one note per thing: adds it, updates it, or moves it when the email
// now belongs to someone else. `before` is what the last call returned.
// `marker` has to be in the first line of the text and unique to the thing.
async function keepNote({ contactId, before, marker, text, at }) {
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
  const done = (state, noteId) => ({ state, noteId, contactId, hash });
  let noteId = before && before.noteId;
  let state = "updated";
  if (noteId && before.contactId !== contactId) {
    const link = (id) => `/crm/v3/objects/notes/${noteId}/associations/contacts/${id}/${NOTE_TO_CONTACT}`;
    const moved = await orNone(ask("PUT", link(contactId)).then(() => true));
    if (moved) {
      await orNone(ask("DELETE", link(before.contactId)));
      state = "moved";
    } else noteId = null; // deleted in HubSpot
  } else if (noteId && before.hash === hash) return done("same", noteId);
  if (!noteId) {
    noteId = await findNote(contactId, marker);
    if (noteId) state = "found";
  }
  if (noteId) {
    const kept = await orNone(ask("PATCH", `/crm/v3/objects/notes/${noteId}`, { properties: { hs_note_body: noteHtml(text), hs_timestamp: at } }));
    if (kept) return done(state, noteId);
  }
  return done("added", await createNote(contactId, text, at));
}

module.exports = { hubspotOn, contactByEmail, contactById, contactIdByVisitor, contactsByIds, setFields, createNote, keepNote, noteHtml };
