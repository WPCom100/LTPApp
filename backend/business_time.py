"""The business's clock: Central time, daylight saving included.

The server runs on UTC, where "today" turns over at 6 PM Central (7 PM in
summer). Anything that decides by date, or writes a date or a time of day a
person will read, must ask here instead of date.today() or datetime.now(). The
database keeps exact moments in UTC. The zone is LTP_BUSINESS_TZ; the browser's
twin is LTP_businessTime in components/domain-util.js, which is always Central.
"""
import os
from datetime import datetime, timezone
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


def to_business(dt: datetime) -> datetime:
    """A moment on the business's clock. A naive datetime is UTC: that is what
    SQLite hands back for a timezone-aware column."""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(business_tz())


def business_date(dt: datetime | None) -> str:
    """ISO calendar day a moment falls on for the business; "" for None."""
    return to_business(dt).strftime("%Y-%m-%d") if dt else ""
