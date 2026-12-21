// Sign in (admins: user ID and password; viewers: user ID and their own 6-digit PIN; conductors: the shared PIN), sign out, change password, and the current login.
import { q } from "../lib/db.js";
import { sendMail, mailReady } from "../lib/mail.js";
import { send, fail, who, setSession, renewSession, clearSession, hashPassword, checkPassword, ownerKeys, adminKey, idKey, isIdLogin, idShow, conductorAccount, CONDUCTOR_ID, newId, readBody } from "../lib/http.js";

const weakPw = p => p.length < 6 || /^(.)\1+$/.test(p) || ["123456", "1234567", "12345678", "654321", "password", "qwerty", "111111", "000000", "abcdef", "123123"].includes(p.toLowerCase());
const WEAK_MSG = "Use at least 6 characters, and nothing easy to guess like 123456 or the same character repeated.";
const weakPin6 = p => /^(\d)\1{5}$/.test(p) || ["123456", "234567", "345678", "456789", "654321", "987654", "012345", "121212", "112233"].includes(p);
const vpinKey = id => "vpin:" + id; // a viewer's PIN, kept as a slow salted hash in tk_settings
const weakPin = p => /^(\d)\1{3}$/.test(p) || ["1234", "2345", "3456", "4567", "5678", "6789", "4321", "9876", "0123"].includes(p);

// Wrong-password limit: after LOGIN_TRIES wrong passwords in a row, sign-in for that email is paused for LOCK_MINUTES.
const LOGIN_TRIES = 8, LOCK_MINUTES = 15;
async function loginLocked(email) {
  const r = await q(`select ceil(extract(epoch from (locked_until - now())) / 60) as mins from tk_login_fails where email = $1 and locked_until > now()`, [email]);
  return r[0] ? Math.max(1, Number(r[0].mins)) : 0;
}
async function loginFailed(email) {
  // Counts reset if the last wrong try was more than an hour ago.
  const r = await q(`insert into tk_login_fails (email, fails, last_at) values ($1, 1, now())
    on conflict (email) do update set fails = case when tk_login_fails.last_at < now() - interval '1 hour' then 1 else tk_login_fails.fails + 1 end, last_at = now()
    returning fails`, [email]);
  const fails = Number(r[0].fails);
  if (fails >= LOGIN_TRIES) {
    await q(`update tk_login_fails set fails = 0, locked_until = now() + interval '${LOCK_MINUTES} minutes' where email = $1`, [email]);
    return -1;
  }
  return LOGIN_TRIES - fails;
}
const clearLoginFails = email => q(`delete from tk_login_fails where email = $1`, [email]);

