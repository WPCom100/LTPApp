"""Edit tools for the Claude connector (POST /mcp, see backend/mcp_server.py).

Every edit goes through the app's own flow, never around it
-------------------------------------------------------------
1. The record is BUILT by the app's own code. Quote and invoice lines, the
   schedule change log, labor documents, invoices drawn from a quote, the pay
   lock on a direct booking and the CRM forms' checks all come from the same
   JavaScript the screens run (components/domain-*.js), executed under Node by
   backend/flows/runner.js. Nothing here re-implements a pricing or billing
   rule.
2. The record is SAVED through the app's own HTTP routes, in-process, signed
   in as the admin who connected Claude: POST/PUT /api/<table>,
   POST /api/crew-requests/send and /withdraw. So every server guard applies
   exactly as it does to the browser: field validation, foreign keys, the
   If-Match freshness check, the crew-integrity guards, the paid-day 409 (the
   override header is never sent), rental-booking reconciliation, live sync to
   open windows, and server-stamped activity attribution.
3. Almost nothing is sent. No tool emails a quote or invoice, pushes to
   QuickBooks, deletes anything or cancels a booking that carries pay. A crew
   booking made here is a direct book (`silent`), which by design emails no one.
   Four tools have the app email a crew member its own message (same template,
   composed server-side, no text from here), each as the Labor screen does it:
   - confirm_crew, Confirm on an accepted crew request: like "Confirm & Notify"
     the crewConfirmed email through POST /api/crew-requests/notify.
     notify=false is "Confirm Quietly".
   - send_crew_requests, Send Crew Requests: POST /api/crew-requests/send, the
     crewRequest email with the Accept / Decline link.
   - send_crew_portal_invite, the crew form's Send invitation:
     POST /api/crew-portal/accounts/{id}/invite.
   - send_schedule_change, the notify tray's Notify for a moved shift: the
     crewScheduleChanged email through POST /api/crew-requests/notify, with
     the shift snapshot (new times plus the previous ones) the tray sends.
   Request tokens and portal sign-up links are never returned.

Gates
-----
- The connection's "Allow edits" switch (mcp_grants.allow_writes, Settings →
  Claude Connector) is off by default; every edit tool refuses until it's on.
- Quotes and invoices are changed only while they are drafts. The one
  exception is add_quote_note: a note line (a PO number, say) at the top of a
  sent, accepted or converted quote, with totals, status and prices untouched.
- Every tool takes `dry_run`, which builds the change and reports it without
  saving anything.
- New history entries carry "(via Claude)" and `via: "claude"`; the server
  stamps the user as it does for any save.
"""
from __future__ import annotations

import json
import secrets
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone

import httpx
from sqlalchemy import delete, select

from backend import doc_numbers, flows, models
from backend.auth_deps import SESSION_COOKIE_NAME, hash_session_token
from backend.database import async_session
from backend.pdf_generator import _calc_totals, doc_ref


class WriteError(Exception):
    """A refusal worded for the person; reported as a tool error."""


VIA = " (via Claude)"
_SESSION_TTL = timedelta(minutes=10)
_INTERNAL_BASE = "http://ltp-internal"


# ── The app, called in-process as the signed-in admin ───────────────────────

def _err_text(resp: httpx.Response) -> str:
    try:
        body = resp.json()
    except ValueError:
        return f"the app answered {resp.status_code}"
    d = body.get("detail", body) if isinstance(body, dict) else body
    if isinstance(d, dict):
        if d.get("code") == "paid_day_conflict":
            days = ", ".join(f"{h.get('name')} on {h.get('date')}" for h in (d.get("days") or [])[:8])
            return (f"{d.get('message')} ({days}). Days already paid in QuickBooks can only be "
                    "changed in the app.")
        msg = d.get("message") or d.get("reason") or ""
        if d.get("field"):
            msg = f"{d['field']}: {msg}" if msg else d["field"]
        return msg or json.dumps(d)[:300]
    if resp.status_code == 409 and isinstance(d, str) and "changed" in d.lower():
        return "That record changed in the app while this was being built. Nothing was saved; try again."
    return str(d)[:300]


class _App:
    def __init__(self, client: httpx.AsyncClient):
        self._c = client

    def _ok(self, resp: httpx.Response):
        if resp.status_code >= 400:
            if resp.status_code == 409 and resp.request.method == "PUT" and "if-match" in resp.request.headers:
                try:
                    detail = resp.json().get("detail")
                except ValueError:
                    detail = None
                if not (isinstance(detail, dict) and detail.get("code") == "paid_day_conflict"):
                    raise WriteError("That record changed in the app while this was being built. "
                                     "Nothing was saved; try again.")
            raise WriteError(_err_text(resp))
        return resp.json() if resp.content else None

    async def get(self, path: str):
        return self._ok(await self._c.get(path))

    async def post(self, path: str, body: dict):
        return self._ok(await self._c.post(path, json=body))

    async def put(self, path: str, body: dict, rev: str | None):
        headers = {"If-Match": rev} if rev else {}
        return self._ok(await self._c.put(path, json=body, headers=headers))


@asynccontextmanager
async def app_as(user: models.User):
    """An HTTP client into this same app, signed in as `user` through a
    short-lived session row that is deleted afterwards. No Origin header is
    sent, which is how the CSRF middleware recognises a non-browser caller."""
    token = secrets.token_urlsafe(48)
    sid = hash_session_token(token)
    now = datetime.now(timezone.utc)
    async with async_session() as db:
        db.add(models.Session(id=sid, user_id=user.id, expires_at=now + _SESSION_TTL, last_used_at=now))
        await db.commit()
    from backend.main import app  # imported here: main imports the MCP router
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=_INTERNAL_BASE,
                                     headers={"Cookie": f"{SESSION_COOKIE_NAME}={token}"},
                                     timeout=60) as client:
            yield _App(client)
    finally:
        async with async_session() as db:
            await db.execute(delete(models.Session).where(models.Session.id == sid))
            await db.commit()


# ── Small helpers ───────────────────────────────────────────────────────────

def _int(args, key, required=False):
    v = args.get(key)
    if v in (None, ""):
        if required:
            raise WriteError(f"{key} is required.")
        return None
    if isinstance(v, bool):
        raise WriteError(f"{key} must be a whole number.")
    try:
        return int(v)
    except (TypeError, ValueError):
        raise WriteError(f"{key} must be a whole number.")


def _str(args, key, required=False, max_len=4000):
    v = args.get(key)
    if v is None:
        if required:
            raise WriteError(f"{key} is required.")
        return None
    v = str(v)
    if required and not v.strip():
        raise WriteError(f"{key} is required.")
    if len(v) > max_len:
        raise WriteError(f"{key} is too long.")
    return v


def _date(args, key, required=False):
    v = args.get(key)
    if v in (None, ""):
        if required:
            raise WriteError(f"{key} is required (YYYY-MM-DD).")
        return None
    try:
        return date.fromisoformat(str(v)).isoformat()
    except ValueError:
        raise WriteError(f"{key} must be a date like 2026-12-18.")


def _ids(args, key):
    v = args.get(key)
    if v in (None, ""):
        return None
    if not isinstance(v, list):
        raise WriteError(f"{key} must be a list of ids.")
    out = []
    for x in v:
        if isinstance(x, bool) or not isinstance(x, int):
            raise WriteError(f"{key} must be a list of whole numbers.")
        out.append(x)
    return out


def _by_id(rows, rid, what):
    for r in rows or []:
        if r.get("id") == rid:
            return r
    raise WriteError(f"No {what} with id {rid}.")


def _next_number(docs, kind: str, invoice_date: str | None = None) -> str:
    """The number the server will give the next quote or invoice, for previews
    and history entries; the stored one is assigned on save."""
    return doc_numbers.next_number((d.get("docNumber") for d in docs), doc_numbers.year_for(kind, invoice_date))


def _next_id(rows) -> int:
    return max([r["id"] for r in rows or [] if isinstance(r.get("id"), int)] + [0]) + 1


def _mark_new(before, after):
    """Tag the history entries this edit added: "(via Claude)" on the message
    and via: "claude". Entries already there are left as they were."""
    seen = {e.get("id") for e in (before or []) if isinstance(e, dict)}
    for e in after or []:
        if isinstance(e, dict) and e.get("id") not in seen:
            e["via"] = "claude"
            msg = e.get("message") or ""
            if not msg.endswith(VIA):
                e["message"] = msg + VIA


def _person(c) -> str:
    return f"{c.get('firstName') or ''} {c.get('lastName') or ''}".strip()


def _money(x) -> float:
    return round(float(x or 0), 2)


def _doc_out(doc: dict, kind: str) -> dict:
    """What a quote or invoice edit reports back: reference, status, totals,
    and every section and line WITH its id, so a later edit can name one."""
    t = _calc_totals(doc)
    sections = []
    for sec in doc.get("sections") or []:
        if not isinstance(sec, dict):
            continue
        lines = []
        for it in sec.get("items") or []:
            if not isinstance(it, dict):
                continue
            if it.get("type") == "note":
                lines.append({"lineId": it.get("id"), "type": "note", "text": it.get("text") or ""})
                continue
            unit = it.get("unitPrice") or 0
            eff = it.get("adjustedPrice") if it.get("adjustedPrice") is not None else unit
            lines.append({"lineId": it.get("id"), "type": it.get("type"), "name": it.get("name") or it.get("rentalLabel") or "",
                          "qty": it.get("qty") or 0, "price": _money(eff), "lineTotal": _money(eff * (it.get("qty") or 0)),
                          **({"rateType": it["rateType"]} if it.get("rateType") else {}),
                          **({"fromQuote": True} if it.get("sourceItemId") else {})})
        sections.append({"sectionId": sec.get("id"), "label": sec.get("label") or "", "lines": lines})
    try:
        ref = doc_ref(kind, doc)
    except Exception:  # noqa: BLE001 — the reference is a convenience
        ref = None
    return {f"{kind}Id": doc.get("id"), "reference": ref, "status": doc.get("status"),
            "subtotal": _money(t["subtotal"]), "discount": _money(t["adjusted"] - t["preTax"]),
            "totalBeforeTax": _money(t["preTax"]), "sections": sections}


class _Ctx:
    """One edit's view of the app: the signed-in client, the settings-derived
    globals the screens run with, and the lists it loads on demand."""

    def __init__(self, app: _App, user: models.User):
        self.app, self.user = app, user
        self._cache: dict = {}
        self._globals = None

    async def list(self, table: str):
        if table not in self._cache:
            self._cache[table] = await self.app.get(f"/api/{table}") or []
        return self._cache[table]

    async def catalogs(self, *kinds):
        names = {"services": "services", "clientRates": "client-rates", "products": "products",
                 "fees": "fees", "equipment": "equipment", "contacts": "contacts"}
        return {k: await self.list(names[k]) for k in kinds}

    async def settings(self):
        if "settings" not in self._cache:
            self._cache["settings"] = await self.app.get("/api/settings") or {}
        return self._cache["settings"]

    async def globals(self):
        if self._globals is None:
            st = await self.settings()
            self._globals = {
                "user": self.user.name or self.user.email or "User", "userId": self.user.id,
                "companyName": st.get("companyName"), "defaultPaymentTerms": st.get("defaultPaymentTerms"),
                "defaultQuoteValidity": st.get("defaultQuoteValidity"),
                "defaultQuoteNotes": st.get("defaultQuoteNotes"), "defaultInvoiceNotes": st.get("defaultInvoiceNotes"),
            }
        return self._globals

    async def run(self, op: str, payload: dict):
        try:
            return await flows.run(op, payload, await self.globals())
        except flows.FlowError as e:
            raise WriteError(str(e))
        except flows.FlowCrash as e:
            raise WriteError(f"The app's {op.replace('_', ' ')} step failed on the server: {e}")


