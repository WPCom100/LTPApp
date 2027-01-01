"""The dashboard's QuickBooks figures (backend/qbo_reports.py) and their route.

  GET /api/qbo/dashboard   (admin; read-only; cached)

The parsers are fed QuickBooks report JSON in the shape the Reports API has
served since the 2026 change: rows carry a `group` name, an empty cell is "",
and a parent account with sub-accounts arrives as a Section. No test here
talks to QuickBooks: quickbooks._request is replaced for the route tests.
"""
import asyncio
import os
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from cryptography.fernet import Fernet

os.environ.setdefault("LTP_TOKEN_ENCRYPTION_KEY", Fernet.generate_key().decode())
os.environ.setdefault("DATABASE_URL", "sqlite+aiosqlite:///./_test_suite.db")

_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if _root not in sys.path:
    sys.path.insert(0, _root)

from backend import models, qbo_reports, quickbooks          # noqa: E402
from backend.auth_deps import hash_session_token             # noqa: E402


# ── Report fixtures ──────────────────────────────────────────────────────────

def _col(title, start=None, end=None):
    meta = [{"Name": "ColKey", "Value": title.lower()}]
    if start:
        meta = [{"Name": "StartDate", "Value": start}, {"Name": "EndDate", "Value": end}] + meta
    return {"ColTitle": title, "ColType": "Money", "MetaData": meta}


def _cells(label, *values, id_=None):
    first = {"value": label}
    if id_:
        first["id"] = id_
    return {"ColData": [first] + [{"value": v} for v in values]}


def _blank_pl_report():
    """A year before the books start: QuickBooks still answers, with the month
    columns and empty totals."""
    return {
        "Header": {"ReportName": "ProfitAndLoss", "ReportBasis": "Cash", "SummarizeColumnsBy": "Month"},
        "Columns": {"Column": [
            {"ColTitle": "", "ColType": "Account"},
            _col("Nov 2023", "2023-11-01", "2023-11-30"),
            _col("Dec 2023", "2023-12-01", "2023-12-29"),
            _col("Total"),
        ]},
        "Rows": {"Row": [
            {"type": "Section", "group": "Income", "Header": _cells("Income", "", "", ""),
             "Summary": _cells("Total Income", "", "", "0.00")},
            {"type": "Section", "group": "GrossProfit", "Summary": _cells("Gross Profit", "0.00", "0.00", "0.00")},
            {"type": "Section", "group": "NetIncome", "Summary": _cells("Net Income", "0.00", "0.00", "0.00")},
        ]},
    }


