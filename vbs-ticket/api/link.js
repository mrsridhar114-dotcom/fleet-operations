// The office's side of the Fleet Operations link.
//   status     — is the link set up and answering, and which of our buses Fleet Operations knows (by plate number).
//   resend     — send a closed trip's amount again (after "not sent").
//   import     — admin, once: copy the ticket routes, fares, settings and trips that were kept in Fleet Operations, and
//                its route buses and conductors, into this app. Records already here are left as they are.
//   purge      — admin, after the import: remove those ticket records from Fleet Operations (its recycle bin keeps them 30 days).
import { q } from "../lib/db.js";
import { send, fail, who, readBody } from "../lib/http.js";
import { fleetCall, linkReady, pushTrip } from "../lib/link.js";

const plateKey = p => String(p || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const ID = /^[A-Za-z0-9_\-:.@]{1,200}$/;
async function putMissing(coll, id, data) {
  if (!ID.test(id)) return 0;
  const r = await q(`insert into tk_docs (coll, id, data, ver, deleted) values ($1, $2, $3::jsonb, nextval('tk_ver'), false)
    on conflict (coll, id) do update set data = excluded.data, ver = excluded.ver, deleted = false, updated_at = now() where tk_docs.deleted returning ver`, [coll, id, JSON.stringify(data)]);
  return r.length;
}

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return fail(res, 405, "bad_request", "Method not allowed");
    const me = await who(req);
    if (!me) return fail(res, 401, "unauthenticated", "Not signed in");
    if (!me.access?.office) return fail(res, 403, "permission_denied", "Only the office can use the Fleet Operations link.");
    const b = await readBody(req);

    if (b.op === "status") {
      if (!linkReady()) return send(res, 200, { ready: false });
      const host = String(process.env.FLEET_URL).replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      try {
        const r = await fleetCall("buses"), theirs = new Set((r.buses || []).map(x => plateKey(x.plate)));
        const ours = (await q(`select id, data from tk_docs where coll = 'buses' and not deleted`)).map(x => ({ id: x.id, plate: x.data.plate || "" }));
        return send(res, 200, { ready: true, ok: true, host, buses: ours.map(x => ({ ...x, known: theirs.has(plateKey(x.plate)) })) });
      } catch (e) { return send(res, 200, { ready: true, ok: false, host, error: e.message }); }
    }
    if (b.op === "resend") return send(res, 200, { sheet: await pushTrip(String(b.id || "")) });

    if (b.op === "import" || b.op === "purge") {
      if (!me.access?.admin) return fail(res, 403, "permission_denied", "Only an admin can move the data.");
      if (b.op === "purge") return send(res, 200, await fleetCall("purge", { confirm: "remove ticket data" }));
      const x = await fleetCall("export"), n = { buses: 0, conductors: 0, ticketRoutes: 0, ticketTrips: 0, settings: 0 };
      // Buses and conductors keep their Fleet Operations ids, so the moved trips still point at the right bus.
      for (const v of x.buses || []) n.buses += await putMissing("buses", String(v.id), { id: String(v.id), plate: String(v.plate || "").toUpperCase(), status: "Active" });
      for (const c of x.conductors || []) n.conductors += await putMissing("conductors", String(c.id), { id: String(c.id), name: String(c.name || ""), phone: String(c.phone || ""), status: "Active" });
      for (const d of x.docs || []) {
        if (d.coll === "appMeta") n.settings += await putMissing("appMeta", "ticketing", d.data || {});
        else if (d.coll === "ticketRoutes" || d.coll === "ticketTrips") n[d.coll] += await putMissing(d.coll, String(d.id), d.data || {});
      }
      return send(res, 200, { ok: true, added: n });
    }
    return fail(res, 400, "bad_request", "Unknown op");
  } catch (e) {
    console.error(e);
    return fail(res, e.status || 500, "unavailable", e.status ? e.message : "Server error");
  }
}
