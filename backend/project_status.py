"""Project statuses that move themselves.

    upcoming ──start date arrives──▶ in-progress ──end date passes──▶ ended
    ended ──100% billed──▶ completed

`settle` applies whatever is due. It runs inside the write that could have
made a move due (a project, quote or invoice save, an email send) and every few
minutes from `loop` (backend/main.py), which is what turns the calendar page.

The rules:
  * Moves only go FORWARD, so a project started early by hand stays started.
    The one step back is a date edit: a project whose status was the one its
    old dates implied follows its new dates (`follow_dates`).
  * A project completes only once it has ended, so a job billed up front stays
    upcoming / in progress until it is over.
  * completed and cancelled are final here. Someone who reopens a completed
    project has overruled the billing rule, so it is never completed
    automatically again (projects.completion_hold) until they complete it.
  * Internal projects (manual shifts) are not client jobs and are left alone.

"Billed" means invoiced and issued, not paid — see `fully_billed`.
"""
import asyncio

from sqlalchemy import or_, select

from backend import models
from backend.business_time import business_today
from backend.env import env_int
from backend.routes._shared import doc_project_ids

SWEEP_INTERVAL = env_int("LTP_PROJECT_STATUS_INTERVAL_SECONDS", 600, minimum=30)

_ORDER = {"upcoming": 0, "in-progress": 1, "ended": 2}
_QTY_EPSILON = 1e-5   # quantities carry 5 decimals (LTP_quoteToInvoiceDraft)


def date_status(start, end, today: str) -> str:
    """The status the dates alone imply. No dates: upcoming."""
    start = (start or "").strip()
    end = (end or "").strip() or start
    if end and end < today:
        return "ended"
    if start and start <= today:
        return "in-progress"
    return "upcoming"


def _num(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _lines_for(doc, project_id: int) -> list[dict]:
    """The document's priced lines that bill `project_id`. A shared document
    names the job on each section; a section naming none (or one the document
    no longer lists) belongs to the primary project."""
    ids = doc_project_ids(doc)
    primary = ids[0] if ids else None
    out = []
    for sec in doc.sections or []:
        if not isinstance(sec, dict):
            continue
        owner = sec.get("projectId")
        if owner not in ids:
            owner = primary
        if owner == project_id:
            out += [it for it in sec.get("items") or []
                    if isinstance(it, dict) and it.get("type") != "note"]
    return out


def fully_billed(project_id: int, quotes, invoices) -> bool:
    """Is everything agreed for this project on an invoice that has gone out?

      * something was billed: an issued invoice, or a quote closed as converted
        (which is also how work invoiced outside the app is recorded);
      * no draft invoice still holds lines for it;
      * no quote is waiting for the client's answer;
      * every line of an accepted quote is invoiced in full.
    """
    billed = False
    for inv in invoices:
        if (inv.status or "draft") != "draft":
            billed = True
        elif _lines_for(inv, project_id):
            return False
    for q in quotes:
        if q.status == "converted":
            billed = True
        elif q.status == "sent":
            return False
        elif q.status == "accepted":
            if any(_num(it.get("invoicedQty")) + _QTY_EPSILON < _num(it.get("qty"))
                   for it in _lines_for(q, project_id)):
                return False
    return billed


async def _docs_for(db, model, project_ids: set) -> list:
    """Quotes or invoices linked to any of `project_ids`. The links are read
    first so only the matching documents' line items are loaded."""
    links = (await db.execute(select(model.id, model.project_id, model.project_ids))).all()
    want = [r.id for r in links if project_ids & set(doc_project_ids(r))]
    if not want:
        return []
    return list((await db.execute(select(model).where(model.id.in_(want)))).scalars().all())


def follow_dates(project, before: tuple, today: str | None = None) -> None:
    """A project edit changed the dates: if the status was the one the old
    dates implied, and this edit did not also pick a status, move it to the one
    the new dates imply. `before` is (status, start_date, end_date)."""
    status, start, end = before
    if (project.start_date, project.end_date) == (start, end) or project.status != status:
        return
    today = today or business_today()
    if status in _ORDER and status == date_status(start, end, today):
        project.status = date_status(project.start_date, project.end_date, today)


def note_manual_change(project, before_status) -> None:
    """Remember a reopen; forget it once the project is completed again."""
    if project.status == "completed":
        project.completion_hold = False
    elif before_status == "completed":
        project.completion_hold = True


async def settle(db, project_ids=None, today: str | None = None) -> list[tuple]:
    """Apply every move that is due, to `project_ids` or to all projects.
    Returns [(id, from, to)]; the caller commits and publishes."""
    P = models.Project
    q = select(P).where(or_(P.status.in_(list(_ORDER)), P.status.is_(None), P.status == ""))
    if project_ids is not None:
        ids = {i for i in project_ids if i is not None}
        if not ids:
            return []
        q = q.where(P.id.in_(ids))
    today = today or business_today()
    was, ended = {}, []
    for p in (await db.execute(q)).scalars().all():
        if p.internal:
            continue
        cur = p.status or "upcoming"
        due = date_status(p.start_date, p.end_date, today)
        new = due if _ORDER[due] > _ORDER[cur] else cur
        was[p.id] = (p, cur)
        if new != cur:
            p.status = new
        if new == "ended" and not p.completion_hold:
            ended.append(p)
    if ended:
        wanted = {p.id for p in ended}
        quotes = await _docs_for(db, models.Quote, wanted)
        invoices = await _docs_for(db, models.Invoice, wanted)
        for p in ended:
            if fully_billed(p.id, [d for d in quotes if p.id in doc_project_ids(d)],
                            [d for d in invoices if p.id in doc_project_ids(d)]):
                p.status = "completed"
    moved = [(pid, cur, p.status) for pid, (p, cur) in was.items() if (p.status or "upcoming") != cur]
    if moved:
        await db.flush()
        print("[LTP] project-status: " + ", ".join(f"{i} {a} → {b}" for i, a, b in moved), flush=True)
    return moved


async def loop(session_factory) -> None:
    """Background task started by lifespan(): settle everything, sleep, repeat.
    Live sync's own sweep tells open windows about the rows that moved."""
    while True:
        try:
            async with session_factory() as db:
                if await settle(db):
                    await db.commit()
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001 — a transient blip must not end the loop
            print(f"[LTP] project-status error (will retry next interval): {e}", flush=True)
        await asyncio.sleep(SWEEP_INTERVAL)
