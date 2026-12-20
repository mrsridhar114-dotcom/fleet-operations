// The one link to Fleet Operations. VBS Ticket keeps its own database; the only thing it sends is a closed trip's
// amount, which Fleet Operations puts into that bus's route bus trip sheet (matched by plate number).
// Settings (Vercel › Environment Variables): FLEET_URL (the Fleet Operations site) and TICKET_LINK_KEY (the same long
// random value in both apps).
import { q } from "./db.js";

const TIMEOUT_MS = 10000;
export const linkReady = () => !!(process.env.FLEET_URL && (process.env.TICKET_LINK_KEY || "").length >= 32);

export async function fleetCall(op, body = {}) {
  if (!linkReady()) throw Object.assign(new Error("The Fleet Operations link isn't set up (FLEET_URL and TICKET_LINK_KEY)."), { status: 503 });
  const url = String(process.env.FLEET_URL).replace(/\/+$/, "") + "/api/ticket-link";
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await (globalThis.__TK_FETCH || fetch)(url, { method: "POST", signal: ctl.signal,
      headers: { "Content-Type": "application/json", "x-link-key": process.env.TICKET_LINK_KEY }, body: JSON.stringify({ op, ...body }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(r.status === 401 ? "Fleet Operations refused the link key." : j.error || `Fleet Operations answered ${r.status}`), { status: 502 });
    return j;
  } catch (e) {
    if (e.name === "AbortError") throw Object.assign(new Error("Fleet Operations didn't answer in time."), { status: 504 });
    throw e;
  } finally { clearTimeout(t); }
}

// A trip needs sending when it has just been closed, or when an earlier send did not get through.
export const needsPush = (prev, next) => !next?.train && next?.status === "closed" && (prev?.status !== "closed" || String(prev?.sheet || "").startsWith("not sent"));

const SAY = { filled: "filled", "sheet already sent": "sheet already sent", "trip after 5": "trip after 5", "bus not found": "not sent: bus not in Fleet Operations", "no plate": "not sent: no bus number", "bad trip": "not sent: bad trip" };

// The admin's switch (Office › Settings › Link to Fleet Operations): closed trips go to Fleet Operations only while it
// is on. Off (and before it was ever switched on), they stay in VBS Ticket as "not sent", and Send again sends them later.
export const OFF = "not sent: sending to Fleet Operations is switched off";
export async function pushOn() {
  const r = (await q(`select data->>'fleetPush' as on from tk_docs where coll = 'appMeta' and id = 'ticketing' and not deleted`))[0];
  return r?.on === "true";
}

// Sends one closed trip and records the outcome on the trip (sheet, sheetAt, sheetTries), as a new version so every
// phone sees it. Returns the outcome.
export async function pushTrip(id) {
  const row = (await q(`select data from tk_docs where coll = 'ticketTrips' and id = $1 and not deleted`, [id]))[0];
  const t = row?.data;
  if (!t || t.status !== "closed") return "";
  if (!(await pushOn())) {
    if (t.sheet !== OFF) await q(`update tk_docs set data = data || $3::jsonb, ver = nextval('tk_ver'), updated_at = now() where coll = $1 and id = $2 and not deleted`,
      ["ticketTrips", id, JSON.stringify({ sheet: OFF, sheetAt: new Date().toISOString() })]);
    return OFF;
  }
  let plate = t.busPlate;
  if (!plate && t.busId) plate = (await q(`select data->>'plate' as p from tk_docs where coll = 'buses' and id = $1 and not deleted`, [t.busId]))[0]?.p || "";
  let sheet;
  try {
    const r = await fleetCall("trip", { plate, date: t.date, trip: t.sheetTrip || t.trip, amt: t.amt, cash: t.cash, upi: t.upi, tickets: t.tickets, pax: t.pax,
      closedAt: t.closedAt || "", start: t.start || "", conductorName: t.conductorName || "" });
    sheet = SAY[r.result] || "not sent: " + (r.result || "no answer");
  } catch (e) { sheet = "not sent: " + (e.message || "link error"); }
  await q(`update tk_docs set data = data || $3::jsonb, ver = nextval('tk_ver'), updated_at = now() where coll = $1 and id = $2 and not deleted`,
    ["ticketTrips", id, JSON.stringify({ sheet, sheetAt: new Date().toISOString(), sheetTries: (Number(t.sheetTries) || 0) + 1 })]);
  return sheet;
}
