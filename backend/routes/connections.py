"""Connection status lights (the dots at the right of the top bar).

    GET /api/connections  → one small, non-secret verdict per outside service

The shell polls this every couple of minutes, so it is deliberately light:
a single qbo_connection read, and for Google at most one token refresh an
hour per signed-in user. Each verdict has the same shape so the frontend can
paint any of them without knowing the service:

    state   "ok"   working
            "warn" connected, but something needs a look
            "down" not working until someone reconnects
            "off"  not set up on this server (nothing to reconnect)
    label   two or three words for the light's own line
    detail  one plain sentence saying what is wrong, or who/what is connected
    action  "settings" | "signin" | None — what fixes it (the frontend decides
            whether this user may do it)

QUICKBOOKS is a workspace-wide connection (the singleton qbo_connection row).
It is read as stored, never refreshed from here: Intuit rotates the refresh
token on use, and a status light is not worth an extra rotation. The stored
state is kept honest by the background pollers (backend/qbo_receipts.py,
backend/qbo_bill_poll.py), which record last_error or drop the row when Intuit
refuses us.

GOOGLE is per user — the signed-in user's own Google sign-in, which is what
sends their quotes and invoices through Gmail. A refresh token on file does not
prove Google still honours it (the user can revoke it at myaccount.google.com),
so this asks gmail.refresh_if_needed for a token. That is a no-op while the
stored access token is fresh and a real round trip to Google once it has
expired — so a revoked grant turns the light red within the hour instead of at
the next failed send.

Never returns tokens, the realm id or provider response bodies.
"""
import os
from datetime import datetime, timezone

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend import gmail, models, quickbooks
from backend.auth_deps import require_session
from backend.database import get_db
from backend.routes.auth import _has_gmail_send_scope

connections_router = APIRouter(prefix="/api/connections", tags=["connections"])


def _verdict(state: str, label: str, detail: str, action: str | None = None) -> dict:
    return {"state": state, "label": label, "detail": detail, "action": action}


def qbo_verdict(conn, *, configured: bool, connected_by: str | None = None,
                now: datetime | None = None) -> dict:
    """Verdict for the QuickBooks light from the stored connection row (or None)."""
    if conn is None:
        if not configured:
            return _verdict("off", "Not set up", "QuickBooks isn't set up on this server.")
        return _verdict("down", "Not connected",
                        "QuickBooks isn't connected, so invoices and payout bills can't be sent to it.",
                        "settings")
    now = now or datetime.now(timezone.utc)
    refresh_exp = quickbooks._aware(conn.refresh_token_expires_at)
    if refresh_exp is not None and refresh_exp <= now:
        return _verdict("down", "Reconnect needed",
                        "The QuickBooks sign-in has expired. Reconnect it in Settings.",
                        "settings")
    if conn.last_error:
        return _verdict("warn", "Last sync had a problem", str(conn.last_error)[:300], "settings")
    who = f" by {connected_by}" if connected_by else ""
    sandbox = " (sandbox company)" if conn.environment == "sandbox" else ""
    return _verdict("ok", "Connected", f"Connected{who}{sandbox}.")


async def google_verdict(user: models.User, db: AsyncSession, *,
                         client_id: str, client_secret: str, httpx_client=None) -> dict:
    """Verdict for the Google light: this user's own sign-in, checked with Google
    whenever the stored access token has run out."""
    email = user.email or "your account"
    if not user.gmail_refresh_token:
        return _verdict("down", "Not connected",
                        f"Google isn't connected for {email}, so you can't send email from the app. "
                        "Sign in with Google again to fix it.", "signin")
    try:
        await gmail.refresh_if_needed(user, db, client_id=client_id,
                                      client_secret=client_secret, httpx_client=httpx_client)
    except gmail.GmailReconnectRequired:
        return _verdict("down", "Reconnect needed",
                        f"Google no longer accepts the sign-in for {email}. "
                        "Sign in with Google again to fix it.", "signin")
    except Exception as e:  # GmailSendError, or a network failure reaching Google
        print(f"[LTP] connections: Google check failed for user {user.id}: {e}", flush=True)
        return _verdict("warn", "Couldn't check",
                        "Google couldn't be reached to check the sign-in just now. "
                        "This usually clears on its own.")
    if not _has_gmail_send_scope(user):
        return _verdict("warn", "Can't send email",
                        f"{email} is signed in, but sending email wasn't allowed at sign-in. "
                        "Sign in again and tick the Gmail box.", "signin")
    return _verdict("ok", "Connected", f"Signed in as {email}. Email sends from this account.")


@connections_router.get("")
async def connections(
    db: AsyncSession = Depends(get_db),
    user: models.User = Depends(require_session),
):
    result = await db.execute(select(models.QboConnection).where(models.QboConnection.id == 1))
    conn = result.scalar_one_or_none()
    connected_by = None
    if conn is not None and conn.connected_by_user_id:
        r = await db.execute(select(models.User.name).where(models.User.id == conn.connected_by_user_id))
        connected_by = r.scalar_one_or_none()

    return {
        "quickbooks": qbo_verdict(conn, configured=bool(os.environ.get("QBO_CLIENT_ID")),
                                  connected_by=connected_by),
        "google": await google_verdict(
            user, db,
            client_id=os.environ.get("GOOGLE_CLIENT_ID", ""),
            client_secret=os.environ.get("GOOGLE_CLIENT_SECRET", ""),
        ),
        "checkedAt": datetime.now(timezone.utc).isoformat(),
    }
