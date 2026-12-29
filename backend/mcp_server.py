"""MCP endpoint for the Claude connector: POST /mcp.

A small, stateless implementation of the MCP Streamable HTTP transport, tools
only. Why hand-rolled instead of the official `mcp` SDK: the SDK requires
pydantic>=2.12 (this app pins 2.11.3, see requirements.txt) and pulls in about
eight more packages (sse-starlette, pyjwt, opentelemetry, …) for features this
endpoint doesn't use — server-sent streams, sessions, resources, prompts. The
tools-only subset is a handful of JSON-RPC methods, the same trade the app made
with its own rate limiter.

Transport
---------
- POST /mcp with one JSON-RPC message; the reply is plain application/json.
  Notifications (no id) get 202 with no body. No Mcp-Session-Id is issued —
  every request stands alone.
- GET / DELETE /mcp → 405 (no server-initiated stream, no sessions).
- Auth: `Authorization: Bearer <access token>` from backend/mcp_auth.py. A
  missing or bad token gets 401 with a WWW-Authenticate header pointing at the
  protected-resource metadata, which is how claude.ai discovers the sign-in.

Reads and edits
---------------
The tools defined in this file only read. The edit tools live in
backend/mcp_writes.py, go through the app's own HTTP routes as the admin who
connected Claude, and refuse unless that connection's "Allow edits" switch
(mcp_grants.allow_writes) is on. Everything below is about the reads.

Reads are read-only, three ways
-------------------------------
1. Every read tool only SELECTs. No tool calls a write path — notably NOT the
   GET /api/crew-requests handler, which heals stale requests on read.
2. Tool queries run in their own session opened with `SET TRANSACTION READ
   ONLY` on Postgres and rolled back at the end, so even a mistake here can't
   write.
3. The one write per call is bookkeeping on the connector's own grant row
   (last_used_at, throttled to once per 15 minutes) in the auth session.

What tools never return: quote/invoice share tokens, crew request tokens, the
IP / user agent stored with crew answers or client accepts, QuickBooks or Gmail
credentials, and any users-table data beyond names.
"""
from __future__ import annotations

import json
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from sqlalchemy import select, text

from backend import mcp_auth, mcp_writes, models
from backend.business_time import business_today
from backend.database import async_session
from backend.pdf_generator import _calc_totals, doc_ref


SERVER_INFO = {"name": "ltpapp", "title": "LTPApp", "version": "1.0.0"}
SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
INSTRUCTIONS = (
    "Access to LTPApp, the CRM of Luminary Technology & Productions: projects, "
    "quotes, invoices, the crew schedule, crew requests, companies, contacts, crew "
    "and the price catalog. Money is in US dollars. Quote and invoice totals are "
    "computed the same way as the PDF the client receives (line items, global "
    "discount, then QuickBooks sales tax when it has been calculated). Dates are "
    "YYYY-MM-DD.\n\n"
    "Edit tools work only when the connection's Allow edits switch is on (Settings "
    "→ Claude Connector in the app). They save through the app's own screens' "
    "rules and checks, as the admin who connected. Quotes and invoices change only "
    "while they are drafts, except that add_quote_note can put a note line (such as a "
    "PO number) at the top of a sent or accepted quote without changing its totals. "
    "Nothing here sends a quote or invoice, pushes to "
    "QuickBooks, deletes, or cancels a booking. Four tools have the app email a "
    "crew member its own standard message, as the Labor screen does: "
    "confirm_crew (Confirm & Notify; notify false confirms quietly), "
    "send_crew_requests (Send Crew Requests, with the Accept / Decline link), "
    "send_crew_portal_invite (the crew portal invitation) and "
    "send_schedule_change (the notify tray's schedule-change notice for moved "
    "shifts). Every edit tool takes "
    "dry_run to preview the change. Ids for shifts, positions, sections and lines "
    "come from get_crew_schedule, get_quote and get_invoice; catalog and people ids "
    "from search_catalog and find_people."
)

MAX_LIMIT = 200
MAX_SCHEDULE_DAYS = 120


# ── Read-only data access ───────────────────────────────────────────────────

@asynccontextmanager
async def readonly_session():
    async with async_session() as db:
        if db.bind.dialect.name == "postgresql":
            await db.execute(text("SET TRANSACTION READ ONLY"))
        try:
            yield db
        finally:
            # Detach what was loaded first: a rollback expires every object
            # still in the session, and the tools read rows after the block.
            db.expunge_all()
            await db.rollback()


async def _all(db, model):
    return (await db.execute(select(model).order_by(getattr(model, "id")))).scalars().all()


