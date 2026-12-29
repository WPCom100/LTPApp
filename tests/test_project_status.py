"""Project statuses that move themselves (backend/project_status.py).

Runs both as pytest and as a plain script:
    python tests/test_project_status.py
"""
import asyncio
import os
import sys
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace as NS

from cryptography.fernet import Fernet

os.environ.setdefault("LTP_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
os.environ.setdefault("LTP_OAUTH_REDIRECT_URI", "https://ltp.example.com/auth/callback")
os.environ.setdefault("LTP_SESSION_SECRET", "test-session-secret-" + "x" * 40)
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./_test_project_status.db")

_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _root not in sys.path:
    sys.path.insert(0, _root)

from backend import models, project_status as ps  # noqa: E402
from backend.business_time import business_today  # noqa: E402
from backend.auth_deps import hash_session_token  # noqa: E402

_TOK = "project-status-session-token"
_CO = 9701
_ids = iter(range(9701, 9800))   # disjoint from every other module
_client = None


def _setup():
    global _client
    if _client is None:
        from fastapi.testclient import TestClient
        from backend.database import async_session
        from backend.main import app
        _client = TestClient(app)
        _client.__enter__()

        async def seed():
            async with async_session() as db:
                u = models.User(google_sub="pstatus-sub", email="pstatus@biz.com", name="P Status", role="admin")
                db.add(u)
                await db.flush()
                db.add(models.Session(id=hash_session_token(_TOK), user_id=u.id,
                                      expires_at=datetime.now(timezone.utc) + timedelta(days=7)))
                await db.commit()
        asyncio.run(seed())
        _call("POST", "/api/companies", {"id": _CO, "name": "Status Client", "isClient": True})
    return _client


def _call(method, path, body=None):
    r = _client.request(method, path, json=body, cookies={"ltp_session": _TOK})
    assert r.status_code == 200, f"{method} {path}: {r.status_code} {r.text[:300]}"
    return r.json()


def _day(n):
    return (date.fromisoformat(business_today()) + timedelta(days=n)).isoformat()


def _project(start, end, **over):
    _setup()
    return _call("POST", "/api/projects", {
        "id": next(_ids), "name": "Status job", "companyId": _CO, "category": "Rental", "status": "upcoming",
        "startDate": _day(start), "endDate": _day(end), "contactIds": [], "budget": {}, "notes": [],
        "meetings": [], "schedule": [], **over})


def _status(pid):
    return _call("GET", f"/api/projects/{pid}")["status"]


def _doc(kind, pid, status, qty=1, invoiced=0, **over):
    return _call("POST", f"/api/{kind}", {
        "id": next(_ids), "clientType": "company", "companyId": _CO, "projectId": pid, "projectIds": [pid],
        "status": status, "activity": [],
        "sections": [{"id": "s", "label": "A", "items": [
            {"id": "i", "type": "product", "name": "Tape", "qty": qty, "unitPrice": 5, "invoicedQty": invoiced}]}],
        **over})


def test_today_is_the_business_day():
    # 10 PM Central on the 29th is already the 30th in UTC.
    assert business_today(datetime(2026, 12, 30, 4, 0, tzinfo=timezone.utc)) == "2026-12-29"
    assert business_today(datetime(2026, 12, 30, 6, 0, tzinfo=timezone.utc)) == "2026-12-30"


def test_date_rule():
    t = "2026-12-29"
    assert ps.date_status("2026-12-30", "2026-12-31", t) == "upcoming"
    assert ps.date_status("2026-12-29", "2026-12-29", t) == "in-progress"
    assert ps.date_status("2026-12-01", "2026-12-28", t) == "ended"
    assert ps.date_status("2026-12-28", "", t) == "ended"          # a one-day job
    assert ps.date_status(None, None, t) == "upcoming"


def _d(status, *lines, pid=1, pids=None, owner=None):
    return NS(status=status, project_id=pid, project_ids=pids or [],
              sections=[{"projectId": owner, "items": list(lines)}])


def test_billing_rule():
    full, part = {"qty": 2, "invoicedQty": 2}, {"qty": 2, "invoicedQty": 1}
    note, sent = {"type": "note"}, _d("sent", full)
    assert not ps.fully_billed(1, [], [])                             # nothing billed at all
    assert ps.fully_billed(1, [], [sent])                             # billed straight from the schedule
    assert ps.fully_billed(1, [_d("converted", part)], [])            # closed by hand
    assert ps.fully_billed(1, [_d("accepted", full, note)], [sent])
    assert not ps.fully_billed(1, [_d("accepted", part)], [sent])     # lines left to invoice
    assert not ps.fully_billed(1, [_d("sent", full)], [sent])         # client hasn't answered
    assert ps.fully_billed(1, [_d("draft", part), _d("declined", part)], [sent])
    assert not ps.fully_billed(1, [], [sent, _d("draft", full)])      # not sent yet
    assert ps.fully_billed(1, [], [sent, _d("draft", note)])
    # A shared document: only this job's own sections count.
    other = _d("accepted", part, pid=2, pids=[2, 1], owner=2)
    assert ps.fully_billed(1, [other], [sent])
    assert not ps.fully_billed(2, [other], [sent])


def test_dates_move_a_project_on_save():
    assert _project(1, 2)["status"] == "upcoming"
    assert _project(0, 0)["status"] == "in-progress"
    p = _project(-3, -1)
    assert p["status"] == "ended"
    # Pushing the dates out brings it back; pulling them in ends it again.
    assert _call("PUT", f"/api/projects/{p['id']}", {**p, "startDate": _day(3), "endDate": _day(4)})["status"] == "upcoming"
    assert _call("PUT", f"/api/projects/{p['id']}", {"startDate": _day(-3), "endDate": _day(-1)})["status"] == "ended"


def test_started_early_by_hand_stays_started():
    p = _project(5, 6)
    assert _call("PUT", f"/api/projects/{p['id']}", {**p, "status": "in-progress"})["status"] == "in-progress"
    assert _call("PUT", f"/api/projects/{p['id']}", {"endDate": _day(7)})["status"] == "in-progress"


def test_manual_shifts_and_cancelled_are_left_alone():
    assert _project(-3, -1, internal=True)["status"] == "upcoming"
    assert _project(-3, -1, status="cancelled")["status"] == "cancelled"


def test_completes_when_the_last_invoice_goes_out():
    pid = _project(-3, -1)["id"]
    q = _doc("quotes", pid, "accepted", qty=2, invoiced=1)
    inv = _doc("invoices", pid, "draft")
    _call("PUT", f"/api/invoices/{inv['id']}", {"status": "sent"})
    assert _status(pid) == "ended"                                    # one unit still to bill
    q["sections"][0]["items"][0]["invoicedQty"] = 2
    _call("PUT", f"/api/quotes/{q['id']}", {"sections": q["sections"], "status": "converted"})
    assert _status(pid) == "completed"


def test_billed_up_front_waits_for_the_end():
    p = _project(-1, 1)
    _doc("invoices", p["id"], "sent")
    assert _status(p["id"]) == "in-progress"
    assert _call("PUT", f"/api/projects/{p['id']}", {"endDate": _day(-1)})["status"] == "completed"


def test_deleting_a_stray_draft_completes():
    pid = _project(-3, -1)["id"]
    draft = _doc("invoices", pid, "draft")
    _doc("invoices", pid, "sent")
    assert _status(pid) == "ended"
    _call("DELETE", f"/api/invoices/{draft['id']}")
    assert _status(pid) == "completed"


def test_reopened_project_stays_open():
    pid = _project(-3, -1)["id"]
    _doc("invoices", pid, "sent")
    p = _call("GET", f"/api/projects/{pid}")
    assert p["status"] == "completed"
    # The client cannot write the hold itself; the reopen sets it.
    p = _call("PUT", f"/api/projects/{pid}", {**p, "status": "ended", "completionHold": False})
    assert (p["status"], p["completionHold"]) == ("ended", True)
    assert _call("PUT", f"/api/projects/{pid}", {"name": "Renamed"})["status"] == "ended"
    p = _call("PUT", f"/api/projects/{pid}", {"status": "completed"})
    assert (p["status"], p["completionHold"]) == ("completed", False)


def test_sweep_turns_the_calendar_page():
    pid = _project(1, 2)["id"]
    _doc("invoices", pid, "sent")

    async def sweep(n):
        from backend.database import async_session
        async with async_session() as db:
            await ps.settle(db, [pid], today=_day(n))
            await db.commit()
    for n, want in ((0, "upcoming"), (1, "in-progress"), (2, "in-progress"), (3, "completed")):
        asyncio.run(sweep(n))
        assert _status(pid) == want, (n, want)


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("PASS", name)
