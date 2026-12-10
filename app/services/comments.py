"""Comments: discussions about a page, or about a passage of its text.

Reading a discussion needs access to the page; taking part needs the right to
edit it. A comment can be changed by its author only, and removed by its
author or by somebody who manages the page.
"""

from __future__ import annotations

import re
import secrets
from typing import Any

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from app.db import utcnow
from app.errors import Forbidden, NotFound, ValidationFailed
from app.models import ROLE_EDITOR, ROLE_OWNER, ROLE_VIEWER, Comment, Page
from app.services import pages
from app.services.permissions import Access, role_at_least

MAX_BODY = 4000
MAX_QUOTE = 300
MAX_PER_PAGE = 2000
_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{4,24}$")


def new_key() -> str:
    return "c" + secrets.token_hex(6)


def _body(value: str) -> str:
    text = value.replace("\r\n", "\n").strip()
    if not text:
        raise ValidationFailed("A comment needs some text")
    return text[:MAX_BODY]


def _page(access: Access, page_id: int, role: str = ROLE_VIEWER) -> Page:
    return access.require_page(page_id, role)


def list_threads(db: Session, access: Access, page_id: int) -> dict[str, Any]:
    page = _page(access, page_id)
    role = access.page_role(page.id)
    rows = list(
        db.execute(
            select(Comment)
            .where(Comment.page_id == page.id)
            .order_by(Comment.created_at, Comment.id)
        ).scalars()
    )
    names = pages.user_names(db, {row.author_id for row in rows})
    manages = role_at_least(role, ROLE_OWNER)
    threads: dict[str, dict[str, Any]] = {}
    for row in rows:
        thread = threads.get(row.thread)
        if thread is None:
            thread = threads[row.thread] = {
                "key": row.thread,
                "kind": row.kind,
                "quote": row.quote,
                "resolved": row.resolved_at is not None,
                "comments": [],
            }
        mine = row.author_id == access.user.id
        thread["comments"].append(
            {
                "id": row.id,
                "author_id": row.author_id,
                "author": names.get(row.author_id) if row.author_id else None,
                "body": row.body,
                "created_at": row.created_at.isoformat(),
                "edited": row.edited_at is not None,
                "can_edit": mine,
                "can_delete": mine or manages,
            }
        )
    return {
        "threads": list(threads.values()),
        "can_comment": role_at_least(role, ROLE_EDITOR) and page.deleted_at is None,
    }


def add_comment(
    db: Session,
    access: Access,
    page_id: int,
    *,
    body: str,
    thread: str | None = None,
    kind: str = "page",
    quote: str | None = None,
) -> Comment:
    page = _page(access, page_id, ROLE_EDITOR)
    text = _body(body)
    total = db.execute(
        select(func.count()).select_from(Comment).where(Comment.page_id == page.id)
    ).scalar_one()
    if total >= MAX_PER_PAGE:
        raise ValidationFailed("This page has too many comments")
    first = None
    if thread is not None:
        if not _KEY_RE.match(thread):
            raise ValidationFailed("Unknown discussion")
        first = db.execute(
            select(Comment)
            .where(Comment.page_id == page.id, Comment.thread == thread)
            .order_by(Comment.id)
            .limit(1)
        ).scalar_one_or_none()
    if first is not None:
        # A reply: it belongs to the discussion as it was started, and a
        # resolved discussion that gets an answer is open again.
        kind, quote = first.kind, first.quote
        db.execute(
            update(Comment)
            .where(Comment.page_id == page.id, Comment.thread == thread)
            .values(resolved_at=None, resolved_by=None)
        )
    else:
        kind = "text" if kind == "text" else "page"
        quote = " ".join(quote.split())[:MAX_QUOTE] or None if isinstance(quote, str) else None
        if kind == "page":
            quote = None
    comment = Comment(
        page_id=page.id,
        thread=thread or new_key(),
        kind=kind,
        quote=quote,
        author_id=access.user.id,
        body=text,
    )
    db.add(comment)
    db.flush()
    return comment


def _own(db: Session, access: Access, comment_id: int) -> tuple[Comment, str | None]:
    comment = db.get(Comment, comment_id)
    if comment is None or not access.can_view(comment.page_id):
        raise NotFound("Comment not found")
    return comment, access.page_role(comment.page_id)


def edit_comment(db: Session, access: Access, comment_id: int, body: str) -> Comment:
    comment, _role = _own(db, access, comment_id)
    if comment.author_id != access.user.id:
        raise Forbidden("Only the author can change a comment")
    comment.body = _body(body)
    comment.edited_at = utcnow()
    db.flush()
    return comment


def delete_comment(db: Session, access: Access, comment_id: int) -> int:
    comment, role = _own(db, access, comment_id)
    if comment.author_id != access.user.id and not role_at_least(role, ROLE_OWNER):
        raise Forbidden("Only the author or an owner of the page can delete a comment")
    page_id = comment.page_id
    db.delete(comment)
    db.flush()
    return page_id


def resolve_thread(db: Session, access: Access, page_id: int, thread: str, resolved: bool) -> None:
    page = _page(access, page_id, ROLE_EDITOR)
    found = db.execute(
        update(Comment)
        .where(Comment.page_id == page.id, Comment.thread == thread)
        .values(
            resolved_at=utcnow() if resolved else None,
            resolved_by=access.user.id if resolved else None,
        )
    ).rowcount
    if not found:
        raise NotFound("Discussion not found")
    db.flush()


def delete_thread(db: Session, access: Access, page_id: int, thread: str) -> None:
    """Remove a whole discussion (somebody who manages the page, or its only author)."""
    page = _page(access, page_id, ROLE_EDITOR)
    authors = set(
        db.execute(
            select(Comment.author_id).where(Comment.page_id == page.id, Comment.thread == thread)
        ).scalars()
    )
    if not authors:
        raise NotFound("Discussion not found")
    if authors != {access.user.id} and not access.can_manage(page.id):
        raise Forbidden("Only an owner of the page can delete other people's comments")
    db.execute(delete(Comment).where(Comment.page_id == page.id, Comment.thread == thread))
    db.flush()


def open_counts(db: Session, page_ids: list[int]) -> dict[int, int]:
    """How many comments of open discussions each page has."""
    if not page_ids:
        return {}
    counts: dict[int, int] = {}
    for start in range(0, len(page_ids), 500):
        chunk = page_ids[start : start + 500]
        rows = db.execute(
            select(Comment.page_id, func.count())
            .where(Comment.page_id.in_(chunk), Comment.resolved_at.is_(None))
            .group_by(Comment.page_id)
        ).all()
        counts.update({page_id: count for page_id, count in rows})
    return counts