def _pl_report(basis="Cash"):
    """Two months (Nov whole, Dec 1-28) and a Total column. Income has a plain
    account, a parent with two sub-accounts, and a contra account (discounts);
    Rental had nothing in November, which QuickBooks sends as ""."""
    return {
        "Header": {"ReportName": "ProfitAndLoss", "ReportBasis": basis,
                   "StartPeriod": "2026-11-01", "EndPeriod": "2026-12-28", "SummarizeColumnsBy": "Month"},
        "Columns": {"Column": [
            {"ColTitle": "", "ColType": "Account"},
            _col("Nov 2026", "2026-11-01", "2026-11-30"),
            _col("Dec 2026", "2026-12-01", "2026-12-28"),
            _col("Total"),
        ]},
        "Rows": {"Row": [
            {"type": "Section", "group": "Income",
             "Header": _cells("Income", "", "", ""),
             "Rows": {"Row": [
                 {"type": "Data", **_cells("Production", "60000.00", "50000.00", "110000.00", id_="1")},
                 {"type": "Section",
                  "Header": _cells("Service", "", "", "", id_="2"),
                  "Rows": {"Row": [
                      {"type": "Data", **_cells("Maintenance", "20000.00", "25000.00", "45000.00", id_="3")},
                      {"type": "Data", **_cells("Programming", "5399.00", "10737.00", "16136.00", id_="4")},
                  ]},
                  "Summary": _cells("Total Service", "25399.00", "35737.00", "61136.00")},
                 {"type": "Data", **_cells("Rental", "", "6000.00", "6000.00", id_="5")},
                 {"type": "Data", **_cells("Discounts given", "5000.00", "-1000.00", "4000.00", id_="6")},
             ]},
             "Summary": _cells("Total Income", "90399.00", "90737.00", "181136.00")},
            {"type": "Section", "group": "COGS",
             "Header": _cells("Cost of Goods Sold", "", "", ""),
             "Rows": {"Row": [{"type": "Data", **_cells("Contract labor", "17357.00", "41754.00", "59111.00", id_="7")}]},
             "Summary": _cells("Total Cost of Goods Sold", "17357.00", "41754.00", "59111.00")},
            {"type": "Section", "group": "GrossProfit", "Summary": _cells("Gross Profit", "73042.00", "48983.00", "122025.00")},
            {"type": "Section", "group": "Expenses",
             "Header": _cells("Expenses", "", "", ""),
             "Rows": {"Row": [{"type": "Data", **_cells("Rent", "13618.00", "13058.00", "26676.00", id_="8")}]},
             "Summary": _cells("Total Expenses", "13618.00", "13058.00", "26676.00")},
            {"type": "Section", "group": "NetOperatingIncome",
             "Summary": _cells("Net Operating Income", "59424.00", "35925.00", "95349.00")},
            {"type": "Section", "group": "OtherExpenses",
             "Header": _cells("Other Expenses", "", "", ""),
             "Rows": {"Row": [{"type": "Data", **_cells("Interest", "212.00", "2545.00", "2757.00", id_="9")}]},
             "Summary": _cells("Total Other Expenses", "212.00", "2545.00", "2757.00")},
            {"type": "Section", "group": "NetOtherIncome",
             "Summary": _cells("Net Other Income", "-212.00", "-2545.00", "-2757.00")},
            {"type": "Section", "group": "NetIncome", "Summary": _cells("Net Income", "59212.00", "33380.00", "92592.00")},
        ]},
    }


def _sales_report():
    return {
        "Header": {"ReportName": "CustomerSales", "StartPeriod": "2026-01-01", "EndPeriod": "2026-12-28"},
        "Columns": {"Column": [{"ColTitle": "", "ColType": "Customer"}, _col("Total")]},
        "Rows": {"Row": [
            {"type": "Data", **_cells("Avant Chamber Ballet", "96169.00", id_="11")},
            {"type": "Section",
             "Header": _cells("Frisco ISD", "", id_="12"),
             "Rows": {"Row": [
                 {"type": "Data", **_cells("Memorial HS", "30000.00", id_="13")},
                 {"type": "Data", **_cells("Heritage HS", "13440.00", id_="14")},
             ]},
             "Summary": _cells("Total Frisco ISD", "43440.00")},
            {"type": "Data", **_cells("ImmersiveLX", "96834.00", id_="15")},
            {"type": "Data", **_cells("No sales yet", "", id_="16")},
            {"type": "Section", "group": "GrandTotal", "Summary": _cells("TOTAL", "236443.00")},
        ]},
    }


_ACCOUNTS = [
    {"Id": "129", "Name": "Wells Fargo Checking (0832)", "AccountType": "Bank", "CurrentBalance": 116921.83},
    {"Id": "67", "Name": "Live Oak Savings (0499)", "AccountType": "Bank", "CurrentBalance": 25316.35},
    {"Id": "184", "Name": "Expensify Clearing Account", "AccountType": "Bank", "CurrentBalance": 632.25},
    {"Id": "100", "Name": "US Bank Checking (0346)", "AccountType": "Bank", "CurrentBalance": 0},
]
_BILLS = [
    {"Id": "1", "VendorRef": {"value": "5", "name": "Crew One"}, "Balance": 465.0, "DueDate": "2026-11-20"},
    {"Id": "2", "VendorRef": {"value": "6", "name": "Crew Two"}, "Balance": 2533.34, "DueDate": "2026-12-15"},
    {"Id": "3", "VendorRef": {"value": "7", "name": "Not due yet"}, "Balance": 100.0, "DueDate": "2027-01-05"},
    {"Id": "4", "VendorRef": {"value": "8", "name": "Paid"}, "Balance": 0, "DueDate": "2026-10-01"},
]


# ── Parsers ──────────────────────────────────────────────────────────────────

