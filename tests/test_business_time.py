"""The server writes dates and times of day on the business's clock (Central)."""
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from backend import business_time as bt
from backend import models
from backend.activity import append_activity
from backend.routes.email import _mark_sent


@pytest.mark.parametrize("utc, want", [
    (datetime(2026, 12, 24, 5, 13, tzinfo=timezone.utc), "2026-12-23"),   # 11:13 PM, standard time
    (datetime(2026, 12, 24, 6, 0, tzinfo=timezone.utc), "2026-12-24"),
    (datetime(2026, 7, 2, 4, 59, tzinfo=timezone.utc), "2026-07-01"),     # 11:59 PM, daylight time
    (datetime(2027, 1, 1, 0, 30, tzinfo=timezone.utc), "2026-12-31"),
    (datetime(2026, 12, 24, 5, 13), "2026-12-23"),                        # naive = UTC (SQLite)
])
def test_business_date(utc, want):
    assert bt.business_date(utc) == want


def test_business_date_of_nothing():
    assert bt.business_date(None) == ""


def test_history_entry_is_stamped_in_central():
    inv = models.Invoice(activity=[])
    e = append_activity(inv, id_prefix="x-", type_="saved", user="U", message="m",
                        now=datetime(2026, 12, 24, 5, 13, tzinfo=timezone.utc))
    assert (e["date"], e["time"]) == ("2026-12-23", "23:13")


def test_an_evening_send_is_dated_that_evening():
    q = SimpleNamespace(status="draft", sent_date="", expiry_date="", send_recipients=None)
    _mark_sent(q, "quote", ["a@b.co"], [], datetime(2026, 12, 24, 5, 13, tzinfo=timezone.utc),
               {"defaultQuoteValidity": 30})
    assert (q.sent_date, q.expiry_date) == ("2026-12-23", "2027-01-22")
