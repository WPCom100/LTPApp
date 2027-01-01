"""Quote and invoice numbers: "2027-001", restarting at 001 each calendar year.

The number is stored (`doc_number` on both tables) and given once, when the
document is created. It is never worked out again from today's date or from the
row id, so a document keeps its number when the year turns or its date is
edited. The "Q-" / "INV-" prefix is added where it is shown
(pdf_generator.doc_ref, domain-docs.js LTP_QUOTE_REF / LTP_INVOICE_REF).

A quote belongs to the year it was created in, an invoice to the year of its
invoice date at creation. components/domain-docs.js::LTP_nextDocNumber mirrors
`next_number` so the app can show the number before the save comes back; what
the server stores wins.
"""
import re

from sqlalchemy import select, text

from backend import models
from backend.business_time import business_today

_NUMBER_RE = re.compile(r"^(\d{4})-(\d+)$")
# Any fixed key works; it only has to differ from the app's other locks.
_LOCK_KEY = 720271


def next_number(taken, year: str) -> str:
    """The number after the highest one `taken` already holds for `year`."""
    top = 0
    for number in taken:
        m = _NUMBER_RE.match(number or "")
        if m and m.group(1) == year:
            top = max(top, int(m.group(2)))
    return f"{year}-{top + 1:03d}"


def year_for(kind: str, invoice_date: str | None = None) -> str:
    d = invoice_date if kind == "invoice" else None
    return d[:4] if d and re.match(r"^\d{4}-", d) else business_today()[:4]


async def assign(db, row) -> None:
    """Give a new Quote or Invoice its number. Call before it is flushed."""
    kind = "invoice" if isinstance(row, models.Invoice) else "quote"
    model = type(row)
    # Two documents created at once must not read the same highest number. The
    # lock is held until this transaction ends. SQLite (local, tests) has one
    # writer and no such lock.
    if db.get_bind().dialect.name == "postgresql":
        await db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _LOCK_KEY})
    year = year_for(kind, getattr(row, "invoice_date", None))
    taken = await db.execute(select(model.doc_number).where(model.doc_number.like(f"{year}-%")))
    row.doc_number = next_number(taken.scalars().all(), year)
