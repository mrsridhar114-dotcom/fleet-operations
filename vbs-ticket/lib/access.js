// Who may read and change which records in VBS Ticket. The app hides screens and buttons by role; these checks make the
// server enforce the same rules, so a signed-in user can't get round them by sending requests directly.
//   Admin     — everything, including users. Owners (OWNER_EMAILS) are always Admin.
//   Office    — buses, conductors, routes and fares, ticket settings, and every trip; not users.
//   Conductor — issues tickets: adds and closes his own trips; reads the masters he needs.

export const ROLES = ["Admin", "Office", "Conductor"];

export function accessOf(owner, rec) {
  const role = owner ? "Admin" : ROLES.includes(rec?.role) ? rec.role : "";
  return { role, admin: role === "Admin", office: role === "Admin" || role === "Office", conductor: role === "Conductor" };
}

const MASTERS = ["buses", "conductors", "ticketRoutes"]; // the office's lists
const OPEN = ["appUsers", "accessRequests"];             // readable before approval (to show "waiting for access")

// Collections a person may download.
export function canRead(a, coll) {
  if (a.admin) return true;
  if (coll === "accessRequests") return false; // only admins approve
  return true;
}
// Conductors download only their own trips.
export const ownOnly = (a, coll, data, me) => coll !== "ticketTrips" || a.office || data?.byAcct === me.id;
export const readScope = a => a.office ? "all" : "own";

// Each ticket is [no, time, from, to, full, half, student, luggage, amount, UPI, void reason, void time].
function ticketsKept(p, n) {
  if (!Array.isArray(n)) return false;
  p = Array.isArray(p) ? p : [];
  if (n.length < p.length) return false;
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
  if (coll === "accessRequests") return id === me.id && op !== "delete" ? "" : a.admin ? "" : no;
  if (coll === "appUsers") return a.admin ? "" : "Only an admin can change users.";
  if (MASTERS.includes(coll)) return a.office ? "" : no;
  if (coll === "appMeta") return id === "ticketing" && a.office && op !== "delete" ? "" : no;
  if (coll === "ticketTrips") {
    if (op === "delete") return a.admin ? "" : no;
    if (a.office) return sameServerFields(prev, next) ? "" : "These fields are set by the server.";
    if (!a.conductor || next?.byAcct !== me.id) return no;
    if (!sameServerFields(prev, next)) return "These fields are set by the server.";
    if (!prev) return next.status === "open" || next.status === "closed" ? "" : no;
    if (prev.byAcct !== me.id) return no;
    // An open trip may only grow: earlier tickets stay as issued, a void is added once. A closed trip is final.
    if (prev.status === "closed") return same(prev, next) ? "" : "This trip is closed.";
    return ticketsKept(prev.tk, next.tk) ? "" : "Tickets already issued can't be changed.";
  }
  return no; // anything new is not allowed until a rule is added here
}
