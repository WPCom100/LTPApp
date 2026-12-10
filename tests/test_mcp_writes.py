"""Claude connector edit tools (backend/mcp_writes.py), end to end over /mcp.

Covers:
  - every edit tool is listed as not read-only, and refuses (changing nothing)
    until the connection's Allow edits switch is on
  - companies, contacts and crew: the forms' checks, duplicate refusal, and no
    crew invite
  - update_crew: the Crew tab's edit, only the fields given, phone tidied,
    the form's checks, and deactivating someone with live positions only on
    confirm_deactivate (their assignments stay)
  - projects: created upcoming; date changes that strand scheduled days refused
  - schedule edits saved through PUT /api/projects with the change logged
    "(via Claude)"; a crew conflict stops the save until confirm_conflicts
  - a direct crew booking is a silent, already-accepted request with the
    positions confirmed, and nothing emailed
  - confirm_crew: accepted → confirmed like Labor's Confirm, then the app's own
    crewConfirmed email through the notify route (stubbed here), listing only
    the shifts the crew member now holds; notify false sends nothing
  - send_crew_requests: one request through the send route, positions
    open → requested, the app's crewRequest email (stubbed); no token returned
  - send_crew_portal_invite: the invite route, the app's invitation email
    (stubbed); the sign-up link is never returned, even when mail fails
  - send_schedule_change: the notify route with the tray's crewScheduleChanged
    snapshot (new and previous times, stubbed mail), only shifts the crew
    member actively holds, the schedule untouched; edit_schedule names the
    moved shift with its previous call in crewToTell
  - draft quotes: created, lines priced from the catalog, a line changed, the
    discount set; dry_run saves nothing; a sent quote is refused
  - add_quote_note: a note line on a sent quote, totals and status unchanged
  - labor priced from the schedule onto a new draft quote
  - Create Invoice on an accepted quote, and a blank invoice with lines
  - the short-lived session each edit signs in with is gone afterwards
"""
import asyncio
import os
import sys
from datetime import date, datetime, timedelta, timezone

import pytest
from cryptography.fernet import Fernet

