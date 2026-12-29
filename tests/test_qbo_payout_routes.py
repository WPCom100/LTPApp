"""Route-level tests for the payout vendor-bill export endpoints.

  POST /api/qbo/payouts/preview   (admin; no side effects; validation report)
  POST /api/qbo/payouts/push      (admin; per-contact isolation)
  POST /api/qbo/accounts/refresh  (now also caches Expense/AP accounts)
  GET  /api/qbo/status            (now returns expenseAccounts / apAccounts)

Uses the shared TestClient (real app + shared file DB via lifespan) with seeded
admin/member sessions, mirroring tests/test_commit4_admin_signature.py. The deep
push logic is covered at the engine level (tests/test_qbo_payout_bills.py); here
we exercise the HTTP surface: auth gating, period validation, the not-connected
report + batch-abort paths, and account caching.
"""
import asyncio
import os
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

from cryptography.fernet import Fernet

os.environ.setdefault("LTP_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./_test_suite.db")

_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _root not in sys.path:
    sys.path.insert(0, _root)

from backend import crypto, models, qbo_sync, quickbooks  # noqa: E402
from backend.auth_deps import hash_session_token          # noqa: E402

_client = None
_ctr = 0


def _signed_schedule(crew_id):
    """A schedule with one confirmed + signed-off day (2026-07-08) carrying an
    authentic-shaped work.pay snapshot — total 600, one L1 unit."""
    pay = {"total": 600.0, "paidHours": 10, "otHours": 0, "mealPenaltyHours": 0, "tier": "full",
           "units": [{"serviceId": 1, "tier": "full", "paidHours": 10, "otHours": 0,
                      "dayCost": 600, "otCost": 90, "minApplied": False, "fullMargin": False, "total": 600.0}]}
    return [{
        "id": "s1", "date": "2026-07-08", "time": "08:00", "endTime": "18:00", "breaks": [],
        "positions": [{"id": "p1", "crewId": crew_id, "serviceId": 1, "role": "L1",
                       "status": "confirmed", "fullMargin": False,
                       "work": {"state": "worked", "signedAt": "2026-07-08T20:00:00Z",
                                "signedBy": "tester", "pay": pay}}],
    }]


def _margin_schedule(crew_id):
    """A signed-off day on a FULL-MARGIN position (the owner filling a role):
    the snapshot's one unit costs $0, so the day pays $0."""
    pay = {"total": 0.0, "paidHours": 10, "otHours": 0, "mealPenaltyHours": 0, "tier": "full",
           "units": [{"serviceId": 1, "tier": "full", "paidHours": 10, "otHours": 0,
                      "dayCost": 600, "otCost": 90, "minApplied": False, "fullMargin": True, "total": 0.0}]}
    return [{
        "id": "s1", "date": "2026-07-08", "time": "08:00", "endTime": "18:00", "breaks": [],
        "positions": [{"id": "p1", "crewId": crew_id, "serviceId": 1, "role": "L1",
                       "status": "confirmed", "fullMargin": True,
                       "work": {"state": "worked", "signedAt": "2026-07-08T20:00:00Z",
                                "signedBy": "tester", "pay": pay}}],
    }]


def _setup(**settings):
    """Seed admin+member sessions, a crew member with a signed payout day, a
    Service, and the given payout settings. Returns (client, admin_tok, member_tok, crew_id).
    ``_schedule`` (a callable of crew_id) swaps the seeded project's schedule."""
    global _client, _ctr
    _ctr += 1
    schedule_for = settings.pop("_schedule", _signed_schedule)
    tag = f"p{_ctr}"
    base = 930000 + _ctr * 10
    crew_id = base + 1

    if _client is None:
        from fastapi.testclient import TestClient
        from backend.main import app
        _client = TestClient(app)
        _client.__enter__()

    from backend.database import async_session

    async def seed():
        async with async_session() as db:
            admin = models.User(google_sub=f"pa-admin-{tag}", email=f"pa-admin-{tag}@biz.com",
                                name="Admin", role="admin")
            member = models.User(google_sub=f"pa-mem-{tag}", email=f"pa-mem-{tag}@biz.com",
                                 name="Member", role="member")
            db.add_all([admin, member])
            await db.flush()
            db.add_all([
                models.Session(id=hash_session_token(f"pa-admin-{tag}"), user_id=admin.id,
                               expires_at=datetime.now(timezone.utc) + timedelta(days=7)),
                models.Session(id=hash_session_token(f"pa-mem-{tag}"), user_id=member.id,
                               expires_at=datetime.now(timezone.utc) + timedelta(days=7)),
                models.Contact(id=crew_id, first_name="Alex", last_name=f"Crew{_ctr}", is_crew=True),
                models.Service(id=base + 3, role="L1", day_rate=1000, day_cost=600),
                models.Project(id=base + 2, name=f"Fest{_ctr}", schedule=schedule_for(crew_id)),
            ])
            await db.flush()
            # Payout settings (merge — never clobber other keys).
            for k, v in settings.items():
                await qbo_sync._settings_set(db, k, v)
            await db.commit()

    asyncio.run(seed())
    return _client, f"pa-admin-{tag}", f"pa-mem-{tag}", crew_id


