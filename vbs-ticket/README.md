# VBS Ticket

The route bus conductor's ticket machine and its office, as its own app: its own Vercel project, its own Neon Postgres
database and its own logins. The only link to Fleet Operations is on the server: when a conductor closes a trip, its
amount goes into that bus's route bus trip sheet in Fleet Operations (Trip 1–5), matched by the bus number.
Sending is switched **off** at first: Office › Settings › Link to Fleet Operations › **Switch on**. While it is off,
closed trips stay in VBS Ticket; after switching on, **Send them again** sends the ones kept so far.

## Set up (once)

1. Vercel › Add New › Project › import this GitHub repository. **Root Directory: `vbs-ticket`**.
2. Storage: add a Neon Postgres database to the project (this sets `DATABASE_URL`). Tables are created on first use.
3. Environment Variables of this project:
   - `SESSION_SECRET` — any long random text (at least 32 characters), used to sign the sign-in cookie.
   - `OWNER_EMAILS` — the owner's admin user ID (for example `SRIDHAR`), or several, comma separated. They are always Admin.
   - `FLEET_URL` — the Fleet Operations site, e.g. `https://fleet-operations-seven.vercel.app`.
   - `TICKET_LINK_KEY` — a long random text (at least 32 characters). Put **the same value** in the Fleet Operations
     project's Environment Variables, then redeploy Fleet Operations.
   - Optional, for security emails to admins who sign in with an email address: `GMAIL_USER`, `GMAIL_APP_PASSWORD`.
4. Deploy, open the new site, tap **Admin › First time? Set up the admin** and use the user ID from `OWNER_EMAILS`.
5. Office › Settings › Link to Fleet Operations: check it says Connected, then **Move ticket data from Fleet Operations**.
   Check routes, fares and buses, then **Remove ticket data from Fleet Operations**.
6. Office › Settings › Conductor PIN: set the 4-digit PIN all conductors use, and give it to them. Office › Settings ›
   Users: add admins or viewers (user ID, role and starting password).

## Two ways in

- **Conductor** — taps Conductor and enters the one PIN the admin set. He picks the bus, route and his name when he starts
  duty. At End duty the phone goes back to the start screen for the next conductor. Changing the PIN signs every
  conductor phone out.
- **Admin** (start screen: Office) — user ID and password; can do everything: buses, conductors, routes and fares,
  settings, all trips, the conductor PIN, the Fleet Operations link and the users.
- **Viewer** (start screen: Office) — user ID and password, read only: Live (trips running now and their tickets),
  Closed today, and Day summary by bus for any of the last two months. Changes nothing.

The server enforces these in `lib/access.js`. During a trip the conductor can hand the machine to an admin (Menu), who
gives it back without the PIN.
