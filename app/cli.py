"""Command line interface: ``python -m app <command>``."""

from __future__ import annotations

import argparse
import getpass
import sys
from pathlib import Path

from app.config import BASE_DIR, get_settings
from app.db import reset_engine, session_scope
from app.errors import AppError
from app.schema import (
    MIGRATIONS_DIR,
    _revisions,
    explain,
    run_migrations,
    schema_state,
)


def cmd_run(args: argparse.Namespace) -> int:
    import uvicorn

    settings = get_settings()
    # A database that went back in time is not started on (see app/snapshots.py).
    if _refuse_rolled_back(settings):
        return 1
    if settings.auto_migrate:
        run_migrations()
    workers = args.workers or settings.workers
    if args.reload and workers > 1:
        print("--reload runs a single process; ignoring --workers.", file=sys.stderr)
        workers = 1
    uvicorn.run(
        "app.main:app",
        host=args.host or settings.host,
        port=args.port or settings.port,
        reload=args.reload,
        # Each worker is its own process with its own database connections;
        # SQLite (in WAL mode) lets them read at the same time.
        workers=None if workers == 1 else workers,
        proxy_headers=True,
        forwarded_allow_ips=args.forwarded_allow_ips,
        log_level=settings.log_level.lower(),
    )
    return 0


def _refuse_rolled_back(settings) -> bool:
    """Say so and return True when the database was replaced by an older copy."""
    from app import snapshots

    problem = snapshots.rollback_problem(settings)
    if problem is None:
        return False
    print(
        f"{problem}\n\nNothing was changed. To bring the newest snapshot back:\n"
        "    python -m app restore-snapshot\n"
        "To see the snapshots there are:\n"
        "    python -m app snapshots\n"
        "If the database that is here now really is the one to use:\n"
        "    python -m app accept-database",
        file=sys.stderr,
    )
    return True


def cmd_snapshots(_args: argparse.Namespace) -> int:
    """List the automatic snapshots of the database, newest first."""
    from app import snapshots

    settings = get_settings()
    found = snapshots.list_snapshots(settings)
    print(f"Snapshots in {snapshots.snapshots_dir(settings)}:")
    if not found:
        print("  none yet (the first is taken when the application starts)")
    for item in found:
        contents = snapshots.describe(item.path) or {}
        print(
            f"  {item.name}  {item.path.stat().st_size / 1024:8.0f} KB  "
            f"{contents.get('users', '?')} user(s), {contents.get('pages', '?')} page(s), "
            f"activity up to {contents.get('latest_activity') or 'none'}"
        )
    if _refuse_rolled_back(settings):
        return 1
    now = snapshots.describe(settings.database_path)
    if now:
        print(
            f"\nThe database now: {now['users']} user(s), {now['pages']} page(s), "
            f"activity up to {now['latest_activity'] or 'none'}"
        )
    return 0


def cmd_restore_snapshot(args: argparse.Namespace) -> int:
    from app import snapshots

    settings = get_settings()
    found = snapshots.list_snapshots(settings)
    chosen = next((item for item in found if args.name in (None, item.name)), None)
    if chosen is None:
        raise AppError(f"Snapshot not found: {args.name or '(there are none)'}")
    contents = snapshots.describe(chosen.path) or {}
    print(
        f"Snapshot {chosen.name}: {contents.get('users')} user(s), {contents.get('pages')} "
        f"page(s), activity up to {contents.get('latest_activity')}."
    )
    if not args.yes:
        print("\nThis replaces the current database (it is moved aside, not deleted).")
        print("Stop the server first.")
        if input("Type 'restore' to continue: ").strip().lower() != "restore":
            print("Aborted.")
            return 1
    reset_engine()
    result = snapshots.restore_snapshot(chosen.name, settings)
    run_migrations()
    print("Restored.")
    print(f"What was there before was moved to {result['replaced']}")
    return 0


def cmd_accept_database(_args: argparse.Namespace) -> int:
    """After replacing the database on purpose: this one is the right one."""
    from app import snapshots

    settings = get_settings()
    # First of all, nothing of the database that was here before may be left
    # beside the file (the server must be stopped).
    snapshots.set_foreign_log_aside(settings)
    now = snapshots.describe(settings.database_path)
    if now is None:
        raise AppError(f"There is no database at {settings.database_path}")
    snapshots.accept(settings)
    print(
        f"Accepted: {now['users']} user(s), {now['pages']} page(s), activity up to "
        f"{now['latest_activity'] or 'none'}. A snapshot of it was taken."
    )
    return 0


