// Who may move the Talk now switch through Claude (api/claude.js).
//
// Rob approves Claude once, with the control room password. From then on
// Claude holds a key of its own that opens only the switch. There is one
// approval at a time, kept under GRANT_KEY, and every key belongs to it, so
// removing that one record turns Claude off at once. Only hashes of keys are
// stored.
const crypto = require("crypto");
const { claimOnce, getRecords, kvCommand } = require("./kv.js");

const GRANT_KEY = "claude:grant";
const TRIES_KEY = "claude:tries";
const CODE_SECONDS = 60;
const ACCESS_SECONDS = 60 * 60;
const IDLE_SECONDS = 90 * 24 * 60 * 60; // unused this long, the approval lapses
const OLD_KEY_SECONDS = 2 * 60; // a renewed key still works this long, in case the answer got lost
const MAX_TRIES = 10;
const TRIES_SECONDS = 15 * 60;

const hash = (text) => crypto.createHash("sha256").update(text).digest("base64url");
const newSecret = () => crypto.randomBytes(32).toString("base64url");
const keyFor = (kind, secret) => `claude:${kind}:${hash(String(secret))}`;
const save = (key, value, seconds, ...more) => kvCommand("SET", key, JSON.stringify(value), "EX", seconds, ...more);

function isPassword(given) {
  const expected = process.env.DASHBOARD_PASSWORD;
  if (!expected || typeof given !== "string") return false;
  return crypto.timingSafeEqual(Buffer.from(hash(given)), Buffer.from(hash(expected)));
}

// "ok", "wrong", or "locked" after too many wrong passwords in a row.
async function checkPassword(given) {
  await kvCommand("SET", TRIES_KEY, "0", "EX", TRIES_SECONDS, "NX");
  if ((await kvCommand("INCR", TRIES_KEY)) > MAX_TRIES) return "locked";
  if (!isPassword(given)) return "wrong";
  await kvCommand("DEL", TRIES_KEY);
  return "ok";
}

// A one-time code that Claude swaps for its keys. `details` comes back then.
async function makeCode(details) {
  const code = newSecret();
  await save(keyFor("code", code), details, CODE_SECONDS);
  return code;
}

async function useCode(code) {
  const key = keyFor("code", code);
  if (!(await claimOnce(`${key}:used`, CODE_SECONDS))) return null;
  const [details] = await getRecords([key]);
  await kvCommand("DEL", key);
  return details;
}

async function makeKeys(grantId) {
  const access = newSecret();
  const refresh = newSecret();
  await save(keyFor("access", access), { grant: grantId }, ACCESS_SECONDS);
  await save(keyFor("refresh", refresh), { grant: grantId }, IDLE_SECONDS);
  return { access, refresh, seconds: ACCESS_SECONDS };
}

// A new approval replaces the one before it.
async function startGrant() {
  const grant = { id: newSecret(), since: new Date().toISOString() };
  await save(GRANT_KEY, grant, IDLE_SECONDS);
  return makeKeys(grant.id);
}

async function isCurrent(record) {
  const [grant] = record ? await getRecords([GRANT_KEY]) : [];
  return Boolean(grant && grant.id === record.grant);
}

async function renewKeys(refresh) {
  const key = keyFor("refresh", refresh);
  const [record] = await getRecords([key]);
  if (!(await isCurrent(record))) return null;
  if (!record.used) await save(key, { ...record, used: true }, OLD_KEY_SECONDS);
  await kvCommand("EXPIRE", GRANT_KEY, IDLE_SECONDS);
  return makeKeys(record.grant);
}

async function mayUseSwitch(access) {
  if (!access) return false;
  const [record] = await getRecords([keyFor("access", access)]);
  return isCurrent(record);
}

// For the control room: since when Claude has access, or null.
async function connectedSince() {
  const [grant] = await getRecords([GRANT_KEY]);
  return grant ? grant.since : null;
}

async function disconnect() {
  await kvCommand("DEL", GRANT_KEY);
}

module.exports = { checkPassword, connectedSince, disconnect, hash, isPassword, makeCode, mayUseSwitch, renewKeys, startGrant, useCode };
