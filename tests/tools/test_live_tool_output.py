"""Live tool output (``tool.output``) + per-call user cancel (``session.cancel_tool``).

One tool call runs on one worker thread inside ``bound_tool_progress``:

* the live-output relay inside that scope coalesces chunks (~200 ms), caps every emitted chunk
  and the tail copy at 500 lines / 64 KiB and drops shell control markers — a looping script can
  neither flood the socket nor pin memory;
* the call is registered in the active-call table, so ``cancel_tool_call(tool_call_id)`` marks it;
  the terminal wait loop polls that mark, kills the whole process tree and returns a
  ``cancelled_by_user`` result (output tail + time) while the turn keeps going.
"""

from __future__ import annotations

import queue
import re
import sys
import threading
import time

import psutil

import tools.code_kernel as code_kernel
import tools.context as ctx
from terminal_backends.local import LocalEnvironment


def _events() -> tuple[list, object]:
    events: list = []

    def cb(event_type, name=None, preview=None, args=None, **kw):
        events.append(((event_type, name, preview, args), kw))

    return events, cb


# --- relay: throttling, coalescing, caps -----------------------------------------------------------


def test_relay_throttles_bursts_and_coalesces_them(monkeypatch):
    events, cb = _events()
    relay = ctx._OutputRelay(cb, "terminal", "call_1")

    # First push flushes at once, so the console shows output the moment it appears.
    relay.push("line1\n")
    assert len(events) == 1
    assert events[0][0][0] == "tool.output"
    assert events[0][1]["tool_call_id"] == "call_1"
    assert events[0][1]["log_chunk"] == "line1\n"

    # A burst inside the 200 ms window must not produce one event per chunk.
    for i in range(50):
        relay.push(f"burst{i}\n")
    assert len(events) == 1

    # The timer flushes the coalesced burst once the window passes.
    deadline = time.monotonic() + 2.0
    while len(events) < 2 and time.monotonic() < deadline:
        time.sleep(0.02)
    assert len(events) == 2
    burst = events[1][1]["log_chunk"]
    assert burst.startswith("burst0\n") and "burst49\n" in burst
    relay.close()


def test_relay_caps_lines_and_bytes_and_keeps_a_tail():
    events, cb = _events()
    relay = ctx._OutputRelay(cb, "terminal", "call_2")

    relay.push("".join(f"line{i:04d}\n" for i in range(2000)))
    chunk = events[-1][1]["log_chunk"]
    lines = chunk.splitlines()
    assert len(lines) == ctx._OUTPUT_MAX_LINES == 500
    assert lines[0] == "line1500" and lines[-1] == "line1999"
    assert relay.tail(3).splitlines() == ["line1997", "line1998", "line1999"]

    # One huge chunk is trimmed to the byte cap too.
    relay.push("x" * (ctx._OUTPUT_MAX_BYTES * 3))
    assert len(events[-1][1]["log_chunk"]) <= ctx._OUTPUT_MAX_BYTES
    relay.close()


def test_relay_drops_shell_control_markers():
    events, cb = _events()
    relay = ctx._OutputRelay(cb, "terminal", "call_3")
    relay.push("hello\n__HERMES_CWD_abc__=/tmp\nworld\n")
    assert events[-1][1]["log_chunk"] == "hello\nworld\n"
    relay.close()


# --- bound scope: registry, cancel flag, API --------------------------------------------------------


def test_bound_scope_binds_output_and_cancel_registry():
    events, cb = _events()
    with ctx.bound_tool_progress(cb, "terminal", "call_x"):
        assert "call_x" in ctx.active_tool_call_ids()
        assert ctx.current_tool_call_id() == "call_x"
        ctx.report_tool_output("hello\n")
        assert ctx.current_tool_output_tail(5) == "hello"
        assert ctx.is_call_cancelled() is False
        assert ctx.cancel_tool_call("call_x") is True
        assert ctx.is_call_cancelled() is True
        assert ctx.call_cancel_reason() == "cancelled_by_user"

    assert "call_x" not in ctx.active_tool_call_ids()
    assert ctx.cancel_tool_call("call_x") is False
    assert ctx.is_call_cancelled("call_x") is False
    assert events and events[0][0][0] == "tool.output"
    assert events[0][1]["tool_call_id"] == "call_x"


# --- kernel: stream frames + cancel ----------------------------------------------------------------