def cmd_migrate(args: argparse.Namespace) -> int:
    settings = get_settings()
    if _refuse_rolled_back(settings):
        return 1
    before = schema_state(settings)
    print(f"Database:   {settings.database_path}")
    print(f"Migrations: {MIGRATIONS_DIR / 'versions'} (newest: {before.head or 'none'})")
    if before.status in ("incomplete", "ahead"):
        print(f"\n{explain(before, settings)}", file=sys.stderr)
        return 1
    if args.assume is not None:
        _head, known = _revisions()
        if args.assume not in known:
            print(f"Unknown revision {args.assume!r}. Known: {', '.join(known)}", file=sys.stderr)
            return 1
        print(f"Treating the database as schema revision {args.assume}.")
    run_migrations(assume=args.assume)
    after = schema_state(settings)
    if after.status != "ok":
        # Never report success on the revision number alone.
        print(f"\n{explain(after, settings)}", file=sys.stderr)
        return 1
    if before.current == after.current and args.assume is None:
        print(f"Already up to date: schema revision {after.current}, all tables checked.")
    else:
        start = args.assume or before.current or "none"
        print(f"Upgraded from schema revision {start} to {after.current}.")
    return 0


def cmd_status(_args: argparse.Namespace) -> int:
    """Which code, which data and whether they fit: the first thing to check."""
    import sqlite3

    from app import __version__, snapshots

    settings = get_settings()
    if snapshots.reported_replaced(settings):
        # Said without opening the file that is at the database's path now.
        print(f"KamiSpace {__version__}")
        print(f"Data:       {settings.data_dir}")
        _refuse_rolled_back(settings)
        return 1
    state = schema_state(settings)
    print(f"KamiSpace {__version__} (needs schema revision {state.required})")
    print(f"Code:       {BASE_DIR}")
    print(f"Migrations: {MIGRATIONS_DIR / 'versions'} (newest: {state.head or 'none'})")
    print(f"Data:       {settings.data_dir}")
    print(f"Database:   {settings.database_path}")
    print(f"Log:        {settings.logs_dir / 'kamispace.log'}")
    if not settings.database_path.is_file():
        print("            (the database does not exist yet; it is created on the first start)")
        return 0 if state.status != "incomplete" else 1
    connection = sqlite3.connect(settings.database_path, timeout=5)
    try:
        users = connection.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        pages = connection.execute("SELECT COUNT(*) FROM pages").fetchone()[0]
        print(f"Contents:   {users} user(s), {pages} page(s)")
    except sqlite3.OperationalError as error:
        print(f"Contents:   could not be read ({error})")
    finally:
        connection.close()
    print(f"Schema:     revision {state.current or 'none'} — {state.status}")
    kept = snapshots.list_snapshots(settings)
    newest = f"newest {kept[0].name}" if kept else "none yet"
    print(f"Snapshots:  {len(kept)} in {snapshots.snapshots_dir(settings)} ({newest})")
    if state.status != "ok":
        print(f"\n{explain(state, settings)}")
        return 1
    if _refuse_rolled_back(settings):
        return 1
    return 0


def _read_password(args: argparse.Namespace) -> str:
    if args.password:
        return args.password
    if not sys.stdin.isatty():
        return sys.stdin.readline().rstrip("\n")
    password = getpass.getpass("Password: ")
    if getpass.getpass("Repeat password: ") != password:
        raise AppError("Passwords do not match")
    return password


def cmd_create_admin(args: argparse.Namespace) -> int:
    from app.services import auth

    run_migrations()
    username = args.username or input("Username: ")
    password = _read_password(args)
    with session_scope() as db:
        user = auth.create_user(db, username=username, password=password, is_admin=True)
        print(f"Administrator '{user.username}' created.")
    return 0


def cmd_reset_password(args: argparse.Namespace) -> int:
    from app.services import auth

    password = _read_password(args)
    with session_scope() as db:
        user = auth.find_user(db, args.username)
        if user is None:
            raise AppError(f"No user named '{args.username}'")
        auth.set_password(db, user, password)
        user.is_active = True
        print(f"Password updated for '{user.username}'. All their sessions were signed out.")
    return 0


def cmd_backup(_args: argparse.Namespace) -> int:
    """The command to run before the code is updated: everything, copied and checked.

    Safe while the server runs. It refuses to pass an old database off as a
    backup, and says what is in the archive so that a wrong one is seen.
    """
    import shutil
    import sqlite3
    import tempfile
    import zipfile

    from app import snapshots
    from app.services import backups

    settings = get_settings()
    if _refuse_rolled_back(settings):
        return 1
    now = snapshots.describe(settings.database_path)
    if now is None:
        raise AppError(f"There is no database at {settings.database_path} to back up")

    snapshot = snapshots.take_snapshot("backup", settings)
    path = backups.create_backup()

    # Read the archive back: a backup that cannot be read is not a backup.
    with zipfile.ZipFile(path) as archive:
        broken = archive.testzip()
        if broken:
            raise AppError(f"The archive {path} is damaged ({broken}); nothing to rely on")
        uploads = sum(1 for name in archive.namelist() if name.startswith("uploads/"))
        with tempfile.TemporaryDirectory(prefix="verify-", dir=settings.temp_dir) as work:
            copy = Path(archive.extract(backups.DB_MEMBER, work))
            connection = sqlite3.connect(copy)
            try:
                healthy = connection.execute("PRAGMA integrity_check").fetchone()[0]
            finally:
                connection.close()
            inside = snapshots.describe(copy)
    if healthy != "ok" or inside is None:
        raise AppError(f"The database inside {path} failed its check; nothing to rely on")

    print(f"Backup written to {path} ({path.stat().st_size / 1_048_576:.1f} MB) and checked.")
    print(
        f"Contains:   {inside['users']} user(s), {inside['pages']} page(s), {uploads} uploaded "
        f"file(s); newest activity {inside['latest_activity'] or 'none'}"
    )
    newest = snapshot or next(iter(snapshots.list_snapshots(settings)), None)
    if newest:
        print(f"Snapshot:   {newest.path}")
    if settings.snapshot_copy_dir:
        try:
            settings.snapshot_copy_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, settings.snapshot_copy_dir / path.name)
            print(f"Second copy: {settings.snapshot_copy_dir / path.name}")
        except OSError as error:
            print(f"The second copy could not be written: {error}", file=sys.stderr)
            return 1
    print(
        "\nIf that is not the number of pages you expect, stop here.\n"
        "Otherwise the code can be updated now. Update the code only — never copy a data/ "
        "folder over this one."
    )
    return 0


