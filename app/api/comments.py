"""Comments on pages."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter

from app.deps import Db, UserAccess
from app.schemas import CommentEditIn, CommentIn, ResolveIn
from app.services import comments

router = APIRouter(tags=["comments"])


@router.get("/pages/{page_id}/comments")
def list_comments(page_id: int, access: UserAccess, db: Db) -> dict[str, Any]:
    return comments.list_threads(db, access, page_id)


@router.post("/pages/{page_id}/comments", status_code=201)
def add_comment(page_id: int, body: CommentIn, access: UserAccess, db: Db) -> dict[str, Any]:
    comments.add_comment(
        db,
        access,
        page_id,
        body=body.body,
        thread=body.thread,
        kind=body.kind,
        quote=body.quote,
    )
    db.commit()
    return comments.list_threads(db, access, page_id)


@router.put("/pages/{page_id}/comments/{thread}/resolved")
def resolve(
    page_id: int, thread: str, body: ResolveIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    comments.resolve_thread(db, access, page_id, thread, body.resolved)
    db.commit()
    return comments.list_threads(db, access, page_id)


@router.delete("/pages/{page_id}/comments/{thread}")
def delete_thread(page_id: int, thread: str, access: UserAccess, db: Db) -> dict[str, Any]:
    comments.delete_thread(db, access, page_id, thread)
    db.commit()
    return comments.list_threads(db, access, page_id)


@router.patch("/comments/{comment_id}")
def edit_comment(
    comment_id: int, body: CommentEditIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    comment = comments.edit_comment(db, access, comment_id, body.body)
    db.commit()
    return comments.list_threads(db, access, comment.page_id)


@router.delete("/comments/{comment_id}")
def delete_comment(comment_id: int, access: UserAccess, db: Db) -> dict[str, Any]:
    page_id = comments.delete_comment(db, access, comment_id)
    db.commit()
    return comments.list_threads(db, access, page_id)
