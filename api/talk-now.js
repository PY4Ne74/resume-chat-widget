const { kvConfigured, getAvailability, recordTalkNowPing, switchOffForCall } = require("../lib/kv.js");
const { alertClick } = require("../lib/phone-alerts.js");
const { hubspotOn } = require("../lib/hubspot.js");
const { VISITOR, visitorClicked } = require("../lib/known-visitors.js");
const { SITE_ORIGINS } = require("../lib/site-stats.js");

const MAX_PAGE_LENGTH = 300;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 10; // several people can share one office address
const HUBSPOT_WAIT_MS = 8000;

// Same in-memory, per-instance approach as api/chat.js — proportionate for a
// personal resume site, just stops a script from spamming pings.
const rateLimitStore = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const recent = (rateLimitStore.get(ip) || []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  recent.push(now);
  rateLimitStore.set(ip, recent);
  return recent.length > RATE_LIMIT_MAX_REQUESTS;
}

function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function setCors(res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || "*";
  res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

// Only a click from the website counts, so nothing else can switch Rob off.
// Tried twice, because without it the button would stay up.
async function hideButton(req, available) {
  if (!available || !SITE_ORIGINS.includes(req.headers.origin) || process.env.VERCEL_ENV === "preview") return;
  await switchOffForCall().catch(switchOffForCall).catch((err) => console.error("talk-now could not hide the button:", err.name));
}

module.exports = async (req, res) => {
  setCors(res);

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    res.status(429).json({ error: "Too many requests" });
    return;
  }

  const { page, visitor } = req.body || {};
  const safePage = typeof page === "string" ? page.slice(0, MAX_PAGE_LENGTH) : null;

  let available = false;
  let duringCall = false;
  try {
    if (kvConfigured()) {
      const status = await getAvailability();
      available = Boolean(status.available);
      duringCall = !available && Boolean(status.call);
    }
  } catch (err) {
    console.error("talk-now availability check failed:", err);
  }

  // Record the click regardless of availability — Rob still wants to see a
  // missed attempt in the control room. One during a call is no missed
  // attempt: that visitor is on the way into the same room. The website opens the Meet before it
  // sends this request and doesn't wait for the answer, so finishing both
  // first costs the visitor nothing, and Vercel may stop work left for after
  // the answer. Neither one throws, and the alert has its own time limit.
  const [ping] = await Promise.all([
    recordTalkNowPing({ page: safePage, wasAvailable: available || duringCall, ...(duringCall ? { duringCall } : {}), ip }),
    alertClick({ headers: req.headers, page: safePage }),
    hideButton(req, available),
  ]);

  // A visitor HubSpot already knows gets the click on their contact too. Last,
  // so the control room and the alerts never wait for HubSpot.
  if (ping && hubspotOn() && typeof visitor === "string" && VISITOR.test(visitor)) {
    let timer;
    await Promise.race([
      visitorClicked(visitor, ping).catch((err) => {
        console.error("talk-now HubSpot step failed:", err.status === undefined ? err.name : err.status);
      }),
      new Promise((done) => { timer = setTimeout(done, HUBSPOT_WAIT_MS); }),
    ]);
    clearTimeout(timer);
  }

  res.status(200).json({ available });
};
