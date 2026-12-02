# Claude connector

LTPApp can act as a **read-only** [MCP](https://modelcontextprotocol.io) server,
so an admin can ask Claude about quotes, invoices, crew scheduling and crew
requests and get answers from the live database.

## What Claude can read

| Tool | What it returns |
|---|---|
| `list_projects` | Projects with client, venue, dates and status. Filters: status, date range, search. |
| `list_quotes` | Quotes with ref, client, project, status, dates and total. Filters: status, project, client, search. |
| `get_quote` | One quote with its sections, line items, totals (as the PDF computes them) and recent activity. |
| `list_invoices` | Invoices with total, paid, balance, due date and an overdue flag. Filters: unpaid only, overdue only, status, project, search. |
| `get_invoice` | One invoice with sections, line items, totals and its payments. |
| `get_crew_schedule` | Shifts and positions in a date range (default today to two weeks out, at most 120 days), with who is booked and each position's status, plus flat-rate positions. Filters: project, crew member, open positions only. |
| `list_crew_requests` | Crew requests with the crew member, project, status, comment, and the shifts each covers. Filters: status, project, crew member, search. |

Every tool is marked read-only. There are no tools that write.

## What Claude never sees

- Client share links (`share_token` on quotes and invoices).
- Crew request links (the request `token`).
- The IP address and device recorded when a crew member answers.
- QuickBooks and Gmail sign-ins, or any stored OAuth token.
- What a flat-rate position pays the crew member.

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
