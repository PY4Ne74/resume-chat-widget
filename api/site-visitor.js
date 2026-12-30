const { hubspotOn } = require("../lib/hubspot.js");
const { kvConfigured } = require("../lib/kv.js");
const { VISITOR, visitorSeen } = require("../lib/known-visitors.js");
const { SITE_ORIGINS, BOTS, tooMany } = require("../lib/site-stats.js");

const MAX_WAIT_MS = 8000;

// The website sends HubSpot's own ID for this browser here, in the body so it
// never shows up in an address or a log. The answer is always the same empty
// one: it never says whether HubSpot knows the visitor.
module.exports = async (req, res) => {
  const headers = req.headers || {};
  const ours = SITE_ORIGINS.includes(headers.origin);
  if (ours) res.setHeader("Access-Control-Allow-Origin", headers.origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Cache-Control", "no-store");
  try {
    const visitor = typeof req.body === "string" ? req.body.trim() : "";
    const browser = String(headers["user-agent"] || "");
    const ip = String(headers["x-forwarded-for"] || "").split(",")[0].trim();
    if (req.method === "POST" && ours && hubspotOn() && kvConfigured() && VISITOR.test(visitor) && browser && !BOTS.test(browser) && ip && !tooMany(`visitor ${ip}`, Date.now())) {
      let timer;
      await Promise.race([visitorSeen(visitor), new Promise((done) => { timer = setTimeout(done, MAX_WAIT_MS); })]).finally(() => clearTimeout(timer));
    }
  } catch (err) {
    console.error("site visitor failed:", err.name);
  }
  res.status(204).end();
};
