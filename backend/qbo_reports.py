"""QuickBooks figures for the dashboard: profit and loss by month (this year, the
same days of each earlier year the books cover, and each of those years whole), income by
account, sales by customer, cash in the bank and bills to pay.

Read-only. Everything here is a GET against QuickBooks; nothing is written
there or to our own tables. `build_dashboard` makes the calls one after another
(they share one DB session and one token) and each block fails on its own: a
report QuickBooks refuses lands in `errors[block]` and the rest still answer.

The parsers take QuickBooks' report JSON as it is served since the 2026 Reports
change: rows are found by their `group` name, never by position; an empty cell
is "" and reads as 0; a parent account that has sub-accounts arrives as a
Section whose Summary is the parent's total.

The result is cached in this process for CACHE_SECONDS, because the QuickBooks
calls take seconds and the dashboard is opened far more often than the books
change. `refresh=True` skips the cache.
"""
import re
import time
from datetime import date, datetime, timezone

from sqlalchemy.ext.asyncio import AsyncSession

from backend import business_time, models, quickbooks

CACHE_SECONDS = 600
# How many earlier years to compare against. Each is one more report, and the
# walk back stops at the first year the books hold nothing for.
PRIOR_YEARS = 3

# (realm_id, business day) → (monotonic time stored, payload)
_cache: dict[tuple[str, str], tuple[float, dict]] = {}

_MONTH_ABBR = {m: i + 1 for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}

# Bank-type accounts that hold no spendable cash: money in transit between an
# expense tool or a payment processor and the real bank account.
_NOT_CASH = re.compile(r"clearing|undeposited", re.IGNORECASE)


def clear_cache() -> None:
    _cache.clear()


# ── Small helpers ────────────────────────────────────────────────────────────

def _num(value) -> float:
    """A report cell as a number. "" (no activity), None and junk read as 0."""
    if value in (None, ""):
        return 0.0
    try:
        return round(float(str(value).replace(",", "")), 2)
    except (TypeError, ValueError):
        return 0.0


def same_day_years_back(day: str, years: int) -> str:
    """The same calendar day `years` back; Feb 29 falls back to Feb 28."""
    d = date.fromisoformat(day)
    try:
        return d.replace(year=d.year - years).isoformat()
    except ValueError:
        return d.replace(year=d.year - years, day=28).isoformat()


def same_day_last_year(day: str) -> str:
    return same_day_years_back(day, 1)


def has_activity(months: list[dict]) -> bool:
    """Did anything post in these months? An all-zero year is one the books do
    not reach back to, and it is left out rather than compared against."""
    return any(m.get(k) for m in months or [] for k in ("income", "cogs", "expenses", "other", "net"))


def _rows(node: dict) -> list[dict]:
    rows = (node or {}).get("Rows") or {}
    out = rows.get("Row") if isinstance(rows, dict) else None
    return out if isinstance(out, list) else []


def _cells(part: dict | None) -> list[dict]:
    cells = (part or {}).get("ColData")
    return cells if isinstance(cells, list) else []


def _label(cells: list[dict]) -> str:
    return str(cells[0].get("value") or "").strip() if cells else ""


def _money_columns(report: dict) -> list[dict]:
    """Every Money column with its position in a row's ColData and, when it is
    one month, that month as "YYYY-MM". The grand-total column has month None."""
    cols = ((report or {}).get("Columns") or {}).get("Column") or []
    out = []
    for i, col in enumerate(cols):
        if not isinstance(col, dict) or col.get("ColType") != "Money":
            continue
        meta = {m.get("Name"): m.get("Value") for m in (col.get("MetaData") or []) if isinstance(m, dict)}
        start, end = meta.get("StartDate") or "", meta.get("EndDate") or ""
        month = None
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", start) and start[:7] == end[:7]:
            month = start[:7]
        else:
            # No dates on the column: read "Jan 2026" off the title.
            m = re.fullmatch(r"([A-Za-z]{3})[a-z]*\.? (\d{4})", str(col.get("ColTitle") or "").strip())
            if m and m.group(1).lower() in _MONTH_ABBR:
                month = f"{m.group(2)}-{_MONTH_ABBR[m.group(1).lower()]:02d}"
        out.append({"index": i, "month": month, "start": start, "end": end,
                    "title": str(col.get("ColTitle") or "")})
    return out


def _find_groups(node: dict, found: dict | None = None) -> dict:
    """Every row that carries a `group` name, wherever it sits in the tree."""
    found = {} if found is None else found
    for row in _rows(node):
        if not isinstance(row, dict):
            continue
        group = row.get("group")
        if group and group not in found:
            found[group] = row
        _find_groups(row, found)
    return found


def _summary_cells(row: dict | None) -> list[dict]:
    """The totals of a group row. A group with nothing in it can come as a bare
    Data row instead of a Section with a Summary."""
    if not row:
        return []
    return _cells(row.get("Summary")) or _cells(row)


# ── Profit and loss ──────────────────────────────────────────────────────────

