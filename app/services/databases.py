"""Databases: pages that hold a table of rows, shown as a table or a board.

A database is a page of kind ``database``. Its rows are ordinary sub-pages
that carry property values, so everything pages can do also works for rows:
they inherit access from the database, can be opened and written in, shared,
moved to the recycle bin and found by search.

The schema (properties and views) and every property value pass through an
allow-list here; nothing the client sends is stored as it came.
"""

from __future__ import annotations

import copy
import math
import re
import secrets
from datetime import datetime
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.db import utcnow
from app.errors import Locked, NotFound, ValidationFailed
from app.models import ROLE_EDITOR, ROLE_VIEWER, Page, User
from app.services import comments, pages, search, versions
from app.services.document import (
    EMPTY_DOC,
    append_page_link,
    extract_text,
    has_page_block,
    is_safe_url,
    swap_page_block,
)
from app.services.permissions import Access, PageNode, role_at_least

KIND_DATABASE = "database"

PROPERTY_TYPES = {
    "title",
    "text",
    "number",
    "select",
    "multi_select",
    "status",
    "date",
    "person",
    "checkbox",
    "url",
    # Calculated in the browser from the other values of the row; a formula
    # never has a stored value.
    "formula",
    # Rows of another database, chosen by hand.
    "relation",
    # Something about the related rows (a property of theirs, a count, a sum);
    # like a formula, worked out in the browser and never stored.
    "rollup",
}
# Types whose values are worked out, not stored.
COMPUTED_TYPES = ("formula", "rollup")
ROLLUP_AGGREGATES = {
    "show",
    "count",
    "values",
    "unique",
    "sum",
    "average",
    "min",
    "max",
    "checked",
    "percent_checked",
}
OPTION_TYPES = {"select", "multi_select", "status"}
OPTION_COLORS = {
    "default",
    "gray",
    "brown",
    "orange",
    "yellow",
    "green",
    "blue",
    "purple",
    "pink",
    "red",
}
NUMBER_FORMATS = {"number", "percent", "bar"}
VIEW_TYPES = {"table", "board", "gallery", "feed", "form"}
VIEW_NAMES = {
    "table": "Table",
    "board": "Board",
    "gallery": "Gallery",
    "feed": "Feed",
    "form": "Form",
}
GROUPABLE_TYPES = {"select", "status", "person"}
FILTER_OPS = {
    "contains",
    "not_contains",
    "is",
    "is_not",
    "empty",
    "not_empty",
    "checked",
    "unchecked",
    "before",
    "after",
    "gt",
    "lt",
}
CALCULATIONS = {"count", "values", "empty", "sum", "average", "min", "max"}

