"""The one-time reopen of two cancelled PAY-26-24 payout bills (alembic
a8c0e2f4b6d8) targets only those bills and writes a well-formed history entry."""
import importlib.util
import os
from datetime import datetime, timezone

_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "alembic", "versions",
                     "2026_12_07_1200-a8c0e2f4b6d8_reopen_cancelled_payout_bills.py")
_spec = importlib.util.spec_from_file_location("reopen_mig", _path)
mig = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mig)


def test_targets_only_the_two_bills():
    assert mig.PERIOD == ("2026-11-23", "2026-12-06")
    assert mig.BILLS == ((5, "3429"), (12, "3433"))
    assert mig.down_revision == "f6b8d0e2a4c7"


def test_history_entry_shape():
    e = mig.reopen_entry(datetime(2026, 12, 7, 8, 30, tzinfo=timezone.utc))
    assert e["id"].startswith("qbp-") and e["date"] == "2026-12-07" and e["time"] == "08:30"
    assert e["type"] == "qbo_payout_reopened" and e["userId"] is None