class _Lookups:
    """Names for the ids that every tool resolves. One business's CRM is small,
    so loading each table once per call is cheaper than joining per row."""

    def __init__(self, companies, contacts, projects, services):
        self.companies = {c.id: c for c in companies}
        self.contacts = {c.id: c for c in contacts}
        self.projects = {p.id: p for p in projects}
        self.services = {s.id: s for s in services}

    @classmethod
    async def load(cls, db):
        return cls(await _all(db, models.Company), await _all(db, models.Contact),
                   await _all(db, models.Project), await _all(db, models.Service))

    def person(self, contact_id):
        c = self.contacts.get(contact_id)
        if c is None:
            return None
        return (f"{c.first_name or ''} {c.last_name or ''}").strip() or None

    def company(self, company_id):
        c = self.companies.get(company_id)
        return c.name if c else None

    def client(self, doc):
        if (doc.client_type or "company") == "contact":
            return self.person(doc.client_contact_id) or self.company(doc.company_id)
        return self.company(doc.company_id) or self.person(doc.client_contact_id)

    def project_name(self, project_id):
        p = self.projects.get(project_id)
        return p.name if p else None

    def role(self, pos):
        svc = self.services.get(pos.get("serviceId"))
        if svc is not None:
            label = svc.role or ""
            if svc.description:
                label = f"{label} — {svc.description}" if label else svc.description
            if label:
                return label
        return pos.get("role") or None


def _today() -> date:
    return date.fromisoformat(business_today())


def _camel(row) -> dict:
    """Row as the camelCase dict the PDF/totals helpers expect."""
    out = {}
    for col in row.__table__.columns:
        parts = col.name.split("_")
        out[parts[0] + "".join(p.capitalize() for p in parts[1:])] = getattr(row, col.name)
    return out


def _money(x) -> float:
    return round(float(x or 0), 2)


def _matches(needle: str | None, *hay) -> bool:
    if not needle:
        return True
    n = needle.lower()
    return any(n in (h or "").lower() for h in hay)


def _parse_date(value, field: str) -> date | None:
    if value in (None, ""):
        return None
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        raise ToolError(f"{field} must be a date in YYYY-MM-DD form.")


def _limit(args) -> int:
    try:
        n = int(args.get("limit") or 50)
    except (TypeError, ValueError):
        raise ToolError("limit must be a number.")
    return max(1, min(n, MAX_LIMIT))


def _doc_name(doc, lk: _Lookups) -> str:
    if doc.custom_name:
        return doc.custom_name
    return lk.project_name(doc.project_id) or ""


def _project_ids(doc) -> list[int]:
    ids = [i for i in (doc.project_ids or []) if isinstance(i, int)]
    if doc.project_id is not None and doc.project_id not in ids:
        ids.insert(0, doc.project_id)
    return ids


def _totals(doc) -> dict:
    t = _calc_totals(_camel(doc))
    return {
        "subtotal": _money(t["subtotal"]),
        "afterLineAdjustments": _money(t["adjusted"]),
        "discount": _money(t["adjusted"] - t["preTax"]),
        "preTax": _money(t["preTax"]),
        "tax": _money(t["tax"]),
        "taxCalculated": doc.qb_tax_total is not None,
        "total": _money(t["total"]),
        "cost": _money(t["cost"]),
    }


def _sections(doc) -> list[dict]:
    out = []
    for sec in doc.sections or []:
        if not isinstance(sec, dict):
            continue
        items = []
        for it in sec.get("items") or []:
            if not isinstance(it, dict):
                continue
            if it.get("type") == "note":
                items.append({"lineId": it.get("id"), "type": "note", "text": it.get("text") or it.get("name") or ""})
                continue
            qty = it.get("qty") or 0
            unit = it.get("unitPrice") or 0
            eff = it.get("adjustedPrice") if it.get("adjustedPrice") is not None else unit
            items.append({
                "lineId": it.get("id"),
                "type": it.get("type") or "item",
                "name": it.get("name") or it.get("rentalLabel") or "",
                "qty": qty,
                "unitPrice": _money(unit),
                "price": _money(eff),
                "lineTotal": _money(eff * qty),
                "unitCost": _money(it.get("cost")),
                **({"rateType": it["rateType"]} if it.get("rateType") else {}),
                **({"fromQuote": True} if it.get("sourceItemId") else {}),
            })
        out.append({"sectionId": sec.get("id"), "label": sec.get("label") or "", "items": items,
                    **({"startDate": sec.get("startDate"), "endDate": sec.get("endDate")}
                       if sec.get("customDates") else {})})
    return out


