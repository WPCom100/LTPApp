"""POST /api/email/send — outbound email via per-user Gmail.

Wiring summary
==============
Request body (camelCase, matches frontend):
    {
      entityType: "quote" | "invoice",
      entityId:   int,
      to:         str   (comma- or semicolon-separated email addresses),
      cc:         str | null,
      subject:    str,
      bodyHtml:   str   (may contain {{viewUrl}} + {{signature}} placeholders;
                         all OTHER variables — companyName, clientName,
                         refNumber, etc. — must already be interpolated by
                         the frontend before send),
      bodyText:   str | null  (optional plaintext alternative; auto-derived
                               from bodyHtml if omitted),
    }

Why the frontend pre-interpolates most variables but leaves {{viewUrl}}
and {{signature}} alone:

  - {{viewUrl}}  is per-recipient: it embeds a tracking_token unique
    to the primary recipient of THIS send. The frontend doesn't know
    the tracking_token (we mint it server-side), so the frontend leaves
    the placeholder and we substitute it just before constructing the
    MIME message.

  - {{signature}} resolves against the SENDER's profile (title + phone)
    plus the workspace signature template. We pull both server-side
    because the frontend's notion of "the current user" could be stale
    (admin edited title in another tab) and we'd rather render the
    canonical version.

All OTHER variables (companyName, clientName, refNumber, total, dueDate,
quoteValidity, etc.) are interpolated client-side; bodyHtml arrives
already-substituted for those.

Lifecycle
=========
1. Authenticate via session (Depends(require_session)).
2. Validate inputs (`backend.email_validate`).
3. Sanitize bodyHtml (`backend.sanitize.email_html`).
4. Load the entity (Quote or Invoice) by entityId, confirm share_token exists.
5. Mint a per-recipient `tracking_token` for each recipient (To + CC).
6. Substitute {{viewUrl}} server-side using share_token + the PRIMARY
   recipient's tracking_token (CC recipients see the same URL — opens
   attribute to the primary). Substitute {{signature}}.
7. Persist `email_recipients` rows BEFORE the send so that even if Gmail
   fails partway, we have a record of intent + the tracking_token (so
   the user could retry without rotating tokens).
8. Build MIME, call `backend.gmail.send`.
9. On success: stamp `email_sent` activity entry on the entity, mark each
   email_recipients row with the returned gmail_message_id, and — in the SAME
   transaction — mark the document sent (`_mark_sent`): a draft becomes
   `sent` with today's sentDate (and, for a quote, its frozen expiryDate),
   and the recipients are remembered for the next send. Return 200 with the
   row as it now stands.
   This used to be the browser's job, as a separate PUT after the response.
   Anything that stopped that PUT — the tab closed on a phone, a lost
   connection, a refused stale write — left the customer holding an email
   for a document the app still called a draft. The send and the status
   change are now one write, so that state cannot exist.
10. On `GmailReconnectRequired`: roll back recipient rows, stamp no
    activity, return 409 {detail: {reason: "reconnect"}}.
11. On `GmailSendError`: roll back recipient rows, stamp `email_failed`
    activity, return 502 with the error summary.
    Both failures are RETURNED as JSON, not raised: an HTTPException makes
    get_db roll the transaction back, which discarded the email_failed stamp
    (and gmail.py's clearing of a dead refresh token) — so Settings → Error
    Log never showed a failed send. The body keeps the {"detail": {...}}
    shape the frontend reads (components/domain-docs.js::LTP_sendFailure).
"""
import asyncio
import io
import os
import secrets
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend import gmail, livesync, models, project_status
from backend.activity import append_activity
from backend.business_time import business_date
from backend.routes.api import _row_to_dict
from backend.email_compose import (
    _build_view_url, _email_brand, _render_signature, email_shell,
)
from backend.auth_deps import require_session
from backend.database import get_db
from backend.email_validate import RecipientError, parse_recipients, validate_subject
from backend.pdf_generator import doc_ref, generate_pdf, quote_expiry_from_sent
from backend.routes._shared import (
    doc_project_ids, invoice_dict, load_project_names, load_related, load_settings,
    safe_pdf_filename as _pdf_filename,
)
from backend.sanitize import email_html


