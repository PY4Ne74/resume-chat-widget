// Sends an alert to Rob's phone and computers when a visitor asks to talk now.
// Names here say phone, but a browser on a Mac signs up the same way.
//
// Uses Web Push, the standard way a site notifies a phone or a browser even
// when it isn't open: free, with no extra account or app. The signing key is
// made on first use and kept in the same private storage as everything else,
// so there is no key to copy anywhere. Written with Node's own crypto to keep this project
// free of dependencies (RFC 8291 for the encryption, RFC 8292 for the signing).
const crypto = require("crypto");
const { claimOnce, kvCommand, kvConfigured } = require("./kv.js");

const APP_ORIGIN = "https://resume-chat-widget.vercel.app";
const SITE_ORIGINS = ["https://robert-lamb.com", "https://www.robert-lamb.com"];

const KEY_NAME = "phone:signing-key";
const PHONES_KEY = "phone:subscriptions";
const MAX_PHONES = 5;

const SEND_TIMEOUT_MS = 2500;
const MAX_WAIT_MS = 6000; // room for a second try
// A phone that is off or offline still gets the alert later, and it then says
// when the click was (public/phone-sw.js).
const KEEP_TRYING_SECONDS = 24 * 60 * 60;
// Rob would rather have too many alerts than miss one, so the only limit is
// for a flood of fake clicks: after this many in an hour, one a minute.
const FLOOD_PER_HOUR = 40;
const FLOOD_GAP_SECONDS = 60;

// The only services phones and browsers hand out addresses for.
const PUSH_HOSTS = /(^|\.)(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

const b64 = (buffer) => Buffer.from(buffer).toString("base64url");
const unb64 = (text) => Buffer.from(String(text), "base64url");

// ---- Signing key ----

let cachedKey = null;
async function signingKey() {
  if (cachedKey) return cachedKey;
  let raw = await kvCommand("GET", KEY_NAME);
  if (!raw) {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    // Two first visits at once must end up with the same key.
    await kvCommand("SET", KEY_NAME, JSON.stringify(privateKey.export({ format: "jwk" })), "NX");
    raw = await kvCommand("GET", KEY_NAME);
  }
  const jwk = JSON.parse(raw);
  cachedKey = {
    privateKey: crypto.createPrivateKey({ key: jwk, format: "jwk" }),
    publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x), unb64(jwk.y)])),
  };
  return cachedKey;
}

