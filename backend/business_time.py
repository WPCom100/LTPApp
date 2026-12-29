"""The business's own calendar day.

The server runs on UTC, where "today" turns over at 6 PM Central (7 PM in
summer). Anything that decides by date must ask here instead of date.today().
The zone is LTP_BUSINESS_TZ, the setting backend/flows already reads.
"""
import os
from datetime import datetime
from zoneinfo import ZoneInfo

DEFAULT_TZ = "America/Chicago"


def business_tz() -> ZoneInfo:
    try:
        return ZoneInfo(os.environ.get("LTP_BUSINESS_TZ") or DEFAULT_TZ)
    except Exception:  # noqa: BLE001 — a mistyped zone must not stop the app
        return ZoneInfo(DEFAULT_TZ)


def business_today(now: datetime | None = None) -> str:
    """Today's ISO date where the business is. `now`: an aware datetime."""
    tz = business_tz()
    return (now.astimezone(tz) if now else datetime.now(tz)).strftime("%Y-%m-%d")