_ACTIVITY_KEYS = ("date", "time", "type", "message", "user")


def _activity(entries, n=15) -> list[dict]:
    """Last n entries, allow-listed fields only (accept/decline entries also
    store the client's IP and user agent, which stay out)."""
    clean = [{k: e.get(k) for k in _ACTIVITY_KEYS if e.get(k) not in (None, "")}
             for e in (entries or []) if isinstance(e, dict)]
    return clean[-n:]


def _quote_summary(q, lk: _Lookups) -> dict:
    t = _totals(q)
    p = lk.projects.get(q.project_id)
    return {
        "id": q.id,
        "ref": doc_ref("quote", _camel(q)),
        "name": _doc_name(q, lk),
        "status": q.status,
        "client": lk.client(q),
        "projectIds": _project_ids(q),
        "projects": [lk.project_name(i) for i in _project_ids(q)],
        "eventStart": q.custom_start_date or (p.start_date if p else "") or None,
        "eventEnd": q.custom_end_date or (p.end_date if p else "") or None,
        "sentDate": q.sent_date or None,
        "expiryDate": q.expiry_date or None,
        "total": t["total"],
    }


def _invoice_money(inv) -> dict:
    t = _totals(inv)
    paid = sum(_money(p.get("amount")) for p in (inv.payments or []) if isinstance(p, dict))
    return {**t, "paid": _money(paid), "balance": _money(max(0.0, t["total"] - paid))}


def _invoice_summary(inv, lk: _Lookups, today: date) -> dict:
    m = _invoice_money(inv)
    due = _parse_date_safe(inv.due_date)
    overdue = bool(m["balance"] > 0 and due and due < today and inv.status not in ("draft", "paid"))
    return {
        "id": inv.id,
        "ref": doc_ref("invoice", _camel(inv)),
        "name": _doc_name(inv, lk),
        "status": inv.status,
        "client": lk.client(inv),
        "projectIds": _project_ids(inv),
        "projects": [lk.project_name(i) for i in _project_ids(inv)],
        "quoteId": inv.quote_id,
        "invoiceDate": inv.invoice_date or None,
        "dueDate": inv.due_date or None,
        "sentDate": inv.sent_date or None,
        "paidDate": inv.paid_date or None,
        "total": m["total"],
        "paid": m["paid"],
        "balance": m["balance"],
        "quickbooksBalance": None if inv.qb_balance is None else _money(inv.qb_balance),
        "overdue": overdue,
    }


def _parse_date_safe(value) -> date | None:
    try:
        return date.fromisoformat(value) if value else None
    except ValueError:
        return None


class ToolError(Exception):
    """A problem with the caller's arguments — reported as a tool result with
    isError, per the MCP spec, not as a protocol error."""


# ── Tools ───────────────────────────────────────────────────────────────────

async def tool_list_projects(args):
    status = args.get("status")
    start = _parse_date(args.get("start_date"), "start_date")
    end = _parse_date(args.get("end_date"), "end_date")
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
    out = []
    for p in sorted(lk.projects.values(), key=lambda p: (p.start_date or "", p.id), reverse=True):
        if p.internal and not args.get("include_internal"):
            continue
        if status and p.status != status:
            continue
        ps, pe = _parse_date_safe(p.start_date), _parse_date_safe(p.end_date) or _parse_date_safe(p.start_date)
        if start and pe and pe < start:
            continue
        if end and ps and ps > end:
            continue
        client = lk.company(p.company_id)
        if not _matches(args.get("search"), p.name, client, p.venue):
            continue
        out.append({"id": p.id, "name": p.name, "client": client, "category": p.category or None,
                    "status": p.status, "startDate": p.start_date or None, "endDate": p.end_date or None,
                    "venue": p.venue or None, "internal": bool(p.internal)})
    lim = _limit(args)
    return {"count": len(out), "projects": out[:lim], "truncated": len(out) > lim}


async def tool_list_quotes(args):
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
        quotes = await _all(db, models.Quote)
    out = []
    for q in sorted(quotes, key=lambda r: r.id, reverse=True):
        if args.get("status") and q.status != args["status"]:
            continue
        if args.get("project_id") and int(args["project_id"]) not in _project_ids(q):
            continue
        s = _quote_summary(q, lk)
        if not _matches(args.get("search"), s["name"], s["client"], s["ref"], *s["projects"]):
            continue
        out.append(s)
    lim = _limit(args)
    return {"count": len(out), "quotes": out[:lim], "truncated": len(out) > lim}