_PERIOD = {"periodStart": "2026-07-06", "periodEnd": "2026-07-19"}


# ── Auth gating ──────────────────────────────────────────────────────────────

def test_preview_requires_admin():
    client, admin, member, _ = _setup(payPeriodAnchor="2026-07-06")
    assert client.post("/api/qbo/payouts/preview", json=_PERIOD).status_code == 401
    assert client.post("/api/qbo/payouts/preview", json=_PERIOD,
                       cookies={"ltp_session": member}).status_code == 403


def test_push_requires_admin():
    client, admin, member, _ = _setup(payPeriodAnchor="2026-07-06")
    assert client.post("/api/qbo/payouts/push", json=_PERIOD).status_code == 401
    assert client.post("/api/qbo/payouts/push", json=_PERIOD,
                       cookies={"ltp_session": member}).status_code == 403


# ── Period validation ────────────────────────────────────────────────────────

def test_preview_bad_period_range():
    client, admin, _, _ = _setup(payPeriodAnchor="2026-07-06")
    # A range that isn't a real pay-period boundary is rejected.
    r = client.post("/api/qbo/payouts/preview",
                    json={"periodStart": "2026-07-07", "periodEnd": "2026-07-20"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 400 and r.json()["reason"] == "bad_period"


# ── Preview report ───────────────────────────────────────────────────────────

def test_preview_reports_draft_and_not_connected():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", payPeriodPayDayOffsetDays=5,
                                       qboPayoutExpenseAccountId="80")
    r = client.post("/api/qbo/payouts/preview", json=_PERIOD, cookies={"ltp_session": admin})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["period"]["payDay"] == "2026-07-24"
    assert body["connected"] is False
    assert any("not connected" in b.lower() for b in body["blocks"])
    card = next((c for c in body["contacts"] if c["contactId"] == crew_id), None)
    assert card is not None, "seeded crew payout should appear"
    assert card["total"] == 600.0 and card["blocked"] is False
    assert card["billStatus"] == "new" and card["lineCount"] == 1
    assert card["days"][0]["amount"] == 600.0


# ── Push abort/validation paths (no HTTP needed) ─────────────────────────────

def test_push_no_expense_account_blocks():
    # Explicitly clear the default expense account for this test's run.
    client, admin, _, _ = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId=None)
    r = client.post("/api/qbo/payouts/push", json=_PERIOD, cookies={"ltp_session": admin})
    assert r.status_code == 400 and r.json()["reason"] == "no_expense_account"


def test_push_not_connected_aborts_batch():
    client, admin, _, _ = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId="80")
    # No QboConnection row seeded -> load_connection raises QboNotConnected -> 409.
    r = client.post("/api/qbo/payouts/push", json=_PERIOD, cookies={"ltp_session": admin})
    assert r.status_code == 409 and r.json()["reason"] == "not_connected"


# ── $0 periods (full margin only): settled on export, no QuickBooks call ─────

def test_preview_zero_period_is_selectable_not_blocked():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId="80",
                                       _schedule=_margin_schedule)
    r = client.post("/api/qbo/payouts/preview", json=_PERIOD, cookies={"ltp_session": admin})
    assert r.status_code == 200, r.text
    card = next(c for c in r.json()["contacts"] if c["contactId"] == crew_id)
    assert card["zero"] is True and card["blocked"] is False and card["billStatus"] == "zero", card
    assert card["total"] == 0.0 and card["lineCount"] == 0
    assert card["days"] == [{"date": "2026-07-08", "projectName": f"Fest{_ctr}", "tier": "full", "amount": 0.0}]