async def _with_app(user, fn):
    async with app_as(user) as app:
        return await fn(_Ctx(app, user))


def _dry(args) -> bool:
    return bool(args.get("dry_run"))


def _saved(dry: bool) -> dict:
    return {"dryRun": True, "saved": False, "note": "Nothing was saved."} if dry else {"saved": True}


# ── Companies, clients, crew ────────────────────────────────────────────────

async def tool_create_company(args, grant, user):
    rec = {"name": _str(args, "name", True, 255), "isClient": args.get("is_client", True),
           "isVendor": args.get("is_vendor", False), "status": args.get("status") or "prospect",
           "address": _str(args, "address") or "", "city": _str(args, "city", max_len=100) or "",
           "state": _str(args, "state", max_len=50) or "", "zip": _str(args, "zip", max_len=20) or "",
           "taxable": bool(args.get("taxable", False)),
           "taxExemptionReason": _str(args, "tax_exemption_reason") or "",
           "website": _str(args, "website", max_len=255) or "", "notes": _str(args, "notes") or ""}
    dry = _dry(args)

    async def go(ctx: _Ctx):
        out = await ctx.run("crm_check", {"kind": "company", "record": rec})
        record = out["record"]
        companies = await ctx.list("companies")
        same = [c for c in companies if (c.get("name") or "").strip().lower() == record["name"].lower()]
        if same and not args.get("allow_duplicate"):
            raise WriteError(f"A company named {same[0]['name']} already exists (id {same[0]['id']}). "
                             "Nothing was saved. Use that one, or ask again with allow_duplicate.")
        record["id"] = _next_id(companies)
        if not dry:
            row = await ctx.app.post("/api/companies", record)
            record = row
        return {**_saved(dry), "companyId": record.get("id"), "name": record["name"], "status": record.get("status"),
                "isClient": record.get("isClient"), "isVendor": record.get("isVendor")}

    return await _with_app(user, go)


async def tool_create_contact(args, grant, user):
    rec = {"firstName": _str(args, "first_name", True, 100), "lastName": _str(args, "last_name", True, 100),
           "email": _str(args, "email", True, 255), "phone": _str(args, "phone", True, 50),
           "role": _str(args, "role", True, 100), "companyIds": _ids(args, "company_ids") or [],
           "address": _str(args, "address") or "", "city": _str(args, "city", max_len=100) or "",
           "state": _str(args, "state", max_len=50) or "", "zip": _str(args, "zip", max_len=20) or ""}
    dry = _dry(args)

    async def go(ctx: _Ctx):
        companies = await ctx.list("companies")
        for cid in rec["companyIds"]:
            _by_id(companies, cid, "company")
        contacts = await ctx.list("contacts")
        out = await ctx.run("crm_check", {"kind": "contact", "record": rec, "contacts": contacts})
        if out["similar"] and not args.get("allow_duplicate"):
            names = "; ".join(f"{s['name']} (id {s['id']}{', ' + s['email'] if s.get('email') else ''})" for s in out["similar"])
            raise WriteError(f"A similar contact already exists: {names}. Nothing was saved. "
                             "Use that one, or ask again with allow_duplicate.")
        record = dict(out["record"], id=_next_id(contacts))
        if not dry:
            record = await ctx.app.post("/api/contacts", record)
        return {**_saved(dry), "contactId": record.get("id"), "name": _person(record), "email": record.get("email"),
                "phone": record.get("phone"), "role": record.get("role"), "companyIds": record.get("companyIds") or []}

    return await _with_app(user, go)


_DEFAULT_DEPARTMENTS = ["Lighting", "Audio", "Video", "Stage", "Rigging", "Production"]


def _min_day_cost(args) -> float:
    v = args.get("min_day_cost", 0)
    if isinstance(v, bool):
        raise WriteError("min_day_cost must be a number.")
    try:
        v = float(v or 0)
    except (TypeError, ValueError):
        raise WriteError("min_day_cost must be a number.")
    if v < 0:
        raise WriteError("min_day_cost can't be negative.")
    return v


async def _check_departments(ctx, departments):
    allowed = (await ctx.settings()).get("crewDepartmentOptions") or _DEFAULT_DEPARTMENTS
    if [d for d in departments or [] if d not in allowed]:
        raise WriteError(f"Departments must be from: {', '.join(allowed)}.")


async def tool_create_crew(args, grant, user):
    min_cost = _min_day_cost(args)
    rec = {"firstName": _str(args, "first_name", True, 100), "lastName": _str(args, "last_name", True, 100),
           "email": _str(args, "email", max_len=255) or "", "phone": _str(args, "phone", max_len=50) or "",
           "role": _str(args, "role", max_len=100) or "",
           "crewDepartments": list(args.get("departments") or []), "crewRoles": list(args.get("roles") or []),
           "crewNotes": _str(args, "notes") or "", "minDayCost": min_cost}
    dry = _dry(args)

    async def go(ctx: _Ctx):
        await _check_departments(ctx, rec["crewDepartments"])
        contacts = await ctx.list("contacts")
        out = await ctx.run("crm_check", {"kind": "crew", "record": rec, "contacts": contacts})
        if out["similar"] and not args.get("allow_duplicate"):
            names = "; ".join(f"{s['name']} (id {s['id']}{', crew' if s.get('isCrew') else ', not crew'})" for s in out["similar"])
            raise WriteError(f"Someone similar is already in the app: {names}. Nothing was saved. "
                             "Ask again with allow_duplicate if this is a different person.")
        record = dict(out["record"], id=_next_id(contacts))
        if not dry:
            record = await ctx.app.post("/api/contacts", record)
        return {**_saved(dry), "contactId": record.get("id"), "name": _person(record),
                "crewStatus": record.get("crewStatus"), "departments": record.get("crewDepartments") or [],
                "roles": record.get("crewRoles") or [],
                "note": "No crew portal invitation was sent; send one with send_crew_portal_invite if they need one."}

    return await _with_app(user, go)


# The crew form's fields (labor.js, Edit Crew Member), by tool argument.
_CREW_TEXT = {"first_name": ("firstName", 100), "last_name": ("lastName", 100), "email": ("email", 255),
              "phone": ("phone", 50), "role": ("role", 100), "notes": ("crewNotes", 4000)}
_CREW_LISTS = {"departments": "crewDepartments", "roles": "crewRoles"}
_LIVE_POSITION = ("requested", "accepted", "confirmed")


def _crew_patch(args) -> dict:
    out = {}
    for a, (k, n) in _CREW_TEXT.items():
        if args.get(a) is not None:
            v = _str(args, a, max_len=n)
            out[k] = v if a == "notes" else v.strip()
    for a, k in _CREW_LISTS.items():
        if args.get(a) is None:
            continue
        v = args[a]
        if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
            raise WriteError(f"{a} must be a list of names.")
        seen = []
        for x in (x.strip() for x in v):
            if x and x not in seen:
                seen.append(x)
        out[k] = seen
    if args.get("min_day_cost") is not None:
        out["minDayCost"] = _min_day_cost(args)
    if args.get("status") is not None:
        if args["status"] not in ("active", "inactive"):
            raise WriteError("status must be active or inactive.")
        out["crewStatus"] = args["status"]
    return out


def _crew_out(c: dict) -> dict:
    return {"crewId": c.get("id"), "name": _person(c), "email": c.get("email") or None,
            "phone": c.get("phone") or None, "role": c.get("role") or None,
            "status": c.get("crewStatus") or "active", "departments": c.get("crewDepartments") or [],
            "roles": c.get("crewRoles") or [], "notes": c.get("crewNotes") or "",
            "minDayCost": _money(c.get("minDayCost"))}


def _live_positions(projects, crew_id) -> list[dict]:
    """The positions the crew member still holds as requested, accepted or
    confirmed, counted as the Crew tab counts them before it deactivates
    someone (labor.js aggregatePositions: dated shifts and flat-rate)."""
    out = []
    for p in projects or []:
        rows = [(s, pos) for s in p.get("schedule") or [] if s.get("date") for pos in s.get("positions") or []]
        rows += [(None, pos) for pos in p.get("fixedPositions") or [] if pos]
        for s, pos in rows:
            if pos.get("crewId") == crew_id and pos.get("status") in _LIVE_POSITION:
                out.append({"projectId": p.get("id"), "project": p.get("name"), "positionId": pos.get("id"),
                            "date": (s or {}).get("date") or None, "status": pos.get("status")})
    return out


async def tool_update_crew(args, grant, user):
    """The Crew tab's Edit Crew Member: change only the fields given, with the
    form's checks (name required, email and phone valid, phone tidied, known
    departments), saved by PUT /api/contacts/{id} like the form's Save. Setting
    someone inactive who still holds live positions needs confirm_deactivate,
    as the form's "Deactivate Anyway" does; their assignments stay."""
    cid = _int(args, "crew_id", True)
    patch = _crew_patch(args)
    if not patch:
        raise WriteError("Nothing to change: give at least one field.")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        crew = _by_id(await ctx.list("contacts"), cid, "crew member")
        if not crew.get("isCrew"):
            raise WriteError(f"{_person(crew)} isn't on the crew roster.")
        cur = await ctx.app.get(f"/api/contacts/{cid}")
        if "crewDepartments" in patch:
            await _check_departments(ctx, patch["crewDepartments"])
        # The form's checks, on the name it would save and the fields changed
        # here (an untouched email or phone already on file isn't re-judged).
        check = {"firstName": patch.get("firstName", cur.get("firstName") or ""),
                 "lastName": patch.get("lastName", cur.get("lastName") or "")}
        check.update({k: patch[k] for k in ("email", "phone") if k in patch})
        out = await ctx.run("crm_check", {"kind": "crew", "record": check, "contacts": []})
        if "phone" in patch:
            patch["phone"] = out["record"]["phone"]
        changed = {k: {"from": cur.get(k), "to": v} for k, v in patch.items() if cur.get(k) != v}
        res = {}
        if changed.get("crewStatus", {}).get("to") == "inactive":
            live = _live_positions(await ctx.list("projects"), cid)
            if live and not args.get("confirm_deactivate"):
                if not dry:
                    raise WriteError(f"{_person(cur)} still holds {len(live)} requested, accepted or confirmed "
                                     "position(s). Setting them inactive won't remove those assignments. Nothing was "
                                     "saved; ask again with confirm_deactivate to deactivate anyway.")
            if live:
                res["livePositions"] = live
                res["livePositionsNote"] = "Deactivating doesn't remove these assignments; address them in Labor."
        merged = {**{k: v for k, v in cur.items() if k != "_rev"}, **patch}
        if not dry and changed:
            merged = await ctx.app.put(f"/api/contacts/{cid}", merged, cur.get("_rev"))
        res = {**_saved(dry), **_crew_out(merged), "changed": changed, **res}
        if not changed:
            res.update(saved=False, note="Those values were already set; nothing changed.")
        return res

    return await _with_app(user, go)


# ── Projects ────────────────────────────────────────────────────────────────