def test_profit_and_loss_by_month():
    out = qbo_reports.parse_profit_and_loss(_pl_report())
    assert out["basis"] == "Cash"
    assert [m["month"] for m in out["months"]] == ["2026-11", "2026-12"]
    dec = out["months"][1]
    assert dec == {"month": "2026-12", "start": "2026-12-01", "end": "2026-12-28",
                   "income": 90737.0, "cogs": 41754.0, "gross": 48983.0,
                   "expenses": 13058.0, "other": -2545.0, "net": 33380.0}
    # gross - expenses + other = net, in every month.
    for m in out["months"]:
        assert round(m["gross"] - m["expenses"] + m["other"], 2) == m["net"]


def test_income_accounts_roll_sub_accounts_into_their_parent():
    out = qbo_reports.parse_profit_and_loss(_pl_report())
    assert out["incomeTotal"] == 181136.0
    assert out["incomeAccounts"] == [
        {"name": "Production", "amount": 110000.0},
        {"name": "Service", "amount": 61136.0},        # parent + Maintenance + Programming
        {"name": "Rental", "amount": 6000.0},          # "" in November reads as 0
        {"name": "Discounts given", "amount": 4000.0},
    ]


def test_profit_and_loss_survives_missing_sections_and_reordered_rows():
    report = _pl_report()
    rows = report["Rows"]["Row"]
    # No cost of goods, no gross-profit line, groups in another order.
    report["Rows"]["Row"] = [r for r in reversed(rows) if r.get("group") not in ("COGS", "GrossProfit")]
    out = qbo_reports.parse_profit_and_loss(report)
    dec = out["months"][1]
    assert dec["cogs"] == 0.0 and dec["gross"] == 90737.0 and dec["net"] == 33380.0
    assert qbo_reports.parse_profit_and_loss({}) == {
        "basis": "", "months": [], "incomeAccounts": [], "incomeTotal": 0.0}


def test_month_read_from_the_title_when_a_column_has_no_dates():
    report = _pl_report()
    for col in report["Columns"]["Column"][1:]:
        col["MetaData"] = []
    out = qbo_reports.parse_profit_and_loss(report)
    assert [m["month"] for m in out["months"]] == ["2026-11", "2026-12"]
    assert out["incomeTotal"] == 181136.0


def test_customer_sales_largest_first():
    out = qbo_reports.parse_customer_sales(_sales_report())
    assert out == [
        {"name": "ImmersiveLX", "amount": 96834.0},
        {"name": "Avant Chamber Ballet", "amount": 96169.0},
        {"name": "Frisco ISD", "amount": 43440.0},     # with its sub-customers, once
    ]
    assert qbo_reports.parse_customer_sales(_sales_report(), limit=1) == [{"name": "ImmersiveLX", "amount": 96834.0}]
    assert qbo_reports.parse_customer_sales({}) == []


def test_cash_leaves_out_clearing_and_empty_accounts():
    out = qbo_reports.summarize_cash(_ACCOUNTS)
    assert out["total"] == 142238.18
    assert [a["name"] for a in out["accounts"]] == ["Wells Fargo Checking (0832)", "Live Oak Savings (0499)"]


def test_bills_total_and_past_due():
    out = qbo_reports.summarize_bills(_BILLS, "2026-12-29")
    assert out["total"] == 3098.34 and out["count"] == 3
    assert out["pastDueTotal"] == 2998.34
    assert out["pastDue"] == [
        {"vendor": "Crew One", "balance": 465.0, "dueDate": "2026-11-20", "daysLate": 39},
        {"vendor": "Crew Two", "balance": 2533.34, "dueDate": "2026-12-15", "daysLate": 14},
    ]
    # A bill due today is not late yet.
    assert qbo_reports.summarize_bills([{"Balance": 5, "DueDate": "2026-12-29"}], "2026-12-29")["pastDue"] == []


def test_same_day_in_earlier_years():
    assert qbo_reports.same_day_last_year("2026-12-29") == "2025-12-29"
    assert qbo_reports.same_day_last_year("2028-02-29") == "2027-02-28"
    assert qbo_reports.same_day_years_back("2026-12-29", 3) == "2023-12-29"
    assert qbo_reports.same_day_years_back("2028-02-29", 4) == "2024-02-29"


