"""claude connector: mcp_clients, mcp_grants, mcp_tokens

Revision ID: d4f6a8c0e2b4
Revises: c3e5a7b9d1f3
Create Date: 2026-12-02 12:00:00.000000

The OAuth 2.1 sign-in behind the read-only Claude connector (README.md
"Claude connector", docs/CLAUDE_CONNECTOR.md):

  mcp_clients   clients registered through Dynamic Client Registration
  mcp_grants    one row per approved connection; revoking it kills its tokens
  mcp_tokens    hashed authorization codes, access and refresh tokens

Additive + reversible. Idempotent create so a DB already carrying a table heals
to head instead of crash-looping.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


# revision identifiers, used by Alembic.
revision: str = 'd4f6a8c0e2b4'
down_revision: Union[str, None] = 'c3e5a7b9d1f3'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    tables = set(sa.inspect(bind).get_table_names())

    if "mcp_clients" not in tables:
        op.create_table(
            'mcp_clients',
            sa.Column('client_id', sa.String(length=64), nullable=False),
            sa.Column('client_name', sa.String(length=120), nullable=False, server_default=''),
            sa.Column('redirect_uris', sa.JSON(), nullable=True),
            sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=True),
            sa.PrimaryKeyConstraint('client_id'),
        )

    if "mcp_grants" not in tables:
        op.create_table(
            'mcp_grants',
            sa.Column('id', sa.Integer(), nullable=False),
            sa.Column('user_id', sa.Integer(), nullable=False),
            sa.Column('client_id', sa.String(length=64), nullable=False),
            sa.Column('scope', sa.String(length=100), nullable=False, server_default='ltp.read'),
            sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=True),
            sa.Column('last_used_at', sa.DateTime(timezone=True), nullable=True),
            sa.Column('revoked_at', sa.DateTime(timezone=True), nullable=True),
            sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['client_id'], ['mcp_clients.client_id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('id'),
        )
        with op.batch_alter_table('mcp_grants', schema=None) as batch_op:
            batch_op.create_index(batch_op.f('ix_mcp_grants_id'), ['id'], unique=False)
            batch_op.create_index(batch_op.f('ix_mcp_grants_user_id'), ['user_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_mcp_grants_client_id'), ['client_id'], unique=False)

    if "mcp_tokens" not in tables:
        op.create_table(
            'mcp_tokens',
            sa.Column('token_hash', sa.String(length=64), nullable=False),
            sa.Column('kind', sa.String(length=10), nullable=False),
            sa.Column('grant_id', sa.Integer(), nullable=True),
            sa.Column('user_id', sa.Integer(), nullable=True),
            sa.Column('client_id', sa.String(length=64), nullable=True),
            sa.Column('redirect_uri', sa.Text(), nullable=True),
            sa.Column('code_challenge', sa.String(length=128), nullable=True),
            sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
            sa.Column('consumed_at', sa.DateTime(timezone=True), nullable=True),
            sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=True),
            sa.ForeignKeyConstraint(['grant_id'], ['mcp_grants.id'], ondelete='CASCADE'),
            sa.ForeignKeyConstraint(['user_id'], ['users.id'], ondelete='CASCADE'),
            sa.PrimaryKeyConstraint('token_hash'),
        )
        with op.batch_alter_table('mcp_tokens', schema=None) as batch_op:
            batch_op.create_index(batch_op.f('ix_mcp_tokens_grant_id'), ['grant_id'], unique=False)
            batch_op.create_index(batch_op.f('ix_mcp_tokens_expires_at'), ['expires_at'], unique=False)


def downgrade() -> None:
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    for name in ("mcp_tokens", "mcp_grants", "mcp_clients"):
        if name in tables:
            op.drop_table(name)