_PROJECT_FIELDS = {"name": "name", "company_id": "companyId", "category": "category", "status": "status",
                   "start_date": "startDate", "end_date": "endDate", "venue": "venue", "site_address": "siteAddress",
                   "site_use_company_address": "siteUseCompanyAddress", "site_instructions": "siteInstructions",
                   "contact_ids": "contactIds"}


def _project_patch(args) -> dict:
    out = {}
    for a, k in _PROJECT_FIELDS.items():
        if a not in args or args[a] is None:
            continue
        if a in ("start_date", "end_date"):
            out[k] = _date(args, a)
        elif a == "company_id":
            out[k] = _int(args, a)
        elif a == "contact_ids":
            out[k] = _ids(args, a) or []
        elif a == "site_use_company_address":
            out[k] = bool(args[a])
        else:
            out[k] = _str(args, a, max_len=4000)
    if "budget" in args and args["budget"] is not None:
        b = args["budget"]
        if not isinstance(b, dict):
            raise WriteError("budget must be an object with lighting, labor, rentals and misc.")
        out["budget"] = {k: float(b.get(k) or 0) for k in ("lighting", "labor", "rentals", "misc")}
    return out


async def _check_project_refs(ctx, rec):
    if rec.get("companyId") is not None:
        _by_id(await ctx.list("companies"), rec["companyId"], "company")
    for cid in rec.get("contactIds") or []:
        _by_id(await ctx.list("contacts"), cid, "contact")


def _project_out(p: dict) -> dict:
    return {"projectId": p.get("id"), "name": p.get("name"), "companyId": p.get("companyId"),
            "category": p.get("category"), "status": p.get("status"), "startDate": p.get("startDate"),
            "endDate": p.get("endDate"), "venue": p.get("venue") or None}


async def tool_create_project(args, grant, user):
    patch = _project_patch(args)
    patch.pop("status", None)  # a new project starts upcoming, as the form does
    if "startDate" not in patch:
        raise WriteError("start_date is required (YYYY-MM-DD).")
    patch.setdefault("endDate", patch["startDate"])
    rec = {"name": "", "companyId": None, "category": "Rental", "status": "upcoming", "venue": "", "siteAddress": "",
           "siteUseCompanyAddress": False, "siteInstructions": "", "contactIds": [],
           "budget": {"lighting": 0, "labor": 0, "rentals": 0, "misc": 0}, **patch}
    rec["name"] = (rec.get("name") or "").strip()
    dry = _dry(args)

    async def go(ctx: _Ctx):
        await _check_project_refs(ctx, rec)
        await ctx.run("crm_check", {"kind": "project", "initial": None, "record": rec})
        projects = await ctx.list("projects")
        record = {"id": _next_id(projects), "notes": [], "meetings": [], **rec, "schedule": []}
        if not dry:
            record = await ctx.app.post("/api/projects", record)
        return {**_saved(dry), **_project_out(record)}

    return await _with_app(user, go)


async def tool_update_project(args, grant, user):
    pid = _int(args, "project_id", True)
    patch = _project_patch(args)
    if not patch:
        raise WriteError("Nothing to change: give at least one field.")
    if "status" in patch and patch["status"] not in ("upcoming", "in-progress", "ended", "completed"):
        raise WriteError("status must be upcoming, in-progress, ended or completed.")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        cur = await ctx.app.get(f"/api/projects/{pid}")
        merged = {**cur, **patch}
        merged["name"] = (merged.get("name") or "").strip()
        await _check_project_refs(ctx, {k: patch.get(k) for k in ("companyId", "contactIds") if k in patch})
        out = await ctx.run("crm_check", {"kind": "project", "initial": cur, "record": merged,
                                          "quotes": await ctx.list("quotes")})
        changed = {k: {"from": cur.get(k), "to": v} for k, v in patch.items() if cur.get(k) != v}
        if not dry and changed:
            body = {k: v for k, v in merged.items() if k != "_rev"}
            merged = await ctx.app.put(f"/api/projects/{pid}", body, cur.get("_rev"))
        res = {**_saved(dry), **_project_out(merged), "changed": changed}
        if not changed:
            res.update(saved=False, note="Those values were already set; nothing changed.")
        if out.get("drift"):
            res["quotesPricedOnOldDates"] = out["drift"]
        return res

    return await _with_app(user, go)


# ── Schedule ────────────────────────────────────────────────────────────────

async def _crew_requests_for(project_id: int) -> list[dict]:
    """The project's crew requests, read straight from the table (the list
    route heals stale requests on read, which a read here shouldn't do)."""
    async with async_session() as db:
        rows = (await db.execute(select(models.CrewRequest).where(models.CrewRequest.project_id == project_id))).scalars().all()
        return [{"id": r.id, "projectId": r.project_id, "contactId": r.contact_id, "positionIds": r.position_ids or [],
                 "status": r.status, "silent": bool(r.silent),
                 "sentAt": r.sent_at.isoformat() if r.sent_at else None,
                 "respondedAt": r.responded_at.isoformat() if r.responded_at else None} for r in rows]


_EDIT_OPS = ("add_shift", "update_shift", "add_positions", "assign", "release", "add_flat_rate")


def _amount(args, key) -> float:
    """A flat-rate fee or bill: dollars, 0 or more, 0 when not given."""
    v = args.get(key)
    if v is None or v == "":
        return 0
    if isinstance(v, bool) or not isinstance(v, (int, float)) or v < 0 or v != v:
        raise WriteError(f"{key} must be an amount in dollars, 0 or more.")
    return round(float(v), 2)


def _schedule_edits(raw) -> list[dict]:
    if not isinstance(raw, list) or not raw:
        raise WriteError("edits must be a non-empty list.")
    if len(raw) > 50:
        raise WriteError("Send 50 edits or fewer at a time.")
    out = []
    for e in raw:
        if not isinstance(e, dict) or e.get("op") not in _EDIT_OPS:
            raise WriteError(f"Each edit needs op: one of {', '.join(_EDIT_OPS)}.")
        op = e["op"]
        if op == "add_shift":
            out.append({"op": op, "title": _str(e, "title", max_len=255) or "", "date": _date(e, "date", True),
                        "endDate": _date(e, "end_date"), "time": _str(e, "start_time", max_len=5),
                        "endTime": _str(e, "end_time", max_len=5),
                        "positions": [{"serviceId": _int(p, "service_id", True), "count": _int(p, "count") or 1}
                                      for p in (e.get("positions") or [])]})
        elif op == "update_shift":
            p = {}
            if "title" in e:
                p["title"] = _str(e, "title", max_len=255) or ""
            if "date" in e:
                p["date"] = _date(e, "date", True)
            if "end_date" in e:
                p["endDate"] = _date(e, "end_date", True)
            if "start_time" in e:
                p["time"] = _str(e, "start_time", max_len=5)
            if "end_time" in e:
                p["endTime"] = _str(e, "end_time", max_len=5)
            if not p:
                raise WriteError("update_shift needs at least one of title, date, end_date, start_time, end_time.")
            out.append({"op": op, "shiftId": _str(e, "shift_id", True), "patch": p})
        elif op == "add_positions":
            out.append({"op": op, "shiftId": _str(e, "shift_id", True), "serviceId": _int(e, "service_id", True),
                        "count": _int(e, "count") or 1})
        elif op == "add_flat_rate":
            out.append({"op": op, "serviceId": _int(e, "service_id", True), "count": _int(e, "count") or 1,
                        "fee": _amount(e, "fee"), "bill": _amount(e, "bill"),
                        "note": _str(e, "note", max_len=1000) or ""})
        elif op == "assign":
            out.append({"op": op, "shiftId": _str(e, "shift_id", True), "positionId": _str(e, "position_id", True),
                        "crewId": _int(e, "crew_id", True)})
        else:
            out.append({"op": op, "shiftId": _str(e, "shift_id", True), "positionId": _str(e, "position_id", True)})
        for k in ("time", "endTime"):
            v = out[-1].get(k) or (out[-1].get("patch") or {}).get(k)
            if v and not (len(v) == 5 and v[2] == ":" and v[:2].isdigit() and v[3:].isdigit()
                          and int(v[:2]) < 24 and int(v[3:]) < 60):
                raise WriteError("Times are 24-hour HH:MM, like 08:00 or 18:30.")
    return out


async def tool_edit_schedule(args, grant, user):
    pid = _int(args, "project_id", True)
    edits = _schedule_edits(args.get("edits"))
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        cat = await ctx.catalogs("services", "clientRates", "contacts")
        res = await ctx.run("schedule", {"project": project, "catalogs": cat, "projects": await ctx.list("projects"),
                                         "crewRequests": await _crew_requests_for(pid), "edits": edits})
        warnings = res.get("warnings") or []
        if warnings and not args.get("confirm_conflicts") and not dry:
            raise WriteError("Nothing was saved. The schedule editor would ask first: "
                             + "; ".join(w["message"] for w in warnings)
                             + ". If that's fine, ask again with confirm_conflicts.")
        patch = res["patch"]
        _mark_new(project.get("scheduleActivity"), patch.get("scheduleActivity"))
        if not dry:
            body = {**{k: v for k, v in project.items() if k != "_rev"}, **patch}
            await ctx.app.put(f"/api/projects/{pid}", body, project.get("_rev"))
        notices = res.get("notices") or []
        out = {**_saved(dry), "projectId": pid, "changes": res.get("changes") or [], "warnings": warnings,
               "touched": res.get("touched") or []}
        if notices:
            out["crewToTell"] = notices
            out["crewNote"] = ("In the app this save would queue a notice to these crew. Nothing was sent or "
                               "queued. A schedule change (changedShifts) can be sent with send_schedule_change, "
                               "passing each shift's shiftId and previous times; removals are sent from the Labor "
                               "screen.")
        return out

    return await _with_app(user, go)


async def tool_book_crew_directly(args, grant, user):
    pid = _int(args, "project_id", True)
    crew_id = _int(args, "crew_id", True)
    pos_ids = args.get("position_ids")
    if pos_ids is not None and (not isinstance(pos_ids, list) or not all(isinstance(x, str) for x in pos_ids)):
        raise WriteError("position_ids must be a list of position ids.")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        contacts = await ctx.list("contacts")
        crew = _by_id(contacts, crew_id, "contact")
        if not crew.get("isCrew"):
            raise WriteError(f"{_person(crew)} isn't on the crew roster.")
        want = set(pos_ids) if pos_ids else None
        sendable = []
        for s in project.get("schedule") or []:
            if not (s.get("date") or "").strip():
                continue
            for p in s.get("positions") or []:
                if p.get("crewId") == crew_id and (want is None or p.get("id") in want) and p.get("status") in ("open", "declined"):
                    sendable.append({"positionId": p.get("id"), "date": s.get("date"), "shift": s.get("title") or ""})
        for p in project.get("fixedPositions") or []:
            if p.get("crewId") == crew_id and (want is None or p.get("id") in want) and p.get("status") in ("open", "declined"):
                sendable.append({"positionId": p.get("id"), "flatRate": True})
        if not sendable:
            raise WriteError(f"{_person(crew)} has no open or declined position on a dated shift of this project to book. "
                             "Assign them first with edit_schedule.")
        if dry:
            return {**_saved(True), "projectId": pid, "crew": _person(crew), "wouldBook": sendable}
        sent = await ctx.app.post("/api/crew-requests/send", {"projectId": pid, "contactId": crew_id,
                                                              "positionIds": [x["positionId"] for x in sendable],
                                                              "silent": True})
        booked = sent.get("positionIds") or [x["positionId"] for x in sendable]
        fresh = sent.get("project") or await ctx.app.get(f"/api/projects/{pid}")
        # The pay lock and history line the Labor screen adds after a direct
        # book (labor.js confirmPositionsLocal → LTP_confirmPositions).
        cat = await ctx.catalogs("services", "clientRates", "contacts")
        res = await ctx.run("confirm_positions", {"project": fresh, "catalogs": cat, "options": {
            "projectId": pid, "contactId": crew_id, "posIds": booked,
            "fromStatuses": ["open", "declined", "confirmed"], "crewName": _person(crew),
            "message": "Crew booked directly (no email)", "cat": "Crew Booked Directly"}})
        locked = res["project"]
        for key in ("scheduleActivity", "activity"):
            _mark_new(fresh.get(key), locked.get(key))
        note = None
        try:
            await ctx.app.put(f"/api/projects/{pid}", {k: v for k, v in locked.items() if k != "_rev"}, fresh.get("_rev"))
        except WriteError as e:
            note = (f"The booking stands, but locking the pay didn't save ({e}). Open Labor → Payouts "
                    "in the app to lock it.")
        out = {"saved": True, "projectId": pid, "crew": _person(crew), "booked": sendable,
               "requestId": sent.get("id"), "emailed": False,
               "note": "Booked directly: nothing was emailed to them."}
        if note:
            out["warning"] = note
        return out

    return await _with_app(user, go)


