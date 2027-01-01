"""Stored quote and invoice numbers (backend/doc_numbers.py): given once at
creation, restarting at 001 each year, and the backfill that fixed the numbers
of everything sent before they were stored.

Runs under pytest, sharing the session-wide DB from tests/conftest.py.
"""
import importlib.util
import os
import sys
from datetime import datetime, timedelta, timezone

import sqlalchemy as sa

_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _root not in sys.path:
    sys.path.insert(0, _root)

from backend import doc_numbers, models  # noqa: E402
from backend.auth_deps import hash_session_token  # noqa: E402
from backend.pdf_generator import doc_ref  # noqa: E402
from backend.qbo_sync import _invoice_ref  # noqa: E402

_MIG = os.path.join(_root, "alembic", "versions", "2027_01_01_1200-c1e3a5b7d9f2_document_numbers.py")
_TOK = "doc-numbers-admin-session"


def test_next_number_restarts_each_year():
    taken = ["2026-070", "2026-009", None, "junk"]
    assert doc_numbers.next_number(taken, "2027") == "2027-001"
    assert doc_numbers.next_number(taken, "2026") == "2026-071"
    assert doc_numbers.next_number(["2027-999", "2027-1000"], "2027") == "2027-1001"


def test_refs_read_the_stored_number():
    q = {"id": 88, "docNumber": "2026-070", "createdDate": "2027-01-01"}
    assert doc_ref("quote", q) == "Q-2026-070"
    inv = models.Invoice(id=90, doc_number="2026-082", invoice_date="2027-01-05")
    assert _invoice_ref(inv) == "INV-2026-082"


def test_backfill_keeps_old_numbers_and_restarts_2027(tmp_path, monkeypatch):
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    spec = importlib.util.spec_from_file_location("document_numbers", _MIG)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    engine = sa.create_engine(f"sqlite:///{tmp_path}/m.db")
    meta = sa.MetaData()
    q = sa.Table("quotes", meta, sa.Column("id", sa.Integer, primary_key=True), sa.Column("sent_date", sa.String),
                 sa.Column("created_at", sa.DateTime(timezone=True)))
    i = sa.Table("invoices", meta, sa.Column("id", sa.Integer, primary_key=True), sa.Column("invoice_date", sa.String),
                 sa.Column("created_at", sa.DateTime(timezone=True)))
    meta.create_all(engine)
    utc = lambda *a: datetime(*a, tzinfo=timezone.utc)  # noqa: E731
    with engine.begin() as c:
        c.execute(q.insert(), [
            {"id": 56, "sent_date": "", "created_at": utc(2026, 10, 26, 15)},            # a draft never sent
            {"id": 70, "sent_date": "2026-12-16", "created_at": utc(2026, 12, 16, 15)},
            {"id": 71, "sent_date": "", "created_at": utc(2027, 1, 1, 3)},               # still Dec 31 in Central
            {"id": 72, "sent_date": "", "created_at": utc(2027, 1, 1, 15)},
            {"id": 75, "sent_date": "", "created_at": utc(2027, 1, 2, 15)}])
        c.execute(i.insert(), [
            {"id": 82, "invoice_date": "2026-12-30", "created_at": utc(2026, 12, 30, 15)},
            {"id": 83, "invoice_date": "2027-01-02", "created_at": utc(2027, 1, 2, 15)}])
        monkeypatch.setattr(mig, "op", Operations(MigrationContext.configure(c)))
        mig.upgrade()
        read = lambda t: dict(c.execute(sa.text(f"SELECT id, doc_number FROM {t}")).all())  # noqa: E731
        assert read("quotes") == {56: "2026-056", 70: "2026-070", 71: "2026-071", 72: "2027-001", 75: "2027-002"}
        assert read("invoices") == {82: "2026-082", 83: "2027-001"}
        mig.downgrade()
        assert "doc_number" not in {x["name"] for x in sa.inspect(c).get_columns("quotes")}


def test_server_numbers_new_documents_once(monkeypatch):
    from fastapi.testclient import TestClient
    from backend.database import async_session
    from backend.main import app

    # A year no other test module uses, so the shared DB can't shift the count.
    monkeypatch.setattr(doc_numbers, "business_today", lambda: "2041-01-01")
    with TestClient(app) as client:
        async def seed():
            async with async_session() as db:
                u = models.User(google_sub="doc-num", email="docnum@example.com", name="N", role="admin")
                db.add(u)
                await db.flush()
                now = datetime.now(timezone.utc)
                db.add(models.Session(id=hash_session_token(_TOK), user_id=u.id,
                                      expires_at=now + timedelta(days=1), last_used_at=now))
                await db.commit()
        client.portal.call(seed)
        h = {"Cookie": f"ltp_session={_TOK}", "Origin": "http://testserver"}

        def post(path, **body):
            r = client.post(f"/api/{path}", json={"clientType": "company", "status": "draft", "sections": [], **body}, headers=h)
            assert r.status_code == 200, r.text
            return r.json()

        made = [("quotes", post("quotes", id=9701, docNumber="1999-500"))]   # a client can't pick the number
        made.append(("quotes", post("quotes", id=9702)))
        assert [d["docNumber"] for _, d in made] == ["2041-001", "2041-002"]
        # Quotes carry the day they were created, and a client can't move it.
        from backend.business_time import business_today as real_today
        q = made[0][1]
        r = client.put("/api/quotes/9701", json={**q, "createdDate": "1999-01-01", "notes": "x"}, headers={**h, "If-Match": q["_rev"]})
        assert r.status_code == 200, r.text
        assert q["createdDate"] == r.json()["createdDate"] == real_today()
        inv = post("invoices", id=9703, invoiceDate="2041-01-01")
        made.append(("invoices", inv))
        late = post("invoices", id=9704, invoiceDate="2040-12-31")
        made.append(("invoices", late))
        assert (inv["docNumber"], late["docNumber"]) == ("2041-001", "2040-001")

        r = client.put("/api/invoices/9703", json={**inv, "docNumber": "2041-777", "invoiceDate": "2042-02-01"},
                       headers={**h, "If-Match": inv["_rev"]})
        assert r.status_code == 200, r.text
        assert (r.json()["invoiceDate"], r.json()["docNumber"]) == ("2042-02-01", "2041-001")
        for path, d in made:
            client.delete(f"/api/{path}/{d['id']}", headers=h)