email_router = APIRouter(prefix="/api/email", tags=["email"])

# Hard cap on total recipients (To + CC) per send. A quote/invoice email goes
# to a handful of people; an unbounded list turns this endpoint -- which sends
# as the authenticated company Gmail account (passes SPF/DKIM/DMARC) -- into a
# spam/phishing relay (SECURITY_REVIEW.md H4). Per-IP throttling of the
# endpoint is handled separately by the rate limiter (H2).
_MAX_RECIPIENTS_PER_SEND = 25


# ── Request model ──────────────────────────────────────────────────────────


class SendRequest(BaseModel):
    entityType: str
    entityId: int
    to: str
    cc: str | None = None
    subject: str
    bodyHtml: str
    bodyText: str | None = None
    # When true (invoice sends only), the backend generates the invoice PDF
    # and attaches it to the email. Ignored for non-invoice entity types.
    attachPdf: bool = False
    # When true (invoice receipt sends only), mark the invoice as receipted so
    # the QuickBooks-driven auto-receipt poller (backend/qbo_receipts.py) never
    # sends a second receipt for the same invoice. Set by the manual "Send
    # Receipt" flow (modules/invoices.js::sendReceipt).
    receipt: bool = False


# ── Helpers ────────────────────────────────────────────────────────────────


async def _load_entity(
    db: AsyncSession, entity_type: str, entity_id: int,
):
    """Fetch a Quote or Invoice by id. Returns the row. 404 if not found
    or if entity_type is unknown. Raises 400 if share_token is missing
    (shouldn't happen given the schema constraint, but defensive)."""
    if entity_type == "quote":
        model = models.Quote
    elif entity_type == "invoice":
        model = models.Invoice
    else:
        raise HTTPException(status_code=400, detail=f"unknown entityType: {entity_type!r}")

    r = await db.execute(select(model).where(model.id == entity_id))
    row = r.scalar_one_or_none()
    if not row:
        raise HTTPException(status_code=404, detail=f"{entity_type} {entity_id} not found")
    if not row.share_token:
        # Schema makes share_token NOT NULL but defense in depth — we
        # can't construct a viewUrl without it.
        raise HTTPException(status_code=400, detail=f"{entity_type} {entity_id} has no share_token")
    return row


def _stamp_email_sent(
    entity, user: models.User, to: list[str], cc: list[str],
    subject: str, gmail_message_id: str | None, now: datetime,
) -> dict:
    """Append an `email_sent` activity entry to the entity's activity log.
    Mutates the entity's activity list and calls flag_modified — caller
    must commit/flush. Returns the entry dict for logging/test inspection."""
    changes = [
        {"cat": "From", "detail": f"{user.name} <{user.email}>"},
        {"cat": "To", "detail": ", ".join(to)},
    ]
    if cc:
        changes.append({"cat": "CC", "detail": ", ".join(cc)})
    changes.append({"cat": "Subject", "detail": subject})
    if gmail_message_id:
        changes.append({"cat": "Gmail Message ID", "detail": gmail_message_id})

    return append_activity(
        entity, id_prefix="es-", type_="email_sent",
        user=user.name or user.email, user_id=user.id,
        message=f"Email sent to {to[0]}" + (f" + {len(to) - 1} more" if len(to) > 1 else ""),
        now=now, recipients={"to": to, "cc": cc}, changes=changes,
    )


def _stamp_email_failed(
    entity, user: models.User, to: list[str], cc: list[str],
    subject: str, error: str, now: datetime,
) -> dict:
    """Mirror of _stamp_email_sent for failed sends. Internal-only
    (email_failed is NOT in PUBLIC_TYPES) — surfaces in the LTP activity
    panel so the sender knows why their click didn't go anywhere."""
    return append_activity(
        entity, id_prefix="ef-", type_="email_failed",
        user=user.name or user.email, user_id=user.id,
        message=f"Email to {to[0]} failed", now=now,
        recipients={"to": to, "cc": cc},
        changes=[
            {"cat": "Error", "detail": error[:300]},
            {"cat": "To", "detail": ", ".join(to)},
            {"cat": "Subject", "detail": subject},
        ],
    )