async def _crew_shift_preview(project_id: int, position_ids: list[str]) -> list[dict]:
    """The shift list the crew email would carry for `position_ids`, built by
    the same function the notify route uses (routes/crew.py _crew_shifts)."""
    from backend.routes.crew import _crew_shifts, _load_project
    async with async_session() as db:
        project = await _load_project(db, project_id)
        services = (await db.execute(select(models.Service))).scalars().all()
        shifts = _crew_shifts(project, position_ids, {s.id: s for s in services}) if project else []
    out = []
    for s in shifts:
        if s.get("flat"):
            out.append({"positionId": s.get("positionId"), "role": s.get("roleLabel"), "flatRate": True})
        else:
            out.append({"positionId": s.get("positionId"), "role": s.get("roleLabel"), "date": s.get("date"),
                        "shift": s.get("shiftTitle") or "", "call": s.get("startTime") or "",
                        "wrap": s.get("endTime") or ""})
    return out


async def tool_confirm_crew(args, grant, user):
    """The Labor screen's Confirm on an accepted crew request (labor.js
    doConfirm): accepted → confirmed with the pay lock and the "Crew confirmed"
    history line, saved through the project route, then, unless notify is
    false ("Confirm Quietly"), the app's own crewConfirmed email through
    POST /api/crew-requests/notify, exactly as "Confirm & Notify" sends it."""
    pid = _int(args, "project_id", True)
    crew_id = _int(args, "crew_id", True)
    pos_ids = args.get("position_ids")
    if pos_ids is not None and (not isinstance(pos_ids, list) or not all(isinstance(x, str) for x in pos_ids)):
        raise WriteError("position_ids must be a list of position ids.")
    notify = args.get("notify", True) is not False
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        contacts = await ctx.list("contacts")
        crew = _by_id(contacts, crew_id, "contact")
        name = _person(crew)
        held = {}  # position id → (status, label) for every position this person holds
        for s in project.get("schedule") or []:
            for p in s.get("positions") or []:
                if p.get("crewId") == crew_id:
                    held[p.get("id")] = (p.get("status"), {"positionId": p.get("id"), "date": s.get("date") or "",
                                                           "shift": s.get("title") or ""})
        for p in project.get("fixedPositions") or []:
            if p.get("crewId") == crew_id:
                held[p.get("id")] = (p.get("status"), {"positionId": p.get("id"), "flatRate": True})
        accepted = {k for k, (st, _) in held.items() if st == "accepted"}
        if pos_ids:
            missing = [x for x in pos_ids if x not in accepted]
            if missing:
                raise WriteError(f"{name} hasn't accepted these positions on this project, so there's nothing to "
                                 f"confirm: {', '.join(missing)}. Only accepted positions can be confirmed.")
            accepted = set(pos_ids)
        if not accepted:
            raise WriteError(f"{name} has no accepted positions on this project to confirm.")
        # The Confirm button lives on a crew request the person accepted; a
        # direct book is confirmed already and has none.
        reqs = [r for r in await _crew_requests_for(pid)
                if r["contactId"] == crew_id and r["status"] == "accepted" and not r["silent"]]
        plan, covered = [], set()
        for r in sorted(reqs, key=lambda r: r["id"]):
            mine = [x for x in r["positionIds"] if x in accepted and x not in covered]
            if not mine:
                continue
            covered.update(mine)
            # What the email lists: the request's positions this person holds
            # once confirmed (the ones confirmed now and any confirmed before).
            listed = [x for x in r["positionIds"] if x in held and (x in mine or held[x][0] == "confirmed")]
            plan.append({"request": r, "confirm": mine, "email": listed})
        stray = sorted(accepted - covered)
        if stray:
            raise WriteError(f"These accepted positions aren't on an accepted crew request for {name}, so the app has "
                             f"no Confirm for them: {', '.join(stray)}. Confirm them in the app.")
        tokens = {}
        async with async_session() as db:
            for row in (await db.execute(select(models.CrewRequest).where(
                    models.CrewRequest.id.in_([x["request"]["id"] for x in plan])))).scalars().all():
                tokens[row.id] = row.token
        to = {"name": name, "email": crew.get("email") or None, "template": "crewConfirmed"}
        if dry:
            emails = []
            if notify:
                for x in plan:
                    emails.append({**to, "requestId": x["request"]["id"],
                                   "shifts": await _crew_shift_preview(pid, x["email"])})
            return {**_saved(True), "projectId": pid, "crew": name,
                    "wouldConfirm": [held[x][1] for x in sorted(covered)],
                    "wouldEmail": emails if notify else [],
                    "note": ("Nothing was saved or sent." if notify else
                             "Nothing was saved. With notify false no email would be sent.")
                            + ("" if crew.get("email") or not notify else
                               f" {name} has no email on file, so the app would confirm without emailing.")}
        cat = await ctx.catalogs("services", "clientRates", "contacts")
        cur = project
        for x in plan:
            res = await ctx.run("confirm_positions", {"project": cur, "catalogs": cat, "options": {
                "projectId": pid, "contactId": crew_id, "posIds": x["confirm"],
                "fromStatuses": ["accepted"], "crewName": name,
                "message": "Crew confirmed", "cat": "Crew Confirmed"}})
            cur = res["project"]
        for key in ("scheduleActivity", "activity"):
            _mark_new(project.get(key), cur.get(key))
        await ctx.app.put(f"/api/projects/{pid}", {k: v for k, v in cur.items() if k != "_rev"}, project.get("_rev"))
        out = {"saved": True, "projectId": pid, "crew": name,
               "confirmed": [held[x][1] for x in sorted(covered)], "emails": []}
        if not notify:
            out["note"] = "Confirmed quietly: no email was sent."
            return out
        for x in plan:
            body = {"contactId": crew_id, "projectId": pid, "template": "crewConfirmed", "positionIds": x["email"]}
            tok = tokens.get(x["request"]["id"])
            if tok:
                body["token"] = tok
            try:
                res = await ctx.app.post("/api/crew-requests/notify", body)
                status = (res or {}).get("emailStatus") or {}
            except WriteError as e:
                status = {"emailed": False, "error": str(e)}
            entry = {**to, "requestId": x["request"]["id"], "emailed": bool(status.get("emailed"))}
            if status.get("noEmail"):
                entry["why"] = "no email on file"
            elif status.get("needsReconnect"):
                entry["why"] = "Google isn't connected in the app's Settings, so the app couldn't send it"
            elif not status.get("emailed"):
                entry["why"] = status.get("error") or "the app didn't send it"
            out["emails"].append(entry)
        sent = [e for e in out["emails"] if e["emailed"]]
        out["note"] = (f"Confirmed, and the app emailed {name} its confirmation." if sent and len(sent) == len(out["emails"])
                       else f"Confirmed, but the confirmation email to {name} wasn't sent; see emails.")
        return out

    return await _with_app(user, go)


async def tool_withdraw_crew_request(args, grant, user):
    rid = _int(args, "request_id", True)
    dry = _dry(args)
    async with async_session() as db:
        req = (await db.execute(select(models.CrewRequest).where(models.CrewRequest.id == rid))).scalar_one_or_none()
        if req is None:
            raise WriteError(f"No crew request with id {rid}.")
        status, project_id, contact_id = req.status, req.project_id, req.contact_id
    if status == "withdrawn":
        return {"saved": False, "requestId": rid, "note": "That request was already withdrawn."}
    if status != "pending":
        raise WriteError(f"That request was already answered ({status}); change those positions in the app's Labor controls.")
    if dry:
        return {**_saved(True), "requestId": rid, "projectId": project_id, "crewContactId": contact_id,
                "wouldDo": "withdraw the request and reopen its positions"}

    async def go(ctx: _Ctx):
        await ctx.app.post(f"/api/crew-requests/{rid}/withdraw", {"notify": False})
        return {"saved": True, "requestId": rid, "projectId": project_id, "crewContactId": contact_id,
                "note": "Withdrawn and its positions reopened. No email was sent to the crew member."}

    return await _with_app(user, go)


def _email_why(status: dict) -> str | None:
    """Why the app didn't send an email, from a route's emailStatus."""
    if status.get("emailed"):
        return None
    if status.get("noEmail"):
        return "no email on file"
    if status.get("needsReconnect"):
        return "Google isn't connected in the app's Settings, so the app couldn't send it"
    if status.get("noSender"):
        return "no team member with Gmail connected can send it"
    return status.get("error") or "the app didn't send it"


