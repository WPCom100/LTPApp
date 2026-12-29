"""Run the app's own record-building JavaScript on the server.

The Claude connector's edit tools (backend/mcp_writes.py) build quote lines,
schedule changes, labor documents and invoices with the SAME domain code the
browser runs (components/domain-*.js), by handing the records to
backend/flows/runner.js under Node. See that file for the protocol and the ops.

Node is a runtime dependency of the edit tools only: the reads and the rest of
the app never touch it. nixpacks.toml installs it in the production image.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil

from backend.business_time import business_tz

_RUNNER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runner.js")
_TIMEOUT_S = 30


class FlowError(Exception):
    """A refusal from the app's own rules, worded for the person (e.g. "that
    position is cancelled"). Anything else that goes wrong in the runner is a
    FlowCrash."""


class FlowCrash(Exception):
    pass


def node_bin() -> str | None:
    return os.environ.get("LTP_NODE_BIN") or shutil.which("node")


async def run(op: str, payload: dict, globals_: dict | None = None) -> dict:
    """Run one op in a fresh Node process and return its result."""
    exe = node_bin()
    if not exe:
        raise FlowCrash("Node isn't installed on the server, so the edit tools can't run.")
    env = dict(os.environ)
    # The screens stamp history times with the browser's clock; the business
    # runs on Central time.
    env["TZ"] = business_tz().key
    proc = await asyncio.create_subprocess_exec(
        exe, _RUNNER,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env=env,
    )
    req = json.dumps({"op": op, "input": payload, "globals": globals_ or {}}, default=str).encode()
    try:
        out, err = await asyncio.wait_for(proc.communicate(req), timeout=_TIMEOUT_S)
    except asyncio.TimeoutError:
        proc.kill()
        raise FlowCrash(f"the {op} step took too long")
    try:
        reply = json.loads(out.decode() or "{}")
    except ValueError:
        raise FlowCrash(f"the {op} step failed: {err.decode()[-400:]}")
    if not reply.get("ok"):
        if reply.get("user"):
            raise FlowError(reply.get("error") or "refused")
        raise FlowCrash(reply.get("error") or f"the {op} step failed")
    return reply.get("result") or {}