MAX_PROPERTIES = 50
MAX_OPTIONS = 100
MAX_VIEWS = 20
MAX_ROWS = 5000
MAX_FORMULA = 1000
MAX_RELATED = 200
MAX_COLOR_RULES = 20
TITLE_ID = "title"
# The colour of a row lives next to its values, under a key no property can have.
COLOR_KEY = "$color"

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,24}$")
_MOMENT_RE = re.compile(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$")


def clean_moment(value: Any) -> str | None:
    """A day ("YYYY-MM-DD") or a day with a time on the 24-hour clock ("…THH:MM").

    Times are clock times in the installation's time zone; nothing is
    converted. Dates that do not exist (30 February) are refused.
    """
    if not isinstance(value, str) or not _MOMENT_RE.match(value):
        return None
    try:
        datetime.strptime(value, "%Y-%m-%dT%H:%M" if "T" in value else "%Y-%m-%d")
    except ValueError:
        return None
    return value


def new_id(prefix: str) -> str:
    return prefix + secrets.token_hex(4)


def _name(value: Any, fallback: str, limit: int = 100) -> str:
    if not isinstance(value, str):
        return fallback
    cleaned = " ".join(value.split())[:limit]
    return cleaned or fallback


def _is_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return False
    return math.isfinite(value)


def _clean_id(value: Any) -> str | None:
    return value if isinstance(value, str) and _ID_RE.match(value) else None


def clean_color(value: Any) -> str | None:
    """A colour of the palette, or None for "no colour of its own"."""
    return value if value in OPTION_COLORS and value != "default" else None


# -- schema -------------------------------------------------------------------


def default_schema(first_view: str = "table") -> dict[str, Any]:
    status = new_id("p")
    views = [
        {"id": new_id("v"), "name": "Table", "type": "table"},
        {"id": new_id("v"), "name": "Board", "type": "board", "groupBy": status},
    ]
    if first_view == "board":
        views.reverse()
    elif first_view in VIEW_TYPES and first_view != "table":
        views.insert(0, {"id": new_id("v"), "name": VIEW_NAMES[first_view], "type": first_view})
    return sanitize_schema(
        {
            "properties": [
                {"id": TITLE_ID, "name": "Name", "type": "title"},
                {
                    "id": status,
                    "name": "Status",
                    "type": "status",
                    "options": [
                        {
                            "id": new_id("o"),
                            "name": "Not started",
                            "color": "gray",
                            "group": "todo",
                        },
                        {
                            "id": new_id("o"),
                            "name": "In progress",
                            "color": "blue",
                            "group": "in_progress",
                        },
                        {"id": new_id("o"), "name": "Done", "color": "green", "group": "complete"},
                    ],
                },
                {"id": new_id("p"), "name": "Assignee", "type": "person"},
                {"id": new_id("p"), "name": "Date", "type": "date"},
            ],
            "views": views,
        }
    )


# A status belongs to one of three stages, as in Notion.
STATUS_GROUPS = ("todo", "in_progress", "complete")


_STAGE_WORDS = {
    "complete": ("done", "complete", "finished", "closed", "готов", "завърш", "приключ"),
    "in_progress": ("progress", "doing", "started", "review", "процес", "работ"),
}


def _guess_stage(name: str) -> str:
    """Stage of a status that has none yet (databases made before stages existed)."""
    lowered = name.lower()
    if lowered.startswith("not "):
        return "todo"
    for stage, words in _STAGE_WORDS.items():
        if any(word in lowered for word in words):
            return stage
    return "todo"


def _clean_options(raw: Any, *, status: bool = False) -> list[dict[str, str]]:
    options: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or len(options) >= MAX_OPTIONS:
            continue
        option_id = _clean_id(item.get("id"))
        if option_id is None or option_id in seen:
            continue
        seen.add(option_id)
        color = item.get("color")
        option = {
            "id": option_id,
            "name": _name(item.get("name"), "Option"),
            "color": color if color in OPTION_COLORS else "default",
        }
        if status:
            group = item.get("group")
            option["group"] = group if group in STATUS_GROUPS else _guess_stage(option["name"])
        options.append(option)
    return options


def _clean_properties(raw: Any) -> list[dict[str, Any]]:
    properties: list[dict[str, Any]] = []
    seen: set[str] = set()
    title: dict[str, Any] | None = None
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or len(properties) >= MAX_PROPERTIES:
            continue
        prop_id = _clean_id(item.get("id"))
        prop_type = item.get("type")
        if prop_id is None or prop_id in seen or prop_type not in PROPERTY_TYPES:
            continue
        # Exactly one title property, always with the same id.
        if (prop_type == "title") != (prop_id == TITLE_ID):
            continue
        seen.add(prop_id)
        prop: dict[str, Any] = {
            "id": prop_id,
            "name": _name(item.get("name"), "Name" if prop_type == "title" else "Property"),
            "type": prop_type,
        }
        if prop_type in OPTION_TYPES:
            prop["options"] = _clean_options(item.get("options"), status=prop_type == "status")
        if prop_type in ("number", "formula"):
            number_format = item.get("format")
            prop["format"] = number_format if number_format in NUMBER_FORMATS else "number"
        if prop_type == "formula":
            # Text only: it is parsed and calculated in the browser, never here.
            expression = item.get("expression")
            prop["expression"] = (
                expression.strip()[:MAX_FORMULA] if isinstance(expression, str) else ""
            )
        if prop_type == "relation":
            target = item.get("database_id")
            valid = isinstance(target, int) and not isinstance(target, bool) and target > 0
            prop["database_id"] = target if valid else None
        if prop_type == "rollup":
            prop["relation"] = _clean_id(item.get("relation"))
            prop["target"] = _clean_id(item.get("target")) or TITLE_ID
            aggregate = item.get("aggregate")
            prop["aggregate"] = aggregate if aggregate in ROLLUP_AGGREGATES else "show"
        if prop_type == "title":
            title = prop
        properties.append(prop)
    if title is None:
        properties.insert(0, {"id": TITLE_ID, "name": "Name", "type": "title"})
    # A rollup reads through a relation of the same database.
    relations = {prop["id"] for prop in properties if prop["type"] == "relation"}
    for prop in properties:
        if prop["type"] == "rollup" and prop["relation"] not in relations:
            prop["relation"] = None
    return properties


def _clean_rule(rule: Any, by_id: dict[str, Any]) -> dict[str, Any] | None:
    """One condition on a property: used by filters and by conditional colours."""
    if not isinstance(rule, dict):
        return None
    if rule.get("property") not in by_id or rule.get("op") not in FILTER_OPS:
        return None
    value = rule.get("value")
    if isinstance(value, str):
        value = value[:200]
    elif not _is_number(value):
        value = None
    return {"property": rule["property"], "op": rule["op"], "value": value}


def _clean_form(raw: Any, properties: list[dict[str, Any]]) -> dict[str, Any]:
    """What a form asks: which properties, in which order, which must be answered."""
    askable = {prop["id"] for prop in properties if prop["type"] not in COMPUTED_TYPES}
    raw_form = raw if isinstance(raw, dict) else {}
    questions: list[dict[str, Any]] = []
    seen: set[str] = set()
    raw_questions = raw_form.get("questions")
    if isinstance(raw_questions, list):
        for item in raw_questions:
            if not isinstance(item, dict):
                continue
            prop_id = item.get("property")
            if prop_id not in askable or prop_id in seen:
                continue
            seen.add(prop_id)
            description = item.get("description")
            questions.append(
                {
                    "property": prop_id,
                    "required": item.get("required") is True,
                    "description": description.strip()[:300]
                    if isinstance(description, str)
                    else "",
                }
            )
    else:
        # A new form asks for everything that can be answered.
        questions = [
            {"property": prop["id"], "required": prop["type"] == "title", "description": ""}
            for prop in properties
            if prop["id"] in askable
        ]
    title = raw_form.get("title")
    description = raw_form.get("description")
    return {
        "title": " ".join(title.split())[:200] if isinstance(title, str) else "",
        "description": description.strip()[:1000] if isinstance(description, str) else "",
        "questions": questions,
    }


def _clean_views(raw: Any, properties: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_id = {prop["id"]: prop for prop in properties}
    views: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict) or len(views) >= MAX_VIEWS:
            continue
        view_id = _clean_id(item.get("id"))
        view_type = item.get("type")
        if view_id is None or view_id in seen or view_type not in VIEW_TYPES:
            continue
        seen.add(view_id)
        view: dict[str, Any] = {
            "id": view_id,
            "name": _name(item.get("name"), VIEW_NAMES[view_type]),
            "type": view_type,
        }

        def known(values: Any) -> list[str]:
            result: list[str] = []
            for value in values if isinstance(values, list) else []:
                if isinstance(value, str) and value in by_id and value not in result:
                    result.append(value)
            return result

        view["hidden"] = [prop_id for prop_id in known(item.get("hidden")) if prop_id != TITLE_ID]
        view["order"] = known(item.get("order"))
        # Properties whose text wraps onto several lines instead of being cut.
        view["wrap"] = known(item.get("wrap"))

        sorts = []
        for sort in item.get("sort") if isinstance(item.get("sort"), list) else []:
            if isinstance(sort, dict) and sort.get("property") in by_id and len(sorts) < 5:
                direction = "desc" if sort.get("direction") == "desc" else "asc"
                sorts.append({"property": sort["property"], "direction": direction})
        view["sort"] = sorts

        filters = []
        for rule in item.get("filter") if isinstance(item.get("filter"), list) else []:
            cleaned = _clean_rule(rule, by_id)
            if cleaned is not None and len(filters) < 10:
                filters.append(cleaned)
        view["filter"] = filters

        # Conditional colours: the first rule a row meets colours it (the
        # whole row, or only the cell of the property the rule is about).
        colors = []
        for rule in item.get("colors") if isinstance(item.get("colors"), list) else []:
            cleaned = _clean_rule(rule, by_id)
            color = clean_color(rule.get("color")) if isinstance(rule, dict) else None
            if cleaned is None or color is None or len(colors) >= MAX_COLOR_RULES:
                continue
            cleaned["color"] = color
            cleaned["scope"] = "cell" if rule.get("scope") == "cell" else "row"
            colors.append(cleaned)
        view["colors"] = colors

        if view_type == "table":
            widths: dict[str, int] = {}
            raw_widths = item.get("widths") if isinstance(item.get("widths"), dict) else {}
            for prop_id, width in raw_widths.items():
                if (
                    prop_id in by_id
                    and isinstance(width, int | float)
                    and not isinstance(width, bool)
                ):
                    widths[prop_id] = max(60, min(900, int(width)))
            view["widths"] = widths
            calc: dict[str, str] = {}
            raw_calc = item.get("calc") if isinstance(item.get("calc"), dict) else {}
            for prop_id, name in raw_calc.items():
                if prop_id in by_id and name in CALCULATIONS:
                    calc[prop_id] = name
            view["calc"] = calc
        elif view_type == "gallery":
            # What the upper part of a card shows, and how big the cards are.
            preview = item.get("preview")
            view["preview"] = preview if preview in ("cover", "none") else "cover"
            size = item.get("size")
            view["size"] = size if size in ("small", "medium", "large") else "medium"
        elif view_type == "form":
            view["form"] = _clean_form(item.get("form"), properties)
        elif view_type == "board":
            group = item.get("groupBy")
            groupable = [prop["id"] for prop in properties if prop["type"] in GROUPABLE_TYPES]
            if group not in groupable:
                group = groupable[0] if groupable else None
            view["groupBy"] = group
        views.append(view)
    if not views:
        views.append(
            {
                "id": new_id("v"),
                "name": "Table",
                "type": "table",
                "hidden": [],
                "order": [],
                "sort": [],
                "filter": [],
                "colors": [],
                "widths": {},
                "calc": {},
            }
        )
    return views


def sanitize_schema(raw: Any) -> dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    properties = _clean_properties(raw.get("properties"))
    schema: dict[str, Any] = {
        "properties": properties,
        "views": _clean_views(raw.get("views"), properties),
    }
    # The colour of the database's entries in the calendar.
    color = clean_color(raw.get("color"))
    if color:
        schema["color"] = color
    return schema


# -- values --------------------------------------------------------------------


def _clean_value(prop: dict[str, Any], value: Any, users: Any, rows: Any = None) -> Any:
    """One property value in its stored form, or None when it is empty or invalid."""
    prop_type = prop["type"]
    if value is None:
        return None
    if prop_type == "text":
        if isinstance(value, int | float) and not isinstance(value, bool):
            value = str(value)
        return value[:2000] or None if isinstance(value, str) else None
    if prop_type == "number":
        if isinstance(value, str):
            try:
                value = float(value.replace(",", ".").strip())
            except ValueError:
                return None
        if isinstance(value, bool) or not isinstance(value, int | float):
            return None
        if not math.isfinite(value) or abs(value) > 1e15:
            return None
        return int(value) if float(value).is_integer() else round(float(value), 6)
    if prop_type in ("select", "status"):
        if isinstance(value, list):
            value = value[0] if value else None
        valid = {option["id"] for option in prop.get("options", [])}
        return value if isinstance(value, str) and value in valid else None
    if prop_type == "multi_select":
        if isinstance(value, str):
            value = [value]
        valid = {option["id"] for option in prop.get("options", [])}
        chosen: list[str] = []
        for item in value if isinstance(value, list) else []:
            if isinstance(item, str) and item in valid and item not in chosen:
                chosen.append(item)
        return chosen or None
    if prop_type == "date":
        if isinstance(value, str):
            value = {"start": value}
        if not isinstance(value, dict):
            return None
        start, end = clean_moment(value.get("start")), clean_moment(value.get("end"))
        if start is None:
            return None
        # An end only counts when it is later and of the same kind as the
        # start (both whole days, or both with a time).
        if end is None or ("T" in end) != ("T" in start) or end <= start:
            return {"start": start}
        return {"start": start, "end": end}
    if prop_type == "person":
        if isinstance(value, int) and not isinstance(value, bool):
            value = [value]
        people: list[int] = []
        for item in value if isinstance(value, list) else []:
            valid = isinstance(item, int) and not isinstance(item, bool) and item in users
            if valid and item not in people and len(people) < 20:
                people.append(item)
        return people or None
    if prop_type == "checkbox":
        return True if value is True else None
    if prop_type == "url":
        if not isinstance(value, str):
            return None
        value = value.strip()
        return value if value and is_safe_url(value) else None
    if prop_type == "relation":
        if isinstance(value, int) and not isinstance(value, bool):
            value = [value]
        chosen_rows: list[int] = []
        for item in value if isinstance(value, list) else []:
            valid = isinstance(item, int) and not isinstance(item, bool) and item > 0
            if valid and item not in chosen_rows and len(chosen_rows) < MAX_RELATED:
                chosen_rows.append(item)
        if not prop.get("database_id"):
            return None
        if rows is not None:
            chosen_rows = rows.valid(prop["database_id"], chosen_rows)
        return chosen_rows or None
    return None


class _Rows:
    """Checks that related rows exist in the database a relation points at."""

    def __init__(self, db: Session, access: Access) -> None:
        self._db = db
        self._access = access

    def valid(self, database_id: int, ids: list[int]) -> list[int]:
        if not ids:
            return []
        target = self._db.get(Page, database_id)
        if (
            target is None
            or target.kind != KIND_DATABASE
            or target.deleted_at is not None
            or not self._access.can_view(target.id)
        ):
            return []
        found = set(
            self._db.execute(
                select(Page.id).where(
                    Page.parent_id == database_id,
                    Page.id.in_(ids),
                    Page.deleted_at.is_(None),
                )
            ).scalars()
        )
        return [row_id for row_id in ids if row_id in found]


class _Users:
    """The ids of all accounts, read only when a person value is checked."""

    def __init__(self, db: Session) -> None:
        self._db = db
        self._ids: set[int] | None = None

    def __contains__(self, user_id: object) -> bool:
        if self._ids is None:
            self._ids = set(self._db.execute(select(User.id)).scalars())
        return user_id in self._ids


def _user_ids(db: Session) -> _Users:
    return _Users(db)


def clean_props(
    schema: dict[str, Any],
    props: Any,
    users: _Users | set[int],
    *,
    base: dict[str, Any] | None = None,
    rows: _Rows | None = None,
) -> dict[str, Any]:
    """Property values checked against the schema. ``props`` updates ``base``.

    The colour of the row (``COLOR_KEY``) is kept as it is in ``base``; it is
    changed through ``set_row_color`` only.
    """
    result = dict(base or {})
    by_id = {prop["id"]: prop for prop in schema["properties"]}
    for prop_id, value in (props if isinstance(props, dict) else {}).items():
        prop = by_id.get(prop_id)
        if prop is None or prop["type"] == "title" or prop["type"] in COMPUTED_TYPES:
            continue
        cleaned = _clean_value(prop, value, users, rows)
        if cleaned is None:
            result.pop(prop_id, None)
        else:
            result[prop_id] = cleaned
    cleaned_props = {
        prop_id: value
        for prop_id, value in result.items()
        if prop_id in by_id and by_id[prop_id]["type"] not in COMPUTED_TYPES
    }
    color = clean_color(result.get(COLOR_KEY))
    if color:
        cleaned_props[COLOR_KEY] = color
    return cleaned_props


def row_values(props: dict[str, Any] | None) -> dict[str, Any]:
    """The property values of a row, without what is kept beside them."""
    return {key: value for key, value in (props or {}).items() if key != COLOR_KEY}


# -- reading --------------------------------------------------------------------


def require_database(access: Access, page_id: int, role: str = ROLE_VIEWER) -> Page:
    page = access.require_page(page_id, role)
    if page.kind != KIND_DATABASE:
        raise NotFound("This page is not a database")
    return page


def _schema(page: Page) -> dict[str, Any]:
    # Cleaned on the way out as well, so a schema stored by an older version
    # reads like a current one (statuses get their stage, views their lists).
    return sanitize_schema(page.db_schema if isinstance(page.db_schema, dict) else None)


def _has_content(page: Page) -> bool:
    blocks = (page.content or {}).get("content") or []
    return len(blocks) > 1 or any(block.get("content") for block in blocks)


def serialize_row(page: Page, role: str | None, *, comment_count: int = 0) -> dict[str, Any]:
    return {
        "cover": page.cover_attachment_id,
        "created_by": page.owner_id,
        "comments": comment_count,
        "id": page.id,
        "title": page.title,
        "icon": page.icon,
        "props": row_values(page.props),
        "color": clean_color((page.props or {}).get(COLOR_KEY)),
        "position": page.position,
        "has_content": _has_content(page),
        "can_edit": role_at_least(role, ROLE_EDITOR) and not page.locked,
        "created_at": page.created_at.isoformat(),
        "updated_at": page.updated_at.isoformat(),
    }


def _rows(db: Session, access: Access, database: Page) -> list[dict[str, Any]]:
    """The rows of a database the user may see, ready to be sent.

    Only what the table shows is read. The text of the pages stays in the
    database: whether a row has any is worked out there, in the same query.
    """
    has_content = or_(
        func.json_array_length(Page.content, "$.content") > 1,
        func.json_extract(Page.content, "$.content[0].content").is_not(None),
    )
    rows = db.execute(
        select(
            Page.id,
            Page.parent_id,
            Page.workspace_id,
            Page.owner_id,
            Page.title,
            Page.icon,
            Page.props,
            Page.position,
            Page.locked,
            Page.cover_attachment_id,
            Page.created_at,
            Page.updated_at,
            has_content.label("has_content"),
        )
        .where(Page.parent_id == database.id, Page.deleted_at.is_(None))
        .order_by(Page.position, Page.id)
    ).all()
    # Every row has the same ancestors: with the rows known to the resolver,
    # their access is worked out without one query per row.
    access.prime([PageNode(row.id, row.parent_id, row.workspace_id, row.owner_id) for row in rows])
    counts = comments.open_counts(db, [row.id for row in rows])
    result = []
    for row in rows:
        role = access.page_role(row.id)
        if role is None:
            continue
        props = row.props or {}
        result.append(
            {
                "cover": row.cover_attachment_id,
                "created_by": row.owner_id,
                "comments": counts.get(row.id, 0),
                "id": row.id,
                "title": row.title,
                "icon": row.icon,
                "props": row_values(props),
                "color": clean_color(props.get(COLOR_KEY)),
                "position": row.position,
                "has_content": bool(row.has_content),
                "can_edit": role_at_least(role, ROLE_EDITOR) and not row.locked,
                "created_at": row.created_at.isoformat(),
                "updated_at": row.updated_at.isoformat(),
            }
        )
    return result


def detail(
    db: Session, access: Access, database: Page, *, with_rows: bool = True
) -> dict[str, Any]:
    role = access.page_role(database.id)
    schema = _schema(database)
    result = {
        "id": database.id,
        "title": database.title,
        "icon": database.icon,
        "parent_id": database.parent_id if access.can_view(database.parent_id or 0) else None,
        "can_edit": role_at_least(role, ROLE_EDITOR) and not database.locked,
        "locked": database.locked,
        "color": schema.get("color"),
        "properties": schema["properties"],
        "views": schema["views"],
    }
    if with_rows:
        result["rows"] = _rows(db, access, database)
        result["related"] = _related(db, access, schema, [row["props"] for row in result["rows"]])
    return result


def _related(
    db: Session, access: Access, schema: dict[str, Any], rows_props: list[dict[str, Any]]
) -> dict[str, Any]:
    """What relations point at: the other databases and the rows that are linked.

    Database id → its name, its properties and the linked rows the user may
    see. A database the user has no access to is left out altogether.
    """
    wanted: dict[int, set[int]] = {}
    for prop in schema["properties"]:
        if prop["type"] != "relation" or not prop.get("database_id"):
            continue
        ids = wanted.setdefault(prop["database_id"], set())
        for props in rows_props:
            value = props.get(prop["id"])
            if isinstance(value, list):
                ids.update(item for item in value if isinstance(item, int))
    result: dict[str, Any] = {}
    for database_id, ids in wanted.items():
        target = db.get(Page, database_id)
        if (
            target is None
            or target.kind != KIND_DATABASE
            or target.deleted_at is not None
            or not access.can_view(target.id)
        ):
            continue
        entry: dict[str, Any] = {
            "title": target.title,
            "icon": target.icon,
            "properties": _schema(target)["properties"],
            "rows": {},
        }
        ordered = sorted(ids)
        for start in range(0, len(ordered), 500):
            found = db.execute(
                select(
                    Page.id,
                    Page.parent_id,
                    Page.workspace_id,
                    Page.owner_id,
                    Page.title,
                    Page.icon,
                    Page.props,
                ).where(
                    Page.parent_id == target.id,
                    Page.id.in_(ordered[start : start + 500]),
                    Page.deleted_at.is_(None),
                )
            ).all()
            access.prime(
                [PageNode(row.id, row.parent_id, row.workspace_id, row.owner_id) for row in found]
            )
            for row in found:
                if access.page_role(row.id) is None:
                    continue
                entry["rows"][str(row.id)] = {
                    "title": row.title,
                    "icon": row.icon,
                    "props": row_values(row.props),
                }
        result[str(database_id)] = entry
    return result


def excerpts(db: Session, access: Access, database: Page, limit: int = 400) -> dict[str, str]:
    """The beginning of the text of each row's page, for the feed."""
    rows = db.execute(
        select(Page.id, Page.parent_id, Page.workspace_id, Page.owner_id, Page.content).where(
            Page.parent_id == database.id, Page.deleted_at.is_(None)
        )
    ).all()
    access.prime([PageNode(row.id, row.parent_id, row.workspace_id, row.owner_id) for row in rows])
    result: dict[str, str] = {}
    for row in rows:
        if access.page_role(row.id) is None:
            continue
        text = " ".join(extract_text(row.content).split())
        if text:
            result[str(row.id)] = text[:limit]
    return result


def row_context(db: Session, access: Access, page: Page) -> dict[str, Any] | None:
    """For a page that is a row: its database's properties and its own values."""
    if page.parent_id is None:
        return None
    parent = db.get(Page, page.parent_id)
    if parent is None or parent.kind != KIND_DATABASE or not access.can_view(parent.id):
        return None
    schema = _schema(parent)
    return {
        "database_id": parent.id,
        "database_title": parent.title,
        "properties": schema["properties"],
        "related": _related(db, access, schema, [page.props or {}]),
        "props": row_values(page.props),
        "color": clean_color((page.props or {}).get(COLOR_KEY)),
    }


# -- writing --------------------------------------------------------------------


def _editable(access: Access, page_id: int) -> Page:
    database = require_database(access, page_id, ROLE_EDITOR)
    if database.locked:
        raise Locked()
    return database


def _touch(page: Page, user: User) -> None:
    page.updated_at = utcnow()
    page.updated_by = user.id


def create_database(
    db: Session,
    access: Access,
    *,
    workspace_id: int | None,
    parent_id: int | None,
    title: str,
    view: str,
) -> Page:
    # Shown inline in its parent by a database block, so no link is added.
    page = pages.create_page(
        db,
        access,
        workspace_id=workspace_id,
        parent_id=parent_id,
        title=title,
        link_in_parent=False,
    )
    page.kind = KIND_DATABASE
    # Opened as a page, a database uses the whole width unless told otherwise.
    page.full_width = True
    page.db_schema = default_schema(view)
    db.flush()
    return page


def _holder(access: Access, database: Page) -> Page | None:
    """The page a database belongs to and can be shown in: an ordinary page
    (a row counts) the user may read. Not another database, not the bin."""
    if database.parent_id is None:
        return None
    parent = access.db.get(Page, database.parent_id)
    if (
        parent is None
        or parent.deleted_at is not None
        or parent.kind == KIND_DATABASE
        or not access.can_view(parent.id)
    ):
        return None
    return parent


def placement(access: Access, page: Page) -> dict[str, Any] | None:
    """How a database is shown in the page it belongs to: in place, or as a
    link to a page of its own. None where there is nothing to choose."""
    if page.kind != KIND_DATABASE or page.deleted_at is not None:
        return None
    parent = _holder(access, page)
    if parent is None:
        return None
    return {
        "parent_id": parent.id,
        "inline": has_page_block(parent.content, page.id, "database"),
        "can_change": access.can_edit(parent.id) and not parent.locked,
    }


def set_placement(db: Session, access: Access, page_id: int, *, inline: bool) -> Page:
    """Show a database in place in the page it belongs to, or as a link to a
    page of its own. This changes the parent page, so that is what the user
    must be allowed to edit. Returns the parent."""
    database = require_database(access, page_id)
    parent = _holder(access, database)
    if parent is None:
        raise ValidationFailed("This database is not inside a page")
    parent = access.require_page(parent.id, ROLE_EDITOR)
    if parent.locked:
        raise Locked()
    source, target = ("pageLink", "database") if inline else ("database", "pageLink")
    shown = has_page_block(parent.content, database.id, "database")
    if inline == shown:
        return parent
    content = swap_page_block(parent.content, database.id, source=source, target=target)
    if content is None:
        # Not mentioned in the parent at all (the link was deleted): it is added.
        content = append_page_link(parent.content, database.id, target)
    parent.content = content
    parent.revision += 1
    _touch(parent, access.user)
    db.flush()
    # A version of its own: what the page looked like before stays in the history.
    versions.record_version(db, parent, access.user, force_new=True)
    return parent


def update_schema(
    db: Session,
    access: Access,
    page_id: int,
    *,
    properties: list[dict[str, Any]] | None,
    views: list[dict[str, Any]] | None,
    color: str | None = None,
    set_color: bool = False,
) -> Page:
    database = _editable(access, page_id)
    current = _schema(database)
    schema = sanitize_schema(
        {
            "properties": properties if properties is not None else current["properties"],
            "views": views if views is not None else current["views"],
            "color": color if set_color else current.get("color"),
        }
    )
    # A relation may only point at a database the person can open. Relations
    # that were there already stay as they are.
    before = {
        prop["id"]: prop.get("database_id")
        for prop in current["properties"]
        if prop["type"] == "relation"
    }
    repointed: set[str] = set()
    for prop in schema["properties"]:
        if prop["type"] != "relation" or before.get(prop["id"], 0) == prop.get("database_id"):
            continue
        if prop["id"] in before:
            repointed.add(prop["id"])
        target_id = prop.get("database_id")
        if target_id is None:
            continue
        target = db.get(Page, target_id)
        if (
            target is None
            or target.kind != KIND_DATABASE
            or target.deleted_at is not None
            or not access.can_view(target.id)
        ):
            raise ValidationFailed("The database of the relation was not found")
    database.db_schema = schema
    _touch(database, access.user)
    if properties is not None and schema["properties"] != current["properties"]:
        # A removed property, a changed type or a deleted option: values that
        # no longer fit are dropped from every row.
        users = _user_ids(db)
        rows = db.execute(
            select(Page).where(Page.parent_id == database.id, Page.props.is_not(None))
        ).scalars()
        for row in rows:
            base = row.props or {}
            if repointed and any(prop_id in base for prop_id in repointed):
                # The relation points at another database now.
                base = {key: value for key, value in base.items() if key not in repointed}
            cleaned = clean_props(schema, base, users, base=base)
            if cleaned != (row.props or {}):
                row.props = cleaned
    db.flush()
    return database


def duplicate_property(db: Session, access: Access, page_id: int, prop_id: str) -> Page:
    """A copy of a property, with its values, right after the original."""
    database = _editable(access, page_id)
    schema = copy.deepcopy(_schema(database))
    properties = schema["properties"]
    index = next((i for i, prop in enumerate(properties) if prop["id"] == prop_id), None)
    if index is None or properties[index]["type"] == "title":
        raise NotFound("This property cannot be duplicated")
    if len(properties) >= MAX_PROPERTIES:
        raise ValidationFailed(f"A database can have at most {MAX_PROPERTIES} properties")
    original = properties[index]
    names = {prop["name"] for prop in properties}
    name = next(
        candidate
        for candidate in (f"{original['name']} {n}" for n in range(1, MAX_PROPERTIES + 2))
        if candidate not in names
    )
    clone = {**copy.deepcopy(original), "id": new_id("p"), "name": name[:100]}
    properties.insert(index + 1, clone)
    # Shown next to the original in every view that orders its properties.
    for view in schema["views"]:
        order = view.get("order") or []
        if prop_id in order:
            order.insert(order.index(prop_id) + 1, clone["id"])
    database.db_schema = sanitize_schema(schema)
    rows = db.execute(select(Page).where(Page.parent_id == database.id)).scalars()
    for row in rows:
        props = row.props or {}
        if prop_id in props:
            row.props = {**props, clone["id"]: copy.deepcopy(props[prop_id])}
    _touch(database, access.user)
    db.flush()
    return database


def create_row(
    db: Session,
    access: Access,
    page_id: int,
    *,
    title: str,
    props: dict[str, Any] | None,
    color: str | None = None,
    before_id: int | None = None,
    after_id: int | None = None,
) -> Page:
    database = _editable(access, page_id)
    existing = db.execute(
        select(func.count())
        .select_from(Page)
        .where(Page.parent_id == database.id, Page.deleted_at.is_(None))
    ).scalar_one()
    if existing >= MAX_ROWS:
        raise ValidationFailed(f"A database can hold at most {MAX_ROWS} rows")
    row = pages.create_page(
        db,
        access,
        workspace_id=None,
        parent_id=database.id,
        title=title,
        link_in_parent=False,
    )
    values = clean_props(_schema(database), props, _user_ids(db), rows=_Rows(db, access))
    row_color = clean_color(color)
    if row_color:
        values[COLOR_KEY] = row_color
    row.props = values
    if before_id is not None or after_id is not None:
        pages._place(db, row, before_id=before_id, after_id=after_id)
    db.flush()
    return row


def update_row(
    db: Session,
    access: Access,
    page_id: int,
    row_id: int,
    *,
    fields: dict[str, Any],
) -> Page:
    database = require_database(access, page_id, ROLE_VIEWER)
    if database.locked:
        raise Locked()
    row = access.require_page(row_id, ROLE_EDITOR)
    if row.parent_id != database.id:
        raise NotFound("This row is not part of the database")
    if row.locked:
        raise Locked()
    if fields.get("title") is not None:
        title = pages.clean_title(fields["title"])
        if title != row.title:
            row.title = title
            db.flush()
            search.index_page(db, row)
    if "icon" in fields:
        row.icon = pages.clean_icon(fields["icon"])
    if fields.get("props") is not None:
        row.props = clean_props(
            _schema(database),
            fields["props"],
            _user_ids(db),
            base=copy.deepcopy(row.props or {}),
            rows=_Rows(db, access),
        )
    if "color" in fields:
        values = {key: value for key, value in (row.props or {}).items() if key != COLOR_KEY}
        row_color = clean_color(fields["color"])
        if row_color:
            values[COLOR_KEY] = row_color
        row.props = values
    before_id, after_id = fields.get("before_id"), fields.get("after_id")
    if before_id is not None or after_id is not None:
        pages._place(db, row, before_id=before_id, after_id=after_id)
    _touch(row, access.user)
    db.flush()
    return row


def row_out(db: Session, access: Access, row: Page) -> dict[str, Any]:
    """A row as the views expect it, with the number of its open comments."""
    count = comments.open_counts(db, [row.id]).get(row.id, 0)
    return serialize_row(row, access.page_role(row.id), comment_count=count)


def submit_form(
    db: Session,
    access: Access,
    page_id: int,
    view_id: str,
    *,
    title: str,
    values: dict[str, Any],
) -> Page:
    """An answer to a form becomes a row.

    Filling in a form needs access to the database, not the right to edit it:
    only what the form asks is accepted, and what it requires must be there.
    """
    database = require_database(access, page_id, ROLE_VIEWER)
    if database.locked:
        raise Locked()
    schema = _schema(database)
    view = next(
        (item for item in schema["views"] if item["id"] == view_id and item["type"] == "form"),
        None,
    )
    if view is None:
        raise NotFound("This form does not exist any more")
    questions = view["form"]["questions"]
    asked = {question["property"] for question in questions}
    names = {prop["id"]: prop["name"] for prop in schema["properties"]}
    props = clean_props(
        schema,
        {key: value for key, value in values.items() if key in asked},
        _user_ids(db),
        rows=_Rows(db, access),
    )
    row_title = pages.clean_title(title) if TITLE_ID in asked else ""
    for question in questions:
        prop_id = question["property"]
        answered = bool(row_title) if prop_id == TITLE_ID else prop_id in props
        if question["required"] and not answered:
            raise ValidationFailed(f"“{names[prop_id]}” needs an answer")
    existing = db.execute(
        select(func.count())
        .select_from(Page)
        .where(Page.parent_id == database.id, Page.deleted_at.is_(None))
    ).scalar_one()
    if existing >= MAX_ROWS:
        raise ValidationFailed(f"A database can hold at most {MAX_ROWS} rows")
    row = Page(
        workspace_id=database.workspace_id,
        parent_id=database.id,
        title=row_title,
        content=copy.deepcopy(EMPTY_DOC),
        revision=1,
        position=pages._end_position(db, database.workspace_id, database.id),
        owner_id=access.user.id,
        updated_by=access.user.id,
        props=props,
    )
    db.add(row)
    db.flush()
    search.index_page(db, row)
    return row
