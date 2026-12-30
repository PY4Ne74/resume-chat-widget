const { kvConfigured, getConversation } = require("../lib/kv.js");
const { listChatsToday } = require("../lib/site-stats.js");

// Only in the Authorization header, never in the URL.
function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

// GET lists today's chats for the control room. GET with ?id= returns one
// whole chat. What visitors typed is untrusted, so the page shows it as text.
module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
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
    const id = req.query && req.query.id;
    if (id === undefined) {
      res.status(200).json({ chats: await listChatsToday() });
      return;
    }
    if (typeof id !== "string" || !/^\d{5,12}$/.test(id)) {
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