def _mark_sent(entity, entity_type: str, to: list[str], cc: list[str], now: datetime, settings_data: dict) -> dict:
    """Move the document to `sent` as part of the send itself.

    A draft becomes `sent` dated today; a recalled draft (status draft with an
    old sentDate) is re-dated, because it is going out again today. A resend
    of a document that is already sent / accepted / paid leaves status and
    date alone — the same rule the builders applied client-side. A quote
    freezes its expiry the first time it goes out (sentDate + the workspace
    validity) so a later change to that setting cannot move a deadline the
    client has already been told. The recipients are remembered on the row so
    the next send is pre-addressed.

    Dates are the business's calendar days (Central), matching the app's
    LTP_todayISO. Returns the
    fields that changed (camelCase) for the response and the tests."""
    changed: dict = {}
    today = business_date(now)
    if (entity.status or "draft") == "draft":
        entity.status = "sent"
        entity.sent_date = today
        changed["status"] = "sent"
        changed["sentDate"] = today
        if entity_type == "quote" and not (entity.expiry_date or "").strip():
            entity.expiry_date = quote_expiry_from_sent(today, settings_data)
            changed["expiryDate"] = entity.expiry_date
    entity.send_recipients = {"to": list(to), "cc": list(cc)}
    changed["sendRecipients"] = entity.send_recipients
    return changed


# ── Endpoint ───────────────────────────────────────────────────────────────


