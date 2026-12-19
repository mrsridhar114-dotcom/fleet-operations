import { accessOf } from "./access.js";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { q, ensureSchema } from "./db.js";

const scrypt = promisify(crypto.scrypt);
const COOKIE = "vt_session";
const DAYS = 180;          // "Keep me signed in": renewed on every visit, so an active phone stays signed in
const SHORT_HOURS = 12;    // not ticked: ends when the app or browser closes, and after 12 hours at most

export function send(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}
export const fail = (res, status, code, error) => send(res, status, { code, error });

function secret() {
  const s = process.env.SESSION_SECRET || "";
  if (s.length < 32) throw Object.assign(new Error("SESSION_SECRET must be at least 32 characters"), { status: 500 });
  return s;
}
const b64u = b => Buffer.from(b).toString("base64url");
const sign = v => crypto.createHmac("sha256", secret()).update(v).digest("base64url");

export function setSession(res, userId, remember = true) {
  const body = b64u(JSON.stringify({ u: userId, t: Date.now(), e: Date.now() + (remember ? DAYS * 864e5 : SHORT_HOURS * 36e5), r: remember ? 1 : 0 }));
  const secure = process.env.VERCEL ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${COOKIE}=${body}.${sign(body)}; Path=/; HttpOnly; SameSite=Lax${remember ? `; Max-Age=${DAYS * 86400}` : ""}${secure}`);
}
// Push a remembered sign-in forward when it is more than a day old, so people who use the app keep their sign-in.
export function renewSession(req, res) {
  const s = readSession(req);
  if (s && s.r !== 0 && s.e - Date.now() < (DAYS - 1) * 864e5) setSession(res, s.u, true);
}
export function clearSession(res) {
  res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
function readSession(req) {
  const raw = (req.headers.cookie || "").split(/;\s*/).find(c => c.startsWith(COOKIE + "="));
  if (!raw) return null;
  const [body, mac] = raw.slice(COOKIE.length + 1).split(".");
  if (!body || !mac) return null;
  const want = sign(body);
  if (want.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(mac))) return null;
  try { const s = JSON.parse(Buffer.from(body, "base64url").toString()); return s.e > Date.now() && s.u ? s : null; } catch { return null; }
}

export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}
export async function checkPassword(pw, stored) {
  const [kind, salt, key] = String(stored).split("$");
  if (kind !== "scrypt") return false;
  const got = await scrypt(pw, Buffer.from(salt, "base64"), 64), want = Buffer.from(key, "base64");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Logins without an email: a user ID such as SRIDHAR (kept as "u:" + the ID in capitals), or an older 10-digit mobile
// number ("m:" + digits), in place of the email.
export const idKey = v => { const t = String(v || "").trim(); if (/^[\d\s+-]+$/.test(t)) { const d = t.replace(/\D/g, "").slice(-10); return d.length === 10 ? "m:" + d : ""; }
  return /^[A-Za-z][A-Za-z0-9]{3,19}$/.test(t) ? "u:" + t.toUpperCase() : ""; };
export const isIdLogin = e => /^[mu]:/.test(String(e || ""));
export const idShow = e => String(e || "").slice(2);
// What an admin types as the user ID: a user ID, or an email address.
export const adminKey = v => { const t = String(v || "").trim(); return t.includes("@") ? t.toLowerCase() : idKey(t); };
// Owners: the user IDs (or emails) in OWNER_EMAILS. They are always Admin.
export const ownerKeys = () => (process.env.OWNER_EMAILS || "").split(",").map(adminKey).filter(Boolean);

// All conductors share one login, opened with the PIN the admin sets. Its user record (role Conductor) is made on first use.
export const CONDUCTOR_ID = "conductor";
export async function conductorAccount() {
  await q(`insert into tk_users (id, email, name, pass) values ($1, 'c:conductor', 'Conductor', '-') on conflict (id) do nothing`, [CONDUCTOR_ID]);
  await q(`insert into tk_docs (coll, id, data, ver) values ('appUsers', $1, $2::jsonb, nextval('tk_ver')) on conflict (coll, id) do update set data = excluded.data, ver = excluded.ver, deleted = false where tk_docs.deleted or tk_docs.data->>'role' is distinct from 'Conductor' or tk_docs.data->>'status' is distinct from 'Active'`,
    [CONDUCTOR_ID, JSON.stringify({ id: CONDUCTOR_ID, accountId: CONDUCTOR_ID, name: "Conductor", role: "Conductor", status: "Active", shared: true })]);
}

// Who is calling, and what they may do. Owners (OWNER_EMAILS) can do everything. Anyone else needs an Active user in the
// user list linked to their login: another admin, or the shared conductor login.
export async function who(req) {
  await ensureSchema();
  const sess = readSession(req), uid = sess?.u;
  if (!uid) return null;
  // A conductor phone stays signed in until the admin changes the PIN.
  if (uid === CONDUCTOR_ID) {
    const pin = (await q(`select extract(epoch from at) * 1000 as at from tk_settings where key = 'conductor_pin'`))[0];
    if (!pin || !sess.t || sess.t < Number(pin.at)) return null;
  }
  const rows = await q(`select id, email, name, must_change from tk_users where id = $1`, [uid]);
  const user = rows[0];
  if (!user) return null;
  const owner = ownerKeys().includes(user.email);
  let member = owner, admin = owner, rec = null;
  if (!owner) {
    const r = await q(`select data from tk_docs where coll = 'appUsers' and not deleted and data->>'accountId' = $1 and data->>'status' = 'Active' limit 1`, [user.id]);
    rec = r[0]?.data || null;
    member = !!rec; admin = rec?.role === "Admin";
  }
  return { ...user, owner, member, admin, access: accessOf(owner, rec) };
}

export function newId(n = 20) { return crypto.randomBytes(Math.max(16, n)).toString("base64url").replace(/[-_]/g, "").slice(0, n).padEnd(n, "0"); }

// Vercel parses JSON request bodies into req.body.
export async function readBody(req) {
  const b = req.body;
  if (typeof b === "string") { try { return JSON.parse(b || "{}"); } catch { return {}; } }
  if (Buffer.isBuffer(b)) { try { return JSON.parse(b.toString() || "{}"); } catch { return {}; } }
  return b && typeof b === "object" ? b : {};
}
