"""project completion hold (a reopened project is not auto-completed again)

Revision ID: b9d1f3a5c7e9
Revises: a8c0e2f4b6d8
Create Date: 2026-12-29 12:00:00.000000

Adds projects.completion_hold: set when someone reopens a completed project, so
the 100%-billed rule in backend/project_status.py does not complete it again.

Additive + reversible. Idempotent add, like the other project flags.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'b9d1f3a5c7e9'
down_revision: Union[str, None] = 'a8c0e2f4b6d8'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _columns() -> set:
    return {c["name"] for c in sa.inspect(op.get_bind()).get_columns("projects")}


def upgrade() -> None:
    if "completion_hold" not in _columns():
        op.add_column("projects", sa.Column("completion_hold", sa.Boolean(), nullable=True, server_default="0"))


def downgrade() -> None:
    if "completion_hold" in _columns():
        op.drop_column("projects", "completion_hold")