def test_push_settles_zero_period_without_quickbooks_then_reads_paid():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", payPeriodPayDayOffsetDays=5,
                                       qboPayoutExpenseAccountId="80", _schedule=_margin_schedule)
    proj_id = crew_id + 1
    # "Connected", but every QuickBooks call is a hard failure: the settle path
    # must not make one.
    names = ("load_connection", "query", "create_vendor", "get_vendor", "update_vendor",
             "create_bill", "update_bill", "get_bill")
    saved = {n: getattr(quickbooks, n) for n in names}
    quickbooks.load_connection = AsyncMock(return_value=SimpleNamespace(realm_id="1", environment="sandbox"))
    for n in names[1:]:
        setattr(quickbooks, n, AsyncMock(side_effect=AssertionError("QuickBooks must not be called for a $0 period")))
    try:
        r = client.post("/api/qbo/payouts/push", json=dict(_PERIOD, contactIds=[crew_id]),
                        cookies={"ltp_session": admin})
    finally:
        for n, fn in saved.items():
            setattr(quickbooks, n, fn)
    assert r.status_code == 200, r.text
    assert r.json()["results"] == [{"ok": True, "action": "settled", "contactId": crew_id,
                                    "qbBillId": None, "amount": 0.0, "zero": True}]

    # The day now reads exported + paid on the Payouts tab, flagged as a $0 settlement.
    r = client.post("/api/qbo/payouts/day-status", json=_PERIOD, cookies={"ltp_session": admin})
    assert r.status_code == 200, r.text
    d = r.json()["days"]["%s|%s|2026-07-08" % (crew_id, proj_id)]
    assert d["status"] == "paid" and d["paid"] is True and d["zero"] is True
    assert d["qbBillId"] is None and d["docNumber"] is None and d["paidAt"]

    # And the preview shows it settled — paid, nothing more to export.
    r = client.post("/api/qbo/payouts/preview", json=_PERIOD, cookies={"ltp_session": admin})
    card = next(c for c in r.json()["contacts"] if c["contactId"] == crew_id)
    assert card["billStatus"] == "paid" and card["blocked"] is True and "Settled at $0" in card["reason"]
    assert card["existingBill"]["paidAt"] and card["existingBill"]["qbBillId"] is None

    # Editing that day in the schedule now trips the paid-day guard like any paid day.
    from backend.database import async_session

    async def edit_under_settlement():
        async with async_session() as db:
            proj = await db.get(models.Project, proj_id)
            moved = [dict(proj.schedule[0], time="09:00")]
            from backend import payouts
            return await payouts.paid_day_conflicts(db, proj_id, proj.schedule, moved)
    hits = asyncio.run(edit_under_settlement())
    assert len(hits) == 1 and hits[0]["date"] == "2026-07-08" and hits[0]["zero"] is True
    assert hits[0]["docNumber"] is None and hits[0]["amount"] == 0.0


# ── Per-shift day-status ─────────────────────────────────────────────────────

