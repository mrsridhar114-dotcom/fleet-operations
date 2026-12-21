// Who may read and change which records in VBS Ticket. The app hides screens and buttons by role; these checks make the
// server enforce the same rules, so a signed-in user can't get round them by sending requests directly.
//   Admin     — everything: buses, conductors, routes and fares, settings, every trip, the conductor PIN and other admins.
//               Owners (OWNER_EMAILS) are always Admin.
//   Conductor — the one login all conductors share (opened with the PIN): issues tickets, adds and closes trips, and
//               reads the lists he needs.
//   Viewer    — read only: sees every trip (running and closed) and the day summaries; changes nothing.

export const ROLES = ["Admin", "Viewer", "Conductor"];

export function accessOf(owner, rec) {
  const role = owner ? "Admin" : ROLES.includes(rec?.role) ? rec.role : "";
  return { role, admin: role === "Admin", office: role === "Admin", viewer: role === "Viewer", conductor: role === "Conductor" }; // "office": the office screens, admins only
}

const MASTERS = ["buses", "conductors", "ticketRoutes"]; // the office's lists

// What a conductor downloads: the lists he needs, the conductors' own trips, and his own user record (not the admins').
export const ownOnly = (a, coll, data, me) => a.admin || (coll === "ticketTrips" ? a.viewer || data?.byAcct === me.id : coll === "appUsers" ? data?.accountId === me.id : coll === "inspLog" ? false : true); // the inspection log: admins only
export const readScope = a => a.office || a.viewer ? "all" : "own";

// Each ticket is [no, time, from, to, full, half, student, luggage, amount, UPI, void reason, void time].
// noVoid: the conductor can't void a ticket (only an admin can), so every void stays as it was and new tickets have none.
function ticketsKept(p, n, noVoid = false) {
  if (!Array.isArray(n)) return false;
  p = Array.isArray(p) ? p : [];
  if (n.length < p.length) return false;
  if (noVoid && n.some((t, i) => Array.isArray(t) && (t[10] || null) !== ((p[i] || [])[10] || null))) return false;
  return p.every((t, i) => Array.isArray(n[i]) && JSON.stringify(t.slice(0, 10)) === JSON.stringify(n[i].slice(0, 10)) && (!t[10] || (t[10] === n[i][10] && t[11] === n[i][11])));
}
// The same record, whatever order its keys are in (the database keeps keys in its own order).
const canon = v => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v;
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// Fields only the server writes on a trip: what happened when its amount was sent to Fleet Operations.
const SERVER_FIELDS = ["sheet", "sheetAt", "sheetTries"];
const sameServerFields = (p, n) => SERVER_FIELDS.every(k => same(p?.[k] ?? null, n?.[k] ?? null));

// Returns "" when allowed, or the reason it is not.
export function canWrite(a, me, op, coll, id, prev, next) {
  const no = "You don't have permission to change this.";
  if (coll === "appUsers") return a.admin ? "" : "Only an admin can change users.";
  if (MASTERS.includes(coll)) return a.office ? "" : no;
  if (coll === "appMeta") return id === "ticketing" && a.office && op !== "delete" ? "" : no;
  if (coll === "ticketTrips") {
    if (op === "delete") return a.admin ? "" : no;
    if (a.office) return sameServerFields(prev, next) ? "" : "These fields are set by the server.";
    if (!a.conductor || next?.byAcct !== me.id) return no;
    if (!sameServerFields(prev, next)) return "These fields are set by the server.";
    if (!prev) return (next.status === "open" || next.status === "closed") && ticketsKept([], next.tk || [], true) ? "" : no;
    // An open trip may only grow: earlier tickets stay as issued (voids are the admin's). A closed trip is final.
    // A conductor carries on an open trip whoever started it on the machine (an admin, before the PIN was entered).
    if (prev.status === "closed") return same(prev, next) ? "" : "This trip is closed.";
    return ticketsKept(prev.tk, next.tk, true) ? "" : "Tickets already issued can't be changed, and only an admin can void a ticket.";
  }
  // The inspection log: each tap, PIN try and action on the inspection report, written by the machine. The conductor
  // can only add entries (an entry sent twice is the same entry); only an admin can change or delete them.
  // A viewer adds only their own entries of what they opened (kind "view").
  if (coll === "inspLog") {
    if (a.admin) return "";
    if (a.viewer && op !== "delete" && next?.byAcct === me.id && next?.kind === "view") return !prev || same(prev, next) ? "" : no;
    if (!a.conductor || op === "delete" || next?.byAcct !== me.id) return no;
    return !prev || same(prev, next) ? "" : no;
  }
  // A bus's day, closed on its machine (Close the day): one record per bus, day and duty, written once.
  if (coll === "ticketDays") {
    if (a.admin) return "";
    if (!a.conductor || op === "delete" || next?.byAcct !== me.id) return no;
    return !prev || same(prev, next) ? "" : no;
  }
  // The live screen of a bus's machine (one record per bus): the conductor's machine writes it, viewers and admins read it.
  if (coll === "ticketLive") {
    if (a.admin) return "";
    if (!a.conductor || op === "delete" || next?.byAcct !== me.id || next?.busId !== id) return no;
    return "";
  }
  return no; // anything new is not allowed until a rule is added here
}
