"""Request bodies (Pydantic models)."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False)


class LoginIn(Body):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=1024)


class RegisterIn(Body):
    username: str = Field(max_length=64)
    password: str = Field(max_length=1024)
    invite: str | None = Field(default=None, max_length=128)


class AccountUpdateIn(Body):
    username: str = Field(max_length=64)


class PrefsIn(Body):
    language: Literal["en", "bg"] | None = None
    date_style: Literal["dots", "slashes", "words"] | None = None
    thousands: Literal["space", "comma", "dot", "none"] | None = None
    decimal: Literal["comma", "dot"] | None = None


class PasswordChangeIn(Body):
    current_password: str = Field(max_length=1024)
    new_password: str = Field(max_length=1024)


class PageCreateIn(Body):
    workspace_id: int | None = None
    parent_id: int | None = None
    # Add a link to the new page at the end of its parent (as Notion does).
    link_in_parent: bool = True
    title: str = Field(default="", max_length=1000)
    icon: str | None = Field(default=None, max_length=32)
    content: dict[str, Any] | None = None


class PageMetaIn(Body):
    title: str | None = Field(default=None, max_length=1000)
    icon: str | None = Field(default=None, max_length=32)
    cover_attachment_id: str | None = Field(default=None, max_length=32)
    cover_position: int | None = Field(default=None, ge=0, le=100)
    font: Literal["default", "serif", "mono"] | None = None
    text_size: int | None = Field(default=None, ge=12, le=32)
    full_width: bool | None = None
    show_toc: bool | None = None
    locked: bool | None = None


class DatabaseCreateIn(Body):
    workspace_id: int | None = None
    parent_id: int | None = None
    title: str = Field(default="", max_length=1000)
    # Which view comes first.
    view: Literal["table", "board", "gallery", "feed", "form"] = "table"


class DatabasePlacementIn(Body):
    # Shown in place in the parent page (true) or as a link to its own page.
    inline: bool


class DatabaseUpdateIn(Body):
    properties: list[dict[str, Any]] | None = Field(default=None, max_length=60)
    views: list[dict[str, Any]] | None = Field(default=None, max_length=30)
    # The colour of the database's entries in the calendar; null removes it.
    color: str | None = Field(default=None, max_length=16)


class RowCreateIn(Body):
    title: str = Field(default="", max_length=1000)
    props: dict[str, Any] | None = None
    color: str | None = Field(default=None, max_length=16)
    before_id: int | None = None
    after_id: int | None = None


class RowUpdateIn(Body):
    title: str | None = Field(default=None, max_length=1000)
    icon: str | None = Field(default=None, max_length=32)
    # Only the listed properties change; null clears a value.
    props: dict[str, Any] | None = None
    # The colour of the row (in the table and in the calendar); null removes it.
    color: str | None = Field(default=None, max_length=16)
    before_id: int | None = None
    after_id: int | None = None


class FormAnswerIn(Body):
    title: str = Field(default="", max_length=1000)
    values: dict[str, Any] = Field(default_factory=dict)


class CommentIn(Body):
    body: str = Field(min_length=1, max_length=8000)
    # The discussion being answered; without it a new one starts.
    thread: str | None = Field(default=None, max_length=24)
    kind: Literal["page", "text"] = "page"
    quote: str | None = Field(default=None, max_length=2000)


class CommentEditIn(Body):
    body: str = Field(min_length=1, max_length=8000)


class ResolveIn(Body):
    resolved: bool


class ContentSaveIn(Body):
    content: dict[str, Any]
    base_revision: int = Field(ge=0)
    force: bool = False


class PageMoveIn(Body):
    parent_id: int | None = None
    workspace_id: int | None = None
    before_id: int | None = None
    after_id: int | None = None


class VersionCreateIn(Body):
    description: str | None = Field(default=None, max_length=300)


class ShareIn(Body):
    role: Literal["viewer", "editor"]


class WorkspaceIn(Body):
    name: str = Field(min_length=1, max_length=120)


class MemberIn(Body):
    role: Literal["viewer", "editor", "owner"]


class UserCreateIn(Body):
    username: str = Field(max_length=64)
    password: str = Field(max_length=1024)
    is_admin: bool = False


class UserUpdateIn(Body):
    username: str | None = Field(default=None, max_length=64)
    is_admin: bool | None = None
    is_active: bool | None = None


class PasswordResetIn(Body):
    password: str = Field(max_length=1024)


class InviteIn(Body):
    is_admin: bool = False


class AppSettingsIn(Body):
    allow_registration: bool | None = None


class TaskToggleIn(Body):
    checked: bool


class UrlIn(Body):
    url: str = Field(min_length=1, max_length=2048)
