"""What each person chose for themselves: language, dates and numbers.

Only what is listed here is kept; anything else a client sends is ignored.
"""

from __future__ import annotations

from typing import Any

from app.errors import ValidationFailed
from app.models import User

CHOICES: dict[str, tuple[str, ...]] = {
    # The language of menus, buttons and messages.
    "language": ("en", "bg"),
    # 10.12.2026, 10/12/2026 or 10 December 2026.
    "date_style": ("dots", "slashes", "words"),
    # Between groups of three digits, from 10 000 on.
    "thousands": ("space", "comma", "dot", "none"),
    # Before the decimals.
    "decimal": ("comma", "dot"),
}
DEFAULTS: dict[str, str] = {name: values[0] for name, values in CHOICES.items()}
_MARKS = {"comma": ",", "dot": "."}


def read(user: User) -> dict[str, str]:
    stored = user.prefs if isinstance(user.prefs, dict) else {}
    return {
        name: stored[name] if stored.get(name) in CHOICES[name] else default
        for name, default in DEFAULTS.items()
    }


def update(user: User, changes: dict[str, Any]) -> dict[str, str]:
    values = read(user)
    for name, value in changes.items():
        if name not in CHOICES or value is None:
            continue
        if value not in CHOICES[name]:
            raise ValidationFailed(f"Unknown choice for {name}")
        values[name] = value
    if _MARKS.get(values["thousands"]) == _MARKS[values["decimal"]]:
        raise ValidationFailed("Thousands and decimals cannot be separated by the same sign")
    user.prefs = values
    return values
