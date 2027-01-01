"""stored quote and invoice numbers, restarting each year

Revision ID: c1e3a5b7d9f2
Revises: b9d1f3a5c7e9
Create Date: 2027-01-01 12:00:00.000000

Adds quotes.doc_number and invoices.doc_number ("2026-070"). The number used to
be worked out on the fly from a date and the row id; quotes reached the app
without their date, so on January 1 every quote read as 2027.

Backfill: a document from 2026 or earlier keeps exactly the number it was sent
under (its year and its id). From 2027 on, each year counts from 001 in the
order the documents were created.
"""
from datetime import datetime, timezone
from typing import Sequence, Union
from zoneinfo import ZoneInfo

from alembic import op
import sqlalchemy as sa


revision: str = 'c1e3a5b7d9f2'
down_revision: Union[str, None] = 'b9d1f3a5c7e9'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

_TZ = ZoneInfo("America/Chicago")
_FIRST_RESTART = 2027


def _year(*candidates) -> int:
    """The year of the first usable date; timestamps are read in Central."""
    for c in candidates:
        if isinstance(c, datetime):
            return (c if c.tzinfo else c.replace(tzinfo=timezone.utc)).astimezone(_TZ).year
        if isinstance(c, str) and c[:4].isdigit() and c[4:5] == "-":
            return int(c[:4])
    return datetime.now(_TZ).year


def _backfill(table: str) -> None:
    bind = op.get_bind()
    date_col = "invoice_date" if table == "invoices" else "sent_date"
    t = sa.table(table, sa.column("id", sa.Integer), sa.column("doc_number", sa.String),
                 sa.column(date_col, sa.String), sa.column("created_at", sa.DateTime(timezone=True)))
    rows = bind.execute(sa.select(t.c.id, t.c[date_col], t.c.created_at).order_by(t.c.id)).all()
    counts: dict = {}
    for rid, day, created in rows:
        year = _year(day, created) if table == "invoices" else _year(created, day)
        seq = rid
        if year >= _FIRST_RESTART:
            seq = counts[year] = counts.get(year, 0) + 1
        bind.execute(t.update().where(t.c.id == rid).values(doc_number=f"{year}-{seq:03d}"))


def upgrade() -> None:
    for table in ("quotes", "invoices"):
        cols = {c["name"] for c in sa.inspect(op.get_bind()).get_columns(table)}
        if "doc_number" not in cols:
            op.add_column(table, sa.Column("doc_number", sa.String(length=20), nullable=True))
        _backfill(table)
        names = {i["name"] for i in sa.inspect(op.get_bind()).get_indexes(table)}
        if f"ix_{table}_doc_number" not in names:
            op.create_index(f"ix_{table}_doc_number", table, ["doc_number"], unique=True)


def downgrade() -> None:
    for table in ("quotes", "invoices"):
        op.drop_index(f"ix_{table}_doc_number", table_name=table)
        op.drop_column(table, "doc_number")