async def tool_send_crew_requests(args, grant, user):
    """Labor's Send Crew Requests for one crew member on one project
    (labor.js sendSelected): one request covering every open position the
    person is assigned to on the project's dated shifts and flat-rate
    positions, through POST /api/crew-requests/send, which flips them open →
    requested and has the app email its own crewRequest message with the
    Accept / Decline link. The link and token are never returned here."""
    pid = _int(args, "project_id", True)
    crew_id = _int(args, "crew_id", True)
    pos_ids = args.get("position_ids")
    if pos_ids is not None and (not isinstance(pos_ids, list) or not all(isinstance(x, str) for x in pos_ids)):
        raise WriteError("position_ids must be a list of position ids.")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        contacts = await ctx.list("contacts")
        crew = _by_id(contacts, crew_id, "contact")
        name = _person(crew)
        if not crew.get("isCrew"):
            raise WriteError(f"{name} isn't on the crew roster.")
        email = (crew.get("email") or "").strip()
        if not email:
            raise WriteError(f"{name} has no email on file, so the app can't send a crew request. Add their email, "
                             "or book them directly with book_crew_directly.")
        # The send panel collects a person's OPEN positions; a named position
        # may also be one they declined (the server sends from either).
        want = set(pos_ids) if pos_ids else None
        ok_from = ("open", "declined") if want else ("open",)
        sendable, held = [], {}
        for s in project.get("schedule") or []:
            for p in s.get("positions") or []:
                if p.get("crewId") != crew_id:
                    continue
                held[p.get("id")] = p.get("status")
                if not (s.get("date") or "").strip():
                    continue
                if (want is None or p.get("id") in want) and p.get("status") in ok_from:
                    sendable.append(p.get("id"))
        for p in project.get("fixedPositions") or []:
            if p.get("crewId") != crew_id:
                continue
            held[p.get("id")] = p.get("status")
            if (want is None or p.get("id") in want) and p.get("status") in ok_from:
                sendable.append(p.get("id"))
        if want:
            missing = [x for x in pos_ids if x not in sendable]
            if missing:
                why = "; ".join(f"{x} ({held[x]})" if x in held else f"{x} (not assigned to them)" for x in missing)
                raise WriteError(f"These positions can't be sent to {name}: {why}. Only open or declined positions "
                                 "they're assigned to on a dated shift (or flat-rate) can go in a request.")
        if not sendable:
            raise WriteError(f"{name} has no open position on a dated shift of this project to request. "
                             "Assign them first with edit_schedule.")
        shifts = await _crew_shift_preview(pid, sendable)
        to = {"name": name, "email": email, "template": "crewRequest"}
        if dry:
            return {**_saved(True), "projectId": pid, "crew": name, "wouldRequest": shifts, "wouldEmail": to,
                    "note": "Nothing was saved or sent. Sending creates one crew request and the app emails "
                            f"{name} its Accept / Decline link."}
        sent = await ctx.app.post("/api/crew-requests/send", {"projectId": pid, "contactId": crew_id,
                                                              "positionIds": sendable})
        status = (sent or {}).get("emailStatus") or {}
        out = {"saved": True, "projectId": pid, "crew": name, "requestId": (sent or {}).get("id"),
               "status": (sent or {}).get("status"), "requested": shifts,
               "email": {**to, "emailed": bool(status.get("emailed"))}}
        why = _email_why(status)
        if why:
            out["email"]["why"] = why
            out["note"] = (f"The request was created and its positions are requested, but the email to {name} "
                           "wasn't sent. Resend it from Labor → Crew Requests in the app.")
        else:
            out["note"] = f"Request sent: the app emailed {name} its crew request with the Accept / Decline link."
        return out

    return await _with_app(user, go)


async def tool_send_crew_portal_invite(args, grant, user):
    """The crew form's Send invitation (labor.js portalAction "invite"):
    POST /api/crew-portal/accounts/{id}/invite mints a sign-up link and the app
    emails its own crew portal invitation to the address on file. A resend
    retires the earlier link. The link is never returned here: it signs up as
    that crew member."""
    crew_id = _int(args, "crew_id", True)
    dry = _dry(args)

    async def go(ctx: _Ctx):
        contacts = await ctx.list("contacts")
        crew = _by_id(contacts, crew_id, "contact")
        name = _person(crew)
        if not crew.get("isCrew"):
            raise WriteError(f"{name} isn't on the crew roster.")
        if (crew.get("crewStatus") or "active") == "inactive":
            raise WriteError(f"{name} is inactive. Set them to active in the app before inviting them.")
        email = (crew.get("email") or "").strip()
        if not email:
            raise WriteError(f"{name} has no email on file. Add one before inviting them.")
        accounts = {a.get("contactId"): a for a in (await ctx.app.get("/api/crew-portal/accounts") or [])}
        current = (accounts.get(crew_id) or {}).get("status") or "none"
        if current == "active":
            raise WriteError(f"{name} already has crew portal access. Send a password reset from Labor → Crew in "
                             "the app if they can't sign in.")
        to = {"name": name, "email": email, "template": "crew portal invitation"}
        if dry:
            what = {"none": "send a first invitation", "invited": "resend the invitation (the earlier link stops working)",
                    "disabled": "re-invite them (accepting turns their access back on)"}.get(current, "send an invitation")
            return {**_saved(True), "crew": name, "portalStatus": current, "wouldEmail": to,
                    "note": f"Nothing was saved or sent. Sending would {what}."}
        res = await ctx.app.post(f"/api/crew-portal/accounts/{crew_id}/invite", {}) or {}
        status = res.get("emailStatus") or {}
        out = {"saved": True, "crew": name, "portalStatus": res.get("status"),
               "inviteExpiresAt": res.get("inviteExpiresAt"), "email": {**to, "emailed": bool(status.get("emailed"))}}
        why = _email_why(status)
        if why:
            out["email"]["why"] = why
            out["note"] = (f"The invitation was created but the email to {name} wasn't sent. Resend it from "
                           "Labor → Crew in the app, which also shows the link to pass on.")
        else:
            out["note"] = f"The app emailed {name} a crew portal invitation to set a password and sign in."
        return out

    return await _with_app(user, go)


_ACTIVE_CREW = ("requested", "accepted", "confirmed")


def _hhmm_or_none(e, key):
    v = _str(e, key, max_len=5)
    if v in (None, ""):
        return None
    if not (len(v) == 5 and v[2] == ":" and v[:2].isdigit() and v[3:].isdigit() and int(v[:2]) < 24 and int(v[3:]) < 60):
        raise WriteError("Times are 24-hour HH:MM, like 08:00 or 18:30.")
    return v


def _schedule_change_shifts(raw) -> list[dict]:
    if not isinstance(raw, list) or not raw:
        raise WriteError("shifts must be a non-empty list of {shift_id, previous_date, previous_start_time, "
                         "previous_end_time}.")
    if len(raw) > 50:
        raise WriteError("Send 50 shifts or fewer at a time.")
    out, seen = [], set()
    for e in raw:
        if not isinstance(e, dict):
            raise WriteError("Each shift needs shift_id.")
        sid = _str(e, "shift_id", True, 200)
        if sid in seen:
            raise WriteError(f"Shift {sid} is listed twice.")
        seen.add(sid)
        out.append({"shiftId": sid, "prevDate": _date(e, "previous_date"),
                    "prevStartTime": _hhmm_or_none(e, "previous_start_time"),
                    "prevEndTime": _hhmm_or_none(e, "previous_end_time")})
    return out


async def tool_send_schedule_change(args, grant, user):
    """The notify tray's Notify for a schedule change (crew-outbox.js sendAll,
    the crewScheduleChanged entry LTP_diffChangedShifts parks there after a
    save that moved a shift): the app emails the crew member its own
    crewScheduleChanged message through POST /api/crew-requests/notify, with
    the same shift snapshot the tray sends, the new date and times plus the
    previous ones, which the email shows as "Updated from". The tray sends
    nothing else and logs nothing, so neither does this."""
    pid = _int(args, "project_id", True)
    crew_id = _int(args, "crew_id", True)
    wanted = _schedule_change_shifts(args.get("shifts"))
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        contacts = await ctx.list("contacts")
        crew = _by_id(contacts, crew_id, "contact")
        name = _person(crew)
        if not crew.get("isCrew"):
            raise WriteError(f"{name} isn't on the crew roster.")
        email = (crew.get("email") or "").strip()
        if not email:
            raise WriteError(f"{name} has no email on file, so the app can't send a schedule change.")
        rows = {s.get("id"): s for s in project.get("schedule") or []}
        pos_shift, problems = {}, []
        for w in wanted:
            row = rows.get(w["shiftId"])
            if row is None:
                problems.append(f"{w['shiftId']} (not on this project)")
                continue
            if not (row.get("date") or "").strip():
                problems.append(f"{w['shiftId']} (no date)")
                continue
            mine = [p.get("id") for p in row.get("positions") or []
                    if p.get("crewId") == crew_id and p.get("status") in _ACTIVE_CREW]
            if not mine:
                problems.append(f"{w['shiftId']} ({name} holds no requested, accepted or confirmed position on it)")
                continue
            for x in mine:
                pos_shift[x] = w
        if problems:
            raise WriteError(f"Nothing was sent. These shifts can't go in a schedule change for {name}: "
                             + "; ".join(problems) + ".")
        from backend.routes.crew import _crew_shifts, _load_project
        async with async_session() as db:
            live = await _load_project(db, pid)
            services = (await db.execute(select(models.Service))).scalars().all()
            built = _crew_shifts(live, list(pos_shift), {s.id: s for s in services}) if live else []
        snapshot, preview = [], []
        for s in built:
            w = pos_shift.get(s.get("positionId"))
            if w is None or s.get("flat"):
                continue
            given = w["prevDate"] or w["prevStartTime"] or w["prevEndTime"]
            # A part of the old call that wasn't given is taken as unchanged,
            # as the tray's snapshot carries every previous field.
            prev = ({"prevDate": w["prevDate"] or s.get("date") or "",
                     "prevStartTime": w["prevStartTime"] or s.get("startTime") or "",
                     "prevEndTime": w["prevEndTime"] or s.get("endTime") or ""} if given else
                    {"prevDate": "", "prevStartTime": "", "prevEndTime": ""})
            snapshot.append({"positionId": s.get("positionId"), "roleLabel": s.get("roleLabel") or "Crew",
                             "department": s.get("department") or "", "status": s.get("status"),
                             "shiftTitle": s.get("shiftTitle") or "", "date": s.get("date") or "",
                             "startTime": s.get("startTime") or "", "endTime": s.get("endTime") or "",
                             "note": s.get("note") or "", **prev})
            entry = {"shiftId": w["shiftId"], "positionId": s.get("positionId"), "role": s.get("roleLabel"),
                     "shift": s.get("shiftTitle") or "", "date": s.get("date"), "call": s.get("startTime") or "",
                     "wrap": s.get("endTime") or ""}
            if given:
                entry["previous"] = {"date": prev["prevDate"], "call": prev["prevStartTime"], "wrap": prev["prevEndTime"]}
            preview.append(entry)
        if not snapshot:
            raise WriteError(f"Nothing was sent: none of those shifts has a position of {name}'s to list.")
        to = {"name": name, "email": email, "template": "crewScheduleChanged"}
        unchanged = [p["shiftId"] for p in preview if not p.get("previous")]
        if dry:
            out = {**_saved(True), "projectId": pid, "crew": name, "wouldEmail": {**to, "shifts": preview},
                   "note": f"Nothing was sent. Sending has the app email {name} its schedule-change notice."}
            if unchanged:
                out["note"] += (" No previous times were given for " + ", ".join(dict.fromkeys(unchanged))
                                + ", so the email won't show what moved there.")
            return out
        res = await ctx.app.post("/api/crew-requests/notify", {"contactId": crew_id, "projectId": pid,
                                                               "template": "crewScheduleChanged",
                                                               "shifts": snapshot})
        status = (res or {}).get("emailStatus") or {}
        out = {"saved": True, "projectId": pid, "crew": name,
               "email": {**to, "emailed": bool(status.get("emailed")), "shifts": preview}}
        why = _email_why(status)
        if why:
            out["email"]["why"] = why
            out["note"] = f"The schedule-change email to {name} wasn't sent."
        else:
            out["note"] = f"The app emailed {name} its schedule-change notice."
        return out

    return await _with_app(user, go)


# ── Quotes ──────────────────────────────────────────────────────────────────

_DISCOUNTS = ("none", "percent", "amount", "target")


