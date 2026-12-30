const { kvConfigured } = require("../lib/kv.js");
const { hubspotOn } = require("../lib/hubspot.js");
const { listKnown, isList } = require("../lib/known-visitors.js");

// Only in the Authorization header, never in the URL.
function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

// GET ?list=now, visitors or answered: the people behind that number whom
// HubSpot knows.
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
  if (!kvConfigured() || !hubspotOn()) {
    res.status(503).json({ error: "HubSpot is not set up" });
    return;
  }
  const list = req.query && req.query.list;
  if (typeof list !== "string" || !isList(list)) {
    res.status(400).json({ error: "Unknown list" });
    return;
  }
  try {
    res.status(200).json({ people: await listKnown(list) });
  } catch (err) {
    console.error("control room known failed:", err.status === undefined ? err.name : err.status);
    res.status(502).json({ error: "HubSpot couldn't be read" });
  }
};
