// The link from the separate VBS Ticket app. VBS Ticket has its own server and database; this is the only way in, and
// it can do only these things:
//   trip   — when a conductor closes a trip, put its amount into that bus's route bus trip sheet for the day (Trip 1–5),
//            while the sheet is still a draft or rejected. The bus is found by its plate number.
//   buses  — the route buses' plate numbers, so the ticket app can see which of its buses Fleet Operations knows.
//   export — once, for the move: the ticket routes, fares, settings and trips that were kept here, plus route buses and
//            conductors.
//   purge  — after the move: those ticket records go to the recycle bin (30 days), as a delete does.
// Every call carries the shared key (TICKET_LINK_KEY, the same value in both apps' settings) in the x-link-key header.
import crypto from "node:crypto";
import { q, ensureSchema } from "../lib/db.js";
import { send, fail, readBody } from "../lib/http.js";

const TICKET_COLLS = ["ticketRoutes", "ticketTrips"];
const plateKey = p => String(p || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const routeBus = v => v.type === "Bus" && v.opType === "Route" && v.status !== "Sold / Scrapped";

function keyOk(req) {
  const want = process.env.TICKET_LINK_KEY || "", got = String(req.headers["x-link-key"] || "");
  if (want.length < 32) throw Object.assign(new Error("TICKET_LINK_KEY is not set (at least 32 characters)."), { status: 500 });
  const a = crypto.createHash("sha256").update(want).digest(), b = crypto.createHash("sha256").update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
async function put(coll, id, data) {
  await q(`insert into fleet_docs (coll, id, data, ver, deleted) values ($1, $2, $3::jsonb, nextval('fleet_ver'), false)
    on conflict (coll, id) do update set data = excluded.data, ver = excluded.ver, deleted = false, updated_at = now()`, [coll, id, JSON.stringify(data)]);
}
async function routeBuses() {
  const rows = await q(`select id, data from fleet_docs where coll = 'vehicles' and not deleted`);
  return rows.map(r => ({ id: r.id, ...r.data })).filter(routeBus);
}

// Same rules the ticket app used when it shared this database: the closed trip's amount goes into Trip n of the
// bus's sheet for that day; the sheet's collection is the sum of the trips (or the conductor's own total, if higher).
async function tripFill(x) {
  const key = plateKey(x.plate);
  if (!key) return { result: "no plate" };
  const bus = (await routeBuses()).find(v => plateKey(v.plateNo || v.name) === key);
  if (!bus) return { result: "bus not found" };
  const date = String(x.date || ""), n = Math.trunc(num(x.trip));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || n < 1) return { result: "bad trip" };
  const id = `${bus.id}_${date}`, d = (await q(`select data from fleet_docs where coll = 'routeSheets' and id = $1 and not deleted`, [id]))[0]?.data || null;
  if (d && !["draft", "rejected"].includes(d.status)) return { result: "sheet already sent" };
  if (n > 5) return { result: "trip after 5" };
  const part = { amt: num(x.amt), cash: num(x.cash), upi: num(x.upi), tickets: num(x.tickets), pax: num(x.pax), at: String(x.closedAt || "") };
  const tkt = { ...(d?.tkt || {}), [n]: part }, s = {};
  for (let i = 1; i <= 5; i++) s["s" + i] = tkt[i] ? tkt[i].amt : d?.["s" + i];
  const sum = [1, 2, 3, 4, 5].reduce((a, i) => a + num(s["s" + i]), 0), col = num(d?.colTotal) > sum ? num(d.colTotal) : sum;
  const now = new Date().toISOString();
  const next = d ? { ...d, tkt, ["s" + n]: part.amt, updatedOn: now, collection: col, balance: col - num(d.expense) }
    : { id, vehicleId: bus.id, date, status: "draft", start: String(x.start || ""), tkt, ["s" + n]: part.amt, updatedOn: now, collection: col, balance: col,
        ...(x.conductorName ? { conductorName: String(x.conductorName).slice(0, 80) } : {}), by: "", byName: "VBS Ticket", createdOn: date };
  await put("routeSheets", id, next);
  return { result: "filled", vehicleId: bus.id };
}

export default async function handler(req, res) {
  try {
    if (req.method !== "POST") return fail(res, 405, "bad_request", "Method not allowed");
    if (!keyOk(req)) return fail(res, 401, "unauthenticated", "Wrong link key");
    await ensureSchema();
    const b = await readBody(req);
    if (b.op === "trip") return send(res, 200, await tripFill(b));
    if (b.op === "buses") return send(res, 200, { buses: (await routeBuses()).map(v => ({ plate: v.plateNo || v.name || "" })).filter(x => x.plate) });
    if (b.op === "export") {
      const rows = await q(`select coll, id, data from fleet_docs where not deleted and (coll = any($1::text[]) or (coll = 'appMeta' and id = 'ticketing'))`, [TICKET_COLLS]);
      const conductors = (await q(`select id, data from fleet_docs where coll = 'conductors' and not deleted`)).map(r => ({ id: r.id, ...r.data })).filter(c => c.status !== "Inactive");
      return send(res, 200, {
        docs: rows.map(r => ({ coll: r.coll, id: r.id, data: r.data })),
        buses: (await routeBuses()).map(v => ({ id: v.id, plate: v.plateNo || v.name || v.id })),
        conductors: conductors.map(c => ({ id: c.id, name: c.name || "", phone: c.phone || c.mobile || "" }))
      });
    }
    if (b.op === "purge") {
      if (b.confirm !== "remove ticket data") return fail(res, 400, "bad_request", "Confirm the removal.");
      const rows = await q(`select coll, id, data from fleet_docs where not deleted and (coll = any($1::text[]) or (coll = 'appMeta' and id = 'ticketing'))`, [TICKET_COLLS]);
      for (const r of rows) {
        await q(`insert into fleet_trash (coll, id, data, deleted_by, deleted_by_name) values ($1, $2, $3::jsonb, $4, $5)`, [r.coll, r.id, JSON.stringify(r.data), "vbs-ticket", "VBS Ticket (moved to its own app)"]);
        await q(`update fleet_docs set deleted = true, data = '{}'::jsonb, ver = nextval('fleet_ver'), updated_at = now() where coll = $1 and id = $2`, [r.coll, r.id]);
      }
      return send(res, 200, { ok: true, removed: rows.length });
    }
    return fail(res, 400, "bad_request", "Unknown op");
  } catch (e) {
    console.error(e);
    return fail(res, e.status || 500, "unavailable", e.status ? e.message : "Server error");
  }
}
