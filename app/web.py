"""HTML entry points. The workspace itself is a small single-page app."""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.templating import Jinja2Templates

from app import __version__, snapshots
from app.config import BASE_DIR, get_settings
from app.deps import get_optional_session
from app.models import UserSession
from app.schema import schema_state
from app.services import prefs

router = APIRouter(include_in_schema=False)
templates = Jinja2Templates(directory=BASE_DIR / "app" / "templates")

DIST_DIR = BASE_DIR / "static" / "dist"
OptionalSession = Annotated[UserSession | None, Depends(get_optional_session)]


@lru_cache
def _load_manifest() -> dict[str, Any]:
    manifest_path = DIST_DIR / ".vite" / "manifest.json"
    if not manifest_path.is_file():
        return {}
    return json.loads(manifest_path.read_text(encoding="utf-8"))


def asset_tags(entry: str) -> dict[str, list[str]]:
    """Script, stylesheet and preload URLs for a Vite entry point."""
    if not get_settings().is_production:
        _load_manifest.cache_clear()  # pick up rebuilds while developing
    manifest = _load_manifest()
    if entry not in manifest:
        return {"scripts": [], "styles": [], "preloads": [], "missing": [entry]}

    styles: list[str] = []
    preloads: list[str] = []
    seen: set[str] = set()

    def visit(key: str, is_entry: bool) -> None:
        if key in seen or key not in manifest:
            return
        seen.add(key)
        chunk = manifest[key]
        # Shared chunks first, so their CSS precedes the entry's own rules.
        for imported in chunk.get("imports", []):
            visit(imported, False)
        styles.extend(f"/static/dist/{css}" for css in chunk.get("css", []))
        if not is_entry:
            preloads.append(f"/static/dist/{chunk['file']}")

    visit(entry, True)
    return {
        "scripts": [f"/static/dist/{manifest[entry]['file']}"],
        "styles": styles,
        "preloads": preloads,
        "missing": [],
    }


# Not a secret and not trusted: only which language the sign-in page is shown in.
LANGUAGE_COOKIE = "kamispace_lang"


def _guest_language(request: Request) -> str:
    """The language last used in this browser, for pages shown before signing in."""
    wanted = request.cookies.get(LANGUAGE_COOKIE)
    return wanted if wanted in prefs.CHOICES["language"] else prefs.DEFAULTS["language"]


def _render(request: Request, template: str, entry: str, **context: Any) -> Response:
    return templates.TemplateResponse(
        request,
        template,
        {"assets": asset_tags(entry), "version": __version__, **context},
        headers={"Cache-Control": "no-store"},
    )


@router.get("/login", response_class=HTMLResponse)
def login_page(request: Request, session: OptionalSession) -> Response:
    if session is not None:
        return RedirectResponse("/", status_code=303)
    return _render(
        request,
        "auth.html",
        "src/auth.js",
        mode="login",
        title="Sign in",
        language=_guest_language(request),
    )


@router.get("/register", response_class=HTMLResponse)
def register_page(request: Request, session: OptionalSession) -> Response:
    if session is not None:
        return RedirectResponse("/", status_code=303)
    return _render(
        request,
        "auth.html",
        "src/auth.js",
        mode="register",
        title="Create account",
        language=_guest_language(request),
    )


@router.get("/", response_class=HTMLResponse)
@router.get("/p/{page_id}", response_class=HTMLResponse)
@router.get("/trash", response_class=HTMLResponse)
@router.get("/library", response_class=HTMLResponse)
@router.get("/tasks", response_class=HTMLResponse)
@router.get("/calendar", response_class=HTMLResponse)
def app_shell(request: Request, session: OptionalSession) -> Response:
    if session is None:
        target = request.url.path
        suffix = f"?next={target}" if target != "/" else ""
        return RedirectResponse(f"/login{suffix}", status_code=303)
    # The language is known before the first script runs, so nothing is drawn
    # in one language and redrawn in another.
    language = prefs.read(session.user)["language"]
    response = _render(request, "app.html", "src/main.js", title="KamiSpace", language=language)
    # Remembered in the browser, so the sign-in page speaks the same language.
    if request.cookies.get(LANGUAGE_COOKIE) != language:
        response.set_cookie(
            LANGUAGE_COOKIE, language, max_age=365 * 24 * 3600, samesite="lax", path="/"
        )
    return response


@router.get("/healthz")
def health() -> dict[str, str]:
    """Is the service up, which version is it, and does its database fit?"""
    # A database file swapped under the running server: said without opening
    # whatever is at its path now.
    if snapshots.replaced_problem():
        return {
            "status": "error",
            "version": __version__,
            "schema": "",
            "revision": "",
            "database": "replaced",
        }
    state = schema_state()
    return {
        "status": "ok" if state.status == "ok" else "error",
        "version": __version__,
        "schema": state.status,
        "revision": state.current or "",
    }