def test_a_year_with_nothing_posted_has_no_activity():
    assert qbo_reports.has_activity(qbo_reports.parse_profit_and_loss(_pl_report())["months"])
    assert not qbo_reports.has_activity(qbo_reports.parse_profit_and_loss(_blank_pl_report())["months"])
    assert not qbo_reports.has_activity([]) and not qbo_reports.has_activity(None)


# ── build_dashboard ──────────────────────────────────────────────────────────

class _FakeQbo:
    """Stands in for quickbooks._request: answers by resource and records every
    call. `fail` names resources that answer with a QuickBooks fault."""

    def __init__(self, fail=()):
        self.calls = []
        self.fail = set(fail)

    async def __call__(self, conn, db, method, resource, *, client_id, client_secret,
                       json=None, params=None, httpx_client=None):
        self.calls.append((resource, dict(params or {})))
        if resource in self.fail:
            raise quickbooks.QboApiError(400, '{"Fault":{"Error":[{"Message":"Unsupported report"}]}}')
        if resource == "reports/ProfitAndLoss":
            # The books in this fake start in 2024: earlier years are all blank.
            return _pl_report() if (params or {}).get("start_date", "") >= "2024" else _blank_pl_report()
        if resource == "reports/CustomerSales":
            return _sales_report()
        if resource == "query":
            sql = (params or {}).get("query", "")
            return {"QueryResponse": {"Account": _ACCOUNTS} if "FROM Account" in sql else {"Bill": _BILLS}}
        raise AssertionError(f"unexpected QuickBooks call: {resource}")


def _with_fake(fake, coro_fn):
    saved = quickbooks._request
    quickbooks._request = fake
    qbo_reports.clear_cache()
    try:
        return asyncio.run(coro_fn())
    finally:
        quickbooks._request = saved
        qbo_reports.clear_cache()


_CONN = SimpleNamespace(realm_id="424242", environment="sandbox")


def test_build_dashboard_asks_for_this_year_and_the_same_days_of_earlier_years():
    fake = _FakeQbo()

    async def go():
        return await qbo_reports.build_dashboard(_CONN, None, client_id="i", client_secret="s", today="2026-12-29")

    out = _with_fake(fake, go)
    assert out["connected"] is True and out["errors"] == {} and out["cached"] is False
    assert out["asOf"] == "2026-12-29" and out["basis"] == "Cash"
    assert out["months"][-1]["net"] == 33380.0
    # 2025 and 2024 have figures; 2023 is blank, so it is left out.
    assert [(y["year"], y["asOf"]) for y in out["priorYears"]] == [(2025, "2025-12-29"), (2024, "2024-12-29")]
    assert out["priorYears"][0]["months"][-1]["net"] == 33380.0
    # Every earlier year also comes whole, for the year view and the profit card.
    assert out["priorYears"][0]["fullMonths"][-1]["net"] == 33380.0
    assert out["priorYears"][1]["fullMonths"][-1]["net"] == 33380.0
    assert out["incomeByType"][0] == {"name": "Production", "amount": 110000.0}
    assert out["topClients"][0]["name"] == "ImmersiveLX"
    assert out["cash"]["total"] == 142238.18 and out["bills"]["pastDueTotal"] == 2998.34

    reports = [(r, p) for r, p in fake.calls if r.startswith("reports/")]
    assert reports[0] == ("reports/ProfitAndLoss",
                          {"start_date": "2026-01-01", "end_date": "2026-12-29", "summarize_column_by": "Month"})
    assert reports[1] == ("reports/ProfitAndLoss",
                          {"start_date": "2025-01-01", "end_date": "2025-12-29", "summarize_column_by": "Month"})
    assert reports[2] == ("reports/ProfitAndLoss",
                          {"start_date": "2025-01-01", "end_date": "2025-12-31", "summarize_column_by": "Month"})
    assert reports[3] == ("reports/ProfitAndLoss",
                          {"start_date": "2024-01-01", "end_date": "2024-12-29", "summarize_column_by": "Month"})
    assert reports[4] == ("reports/ProfitAndLoss",
                          {"start_date": "2024-01-01", "end_date": "2024-12-31", "summarize_column_by": "Month"})
    # 2023 is blank in all of it, so the walk stops there.
    assert [p["end_date"] for _, p in reports[5:7]] == ["2023-12-29", "2023-12-31"]
    assert reports[7] == ("reports/CustomerSales", {"start_date": "2026-01-01", "end_date": "2026-12-29"})
    # Read-only: nothing but GETs of reports and queries.
    assert {r for r, _ in fake.calls} == {"reports/ProfitAndLoss", "reports/CustomerSales", "query"}


