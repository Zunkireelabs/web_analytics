"""keyword_predictions.outcome: did the keyword grow in its target week ('happened' / 'did_not_happen', NULL until scored).

Additive and idempotent: one nullable column, no existing row changes.

Revision ID: 0044
Revises: 0043
"""
from typing import Sequence, Union

from alembic import op

revision: str = "0044"
down_revision: Union[str, None] = "0043"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("ALTER TABLE keyword_predictions ADD COLUMN IF NOT EXISTS outcome TEXT")


def downgrade() -> None:
    op.execute("ALTER TABLE keyword_predictions DROP COLUMN IF EXISTS outcome")