async def _doc_client(ctx, args, need_client=True):
    """Client fields shared by a new quote and a new invoice."""
    ctype = args.get("client_type") or "company"
    if ctype not in ("company", "contact"):
        raise WriteError("client_type must be company or contact.")
    company_id = _int(args, "company_id")
    contact_id = _int(args, "contact_id")
    pids = _ids(args, "project_ids") or ([_int(args, "project_id")] if args.get("project_id") not in (None, "") else [])
    projects = await ctx.list("projects")
    linked = [_by_id(projects, p, "project") for p in pids]
    if ctype == "company" and company_id is None and linked and linked[0].get("companyId") is not None:
        company_id = linked[0]["companyId"]
    if ctype == "company":
        if need_client and company_id is None:
            raise WriteError("A company is required (company_id), or link a project that has one.")
        if company_id is not None:
            _by_id(await ctx.list("companies"), company_id, "company")
    else:
        if contact_id is None:
            raise WriteError("contact_id is required when client_type is contact.")
        company_id = None
    if contact_id is not None:
        _by_id(await ctx.list("contacts"), contact_id, "contact")
    for p in linked:
        # The project picker's filter: no internal shifts, no completed jobs,
        # and only this company's projects.
        if p.get("internal"):
            raise WriteError(f"Project {p['id']} is an internal shift, not a job to bill.")
        if p.get("status") == "completed":
            raise WriteError(f"Project {p['name']} is completed and can't be linked to a new document.")
        if ctype == "company" and p.get("companyId") not in (None, company_id):
            raise WriteError(f"Project {p['name']} belongs to another company.")
    return {"clientType": ctype, "companyId": company_id, "clientContactId": contact_id,
            "projectId": pids[0] if pids else None, "projectIds": pids}


async def tool_create_quote(args, grant, user):
    dry = _dry(args)

    async def go(ctx: _Ctx):
        fields = await _doc_client(ctx, args)
        name = _str(args, "custom_name", max_len=255)
        if name is not None:
            fields["customName"] = name.strip()
        if not fields["projectId"] and not fields.get("customName"):
            raise WriteError("Link a project (project_id) or give the quote a custom_name.")
        for a, k in (("custom_start_date", "customStartDate"), ("custom_end_date", "customEndDate"),
                     ("expiry_date", "expiryDate")):
            v = _date(args, a)
            if v:
                fields[k] = v
        notes = _str(args, "notes")
        if notes is not None:
            fields["notes"] = notes
        blank = await ctx.run("new_quote", {"fields": {}})
        draft = {**blank, **fields}
        quotes = await ctx.list("quotes")
        draft["id"] = _next_id(quotes)
        draft["docNumber"] = _next_number(quotes, "quote")
        rec = await ctx.run("save_quote", {"clean": blank, "draft": draft, "projects": await ctx.list("projects"),
                                           "companies": await ctx.list("companies")})
        doc = rec["doc"]
        _mark_new(blank.get("activity"), doc.get("activity"))
        if not dry:
            doc = await ctx.app.post("/api/quotes", {k: v for k, v in doc.items() if k != "shareToken"})
        return {**_saved(dry), **_doc_out(doc, "quote")}

    return await _with_app(user, go)


async def _load_draft(ctx, kind, doc_id):
    doc = await ctx.app.get(f"/api/{kind}s/{doc_id}")
    if doc.get("status") != "draft":
        raise WriteError(f"That {kind} is {doc.get('status')}. Only a draft can be changed here; "
                         f"recall it to draft in the app first if it really needs to change.")
    return doc


async def _save_doc(ctx, kind, before, draft, dry):
    op = "save_quote" if kind == "quote" else "save_invoice"
    rec = await ctx.run(op, {"clean": before, "draft": draft, "projects": await ctx.list("projects"),
                             "companies": await ctx.list("companies")})
    doc = rec["doc"]
    _mark_new(before.get("activity"), doc.get("activity"))
    if not dry:
        body = {k: v for k, v in doc.items() if k not in ("_rev", "shareToken")}
        doc = await ctx.app.put(f"/api/{kind}s/{before['id']}", body, before.get("_rev"))
    return doc


_ITEM_TYPES = ("service", "product", "fee", "custom_fee", "equipment", "note")


def _items(raw) -> list[dict]:
    if not isinstance(raw, list) or not raw:
        raise WriteError("items must be a non-empty list.")
    if len(raw) > 60:
        raise WriteError("Add 60 lines or fewer at a time.")
    out = []
    for it in raw:
        if not isinstance(it, dict) or it.get("type") not in _ITEM_TYPES:
            raise WriteError(f"Each item needs type: one of {', '.join(_ITEM_TYPES)}.")
        x = {"type": it["type"]}
        if it["type"] in ("service", "product", "fee", "equipment"):
            x["id"] = _int(it, "id", True)
        if it.get("variant_id") is not None:
            x["variantId"] = it["variant_id"]
        for a, k in (("qty", "qty"), ("price", "price"), ("rate_type", "rateType"), ("notes", "notes"),
                     ("name", "name"), ("amount", "amount"), ("text", "text")):
            if a in it:
                x[k] = it[a]
        out.append(x)
    return out


async def _add_items(args, user, kind):
    doc_id = _int(args, f"{kind}_id", True)
    items = _items(args.get("items"))
    dry = _dry(args)

    async def go(ctx: _Ctx):
        doc = await _load_draft(ctx, kind, doc_id)
        cat = await ctx.catalogs("services", "clientRates", "products", "fees", "equipment")
        res = await ctx.run("add_lines", {"doc": doc, "docType": kind, "catalogs": cat, "projects": await ctx.list("projects"),
                                          "sectionId": args.get("section_id"), "sectionLabel": args.get("section_label"),
                                          "items": items})
        saved = await _save_doc(ctx, kind, doc, res["doc"], dry)
        return {**_saved(dry), "addedLineIds": [a.get("id") for a in res["added"]], "sectionId": res["sectionId"],
                **_doc_out(saved, kind)}

    return await _with_app(user, go)


async def _edit_line(args, user, kind):
    doc_id = _int(args, f"{kind}_id", True)
    line_id = _str(args, "line_id", True, 100)
    edits = {}
    for a, k in (("qty", "qty"), ("price", "price"), ("rate_type", "rateType"), ("notes", "notes"), ("text", "text")):
        if a in args:
            edits[k] = args[a]
    if not edits:
        raise WriteError("Nothing to change: give qty, price, rate_type, notes or text.")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        doc = await _load_draft(ctx, kind, doc_id)
        cat = await ctx.catalogs("services", "clientRates")
        res = await ctx.run("edit_line", {"doc": doc, "lineId": line_id, "edits": edits, "catalogs": cat})
        saved = await _save_doc(ctx, kind, doc, res["doc"], dry)
        return {**_saved(dry), **_doc_out(saved, kind)}

    return await _with_app(user, go)


async def tool_add_quote_items(args, grant, user):
    return await _add_items(args, user, "quote")


async def tool_edit_quote_line(args, grant, user):
    return await _edit_line(args, user, "quote")


async def tool_update_quote(args, grant, user):
    qid = _int(args, "quote_id", True)
    dry = _dry(args)
    patch = {}
    if "custom_name" in args:
        patch["customName"] = (_str(args, "custom_name", max_len=255) or "").strip()
    if "notes" in args:
        patch["notes"] = _str(args, "notes") or ""
    if "expiry_date" in args:
        patch["expiryDate"] = _date(args, "expiry_date", True)
    if "discount" in args:
        d = args.get("discount") or {}
        if not isinstance(d, dict) or d.get("type") not in _DISCOUNTS:
            raise WriteError(f"discount needs type: one of {', '.join(_DISCOUNTS)}.")
        try:
            val = float(d.get("value") or 0)
        except (TypeError, ValueError):
            raise WriteError("discount value must be a number.")
        if val < 0 or (d["type"] == "percent" and val > 100):
            raise WriteError("discount value must be zero or more (and at most 100 for a percent).")
        patch["globalDiscount"] = {"type": d["type"], "value": 0 if d["type"] == "none" else val}
    if not patch:
        raise WriteError("Nothing to change: give custom_name, notes, expiry_date or discount.")

    async def go(ctx: _Ctx):
        doc = await _load_draft(ctx, "quote", qid)
        draft = {**doc, **patch}
        if not draft.get("projectId") and not draft.get("customName"):
            raise WriteError("A quote with no linked project needs a custom name.")
        saved = await _save_doc(ctx, "quote", doc, draft, dry)
        return {**_saved(dry), **_doc_out(saved, "quote")}

    return await _with_app(user, go)


# ── Labor from the schedule ─────────────────────────────────────────────────

_NOTE_STATUSES = ("sent", "accepted", "converted")


async def tool_add_quote_note(args, grant, user):
    """A note line (a PO number, say) at the top of a quote that is no longer a
    draft. The screens lock sent-and-later quotes' lines; this adds the one
    thing that changes nothing billed: a note, outside the totals and the
    QuickBooks tax signature. Status, prices, discount and dates stay as they
    are, and nothing is sent."""
    qid = _int(args, "quote_id", True)
    text = _str(args, "text", True, 2000)
    dry = _dry(args)

    async def go(ctx: _Ctx):
        doc = await ctx.app.get(f"/api/quotes/{qid}")
        status = doc.get("status")
        if status == "draft":
            raise WriteError("That quote is still a draft; add the note with add_quote_items (type note).")
        if status not in _NOTE_STATUSES:
            raise WriteError(f"That quote is {status}. A note can be added to a sent, accepted or converted quote only.")
        res = await ctx.run("add_note_top", {"doc": doc, "text": text, "projects": await ctx.list("projects"),
                                             "companies": await ctx.list("companies")})
        after = res["doc"]
        before_t, after_t = _calc_totals(doc), _calc_totals(after)
        if any(_money(before_t[k]) != _money(after_t[k]) for k in ("subtotal", "adjusted", "preTax")) \
                or after.get("status") != status:
            raise WriteError("Adding the note would have changed the quote's totals or status, so nothing was saved.")
        _mark_new(doc.get("activity"), after.get("activity"))
        saved = after
        if not dry:
            body = {k: v for k, v in after.items() if k not in ("_rev", "shareToken")}
            saved = await ctx.app.put(f"/api/quotes/{qid}", body, doc.get("_rev"))
        return {**_saved(dry), "addedLineId": res["line"].get("id"), "position": "top of the first section",
                "note": "Only a note line was added; totals, status and prices are unchanged and nothing was sent.",
                **_doc_out(saved, "quote")}

    return await _with_app(user, go)


async def tool_add_schedule_labor(args, grant, user):
    pid = _int(args, "project_id", True)
    kind = args.get("document") or "quote"
    if kind not in ("quote", "invoice"):
        raise WriteError("document must be quote or invoice.")
    grouping = args.get("grouping") or "department"
    if grouping not in ("department", "one"):
        raise WriteError("grouping must be department (a section per department) or one (a single Labor section).")
    target_id = _int(args, "target_id")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        project = await ctx.app.get(f"/api/projects/{pid}")
        has_flat = any(p and p.get("serviceId") and float(p.get("bill") or 0) > 0 for p in project.get("fixedPositions") or [])
        if not (project.get("schedule") or []) and not has_flat:
            raise WriteError("This project has no schedule days to bill yet.")
        if not has_flat and not any(p.get("serviceId") for s in project.get("schedule") or [] for p in s.get("positions") or []):
            raise WriteError("No schedule day has a position with a role yet.")
        docs = await ctx.list(f"{kind}s")
        target = _by_id(docs, target_id, kind) if target_id is not None else None
        new_id = None if target else _next_id(docs)
        cat = await ctx.catalogs("services", "clientRates", "contacts")
        res = await ctx.run("labor_document", {"project": project, "catalogs": cat, "projects": await ctx.list("projects"),
                                               "kind": kind, "grouping": grouping, "target": target, "newId": new_id,
                                               "newNumber": None if target else _next_number(docs, kind),
                                               "appendAnyway": bool(args.get("append_anyway"))})
        doc = res["doc"]
        _mark_new((target or {}).get("activity"), doc.get("activity"))
        if not dry:
            body = {k: v for k, v in doc.items() if k not in ("_rev", "shareToken")}
            doc = (await ctx.app.put(f"/api/{kind}s/{target_id}", body, target.get("_rev")) if target
                   else await ctx.app.post(f"/api/{kind}s", body))
        return {**_saved(dry), "laborSections": res.get("sections"), "createdNew": target is None, **_doc_out(doc, kind)}

    return await _with_app(user, go)


