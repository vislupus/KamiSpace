"""personal preferences, comments, the map of headings, wide databases

Revision ID: 0004
Revises: 0003
Create Date: 2026-12-10
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision: str = "0004"
down_revision: str | None = "0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table("users", schema=None) as batch_op:
        batch_op.add_column(sa.Column("prefs", sa.JSON(), nullable=True))
    with op.batch_alter_table("pages", schema=None) as batch_op:
        batch_op.add_column(
            sa.Column("show_toc", sa.Boolean(), nullable=False, server_default=sa.true())
        )
    # A database opened as a page uses the whole width (it can be made narrow
    # again in the page's appearance settings).
    op.execute("UPDATE pages SET full_width = 1 WHERE kind = 'database'")
    op.create_table(
        "comments",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("page_id", sa.Integer(), nullable=False),
        sa.Column("thread", sa.String(length=24), nullable=False),
        sa.Column("kind", sa.String(length=8), nullable=False),
        sa.Column("quote", sa.String(length=300), nullable=True),
        sa.Column("author_id", sa.Integer(), nullable=True),
        sa.Column("body", sa.String(length=4000), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("edited_at", sa.DateTime(), nullable=True),
        sa.Column("resolved_at", sa.DateTime(), nullable=True),
        sa.Column("resolved_by", sa.Integer(), nullable=True),
        sa.ForeignKeyConstraint(["page_id"], ["pages.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["author_id"], ["users.id"], ondelete="SET NULL"),
        sa.ForeignKeyConstraint(["resolved_by"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index("ix_comments_page_id", "comments", ["page_id"])
    op.create_index("ix_comments_thread", "comments", ["page_id", "thread"])


def downgrade() -> None:
    op.drop_index("ix_comments_thread", table_name="comments")
    op.drop_index("ix_comments_page_id", table_name="comments")
    op.drop_table("comments")
    with op.batch_alter_table("pages", schema=None) as batch_op:
        batch_op.drop_column("show_toc")
    with op.batch_alter_table("users", schema=None) as batch_op:
        batch_op.drop_column("prefs")