// Security emails: tell the person when their password or PIN changes, or when sign-in gets locked. Never blocks the action.
async function securityMail(email, name, subject, line) {
  if (!mailReady() || !email || isIdLogin(email)) return;
  const when = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
  const first = String(name || "").split(/\s+/)[0].replace(/[<>&]/g, "");
  const tail = "If this was you, there's nothing to do. If it wasn't, reset your password from the sign-in page (Forgot password?) and tell your admin straight away.";
  try {
    await sendMail({ to: email, subject: `VBS Ticket: ${subject}`,
      text: `Hi ${first},\n\n${line} (${when} IST)\n\n${tail}`,
      html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#18212b"><p>Hi ${first},</p><p>${line} <span style="color:#5c6977">(${when} IST)</span></p><p style="color:#5c6977">${tail}</p></div>` });
  } catch (e) { console.error("security mail", e); }
}
export default async function handler(req, res) {
  try {
    if (req.method === "GET") {
      const me = await who(req);
      if (!me) return fail(res, 401, "unauthenticated", "Not signed in");
      renewSession(req, res);
      return send(res, 200, { user: { id: me.id, name: me.name, email: isIdLogin(me.email) ? "" : me.email, login: isIdLogin(me.email) ? idShow(me.email) : "", isOwner: me.owner, member: me.member, admin: me.admin, conductor: me.id === CONDUCTOR_ID, mustChange: !!me.must_change } });
    }
    if (req.method !== "POST") return fail(res, 405, "bad_request", "Method not allowed");
    const body = await readBody(req), action = body.action;

    // Before signing in: has the first admin been set up, and has the admin set the conductors' PIN?
    if (action === "status") {
      await who(req);
      const keys = ownerKeys(), made = keys.length ? await q(`select 1 from tk_users where email = any($1::text[]) limit 1`, [keys]) : [];
      const pin = await q(`select 1 from tk_settings where key = 'conductor_pin'`);
      return send(res, 200, { adminReady: !!made.length, pinReady: !!pin.length });
    }
    // The first admin: only the user ID (or email) written in Vercel's OWNER_EMAILS setting can be set up, once.
    if (action === "adminsetup") {
      await who(req);
      const key = adminKey(body.login), name = String(body.name || "").trim().slice(0, 80), pw = String(body.password || "");
      if (!key || !ownerKeys().includes(key)) return fail(res, 403, "not_owner", "Use the admin user ID written in Vercel's OWNER_EMAILS setting.");
      if (!name) return fail(res, 400, "bad_request", "Enter your name.");
      if (pw.length < 8) return fail(res, 400, "bad_request", "Use a password of at least 8 characters.");
      if ((await q(`select 1 from tk_users where email = $1`, [key])).length) return fail(res, 409, "exists", "This admin is already set up. Sign in with its password.");
      const id = newId();
      await q(`insert into tk_users (id, email, name, pass) values ($1, $2, $3, $4)`, [id, key, name, await hashPassword(pw)]);
      setSession(res, id, true);
      return send(res, 200, { ok: true });
    }
    // Office sign-in: user ID (or email) and password, for admins and viewers (read only).
    if (action === "adminlogin") {
      await who(req);
      const key = adminKey(body.login), pw = String(body.password || "");
      if (!key) return fail(res, 400, "bad_request", "Enter your user ID.");
      const lockedFor = await loginLocked(key);
      if (lockedFor) return fail(res, 429, "locked", `Too many wrong passwords. Try again in ${lockedFor} minute${lockedFor === 1 ? "" : "s"}.`);
      const rows = await q(`select id, name, email, pass from tk_users where email = $1`, [key]);
      if (!rows[0] || !(await checkPassword(pw, rows[0].pass))) {
        const left = await loginFailed(key);
        if (left < 0) {
          if (rows[0]) await securityMail(key, rows[0].name, "sign-in paused after wrong passwords", `Someone entered a wrong password for your account ${LOGIN_TRIES} times, so sign-in is paused for ${LOCK_MINUTES} minutes.`);
          return fail(res, 429, "locked", `Too many wrong passwords. Sign-in is paused for ${LOCK_MINUTES} minutes.`);
        }
        return fail(res, 401, "bad_login", left <= 3 ? `User ID or password is wrong. ${left} ${left === 1 ? "try" : "tries"} left before sign-in is paused.` : "User ID or password is wrong.");
      }
      const role = ownerKeys().includes(key) ? "Admin" : (await q(`select data->>'role' as role from tk_docs where coll = 'appUsers' and not deleted and data->>'accountId' = $1 and data->>'status' = 'Active' limit 1`, [rows[0].id]))[0]?.role;
      if (role === "Viewer") return fail(res, 403, "viewer", "Viewers sign in with Viewer and their PIN.");
      if (role !== "Admin") return fail(res, 403, "not_admin", "This login isn't an admin, or it has been turned off. Conductors tap Conductor and enter the PIN.");
      await clearLoginFails(key);
      setSession(res, rows[0].id, body.remember !== false);
      return send(res, 200, { ok: true });
    }
    // Conductors: the one PIN the admin set for all conductors. 8 wrong PINs from one place pause it there for 15 minutes.
    if (action === "conductorpin") {
      await who(req);
      const pin = String(body.pin || ""), ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim();
      const key = "pin:" + ip;
      const lockedFor = await loginLocked(key);
      if (lockedFor) return fail(res, 429, "locked", `Too many wrong PINs. Try again in ${lockedFor} minute${lockedFor === 1 ? "" : "s"}.`);
      const row = (await q(`select value from tk_settings where key = 'conductor_pin'`))[0];
      if (!row) return fail(res, 400, "no_pin", "The admin hasn't set the conductor PIN yet.");
      if (!(await checkPassword(pin, row.value))) {
        const left = await loginFailed(key);
        if (left < 0) return fail(res, 429, "locked", `Too many wrong PINs. Wait ${LOCK_MINUTES} minutes, or ask the admin for the PIN.`);
        return fail(res, 401, "bad_pin", left <= 3 ? `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left.` : "Wrong PIN.");
      }
      await clearLoginFails(key);
      await conductorAccount();
      setSession(res, CONDUCTOR_ID, true);
      return send(res, 200, { ok: true });
    }
    // Viewers: their user ID (remembered on the phone after the first time) and their own 6-digit PIN, set by an admin.
    // 8 wrong PINs for one user ID pause it for 15 minutes.
    if (action === "viewerpin") {
      await who(req);
      const key = adminKey(body.login), pin = String(body.pin || "");
      if (!key) return fail(res, 400, "bad_request", "Enter your user ID.");
      const lk = "vpin:" + key, lockedFor = await loginLocked(lk);
      if (lockedFor) return fail(res, 429, "locked", `Too many wrong PINs. Try again in ${lockedFor} minute${lockedFor === 1 ? "" : "s"}.`);
      const u = (await q(`select id, name from tk_users where email = $1`, [key]))[0];
      const viewer = u && (await q(`select 1 from tk_docs where coll = 'appUsers' and not deleted and data->>'accountId' = $1 and data->>'status' = 'Active' and data->>'role' = 'Viewer' limit 1`, [u.id])).length;
      const h = viewer ? (await q(`select value from tk_settings where key = $1`, [vpinKey(u.id)]))[0]?.value : null;
      if (viewer && !h) return fail(res, 400, "no_pin", "Your PIN isn't set yet. Ask the admin.");
      if (!h || !(await checkPassword(pin, h))) {
        const left = await loginFailed(lk);
        if (left < 0) return fail(res, 429, "locked", `Too many wrong PINs. Sign-in is paused for ${LOCK_MINUTES} minutes.`);
        return fail(res, 401, "bad_pin", left <= 3 ? `User ID or PIN is wrong. ${left} ${left === 1 ? "try" : "tries"} left.` : "User ID or PIN is wrong.");
      }
      await clearLoginFails(lk);
      setSession(res, u.id, body.remember !== false);
      return send(res, 200, { ok: true, name: u.name, login: idShow(key) });
    }
    if (action === "logout") { clearSession(res); return send(res, 200, { ok: true }); }

    const me = await who(req);
    if (!me) return fail(res, 401, "unauthenticated", "Not signed in");
    // The admin sets (or changes) the conductors' PIN. Conductor phones signed in with the old PIN are signed out.
    if (action === "conductorpinset") {
      if (!me.admin) return fail(res, 403, "permission_denied", "Only an admin can set the conductor PIN.");
      const pin = String(body.pin || "");
      if (!/^\d{4}$/.test(pin)) return fail(res, 400, "bad_request", "The PIN must be 4 digits.");
      if (weakPin(pin)) return fail(res, 400, "bad_request", "That PIN is too easy to guess. Avoid 1234 or the same digit four times.");
      await q(`insert into tk_settings (key, value, at) values ('conductor_pin', $1, now()) on conflict (key) do update set value = excluded.value, at = now()`, [await hashPassword(pin)]);
      return send(res, 200, { ok: true });
    }
    // Hand-over during a trip: the admin who took the conductor's machine gives it back (the conductor login, no PIN).
    if (action === "handback") {
      if (!me.admin) return fail(res, 403, "permission_denied", "Only an admin can give the machine back.");
      if (!(await q(`select 1 from tk_settings where key = 'conductor_pin'`)).length) return fail(res, 400, "no_pin", "Set the conductor PIN first.");
      await conductorAccount();
      setSession(res, CONDUCTOR_ID, true);
      return send(res, 200, { ok: true });
    }
    // Change your own password (the current one is not asked right after another admin set a starting password).
    if (action === "password") {
      if (me.id === CONDUCTOR_ID) return fail(res, 400, "bad_request", "Conductors use the PIN.");
      const next = String(body.next || "");
      if (weakPw(next)) return fail(res, 400, "bad_request", WEAK_MSG);
      if (!me.must_change) {
        const cur = await q(`select pass from tk_users where id = $1`, [me.id]);
        if (!(await checkPassword(String(body.current || ""), cur[0]?.pass || ""))) return fail(res, 401, "bad_login", "Your current password is wrong.");
      }
      await q(`update tk_users set pass = $2, must_change = false where id = $1`, [me.id, await hashPassword(next)]);
      await clearLoginFails(me.email);
      await securityMail(me.email, me.name, "your password was changed", "Your password was changed from inside the app.");
      return send(res, 200, { ok: true });
    }
    // An admin creates another admin's login (user ID and starting password), or sets a new starting password for one. With
    // body.account (the login already linked to the user) its user ID can also be changed. The person chooses their own
    // password at the next sign-in. Returns the login's id, which the user list links to the user.
    if (action === "idset") {
      if (!me.admin) return fail(res, 403, "permission_denied", "Only an admin can set up logins.");
      const key = idKey(body.login), name = String(body.name || "").trim().slice(0, 80), pw = String(body.password || "");
      if (!key) return fail(res, 400, "bad_request", "Enter a 10-digit mobile number, or a user ID of 4 to 20 letters and digits starting with a letter.");
      if (weakPw(pw)) return fail(res, 400, "bad_request", "Starting password: " + WEAK_MSG.charAt(0).toLowerCase() + WEAK_MSG.slice(1));
      const had = await q(`select id from tk_users where email = $1`, [key]);
      const acct = String(body.account || ""), mine = acct ? (await q(`select id, email from tk_users where id = $1`, [acct]))[0] : null;
      if (had[0] && mine && had[0].id !== mine.id) return fail(res, 409, "exists", `${idShow(key)} is already used by another login.`);
      let id = had[0]?.id || (mine && isIdLogin(mine.email) ? mine.id : "");
      const hp = await hashPassword(pw);
      if (id) await q(`update tk_users set email = $2, pass = $3, must_change = true${name ? ", name = $4" : ""} where id = $1`, name ? [id, key, hp, name] : [id, key, hp]);
      else { if (!name) return fail(res, 400, "bad_request", "Enter the person's name."); id = newId(); await q(`insert into tk_users (id, email, name, pass, must_change) values ($1, $2, $3, $4, true)`, [id, key, name, hp]); }
      await clearLoginFails(key);
      return send(res, 200, { ok: true, id, login: idShow(key), existed: !!had[0] || !!mine });
    }
    // An admin adds a viewer (name and user ID), or sets a new PIN for one (body.account: the viewer's login). Viewers have
    // no password: the PIN is how they sign in.
    if (action === "viewerset") {
      if (!me.admin) return fail(res, 403, "permission_denied", "Only an admin can set up viewers.");
      const pin = String(body.pin || ""), name = String(body.name || "").trim().slice(0, 80), acct = String(body.account || "");
      if (!/^\d{6}$/.test(pin)) return fail(res, 400, "bad_request", "The PIN must be 6 digits.");
      if (weakPin6(pin)) return fail(res, 400, "bad_request", "That PIN is too easy to guess. Avoid 123456 or the same digit six times.");
      let id = "", login = "";
      if (acct) { const r = (await q(`select id, email from tk_users where id = $1`, [acct]))[0]; if (!r) return fail(res, 404, "not_found", "That viewer's login wasn't found."); id = r.id; login = idShow(r.email); }
      else {
        const key = idKey(body.login);
        if (!key) return fail(res, 400, "bad_request", "Enter a 10-digit mobile number, or a user ID of 4 to 20 letters and digits starting with a letter.");
        if (!name) return fail(res, 400, "bad_request", "Enter the person's name.");
        if ((await q(`select 1 from tk_users where email = $1`, [key])).length) return fail(res, 409, "exists", `${idShow(key)} is already used by another login.`);
        id = newId(); login = idShow(key);
        await q(`insert into tk_users (id, email, name, pass, must_change) values ($1, $2, $3, $4, false)`, [id, key, name, await hashPassword(newId() + newId())]); // no usable password
      }
      await q(`insert into tk_settings (key, value, at) values ($1, $2, now()) on conflict (key) do update set value = excluded.value, at = now()`, [vpinKey(id), await hashPassword(pin)]);
      return send(res, 200, { ok: true, id, login });
    }
    if (action === "profiles") {
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).slice(0, 500);
      if (!ids.length) return send(res, 200, { profiles: {} });
      const rows = await q(`select id, name, email from tk_users where id = any($1::text[])`, [ids]);
      return send(res, 200, { profiles: Object.fromEntries(rows.map(r => [r.id, { name: me.member ? `${r.name} (${isIdLogin(r.email) ? idShow(r.email) : r.email})` : r.name }])) });
    }
    return fail(res, 400, "bad_request", "Unknown action");
  } catch (e) {
    console.error(e);
    return fail(res, e.status || 500, "unavailable", e.status ? e.message : "Server error");
  }
}