# ── Invoices ────────────────────────────────────────────────────────────────

async def tool_create_invoice_from_quote(args, grant, user):
    qid = _int(args, "quote_id", True)
    target_id = _int(args, "target_invoice_id")
    dry = _dry(args)

    async def go(ctx: _Ctx):
        quote = await ctx.app.get(f"/api/quotes/{qid}")
        invoices = await ctx.list("invoices")
        target = _by_id(invoices, target_id, "invoice") if target_id is not None else None
        new_id = None if target else _next_id(invoices)
        res = await ctx.run("invoice_from_quote", {"quote": quote, "deliverAll": bool(args.get("mark_all_delivered")),
                                                   "projects": await ctx.list("projects"), "target": target,
                                                   "invoices": invoices, "newId": new_id,
                                                   "newNumber": None if target else _next_number(invoices, "invoice")})
        inv, q2 = res["invoice"], res["quote"]
        _mark_new((target or {}).get("activity"), inv.get("activity"))
        _mark_new(quote.get("activity"), q2.get("activity"))
        warning = None
        if not dry:
            body = {k: v for k, v in inv.items() if k not in ("_rev", "shareToken")}
            inv = (await ctx.app.put(f"/api/invoices/{target_id}", body, target.get("_rev")) if target
                   else await ctx.app.post("/api/invoices", body))
            try:
                await ctx.app.put(f"/api/quotes/{qid}", {k: v for k, v in q2.items() if k not in ("_rev", "shareToken")},
                                  quote.get("_rev"))
            except WriteError as e:
                warning = (f"The invoice saved, but marking the quote's lines invoiced didn't ({e}). "
                           "Check the quote in the app before invoicing it again.")
        out = {**_saved(dry), "fromQuoteId": qid, "quoteFullyInvoiced": bool(res.get("allInvoiced")),
               **_doc_out(inv, "invoice")}
        if res.get("discountNote"):
            out["discountNote"] = res["discountNote"]
        if warning:
            out["warning"] = warning
        return out

    return await _with_app(user, go)


async def tool_create_invoice(args, grant, user):
    dry = _dry(args)

    async def go(ctx: _Ctx):
        fields = await _doc_client(ctx, args)
        name = _str(args, "custom_name", max_len=255)
        if name is not None:
            fields["customName"] = name.strip()
        for a, k in (("invoice_date", "invoiceDate"), ("due_date", "dueDate")):
            v = _date(args, a)
            if v:
                fields[k] = v
        notes = _str(args, "notes")
        if notes is not None:
            fields["notes"] = notes
        blank = await ctx.run("new_invoice", {"fields": {}})
        start = await ctx.run("new_invoice", {"fields": {k: fields[k] for k in ("invoiceDate", "dueDate") if k in fields}})
        draft = {**blank, **{k: start[k] for k in ("invoiceDate", "dueDate")}, **fields}
        invoices = await ctx.list("invoices")
        draft["id"] = _next_id(invoices)
        draft["docNumber"] = _next_number(invoices, "invoice", draft.get("invoiceDate"))
        rec = await ctx.run("save_invoice", {"clean": blank, "draft": draft, "projects": await ctx.list("projects"),
                                             "companies": await ctx.list("companies")})
        doc = rec["doc"]
        _mark_new(blank.get("activity"), doc.get("activity"))
        if not dry:
            doc = await ctx.app.post("/api/invoices", {k: v for k, v in doc.items() if k != "shareToken"})
        return {**_saved(dry), "invoiceDate": doc.get("invoiceDate"), "dueDate": doc.get("dueDate"),
                **_doc_out(doc, "invoice")}

    return await _with_app(user, go)


async def tool_add_invoice_items(args, grant, user):
    return await _add_items(args, user, "invoice")


async def tool_edit_invoice_line(args, grant, user):
    return await _edit_line(args, user, "invoice")


# ── Registry ────────────────────────────────────────────────────────────────

def _schema(props: dict, required: list[str] | None = None) -> dict:
    s = {"type": "object", "properties": {**props, "dry_run": _DRY}, "additionalProperties": False}
    if required:
        s["required"] = required
    return s


_DRY = {"type": "boolean", "description": "Build the change and report it without saving anything."}
_DATE = {"type": "string", "description": "YYYY-MM-DD"}
_TIME = {"type": "string", "description": "24-hour HH:MM"}
_INT = {"type": "integer"}
_IDS = {"type": "array", "items": {"type": "integer"}}
_ITEM = {"type": "object", "properties": {
    "type": {"type": "string", "enum": list(_ITEM_TYPES)},
    "id": {"type": "integer", "description": "Catalog id of the service, product, fee or equipment."},
    "variant_id": {"description": "A product's pricing variant id."},
    "qty": {"type": "number"},
    "price": {"type": ["number", "null"], "description": "Override the unit price (null puts the catalog price back)."},
    "rate_type": {"type": "string", "enum": ["day", "half", "hourly", "ot"], "description": "Services only."},
    "notes": {"type": "string"},
    "name": {"type": "string", "description": "custom_fee only."},
    "amount": {"type": "number", "description": "custom_fee only."},
    "text": {"type": "string", "description": "note only."},
}, "required": ["type"]}
_CLIENT = {
    "client_type": {"type": "string", "enum": ["company", "contact"], "description": "Default company."},
    "company_id": _INT,
    "contact_id": {"type": "integer", "description": "The billed person (client_type contact) or the primary contact."},
    "project_id": _INT, "project_ids": _IDS,
    "custom_name": {"type": "string"}, "notes": {"type": "string"},
}
_EDIT = {"type": "object", "properties": {
    "op": {"type": "string", "enum": list(_EDIT_OPS)},
    "shift_id": {"type": "string"}, "position_id": {"type": "string"},
    "title": {"type": "string"}, "date": _DATE, "end_date": _DATE, "start_time": _TIME, "end_time": _TIME,
    "service_id": _INT, "count": {"type": "integer", "minimum": 1, "maximum": 20}, "crew_id": _INT,
    "fee": {"type": "number", "minimum": 0, "description": "add_flat_rate: what we pay, in dollars (default 0)."},
    "bill": {"type": "number", "minimum": 0, "description": "add_flat_rate: what the client pays, in dollars (default 0)."},
    "note": {"type": "string", "description": "add_flat_rate: the position's note."},
    "positions": {"type": "array", "items": {"type": "object", "properties": {"service_id": _INT, "count": _INT},
                                             "required": ["service_id"]}},
}, "required": ["op"]}
_PROJECT = {
    "name": {"type": "string"}, "company_id": _INT,
    "category": {"type": "string", "enum": ["Rental", "Labor", "Service", "Full Production"]},
    "start_date": _DATE, "end_date": _DATE, "venue": {"type": "string"}, "site_address": {"type": "string"},
    "site_use_company_address": {"type": "boolean"}, "site_instructions": {"type": "string"}, "contact_ids": _IDS,
    "budget": {"type": "object", "properties": {k: {"type": "number"} for k in ("lighting", "labor", "rentals", "misc")}},
}

# Edit tools that have the app email someone (crew), flagged openWorldHint.
EMAILING_TOOLS = frozenset({"confirm_crew", "send_crew_requests", "send_crew_portal_invite",
                            "send_schedule_change"})

