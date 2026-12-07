"""data: reopen two PAY-26-24 payout bills whose QuickBooks payment was cancelled

Revision ID: a8c0e2f4b6d8
Revises: f6b8d0e2a4c7
Create Date: 2026-12-07 12:00:00.000000

The bill-payment poller (backend/qbo_bill_poll.py) stamps qb_paid_at once a
payout bill's QuickBooks Balance reaches 0, and then stops checking it. On
Dec 7 the producer cancelled the QuickBooks payment on two Nov 23 - Dec 6
payout bills (PAY-26-24) because the Hockaday Hocketts flat-rate fee had been
left off; QuickBooks shows both open again (bill 3429 $1,830.00, bill 3433
$700.00), but the app still reads them as paid, so the Payouts export refuses
to push the corrected bills.

This clears the paid state on exactly those two rows, as the poller would have
left them while open: qb_paid_at NULL, qb_balance back to the bill total,
qb_last_checked_at NULL (so the poller checks them first next cycle), plus a
history entry. Matched on crew member, period and QuickBooks bill id, and only
while still paid, so it is a no-op on any other database and idempotent.
The old values are printed to the deploy log; downgrade is a no-op.
"""
import json
import secrets
from datetime import datetime, timezone
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'a8c0e2f4b6d8'
down_revision: Union[str, None] = 'f6b8d0e2a4c7'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

PERIOD = ("2026-11-23", "2026-12-06")
# (contact_id, QuickBooks bill id): Christian Chandler, Charles Seals.
BILLS = ((5, "3429"), (12, "3433"))


def reopen_entry(now):
    return {"id": "qbp-" + secrets.token_urlsafe(6), "date": now.strftime("%Y-%m-%d"),
            "time": now.strftime("%H:%M"), "type": "qbo_payout_reopened", "user": "QuickBooks",
            "userId": None,
            "message": "Payment cancelled in QuickBooks; bill reopened so the payout can be re-exported",
            "changes": [{"cat": "Status", "detail": "Paid → Open"}]}


def upgrade() -> None:
    bind = op.get_bind()
    pb = sa.table("payout_bills", sa.column("id", sa.Integer), sa.column("contact_id", sa.Integer),
                  sa.column("period_start", sa.String), sa.column("period_end", sa.String),
                  sa.column("doc_number", sa.String), sa.column("qb_bill_id", sa.String),
                  sa.column("qb_total_amt", sa.Float), sa.column("qb_balance", sa.Float),
                  sa.column("qb_paid_at", sa.DateTime(timezone=True)),
                  sa.column("qb_last_checked_at", sa.DateTime(timezone=True)),
                  sa.column("activity", sa.JSON))
    for contact_id, bill_id in BILLS:
        row = bind.execute(sa.select(pb.c.id, pb.c.doc_number, pb.c.qb_total_amt, pb.c.qb_balance,
                                     pb.c.qb_paid_at, pb.c.qb_last_checked_at, pb.c.activity).where(
            pb.c.contact_id == contact_id, pb.c.period_start == PERIOD[0], pb.c.period_end == PERIOD[1],
            pb.c.qb_bill_id == bill_id, pb.c.qb_paid_at.isnot(None))).first()
        if row is None:
            continue
        print(f"[LTP] reopening payout bill row {row.id} ({row.doc_number}, QB bill {bill_id}, contact "
              f"{contact_id}); was qb_paid_at={row.qb_paid_at!s} qb_balance={row.qb_balance!r} "
              f"qb_total_amt={row.qb_total_amt!r} qb_last_checked_at={row.qb_last_checked_at!s}", flush=True)
        activity = row.activity
        if isinstance(activity, str):
            activity = json.loads(activity)
        activity = list(activity or []) + [reopen_entry(datetime.now(timezone.utc))]
        bind.execute(pb.update().where(pb.c.id == row.id).values(
            qb_paid_at=None, qb_balance=row.qb_total_amt, qb_last_checked_at=None, activity=activity))


def downgrade() -> None:
    pass
