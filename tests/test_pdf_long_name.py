"""A long quote/invoice name wraps beside the document ref on the PDF.

The name used to be one unbounded drawString: a long one printed straight
through "Invoice INV-…" and off the right edge of the page.
"""
import io
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from backend.pdf_generator import _DocPDF, _register_fonts, _sw  # noqa: E402

LONG = "Dallas Symphony Orchestra Annual Holiday Gala and Donor Reception Lighting Package"


def _header(name, kind="invoice", project=None):
    """Draw just the header. Returns (doc, name lines, ref left edge, ref y,
    y of the next header row); each name line is (x, y, text, width)."""
    _register_fonts()
    entity = {"id": 142, "customName": name, "invoiceDate": "2026-12-01",
              "createdDate": "2026-12-01"}
    doc = _DocPDF(io.BytesIO(), kind, entity, {"name": "Client Co"}, None,
                  project, {}, "Tester")
    left, right = [], []
    c = doc.c
    real_l, real_r = c.drawString, c.drawRightString

    def spy(real, out):
        def fn(x, y, text, *a, **k):
            out.append((x, y, text, _sw(text, c._fontname, c._fontsize)))
            return real(x, y, text, *a, **k)
        return fn

    c.drawString, c.drawRightString = spy(real_l, left), spy(real_r, right)
    doc._draw_header()
    ref = next(r for r in right if r[2].startswith(("Invoice INV-", "Quote Q-")))
    nxt = next(l for l in left if l[2].startswith("Prepared for"))
    lines = [l for l in left if l[0] == doc.M and nxt[1] < l[1] <= ref[1]]
    return doc, lines, ref[0] - ref[3], ref[1], nxt[1]


@pytest.mark.parametrize("kind", ["invoice", "quote"])
@pytest.mark.parametrize("name", [LONG, "W" * 255, (LONG + " ") * 3])
def test_long_name_stays_clear_of_the_ref(kind, name):
    _, lines, ref_left, ref_y, next_y = _header(name, kind)
    assert len(lines) > 1
    assert all(x + w < ref_left for x, _, _, w in lines)
    # Nothing dropped, first line level with the ref, next row clear below.
    assert "".join("".join(l[2] for l in lines).split()) == "".join(name.upper().split())
    assert lines[0][1] == ref_y
    assert next_y == lines[-1][1] - 18


def test_long_project_name_wraps_too():
    _, lines, ref_left, _, _ = _header("", project={"name": LONG})
    assert len(lines) > 1
    assert all(x + w < ref_left for x, _, _, w in lines)


def test_short_name_is_unchanged():
    _, lines, _, ref_y, next_y = _header("Nutcracker")
    assert [(l[1], l[2]) for l in lines] == [(ref_y, "NUTCRACKER")]
    assert next_y == ref_y - 18
