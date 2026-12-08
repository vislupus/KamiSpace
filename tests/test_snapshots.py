"""Automatic snapshots of the database, and a database that went back in time."""

from __future__ import annotations

import shutil
import sqlite3
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from alembic import command
from fastapi.testclient import TestClient

from app import cli, snapshots
from app.config import get_settings
from app.db import reset_engine
from app.schema import schema_state
from tests.conftest import PASSWORD
from tests.test_migrations import alembic_config, use_empty_database


def names() -> list[str]:
    return [item.name for item in snapshots.list_snapshots()]


def run(*args: str) -> int:
    return cli.build_parser().parse_args(list(args)).func(cli.build_parser().parse_args(list(args)))


def page_titles(path: Path | None = None) -> list[str]:
    connection = sqlite3.connect(path or get_settings().database_path)
    try:
        return [title for (title,) in connection.execute("SELECT title FROM pages ORDER BY id")]
    finally:
        connection.close()


def restart():
    """What a restart of the service does: a new application on the same data."""
    from app.main import create_app

    reset_engine()
    return create_app()


def test_a_snapshot_is_taken_at_every_start_when_something_changed(alice):
    # The application started once (for the fixtures): one snapshot exists.
    first = names()
    assert len(first) == 1 and first[0].endswith("_start.sqlite3")
    state = snapshots.read_state()
    assert state["snapshot"] == first[0] and state["revision"] == schema_state().head

    # alice signed in after that start, so the next start sees a change …
    time.sleep(1.1)
    restart()
    second = names()
    assert len(second) == 2
    # … and a start with nothing changed keeps no second copy of the same data.
    restart()
    assert names() == second

    alice.create_page("Written after the last snapshot")
    time.sleep(1.1)
    restart()
    third = names()
    assert len(third) == 3
    # The snapshot is a whole database of its own, with what was written.
    newest = snapshots.list_snapshots()[0]
    assert "Written after the last snapshot" in page_titles(newest.path)
    connection = sqlite3.connect(newest.path)
    try:
        assert connection.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert connection.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
    finally:
        connection.close()
    # Snapshots are not offered as downloadable backups and are not inside them.
    assert not any(
        snapshots.PREFIX in item for item in map(str, get_settings().backups_dir.glob("*.zip"))
    )


def test_a_copy_is_kept_before_a_migration_changes_the_database(tmp_path, monkeypatch):
    use_empty_database(tmp_path, monkeypatch)
    get_settings().ensure_directories()
    command.upgrade(alembic_config(), "0002")
    connection = sqlite3.connect(get_settings().database_path)
    connection.execute(
        "INSERT INTO users (username, password_hash, is_admin, is_active, created_at, updated_at)"
        " VALUES ('old', 'x', 0, 1, '2026-11-13 15:09:07', '2026-11-13 15:09:07')"
    )
    connection.commit()
    connection.close()
    assert names() == []

    restart()  # migrates 0002 → head
    assert schema_state().status == "ok"
    kept = snapshots.list_snapshots()
    assert kept, "a snapshot from before the migration"
    oldest = kept[-1]
    before = snapshots.describe(oldest.path)
    assert before["revision"] == "0002" and before["users"] == 1
    reset_engine()
    get_settings.cache_clear()


def test_a_database_replaced_by_an_old_copy_is_refused(alice, data_dir, template_data_dir, capsys):
    """What happened in production: the file was swapped for one from weeks before."""
    alice.create_page("Real work")
    alice.create_page("More real work")
    time.sleep(1.1)
    restart()  # a snapshot with the real work in it
    real = snapshots.read_state()
    assert real["pages"] >= 2

    # The database file is overwritten by an old one (here: the empty template).
    reset_engine()
    database = get_settings().database_path
    for suffix in ("-wal", "-shm"):
        Path(str(database) + suffix).unlink(missing_ok=True)
    shutil.copy(template_data_dir / "database.sqlite3", database)
    assert page_titles() == []
    before = sorted(path.name for path in data_dir.rglob("*") if path.is_file())

    # The application does not start on it …
    with pytest.raises(snapshots.RolledBack) as refused:
        restart()
    assert "OLDER than the last snapshot" in str(refused.value)
    assert "restore-snapshot" in str(refused.value)
    # … `migrate` does not touch it …
    assert run("migrate") == 1
    assert "OLDER than the last snapshot" in capsys.readouterr().err
    # … `status` says so, and nothing was written or removed.
    assert run("status") == 1
    output = capsys.readouterr()
    assert "Snapshots:" in output.out and "restore-snapshot" in output.err
    assert page_titles() == []
    assert sorted(path.name for path in data_dir.rglob("*") if path.is_file()) == before
    assert snapshots.read_state() == real

    # The newest snapshot is put back; what was there is moved aside, not deleted.
    assert run("restore-snapshot", "--yes") == 0
    assert "Restored." in capsys.readouterr().out
    assert {"Real work", "More real work"} <= set(page_titles())
    aside = list(snapshots.snapshots_dir().glob("replaced-*/database.sqlite3"))
    assert len(aside) == 1 and page_titles(aside[0]) == []

    # And the application runs again, with alice's account and pages.
    client = TestClient(restart())
    login = client.post("/api/auth/login", json={"username": "alice", "password": PASSWORD})
    assert login.status_code == 200
    titles = [page["title"] for page in client.get("/api/tree").json()["pages"]]
    assert {"Real work", "More real work"} <= set(titles)


