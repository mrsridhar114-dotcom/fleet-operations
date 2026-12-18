# VBS Ticket

The route bus conductor's ticket machine and its office, as its own app: its own Vercel project, its own Neon Postgres
database and its own logins. The only link to Fleet Operations is on the server: when a conductor closes a trip, its
amount goes into that bus's route bus trip sheet in Fleet Operations (Trip 1–5), matched by the bus number.

## Set up (once)

1. Vercel › Add New › Project › import this GitHub repository. **Root Directory: `vbs-ticket`**.
2. Storage: add a Neon Postgres database to the project (this sets `DATABASE_URL`). Tables are created on first use.
3. Environment Variables of this project:
   - `SESSION_SECRET` — any long random text (at least 32 characters), used to sign the sign-in cookie.
   - `OWNER_EMAILS` — the owner's email address(es), comma separated. They are always Admin.
   - `FLEET_URL` — the Fleet Operations site, e.g. `https://fleet-operations-seven.vercel.app`.
   - `TICKET_LINK_KEY` — a long random text (at least 32 characters). Put **the same value** in the Fleet Operations
     project's Environment Variables, then redeploy Fleet Operations.
   - Optional, for "Forgot password?" emails: `GMAIL_USER`, `GMAIL_APP_PASSWORD`.
4. Deploy, open the new site, choose "Shared with the office" and sign up with the owner email.
5. Office › Settings › Link to Fleet Operations: check it says Connected, then **Move ticket data from Fleet Operations**.
   Check routes, fares and buses, then **Remove ticket data from Fleet Operations**.
6. Office › Settings › Users: add each conductor's login (mobile number or user ID, starting password).

## Roles

Admin (everything, users too) · Office (buses, conductors, routes and fares, settings, all trips) · Conductor (issues
tickets, his own trips). The server enforces these in `lib/access.js`.
