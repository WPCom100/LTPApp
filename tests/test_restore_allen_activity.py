"""The one-time restore of the Allen quotes' client history entries
(alembic f6b8d0e2a4c7) changes only the client's entries, and only where the
Allen ISD recipient shows in the history."""
import importlib.util
import os

_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "alembic", "versions",
                     "2026_12_04_1200-f6b8d0e2a4c7_restore_allen_quote_activity_names.py")
_spec = importlib.util.spec_from_file_location("restore_mig", _path)
mig = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mig)

L = "Landry Strickland"


def _hist():
    return [
        {"id": "a1", "type": "created", "user": L, "userId": 1, "message": "Quote created from project schedule"},
        {"id": "a2", "type": "email_sent", "user": L, "userId": 1, "message": "Email sent to russell.caudle@allenisd.org"},
        {"id": "a3", "type": "recipient_opened", "user": L, "userId": 1,
         "message": "Quote opened by russell.caudle@allenisd.org"},
        {"id": "a4", "type": "recipient_downloaded_pdf", "user": L, "userId": 1,
         "message": "Quote downloaded PDF by russell.caudle@allenisd.org"},
        {"id": "a5", "type": "client_accepted", "user": L, "userId": 1, "message": "Quote accepted by client",
         "signatureDataUrl": "data:x"},
        {"id": "a6", "type": "saved", "user": L, "userId": 1, "message": "Quote saved (1 change) (via Claude)"},
    ]


def test_restores_only_the_client_entries():
    out, n = mig.restore(_hist())
    by = {e["id"]: e for e in out}
    assert n == 3
    assert by["a3"]["user"] == "russell.caudle@allenisd.org" and by["a3"]["userId"] is None
    assert by["a4"]["user"] == "russell.caudle@allenisd.org" and by["a4"]["userId"] is None
    assert by["a5"]["user"] == "Russell Caudle" and by["a5"]["userId"] is None
    assert by["a5"]["signatureDataUrl"] == "data:x"
    for k in ("a1", "a2", "a6"):
        assert by[k] == next(e for e in _hist() if e["id"] == k)


def test_idempotent():
    once, _ = mig.restore(_hist())
    twice, n = mig.restore(once)
    assert n == 0 and twice == once


def test_no_op_without_the_allen_recipient():
    other = [dict(e, message=e["message"].replace("russell.caudle@allenisd.org", "someone@else.org"))
             for e in _hist()]
    out, n = mig.restore(other)
    assert n == 0 and out == other
    assert mig.restore(None) == (None, 0)
