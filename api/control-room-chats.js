const { kvConfigured, getConversation, getChatContacts, setChatContact } = require("../lib/kv.js");
const { hubspotOn } = require("../lib/hubspot.js");
const { syncChat } = require("../lib/hubspot-sync.js");
const { listChatsToday } = require("../lib/site-stats.js");

// Only in the Authorization header, never in the URL.
function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

const isChatId = (id) => typeof id === "string" && /^\d{5,12}$/.test(id);

// What the page needs to know about who a chat was with.
function forPage(saved) {
  const link = saved && saved.link;
  if (!saved || !saved.email) return null;
  return { email: saved.email, ...(link && link.matched ? { id: link.contactId, name: link.name } : {}) };
}

// Saves the email Rob gave a chat, then puts the chat on the HubSpot contact
// with exactly that address. An empty email takes it off here only.
async function saveEmail(req, res) {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : null;
  if (!isChatId(body.id)) {
    res.status(400).json({ error: "Not a chat" });
    return;
  }
  if (email === null || email.length > 200 || (email && !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(email))) {
    res.status(400).json({ error: "That doesn't look like an email address" });
    return;
  }
  const chat = await getConversation(body.id);
  if (!chat) {
    res.status(404).json({ error: "No such chat" });
    return;
  }
  const [before] = await getChatContacts([body.id]);
  const link = (before && before.link) || null;
  // Kept here first, so nothing typed is lost if HubSpot doesn't answer.
  let saved = { email, link: link && { ...link, matched: link.matched && before.email === email } };
  await setChatContact(body.id, saved);
  let result = { done: true, message: link ? `Taken off here. The chat is still on ${link.name} in HubSpot.` : "" };
  if (email) {
    result = await syncChat({ chat, email, before: link });
    saved = { email, link: result.link };
    await setChatContact(body.id, saved);
  }
  res.status(200).json({ contact: forPage(saved), done: result.done, message: result.message });
}

// GET lists today's chats for the control room. GET with ?id= returns one
// whole chat. What visitors typed is untrusted, so the page shows it as text.
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && !(req.method === "POST" && hubspotOn())) {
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
    if (req.method === "POST") {
      await saveEmail(req, res);
      return;
    }
    const id = req.query && req.query.id;
    if (id === undefined) {
      const chats = await listChatsToday();
      if (!hubspotOn()) {
        res.status(200).json({ chats });
        return;
      }
      const contacts = await getChatContacts(chats.map((c) => c.id));
      res.status(200).json({ hubspot: true, chats: chats.map((c, i) => ({ ...c, contact: forPage(contacts[i]) })) });
      return;
    }
    if (!isChatId(id)) {
      res.status(400).json({ error: "Not a chat" });
      return;
    }
    const chat = await getConversation(id);
    if (!chat) {
      res.status(404).json({ error: "No such chat" });
      return;
    }
    const messages = (chat.exchanges || []).map((x) => ({
      visitor: String(x.userMessage || ""), chatbot: String(x.assistantReply || ""), at: x.timestamp || "",
    }));
    res.status(200).json({ id, messages });
  } catch (err) {
    console.error("control room chats failed:", err.name);
    res.status(500).json({ error: "Something went wrong" });
  }
};
