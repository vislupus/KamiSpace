"""Automatic copies of the database, and noticing when it went back in time.

Losing what people wrote is the one failure that cannot be repaired
afterwards, so the application looks after its own safety net:

* a **snapshot** of the database is taken before anything changes it from
  the outside — at every start (so before new code touches the data),
  before every migration and before a restore — and every few hours while
  the application runs. Snapshots are whole, consistent copies made with
  SQLite's backup API; one is only kept when the data differs from the
  snapshot before it.
* next to them the application remembers how recent the newest activity in
  the database was. A database that is *older* than that at the next start
  was replaced by an old copy (a restored file, a folder copied over the
  data directory). The application then refuses to start or to migrate,
  and says how to bring the newest snapshot back.

Uploaded files are not part of a snapshot: they are stored once, under the
hash of their content, and are never rewritten.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import shutil
import sqlite3
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from app.config import Settings, get_settings

logger = logging.getLogger("kamispace")

PREFIX = "database-"
SUFFIX = ".sqlite3"
STATE_FILE = "state.json"
# Kept: the newest ones whatever their age, and the last of each day for a month.
KEEP_NEWEST = 20
KEEP_DAYS = 30
# Where the newest activity is read from: (table, column). Rows of these
# tables are added all the time and the newest ones are not removed.
ACTIVITY = (
    ("audit_events", "created_at"),
    ("pages", "updated_at"),
    ("page_versions", "created_at"),
    ("sessions", "last_seen_at"),
    ("sessions", "created_at"),
    ("users", "updated_at"),
    ("users", "last_login_at"),
)
# A clock set back by a little is not a database that went back in time.
TOLERANCE = timedelta(minutes=2)


class RolledBack(RuntimeError):
    """The database is older than the newest snapshot of it."""


@dataclass(frozen=True)
class Snapshot:
    path: Path
    taken_at: datetime
    reason: str

    @property
    def name(self) -> str:
        return self.path.name


def snapshots_dir(settings: Settings | None = None) -> Path:
    return (settings or get_settings()).backups_dir / "auto"


def _parse_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


def describe(database: Path) -> dict[str, Any] | None:
    """What is in a database file: its newest activity and how much it holds.

    None when the file is missing or is not a KamiSpace database yet.
    """
    if not database.is_file():
        return None
    try:
        connection = sqlite3.connect(database, timeout=15)
    except sqlite3.Error:
        return None
    try:
        latest: datetime | None = None
        for table, column in ACTIVITY:
            try:
                row = connection.execute(f'SELECT MAX("{column}") FROM "{table}"').fetchone()
            except sqlite3.Error:
                continue  # an older schema without this table or column
            moment = _parse_time(row[0] if row else None)
            if moment and (latest is None or moment > latest):
                latest = moment
        counts: dict[str, int] = {}
        for table in ("users", "pages"):
            try:
                counts[table] = connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
            except sqlite3.Error:
                return None  # no such table: not a database of this application
        try:
            row = connection.execute("SELECT version_num FROM alembic_version").fetchone()
            revision = row[0] if row else None
        except sqlite3.Error:
            revision = None
        return {
            "latest_activity": latest.isoformat() if latest else None,
            "users": counts["users"],
            "pages": counts["pages"],
            "revision": revision,
        }
    finally:
        connection.close()


@contextlib.contextmanager
def _lock(settings: Settings) -> Iterator[None]:
    """One process at a time (several workers start and tick together)."""
    settings.ensure_directories()
    with open(settings.temp_dir / "snapshot.lock", "w") as handle:
        try:
            import fcntl
        except ImportError:  # not available on Windows
            yield
            return
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def read_state(settings: Settings | None = None) -> dict[str, Any]:
    path = snapshots_dir(settings) / STATE_FILE
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return state if isinstance(state, dict) else {}


def _write_state(settings: Settings, state: dict[str, Any]) -> None:
    directory = snapshots_dir(settings)
    directory.mkdir(parents=True, exist_ok=True)
    temporary = directory / f"{STATE_FILE}.tmp"
    temporary.write_text(json.dumps(state, indent=2), encoding="utf-8")
    temporary.replace(directory / STATE_FILE)


def list_snapshots(settings: Settings | None = None) -> list[Snapshot]:
    """Newest first."""
    directory = snapshots_dir(settings)
    found: list[Snapshot] = []
    for path in directory.glob(f"{PREFIX}*{SUFFIX}") if directory.is_dir() else []:
        stamp, _, reason = path.name[len(PREFIX) : -len(SUFFIX)].partition("_")
        try:
            taken = datetime.strptime(stamp, "%Y%m%d-%H%M%S").replace(tzinfo=UTC)
        except ValueError:
            continue
        found.append(Snapshot(path=path, taken_at=taken, reason=reason or "manual"))
    return sorted(found, key=lambda item: item.name, reverse=True)


def _digest(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _prune(settings: Settings) -> None:
    kept_days: set[str] = set()
    horizon = datetime.now(UTC) - timedelta(days=KEEP_DAYS)
    for index, snapshot in enumerate(list_snapshots(settings)):
        day = snapshot.taken_at.strftime("%Y%m%d")
        last_of_its_day = day not in kept_days
        kept_days.add(day)
        if index < KEEP_NEWEST or (last_of_its_day and snapshot.taken_at >= horizon):
            continue
        with contextlib.suppress(OSError):
            snapshot.path.unlink()


def take_snapshot(reason: str, settings: Settings | None = None) -> Snapshot | None:
    """Copy the database into the snapshots folder.

    Returns the snapshot, or None when there was nothing new to keep: no
    database yet, or no change since the snapshot before.
    """
    settings = settings or get_settings()
    if describe(settings.database_path) is None:
        return None
    directory = snapshots_dir(settings)
    with _lock(settings):
        directory.mkdir(parents=True, exist_ok=True)
        now = datetime.now(UTC)
        target = directory / f"{PREFIX}{now:%Y%m%d-%H%M%S}_{reason}{SUFFIX}"
        temporary = directory / f".{target.name}.tmp"
        with contextlib.suppress(OSError):
            temporary.unlink()
        source = sqlite3.connect(settings.database_path, timeout=30)
        try:
            copy = sqlite3.connect(temporary)
            try:
                source.backup(copy)
                # The copy as one plain file, whatever mode the original is in.
                copy.execute("PRAGMA journal_mode=DELETE")
                healthy = copy.execute("PRAGMA quick_check").fetchone()
            finally:
                copy.close()
        finally:
            source.close()
        if not healthy or healthy[0] != "ok":
            temporary.unlink(missing_ok=True)
            logger.error("A snapshot of the database failed its check and was not kept")
            return None

        state = read_state(settings)
        digest = _digest(temporary)
        newest = list_snapshots(settings)
        if newest and state.get("digest") == digest and state.get("snapshot") == newest[0].name:
            temporary.unlink(missing_ok=True)
            return None
        if target.exists():  # two in the same second
            target = target.with_name(f"{target.name[: -len(SUFFIX)]}-{digest[:6]}{SUFFIX}")
        temporary.replace(target)
        contents = describe(target) or {}
        _write_state(
            settings,
            {
                "snapshot": target.name,
                "digest": digest,
                "taken_at": now.isoformat(),
                "reason": reason,
                **contents,
            },
        )
        _prune(settings)
    _copy_elsewhere(target, settings)
    logger.info("Snapshot of the database kept: %s (%s)", target.name, reason)
    return Snapshot(path=target, taken_at=now, reason=reason)


def _copy_elsewhere(snapshot: Path, settings: Settings) -> None:
    """A second copy outside the data directory, when one is configured."""
    directory = settings.snapshot_copy_dir
    if directory is None:
        return
    try:
        directory.mkdir(parents=True, exist_ok=True)
        shutil.copy2(snapshot, directory / snapshot.name)
        copies = sorted(directory.glob(f"{PREFIX}*{SUFFIX}"), reverse=True)
        for old in copies[KEEP_NEWEST + KEEP_DAYS :]:
            old.unlink(missing_ok=True)
    except OSError as error:
        logger.error("The snapshot could not be copied to %s: %s", directory, error)


def rollback_problem(settings: Settings | None = None) -> str | None:
    """Why the database looks replaced by an older copy, or None when it does not."""
    settings = settings or get_settings()
    state = read_state(settings)
    remembered = _parse_time(state.get("latest_activity"))
    if remembered is None:
        return None
    current = describe(settings.database_path)
    if current is None:
        return (
            f"The database {settings.database_path} is missing or empty, but there is a snapshot "
            f"of it with {state.get('pages')} page(s) from {state.get('taken_at')}."
        )
    latest = _parse_time(current["latest_activity"])
    if latest is not None and latest >= remembered - TOLERANCE:
        return None
    return (
        f"The database {settings.database_path} is OLDER than the last snapshot of it: its "
        f"newest activity is {current['latest_activity'] or 'none'} ({current['users']} user(s), "
        f"{current['pages']} page(s)), while the snapshot {state.get('snapshot')} has activity "
        f"up to {state.get('latest_activity')} ({state.get('users')} user(s), "
        f"{state.get('pages')} page(s)). The database file was replaced by an old copy."
    )


def guard(settings: Settings | None = None) -> None:
    """Stop when the database went back in time; say what to do."""
    settings = settings or get_settings()
    problem = rollback_problem(settings)
    if problem is None:
        return
    message = (
        f"{problem}\nNothing was changed. To bring the newest snapshot back: "
        "`python -m app restore-snapshot`. To see what there is: `python -m app snapshots`. "
        "If the database that is here now really is the one to use: "
        "`python -m app accept-database`."
    )
    logger.critical(message)
    raise RolledBack(message)


def accept(settings: Settings | None = None) -> Snapshot | None:
    """The database that is here now is the right one: snapshot it and remember it."""
    settings = settings or get_settings()
    with _lock(settings):
        state = read_state(settings)
        # Forget what was remembered, so that the snapshot below is taken and stands.
        state.pop("latest_activity", None)
        state.pop("digest", None)
        _write_state(settings, state)
    return take_snapshot("accepted", settings)


def restore_snapshot(name: str | None = None, settings: Settings | None = None) -> dict[str, Any]:
    """Put a snapshot (the newest by default) in the place of the database.

    The application must not be running. What is replaced is moved aside,
    never deleted.
    """
    settings = settings or get_settings()
    available = list_snapshots(settings)
    chosen = next((item for item in available if name in (None, item.name)), None)
    if chosen is None:
        raise FileNotFoundError(name or "There are no snapshots")
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    aside = snapshots_dir(settings) / f"replaced-{stamp}"
    with _lock(settings):
        aside.mkdir(parents=True, exist_ok=True)
        for suffix in ("", "-wal", "-shm"):
            current = Path(str(settings.database_path) + suffix)
            if current.exists():
                shutil.move(str(current), aside / current.name)
        shutil.copy2(chosen.path, settings.database_path)
        contents = describe(settings.database_path) or {}
        _write_state(
            settings,
            {
                "snapshot": chosen.name,
                "digest": _digest(chosen.path),
                "taken_at": chosen.taken_at.isoformat(),
                "reason": chosen.reason,
                **contents,
            },
        )
    return {"snapshot": chosen.name, "replaced": str(aside), **contents}


# -- while the application runs ----------------------------------------------------------


def start_periodic(settings: Settings | None = None) -> threading.Event | None:
    """Take a snapshot every few hours. Returns the event that stops it."""
    settings = settings or get_settings()
    hours = settings.snapshot_hours
    if hours <= 0:
        return None
    stop = threading.Event()

    def run() -> None:
        while not stop.wait(hours * 3600):
            try:
                take_snapshot("scheduled", settings)
            except Exception:
                logger.exception("The scheduled snapshot of the database failed")

    threading.Thread(target=run, name="kamispace-snapshots", daemon=True).start()
    return stop
