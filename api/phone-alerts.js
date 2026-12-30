// Turns alerts on and off for one phone or computer, from public/phone.html. Turning them on takes the control room password. After
// that a phone is known by its own push address, which only it and we have, so
// the app never has to keep the password.
const { claimOnce, getAvailability, kvConfigured, listTalkNowPings } = require("../lib/kv.js");
const { addPhone, findPhone, pageName, removePhone, sendTest, signingKey, validSubscription } = require("../lib/phone-alerts.js");

// Only in the Authorization header, never in the URL.
function isAuthorized(req) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected) return false;
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "") === expected;
}

async function statusFor(phone) {
  if (!phone) return { on: false };
  const [{ available }, pings] = await Promise.all([getAvailability(), listTalkNowPings(1)]);
  const last = pings[0];
  return {
    on: true,
    available: Boolean(available),
    last: last ? { page: pageName(last.page), timestamp: last.timestamp } : null,
  };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET" && req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }
  if (!kvConfigured()) {
    res.status(503).json({ error: "Storage is not set up" });
    return;
  }

  try {
    // Public by design: a phone needs it to sign up, and it opens nothing.
    if (req.method === "GET") {
      res.status(200).json({ publicKey: (await signingKey()).publicKey });
      return;
    }

    const { action, subscription, endpoint, computer } = req.body || {};

    if (action === "on") {
      if (!isAuthorized(req)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
      if (!validSubscription(subscription)) {
        res.status(400).json({ error: "Not a phone address we can use" });
        return;
      }
      await addPhone(subscription, computer === true);
      res.status(200).json(await statusFor(subscription));
      return;
    }

    const phone = typeof endpoint === "string" ? await findPhone(endpoint) : null;

    if (action === "status") {
      res.status(200).json(await statusFor(phone));
    } else if (action === "off") {
      if (phone) await removePhone(endpoint);
      res.status(200).json({ on: false });
    } else if (action === "test") {
      if (!phone) {
        res.status(404).json({ error: "Alerts are off on this phone" });
      } else if (!(await claimOnce("phone:test", 5))) {
        res.status(429).json({ error: "Too many requests" });
      } else {
        res.status(200).json({ sent: await sendTest(phone) });
      }
    } else {
      res.status(400).json({ error: "Unknown action" });
    }
  } catch (err) {
    console.error("phone-alerts endpoint error:", err.name);
    res.status(500).json({ error: "Something went wrong" });
  }
};
