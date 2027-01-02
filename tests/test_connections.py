"""Connection status lights — GET /api/connections (backend/routes/connections.py).

The top bar paints one light per outside service from the verdicts this route
returns, so what matters is that each real-world situation lands on the right
colour and says something a person can act on:

  QuickBooks  never connected / expired sign-in / poller recorded an error / fine
  Google      no token on file / Google refuses the token / Google unreachable /
              signed in without the Gmail permission / fine

Runs both as pytest and as a plain script:
    python tests/test_connections.py
"""
import asyncio
import os
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from cryptography.fernet import Fernet

os.environ.setdefault("LTP_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
os.environ.setdefault("LTP_OAUTH_REDIRECT_URI", "http://localhost:8000/auth/callback")
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///" + os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "scratch_connections_test.db"))

_here = os.path.dirname(os.path.abspath(__file__))
_root = os.path.dirname(_here)
if _root not in sys.path:
    sys.path.insert(0, _root)

from backend import gmail, models  # noqa: E402
from backend.auth_deps import hash_session_token  # noqa: E402
from backend.routes import connections  # noqa: E402
from backend.routes.auth import GMAIL_SEND_SCOPE  # noqa: E402

_NOW = datetime(2027, 1, 2, 12, 0, tzinfo=timezone.utc)
_TOK = "connections-test-session-token-0001"
_SUB = "connections-test-sub"


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _conn(**kw):
    base = dict(refresh_token_expires_at=_NOW + timedelta(days=60), last_error=None,
                environment="production")
    base.update(kw)
    return SimpleNamespace(**base)


# ── QuickBooks ───────────────────────────────────────────────────────────────

def test_qbo_not_set_up_is_grey_with_nothing_to_do():
    v = connections.qbo_verdict(None, configured=False, now=_NOW)
    assert v["state"] == "off" and v["action"] is None


def test_qbo_never_connected_is_red_and_points_at_settings():
    v = connections.qbo_verdict(None, configured=True, now=_NOW)
    assert v["state"] == "down" and v["action"] == "settings"


def test_qbo_expired_sign_in_is_red():
    v = connections.qbo_verdict(_conn(refresh_token_expires_at=_NOW - timedelta(minutes=1)),
                                configured=True, now=_NOW)
    assert v["state"] == "down" and v["label"] == "Reconnect needed"


def test_qbo_naive_expiry_from_sqlite_is_still_compared():
    # SQLite hands DateTime(timezone=True) back without tzinfo.
    naive = (_NOW - timedelta(days=1)).replace(tzinfo=None)
    v = connections.qbo_verdict(_conn(refresh_token_expires_at=naive), configured=True, now=_NOW)
    assert v["state"] == "down"


def test_qbo_recorded_error_is_amber_and_carries_the_message():
    v = connections.qbo_verdict(_conn(last_error="QuickBooks said no (ThrottleExceeded)"),
                                configured=True, now=_NOW)
    assert v["state"] == "warn" and "ThrottleExceeded" in v["detail"]


def test_qbo_healthy_is_green_and_names_who_connected_it():
    v = connections.qbo_verdict(_conn(), configured=True, connected_by="Pat Admin", now=_NOW)
    assert v["state"] == "ok" and "Pat Admin" in v["detail"] and v["action"] is None


# ── Google ───────────────────────────────────────────────────────────────────

def _user(**kw):
    base = dict(id=1, email="pat@example.com", gmail_refresh_token="enc",
                gmail_granted_scopes="openid email " + GMAIL_SEND_SCOPE)
    base.update(kw)
    return SimpleNamespace(**base)


def _google(user, outcome=None):
    """google_verdict with gmail.refresh_if_needed replaced by `outcome`
    (None → succeeds, an exception → raised)."""
    calls = []

    async def fake(u, db, **kwargs):
        calls.append(u)
        if outcome is not None:
            raise outcome
        return "access-token"

    real = gmail.refresh_if_needed
    gmail.refresh_if_needed = fake
    try:
        v = _run(connections.google_verdict(user, None, client_id="id", client_secret="secret"))
    finally:
        gmail.refresh_if_needed = real
    return v, calls


def test_google_without_a_token_is_red_and_never_calls_google():
    v, calls = _google(_user(gmail_refresh_token=None))
    assert v["state"] == "down" and v["action"] == "signin" and calls == []


def test_google_refusing_the_token_is_red():
    v, _ = _google(_user(), gmail.GmailReconnectRequired("refused"))
    assert v["state"] == "down" and v["action"] == "signin"
    assert "pat@example.com" in v["detail"]


def test_google_unreachable_is_amber_not_red():
    # An outage at Google must not tell the user to sign in again.
    for exc in (gmail.GmailSendError(503, "Google token refresh failed"), OSError("network down")):
        v, _ = _google(_user(), exc)
        assert v["state"] == "warn" and v["action"] is None
        assert "503" not in v["detail"] and "network down" not in v["detail"]


def test_google_signed_in_without_gmail_permission_is_amber():
    v, _ = _google(_user(gmail_granted_scopes="openid email"))
    assert v["state"] == "warn" and v["action"] == "signin"


def test_google_healthy_is_green_and_names_the_account():
    v, calls = _google(_user())
    assert v["state"] == "ok" and "pat@example.com" in v["detail"] and len(calls) == 1


# ── Route ────────────────────────────────────────────────────────────────────

_client = None


def _setup():
    global _client
    if _client is None:
        from fastapi.testclient import TestClient
        from backend.main import app
        _client = TestClient(app)
        _client.__enter__()

        from backend.database import async_session

        async def seed():
            async with async_session() as db:
                u = models.User(google_sub=_SUB, email="connections-test@biz.com",
                                name="Connections Test", role="user")
                db.add(u)
                await db.flush()
                db.add(models.Session(id=hash_session_token(_TOK), user_id=u.id,
                                      expires_at=datetime.now(timezone.utc) + timedelta(days=7)))
                await db.commit()

        _run(seed())
    return _client


def test_route_requires_a_session():
    assert _setup().get("/api/connections").status_code == 401


def test_route_reports_both_services_for_a_signed_in_user():
    r = _setup().get("/api/connections", cookies={"ltp_session": _TOK})
    assert r.status_code == 200, r.text
    body = r.json()
    for key in ("quickbooks", "google"):
        assert set(body[key]) == {"state", "label", "detail", "action"}
        assert body[key]["state"] in ("ok", "warn", "down", "off")
    # This user never granted Gmail, so their own light is red; nothing about
    # tokens or the realm leaks into the payload.
    assert body["google"]["state"] == "down"
    assert "token" not in r.text.lower() and "realm" not in r.text.lower()


if __name__ == "__main__":
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for fn in fns:
        fn()
        print("ok  " + fn.__name__)
    if _client is not None:
        _client.__exit__(None, None, None)
    print(f"{len(fns)} passed")