os.environ.setdefault("LTP_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
os.environ.setdefault("LTP_OAUTH_REDIRECT_URI", "https://ltp.example.com/auth/callback")
os.environ.setdefault("LTP_SESSION_SECRET", "test-session-secret-" + "x" * 40)
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./_test_mcp_writes.db")

_here = os.path.dirname(os.path.abspath(__file__))
_root = os.path.dirname(_here)
if _root not in sys.path:
    sys.path.insert(0, _root)
if _here not in sys.path:
    sys.path.insert(0, _here)

from backend import models  # noqa: E402
from backend.auth_deps import hash_session_token  # noqa: E402

ADMIN_TOK = "mcpw-admin-session-token-" + "w" * 20

CO = 17001
CO_OTHER = 17002
CLIENT_PERSON = 17101
CREW_A = 17102
CREW_B = 17103
SVC = 17201
SVC_A1 = 17202
FEE = 17251
PROJ = 17301
PROJ_OTHER = 17302
QUOTE_SENT = 17401

D0 = (date.today() + timedelta(days=20))
D1 = D0.isoformat()
D2 = (D0 + timedelta(days=1)).isoformat()
D3 = (D0 + timedelta(days=2)).isoformat()

_client = None
_seeded = False
_admin_id = None


def _setup():
    global _client, _seeded, _admin_id
    if _client is None:
        from fastapi.testclient import TestClient
        from backend.main import app
        _client = TestClient(app, base_url="https://testserver")
        _client.__enter__()
    if not _seeded:
        from backend.database import async_session

        async def seed():
            global _admin_id
            async with async_session() as db:
                now = datetime.now(timezone.utc)
                admin = models.User(google_sub="mcpw-admin", email="mcpw-admin@biz.com", name="Writes Admin", role="admin")
                db.add(admin)
                await db.flush()
                _admin_id = admin.id
                db.add(models.Session(id=hash_session_token(ADMIN_TOK), user_id=admin.id,
                                      expires_at=now + timedelta(days=7)))
                db.add(models.Company(id=CO, name="Wakeland High School", is_client=True, status="active"))
                db.add(models.Company(id=CO_OTHER, name="First Methodist", is_client=True, status="active"))
                db.add(models.Contact(id=CLIENT_PERSON, first_name="Tina", last_name="Director", email="tina@wakeland.org",
                                      phone="(214) 555-0100", role="Director", company_ids=[CO]))
                db.add(models.Contact(id=CREW_A, first_name="Clayton", last_name="Rig", is_crew=True,
                                      crew_status="active", email="clayton@crew.com"))
                db.add(models.Contact(id=CREW_B, first_name="Brent", last_name="Tech", is_crew=True, crew_status="active"))
                db.add(models.Service(id=SVC, role="L1", description="Lead Lighting Tech", department="Lighting",
                                      day_rate=500, half_day=250, hourly_rate=50, ot_rate=75,
                                      day_cost=350, half_day_cost=175, hourly_cost=35, ot_cost=52.5))
                db.add(models.Service(id=SVC_A1, role="A1", description="Audio Engineer", department="Audio",
                                      day_rate=600, half_day=300, hourly_rate=60, ot_rate=90,
                                      day_cost=400, half_day_cost=200, hourly_cost=40, ot_cost=60))
                db.add(models.Fee(id=FEE, name="Delivery", category="Logistics", unit="trip", unit_price=150, cost=0))
                await db.flush()
                db.add(models.Project(id=PROJ, name="Wakeland Winter Concert", company_id=CO, category="Labor",
                                      status="upcoming", start_date=D1, end_date=D3, venue="Wakeland PAC",
                                      schedule=[{"id": "w-s1", "title": "Load In", "date": D1, "endDate": D1,
                                                 "time": "08:00", "endTime": "16:00", "positions": [
                                                     {"id": "w-p1", "role": "L1", "serviceId": SVC, "crewId": None, "status": "open"}]}],
                                      fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
                db.add(models.Project(id=PROJ_OTHER, name="FUMC Lessons and Carols", company_id=CO_OTHER,
                                      category="Labor", status="upcoming", start_date=D1, end_date=D1,
                                      schedule=[{"id": "o-s1", "title": "Service", "date": D1, "endDate": D1,
                                                 "time": "09:00", "endTime": "12:00", "positions": [
                                                     {"id": "o-p1", "role": "L1", "serviceId": SVC, "crewId": CREW_B,
                                                      "status": "confirmed"}]}],
                                      fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
                await db.flush()
                db.add(models.Quote(id=QUOTE_SENT, client_type="company", company_id=CO, project_id=PROJ,
                                    status="sent", share_token="mcpw-sent-quote-share-token",
                                    sections=[{"id": "qs1", "label": "Labor", "items": []}],
                                    global_discount={"type": "none", "value": 0},
                                    activity=[{"id": "va-client-open", "date": "2026-12-01", "time": "09:00",
                                               "type": "recipient_opened", "user": "Russell Caudle",
                                               "userId": None, "message": "Opened by Russell Caudle"}]))
                await db.commit()

        asyncio.run(seed())
        _seeded = True
    return _client


@pytest.fixture
def client(monkeypatch):
    from backend import rate_limit
    monkeypatch.setattr(rate_limit, "_state", rate_limit._RateLimitState())
    monkeypatch.setenv("LTP_MCP_ENABLED", "1")
    c = _setup()
    c.cookies.clear()
    yield c
    c.cookies.clear()


# ── OAuth helpers (as in test_mcp_connector.py) ─────────────────────────────

CALLBACK = "https://claude.ai/api/mcp/auth_callback"


def _connect(c):
    import base64
    import hashlib
    from urllib.parse import parse_qs, urlparse
    from backend import mcp_auth
    r = c.post("/oauth/register", json={"client_name": "Claude", "redirect_uris": [CALLBACK]})
    assert r.status_code == 201, r.text
    client_id = r.json()["client_id"]
    verifier = base64.urlsafe_b64encode(os.urandom(32)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    params = {"response_type": "code", "client_id": client_id, "redirect_uri": CALLBACK,
              "code_challenge": challenge, "code_challenge_method": "S256", "state": "st",
              "scope": "ltp.read", "resource": mcp_auth.origin() + "/mcp"}
    c.cookies.set("ltp_session", ADMIN_TOK)
    page = c.get("/oauth/authorize", params=params, follow_redirects=False)
    assert page.status_code == 200, page.text
    nonce = page.text.split('name="consent_nonce" value="')[1].split('"')[0]
    r = c.post("/oauth/authorize", data={**params, "consent_nonce": nonce, "decision": "approve"},
               follow_redirects=False)
    assert r.status_code == 302
    code = parse_qs(urlparse(r.headers["location"]).query)["code"][0]
    c.cookies.clear()
    tok = c.post("/oauth/token", data={"grant_type": "authorization_code", "code": code, "redirect_uri": CALLBACK,
                                       "client_id": client_id, "code_verifier": verifier})
    assert tok.status_code == 200, tok.text
    return tok.json()["access_token"]


def _grant_id(c):
    c.cookies.set("ltp_session", ADMIN_TOK)
    conns = c.get("/api/mcp/status").json()["connections"]
    c.cookies.clear()
    return conns[0]["id"]  # newest first


def _allow(c, allow=True):
    gid = _grant_id(c)
    c.cookies.set("ltp_session", ADMIN_TOK)
    r = c.post(f"/api/mcp/grants/{gid}/allow-writes", json={"allow": allow})
    c.cookies.clear()
    assert r.status_code == 200 and r.json()["allowWrites"] is allow, r.text


def _rpc(c, token, method, params=None):
    body = {"jsonrpc": "2.0", "id": 1, "method": method}
    if params is not None:
        body["params"] = params
    return c.post("/mcp", json=body, headers={"Authorization": f"Bearer {token}"})


def _call_raw(c, token, name, args=None):
    r = _rpc(c, token, "tools/call", {"name": name, "arguments": args or {}})
    assert r.status_code == 200, r.text
    return r.json()["result"]


def _call(c, token, name, args=None):
    res = _call_raw(c, token, name, args)
    assert res["isError"] is False, res
    return res["structuredContent"]


def _err(c, token, name, args=None):
    res = _call_raw(c, token, name, args)
    assert res["isError"] is True, res
    return res["content"][0]["text"]


def _get(c, path):
    c.cookies.set("ltp_session", ADMIN_TOK)
    r = c.get(path)
    c.cookies.clear()
    assert r.status_code == 200, r.text
    return r.json()


_tok = None


def _editor(c):
    """One connection with Allow edits on, shared by the tests below."""
    global _tok
    if _tok is None:
        _tok = _connect(c)
        _allow(c, True)
    return _tok


# ── Gate ────────────────────────────────────────────────────────────────────

def test_edit_tools_listed_and_off_by_default(client):
    t = _connect(client)
    tools = {x["name"]: x for x in _rpc(client, t, "tools/list").json()["result"]["tools"]}
    for name in ("create_project", "edit_schedule", "create_quote", "create_invoice", "create_company",
                 "create_contact", "create_crew", "update_crew", "book_crew_directly", "add_schedule_labor"):
        assert tools[name]["annotations"]["readOnlyHint"] is False, name
        assert "dry_run" in tools[name]["inputSchema"]["properties"], name
    assert tools["list_quotes"]["annotations"]["readOnlyHint"] is True
    before = len(_get(client, "/api/companies"))
    msg = _err(client, t, "create_company", {"name": "Should Not Exist"})
    assert "Allow edits" in msg
    assert len(_get(client, "/api/companies")) == before
    # Switching it back off cuts edits again.
    _allow(client, True)
    _call(client, t, "create_company", {"name": "Gate Test Co", "dry_run": True})
    _allow(client, False)
    assert "Allow edits" in _err(client, t, "create_company", {"name": "Gate Test Co"})


# ── Companies, contacts, crew ───────────────────────────────────────────────

def test_create_company_contact_and_crew(client):
    t = _editor(client)
    co = _call(client, t, "create_company", {"name": "Moody Performance Hall", "tax_exemption_reason": "7"})
    assert co["saved"] is True and co["status"] == "prospect" and co["isClient"] is True
    row = next(c for c in _get(client, "/api/companies") if c["id"] == co["companyId"])
    assert row["name"] == "Moody Performance Hall" and row["taxExemptionReason"] == "7"
    assert "already exists" in _err(client, t, "create_company", {"name": "moody performance hall"})

    ct = _call(client, t, "create_contact", {"first_name": "Jacob", "last_name": "Sellers", "email": "jacob@frisco.org",
                                             "phone": "2145550142", "role": "Theater Director", "company_ids": [CO]})
    assert ct["phone"] == "(214) 555-0142" and ct["companyIds"] == [CO]
    assert "similar contact" in _err(client, t, "create_contact", {
        "first_name": "Tina", "last_name": "Director", "email": "other@x.org", "phone": "2145550101", "role": "X"})
    assert "Can't save the contact" in _err(client, t, "create_contact", {
        "first_name": "No", "last_name": "Email", "email": "nope", "phone": "2145550101", "role": "X"})

    crew = _call(client, t, "create_crew", {"first_name": "Christian", "last_name": "Chandler",
                                            "departments": ["Lighting"], "email": "christian@crew.com"})
    assert crew["saved"] is True and "No crew portal invitation" in crew["note"]
    row = next(c for c in _get(client, "/api/contacts") if c["id"] == crew["contactId"])
    assert row["isCrew"] is True and row["crewDepartments"] == ["Lighting"]
    assert "Departments must be from" in _err(client, t, "create_crew", {
        "first_name": "X", "last_name": "Y", "departments": ["Catering"]})


CREW_EDIT = 17995  # clear of ids create_crew hands out (max + 1)
PROJ_EDIT = 17905


def _seed_crew_edit():
    from backend.database import async_session

    async def seed():
        async with async_session() as db:
            if await db.get(models.Contact, CREW_EDIT):
                return
            db.add(models.Contact(id=CREW_EDIT, first_name="Charles", last_name="Seals", is_crew=True,
                                  crew_status="active", email="charles@crew.com", phone="",
                                  crew_departments=["Audio"], crew_roles=["A1"], crew_notes="FUMC sound"))
            await db.flush()
            db.add(models.Project(id=PROJ_EDIT, name="Allen Choir", company_id=CO, category="Labor",
                                  status="upcoming", start_date=D1, end_date=D1,
                                  schedule=[{"id": "e-s1", "title": "Concert", "date": D1, "endDate": D1,
                                             "time": "15:30", "endTime": "20:30", "positions": [
                                                 {"id": "e-p1", "role": "A1", "serviceId": SVC_A1,
                                                  "crewId": CREW_EDIT, "status": "confirmed"}]}],
                                  fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
            await db.commit()
    asyncio.run(seed())


def _contact(c, cid):
    return next(x for x in _get(c, "/api/contacts") if x["id"] == cid)


def test_update_crew_changes_only_what_is_given(client):
    t = _editor(client)
    _seed_crew_edit()

    dry = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "phone": "214.205.4220", "dry_run": True})
    assert dry["saved"] is False and dry["phone"] == "(214) 205-4220"
    assert _contact(client, CREW_EDIT)["phone"] == ""

    res = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "phone": "(214) 205-4220"})
    assert res["saved"] is True and res["changed"] == {"phone": {"from": "", "to": "(214) 205-4220"}}
    row = _contact(client, CREW_EDIT)
    assert row["phone"] == "(214) 205-4220"
    assert row["email"] == "charles@crew.com" and row["crewRoles"] == ["A1"] and row["crewNotes"] == "FUMC sound"
    assert row["isCrew"] is True and row["crewStatus"] == "active"

    again = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "phone": "2142054220"})
    assert again["saved"] is False and again["changed"] == {}

    res = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "roles": ["A1", "A2", "A1"], "departments": ["Audio", "Video"],
                                           "notes": "Usual FUMC sound tech", "min_day_cost": 300, "email": ""})
    row = _contact(client, CREW_EDIT)
    assert row["crewRoles"] == ["A1", "A2"] and row["crewDepartments"] == ["Audio", "Video"]
    assert row["crewNotes"] == "Usual FUMC sound tech" and row["minDayCost"] == 300 and row["email"] == ""
    assert row["phone"] == "(214) 205-4220", "an untouched field stays"

    assert "7, 10 or 11 digits" in _err(client, t, "update_crew", {"crew_id": CREW_EDIT, "phone": "12345"})
    assert "doesn't look like an email" in _err(client, t, "update_crew", {"crew_id": CREW_EDIT, "email": "nope"})
    assert "first and last name" in _err(client, t, "update_crew", {"crew_id": CREW_EDIT, "last_name": "  "})
    assert "Departments must be from" in _err(client, t, "update_crew", {"crew_id": CREW_EDIT, "departments": ["Catering"]})
    assert "Nothing to change" in _err(client, t, "update_crew", {"crew_id": CREW_EDIT})
    assert "isn't on the crew roster" in _err(client, t, "update_crew", {"crew_id": CLIENT_PERSON, "phone": "2145550100"})
    assert "No crew member with id" in _err(client, t, "update_crew", {"crew_id": 17999, "phone": "2145550100"})
    assert _contact(client, CREW_EDIT)["phone"] == "(214) 205-4220"