def cmd_restore(args: argparse.Namespace) -> int:
    from app.services import backups

    archive = Path(args.archive)
    if not archive.is_file():
        candidate = get_settings().backups_dir / args.archive
        if not candidate.is_file():
            raise AppError(f"Backup archive not found: {args.archive}")
        archive = candidate
    manifest = backups.read_manifest(archive)
    print(f"Backup from {manifest.get('created_at')} (KamiSpace {manifest.get('app_version')}),")
    print(f"{manifest.get('upload_count')} uploaded files.")
    if not args.yes:
        print("\nThis replaces the current database and uploads. Stop the server first.")
        if input("Type 'restore' to continue: ").strip().lower() != "restore":
            print("Aborted.")
            return 1
    from app import snapshots

    # A copy of what is about to be replaced, in addition to moving it aside.
    snapshots.take_snapshot("before-restore")
    reset_engine()
    result = backups.restore_backup(archive)
    # Going back to a backup is going back in time on purpose.
    snapshots.accept()
    run_migrations()
    print("Restore complete.")
    print(f"The previous data was moved to {result['previous_data']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m app", description="KamiSpace management")
    commands = parser.add_subparsers(dest="command", required=True)

    run = commands.add_parser("run", help="Start the web server")
    run.add_argument("--host")
    run.add_argument("--port", type=int)
    run.add_argument("--reload", action="store_true", help="Auto-reload on code changes")
    run.add_argument(
        "--workers",
        type=int,
        help="Worker processes (default: KAMISPACE_WORKERS, or 1)",
    )
    run.add_argument(
        "--forwarded-allow-ips",
        default="127.0.0.1",
        help="Proxies trusted for X-Forwarded-* headers (default: 127.0.0.1)",
    )
    run.set_defaults(func=cmd_run)

    listing = commands.add_parser("snapshots", help="List the automatic snapshots of the database")
    listing.set_defaults(func=cmd_snapshots)

    back = commands.add_parser(
        "restore-snapshot",
        help="Replace the database with a snapshot (the newest unless one is named)",
    )
    back.add_argument("name", nargs="?", help="File name of the snapshot (see `snapshots`)")
    back.add_argument("--yes", action="store_true", help="Do not ask for confirmation")
    back.set_defaults(func=cmd_restore_snapshot)

    accept = commands.add_parser(
        "accept-database",
        help="Use the database that is there now, although it is older than the last snapshot",
    )
    accept.set_defaults(func=cmd_accept_database)

    status = commands.add_parser(
        "status", help="Show which code and data are in use and whether they fit together"
    )
    status.set_defaults(func=cmd_status)

    migrate = commands.add_parser("migrate", help="Apply database migrations")
    migrate.add_argument(
        "--assume",
        metavar="REVISION",
        help="repair: first mark the database as being at this schema revision "
        "(when the mark does not say what the database really contains)",
    )
    migrate.set_defaults(func=cmd_migrate)

    admin = commands.add_parser("create-admin", help="Create an administrator account")
    admin.add_argument("--username")
    admin.add_argument("--password", help="Avoid this on shared machines; omit to be prompted")
    admin.set_defaults(func=cmd_create_admin)

    reset = commands.add_parser("reset-password", help="Set a new password for a user")
    reset.add_argument("username")
    reset.add_argument("--password")
    reset.set_defaults(func=cmd_reset_password)

    backup = commands.add_parser("backup", help="Create a backup archive in data/backups")
    backup.set_defaults(func=cmd_backup)

    restore = commands.add_parser("restore", help="Restore data from a backup archive")
    restore.add_argument("archive", help="Path or name of a backup archive")
    restore.add_argument("--yes", action="store_true", help="Do not ask for confirmation")
    restore.set_defaults(func=cmd_restore)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except AppError as exc:
        print(f"Error: {exc.message}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130