def test_on_december_31_last_year_whole_is_the_same_report():
    fake = _FakeQbo()

    async def go():
        return await qbo_reports.build_dashboard(_CONN, None, client_id="i", client_secret="s", today="2026-12-31")

    out = _with_fake(fake, go)
    assert out["priorYears"][0]["fullMonths"] == out["priorYears"][0]["months"]
    ends = [p["end_date"] for r, p in fake.calls if r == "reports/ProfitAndLoss"]
    assert ends == ["2026-12-31", "2025-12-31", "2024-12-31", "2023-12-31"]


class _NewYearQbo(_FakeQbo):
    """Nothing posts on the first day of any year; whole years from 2024 have
    figures. `whole_fails` makes the whole-year reads fail."""

    def __init__(self, whole_fails=False):
        super().__init__()
        self.whole_fails = whole_fails

    async def __call__(self, conn, db, method, resource, *, params=None, **kw):
        p = params or {}
        if resource == "reports/ProfitAndLoss":
            self.calls.append((resource, dict(p)))
            if p["end_date"].endswith("-01-01"):
                return _blank_pl_report()
            if self.whole_fails:
                raise quickbooks.QboApiError(400, '{"Fault":{"Error":[{"Message":"no"}]}}')
        return await super().__call__(conn, db, method, resource, params=params, **kw)


def test_on_january_1_the_earlier_years_are_still_there():
    def run(fake):
        async def go():
            return await qbo_reports.build_dashboard(_CONN, None, client_id="i", client_secret="s", today="2027-01-01")
        return _with_fake(fake, go)

    out = run(_NewYearQbo())
    assert [y["year"] for y in out["priorYears"]] == [2026, 2025, 2024]
    assert out["priorYears"][0]["fullMonths"][-1]["net"] == 33380.0
    # An empty first day with no whole year behind it is not shown as a zero.
    out = run(_NewYearQbo(whole_fails=True))
    assert out["priorYears"] == [] and set(out["errors"]) == {"full2026", "full2025", "full2024"}


def test_build_dashboard_is_cached_until_refresh():
    fake = _FakeQbo()

    async def go():
        kw = dict(client_id="i", client_secret="s", today="2026-12-29")
        first = await qbo_reports.build_dashboard(_CONN, None, **kw)
        n = len(fake.calls)
        second = await qbo_reports.build_dashboard(_CONN, None, **kw)
        assert len(fake.calls) == n and second["cached"] is True
        assert second["fetchedAt"] == first["fetchedAt"]
        third = await qbo_reports.build_dashboard(_CONN, None, refresh=True, **kw)
        assert len(fake.calls) == 2 * n and third["cached"] is False
        # Another day, or another company, is never answered from this cache.
        await qbo_reports.build_dashboard(_CONN, None, client_id="i", client_secret="s", today="2026-12-30")
        assert len(fake.calls) == 3 * n

    _with_fake(fake, go)


def test_one_failing_block_does_not_take_the_rest_down_and_is_not_cached():
    fake = _FakeQbo(fail={"reports/CustomerSales"})

    async def go():
        kw = dict(client_id="i", client_secret="s", today="2026-12-29")
        out = await qbo_reports.build_dashboard(_CONN, None, **kw)
        assert out["topClients"] is None and "topClients" in out["errors"]
        assert out["months"] and out["cash"]["total"] == 142238.18 and out["bills"]["count"] == 3
        n = len(fake.calls)
        await qbo_reports.build_dashboard(_CONN, None, **kw)
        assert len(fake.calls) == 2 * n, "a partial answer must be asked again, not cached"

    _with_fake(fake, go)


def test_a_failing_first_call_is_raised_for_the_route_to_answer():
    fake = _FakeQbo(fail={"reports/ProfitAndLoss"})

    async def go():
        try:
            await qbo_reports.build_dashboard(_CONN, None, client_id="i", client_secret="s", today="2026-12-29")
        except quickbooks.QboApiError:
            return True
        return False

    assert _with_fake(fake, go) is True


# ── Route ────────────────────────────────────────────────────────────────────

