"""data: put the client back on the Allen quotes' client history entries

Revision ID: f6b8d0e2a4c7
Revises: e5a7c9d1f3b6
Create Date: 2026-12-04 12:00:00.000000

Every save used to re-attribute a document's whole history to the saver
(backend/routes/api.py _stamp_activity, fixed alongside this). On Dec 3 a save
of quotes 66 and 67 (Q-2026-066, Q-2026-067) put the producer's name on the
client's own entries. This puts back what the app writes for them:

  - recipient_opened / recipient_downloaded_pdf: the recipient's email, which
    each entry's own message carries ("... by <email>"), and no user id
    (backend/routes/view.py _stamp_tracked_open).
  - client_accepted: the name the client gave when accepting, "Russell
    Caudle", and no user id (view.py post_accept).

Touches only those two quotes, and only when their history shows the Allen ISD
recipient, so it is a no-op on any other database. No other entry or field
changes. Idempotent. Downgrade is a no-op: the old values were wrong.
"""
import json
import re
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'f6b8d0e2a4c7'
down_revision: Union[str, None] = 'e5a7c9d1f3b6'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

QUOTE_IDS = (66, 67)
RECIPIENT = "russell.caudle@allenisd.org"
ACCEPTED_BY = "Russell Caudle"
_BY_EMAIL = re.compile(r" by (\S+@\S+)\s*$")


def restore(activity):
    """The activity list with the client's entries re-attributed, and the
    number of entries changed. Pure, so tests can drive it directly."""
    if not isinstance(activity, list):
        return activity, 0
    recipient_seen = any(
        isinstance(e, dict) and e.get("type") in ("recipient_opened", "recipient_downloaded_pdf")
        and (_BY_EMAIL.search(e.get("message") or "") or [None, None])[1] == RECIPIENT
        for e in activity)
    if not recipient_seen:
        return activity, 0
    out, changed = [], 0
    for e in activity:
        if not isinstance(e, dict):
            out.append(e)
            continue
        want = None
        if e.get("type") in ("recipient_opened", "recipient_downloaded_pdf"):
            m = _BY_EMAIL.search(e.get("message") or "")
            if m:
                want = m.group(1)
        elif e.get("type") == "client_accepted":
            want = ACCEPTED_BY
        if want is not None and (e.get("user") != want or e.get("userId") is not None):
            e = dict(e, user=want, userId=None)
            changed += 1
        out.append(e)
    return out, changed


def upgrade() -> None:
    bind = op.get_bind()
    quotes = sa.table("quotes", sa.column("id", sa.Integer), sa.column("activity", sa.JSON))
    for qid in QUOTE_IDS:
        row = bind.execute(sa.select(quotes.c.activity).where(quotes.c.id == qid)).first()
        if row is None:
            continue
        activity = row[0]
        if isinstance(activity, str):
            activity = json.loads(activity)
        fixed, changed = restore(activity)
        if changed:
            bind.execute(quotes.update().where(quotes.c.id == qid).values(activity=fixed))
            print(f"[LTP] restored client attribution on {changed} history entr"
                  f"{'y' if changed == 1 else 'ies'} of quote {qid}", flush=True)


def downgrade() -> None:
    pass