def test_an_older_database_can_be_accepted_on_purpose(alice, template_data_dir, capsys):
    alice.create_page("Will be given up")
    time.sleep(1.1)
    restart()
    reset_engine()
    database = get_settings().database_path
    for suffix in ("-wal", "-shm"):
        Path(str(database) + suffix).unlink(missing_ok=True)
    shutil.copy(template_data_dir / "database.sqlite3", database)
    with pytest.raises(snapshots.RolledBack):
        restart()

    assert run("accept-database") == 0
    assert "Accepted" in capsys.readouterr().out
    restart()  # starts
    assert snapshots.rollback_problem() is None
    # The snapshots from before are still there to go back to.
    assert any("Will be given up" in page_titles(item.path) for item in snapshots.list_snapshots())
    assert run("snapshots") == 0
    assert "activity up to" in capsys.readouterr().out


def test_restoring_a_backup_is_going_back_on_purpose(alice, monkeypatch, capsys):
    from app.services import backups

    alice.create_page("In the backup")
    archive = backups.create_backup()
    alice.create_page("After the backup")
    time.sleep(1.1)
    restart()
    reset_engine()
    assert run("restore", str(archive), "--yes") == 0
    capsys.readouterr()
    # No refusal afterwards, and what was replaced was copied first.
    restart()
    assert "After the backup" not in page_titles()
    kept = [
        item for item in snapshots.list_snapshots() if "After the backup" in page_titles(item.path)
    ]
    assert kept, "the state from before the restore is among the snapshots"


def test_old_snapshots_are_thinned_out_but_never_the_recent_ones(data_dir, app):
    directory = snapshots.snapshots_dir()
    for path in directory.glob("database-*"):
        path.unlink()
    source = get_settings().database_path
    now = datetime.now(UTC)
    # Six a day for fifty days.
    for day in range(50):
        for hour in range(0, 24, 4):
            moment = now - timedelta(days=day, hours=hour)
            shutil.copy(source, directory / f"database-{moment:%Y%m%d-%H%M%S}_scheduled.sqlite3")
    assert len(snapshots.list_snapshots()) == 300
    snapshots._prune(get_settings())
    kept = snapshots.list_snapshots()
    # The twenty newest, and one per day for a month.
    assert [item.name for item in kept[:20]] == sorted(
        (path.name for path in directory.glob("database-*")), reverse=True
    )[:20]
    days = {item.taken_at.strftime("%Y%m%d") for item in kept}
    assert 28 <= len(days) <= 32
    assert len(kept) <= 20 + 31
    assert kept[-1].taken_at >= now - timedelta(days=31)


def test_a_second_copy_goes_to_another_place_when_one_is_configured(
    tmp_path, data_dir, monkeypatch
):
    elsewhere = tmp_path / "another-disk"
    monkeypatch.setenv("KAMISPACE_SNAPSHOT_COPY_DIR", str(elsewhere))
    get_settings.cache_clear()
    restart()
    assert names() and sorted(path.name for path in elsewhere.iterdir()) == sorted(names())
    get_settings.cache_clear()


def test_the_scheduled_snapshot_runs_while_the_server_is_up(alice, app, monkeypatch):
    monkeypatch.setenv("KAMISPACE_SNAPSHOT_HOURS", "0.00005")  # every 0.18 s
    get_settings.cache_clear()
    before = len(names())
    alice.create_page("Written while running")
    time.sleep(1.1)
    with TestClient(restart()):  # the server's lifespan
        deadline = time.time() + 5
        while time.time() < deadline and not any(
            name.endswith("_scheduled.sqlite3") for name in names()
        ):
            alice.create_page(f"Page {time.time()}")
            time.sleep(0.3)
    assert any(name.endswith("_scheduled.sqlite3") for name in names())
    assert len(names()) > before
    get_settings.cache_clear()