def parse_profit_and_loss(report: dict) -> dict:
    """A ProfitAndLoss report summarized by month, as one entry per month:

        {"basis": "Cash", "months": [{"month": "2026-01", "start", "end",
          "income", "cogs", "gross", "expenses", "other", "net"}, ...],
         "incomeAccounts": [{"name", "amount"}, ...], "incomeTotal": float}

    `other` is other income less other expenses, so gross - expenses + other
    = net. `incomeAccounts` are the top-level income accounts over the whole
    range, largest first; a parent account counts with its sub-accounts."""
    header = (report or {}).get("Header") or {}
    cols = _money_columns(report)
    month_cols = [c for c in cols if c["month"]]
    total_col = next((c for c in reversed(cols) if not c["month"]), None)
    groups = _find_groups(report or {})

    def at(group: str, col: dict) -> float:
        cells = _summary_cells(groups.get(group))
        return _num(cells[col["index"]].get("value")) if col["index"] < len(cells) else 0.0

    months = []
    for col in month_cols:
        income, cogs, expenses, net = (at(g, col) for g in ("Income", "COGS", "Expenses", "NetIncome"))
        gross = at("GrossProfit", col) if "GrossProfit" in groups else round(income - cogs, 2)
        months.append({
            "month": col["month"], "start": col["start"], "end": col["end"],
            "income": income, "cogs": cogs, "gross": gross, "expenses": expenses,
            "other": round(net - (gross - expenses), 2), "net": net,
        })

    def range_total(cells: list[dict]) -> float:
        if total_col is not None and total_col["index"] < len(cells):
            return _num(cells[total_col["index"]].get("value"))
        return round(sum(_num(cells[c["index"]].get("value")) for c in month_cols if c["index"] < len(cells)), 2)

    accounts = []
    for row in _rows(groups.get("Income") or {}):
        if not isinstance(row, dict):
            continue
        if row.get("type") == "Section" or row.get("Summary") or row.get("Header"):
            name = _label(_cells(row.get("Header"))) or re.sub(r"^Total ", "", _label(_cells(row.get("Summary"))))
            amount = range_total(_cells(row.get("Summary")))
        else:
            name, amount = _label(_cells(row)), range_total(_cells(row))
        if name and amount:
            accounts.append({"name": name, "amount": amount})
    accounts.sort(key=lambda a: -a["amount"])

    return {
        "basis": str(header.get("ReportBasis") or ""),
        "months": months,
        "incomeAccounts": accounts,
        "incomeTotal": range_total(_summary_cells(groups.get("Income"))),
    }


# ── Sales by customer ────────────────────────────────────────────────────────

def parse_customer_sales(report: dict, limit: int = 8) -> list[dict]:
    """A CustomerSales report as [{"name", "amount"}], largest first. A customer
    with sub-customers (jobs) counts once, with all of them."""
    cols = _money_columns(report)
    if not cols:
        return []
    idx = cols[-1]["index"]   # one Money column, or the total of several

    def amount(cells: list[dict]) -> float:
        return _num(cells[idx].get("value")) if idx < len(cells) else 0.0

    out = []
    for row in _rows(report or {}):
        if not isinstance(row, dict) or row.get("group") == "GrandTotal":
            continue
        if row.get("type") == "Section" or row.get("Summary") or row.get("Header"):
            name = _label(_cells(row.get("Header"))) or re.sub(r"^Total ", "", _label(_cells(row.get("Summary"))))
            value = amount(_cells(row.get("Summary")))
        else:
            name, value = _label(_cells(row)), amount(_cells(row))
        if name and name.upper() != "TOTAL" and value:
            out.append({"name": name, "amount": value})
    out.sort(key=lambda c: -c["amount"])
    return out[:limit]


# ── Cash and bills ───────────────────────────────────────────────────────────

def summarize_cash(accounts: list[dict]) -> dict:
    """Bank accounts as {"total", "accounts": [{"name", "balance"}]}, largest
    first. Clearing accounts and empty accounts are left out."""
    rows = []
    for acct in accounts or []:
        name = str(acct.get("Name") or "")
        balance = _num(acct.get("CurrentBalance"))
        if acct.get("AccountType") != "Bank" or _NOT_CASH.search(name) or not balance:
            continue
        rows.append({"name": name, "balance": balance})
    rows.sort(key=lambda r: -r["balance"])
    return {"total": round(sum(r["balance"] for r in rows), 2), "accounts": rows}


def summarize_bills(bills: list[dict], today: str) -> dict:
    """Unpaid bills as {"total", "count", "pastDueTotal", "pastDue": [{"vendor",
    "balance", "dueDate", "daysLate"}]}, the longest overdue first."""
    total, past = 0.0, []
    count = 0
    day = date.fromisoformat(today)
    for bill in bills or []:
        balance = _num(bill.get("Balance"))
        if balance <= 0:
            continue
        count += 1
        total += balance
        due = str(bill.get("DueDate") or "")
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", due) and due < today:
            past.append({
                "vendor": str(((bill.get("VendorRef") or {}).get("name")) or ""),
                "balance": balance, "dueDate": due,
                "daysLate": (day - date.fromisoformat(due)).days,
            })
    past.sort(key=lambda b: b["dueDate"])
    return {"total": round(total, 2), "count": count,
            "pastDueTotal": round(sum(b["balance"] for b in past), 2), "pastDue": past}


