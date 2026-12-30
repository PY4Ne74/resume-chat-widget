const { kvConfigured, listNotedTalkNowPings, saveTalkNowNote, setTalkNowNoteLink, deleteTalkNowPing, getRecords } = require("../lib/kv.js");
const { hubspotOn } = require("../lib/hubspot.js");
const { syncCallNote } = require("../lib/hubspot-sync.js");

// Rob's private notes on "talk now" clicks, used only by the control room page.
// GET lists them, POST saves one, and DELETE ?id= removes a click and its note.
// These hold people's names and email addresses, so all three need the
// dashboard password. It is accepted in the Authorization header only
// (never in the URL), and no cross-origin access is offered.
const LIMITS = { name: 120, email: 200, company: 160, website: 300, recording: 1000, notes: 4000 };
const STATUSES = ["", "no_follow_up", "follow_up"];

function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false; // fail closed if no password is set at all
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

// The full address for an https link, or null for anything else.
function httpsLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

// The full address of a website typed with or without https://, or null.
function websiteLink(value) {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    const ok = /^https?:$/.test(url.protocol) && !url.username && !url.password && /^[^.].*\.[^.]{2,}$/.test(url.hostname);
    return ok ? url.href : null;
  } catch {
    return null;
  }
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  if (!["GET", "POST", "DELETE"].includes(req.method)) {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  if (!isAuthorized(req)) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (!kvConfigured()) {
    res.status(503).json({ error: "Storage is not set up" });
    return;
  }

  try {
    if (req.method === "GET") {
      res.status(200).json({ pings: await listNotedTalkNowPings() });
      return;
    }

    if (req.method === "DELETE") {
      const id = String((req.query && req.query.id) || "");
      if (!/^[1-9]\d{0,14}$/.test(id)) {
        res.status(400).json({ error: "Unknown entry" });
        return;
      }
      await deleteTalkNowPing(Number(id));
      res.status(200).json({ deleted: true });
      return;
    }

    const body = req.body && typeof req.body === "object" ? req.body : {};
    if (!Number.isSafeInteger(body.id) || body.id < 1) {
      res.status(400).json({ error: "Unknown entry" });
      return;
    }
    const status = body.status === undefined ? "" : body.status;
    if (!STATUSES.includes(status)) {
      res.status(400).json({ error: "Unknown status" });
      return;
    }
    const note = { status };
    for (const field of Object.keys(LIMITS)) {
      const value = typeof body[field] === "string" ? body[field].trim() : "";
      if (value.length > LIMITS[field]) {
        res.status(400).json({ error: `That ${field} is too long` });
        return;
      }
      note[field] = value;
    }
    if (note.website) {
      note.website = websiteLink(note.website);
      if (!note.website) {
        res.status(400).json({ error: "The website should look like example.com" });
        return;
      }
    }
    if (note.recording) {
      note.recording = httpsLink(note.recording);
      if (!note.recording) {
        res.status(400).json({ error: "The recording link has to start with https://" });
        return;
      }
    }

    const on = hubspotOn();
    const [ping, old] = on ? await getRecords([`talknow:ping:${body.id}`, `talknow:note:${body.id}`]) : [];
    const result = await saveTalkNowNote(body.id, note);
    if (!result.found) {
      res.status(404).json({ error: "Unknown entry" });
      return;
    }
    if (!on) {
      res.status(200).json({ note: result.note });
      return;
    }
    // Saved. HubSpot comes after, and whatever happens there is only reported.
    const { link, done, message } = await syncCallNote({
      id: body.id, clickedAt: ping && ping.timestamp, note, before: old && old.hubspot,
    });
    let saved = result.note;
    if (saved) saved = await setTalkNowNoteLink(body.id, link).catch((err) => { console.error("note link failed:", err.name); return saved; });
    res.status(200).json({ note: saved, hubspot: { done, message } });
  } catch (err) {
    console.error("talk-now-notes endpoint error:", err.name);
    res.status(500).json({ error: "Something went wrong" });
  }
};