WRITE_TOOLS = {
    "create_company": (tool_create_company, {
        "title": "Add a company",
        "description": "Add a client or vendor company, with the company form's defaults (client, status prospect, "
                       "not taxable). Refuses a name that already exists unless allow_duplicate.",
        "inputSchema": _schema({
            "name": {"type": "string"}, "is_client": {"type": "boolean"}, "is_vendor": {"type": "boolean"},
            "status": {"type": "string", "enum": ["active", "inactive", "one-time", "prospect"]},
            "address": {"type": "string"}, "city": {"type": "string"}, "state": {"type": "string"}, "zip": {"type": "string"},
            "taxable": {"type": "boolean"},
            "tax_exemption_reason": {"type": "string", "description": "QuickBooks exemption code when not taxable, e.g. 7 (educational)."},
            "website": {"type": "string"}, "notes": {"type": "string"}, "allow_duplicate": {"type": "boolean"},
        }, ["name"]),
    }),
    "create_contact": (tool_create_contact, {
        "title": "Add a client contact",
        "description": "Add a contact (a client's person). First and last name, email, phone and role are required, as "
                       "in the app's form. Refuses when a contact with the same name or email exists unless allow_duplicate.",
        "inputSchema": _schema({
            "first_name": {"type": "string"}, "last_name": {"type": "string"}, "email": {"type": "string"},
            "phone": {"type": "string"}, "role": {"type": "string"}, "company_ids": _IDS,
            "address": {"type": "string"}, "city": {"type": "string"}, "state": {"type": "string"}, "zip": {"type": "string"},
            "allow_duplicate": {"type": "boolean"},
        }, ["first_name", "last_name", "email", "phone", "role"]),
    }),
    "create_crew": (tool_create_crew, {
        "title": "Add a crew member",
        "description": "Add someone to the crew roster (active). Only the name is required. No crew portal invitation "
                       "is sent. Refuses when someone with the same name or email exists unless allow_duplicate.",
        "inputSchema": _schema({
            "first_name": {"type": "string"}, "last_name": {"type": "string"}, "email": {"type": "string"},
            "phone": {"type": "string"}, "role": {"type": "string"},
            "departments": {"type": "array", "items": {"type": "string"}},
            "roles": {"type": "array", "items": {"type": "string"}, "description": "Role codes from the rate card, e.g. L1, A1."},
            "notes": {"type": "string"}, "min_day_cost": {"type": "number"}, "allow_duplicate": {"type": "boolean"},
        }, ["first_name", "last_name"]),
    }),
    "update_crew": (tool_update_crew, {
        "title": "Update a crew member",
        "description": "Change an existing crew member's details as the Crew tab's Edit Crew Member saves them: name, "
                       "email, phone, title, departments, roles, notes, minimum day rate, active or inactive. Only the "
                       "fields given change; departments and roles replace the whole list. Phone is tidied like the "
                       "form, e.g. (214) 555-0142. Sends nothing. Setting someone inactive who still holds requested, "
                       "accepted or confirmed positions needs confirm_deactivate; their assignments stay. crew_id comes "
                       "from find_people.",
        "inputSchema": _schema({
            "crew_id": _INT, "first_name": {"type": "string"}, "last_name": {"type": "string"},
            "email": {"type": "string", "description": "Empty string clears it."},
            "phone": {"type": "string", "description": "Empty string clears it."},
            "role": {"type": "string", "description": "Title shown in the CRM."},
            "departments": {"type": "array", "items": {"type": "string"}},
            "roles": {"type": "array", "items": {"type": "string"}, "description": "Role codes from the rate card, e.g. L1, A1."},
            "notes": {"type": "string"}, "min_day_cost": {"type": "number"},
            "status": {"type": "string", "enum": ["active", "inactive"]},
            "confirm_deactivate": {"type": "boolean"},
        }, ["crew_id"]),
    }),
    "create_project": (tool_create_project, {
        "title": "Create a project",
        "description": "Create a job as the project form does: name, company and start date required; starts upcoming "
                       "with an empty schedule. Add days with edit_schedule.",
        "inputSchema": _schema(_PROJECT, ["name", "company_id", "start_date"]),
    }),
    "update_project": (tool_update_project, {
        "title": "Update a project",
        "description": "Change a project's details, status or dates. Status also moves itself: in-progress on the "
                       "start date, ended after the end date, completed once ended and fully invoiced. Refuses dates that would leave scheduled days "
                       "outside the project, and reports quotes priced on the old dates.",
        "inputSchema": _schema({"project_id": _INT, **_PROJECT,
                                "status": {"type": "string", "enum": ["upcoming", "in-progress", "ended", "completed"]}},
                               ["project_id"]),
    }),
    "edit_schedule": (tool_edit_schedule, {
        "title": "Edit a project's schedule",
        "description": "Apply schedule edits in order and save them like the Schedule Builder: add_shift (date, times, "
                       "positions by service_id), update_shift (title, date, times), add_positions, assign (crew_id to a "
                       "position; no request is sent), release (clear a position), add_flat_rate (open flat-rate "
                       "positions for the whole project by service_id, like the Schedule Builder's + Flat-rate position, "
                       "with optional fee, bill and note; nobody is put on them). Shift and position ids come from "
                       "get_crew_schedule; new ids are in touched. Cancelled calls and positions, and days signed off for payroll, are refused; "
                       "days paid in QuickBooks are refused by the app. Crew conflicts stop the save until confirm_conflicts. "
                       "Nothing is emailed: crew the app would notify are in crewToTell, and a moved shift's notice "
                       "(changedShifts) can be sent with send_schedule_change.",
        "inputSchema": _schema({"project_id": _INT, "edits": {"type": "array", "items": _EDIT},
                                "confirm_conflicts": {"type": "boolean"}}, ["project_id", "edits"]),
    }),
    "book_crew_directly": (tool_book_crew_directly, {
        "title": "Book crew directly",
        "description": "Confirm a crew member on positions they're assigned to (open or declined), the way Labor's "
                       "'Book directly' does: no email, positions confirmed, pay locked. Defaults to all their open "
                       "positions on the project; position_ids picks some.",
        "inputSchema": _schema({"project_id": _INT, "crew_id": _INT,
                                "position_ids": {"type": "array", "items": {"type": "string"}}},
                               ["project_id", "crew_id"]),
    }),
    "confirm_crew": (tool_confirm_crew, {
        "title": "Confirm accepted crew",
        "description": "Confirm a crew member on positions they accepted from a crew request, the way Labor's "
                       "Confirm & Notify does: positions go accepted → confirmed, pay is locked, and the app emails "
                       "them its standard confirmation (template crewConfirmed) listing their shifts. This is the one "
                       "edit tool that emails a crew member. Defaults to all their accepted positions on the project; "
                       "position_ids picks some. notify false confirms quietly with no email. dry_run reports what "
                       "would be confirmed and who would get the email for which shifts.",
        "inputSchema": _schema({"project_id": _INT, "crew_id": _INT,
                                "position_ids": {"type": "array", "items": {"type": "string"}},
                                "notify": {"type": "boolean", "description": "Send the app's confirmation email (default true)."}},
                               ["project_id", "crew_id"]),
    }),
    "withdraw_crew_request": (tool_withdraw_crew_request, {
        "title": "Withdraw a crew request",
        "description": "Withdraw a still-pending crew request and reopen its positions. The crew member isn't emailed.",
        "inputSchema": _schema({"request_id": _INT}, ["request_id"]),
    }),
    "send_crew_requests": (tool_send_crew_requests, {
        "title": "Send a crew request",
        "description": "Send a crew member a crew request for their shifts on a project, the way Labor's Send Crew "
                       "Requests does: one request covering every open position they're assigned to on the project's "
                       "dated shifts (and flat-rate positions), the positions go open → requested, and the app EMAILS "
                       "them its standard crew request (template crewRequest) with an Accept / Decline link. "
                       "position_ids picks some (open or declined). Needs an email on file. dry_run reports the shifts "
                       "and who would get the email without saving or sending.",
        "inputSchema": _schema({"project_id": _INT, "crew_id": _INT,
                                "position_ids": {"type": "array", "items": {"type": "string"}}},
                               ["project_id", "crew_id"]),
    }),
    "send_crew_portal_invite": (tool_send_crew_portal_invite, {
        "title": "Send a crew portal invitation",
        "description": "Invite a crew member to the crew portal, the way the crew form's Send invitation does: the "
                       "app EMAILS them its standard invitation to set a password and sign in, at the address on "
                       "file. A resend retires the earlier link. Refused when they already have portal access. "
                       "dry_run reports their portal status and who would get the email without sending.",
        "inputSchema": _schema({"crew_id": _INT}, ["crew_id"]),
    }),
    "send_schedule_change": (tool_send_schedule_change, {
        "title": "Send crew a schedule change",
        "description": "Email a crew member the app's standard schedule-change notice (template crewScheduleChanged) "
                       "for shifts whose date or times moved, the way the notify tray's Notify does after a schedule "
                       "save: it lists their requested, accepted or confirmed positions on those shifts with the "
                       "current date and times, and \"Updated from\" the previous ones where given. Pass each shift's "
                       "shift_id and its previous_date, previous_start_time and previous_end_time (edit_schedule's "
                       "crewToTell changedShifts carries them; a part left out is taken as unchanged; with none the "
                       "email lists the shift without what moved). Changes nothing on the schedule. Needs an email on "
                       "file. dry_run reports who would get the email for which shifts.",
        "inputSchema": _schema({"project_id": _INT, "crew_id": _INT,
                                "shifts": {"type": "array", "items": {"type": "object", "properties": {
                                    "shift_id": {"type": "string"}, "previous_date": _DATE,
                                    "previous_start_time": _TIME, "previous_end_time": _TIME},
                                    "required": ["shift_id"]}}},
                               ["project_id", "crew_id", "shifts"]),
    }),
    "create_quote": (tool_create_quote, {
        "title": "Create a draft quote",
        "description": "Start a draft quote for a company (or a person) linked to a project or with a custom name, "
                       "with the app's default terms, notes and expiry. Add lines with add_quote_items or "
                       "add_schedule_labor. Never sends anything.",
        "inputSchema": _schema({**_CLIENT, "custom_start_date": _DATE, "custom_end_date": _DATE, "expiry_date": _DATE}),
    }),
    "add_quote_items": (tool_add_quote_items, {
        "title": "Add lines to a draft quote",
        "description": "Add lines priced from the catalog the way the quote's Add Item picker does (services at this "
                       "client's rates, equipment for the section or project dates). Lines go into section_id, or the "
                       "section named section_label (created if new), or the first section.",
        "inputSchema": _schema({"quote_id": _INT, "section_id": {"type": "string"}, "section_label": {"type": "string"},
                                "items": {"type": "array", "items": _ITEM}}, ["quote_id", "items"]),
    }),
    "edit_quote_line": (tool_edit_quote_line, {
        "title": "Change a draft quote line",
        "description": "Change one line's qty, price (a fee's own amount, otherwise the adjusted price), rate type "
                       "(services), notes, or a note's text. Line ids come from this tool's results or get_quote.",
        "inputSchema": _schema({"quote_id": _INT, "line_id": {"type": "string"}, "qty": {"type": "number"},
                                "price": {"type": ["number", "null"]},
                                "rate_type": {"type": "string", "enum": ["day", "half", "hourly", "ot"]},
                                "notes": {"type": "string"}, "text": {"type": "string"}}, ["quote_id", "line_id"]),
    }),
    "add_quote_note": (tool_add_quote_note, {
        "title": "Add a note to a sent or accepted quote",
        "description": "Put a note line (for example a client's PO number) at the top of a quote that is sent, "
                       "accepted or converted, which the other quote tools can't change. Only the note is added: "
                       "no price, qty, discount, date or status change, totals stay the same, and nothing is sent. "
                       "For a draft use add_quote_items with a note line.",
        "inputSchema": _schema({"quote_id": _INT, "text": {"type": "string"}}, ["quote_id", "text"]),
    }),
    "update_quote": (tool_update_quote, {
        "title": "Update a draft quote",
        "description": "Change a draft quote's custom name, notes, expiry date or overall discount "
                       "(none, percent, amount, or target total).",
        "inputSchema": _schema({"quote_id": _INT, "custom_name": {"type": "string"}, "notes": {"type": "string"},
                                "expiry_date": _DATE,
                                "discount": {"type": "object", "properties": {"type": {"type": "string", "enum": list(_DISCOUNTS)},
                                                                               "value": {"type": "number"}}}},
                               ["quote_id"]),
    }),
    "add_schedule_labor": (tool_add_schedule_labor, {
        "title": "Bill a project's schedule",
        "description": "Price the project's saved schedule into labor lines, as the Schedule Builder's Send to "
                       "Quote / Invoice does, onto a new draft or an existing draft for the same company (target_id). "
                       "Refuses a draft that already carries this project's labor unless append_anyway.",
        "inputSchema": _schema({"project_id": _INT, "document": {"type": "string", "enum": ["quote", "invoice"]},
                                "grouping": {"type": "string", "enum": ["department", "one"]}, "target_id": _INT,
                                "append_anyway": {"type": "boolean"}}, ["project_id"]),
    }),
    "create_invoice_from_quote": (tool_create_invoice_from_quote, {
        "title": "Invoice an accepted quote",
        "description": "Create Invoice on an accepted quote: bills its delivered, not-yet-invoiced lines onto a new draft "
                       "invoice (or a draft for the same client, target_invoice_id) and marks them invoiced on the quote. "
                       "mark_all_delivered first marks every line delivered, as Mark All Delivered does. Never sends.",
        "inputSchema": _schema({"quote_id": _INT, "target_invoice_id": _INT, "mark_all_delivered": {"type": "boolean"}},
                               ["quote_id"]),
    }),
    "create_invoice": (tool_create_invoice, {
        "title": "Create a blank draft invoice",
        "description": "Start a blank draft invoice with the app's default terms and notes; due date is the invoice "
                       "date plus the payment terms unless given. Add lines with add_invoice_items. Never sends.",
        "inputSchema": _schema({**_CLIENT, "invoice_date": _DATE, "due_date": _DATE}),
    }),
    "add_invoice_items": (tool_add_invoice_items, {
        "title": "Add lines to a draft invoice",
        "description": "Add catalog lines to a draft invoice the way its Add Item picker does.",
        "inputSchema": _schema({"invoice_id": _INT, "section_id": {"type": "string"}, "section_label": {"type": "string"},
                                "items": {"type": "array", "items": _ITEM}}, ["invoice_id", "items"]),
    }),
    "edit_invoice_line": (tool_edit_invoice_line, {
        "title": "Change a draft invoice line",
        "description": "Change one line on a draft invoice. Lines drawn from a quote keep their qty and price; change "
                       "those in the app so the quote's invoiced count follows.",
        "inputSchema": _schema({"invoice_id": _INT, "line_id": {"type": "string"}, "qty": {"type": "number"},
                                "price": {"type": ["number", "null"]},
                                "rate_type": {"type": "string", "enum": ["day", "half", "hourly", "ot"]},
                                "notes": {"type": "string"}, "text": {"type": "string"}}, ["invoice_id", "line_id"]),
    }),
}
