"""Removing an account for good.

What belongs to the person alone goes with them: their private space and
every page in it. What they shared with a team stays with the team. Nobody is
handed somebody else's private pages — not even the administrator who deletes
the account.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.models import (
    ROLE_OWNER,
    WORKSPACE_PERSONAL,
    Page,
    User,
    Workspace,
    WorkspaceMember,
)
from app.services import pages


@dataclass
class DeletionPlan:
    # Spaces that disappear with the account: the private one, and team
    # spaces in which the person is the only member.
    removed: list[Workspace] = field(default_factory=list)
    # Team spaces that lose their only owner: who takes over.
    handed_over: list[tuple[Workspace, User]] = field(default_factory=list)
    pages: int = 0

    def describe(self) -> dict[str, Any]:
        return {
            "pages": self.pages,
            "spaces_removed": [
                space.name for space in self.removed if space.kind != WORKSPACE_PERSONAL
            ],
            "spaces_handed_over": [
                {"name": space.name, "to": heir.username} for space, heir in self.handed_over
            ],
        }


def deletion_plan(db: Session, user: User) -> DeletionPlan:
    plan = DeletionPlan()
    memberships = db.execute(
        select(WorkspaceMember, Workspace)
        .join(Workspace, Workspace.id == WorkspaceMember.workspace_id)
        .where(WorkspaceMember.user_id == user.id)
    ).all()
    for member, space in memberships:
        if space.kind == WORKSPACE_PERSONAL:
            if space.owner_id == user.id:
                plan.removed.append(space)
            continue
        others = list(
            db.execute(
                select(WorkspaceMember, User)
                .join(User, User.id == WorkspaceMember.user_id)
                .where(WorkspaceMember.workspace_id == space.id, User.id != user.id)
                .order_by(WorkspaceMember.created_at, User.id)
            ).all()
        )
        if not others:
            plan.removed.append(space)
        elif member.role == ROLE_OWNER and not any(
            other.role == ROLE_OWNER for other, _user in others
        ):
            # The space must not be left without anybody who can manage it:
            # whoever has been in it longest (active people first) takes over.
            ranked = sorted(others, key=lambda pair: not pair[1].is_active)
            plan.handed_over.append((space, ranked[0][1]))
    # A private space somebody else's membership cannot exist in, but one
    # whose owner is this person and that has no membership row is theirs too.
    known = {space.id for space in plan.removed}
    for space in db.execute(
        select(Workspace).where(Workspace.kind == WORKSPACE_PERSONAL, Workspace.owner_id == user.id)
    ).scalars():
        if space.id not in known:
            plan.removed.append(space)
    if plan.removed:
        plan.pages = db.execute(
            select(func.count())
            .select_from(Page)
            .where(Page.workspace_id.in_([space.id for space in plan.removed]))
        ).scalar_one()
    return plan


def delete_user(db: Session, user: User, plan: DeletionPlan) -> list[Path]:
    """Delete the account as planned. Returns the files to unlink after the commit."""
    paths: list[Path] = []
    for space, heir in plan.handed_over:
        member = db.get(WorkspaceMember, (space.id, heir.id))
        if member is not None:
            member.role = ROLE_OWNER
        if space.owner_id == user.id:
            space.owner_id = heir.id
    for space in plan.removed:
        root_ids = list(
            db.execute(
                select(Page.id).where(Page.workspace_id == space.id, Page.parent_id.is_(None))
            ).scalars()
        )
        paths.extend(pages.purge_pages(db, root_ids))
        db.delete(space)
        db.flush()
    # Sessions, memberships, grants, favourites and visits go with the
    # account; what the person wrote elsewhere stays, without a name on it.
    db.delete(db.get(User, user.id))
    db.flush()
    return paths