@email_router.post("/send")
async def send_email(
    body: SendRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    user: models.User = Depends(require_session),
):
    """Send an email through the signed-in user's Gmail. See the module
    docstring for the full lifecycle."""

    # 1. Validate
    try:
        to_list = parse_recipients(body.to, allow_empty=False)
        cc_list = parse_recipients(body.cc, allow_empty=True)
        subject = validate_subject(body.subject)
    except RecipientError as e:
        raise HTTPException(status_code=400, detail={"reason": "validation", "field": "recipients", "error": str(e)})
    if not to_list:
        raise HTTPException(status_code=400, detail={"reason": "validation", "field": "to", "error": "at least one To: recipient required"})
    if not subject:
        raise HTTPException(status_code=400, detail={"reason": "validation", "field": "subject", "error": "subject required"})
    total_recipients = len(to_list) + len(cc_list)
    if total_recipients > _MAX_RECIPIENTS_PER_SEND:
        raise HTTPException(
            status_code=400,
            detail={"reason": "validation", "field": "recipients",
                    "error": f"too many recipients ({total_recipients}); "
                             f"max {_MAX_RECIPIENTS_PER_SEND} per send"},
        )

    # 2. Load entity (defensive — raises 404 / 400 if bad)
    entity = await _load_entity(db, body.entityType, body.entityId)

    # 3. Mint a tracking_token per recipient. Primary recipient's token
    # goes into the URL embedded in the email body; CC tokens exist for
    # the audit trail but aren't surfaced in any URL.
    now = datetime.now(timezone.utc)
    primary_email = to_list[0]
    primary_tracking = secrets.token_urlsafe(24)
    cc_tokens = [secrets.token_urlsafe(24) for _ in cc_list]
    secondary_to_tokens = [secrets.token_urlsafe(24) for _ in to_list[1:]]

    # 4. Sanitize HTML, then substitute server-controlled placeholders.
    # {{header}} is NOT substituted here. The header HTML contains
    # per-entity tokens ({{refNumber}}, {{projectName}}, {{total}}) that
    # only the frontend has values for — the frontend expands {{header}}
    # at compose time using its already-computed entity vars, then sends
    # the expanded HTML in bodyHtml with {{viewUrl}} still literal for
    # us to swap per-recipient. If {{header}} ever leaks here as a
    # literal, the recipient sees the placeholder text — a visible bug
    # that surfaces fast instead of a header with literal {{refNumber}}
    # tokens silently going out.
    sanitized_html = email_html(body.bodyHtml)
    settings_data = await load_settings(db)
    signature_html = _render_signature(user, settings_data)
    view_url = _build_view_url(body.entityType, entity.share_token, primary_tracking)
    rendered_html = (
        sanitized_html
        .replace("{{viewUrl}}", view_url)
        .replace("{{signature}}", signature_html)
        # The masthead is provided by the shared container below, not a body
        # token — strip any stray {{masthead}} so it never renders literally.
        .replace("{{masthead}}", "")
    )
    # Re-sanitize after signature substitution — the signature template
    # came out of admin-edited settings; it's already sanitized at save
    # time (commit 4 wires that), but defense in depth: a missed save-time
    # sanitization gets caught here before going to the wire.
    inner_html = email_html(rendered_html)
    # Wrap every email in the shared branded container (light canvas → white
    # card with the masthead on top + footer) so the layout and masthead are
    # identical across crew and customer emails.
    final_html = email_html(email_shell(inner_html, _email_brand(settings_data)))

    # 4b. Optionally generate + attach the invoice PDF. Fresh render (the same
    # generator POST /api/invoices/{id}/pdf and the "View & Download" link use)
    # so the attachment matches the invoice's current state. Done BEFORE the
    # recipient rows so a generation failure leaves no partial state. Only
    # invoices have a PDF; the flag is ignored for other entity types.
    attachments = None
    if body.attachPdf and body.entityType == "invoice":
        company, contact, project = await load_related(
            db, entity.company_id, entity.client_contact_id, entity.project_id,
        )
        inv_dict = invoice_dict(entity)
        # Display names of every project this invoice bills for, primary first —
        # the generator's "Includes" line (pdf_generator.py:458), which only
        # renders when a document covers more than one job. The other two PDF
        # routes resolve this (routes/pdf.py:80, routes/view.py:527); without it
        # the ATTACHED copy — the one the client actually opens — silently
        # dropped the line, leaving them line items for a job its header never
        # named while the copy we download named it.
        inv_dict["projectNames"] = await load_project_names(db, doc_project_ids(entity))
        buf = io.BytesIO()
        # reportlab is synchronous + slow enough to block the event loop.
        await asyncio.to_thread(
            generate_pdf, buf, "invoice", inv_dict,
            company, contact, project, settings_data, user.name,
        )
        pdf_bytes = buf.getvalue()
        if not pdf_bytes:
            raise HTTPException(
                status_code=500,
                detail={"reason": "pdf", "error": "could not generate the invoice PDF to attach"},
            )
        attachments = [{"filename": _pdf_filename(doc_ref("invoice", inv_dict)), "content": pdf_bytes}]

    # 5. Persist email_recipients rows BEFORE attempting send. If we crash
    # mid-send, the row + tracking_token are recoverable evidence.
    recipient_rows = []
    recipient_rows.append(models.EmailRecipient(
        entity_type=body.entityType, entity_id=entity.id,
        share_token=entity.share_token,
        recipient_email=primary_email, recipient_role="to",
        tracking_token=primary_tracking,
        sent_at=now, sent_by_user_id=user.id,
    ))
    for email_addr, tok in zip(to_list[1:], secondary_to_tokens):
        recipient_rows.append(models.EmailRecipient(
            entity_type=body.entityType, entity_id=entity.id,
            share_token=entity.share_token,
            recipient_email=email_addr, recipient_role="to",
            tracking_token=tok,
            sent_at=now, sent_by_user_id=user.id,
        ))
    for email_addr, tok in zip(cc_list, cc_tokens):
        recipient_rows.append(models.EmailRecipient(
            entity_type=body.entityType, entity_id=entity.id,
            share_token=entity.share_token,
            recipient_email=email_addr, recipient_role="cc",
            tracking_token=tok,
            sent_at=now, sent_by_user_id=user.id,
        ))
    db.add_all(recipient_rows)
    await db.flush()

    # 6. Send via Gmail. Pull OAuth client creds from the app config so the
    # gmail helper can refresh the access token without coupling to FastAPI.
    client_id = os.environ.get("GOOGLE_CLIENT_ID", "")
    client_secret = os.environ.get("GOOGLE_CLIENT_SECRET", "")
    reply_to = (settings_data.get("emailReplyTo") or "").strip() or None
    try:
        gmail_resp = await gmail.send(
            user=user, db=db,
            client_id=client_id, client_secret=client_secret,
            to=to_list, cc=cc_list, subject=subject,
            html_body=final_html, text_body=body.bodyText,
            reply_to=reply_to, attachments=attachments,
        )
    except gmail.GmailReconnectRequired as e:
        # Roll back the recipient rows — they exist but were never delivered,
        # and leaving them lets a stale tracking_token leak to the next send.
        for r in recipient_rows:
            await db.delete(r)
        await db.flush()
        # Don't stamp any activity entry — the send simply didn't happen.
        # The frontend's reconnect banner surfaces the actionable signal.
        # Returned, not raised, so gmail.py's clearing of the dead refresh
        # token commits and /auth/me reports the reconnect from now on.
        return JSONResponse(status_code=409, content={"detail": {"reason": "reconnect", "error": str(e)}})
    except gmail.GmailSendError as e:
        # Stamp an `email_failed` activity entry so the LTP user sees why —
        # on the document and in Settings → Error Log. Roll back recipient
        # rows for the same reason as reconnect. Returned, not raised: raising
        # rolled the stamp back with the rest of the transaction, and the
        # failure was never recorded anywhere the app shows.
        for r in recipient_rows:
            await db.delete(r)
        _stamp_email_failed(entity, user, to_list, cc_list, subject, str(e), now)
        await db.flush()
        livesync.mark_dirty(db, "invoices" if body.entityType == "invoice" else "quotes")
        return JSONResponse(status_code=502, content={"detail": {"reason": "gmail_error", "error": str(e)}})

    # 7. Success — record gmail_message_id on each recipient row + stamp activity
    gmail_message_id = gmail_resp.get("id") if isinstance(gmail_resp, dict) else None
    for r in recipient_rows:
        r.gmail_message_id = gmail_message_id
    entry = _stamp_email_sent(entity, user, to_list, cc_list, subject, gmail_message_id, now)
    # The document becomes `sent` HERE, in the same transaction as the email
    # itself, never as a later write from the browser (see the module
    # docstring, step 9). A receipt is mail about a paid invoice, not a send
    # of the document, so it leaves status alone.
    marked = {} if body.receipt else _mark_sent(entity, body.entityType, to_list, cc_list, now, settings_data)
    # A manual "Send Receipt" claims the receipt slot so the QuickBooks poller
    # won't email a second receipt. Server-authoritative (the column is in
    # _READONLY_COLS) — set here, on the real send, not from client state.
    if body.receipt and body.entityType == "invoice":
        entity.receipt_email_status = "sent"
        entity.receipt_email_sent_at = now
    await db.flush()
    # The activity stamp and the receipt columns are both on a synced row, so
    # every other window needs to know. get_db publishes only what was marked.
    livesync.mark_dirty(db, "invoices" if body.entityType == "invoice" else "quotes")
    # Sending the last draft invoice is what makes a job 100% billed.
    # Best-effort: the email is already out, so nothing here may undo its record
    # (the periodic sweep settles whatever this misses).
    if marked:
        try:
            if await project_status.settle(db, doc_project_ids(entity)):
                livesync.mark_dirty(db, "projects")
        except Exception as e:  # noqa: BLE001
            print(f"[LTP] project-status after send failed: {e}", flush=True)

    await db.refresh(entity)
    return {
        "ok": True,
        "gmailMessageId": gmail_message_id,
        "activityId": entry["id"],
        # What the send itself changed on the document (status / sentDate /
        # expiryDate / sendRecipients) — informational; the row below is the
        # authoritative copy.
        "marked": marked,
        "recipients": [
            {"email": r.recipient_email, "role": r.recipient_role}
            for r in recipient_rows
        ],
        # The row as it now stands, `_rev` included. The sending window marks
        # the document sent right after this, and that write has to be judged
        # against THIS revision — the stamp above moved it. Without the row,
        # the window's PUT carried the pre-send token, was refused as a stale
        # write, and the window adopted the server's copy over its own: the
        # email went out, the QuickBooks invoice existed, and the document
        # stayed a draft (see components/data-state.js::adoptRow).
        "row": _row_to_dict(entity),
    }
