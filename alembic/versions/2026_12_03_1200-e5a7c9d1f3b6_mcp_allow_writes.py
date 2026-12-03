"""claude connector: per-connection "Allow edits" switch

Revision ID: e5a7c9d1f3b6
Revises: d4f6a8c0e2b4
Create Date: 2026-12-03 12:00:00.000000

mcp_grants.allow_writes — whether this approved connection may use the
connector's edit tools (backend/mcp_writes.py). Off for every existing and new
connection until an admin turns it on in Settings → Claude Connector.

Additive + reversible. Idempotent so a DB already carrying the column heals to
head instead of crash-looping.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'e5a7c9d1f3b6'
down_revision: Union[str, None] = 'd4f6a8c0e2b4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("mcp_grants")}
    if "allow_writes" not in cols:
        with op.batch_alter_table('mcp_grants', schema=None) as batch_op:
            batch_op.add_column(sa.Column('allow_writes', sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    bind = op.get_bind()
    cols = {c["name"] for c in sa.inspect(bind).get_columns("mcp_grants")}
    if "allow_writes" in cols:
        with op.batch_alter_table('mcp_grants', schema=None) as batch_op:
            batch_op.drop_column('allow_writes')
