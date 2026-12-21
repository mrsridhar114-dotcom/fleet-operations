// VBS Ticket's own records: buses, conductors, routes and fares, settings, users and each bus trip's tickets, as JSON
// documents in one table of VBS Ticket's own database. Clients pull changes with "sync" (by version number) and write one
// document at a time. When a conductor's trip is saved as closed, its amount is sent to Fleet Operations (lib/link.js).
import { q } from "../lib/db.js";
import { send, fail, who, readBody } from "../lib/http.js";
import { canWrite, readScope, ownOnly } from "../lib/access.js";
import { pushTrip, needsPush } from "../lib/link.js";

const COLL = /^[A-Za-z0-9_]{1,64}$/, ID = /^[A-Za-z0-9_\-:.@]{1,200}$/;
const MAX_DOC = 256 * 1024;
const KEEP_DAYS = 30; // deleted records can be restored for this long
const SERVER_FIELDS = ["sheet", "sheetAt", "sheetTries"]; // on a trip: set by the server only

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return fail(res, 405, "bad_request", "Method not allowed");
    const me = await who(req);
    if (!me) return fail(res, 401, "unauthenticated", "Not signed in");
    if (!me.member) return fail(res, 403, "permission_denied", "This login has no access. Ask the admin.");
    const b = await readBody(req), op = b.op;

    if (op === "sync") {
      const since = Math.max(0, Number(b.since) || 0), limit = Math.min(5000, Math.max(100, Number(b.limit) || 3000));
      const rows = await q(`select coll, id, data, deleted, ver from tk_docs where ver > $1 order by ver limit $2`, [since, limit]);
      const out = rows.map(r => ({ c: r.coll, id: r.id, d: r.deleted || !ownOnly(me.access, r.coll, r.data, me) ? null : r.data, v: Number(r.ver) }));
      return send(res, 200, { rows: out, more: out.length === limit, ver: out.length ? out[out.length - 1].v : since, scope: readScope(me.access) });
    }

    if (op === "set" || op === "update" || op === "delete") {
      const coll = String(b.coll || ""), id = String(b.id || "");
      if (!COLL.test(coll) || !ID.test(id)) return fail(res, 400, "invalid_argument", "Bad collection or id");
      const cur = await q(`select data from tk_docs where coll = $1 and id = $2 and not deleted`, [coll, id]);
      const prev = cur[0]?.data || null;
      if (op === "delete") {
        if (!prev) return send(res, 200, { ok: true, ver: 0 });
        const why = canWrite(me.access, me, op, coll, id, prev, null);
        if (why) return fail(res, 403, "permission_denied", why);
        // The record goes to the recycle bin first, so an admin can bring it back for 30 days.
        await q(`insert into tk_trash (coll, id, data, deleted_by, deleted_by_name) values ($1, $2, $3::jsonb, $4, $5)`, [coll, id, JSON.stringify(prev), me.id, me.name || me.email]);
        await q(`delete from tk_trash where deleted_at < now() - interval '${KEEP_DAYS} days'`);
        const r = await q(`update tk_docs set deleted = true, data = '{}'::jsonb, ver = nextval('tk_ver'), updated_at = now() where coll = $1 and id = $2 returning ver`, [coll, id]);
        return send(res, 200, { ok: true, ver: Number(r[0]?.ver || 0) });
      }
      const data = b.data && typeof b.data === "object" && !Array.isArray(b.data) ? b.data : null;
      if (!data) return fail(res, 400, "invalid_argument", "Data must be an object");
      let next = op === "update" ? { ...(prev || {}), ...data } : { ...data };
      // A trip's link fields belong to the server: whatever the phone sends, the server's own values are kept.
      if (coll === "ticketTrips") for (const k of SERVER_FIELDS) { if (prev && k in prev) next[k] = prev[k]; else delete next[k]; }
      const why = canWrite(me.access, me, op, coll, id, prev, next);
      if (why) return fail(res, 403, "permission_denied", why);
      // After the admin started fresh, a trip opened before that (sent late by a machine) is not taken back in.
      if (coll === "ticketTrips" && !prev && next.openedAt) {
        const r0 = (await q(`select data->>'resetAt' as at from tk_docs where coll = 'appMeta' and id = 'ticketing' and not deleted`))[0];
        if (r0?.at && String(next.openedAt) < String(r0.at)) return fail(res, 409, "reset", "The office started fresh after this trip.");
      }
      const json = JSON.stringify(next);
      if (Buffer.byteLength(json) > MAX_DOC) return fail(res, 400, "invalid_argument", "Record is larger than 256 KB");
      const r = await q(`insert into tk_docs (coll, id, data, ver, deleted) values ($1, $2, $3::jsonb, nextval('tk_ver'), false)
        on conflict (coll, id) do update set data = excluded.data, ver = excluded.ver, deleted = false, updated_at = now() returning ver`, [coll, id, json]);
      // A trip that has just closed: send its amount to Fleet Operations now. If that fails, the trip says so and the
      // office can send it again; the phone's save has already succeeded either way.
      if (coll === "ticketTrips" && needsPush(prev, next)) await pushTrip(id).catch(e => console.error("link", e));
      return send(res, 200, { ok: true, ver: Number(r[0].ver) });
    }

    // Admins: an office message in English, turned into Tamil by Google Translate (key GOOGLE_TRANSLATE_KEY in Vercel).
    // The admin checks the Tamil before sending. Without the key the admin types the Tamil.
    if (op === "translate") {
      if (!me.access?.admin) return fail(res, 403, "permission_denied", "Only an admin can send messages.");
      const key = process.env.GOOGLE_TRANSLATE_KEY || "", text = String(b.text || "").slice(0, 300).trim();
      if (!key) return fail(res, 501, "no_key", "Automatic translation is not set up.");
      if (!text) return fail(res, 400, "bad_request", "Type the message first.");
      const r = await fetch("https://translation.googleapis.com/language/translate/v2?key=" + encodeURIComponent(key), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ q: text, source: "en", target: "ta", format: "text" }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { console.error("translate", r.status, j?.error?.message); return fail(res, 502, "translate_failed", "Google Translate did not answer (" + r.status + ")."); }
      return send(res, 200, { ta: j?.data?.translations?.[0]?.translatedText || "" });
    }

    // Admins: start fresh. Every trip (and its tickets) goes to the recycle bin and is deleted; the machines then clear
    // their own copies and number tickets from 1 again (they see the new resetAt in the settings).
    if (op === "resetTickets") {
      if (!me.access?.admin) return fail(res, 403, "permission_denied", "Only an admin can start fresh.");
      const rows = await q(`select id, data from tk_docs where coll = 'ticketTrips' and not deleted`);
      for (const r of rows) await q(`insert into tk_trash (coll, id, data, deleted_by, deleted_by_name) values ('ticketTrips', $1, $2::jsonb, $3, $4)`, [r.id, JSON.stringify(r.data), me.id, me.name || me.email]);
      await q(`update tk_docs set deleted = true, data = '{}'::jsonb, ver = nextval('tk_ver'), updated_at = now() where coll = 'ticketTrips' and not deleted`);
      return send(res, 200, { ok: true, trips: rows.length });
    }

    // Admins: the recycle bin. Records deleted in the last 30 days, newest first, and putting one back.
    if (op === "trash" || op === "restore") {
      if (!me.access?.admin) return fail(res, 403, "permission_denied", "Only an admin can see deleted records.");
      await q(`delete from tk_trash where deleted_at < now() - interval '${KEEP_DAYS} days'`);
      if (op === "trash") {
        const rows = await q(`select tid, coll, id, data, deleted_by_name, deleted_at from tk_trash order by deleted_at desc limit 300`);
        return send(res, 200, { items: rows.map(r => ({ tid: Number(r.tid), coll: r.coll, id: r.id, data: r.data, by: r.deleted_by_name || "", at: new Date(r.deleted_at).toISOString() })), keepDays: KEEP_DAYS });
      }
      const t = (await q(`select coll, id, data from tk_trash where tid = $1`, [Number(b.tid) || 0]))[0];
      if (!t) return fail(res, 404, "not_found", "This record is no longer in the recycle bin.");
      const live = await q(`select 1 from tk_docs where coll = $1 and id = $2 and not deleted`, [t.coll, t.id]);
      if (live.length) return fail(res, 409, "exists", "A record with the same id exists again, so this one can't be put back.");
      const r = await q(`insert into tk_docs (coll, id, data, ver, deleted) values ($1, $2, $3::jsonb, nextval('tk_ver'), false)
        on conflict (coll, id) do update set data = excluded.data, ver = excluded.ver, deleted = false, updated_at = now() returning ver`, [t.coll, t.id, JSON.stringify(t.data)]);
      await q(`delete from tk_trash where tid = $1`, [Number(b.tid)]);
      return send(res, 200, { ok: true, ver: Number(r[0].ver) });
    }
    return fail(res, 400, "bad_request", "Unknown op");
  } catch (e) {
    console.error(e);
    return fail(res, e.status || 500, "unavailable", e.status ? e.message : "Server error");
  }
}