# ── The dashboard payload ────────────────────────────────────────────────────

async def _report(conn, db, name: str, params: dict, *, client_id: str, client_secret: str, httpx_client=None) -> dict:
    return await quickbooks._request(
        conn, db, "GET", f"reports/{name}",
        client_id=client_id, client_secret=client_secret,
        params=params, httpx_client=httpx_client,
    )


async def build_dashboard(
    conn: models.QboConnection,
    db: AsyncSession,
    *,
    client_id: str,
    client_secret: str,
    today: str | None = None,
    refresh: bool = False,
    httpx_client=None,
) -> dict:
    """Every QuickBooks figure the dashboard shows, as of `today` (the business
    day). Raises the connection-level errors (reconnect required, unreachable)
    only when the first call fails that way; after that a failing block is named
    in `errors` and the others still answer."""
    today = today or business_time.business_today()
    key = (str(conn.realm_id or ""), today)
    hit = _cache.get(key)
    if hit and not refresh and time.monotonic() - hit[0] < CACHE_SECONDS:
        return {**hit[1], "cached": True}

    year = today[:4]
    kw = {"client_id": client_id, "client_secret": client_secret, "httpx_client": httpx_client}
    errors: dict[str, str] = {}

    # First call unguarded: if QuickBooks cannot be reached or wants a
    # reconnect, nothing after it will work either, so let the route answer.
    this_year = parse_profit_and_loss(await _report(
        conn, db, "ProfitAndLoss",
        {"start_date": f"{year}-01-01", "end_date": today, "summarize_column_by": "Month"}, **kw))

    async def guarded(block: str, make, fallback):
        try:
            return await make()
        except quickbooks.QboReconnectRequired:
            raise
        except quickbooks.QboApiError as e:
            errors[block] = e.safe_message
            return fallback

    def _prior(as_of: str):
        async def make():
            return parse_profit_and_loss(await _report(
                conn, db, "ProfitAndLoss",
                {"start_date": f"{as_of[:4]}-01-01", "end_date": as_of, "summarize_column_by": "Month"}, **kw))
        return make

    def _whole(year_: str):
        return _prior(f"{year_}-12-31")

    async def _clients():
        return parse_customer_sales(await _report(
            conn, db, "CustomerSales", {"start_date": f"{year}-01-01", "end_date": today}, **kw))

    async def _cash():
        return summarize_cash(await quickbooks.query(
            conn, db, "SELECT Id, Name, AccountType, AccountSubType, CurrentBalance FROM Account "
                      "WHERE AccountType = 'Bank' AND Active = true", **kw))

    async def _bills():
        return summarize_bills(await quickbooks.query(
            conn, db, "SELECT Id, VendorRef, Balance, DueDate FROM Bill WHERE Balance > '0' MAXRESULTS 1000",
            **kw), today)

    # The same stretch of each earlier year (Jan 1 to this calendar day), newest
    # first. A year that fails is named in `errors` and skipped; the first year
    # with nothing posted in ALL of it ends the walk, since the books start
    # after it. The stretch alone can't say that: in the first days of January
    # it is a day or two long and empty in any year.
    prior_years = []
    for back in range(1, PRIOR_YEARS + 1):
        as_of = same_day_years_back(today, back)
        got = await guarded(f"year{as_of[:4]}", _prior(as_of), None)
        if got is None:
            continue
        entry = {"year": int(as_of[:4]), "asOf": as_of, "months": got["months"]}
        # Each earlier year is also read whole. The books are closed with
        # entries dated at the very end of December (depreciation, officers'
        # pay), so "2025 to this day" and "2025" can be far apart. The year
        # view of the profit and loss and the net-profit card compare with the
        # whole year, the figure QuickBooks' own annual report shows.
        if as_of.endswith("-12-31"):
            entry["fullMonths"] = got["months"]
        else:
            whole = await guarded(f"full{as_of[:4]}", _whole(as_of[:4]), None)
            if whole is not None:
                entry["fullMonths"] = whole["months"]
        if not has_activity(entry.get("fullMonths") or got["months"]):
            if "fullMonths" in entry:
                break
            continue   # the whole year did not arrive, so an empty stretch proves nothing
        prior_years.append(entry)
    clients = await guarded("topClients", _clients, None)
    cash = await guarded("cash", _cash, None)
    bills = await guarded("bills", _bills, None)

    payload = {
        "connected": True,
        "asOf": today,
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "basis": this_year["basis"],
        "months": this_year["months"],
        "priorYears": prior_years,
        "incomeByType": this_year["incomeAccounts"],
        "incomeTotal": this_year["incomeTotal"],
        "topClients": clients,
        "cash": cash,
        "bills": bills,
        "errors": errors,
        "cached": False,
    }
    if not errors:   # a block that failed is asked again on the next load
        _cache[key] = (time.monotonic(), payload)
    return payload