async def _one(db, model, item_id, label):
    try:
        item_id = int(item_id)
    except (TypeError, ValueError):
        raise ToolError(f"{label}_id must be a number.")
    row = (await db.execute(select(model).where(model.id == item_id))).scalar_one_or_none()
    if row is None:
        raise ToolError(f"No {label} with id {item_id}.")
    return row


async def tool_get_quote(args):
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
        q = await _one(db, models.Quote, args.get("quote_id"), "quote")
    return {**_quote_summary(q, lk), "totals": _totals(q), "sections": _sections(q),
            "notes": q.notes or "", "clientContact": lk.person(q.client_contact_id),
            "recentActivity": _activity(q.activity)}


async def tool_list_invoices(args):
    today = _today()
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
        invoices = await _all(db, models.Invoice)
    out = []
    for inv in sorted(invoices, key=lambda r: r.id, reverse=True):
        if args.get("status") and inv.status != args["status"]:
            continue
        if args.get("project_id") and int(args["project_id"]) not in _project_ids(inv):
            continue
        s = _invoice_summary(inv, lk, today)
        if args.get("unpaid_only") and (s["balance"] <= 0 or inv.status == "draft"):
            continue
        if args.get("overdue_only") and not s["overdue"]:
            continue
        if not _matches(args.get("search"), s["name"], s["client"], s["ref"], *s["projects"]):
            continue
        out.append(s)
    lim = _limit(args)
    return {"count": len(out),
            "totalBalance": _money(sum(s["balance"] for s in out)),
            "invoices": out[:lim], "truncated": len(out) > lim}


async def tool_get_invoice(args):
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
        inv = await _one(db, models.Invoice, args.get("invoice_id"), "invoice")
    payments = [{k: p.get(k) for k in ("date", "amount", "method", "reference") if p.get(k) not in (None, "")}
                for p in (inv.payments or []) if isinstance(p, dict)]
    return {**_invoice_summary(inv, lk, _today()), "totals": _invoice_money(inv),
            "payments": payments, "sections": _sections(inv), "notes": inv.notes or "",
            "clientContact": lk.person(inv.client_contact_id),
            "quickbooksSyncStatus": inv.qb_sync_status,
            "recentActivity": _activity(inv.activity)}


def _position_out(pos, lk: _Lookups) -> dict:
    return {"positionId": pos.get("id"), "role": lk.role(pos), "serviceId": pos.get("serviceId"),
            "crewContactId": pos.get("crewId"), "crew": lk.person(pos.get("crewId")),
            "status": pos.get("status") or "open"}


def _flat_pay_out(fp) -> dict:
    """Money on a flat-rate position, as the Payouts tab reads it
    (components/domain-payouts.js LTP_payoutRows): the fee and bill as typed,
    the fee stamped at confirm, the "Mark complete" freeze and adjustments."""
    def num(x):
        try:
            return round(float(x), 2)
        except (TypeError, ValueError):
            return None
    out = {"fee": num(fp.get("fee")) or 0.0, "bill": num(fp.get("bill")) or 0.0}
    locked = fp.get("pay") if isinstance(fp.get("pay"), dict) else None
    if locked and num(locked.get("total")) is not None:
        out["lockedPay"] = num(locked.get("total"))
    adj = [a for a in (fp.get("adj") or []) if isinstance(a, dict)]
    adj_total = round(sum(num(a.get("amount")) or 0.0 for a in adj), 2)
    if adj:
        out["adjustmentsTotal"] = adj_total
    work = fp.get("work") if isinstance(fp.get("work"), dict) else None
    signed = work.get("pay") if work and isinstance(work.get("pay"), dict) else None
    out["markedComplete"] = bool(signed)
    if signed and num(signed.get("total")) is not None:
        out["payable"] = round(num(signed.get("total")) + adj_total, 2)
    return out