_client = None
_tokens = None


def _route_setup():
    """The shared TestClient with one admin and one member session."""
    global _client, _tokens
    if _client is None:
        from fastapi.testclient import TestClient
        from backend.main import app
        _client = TestClient(app)
        _client.__enter__()
    if _tokens is None:
        from backend.database import async_session

        async def seed():
            async with async_session() as db:
                admin = models.User(google_sub="qr-admin", email="qr-admin@biz.com", name="Admin", role="admin")
                member = models.User(google_sub="qr-mem", email="qr-mem@biz.com", name="Member", role="member")
                db.add_all([admin, member])
                await db.flush()
                exp = datetime.now(timezone.utc) + timedelta(days=7)
                db.add_all([
                    models.Session(id=hash_session_token("qr-admin-tok"), user_id=admin.id, expires_at=exp),
                    models.Session(id=hash_session_token("qr-mem-tok"), user_id=member.id, expires_at=exp),
                ])
                await db.commit()

        asyncio.run(seed())
        _tokens = ("qr-admin-tok", "qr-mem-tok")
    return _client, _tokens[0], _tokens[1]


class _Patched:
    """Swap quickbooks.load_connection / _request for one test."""

    def __init__(self, load, request=None):
        self.load, self.request = load, request

    def __enter__(self):
        self.saved = (quickbooks.load_connection, quickbooks._request)
        quickbooks.load_connection = self.load
        if self.request is not None:
            quickbooks._request = self.request
        qbo_reports.clear_cache()

    def __exit__(self, *exc):
        quickbooks.load_connection, quickbooks._request = self.saved
        qbo_reports.clear_cache()


async def _connected(db):
    return _CONN


def test_route_is_admin_only():
    client, admin, member = _route_setup()
    assert client.get("/api/qbo/dashboard").status_code == 401
    assert client.get("/api/qbo/dashboard", cookies={"ltp_session": member}).status_code == 403


def test_route_says_when_quickbooks_is_not_connected():
    client, admin, _ = _route_setup()

    async def not_connected(db):
        raise quickbooks.QboNotConnected("QuickBooks is not connected")

    async def reconnect(db):
        raise quickbooks.QboReconnectRequired("expired")

    with _Patched(not_connected):
        r = client.get("/api/qbo/dashboard", cookies={"ltp_session": admin})
        assert r.status_code == 200 and r.json() == {"connected": False, "reason": "not_connected"}
    with _Patched(reconnect):
        r = client.get("/api/qbo/dashboard", cookies={"ltp_session": admin})
        assert r.status_code == 200 and r.json() == {"connected": False, "reason": "reconnect"}


def test_route_returns_the_figures_and_honours_refresh():
    client, admin, _ = _route_setup()
    fake = _FakeQbo()
    with _Patched(_connected, fake):
        r = client.get("/api/qbo/dashboard", cookies={"ltp_session": admin})
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["connected"] is True and body["cached"] is False
        assert body["cash"]["accounts"][0] == {"name": "Wells Fargo Checking (0832)", "balance": 116921.83}
        assert len(body["months"]) == 2 and body["errors"] == {}
        n = len(fake.calls)
        assert client.get("/api/qbo/dashboard", cookies={"ltp_session": admin}).json()["cached"] is True
        assert len(fake.calls) == n
        again = client.get("/api/qbo/dashboard?refresh=true", cookies={"ltp_session": admin}).json()
        assert again["cached"] is False and len(fake.calls) == 2 * n


def test_route_answers_502_when_quickbooks_refuses_the_first_report():
    client, admin, _ = _route_setup()
    with _Patched(_connected, _FakeQbo(fail={"reports/ProfitAndLoss"})):
        r = client.get("/api/qbo/dashboard", cookies={"ltp_session": admin})
        assert r.status_code == 502 and r.json()["reason"] == "qbo_error"
        assert "Unsupported report" in r.json()["error"]


if __name__ == "__main__":
    import traceback
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    passed = failed = 0
    for fn in fns:
        try:
            fn()
            passed += 1
        except Exception:   # noqa: BLE001
            failed += 1
            print(f"FAIL {fn.__name__}")
            traceback.print_exc()
    print(f"{passed} passed, {failed} failed")
    sys.exit(1 if failed else 0)
