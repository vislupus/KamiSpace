"""Databases: schema, views and rows."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from app.deps import Db, UserAccess
from app.schemas import (
    DatabaseCreateIn,
    DatabasePlacementIn,
    DatabaseUpdateIn,
    FormAnswerIn,
    RowCreateIn,
    RowUpdateIn,
)
from app.services import databases, pages

router = APIRouter(prefix="/databases", tags=["databases"])


@router.post("", status_code=201)
def create_database(body: DatabaseCreateIn, access: UserAccess, db: Db) -> dict[str, Any]:
    page = databases.create_database(
        db,
        access,
        workspace_id=body.workspace_id,
        parent_id=body.parent_id,
        title=body.title,
        view=body.view,
    )
    db.commit()
    return {**pages.serialize_meta(page, access.page_role(page.id)), "kind": page.kind}


@router.get("/{page_id}")
def get_database(page_id: int, access: UserAccess, db: Db) -> JSONResponse:
    # Plain data already (texts, numbers, lists): sent as it is, without every
    # one of thousands of values being checked and copied once more.
    return JSONResponse(databases.detail(db, access, databases.require_database(access, page_id)))


@router.patch("/{page_id}")
def update_database(
    page_id: int, body: DatabaseUpdateIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    page = databases.update_schema(
        db,
        access,
        page_id,
        properties=body.properties,
        views=body.views,
        color=body.color,
        set_color="color" in body.model_fields_set,
    )
    db.commit()
    # Rows only change when properties do (a deleted option, another type);
    # a view that was resized or sorted does not need them sent back.
    return databases.detail(db, access, page, with_rows=body.properties is not None)


@router.put("/{page_id}/placement")
def set_placement(
    page_id: int, body: DatabasePlacementIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    """Show the database in place in its parent page, or as a link to it."""
    parent = databases.set_placement(db, access, page_id, inline=body.inline)
    db.commit()
    return {"parent_id": parent.id, "revision": parent.revision, "inline": body.inline}


@router.post("/{page_id}/properties/{prop_id}/duplicate", status_code=201)
def duplicate_property(page_id: int, prop_id: str, access: UserAccess, db: Db) -> dict[str, Any]:
    page = databases.duplicate_property(db, access, page_id, prop_id)
    db.commit()
    return databases.detail(db, access, page)


@router.post("/{page_id}/rows", status_code=201)
def create_row(page_id: int, body: RowCreateIn, access: UserAccess, db: Db) -> dict[str, Any]:
    row = databases.create_row(
        db,
        access,
        page_id,
        title=body.title,
        props=body.props,
        color=body.color,
        before_id=body.before_id,
        after_id=body.after_id,
    )
    db.commit()
    return databases.row_out(db, access, row)


@router.get("/{page_id}/excerpts")
def excerpts(page_id: int, access: UserAccess, db: Db) -> JSONResponse:
    """The first lines of each row's page, for the feed."""
    database = databases.require_database(access, page_id)
    return JSONResponse({"excerpts": databases.excerpts(db, access, database)})


@router.post("/{page_id}/forms/{view_id}", status_code=201)
def submit_form(
    page_id: int, view_id: str, body: FormAnswerIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    row = databases.submit_form(db, access, page_id, view_id, title=body.title, values=body.values)
    db.commit()
    return {"id": row.id, "title": row.title}


@router.patch("/{page_id}/rows/{row_id}")
def update_row(
    page_id: int, row_id: int, body: RowUpdateIn, access: UserAccess, db: Db
) -> dict[str, Any]:
    row = databases.update_row(
        db, access, page_id, row_id, fields=body.model_dump(exclude_unset=True)
    )
    db.commit()
    return databases.row_out(db, access, row)