def test_update_crew_deactivates_only_on_confirm(client):
    t = _editor(client)
    _seed_crew_edit()
    msg = _err(client, t, "update_crew", {"crew_id": CREW_EDIT, "status": "inactive"})
    assert "confirm_deactivate" in msg and "1 requested, accepted or confirmed" in msg
    assert _contact(client, CREW_EDIT)["crewStatus"] == "active"
    dry = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "status": "inactive", "dry_run": True})
    assert dry["saved"] is False and [p["positionId"] for p in dry["livePositions"]] == ["e-p1"]

    res = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "status": "inactive", "confirm_deactivate": True})
    assert res["saved"] is True and res["status"] == "inactive"
    assert _contact(client, CREW_EDIT)["crewStatus"] == "inactive"
    pos = _get(client, f"/api/projects/{PROJ_EDIT}")["schedule"][0]["positions"][0]
    assert pos["crewId"] == CREW_EDIT and pos["status"] == "confirmed", "assignments stay"
    back = _call(client, t, "update_crew", {"crew_id": CREW_EDIT, "status": "active"})
    assert back["status"] == "active"


# ── Projects ────────────────────────────────────────────────────────────────

def test_create_and_update_project(client):
    t = _editor(client)
    p = _call(client, t, "create_project", {"name": "Hockaday MS Orchestra", "company_id": CO,
                                            "start_date": D1, "end_date": D2, "category": "Labor"})
    assert p["status"] == "upcoming" and p["saved"] is True
    row = _get(client, f"/api/projects/{p['projectId']}")
    assert row["schedule"] == [] and row["name"] == "Hockaday MS Orchestra"
    up = _call(client, t, "update_project", {"project_id": p["projectId"], "venue": "Hockaday Auditorium"})
    assert up["changed"]["venue"]["to"] == "Hockaday Auditorium"
    assert _get(client, f"/api/projects/{p['projectId']}")["venue"] == "Hockaday Auditorium"
    # PROJ has a day on D1: moving the start past it would strand it.
    msg = _err(client, t, "update_project", {"project_id": PROJ, "start_date": D2})
    assert "Nothing" in msg or "schedule" in msg.lower() or "outside" in msg.lower()
    assert _get(client, f"/api/projects/{PROJ}")["startDate"] == D1


