# Claude connector

LTPApp can act as an [MCP](https://modelcontextprotocol.io) server, so an admin
can ask Claude about quotes, invoices, crew scheduling and crew requests and get
answers from the live database. With **Allow edits** switched on for a
connection, Claude can also create and change records through the app's own
flow (see [What Claude can edit](#what-claude-can-edit)).

## What Claude can read

| Tool | What it returns |
|---|---|
| `list_projects` | Projects with client, venue, dates and status. Filters: status, date range, search. |
| `list_quotes` | Quotes with ref, client, project, status, dates and total. Filters: status, project, client, search. |
| `get_quote` | One quote with its sections, line items, totals (as the PDF computes them) and recent activity. |
| `list_invoices` | Invoices with total, paid, balance, due date and an overdue flag. Filters: unpaid only, overdue only, status, project, search. |
| `get_invoice` | One invoice with sections, line items, totals and its payments. |
| `get_crew_schedule` | Shifts and positions in a date range (default today to two weeks out, at most 120 days), with who is booked and each position's status, plus flat-rate positions with their fee (what we pay), bill, the fee locked at confirm, and whether Payouts marked them complete (with the payable amount). Filters: project, crew member, open positions only. |
| `list_crew_requests` | Crew requests with the crew member, project, status, comment, and the shifts each covers. Filters: status, project, crew member, search. |
| `search_catalog` | Services (labor roles and rates), products, fees and rental equipment with their ids. `company_id` adds that client's negotiated service rates. |
| `find_people` | Companies, client contacts and crew members with their ids. |

Quote and invoice reads include each section's and line's id, and the schedule
read includes each shift's id and each position's service id, so an edit can
name exactly what it changes.

## What Claude can edit

Off by default. An admin turns it on per connection in **Settings → Claude
Connector → Allow edits**. While it's off, every edit tool answers that edits
are switched off and changes nothing.

| Tool | What it does |
|---|---|
| `create_company` | A client or vendor company, with the company form's defaults. Refuses an existing name unless `allow_duplicate`. |
| `create_contact` | A client contact. Name, email, phone and role required, as in the form. Refuses a likely duplicate unless `allow_duplicate`. |
| `create_crew` | A crew roster member (active). **No crew portal invitation is sent** (use `send_crew_portal_invite`). |
| `update_crew` | The Crew tab's **Edit Crew Member** on an existing crew member: only the fields given change (name, email, phone, title, departments, roles, notes, minimum day rate, active/inactive), with the form's checks (name required, valid email and phone, phone tidied, known departments), saved by `PUT /api/contacts/{id}` with the row's `If-Match`. Sends nothing. Setting someone inactive who still holds requested, accepted or confirmed positions needs `confirm_deactivate`, like the form's **Deactivate Anyway**; their assignments stay. |
| `create_project` / `update_project` | A job, as the project form saves it. Date changes are refused if scheduled days would fall outside, and quotes priced on the old dates are reported. |
| `edit_schedule` | Add or move days, add positions, assign or release crew, add open flat-rate positions (`add_flat_rate`: role by `service_id`, optional `fee`, `bill`, `note`, nobody on them, like **+ Flat-rate position**), saved like the Schedule Builder. Crew conflicts stop the save until `confirm_conflicts`. Crew who would normally get a notice are named in `crewToTell` (a moved shift's entry lists `changedShifts` with the new and previous date and times); nothing is sent or queued. |
| `book_crew_directly` | Labor's "Book directly": positions confirmed and pay locked, no email. |
| `confirm_crew` | Labor's Confirm on a request the crew member accepted: positions accepted → confirmed, pay locked, and, like **Confirm & Notify**, the app sends them its standard confirmation email (template `crewConfirmed`, nothing written by Claude). `notify: false` is Confirm Quietly. The dry run names who would get the email and for which shifts. |
| `withdraw_crew_request` | Withdraws a still-pending request and reopens its positions, without emailing the crew member. |
| `send_crew_requests` | Labor's **Send Crew Requests** for one crew member on one project: one request covering every open position they hold on the project's dated shifts and flat-rate positions (`position_ids` picks some, open or declined), positions open → requested, and the app **emails** them its standard crew request (template `crewRequest`) with the Accept / Decline link, through `POST /api/crew-requests/send`. Needs an email on file. The request token and link are never returned. |
| `send_crew_portal_invite` | The crew form's **Send invitation**: `POST /api/crew-portal/accounts/{id}/invite` mints a sign-up link and the app **emails** its standard crew portal invitation to the address on file. A resend retires the earlier link; refused for someone who already has access. The link is never returned. |
| `send_schedule_change` | The notify tray's **Notify** for a schedule change: the app **emails** the crew member its standard schedule-change notice (template `crewScheduleChanged`) through `POST /api/crew-requests/notify`, with the snapshot the tray sends: their requested, accepted or confirmed positions on the named shifts at the current date and times, and "Updated from" the previous ones given per shift (`previous_date`, `previous_start_time`, `previous_end_time`; a part left out is taken as unchanged). Changes nothing on the schedule. Needs an email on file. |
| `create_quote`, `add_quote_items`, `edit_quote_line`, `update_quote` | Draft quotes: header, catalog lines priced as the Add Item picker prices them (client rates, rental dates), line changes, discount. |
| `add_quote_note` | A note line, such as a client's PO number, at the top of a sent, accepted or converted quote. The screens lock those quotes; this adds the note only, with totals, prices, discount, dates and status unchanged (notes are outside the totals and the QuickBooks tax check), and sends nothing. |
| `add_schedule_labor` | The Schedule Builder's Send to Quote / Invoice: the saved schedule priced into labor lines on a new or existing draft. |
| `create_invoice_from_quote` | Create Invoice on an accepted quote (optionally Mark All Delivered first); marks the lines invoiced on the quote. |
| `create_invoice`, `add_invoice_items`, `edit_invoice_line` | Blank draft invoices and their lines. |

Every edit tool takes `dry_run`, which builds the change and reports it without
saving.

### How edits follow the app's flow

1. **Built by the app's own code.** Lines, schedule change logs, labor
   documents, invoices drawn from quotes and the pay lock on a direct booking
   are built by the same JavaScript the screens run (`components/domain-*.js`),
   executed under Node by `backend/flows/runner.js`. Production installs Node
   through `nixpacks.toml`.
2. **Saved through the app's own routes.** `backend/mcp_writes.py` calls
   `POST`/`PUT /api/...` and `/api/crew-requests/...` in-process, signed in as
   the admin who connected Claude through a ten-minute session that is deleted
   afterwards. Every server guard applies: validation, foreign keys, the
   If-Match freshness check, crew-integrity guards, the paid-day lock (the
   override is never sent), rental-booking reconciliation and live sync to open
   windows.
3. **Drafts only** for quotes and invoices. Cancelled calls and positions and
   days signed off for payroll are refused.
4. **Marked.** New history entries end "(via Claude)" and carry
   `via: "claude"`; the server stamps the admin's name as for any save.

### What stays out

Sending quotes or invoices (Gmail and QuickBooks), QuickBooks sales tax and
sync, other crew notices by email (removal notices, resends, password
resets), deletes, and cancelling bookings that carry pay. Those stay in the
app. The crew emails the connector can have the app send are the four above:
`confirm_crew`'s confirmation, `send_crew_requests`' request,
`send_crew_portal_invite`'s invitation and `send_schedule_change`'s notice.
These four are marked `openWorldHint`.

## What Claude never sees

- Client share links (`share_token` on quotes and invoices).
- Crew request links (the request `token`) and crew portal sign-up links.
- The IP address and device recorded when a crew member answers.
- QuickBooks and Gmail sign-ins, or any stored OAuth token.

Each query runs inside a database transaction that is set read-only on Postgres
and always rolled back. `list_crew_requests` reads the table directly, so it
does not run the heal-on-read that the Labor tab does.

## Turning it on

1. Merge the PR into `dev`, then `dev` into `master` for production.
2. In Railway, set `LTP_MCP_ENABLED=1` on the service (production, and dev if
   you want to try it there) and redeploy. The migration that adds the three
   connector tables runs at boot.
3. In Claude: Settings → Connectors → Add custom connector, URL
   `https://app.luminarytechnology.productions/mcp`. Leave the OAuth client ID
   and secret blank: Claude registers itself.
4. Claude opens LTPApp. Sign in with Google if needed, then press **Approve**
   on the consent page. Only admins can approve.

No change in Google Cloud is needed. The connector reuses the existing
`/auth/callback` sign-in and only returns to the consent page afterwards.

### Environment variables

| Variable | Value | Where |
|---|---|---|
| `LTP_MCP_ENABLED` | `1` | Production (and dev to test). Unset = every connector route is a 404. |
| `LTP_MCP_REDIRECT_URIS` | Leave unset | Optional. Comma-separated redirect URIs a client may register. The default allows `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`. |

The connector builds its public URLs from the existing `LTP_OAUTH_REDIRECT_URI`.
It needs no new secret.

## Revoking

- **One connection:** Settings → Claude Connector → Disconnect. That
  connection's tokens stop working on the next call.
- **Everything:** unset `LTP_MCP_ENABLED` and redeploy.
- Demoting the approving admin to member also cuts their connection off.

## How sign-in works

OAuth 2.1, the flow Claude's custom connectors expect:

- `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-authorization-server` describe the endpoints. An
  unauthenticated `POST /mcp` answers 401 with a `WWW-Authenticate` header
  pointing at the first.
- `POST /oauth/register` is dynamic client registration. Only public clients
  (PKCE, no secret) whose redirect URIs are on the allowlist are accepted.
- `GET /oauth/authorize` sends a signed-out visitor through Google sign-in and
  back, refuses non-admins, and shows a consent page. Approve issues a
  single-use code good for five minutes.
- `POST /oauth/token` requires the PKCE verifier (S256 only). Access tokens last
  an hour; refresh tokens last 30 days and rotate on every use. Presenting an
  already-used refresh token ends that whole connection, since it means the
  token was copied.
- `POST /oauth/revoke` revokes a token (RFC 7009).
- Tokens are stored only as SHA-256 hashes (`mcp_tokens`). Approved connections
  are rows in `mcp_grants`, registered clients in `mcp_clients`.

`/mcp`, `/oauth/token`, `/oauth/register` and `/oauth/revoke` carry their own
proof (bearer token or PKCE) and are exempt from the cookie CSRF check. The
consent form keeps it. Rate limits: `/oauth` 30/min, `/.well-known` 60/min,
`/mcp` 120/min per IP.

## Code

- `backend/mcp_auth.py`: discovery, registration, consent, tokens, revocation,
  and the Settings API (`/api/mcp/status`, `/api/mcp/grants/{id}/revoke`).
- `backend/mcp_server.py`: the MCP endpoint (Streamable HTTP, stateless, JSON
  responses) and the tools. Written without the `mcp` Python SDK because the SDK
  needs a newer pydantic than the app pins.
- `tests/test_mcp_connector.py`: sign-in, tokens, revocation and each tool's
  output, including the redaction list.