def test_day_status_reports_paid():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", payPeriodPayDayOffsetDays=5,
                                       qboPayoutExpenseAccountId="80")
    proj_id = crew_id + 1   # _setup seeds the project at base+2 (crew_id is base+1)
    from backend.database import async_session

    async def seed_bill():
        async with async_session() as db:
            pb = models.PayoutBill(contact_id=crew_id, period_start="2026-07-06", period_end="2026-07-19",
                                   doc_number="PAY-26-14", qb_bill_id="B1", qb_sync_status="synced",
                                   line_signature="STALE", amount=600.0, qb_paid_at=datetime.now(timezone.utc))
            db.add(pb)
            await db.flush()
            db.add(models.PayoutBillLine(payout_bill_id=pb.id, contact_id=crew_id, project_id=proj_id,
                                         date="2026-07-08", amount=600.0))
            await db.commit()

    asyncio.run(seed_bill())
    r = client.post("/api/qbo/payouts/day-status",
                    json={"periodStart": "2026-07-06", "periodEnd": "2026-07-19"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 200, r.text
    days = r.json()["days"]
    key = "%s|%s|2026-07-08" % (crew_id, proj_id)
    assert key in days and days[key]["paid"] is True
    assert days[key]["status"] in ("paid", "paid_changed") and days[key]["docNumber"] == "PAY-26-14"


def test_notify_edit_stamps_paid_bill():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId="80")
    proj_id = crew_id + 1
    from backend.database import async_session

    async def seed_bill():
        async with async_session() as db:
            pb = models.PayoutBill(contact_id=crew_id, period_start="2026-07-06", period_end="2026-07-19",
                                   doc_number="PAY-26-14", qb_bill_id="B1", qb_sync_status="synced",
                                   amount=600.0, qb_paid_at=datetime.now(timezone.utc))
            db.add(pb)
            await db.flush()
            db.add(models.PayoutBillLine(payout_bill_id=pb.id, contact_id=crew_id, project_id=proj_id,
                                         date="2026-07-08", amount=600.0))
            await db.commit()
            return pb.id

    pb_id = asyncio.run(seed_bill())
    r = client.post("/api/qbo/payouts/notify-edit",
                    json={"contactId": crew_id, "projectId": proj_id, "date": "2026-07-08", "where": "schedule"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 200 and r.json()["ok"] is True

    async def check():
        async with async_session() as db:
            pb = await db.get(models.PayoutBill, pb_id)
            return [a.get("type") for a in (pb.activity or [])]
    assert "qbo_payout_edited_after_paid" in asyncio.run(check())


def test_day_status_rejects_bad_range():
    # A signed-in caller can't scrape/DoS via an unvalidated, unbounded range.
    client, admin, member, _ = _setup(payPeriodAnchor="2026-07-06")
    # Malformed date.
    r = client.post("/api/qbo/payouts/day-status",
                    json={"periodStart": "not-a-date", "periodEnd": "2026-07-19"},
                    cookies={"ltp_session": member})
    assert r.status_code == 400 and r.json()["reason"] == "bad_range"
    # Reversed range.
    r = client.post("/api/qbo/payouts/day-status",
                    json={"periodStart": "2026-07-19", "periodEnd": "2026-07-06"},
                    cookies={"ltp_session": member})
    assert r.status_code == 400 and r.json()["reason"] == "bad_range"
    # Absurdly wide range (the "0000-01-01 … 9999-12-31" scrape).
    r = client.post("/api/qbo/payouts/day-status",
                    json={"periodStart": "0001-01-01", "periodEnd": "9999-12-31"},
                    cookies={"ltp_session": member})
    assert r.status_code == 400 and r.json()["reason"] == "range_too_wide"


def test_notify_edit_noop_on_unpaid_bill():
    # notify-edit only stamps/pushes for a genuinely PAID bill line; an unpaid
    # bill (or no ledger line at all) is a silent no-op — no forged activity,
    # no push storm.
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId="80")
    proj_id = crew_id + 1
    from backend.database import async_session

    async def seed_unpaid():
        async with async_session() as db:
            pb = models.PayoutBill(contact_id=crew_id, period_start="2026-07-06", period_end="2026-07-19",
                                   doc_number="PAY-26-14", qb_bill_id="B1", qb_sync_status="synced",
                                   amount=600.0, qb_paid_at=None)   # NOT paid
            db.add(pb)
            await db.flush()
            db.add(models.PayoutBillLine(payout_bill_id=pb.id, contact_id=crew_id, project_id=proj_id,
                                         date="2026-07-08", amount=600.0))
            await db.commit()
            return pb.id

    pb_id = asyncio.run(seed_unpaid())
    # Unpaid bill line -> no-op.
    r = client.post("/api/qbo/payouts/notify-edit",
                    json={"contactId": crew_id, "projectId": proj_id, "date": "2026-07-08", "where": "schedule"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 200 and r.json().get("notified") is False
    # No ledger line at all (stranger picking a random contact/date) -> no-op.
    r = client.post("/api/qbo/payouts/notify-edit",
                    json={"contactId": crew_id, "date": "2020-01-01", "where": "payouts"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 200 and r.json().get("notified") is False
    # Malformed date -> 400 before any lookup.
    r = client.post("/api/qbo/payouts/notify-edit",
                    json={"contactId": crew_id, "date": "07/08/2026"},
                    cookies={"ltp_session": admin})
    assert r.status_code == 400 and r.json()["reason"] == "bad_date"

    async def check_no_stamp():
        async with async_session() as db:
            pb = await db.get(models.PayoutBill, pb_id)
            return [a.get("type") for a in (pb.activity or [])]
    assert "qbo_payout_edited_after_paid" not in asyncio.run(check_no_stamp())


def test_status_reports_payout_faults():
    # A payout bill in `error` and one with an amount mismatch both surface in
    # /status.payoutErrors (the Settings → Error Log QuickBooks Faults feed).
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06")
    from backend.database import async_session

    async def seed():
        async with async_session() as db:
            if await db.get(models.QboConnection, 1) is None:
                db.add(models.QboConnection(
                    id=1, realm_id="9999999999", environment="sandbox",
                    access_token_enc=crypto.encrypt_token("a"), refresh_token_enc=crypto.encrypt_token("r"),
                    access_token_expires_at=datetime.now(timezone.utc) + timedelta(hours=1)))
            db.add(models.PayoutBill(
                contact_id=crew_id, period_start="2026-07-06", period_end="2026-07-19",
                doc_number="PAY-26-14", qb_sync_status="error", amount=600.0,
                qb_last_error="QuickBooks Fault: boom",
                activity=[{"type": "qbo_payout_failed", "message": "QuickBooks payout bill failed",
                           "date": "2026-07-20", "time": "10:00"}]))
            db.add(models.PayoutBill(
                contact_id=crew_id, period_start="2026-06-22", period_end="2026-07-05",
                doc_number="PAY-26-13", qb_sync_status="synced", amount=600.0, qb_total_amt=650.0,
                qb_last_error="QuickBooks total $650.00 ≠ computed $600.00"))
            await db.commit()

    asyncio.run(seed())
    s = client.get("/api/qbo/status", cookies={"ltp_session": admin}).json()
    pe = s.get("payoutErrors") or []
    assert len(pe) == 2, pe
    ctxs = " ".join(p["context"] for p in pe)
    assert "PAY-26-14" in ctxs and "PAY-26-13" in ctxs
    assert any("boom" in (p.get("errorDetail") or "") for p in pe)
    assert s["amountMismatchCount"] == 1


# ── Account refresh now caches Expense + AP; status returns them ─────────────

def test_accounts_refresh_caches_expense_and_ap():
    client, admin, _, _ = _setup(payPeriodAnchor="2026-07-06")
    from backend.database import async_session

    async def seed_conn():
        async with async_session() as db:
            existing = await db.get(models.QboConnection, 1)
            if existing is None:
                db.add(models.QboConnection(
                    id=1, realm_id="9999999999", environment="sandbox",
                    access_token_enc=crypto.encrypt_token("a"), refresh_token_enc=crypto.encrypt_token("r"),
                    access_token_expires_at=datetime.now(timezone.utc) + timedelta(hours=1)))
                await db.commit()

    asyncio.run(seed_conn())

    saved = {n: getattr(quickbooks, n) for n in ("list_income_accounts", "list_expense_accounts", "list_ap_accounts")}
    quickbooks.list_income_accounts = AsyncMock(return_value=[{"Id": "1", "Name": "Sales"}])
    quickbooks.list_expense_accounts = AsyncMock(return_value=[{"Id": "80", "Name": "Contract Labor", "AccountType": "Expense"}])
    quickbooks.list_ap_accounts = AsyncMock(return_value=[{"Id": "33", "Name": "Accounts Payable", "AccountType": "Accounts Payable"}])
    try:
        r = client.post("/api/qbo/accounts/refresh", cookies={"ltp_session": admin})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["expenseAccounts"] == [{"id": "80", "name": "Contract Labor", "type": "Expense"}]
        assert body["apAccounts"] == [{"id": "33", "name": "Accounts Payable", "type": "Accounts Payable"}]
        # And /status now surfaces them.
        s = client.get("/api/qbo/status", cookies={"ltp_session": admin}).json()
        assert s["expenseAccounts"] and s["expenseAccounts"][0]["id"] == "80"
        assert s["apAccounts"] and s["apAccounts"][0]["id"] == "33"
    finally:
        for n, fn in saved.items():
            setattr(quickbooks, n, fn)


if __name__ == "__main__":
    import traceback
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    passed = failed = 0
    for fn in fns:
        try:
            fn()
            passed += 1
            print("  [PASS] " + fn.__name__)
        except Exception:
            failed += 1
            print("  [FAIL] " + fn.__name__)
            traceback.print_exc()
    if _client is not None:
        _client.__exit__(None, None, None)
    print("qbo-payout-routes suite — PASS: %d   FAIL: %d" % (passed, failed))
    raise SystemExit(1 if failed else 0)


# ── Payouts not exported yet (the dashboard's check) ─────────────────────────

def _pending(client, admin, today):
    """GET /payouts/pending as if the business day were `today`."""
    from backend.routes import qbo as qbo_routes
    saved = qbo_routes.business_today
    qbo_routes.business_today = lambda: today
    try:
        return client.get("/api/qbo/payouts/pending", cookies={"ltp_session": admin})
    finally:
        qbo_routes.business_today = saved


def test_pending_requires_admin():
    client, admin, member, _ = _setup(payPeriodAnchor="2026-07-06")
    assert client.get("/api/qbo/payouts/pending").status_code == 401
    assert client.get("/api/qbo/payouts/pending", cookies={"ltp_session": member}).status_code == 403
    assert client.get("/api/qbo/payouts/pending", cookies={"ltp_session": admin}).status_code == 200


def test_pending_starts_the_day_after_the_period_ends():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", payPeriodPayDayOffsetDays=5,
                                       qboPayoutExpenseAccountId="80")
    # Sunday the 19th is the period's last day: nothing is late yet.
    # (The suite shares one database, so other tests' shifts may sit in this or
    # an earlier period: look for this period, not for an empty list.)
    last_day = _pending(client, admin, "2026-07-19").json()
    assert last_day["configured"] is True
    assert all(p["start"] != "2026-07-06" for p in last_day["periods"])

    # Monday the 20th: the period has ended and the signed day is not exported.
    body = _pending(client, admin, "2026-07-20").json()
    assert body["configured"] is True
    period = body["periods"][0]
    assert period["start"] == "2026-07-06" and period["end"] == "2026-07-19" and period["payDay"] == "2026-07-24"
    assert period["crewCount"] >= 1 and period["total"] >= 600.0
    assert any(n.startswith("Alex Crew") for n in period["names"])


def test_pending_leaves_out_what_is_exported_and_looks_back_three_periods():
    client, admin, _, crew_id = _setup(payPeriodAnchor="2026-07-06", qboPayoutExpenseAccountId="80")
    before = _pending(client, admin, "2026-07-20").json()["periods"][0]

    # Export this crew member's bill by hand: an up-to-date PayoutBill row whose
    # signature matches what the planner would bill today.
    from backend import payouts as payouts_mod, qbo_payouts
    from backend.database import async_session
    from backend.routes import qbo as qbo_routes
    from sqlalchemy import select

    async def export():
        async with async_session() as db:
            period, _err = await qbo_routes._resolve_period(db, "2026-07-06", "2026-07-19")
            drafts = await payouts_mod.load_payout_drafts(db, period["start"], period["end"])
            services = (await db.execute(select(models.Service))).scalars().all()
            accounts = await qbo_payouts.resolve_payout_accounts(db, services)
            draft = next(d for d in drafts if d["contact_id"] == crew_id)
            plan = qbo_payouts.plan_bill(crew_id, draft, period, accounts)
            db.add(models.PayoutBill(contact_id=crew_id, period_start=period["start"], period_end=period["end"],
                                     period_index=period["index"], doc_number=plan["doc_number"],
                                     amount=plan["total"], line_signature=plan["signature"],
                                     qb_bill_id="9001", qb_sync_status="synced"))
            await db.commit()

    asyncio.run(export())
    after = _pending(client, admin, "2026-07-20").json()["periods"]
    after = after[0] if after else {"crewCount": 0, "total": 0.0, "names": []}
    assert after["crewCount"] == before["crewCount"] - 1
    assert round(before["total"] - after["total"], 2) == 600.0

    # Four periods on, July 6-19 is outside the three the dashboard looks back over.
    later = _pending(client, admin, "2026-09-20").json()["periods"]
    assert all(p["start"] != "2026-07-06" for p in later)
    assert len(later) <= 3


def test_pending_says_when_pay_periods_are_not_set_up():
    client, admin, _, _ = _setup(payPeriodAnchor=None)
    assert _pending(client, admin, "2026-07-20").json() == {"configured": False, "periods": []}