async def tool_get_crew_schedule(args):
    start = _parse_date(args.get("start_date"), "start_date") or _today()
    end = _parse_date(args.get("end_date"), "end_date") or (start + timedelta(days=14))
    if end < start:
        raise ToolError("end_date is before start_date.")
    if (end - start).days > MAX_SCHEDULE_DAYS:
        raise ToolError(f"Ask for {MAX_SCHEDULE_DAYS} days or fewer at a time.")
    crew_id = args.get("crew_contact_id")
    crew_id = int(crew_id) if crew_id not in (None, "") else None
    project_id = args.get("project_id")
    project_id = int(project_id) if project_id not in (None, "") else None
    open_only = bool(args.get("open_only"))

    async with readonly_session() as db:
        lk = await _Lookups.load(db)

    def keep(pos):
        if crew_id is not None and pos.get("crewId") != crew_id:
            return False
        if open_only and (pos.get("status") or "open") != "open":
            return False
        return True

    shifts, flat = [], []
    for p in lk.projects.values():
        if project_id is not None and p.id != project_id:
            continue
        for item in p.schedule or []:
            if not isinstance(item, dict):
                continue
            d = _parse_date_safe(item.get("date"))
            if d is None or d < start or d > end:
                continue
            positions = [_position_out(pos, lk) for pos in (item.get("positions") or [])
                         if isinstance(pos, dict) and keep(pos)]
            if (crew_id is not None or open_only) and not positions:
                continue
            shifts.append({"shiftId": item.get("id"), "date": item.get("date"),
                           **({"endDate": item["endDate"]} if item.get("endDate") and item.get("endDate") != item.get("date") else {}),
                           "time": item.get("time") or None,
                           "endTime": item.get("endTime") or None, "title": item.get("title") or "",
                           "projectId": p.id, "project": p.name, "projectStatus": p.status,
                           "venue": p.venue or None, "positions": positions})
        ps = _parse_date_safe(p.start_date)
        pe = _parse_date_safe(p.end_date) or ps
        if ps and pe and pe >= start and ps <= end:
            for fp in p.fixed_positions or []:
                if isinstance(fp, dict) and keep(fp):
                    flat.append({**_position_out(fp, lk), **_flat_pay_out(fp),
                                 "projectId": p.id, "project": p.name,
                                 "projectStart": p.start_date, "projectEnd": p.end_date,
                                 "scope": fp.get("note") or None})
    shifts.sort(key=lambda s: (s["date"], s["time"] or "", s["project"] or ""))
    return {"startDate": start.isoformat(), "endDate": end.isoformat(),
            "shiftCount": len(shifts), "shifts": shifts, "flatRatePositions": flat}


async def tool_list_crew_requests(args):
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
        rows = (await db.execute(
            select(models.CrewRequest).order_by(models.CrewRequest.id.desc())
        )).scalars().all()
    out = []
    for r in rows:
        if args.get("status") and r.status != args["status"]:
            continue
        if args.get("project_id") and r.project_id != int(args["project_id"]):
            continue
        if args.get("crew_contact_id") and r.contact_id != int(args["crew_contact_id"]):
            continue
        p = lk.projects.get(r.project_id)
        wanted = set(r.position_ids or [])
        shifts = []
        if p is not None:
            for item in p.schedule or []:
                if not isinstance(item, dict):
                    continue
                for pos in item.get("positions") or []:
                    if isinstance(pos, dict) and pos.get("id") in wanted:
                        shifts.append({"date": item.get("date"), "time": item.get("time") or None,
                                       "endTime": item.get("endTime") or None,
                                       "role": lk.role(pos), "positionStatus": pos.get("status")})
            for fp in p.fixed_positions or []:
                if isinstance(fp, dict) and fp.get("id") in wanted:
                    shifts.append({"date": None, "flatRate": True, "role": lk.role(fp),
                                   "positionStatus": fp.get("status"), **_flat_pay_out(fp)})
        crew = lk.person(r.contact_id)
        if not _matches(args.get("search"), crew, p.name if p else None):
            continue
        out.append({
            "id": r.id, "status": r.status, "directBook": bool(r.silent),
            "crewContactId": r.contact_id, "crew": crew,
            "projectId": r.project_id, "project": p.name if p else None,
            "sentAt": r.sent_at.isoformat() if r.sent_at else None,
            "respondedAt": r.responded_at.isoformat() if r.responded_at else None,
            "comment": r.comment or None, "shifts": shifts,
        })
    lim = _limit(args)
    return {"count": len(out), "requests": out[:lim], "truncated": len(out) > lim}


_CATALOG_KINDS = ("service", "product", "fee", "equipment")