# ── Schedule ────────────────────────────────────────────────────────────────

def test_edit_schedule_and_direct_booking(client):
    t = _editor(client)
    res = _call(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_shift", "title": "Show", "date": D2, "start_time": "17:00", "end_time": "22:00",
         "positions": [{"service_id": SVC_A1, "count": 1}]},
        {"op": "assign", "shift_id": "w-s1", "position_id": "w-p1", "crew_id": CREW_A},
    ]})
    assert res["saved"] is True and res["warnings"] == []
    row = _get(client, f"/api/projects/{PROJ}")
    show = next(s for s in row["schedule"] if s["title"] == "Show")
    assert show["endTime"] == "22:00" and show["positions"][0]["serviceId"] == SVC_A1
    assert row["schedule"][0]["positions"][0]["crewId"] == CREW_A
    assert any(e.get("message", "").endswith("(via Claude)") and e.get("via") == "claude"
               for e in row["scheduleActivity"])

    # Brent is booked on the FUMC service that morning: the editor would ask.
    pos_id = show["positions"][0]["id"]
    load_in_extra = _call(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_positions", "shift_id": "w-s1", "service_id": SVC, "count": 1}]})
    new_pos = load_in_extra["touched"][0]["positionIds"][0]
    msg = _err(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "assign", "shift_id": "w-s1", "position_id": new_pos, "crew_id": CREW_B}]})
    assert "Brent Tech" in msg and "FUMC" in msg and "confirm_conflicts" in msg
    ok = _call(client, t, "edit_schedule", {"project_id": PROJ, "confirm_conflicts": True, "edits": [
        {"op": "assign", "shift_id": "w-s1", "position_id": new_pos, "crew_id": CREW_B}]})
    assert ok["saved"] is True and ok["warnings"]

    assert "outside the project dates" in _err(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_shift", "date": (D0 + timedelta(days=30)).isoformat()}]})

    booked = _call(client, t, "book_crew_directly", {"project_id": PROJ, "crew_id": CREW_A})
    assert booked["emailed"] is False and booked["saved"] is True
    row = _get(client, f"/api/projects/{PROJ}")
    p1 = next(p for s in row["schedule"] for p in s["positions"] if p["id"] == "w-p1")
    assert p1["status"] == "confirmed"
    reqs = [r for r in _get(client, "/api/crew-requests") if r.get("id") == booked["requestId"]]
    assert reqs and reqs[0]["status"] == "accepted" and reqs[0]["silent"] is True
    assert "token" not in repr(booked).lower()
    assert pos_id  # the new Show position is still open for later


def test_edit_schedule_adds_open_flat_rate_positions(client):
    t = _editor(client)
    before = _get(client, f"/api/projects/{PROJ}")
    dry = _call(client, t, "edit_schedule", {"project_id": PROJ, "dry_run": True, "edits": [
        {"op": "add_flat_rate", "service_id": SVC_A1}]})
    assert dry["saved"] is False and dry["changes"]
    assert (_get(client, f"/api/projects/{PROJ}").get("fixedPositions") or []) == (before.get("fixedPositions") or [])

    res = _call(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_flat_rate", "service_id": SVC_A1},
        {"op": "add_flat_rate", "service_id": SVC, "count": 2, "fee": 150, "bill": 250, "note": "Whole run"}]})
    assert res["saved"] is True and res["warnings"] == []
    ids = [i for tch in res["touched"] for i in tch.get("flatRatePositionIds", [])]
    assert len(ids) == 3 and all(i.startswith("fpos") for i in ids)
    assert any(c["cat"] == "Flat-rate Position Added" for c in res["changes"])
    row = _get(client, f"/api/projects/{PROJ}")
    new = {p["id"]: p for p in row["fixedPositions"] if p["id"] in ids}
    assert len(new) == 3
    a1 = new[ids[0]]
    assert a1["serviceId"] == SVC_A1 and a1["crewId"] is None and a1["status"] == "open"
    assert a1["fee"] == 0 and a1["bill"] == 0 and a1["role"]
    assert new[ids[1]]["fee"] == 150 and new[ids[1]]["bill"] == 250 and new[ids[1]]["note"] == "Whole run"
    # Nothing else on the project moved, and no crew request was made.
    assert row["schedule"] == before["schedule"]
    assert not [r for r in _get(client, "/api/crew-requests")
                if set(r.get("positionIds") or []) & set(ids)]

    assert "fee" in _err(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_flat_rate", "service_id": SVC, "fee": -5}]})
    assert "service" in _err(client, t, "edit_schedule", {"project_id": PROJ, "edits": [
        {"op": "add_flat_rate", "service_id": 999999}]}).lower()


# ── Quotes ──────────────────────────────────────────────────────────────────

def test_draft_quote_lines_discount_and_dry_run(client):
    t = _editor(client)
    before = len(_get(client, "/api/quotes"))
    dry = _call(client, t, "create_quote", {"project_id": PROJ, "dry_run": True})
    assert dry["saved"] is False and len(_get(client, "/api/quotes")) == before
    q = _call(client, t, "create_quote", {"project_id": PROJ})
    assert q["saved"] is True and q["status"] == "draft"
    row = _get(client, f"/api/quotes/{q['quoteId']}")
    assert row["companyId"] == CO, "the company comes from the project"
    assert any(e.get("via") == "claude" for e in row["activity"])

    add = _call(client, t, "add_quote_items", {"quote_id": q["quoteId"], "section_label": "Labor", "items": [
        {"type": "service", "id": SVC, "qty": 2}, {"type": "fee", "id": FEE}, {"type": "note", "text": "Load-in at 8"}]})
    assert len(add["addedLineIds"]) == 3 and add["subtotal"] == 1150.0
    line_id = add["addedLineIds"][0]
    edit = _call(client, t, "edit_quote_line", {"quote_id": q["quoteId"], "line_id": line_id, "price": 450})
    assert edit["subtotal"] == 1150.0 and edit["totalBeforeTax"] == 1050.0
    disc = _call(client, t, "update_quote", {"quote_id": q["quoteId"], "discount": {"type": "amount", "value": 50}})
    assert disc["totalBeforeTax"] == 1000.0
    read = _call(client, t, "get_quote", {"quote_id": q["quoteId"]})
    assert any(i.get("lineId") == line_id for s in read["sections"] for i in s["items"])
    assert all("sectionId" in s for s in read["sections"])

    assert "Only a draft" in _err(client, t, "add_quote_items", {"quote_id": QUOTE_SENT, "items": [{"type": "fee", "id": FEE}]})



def test_note_on_a_sent_quote_changes_nothing_billed(client):
    t = _editor(client)
    before = _get(client, f"/api/quotes/{QUOTE_SENT}")
    dry = _call(client, t, "add_quote_note", {"quote_id": QUOTE_SENT, "text": "PO 8312700019", "dry_run": True})
    assert dry["saved"] is False
    assert _get(client, f"/api/quotes/{QUOTE_SENT}")["sections"] == before["sections"]
    res = _call(client, t, "add_quote_note", {"quote_id": QUOTE_SENT, "text": "PO 8312700019"})
    assert res["saved"] is True and res["status"] == "sent"
    assert res["sections"][0]["lines"][0] == {"lineId": res["addedLineId"], "type": "note", "text": "PO 8312700019"}
    assert res["totalBeforeTax"] == dry["totalBeforeTax"]
    row = _get(client, f"/api/quotes/{QUOTE_SENT}")
    assert row["status"] == "sent" and row["sections"][0]["items"][0]["text"] == "PO 8312700019"
    assert any(e.get("via") == "claude" and "Quote saved" in (e.get("message") or "") for e in row["activity"])
    # The save keeps the client's own history entry attributed to the client.
    opened = next(e for e in row["activity"] if e.get("id") == "va-client-open")
    assert opened["user"] == "Russell Caudle" and opened["userId"] is None
    assert "shareToken" not in res
    draft = _call(client, t, "create_quote", {"project_id": PROJ})
    assert "add_quote_items" in _err(client, t, "add_quote_note", {"quote_id": draft["quoteId"], "text": "PO 1"})

def test_schedule_labor_to_quote_then_invoice(client):
    t = _editor(client)
    lab = _call(client, t, "add_schedule_labor", {"project_id": PROJ, "document": "quote", "grouping": "one"})
    assert lab["createdNew"] is True and lab["status"] == "draft" and lab["subtotal"] > 0
    qid = lab["quoteId"]
    msg = _err(client, t, "add_schedule_labor", {"project_id": PROJ, "document": "quote", "target_id": qid})
    assert "already has this project's schedule labor" in msg

    # Not accepted yet: Create Invoice is refused.
    assert "accepted" in _err(client, t, "create_invoice_from_quote", {"quote_id": qid, "mark_all_delivered": True})

    async def accept():
        from sqlalchemy import update
        from backend.database import async_session
        async with async_session() as db:
            await db.execute(update(models.Quote).where(models.Quote.id == qid).values(status="accepted"))
            await db.commit()
    asyncio.run(accept())
    inv = _call(client, t, "create_invoice_from_quote", {"quote_id": qid, "mark_all_delivered": True})
    assert inv["status"] == "draft" and inv["quoteFullyInvoiced"] is True
    assert inv["totalBeforeTax"] == lab["totalBeforeTax"]
    quote_after = _get(client, f"/api/quotes/{qid}")
    lines = [i for s in quote_after["sections"] for i in s["items"] if i.get("type") != "note"]
    assert lines and all(i.get("invoicedQty") == i.get("qty") for i in lines)
    # A quote line drawn into the invoice keeps its qty there.
    invoice = _call(client, t, "get_invoice", {"invoice_id": inv["invoiceId"]})
    from_quote = next(i for s in invoice["sections"] for i in s["items"] if i.get("fromQuote"))
    assert "came from a quote" in _err(client, t, "edit_invoice_line", {
        "invoice_id": inv["invoiceId"], "line_id": from_quote["lineId"], "qty": 9})


def test_blank_invoice_with_lines(client):
    t = _editor(client)
    inv = _call(client, t, "create_invoice", {"company_id": CO, "custom_name": "Equipment repair",
                                              "invoice_date": "2026-12-01"})
    assert inv["dueDate"] == "2026-12-31" and inv["status"] == "draft"
    add = _call(client, t, "add_invoice_items", {"invoice_id": inv["invoiceId"], "items": [{"type": "fee", "id": FEE, "qty": 2}]})
    assert add["subtotal"] == 300.0
    assert "due" in _err(client, t, "create_invoice", {"company_id": CO, "invoice_date": "2026-12-10",
                                                      "due_date": "2026-12-01"}).lower()
    assert "company is required" in _err(client, t, "create_invoice", {})


def test_edit_sessions_are_cleaned_up(client):
    t = _editor(client)
    from sqlalchemy import func, select
    from backend.database import async_session

    async def count():
        async with async_session() as db:
            return (await db.execute(select(func.count()).select_from(models.Session)
                                     .where(models.Session.user_id == _admin_id))).scalar_one()
    before = asyncio.run(count())
    _call(client, t, "create_company", {"name": "Session Check Co", "dry_run": True})
    _call(client, t, "update_project", {"project_id": PROJ, "site_instructions": "Use the loading dock"})
    assert asyncio.run(count()) == before


# ── Confirm accepted crew (the one edit that emails) ────────────────────────

PROJ_CONF = 17901  # clear of ids create_project hands out (max + 1)
PROJ_QUIET = 17902
REQ_CONF = 17501
REQ_QUIET = 17502
REQ_CONF_TOKEN = "mcpw-confirm-request-token-" + "c" * 20
C1 = (D0 + timedelta(days=5)).isoformat()
C2 = (D0 + timedelta(days=6)).isoformat()


def _seed_confirm():
    from backend.database import async_session

    async def seed():
        async with async_session() as db:
            if await db.get(models.Project, PROJ_CONF):
                return
            def day(sid, d, pid, crew, status):
                return {"id": sid, "title": "Service", "date": d, "endDate": d, "time": "08:00", "endTime": "12:00",
                        "positions": [{"id": pid, "role": "A1", "serviceId": SVC_A1, "crewId": crew, "status": status}]}
            db.add(models.Project(id=PROJ_CONF, name="FUMC December Sound", company_id=CO_OTHER, category="Labor",
                                  status="upcoming", start_date=C1, end_date=C2,
                                  schedule=[day("c-s1", C1, "c-p1", CREW_A, "accepted"),
                                            day("c-s2", C2, "c-p2", CREW_A, "accepted"),
                                            # On the request, but since released: not his any more.
                                            day("c-s3", C2, "c-p3", None, "open")],
                                  fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
            db.add(models.Project(id=PROJ_QUIET, name="Quiet Confirm", company_id=CO_OTHER, category="Labor",
                                  status="upcoming", start_date=C1, end_date=C1,
                                  schedule=[day("q-s1", C1, "q-p1", CREW_B, "accepted")],
                                  fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
            await db.flush()
            db.add(models.CrewRequest(id=REQ_CONF, token=REQ_CONF_TOKEN, project_id=PROJ_CONF, contact_id=CREW_A,
                                      position_ids=["c-p1", "c-p2", "c-p3"], status="accepted", silent=False))
            db.add(models.CrewRequest(id=REQ_QUIET, token="mcpw-quiet-request-token-" + "q" * 20,
                                      project_id=PROJ_QUIET, contact_id=CREW_B, position_ids=["q-p1"],
                                      status="accepted", silent=False))
            await db.commit()
    asyncio.run(seed())


def _stub_notify(monkeypatch):
    """Stand in for the mail send: record what the notify route asked for."""
    from backend.routes import crew as crew_routes
    sent = []

    async def fake(db, user, contact, project, shifts, template_key, settings_data, project_name=None, token=None):
        sent.append({"to": contact.email, "template": template_key, "token": token,
                     "positionIds": [s.get("positionId") for s in shifts], "project": project.id if project else None})
        return {"emailed": True}
    monkeypatch.setattr(crew_routes, "_send_crew_notify", fake)
    return sent


def test_confirm_crew_confirms_and_has_the_app_email_them(client, monkeypatch):
    t = _editor(client)
    _seed_confirm()
    sent = _stub_notify(monkeypatch)
    tools = {x["name"]: x for x in _rpc(client, t, "tools/list").json()["result"]["tools"]}
    assert tools["confirm_crew"]["annotations"]["openWorldHint"] is True
    assert tools["book_crew_directly"]["annotations"]["openWorldHint"] is False

    dry = _call(client, t, "confirm_crew", {"project_id": PROJ_CONF, "crew_id": CREW_A, "dry_run": True})
    assert dry["saved"] is False and sent == []
    assert [x["positionId"] for x in dry["wouldConfirm"]] == ["c-p1", "c-p2"]
    mail = dry["wouldEmail"][0]
    assert mail["email"] == "clayton@crew.com" and mail["template"] == "crewConfirmed"
    assert [s["date"] for s in mail["shifts"]] == [C1, C2], "the released c-p3 isn't listed"
    row = _get(client, f"/api/projects/{PROJ_CONF}")
    assert {p["status"] for s in row["schedule"] for p in s["positions"] if p["crewId"] == CREW_A} == {"accepted"}

    assert "hasn't accepted" in _err(client, t, "confirm_crew", {"project_id": PROJ_CONF, "crew_id": CREW_A,
                                                                 "position_ids": ["c-p3"]})

    res = _call(client, t, "confirm_crew", {"project_id": PROJ_CONF, "crew_id": CREW_A})
    assert res["saved"] is True and res["emails"][0]["emailed"] is True
    assert "token" not in repr(res).lower()
    row = _get(client, f"/api/projects/{PROJ_CONF}")
    mine = {p["id"]: p for s in row["schedule"] for p in s["positions"] if p["crewId"] == CREW_A}
    assert mine["c-p1"]["status"] == "confirmed" and mine["c-p2"]["status"] == "confirmed"
    assert any(e.get("message", "").startswith("Crew confirmed: Clayton Rig") and e.get("via") == "claude"
               for e in row["scheduleActivity"])
    assert sent == [{"to": "clayton@crew.com", "template": "crewConfirmed", "token": REQ_CONF_TOKEN,
                     "positionIds": ["c-p1", "c-p2"], "project": PROJ_CONF}]

    assert "no accepted positions" in _err(client, t, "confirm_crew", {"project_id": PROJ_CONF, "crew_id": CREW_A})
    assert len(sent) == 1


def test_confirm_crew_quietly_sends_nothing(client, monkeypatch):
    t = _editor(client)
    _seed_confirm()
    sent = _stub_notify(monkeypatch)
    dry = _call(client, t, "confirm_crew", {"project_id": PROJ_QUIET, "crew_id": CREW_B, "dry_run": True})
    assert dry["wouldEmail"][0]["email"] is None and "no email on file" in dry["note"]
    res = _call(client, t, "confirm_crew", {"project_id": PROJ_QUIET, "crew_id": CREW_B, "notify": False})
    assert res["emails"] == [] and "no email was sent" in res["note"] and sent == []
    row = _get(client, f"/api/projects/{PROJ_QUIET}")
    assert row["schedule"][0]["positions"][0]["status"] == "confirmed"


# ── Crew requests and portal invitations (the app's own emails) ─────────────

PROJ_REQ = 17903
CREW_C = 17990  # clear of ids create_crew hands out (max + 1)


def _seed_requests():
    from backend.database import async_session

    async def seed():
        async with async_session() as db:
            if await db.get(models.Project, PROJ_REQ):
                return
            db.add(models.Contact(id=CREW_C, first_name="Curtis", last_name="Hand", is_crew=True,
                                  crew_status="active", email="curtis@crew.com"))
            await db.flush()

            def day(sid, d, pid, crew, status="open"):
                return {"id": sid, "title": "Load In", "date": d, "endDate": d, "time": "12:00", "endTime": "22:00",
                        "positions": [{"id": pid, "role": "L1", "serviceId": SVC, "crewId": crew, "status": status}]}
            db.add(models.Project(id=PROJ_REQ, name="SCD at Edison's", company_id=CO, category="Labor",
                                  status="upcoming", start_date=C1, end_date=C2,
                                  schedule=[day("r-s1", C1, "r-p1", CREW_C), day("r-s2", C2, "r-p2", CREW_C),
                                            # Not scheduled yet: never in a request.
                                            day("r-s3", "", "r-p3", CREW_C),
                                            day("r-s4", C2, "r-p4", CREW_A)],
                                  fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
            await db.commit()
    asyncio.run(seed())


def test_send_crew_requests_has_the_app_email_one_request(client, monkeypatch):
    from backend.routes import crew as crew_routes
    t = _editor(client)
    _seed_requests()
    sent = []

    async def fake(db, user, contact, project, shifts, token, settings_data):
        sent.append({"to": contact.email, "project": project.id, "positionIds": [s.get("positionId") for s in shifts]})
        return {"emailed": True}
    monkeypatch.setattr(crew_routes, "_send_crew_email", fake)
    tools = {x["name"]: x for x in _rpc(client, t, "tools/list").json()["result"]["tools"]}
    assert tools["send_crew_requests"]["annotations"]["openWorldHint"] is True

    dry = _call(client, t, "send_crew_requests", {"project_id": PROJ_REQ, "crew_id": CREW_C, "dry_run": True})
    assert dry["saved"] is False and sent == []
    assert [s["positionId"] for s in dry["wouldRequest"]] == ["r-p1", "r-p2"], "the undated day stays out"
    assert dry["wouldEmail"]["email"] == "curtis@crew.com" and dry["wouldEmail"]["template"] == "crewRequest"
    assert "not assigned to them" in _err(client, t, "send_crew_requests",
                                          {"project_id": PROJ_REQ, "crew_id": CREW_C, "position_ids": ["r-p4"]})
    assert "no email on file" in _err(client, t, "send_crew_requests", {"project_id": PROJ_OTHER, "crew_id": CREW_B})

    res = _call(client, t, "send_crew_requests", {"project_id": PROJ_REQ, "crew_id": CREW_C})
    assert res["saved"] is True and res["status"] == "pending" and res["email"]["emailed"] is True
    assert "token" not in repr(res).lower() and "/crew/" not in repr(res)
    assert sent == [{"to": "curtis@crew.com", "project": PROJ_REQ, "positionIds": ["r-p1", "r-p2"]}]
    row = _get(client, f"/api/projects/{PROJ_REQ}")
    st = {p["id"]: p["status"] for s in row["schedule"] for p in s["positions"]}
    assert st == {"r-p1": "requested", "r-p2": "requested", "r-p3": "open", "r-p4": "open"}
    reqs = [r for r in _get(client, "/api/crew-requests") if r["projectId"] == PROJ_REQ]
    assert len(reqs) == 1 and sorted(reqs[0]["positionIds"]) == ["r-p1", "r-p2"]

    assert "no open position" in _err(client, t, "send_crew_requests", {"project_id": PROJ_REQ, "crew_id": CREW_C})
    assert len(sent) == 1


def test_send_crew_portal_invite_has_the_app_email_it(client, monkeypatch):
    from backend.routes import crew_portal
    t = _editor(client)
    _seed_requests()
    sent = []

    async def fake(db, sender, contact, kind, url, settings_data, to=None, extra=None):
        sent.append({"to": contact.email, "kind": kind, "url": url})
        return {"emailed": True}
    monkeypatch.setattr(crew_portal, "_send_portal_email", fake)
    tools = {x["name"]: x for x in _rpc(client, t, "tools/list").json()["result"]["tools"]}
    assert tools["send_crew_portal_invite"]["annotations"]["openWorldHint"] is True

    dry = _call(client, t, "send_crew_portal_invite", {"crew_id": CREW_C, "dry_run": True})
    assert dry["saved"] is False and dry["portalStatus"] == "none" and sent == []
    assert dry["wouldEmail"]["email"] == "curtis@crew.com"
    assert "no email on file" in _err(client, t, "send_crew_portal_invite", {"crew_id": CREW_B})
    assert "isn't on the crew roster" in _err(client, t, "send_crew_portal_invite", {"crew_id": CLIENT_PERSON})

    res = _call(client, t, "send_crew_portal_invite", {"crew_id": CREW_C})
    assert res["saved"] is True and res["portalStatus"] == "invited" and res["email"]["emailed"] is True
    assert len(sent) == 1 and sent[0]["kind"] == "invite" and sent[0]["to"] == "curtis@crew.com"
    assert sent[0]["url"].split("/")[-1] not in repr(res), "the sign-up link is never returned"
    assert "signup" not in repr(res)

    again = _call(client, t, "send_crew_portal_invite", {"crew_id": CREW_C, "dry_run": True})
    assert again["portalStatus"] == "invited" and "resend" in again["note"]


def test_portal_invite_link_handed_back_only_by_the_app(client, monkeypatch):
    """When the app couldn't email the invite it returns the link for the
    producer to pass on; the tool still never repeats it."""
    from backend.routes import crew_portal
    t = _editor(client)
    _seed_requests()

    async def fake(db, sender, contact, kind, url, settings_data, to=None, extra=None):
        return {"emailed": False, "needsReconnect": True}
    monkeypatch.setattr(crew_portal, "_send_portal_email", fake)
    res = _call(client, t, "send_crew_portal_invite", {"crew_id": CREW_C})
    assert res["email"]["emailed"] is False and "Google" in res["email"]["why"]
    assert "signup" not in repr(res) and "inviteUrl" not in res


# ── Schedule-change notices (the notify tray's crewScheduleChanged) ─────────

PROJ_SC = 17904


def _seed_schedule_change():
    from backend.database import async_session
    _seed_requests()

    async def seed():
        async with async_session() as db:
            if await db.get(models.Project, PROJ_SC):
                return

            def day(sid, d, start, end, pid, crew, status):
                return {"id": sid, "title": "Performance", "date": d, "endDate": d, "time": start, "endTime": end,
                        "positions": [{"id": pid, "role": "L1", "serviceId": SVC, "crewId": crew, "status": status}]}
            db.add(models.Project(id=PROJ_SC, name="DSN Nutcracker", company_id=CO, category="Labor",
                                  status="upcoming", start_date=C1, end_date=C2,
                                  schedule=[day("sc-s1", C1, "14:00", "22:00", "sc-p1", CREW_C, "confirmed"),
                                            day("sc-s2", C2, "12:30", "21:00", "sc-p2", CREW_C, "requested"),
                                            day("sc-s3", C2, "12:30", "21:00", "sc-p3", CREW_C, "open"),
                                            day("sc-s4", C2, "12:30", "21:00", "sc-p4", CREW_B, "confirmed")],
                                  fixed_positions=[], schedule_activity=[], notes=[], meetings=[]))
            await db.commit()
    asyncio.run(seed())


def test_send_schedule_change_has_the_app_email_the_notice(client, monkeypatch):
    from backend.routes import crew as crew_routes
    t = _editor(client)
    _seed_schedule_change()
    sent = []

    async def fake(db, user, contact, project, shifts, template_key, settings_data, project_name=None, token=None):
        sent.append({"to": contact.email, "template": template_key, "project": project.id if project else None,
                     "shifts": shifts})
        return {"emailed": True}
    monkeypatch.setattr(crew_routes, "_send_crew_notify", fake)
    tools = {x["name"]: x for x in _rpc(client, t, "tools/list").json()["result"]["tools"]}
    assert tools["send_schedule_change"]["annotations"]["openWorldHint"] is True
    assert tools["send_schedule_change"]["annotations"]["readOnlyHint"] is False

    shifts = [{"shift_id": "sc-s1", "previous_start_time": "17:00"}, {"shift_id": "sc-s2"}]
    dry = _call(client, t, "send_schedule_change", {"project_id": PROJ_SC, "crew_id": CREW_C, "shifts": shifts,
                                                    "dry_run": True})
    assert dry["saved"] is False and sent == []
    mail = dry["wouldEmail"]
    assert mail["email"] == "curtis@crew.com" and mail["template"] == "crewScheduleChanged"
    by = {x["shiftId"]: x for x in mail["shifts"]}
    assert by["sc-s1"]["call"] == "14:00" and by["sc-s1"]["previous"] == {"date": C1, "call": "17:00", "wrap": "22:00"}
    assert "previous" not in by["sc-s2"] and "sc-s2" in dry["note"]

    assert "holds no requested, accepted or confirmed position" in _err(
        client, t, "send_schedule_change", {"project_id": PROJ_SC, "crew_id": CREW_C, "shifts": [{"shift_id": "sc-s3"}]})
    assert "not on this project" in _err(
        client, t, "send_schedule_change", {"project_id": PROJ_SC, "crew_id": CREW_C, "shifts": [{"shift_id": "nope"}]})
    assert "no email on file" in _err(
        client, t, "send_schedule_change", {"project_id": PROJ_SC, "crew_id": CREW_B, "shifts": [{"shift_id": "sc-s4"}]})
    assert "HH:MM" in _err(client, t, "send_schedule_change",
                           {"project_id": PROJ_SC, "crew_id": CREW_C,
                            "shifts": [{"shift_id": "sc-s1", "previous_start_time": "5pm"}]})
    assert sent == []

    before = _get(client, f"/api/projects/{PROJ_SC}")
    res = _call(client, t, "send_schedule_change", {"project_id": PROJ_SC, "crew_id": CREW_C, "shifts": shifts})
    assert res["saved"] is True and res["email"]["emailed"] is True
    assert len(sent) == 1 and sent[0]["template"] == "crewScheduleChanged" and sent[0]["to"] == "curtis@crew.com"
    got = {s["date"]: s for s in sent[0]["shifts"]}
    assert got[C1]["startTime"] == "14:00" and got[C1]["prevStartTime"] == "17:00"
    assert got[C1]["prevDate"] == C1 and got[C1]["prevEndTime"] == "22:00"
    assert got[C2]["prevStartTime"] == "" and got[C2]["prevDate"] == ""
    after = _get(client, f"/api/projects/{PROJ_SC}")
    assert after["schedule"] == before["schedule"], "a notice changes nothing on the schedule"


def test_edit_schedule_names_the_moved_shift_for_the_notice(client):
    t = _editor(client)
    _seed_schedule_change()
    res = _call(client, t, "edit_schedule", {"project_id": PROJ_SC, "dry_run": True, "edits": [
        {"op": "update_shift", "shift_id": "sc-s2", "start_time": "11:00"}]})
    notice = next(n for n in res["crewToTell"] if n["template"] == "crewScheduleChanged")
    assert notice["crewId"] == CREW_C
    assert notice["changedShifts"] == [{"shiftId": "sc-s2", "date": C2, "startTime": "11:00", "endTime": "21:00",
                                        "previous": {"date": C2, "startTime": "12:30", "endTime": "21:00"}}]
    assert "send_schedule_change" in res["crewNote"]
