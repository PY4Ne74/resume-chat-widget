// What saving in the control room does in HubSpot. The save itself has always
// happened before any of this runs, and nothing here throws: whatever goes
// wrong comes back as a sentence for Rob, in `message`, with `done` false.
const { hubspotOn, contactByEmail, contactById, setFields, keepNote } = require("./hubspot.js");

const MAX_WAIT_MS = 8500;
const NO_MATCH = "Saved here. No HubSpot contact has this email, so nothing was added there.";

function problem(err, what) {
  console.error("HubSpot sync failed:", err.status === undefined ? err.name : err.status);
  if (err.status === 401 || err.status === 403) return "Saved here. HubSpot refused the key, so nothing was added there.";
  return `Saved here, but ${what} may not have reached HubSpot. Save again to retry.`;
}

// Never keeps the control room waiting for long. What was still running is
// found again by its marker the next time, so saving again is safe.
async function inTime(work, before, what) {
  let timer;
  const late = new Promise((done) => {
    timer = setTimeout(() => done({ link: before || null, done: false, message: problem({ name: "Timeout" }, what) }), MAX_WAIT_MS);
  });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

// The last link, once the email no longer leads to that contact. Kept so the
// note can still be moved when the right email is typed.
const unmatched = (before) => (before ? { ...before, matched: false } : null);

// "https://www.Example.com/" and "example.com" are the same website.
function sameSite(a, b) {
  const plain = (v) => String(v || "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  return plain(a) === plain(b);
}

// ---- Call notes ----

// `before` is the `link` the last call returned, kept with the note.
// Gives { link, done, message }.
function syncCallNote(args) { return inTime(sendCallNote(args), args.before, "this"); }

async function sendCallNote({ id, clickedAt, note, before }) {
  if (!hubspotOn()) return { link: before || null, done: true, message: "" };
  const still = before && before.noteId ? ` The earlier note is still on ${before.name} in HubSpot.` : "";
  if (!note.email) return { link: unmatched(before), done: true, message: still && `Saved here.${still}` };
  let link = before || null;
  try {
    const contact = await contactByEmail(note.email);
    if (!contact) {
      return { link: unmatched(before), done: false, message: NO_MATCH + still };
    }
    let state = "matched";
    if (note.notes || note.recording || still) {
      const marker = `Talk now meeting ${id}.`;
      const text = [marker, note.notes, note.recording && `Recording: ${note.recording}`, !note.notes && !note.recording && "The notes were taken out in the control room."].filter(Boolean).join("\n\n");
      const kept = await keepNote({ contactId: contact.id, before, marker, text, at: clickedAt });
      state = kept.state;
      link = { matched: true, contactId: contact.id, name: contact.name, noteId: kept.noteId, hash: kept.hash };
    } else link = { matched: true, contactId: contact.id, name: contact.name };
    let message = {
      added: `Saved. Added to ${contact.name} in HubSpot.`,
      moved: `Saved. Moved the note to ${contact.name} in HubSpot.`,
      same: `Saved. ${contact.name} in HubSpot already had this.`,
      matched: `Saved. Matched to ${contact.name} in HubSpot.`,
    }[state] || `Saved. Updated the note on ${contact.name} in HubSpot.`;
    if (note.website && !sameSite(contact.fields.website, note.website)) {
      if (contact.fields.website) message += ` HubSpot has a different website, ${contact.fields.website}, so that was left as it is.`;
      else {
        await setFields(contact.id, { website: note.website });
        message += " Their website was added too.";
      }
    }
    return { link, done: true, message };
  } catch (err) {
    return { link, done: false, message: problem(err, "this") };
  }
}

// ---- AI chats ----

function chatText(chat) {
  const lines = [`AI chat on robert-lamb.com (conversation ${chat.id})`];
  for (const x of chat.exchanges || []) {
    if (x.userMessage) lines.push(`Visitor: ${x.userMessage}`);
    if (x.assistantReply) lines.push(`Chatbot: ${x.assistantReply}`);
  }
  return lines.join("\n\n");
}

const ms = (value) => (value ? Date.parse(value) || Number(value) || 0 : 0);

// The chat's own part of the website fields on the contact: one more chat,
// once, and the last website event if nothing newer is there.
function chatFields(contact, chatAt, counted) {
  const now = contact.fields;
  const set = {};
  if (!counted) set.rl_chat_engagements = String((parseInt(now.rl_chat_engagements, 10) || 0) + 1);
  if (ms(chatAt) > ms(now.rl_last_site_event_at)) {
    set.rl_last_site_event = "chat_engaged";
    set.rl_last_site_event_at = chatAt;
  }
  return set;
}

// Takes the chat's part off a contact it was put on by mistake.
async function takeBack(contactId, before) {
  const old = await contactById(contactId);
  if (!old) return;
  const set = {};
  if (before.raised) set.rl_chat_engagements = String(Math.max(0, (parseInt(old.fields.rl_chat_engagements, 10) || 0) - 1));
  if (before.eventAt && ms(old.fields.rl_last_site_event_at) === ms(before.eventAt)) {
    set.rl_last_site_event = before.was.event || "";
    set.rl_last_site_event_at = before.was.at || "";
  }
  if (Object.keys(set).length) await setFields(contactId, set);
}

// `before` is the `link` the last call returned, kept with the chat.
function syncChat(args) { return inTime(sendChat(args), args.before, "the chat"); }

async function sendChat({ chat, email, before }) {
  let link = before || null;
  try {
    const contact = await contactByEmail(email);
    if (!contact) {
      return { link: unmatched(before), done: false, message: NO_MATCH + (before ? ` The chat is still on ${before.name}.` : "") };
    }
    const moving = before && before.contactId !== contact.id;
    const kept = await keepNote({ contactId: contact.id, before, marker: `(conversation ${chat.id})`, text: chatText(chat), at: chat.startedAt });
    if (moving) await takeBack(before.contactId, before);
    // "found" without a record of our own: the website already sent this chat
    // to HubSpot for a visitor it knew, and counted it then.
    const counted = !moving && before ? before.counted : kept.state === "found";
    link = { matched: true, contactId: contact.id, name: contact.name, noteId: kept.noteId, hash: kept.hash, counted, ...(!moving && before ? { raised: before.raised, eventAt: before.eventAt, was: before.was } : {}) };
    const last = (chat.exchanges || []).at(-1);
    const chatAt = (last && last.timestamp) || chat.startedAt;
    const set = chatFields(contact, chatAt, counted);
    if (Object.keys(set).length) {
      link.counted = true; // set first: a missing count is better than a double one
      if (set.rl_chat_engagements) link.raised = true;
      if (set.rl_last_site_event_at) {
        if (!link.eventAt) link.was = { event: contact.fields.rl_last_site_event || "", at: contact.fields.rl_last_site_event_at || "" };
        link.eventAt = chatAt;
      }
      await setFields(contact.id, set);
    }
    const message = {
      added: `Saved. The chat is on ${contact.name} in HubSpot.`,
      moved: `Saved. Moved the chat to ${contact.name} in HubSpot.`,
      same: `Saved. ${contact.name} in HubSpot already had this chat.`,
    }[kept.state] || `Saved. Updated the chat on ${contact.name} in HubSpot.`;
    return { link, done: true, message };
  } catch (err) {
    return { link, done: false, message: problem(err, "the chat") };
  }
}

module.exports = { syncCallNote, syncChat };