class _FakeKernel:
    def __init__(self) -> None:
        self.response_q: queue.Queue = queue.Queue()


def test_await_cell_relays_stream_frames_and_skips_them():
    events, cb = _events()
    kernel = _FakeKernel()
    with ctx.bound_tool_progress(cb, "execute_code", "call_stream"):
        kernel.response_q.put({"stream": "stdout", "chunk": "hello\n"})
        kernel.response_q.put({"status": "ok", "stdout": "hello\n", "execution_count": 1})
        status, payload = code_kernel._await_cell(kernel, 5, lambda: False)

    assert status == "success"
    assert payload["status"] == "ok"
    assert any(a[0] == "tool.output" and "hello" in kw["log_chunk"] for a, kw in events)


def test_await_cell_reports_cancelled_by_user():
    events, cb = _events()
    kernel = _FakeKernel()
    with ctx.bound_tool_progress(cb, "execute_code", "call_await_cancel"):
        timer = threading.Timer(0.15, ctx.cancel_tool_call, args=("call_await_cancel",))
        timer.daemon = True
        timer.start()
        started = time.monotonic()
        status, payload = code_kernel._await_cell(kernel, 10, lambda: False)
        elapsed = time.monotonic() - started
        timer.cancel()

    assert status == "cancelled_by_user"
    assert payload == {}
    assert elapsed < 5.0


def test_terminal_result_json_carries_cancelled_status_and_duration():
    """The model-facing JSON of a stopped command: status + duration_seconds beside the output."""
    import json

    from tools.terminal_tool_result import finalize_foreground_result

    out = finalize_foreground_result(
        command="while true; do echo loop; done",
        result={"output": "loop\n[Stopped by user after 5s]", "returncode": 130,
                "cancelled_by_user": True, "cancelled_after": 5.2, "cwd_observed": False},
        env=None, env_type="local", effective_task_id="task", task_id=None,
        session_id=None, session_key="cwd-key", workdir=None, command_cwd=None, approval_note=None,
    )
    data = json.loads(out)
    assert data["status"] == "cancelled_by_user"
    assert data["duration_seconds"] == 5.2
    assert "[Stopped by user" in data["output"]


# --- terminal: cancel kills the whole tree and returns the tail -------------------------------------


def test_cancel_kills_looping_command_and_its_children(tmp_path):
    """A looping command that spawns a long-lived child: cancel_tool_call must stop both and the
    result must say cancelled_by_user with the output tail and the elapsed time."""
    python = sys.executable.replace("\\", "/")
    command = (
        f'"{python}" -c "import os,time; print(\'childpid=%d\' % os.getpid(), flush=True); time.sleep(300)" & '
        "while true; do echo tick; sleep 0.2; done"
    )

    env = LocalEnvironment(cwd=str(tmp_path))

    events, cb = _events()
    box: dict = {}
    call_id = f"call_cancel_{time.time_ns()}"

    def worker():
        with ctx.bound_tool_progress(cb, "terminal", call_id):
            proc = env._run_bash(command)
            box["result"] = env._wait_for_process(proc, 60, bounded_capture=True)

    thread = threading.Thread(target=worker, daemon=True)
    thread.start()

    # Wait for the child's pid line on the live stream.
    child_pid = None
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline and child_pid is None:
        for _, kw in list(events):
            m = re.search(r"childpid=(\d+)", kw.get("log_chunk", ""))
            if m:
                child_pid = int(m.group(1))
                break
        time.sleep(0.05)

    assert child_pid is not None, "child pid never reached the live output"
    assert psutil.pid_exists(child_pid)

    assert ctx.cancel_tool_call(call_id) is True
    thread.join(timeout=15)
    assert not thread.is_alive(), "the wait loop did not honour the cancel"

    result = box["result"]
    assert result.get("cancelled_by_user") is True
    assert result.get("returncode") == 130
    assert "[Stopped by user after" in result.get("output", "")
    assert "tick" in result.get("output", "")
    assert result.get("cancelled_after", -1) >= 0

    # The child died with the tree (poll: taskkill /T is asynchronous on Windows).
    end = time.monotonic() + 8
    while time.monotonic() < end and psutil.pid_exists(child_pid):
        time.sleep(0.1)
    assert not psutil.pid_exists(child_pid), f"child {child_pid} survived the cancel"