async def tool_search_catalog(args):
    kinds = args.get("kinds") or list(_CATALOG_KINDS)
    if not isinstance(kinds, list) or any(k not in _CATALOG_KINDS for k in kinds):
        raise ToolError(f"kinds must be a list of: {', '.join(_CATALOG_KINDS)}.")
    q = args.get("search")
    company_id = args.get("company_id")
    company_id = int(company_id) if company_id not in (None, "") else None
    async with readonly_session() as db:
        services = await _all(db, models.Service) if "service" in kinds else []
        products = await _all(db, models.Product) if "product" in kinds else []
        fees = await _all(db, models.Fee) if "fee" in kinds else []
        equipment = await _all(db, models.Equipment) if "equipment" in kinds else []
        overrides = {}
        if company_id is not None and services:
            for r in await _all(db, models.ClientRate):
                if r.active is not False and r.client_type in (None, "company") and r.company_id == company_id:
                    overrides[r.service_id] = r.rates
    lim = _limit(args)
    out = {}
    if "service" in kinds:
        out["services"] = [{
            "id": r.id, "role": r.role, "description": r.description or "", "department": r.department or "",
            "dayRate": _money(r.day_rate), "halfDay": _money(r.half_day), "hourlyRate": _money(r.hourly_rate),
            "otRate": _money(r.ot_rate), "billedHourly": bool(r.hourly),
            **({"clientRates": overrides[r.id]} if r.id in overrides else {}),
        } for r in services if _matches(q, r.role, r.description, r.department)][:lim]
    if "product" in kinds:
        out["products"] = [{
            "id": r.id, "name": r.name, "category": r.category or "", "unit": r.unit or "",
            "unitPrice": _money(r.unit_price),
            "variants": [{"id": v.get("id"), "name": v.get("name") or v.get("label"), "price": v.get("price")}
                         for v in (r.variants or []) if isinstance(v, dict)],
        } for r in products if _matches(q, r.name, r.category)][:lim]
    if "fee" in kinds:
        out["fees"] = [{"id": r.id, "name": r.name, "category": r.category or "", "unit": r.unit or "",
                        "unitPrice": _money(r.unit_price)}
                       for r in fees if _matches(q, r.name, r.category)][:lim]
    if "equipment" in kinds:
        out["equipment"] = [{"id": r.id, "name": r.name, "category": r.category or "",
                             "subcategory": r.subcategory or "", "status": r.status, "rates": r.rates}
                            for r in equipment if _matches(q, r.name, r.category, r.subcategory, r.manufacturer, r.model)][:lim]
    return out


async def tool_find_people(args):
    kind = args.get("kind") or "any"
    if kind not in ("any", "company", "contact", "crew"):
        raise ToolError("kind must be any, company, contact or crew.")
    q = args.get("search")
    async with readonly_session() as db:
        lk = await _Lookups.load(db)
    lim = _limit(args)
    out = {}
    if kind in ("any", "company"):
        out["companies"] = [{"id": c.id, "name": c.name, "status": c.status, "isClient": bool(c.is_client),
                             "isVendor": bool(c.is_vendor), "city": c.city or None}
                            for c in lk.companies.values() if _matches(q, c.name, c.city)][:lim]
    people = [c for c in lk.contacts.values()
              if _matches(q, f"{c.first_name or ''} {c.last_name or ''}", c.email, c.role,
                          *[lk.company(i) for i in (c.company_ids or [])])]
    if kind in ("any", "contact"):
        out["contacts"] = [{"id": c.id, "name": lk.person(c.id), "email": c.email or None, "phone": c.phone or None,
                            "role": c.role or None, "companyIds": c.company_ids or [],
                            "companies": [lk.company(i) for i in (c.company_ids or []) if lk.company(i)],
                            "isCrew": bool(c.is_crew)}
                           for c in people if not c.is_crew or kind == "contact"][:lim]
    if kind in ("any", "crew"):
        out["crew"] = [{"id": c.id, "name": lk.person(c.id), "email": c.email or None, "phone": c.phone or None,
                        "status": c.crew_status or "active", "departments": c.crew_departments or [],
                        "roles": c.crew_roles or []}
                       for c in people if c.is_crew][:lim]
    return out