function authorization(endpoint, key, now = Date.now()) {
  const head = b64(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const body = b64(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: APP_ORIGIN,
  }));
  const signature = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: key.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${body}.${b64(signature)}, k=${key.publicKey}`;
}

// ---- Encryption ----

const hkdf = (secret, salt, info, length) => Buffer.from(crypto.hkdfSync("sha256", secret, salt, info, length));

// `fixed` lets a test use the example values from the standard.
function encrypt(text, keys, fixed = {}) {
  const phoneKey = unb64(keys.p256dh);
  const ours = crypto.createECDH("prime256v1");
  if (fixed.privateKey) ours.setPrivateKey(fixed.privateKey);
  else ours.generateKeys();
  const ourKey = ours.getPublicKey();
  const salt = fixed.salt || crypto.randomBytes(16);

  const info = Buffer.concat([Buffer.from("WebPush: info\0"), phoneKey, ourKey]);
  const secret = hkdf(ours.computeSecret(phoneKey), unb64(keys.auth), info, 32);
  const contentKey = hkdf(secret, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdf(secret, salt, "Content-Encoding: nonce\0", 12);

  const cipher = crypto.createCipheriv("aes-128-gcm", contentKey, nonce);
  const sealed = Buffer.concat([cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  return Buffer.concat([salt, recordSize, Buffer.from([ourKey.length]), ourKey, sealed]);
}

// ---- Phones ----

const phoneId = (endpoint) => crypto.createHash("sha256").update(endpoint).digest("hex").slice(0, 32);

function validSubscription(sub) {
  try {
    const url = new URL(sub.endpoint);
    return url.protocol === "https:" && !url.port && PUSH_HOSTS.test(url.hostname) && sub.endpoint.length < 1000 &&
      unb64(sub.keys.p256dh).length === 65 && unb64(sub.keys.p256dh)[0] === 4 && unb64(sub.keys.auth).length === 16;
  } catch {
    return false;
  }
}

async function listPhones() {
  const values = (await kvCommand("HVALS", PHONES_KEY)) || [];
  return values.map((raw) => JSON.parse(raw));
}

// "iPhone", "Mac (Chrome)" and so on, for the list in the control room. An
// iPad calls itself a Mac, so what the page found out decides.
function deviceName(userAgent, computer) {
  const ua = String(userAgent || "");
  if (!computer) return /iPhone|iPod/.test(ua) ? "iPhone" : /Android/.test(ua) ? "Android phone" : /iPad|Macintosh/.test(ua) ? "iPad" : "Phone";
  const kind = /Macintosh/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows PC" : "Computer";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return browser ? `${kind} (${browser})` : kind;
}

const savePhone = (phone) => kvCommand("HSET", PHONES_KEY, phoneId(phone.endpoint), JSON.stringify(phone));

// Fills in the name of a device that signed up before names were kept.
async function namePhone(phone, name) {
  if (phone && !phone.name) await savePhone({ ...phone, name });
}

// The names only. The addresses never leave the server.
async function listDevices() {
  return (await listPhones())
    .sort((a, b) => (a.addedAt < b.addedAt ? -1 : 1))
    .map((phone) => phone.name || (phone.computer ? "Computer" : "Phone"));
}

async function addPhone(sub, computer, name) {
  const phone = {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    computer: Boolean(computer),
    name,
    addedAt: new Date().toISOString(),
  };
  await savePhone(phone);
  const extra = (await listPhones()).sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1)).slice(MAX_PHONES);
  await Promise.all(extra.map((old) => removePhone(old.endpoint)));
}

async function findPhone(endpoint) {
  const raw = await kvCommand("HGET", PHONES_KEY, phoneId(String(endpoint)));
  return raw ? JSON.parse(raw) : null;
}

const removePhone = (endpoint) => kvCommand("HDEL", PHONES_KEY, phoneId(String(endpoint)));

// ---- Sending ----

// One try. "gone" means the phone removed the app or turned its alerts off.
async function trySend(phone, text) {
  try {
    const res = await fetch(phone.endpoint, {
      method: "POST",
      headers: {
        Authorization: authorization(phone.endpoint, await signingKey()),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(KEEP_TRYING_SECONDS),
        Urgency: "high",
      },
      body: encrypt(text, phone.keys),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (res.ok) return "sent";
    console.error("Phone alert refused:", res.status);
    return res.status === 404 || res.status === 410 ? "gone" : "failed";
  } catch (err) {
    console.error("Phone alert failed:", err.name);
    return "failed";
  }
}

// Tries twice. After a slow first try that can mean the same alert twice,
// which is better than none. Gives "sent", "failed" or "gone". The
// words are in public/phone-sw.js, because only the phone knows whether the
// alert arrived late.
async function send(phone, details) {
  const text = JSON.stringify({ ...details, computer: Boolean(phone.computer) });
  let result = await trySend(phone, text);
  if (result === "failed") result = await trySend(phone, text);
  if (result === "gone") await removePhone(phone.endpoint);
  return result;
}

const sendTest = (phone) => send(phone, { type: "test" });

// Tests every device at once and gives their names by how it went.
async function testAll() {
  const results = { sent: [], failed: [], gone: [] };
  await Promise.all((await listPhones()).map(async (phone) => {
    results[await sendTest(phone)].push(phone.name || (phone.computer ? "Computer" : "Phone"));
  }));
  return results;
}

// "your homepage" or "robert-lamb.com/portfolio", without anything after a ?
// or #, which can hold a visitor's own tracking details.
function pageName(page) {
  try {
    const url = new URL(page);
    if (!SITE_ORIGINS.includes(url.origin)) return null;
    let path = url.pathname.replace(/\/+$/, "");
    try { path = decodeURIComponent(path); } catch { /* keep it as sent */ }
    path = path.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, "");
    if (!path) return "your homepage";
    return `robert-lamb.com${path.length > 80 ? `${path.slice(0, 79)}…` : path}`;
  } catch {
    return null;
  }
}

// True only while fake clicks are pouring in. If it can't tell, it says no.
async function isFlood(now) {
  try {
    const hour = `phone:count:${Math.floor(now / 3600000)}`;
    const count = await kvCommand("INCR", hour);
    if (count === 1) await kvCommand("EXPIRE", hour, 7200);
    return count > FLOOD_PER_HOUR && !(await claimOnce("phone:flood", FLOOD_GAP_SECONDS));
  } catch (err) {
    console.error("Phone alert count failed:", err.name);
    return false;
  }
}

// Every click from the website counts, also when Rob is set to away: a tab
// that was asleep can still show the button.
async function alertPhones({ headers, page, now }) {
  if (!kvConfigured() || process.env.VERCEL_ENV === "preview") return;
  if (!SITE_ORIGINS.includes(headers.origin)) return;
  const phones = await listPhones().catch(listPhones);
  if (!phones.length || (await isFlood(now))) return;
  await Promise.all(phones.map((phone) => send(phone, { type: "click", at: now, where: pageName(page) })));
}

// Never throws and never takes longer than MAX_WAIT_MS.
async function alertClick({ headers, page, now = Date.now() }) {
  let timer;
  const work = alertPhones({ headers: headers || {}, page, now })
    .catch((err) => console.error("Phone alert failed:", err.name));
  await Promise.race([work, new Promise((done) => { timer = setTimeout(done, MAX_WAIT_MS); })]);
  clearTimeout(timer);
}

module.exports = {
  addPhone, alertClick, authorization, deviceName, encrypt, findPhone, listDevices, namePhone, pageName, removePhone, sendTest, signingKey, testAll, validSubscription,
};
