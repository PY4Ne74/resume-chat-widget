const { kvConfigured } = require("../lib/kv.js");
const { readSiteStats } = require("../lib/site-stats.js");
const { countKnown } = require("../lib/known-visitors.js");

// Only in the Authorization header, never in the URL.
function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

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
  const [stats, known] = await Promise.all([readSiteStats(), countKnown()]);
  res.status(200).json({ ...stats, known });
};