def _schema(props: dict, required: list[str] | None = None) -> dict:
    s = {"type": "object", "properties": props, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


_LIMIT = {"type": "integer", "minimum": 1, "maximum": MAX_LIMIT, "description": "Max rows (default 50)."}
_SEARCH = {"type": "string", "description": "Case-insensitive text match on names, client and reference."}
_DATE = {"type": "string", "description": "YYYY-MM-DD"}

TOOLS = {
    "list_projects": (tool_list_projects, {
        "title": "List projects",
        "description": "Jobs (events) newest first, with client, category, status, dates and venue. "
                       "Filter by status, date overlap or text.",
        "inputSchema": _schema({
            "status": {"type": "string", "enum": ["upcoming", "in-progress", "ended", "completed", "cancelled"]},
            "start_date": _DATE, "end_date": _DATE, "search": _SEARCH,
            "include_internal": {"type": "boolean", "description": "Include internal shifts (warehouse/prep days)."},
            "limit": _LIMIT,
        }),
    }),
    "list_quotes": (tool_list_quotes, {
        "title": "List quotes",
        "description": "Quotes newest first with reference, client, projects, status, sent/expiry dates and total.",
        "inputSchema": _schema({
            "status": {"type": "string", "enum": ["draft", "sent", "accepted", "declined", "converted"]},
            "project_id": {"type": "integer"}, "search": _SEARCH, "limit": _LIMIT,
        }),
    }),
    "get_quote": (tool_get_quote, {
        "title": "Get a quote",
        "description": "One quote in full: totals breakdown, line items by section, notes and recent activity.",
        "inputSchema": _schema({"quote_id": {"type": "integer"}}, ["quote_id"]),
    }),
    "list_invoices": (tool_list_invoices, {
        "title": "List invoices",
        "description": "Invoices newest first with total, paid, balance, due date, overdue flag and the "
                       "QuickBooks balance when synced. Use unpaid_only or overdue_only for receivables.",
        "inputSchema": _schema({
            "status": {"type": "string", "enum": ["draft", "sent", "partial", "paid", "overdue"]},
            "unpaid_only": {"type": "boolean"}, "overdue_only": {"type": "boolean"},
            "project_id": {"type": "integer"}, "search": _SEARCH, "limit": _LIMIT,
        }),
    }),
    "get_invoice": (tool_get_invoice, {
        "title": "Get an invoice",
        "description": "One invoice in full: totals, payments received, line items, notes and recent activity.",
        "inputSchema": _schema({"invoice_id": {"type": "integer"}}, ["invoice_id"]),
    }),
    "get_crew_schedule": (tool_get_crew_schedule, {
        "title": "Crew schedule",
        "description": "Shifts between two dates (default today plus 14 days, at most 120 days) with each "
                       "position's role, assigned crew and status (open, requested, accepted, declined, "
                       "confirmed, cancelled), plus flat-rate positions on projects in the range with their "
                       "fee (what we pay), bill (what the client pays), the fee locked at confirm, "
                       "whether Payouts marked them complete and the payable amount.",
        "inputSchema": _schema({
            "start_date": _DATE, "end_date": _DATE, "project_id": {"type": "integer"},
            "crew_contact_id": {"type": "integer", "description": "Only this crew member's positions."},
            "open_only": {"type": "boolean", "description": "Only positions nobody is booked into yet."},
        }),
    }),
    "list_crew_requests": (tool_list_crew_requests, {
        "title": "List crew requests",
        "description": "Requests sent to crew to accept or decline shifts, newest first: crew member, project, "
                       "status (pending, accepted, declined, withdrawn), whether it was booked directly, "
                       "when it was sent and answered, their comment, and the shifts it covers.",
        "inputSchema": _schema({
            "status": {"type": "string", "enum": ["pending", "accepted", "declined", "withdrawn"]},
            "project_id": {"type": "integer"}, "crew_contact_id": {"type": "integer"},
            "search": _SEARCH, "limit": _LIMIT,
        }),
    }),
    "search_catalog": (tool_search_catalog, {
        "title": "Search the price catalog",
        "description": "Services (labor roles and their day, half-day, hourly and OT rates), products, fees and "
                       "rental equipment, with the ids the quote and invoice edit tools take. company_id adds "
                       "that client's negotiated service rates where they have any.",
        "inputSchema": _schema({
            "search": {"type": "string", "description": "Case-insensitive match on name, role, category."},
            "kinds": {"type": "array", "items": {"type": "string", "enum": list(_CATALOG_KINDS)}},
            "company_id": {"type": "integer"}, "limit": _LIMIT,
        }),
    }),
    "find_people": (tool_find_people, {
        "title": "Find companies, contacts and crew",
        "description": "Companies, client contacts and crew members matching a name, email, role or company, "
                       "with their ids.",
        "inputSchema": _schema({
            "search": {"type": "string"},
            "kind": {"type": "string", "enum": ["any", "company", "contact", "crew"]}, "limit": _LIMIT,
        }),
    }),
}

_READ_ONLY_ANNOTATIONS = {"readOnlyHint": True, "destructiveHint": False,
                          "idempotentHint": True, "openWorldHint": False}


_EDIT_ANNOTATIONS = {"readOnlyHint": False, "destructiveHint": False,
                     "idempotentHint": False, "openWorldHint": False}


def tools_list() -> list[dict]:
    reads = [{"name": name, **meta, "annotations": {"title": meta["title"], **_READ_ONLY_ANNOTATIONS}}
             for name, (_, meta) in TOOLS.items()]
    # A tool that reaches someone outside the app (a crew email) says so.
    edits = [{"name": name, **meta, "annotations": {"title": meta["title"], **_EDIT_ANNOTATIONS,
                                                    **({"openWorldHint": True} if name in mcp_writes.EMAILING_TOOLS else {})}}
             for name, (_, meta) in mcp_writes.WRITE_TOOLS.items()]
    return reads + edits


EDITS_OFF = ("Edits are switched off for this connection. An admin can turn on \"Allow edits\" in LTPApp "
             "under Settings → Claude Connector; nothing was changed.")


# ── JSON-RPC over HTTP ─────────────────────────────────────────────────────

mcp_router = APIRouter(tags=["mcp"])


def _rpc_result(msg_id, result) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": msg_id, "result": result})


def _rpc_error(msg_id, code: int, message: str, status: int = 200) -> JSONResponse:
    return JSONResponse({"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}},
                        status_code=status)


def _unauthorized(request: Request, had_token: bool) -> JSONResponse:
    challenge = f'Bearer resource_metadata="{mcp_auth.resource_metadata_url(request)}"'
    if had_token:
        challenge += ', error="invalid_token"'
    return JSONResponse({"error": "invalid_token" if had_token else "unauthorized"},
                        status_code=401, headers={"WWW-Authenticate": challenge})


@mcp_router.get("/mcp")
@mcp_router.delete("/mcp")
async def mcp_no_stream():
    if not mcp_auth.enabled():
        return Response(status_code=404)
    return Response(status_code=405, headers={"Allow": "POST"})


@mcp_router.post("/mcp")
async def mcp_post(request: Request):
    if not mcp_auth.enabled():
        return Response(status_code=404)

    authz = request.headers.get("authorization", "")
    raw = authz[7:].strip() if authz.lower().startswith("bearer ") else ""
    async with async_session() as db:
        ident = await mcp_auth.authenticate_bearer(db, raw)
        await db.commit()  # persists the throttled last_used_at, nothing else
    if ident is None:
        return _unauthorized(request, bool(raw))

    try:
        msg = json.loads(await request.body())
    except (ValueError, UnicodeDecodeError):
        return _rpc_error(None, -32700, "Parse error", status=400)
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return _rpc_error(msg.get("id") if isinstance(msg, dict) else None, -32600, "Invalid Request", status=400)

    method = msg["method"]
    msg_id = msg.get("id")
    params = msg.get("params") or {}
    if "id" not in msg:  # a notification (e.g. notifications/initialized)
        return Response(status_code=202)

    if method == "initialize":
        asked = params.get("protocolVersion") if isinstance(params, dict) else None
        version = asked if asked in SUPPORTED_PROTOCOL_VERSIONS else SUPPORTED_PROTOCOL_VERSIONS[0]
        return _rpc_result(msg_id, {"protocolVersion": version,
                                    "capabilities": {"tools": {"listChanged": False}},
                                    "serverInfo": SERVER_INFO, "instructions": INSTRUCTIONS})
    if method == "ping":
        return _rpc_result(msg_id, {})
    if method == "tools/list":
        return _rpc_result(msg_id, {"tools": tools_list()})
    if method == "tools/call":
        if not isinstance(params, dict):
            return _rpc_error(msg_id, -32602, "Invalid params")
        name = params.get("name")
        entry = TOOLS.get(name)
        write = mcp_writes.WRITE_TOOLS.get(name)
        if entry is None and write is None:
            return _rpc_error(msg_id, -32602, f"Unknown tool: {name}")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return _rpc_error(msg_id, -32602, "arguments must be an object")
        try:
            if write is not None:
                grant, user = ident
                if not getattr(grant, "allow_writes", False):
                    raise ToolError(EDITS_OFF)
                result = await write[0](args, grant, user)
            else:
                result = await entry[0](args)
        except mcp_writes.WriteError as e:
            return _rpc_result(msg_id, {"content": [{"type": "text", "text": str(e)}], "isError": True})
        except ToolError as e:
            return _rpc_result(msg_id, {"content": [{"type": "text", "text": str(e)}], "isError": True})
        except (TypeError, ValueError) as e:
            return _rpc_result(msg_id, {"content": [{"type": "text", "text": f"Bad arguments: {e}"}],
                                        "isError": True})
        payload = json.loads(json.dumps(result, default=str))
        return _rpc_result(msg_id, {"content": [{"type": "text", "text": json.dumps(payload)}],
                                    "structuredContent": payload, "isError": False})
    return _rpc_error(msg_id, -32601, f"Method not found: {method}")
