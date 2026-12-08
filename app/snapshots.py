"""Automatic copies of the database, and noticing when it went back in time.

Losing what people wrote is the one failure that cannot be repaired
afterwards, so the application looks after its own safety net:

* a **snapshot** of the database is taken before anything changes it from
  the outside — at every start (so before new code touches the data),
  before every migration and before a restore — and every few hours while
  the application runs. Snapshots are whole, consistent copies made with
  SQLite's backup API; one is only kept when the data differs from the
  snapshot before it.
* while it runs, the application **keeps the database file open and watches
  its place on disk**. When the file there is swapped for another one (a
  folder uploaded over the data directory, a file copied into place), the
  running server still has the real database — but only until it stops. It
  is copied out at once ("rescued"), again whenever it changes, and one last
  time when the server stops.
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
import os
import shutil
import sqlite3
import threading
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from app.config import Settings, get_settings

logger = logging.getLogger("kamispace")

PREFIX = "database-"
SUFFIX = ".sqlite3"
STATE_FILE = "state.json"
# Written by a running server that found its database file swapped; read by
# every other process before it opens whatever is at the database's path.
MARKER_FILE = "REPLACED"
# Kept: the newest ones whatever their age, and the last of each day for a month.
KEEP_NEWEST = 48
KEEP_DAYS = 30
# How often the running server looks whether its database file is still the
# one at the database's path.
CHECK_SECONDS = 5.0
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
        taken = None
        # With microseconds, so that names sort in the order the copies were made.
        for pattern in ("%Y%m%d-%H%M%S-%f", "%Y%m%d-%H%M%S"):
            with contextlib.suppress(ValueError):
                taken = datetime.strptime(stamp, pattern).replace(tzinfo=UTC)
                break
        if taken is None:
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


def take_snapshot(
    reason: str,
    settings: Settings | None = None,
    *,
    source: sqlite3.Connection | None = None,
) -> Snapshot | None:
    """Copy the database into the snapshots folder.

    Returns the snapshot, or None when there was nothing new to keep: no
    database yet, or no change since the snapshot before.

    ``source`` is a connection that is open already: the copy is made
    through it, without opening the file at the database's path (which may
    not be the database any more).
    """
    settings = settings or get_settings()
    if source is None and describe(settings.database_path) is None:
        return None
    directory = snapshots_dir(settings)
    with _lock(settings):
        directory.mkdir(parents=True, exist_ok=True)
        now = datetime.now(UTC)
        newest = list_snapshots(settings)
        if newest and newest[0].taken_at >= now:  # a clock that stepped back
            now = newest[0].taken_at + timedelta(microseconds=1)
        target = directory / f"{PREFIX}{now:%Y%m%d-%H%M%S-%f}_{reason}{SUFFIX}"
        temporary = directory / f".{target.name}.tmp"
        with contextlib.suppress(OSError):
            temporary.unlink()
        opened = source or sqlite3.connect(settings.database_path, timeout=30)
        try:
            copy = sqlite3.connect(temporary)
            try:
                opened.backup(copy)
                # The copy as one plain file, whatever mode the original is in.
                copy.execute("PRAGMA journal_mode=DELETE")
                healthy = copy.execute("PRAGMA quick_check").fetchone()
            finally:
                copy.close()
        finally:
            if source is None:
                opened.close()
        if not healthy or healthy[0] != "ok":
            temporary.unlink(missing_ok=True)
            logger.error("A snapshot of the database failed its check and was not kept")
            return None

        state = read_state(settings)
        digest = _digest(temporary)
        if newest and state.get("digest") == digest and state.get("snapshot") == newest[0].name:
            temporary.unlink(missing_ok=True)
            return None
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


def reported_replaced(settings: Settings | None = None) -> str | None:
    """What a running server reported about its database file, or None.

    Checked before the file at the database's path is opened at all: while
    that server runs, the write-ahead log beside it belongs to the real
    database, and opening the other file would mix the two.
    """
    marker = snapshots_dir(settings) / MARKER_FILE
    try:
        return marker.read_text(encoding="utf-8").strip() or "The database file was replaced."
    except OSError:
        return None


def rollback_problem(settings: Settings | None = None) -> str | None:
    """Why the database looks replaced by an older copy, or None when it does not."""
    settings = settings or get_settings()
    reported = reported_replaced(settings)
    if reported:
        return reported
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


def set_foreign_log_aside(settings: Settings | None = None) -> Path | None:
    """After a swap under a running server: move the old database's log away.

    The write-ahead log (and its index) beside the database file then still
    belong to the database that was there before. Whoever opened the new
    file next to them would read the two as one. The server must be stopped.
    Returns where they were put, or None when there was nothing to move.
    """
    settings = settings or get_settings()
    if reported_replaced(settings) is None:
        return None
    stamp = datetime.now(UTC).strftime("%Y%m%d-%H%M%S")
    aside = snapshots_dir(settings) / f"replaced-{stamp}"
    moved = False
    for suffix in ("-wal", "-shm"):
        current = Path(str(settings.database_path) + suffix)
        if current.exists():
            aside.mkdir(parents=True, exist_ok=True)
            shutil.move(str(current), aside / current.name)
            moved = True
    return aside if moved else None


def accept(settings: Settings | None = None) -> Snapshot | None:
    """The database that is here now is the right one: snapshot it and remember it."""
    settings = settings or get_settings()
    set_foreign_log_aside(settings)
    with _lock(settings):
        (snapshots_dir(settings) / MARKER_FILE).unlink(missing_ok=True)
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
        (snapshots_dir(settings) / MARKER_FILE).unlink(missing_ok=True)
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

# Set in a process whose database file was swapped under it (see `watch`).
_replaced: str | None = None


def replaced_problem() -> str | None:
    """What this process noticed about its database file, or None."""
    return _replaced


def file_identity(path: Path) -> tuple[int, int] | None:
    """Which file is at a path: device and inode. None when there is none."""
    try:
        stat = os.stat(path)
    except OSError:
        return None
    return (stat.st_dev, stat.st_ino)


def mark_replaced(settings: Settings | None = None) -> str:
    """This process found another file where its database was. Say so, everywhere."""
    global _replaced
    settings = settings or get_settings()
    if _replaced is None:
        _replaced = (
            f"The file at {settings.database_path} was replaced or removed while the server "
            "was running. The server still has the real database, but only until it stops; "
            "it is copied to the snapshots folder. Stop the service, run "
            "`python -m app restore-snapshot`, start it again — and find out what overwrote "
            "the data directory (never upload a data/ folder)."
        )
        logger.critical(_replaced)
        with contextlib.suppress(OSError):
            directory = snapshots_dir(settings)
            directory.mkdir(parents=True, exist_ok=True)
            (directory / MARKER_FILE).write_text(_replaced, encoding="utf-8")
    return _replaced


def watch(settings: Settings | None = None) -> Callable[[], None] | None:
    """Look after the database while the server runs. Returns what stops it.

    A connection is kept open for as long as the server lives. Through it
    the real database stays reachable even when the file at its path is
    replaced or deleted: the copy that is then made is the only way to get
    the data out before the server stops.
    """
    global _replaced
    settings = settings or get_settings()
    path = settings.database_path
    if not path.is_file():
        return None
    stop = threading.Event()
    _replaced = None

    def run() -> None:
        keeper = sqlite3.connect(path, timeout=30)
        try:
            keeper.execute("SELECT COUNT(*) FROM sqlite_master").fetchone()  # really open it
            identity = file_identity(path)
            hours = settings.snapshot_hours
            due = time.monotonic() + hours * 3600
            replaced = False

            def look() -> None:
                nonlocal replaced
                if not replaced and (_replaced or file_identity(path) != identity):
                    replaced = True
                    mark_replaced(settings)

            while not stop.wait(CHECK_SECONDS):
                try:
                    look()
                    if replaced:
                        take_snapshot("rescued", settings, source=keeper)
                    elif hours > 0 and time.monotonic() >= due:
                        due = time.monotonic() + hours * 3600
                        take_snapshot("scheduled", settings)
                except Exception:
                    logger.exception("Looking after the database failed")
            # The server is stopping: one last copy of what it had.
            try:
                look()
                if replaced:
                    take_snapshot("rescued", settings, source=keeper)
                else:
                    take_snapshot("stop", settings)
            except Exception:
                logger.exception("The last snapshot before stopping failed")
        finally:
            keeper.close()

    thread = threading.Thread(target=run, name="kamispace-database-watch", daemon=True)
    thread.start()

    def finish() -> None:
        stop.set()
        thread.join(timeout=30)

    return finish
