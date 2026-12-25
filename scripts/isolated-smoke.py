#!/usr/bin/env python3
"""End-to-end smoke test for oc-plugin-precompact in an isolated OpenCode server.

The server runs with a temporary HOME/XDG tree, its own port, its own config
directory and a mock OpenAI-compatible model. It never connects to or modifies
the OpenCode server you are currently using.

Usage:
    python3 scripts/isolated-smoke.py
    OPENCODE_BIN=/path/to/opencode python3 scripts/isolated-smoke.py

Requires: `npm install` in this repository, `python3`, and an `opencode` v2
binary (`opencode` on PATH or OPENCODE_BIN).
"""

import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
OPENCODE_BIN = os.environ.get("OPENCODE_BIN") or shutil.which("opencode")
PASSWORD = "precompact-smoke"
WINDOW = 100_000
FIRST_PROMPT_TOKENS = 60_000
FIRST_COMPLETION_TOKENS = 1_000

SUMMARY = """## Requirements
- isolated smoke test

## Decisions
- (none)

## Work State

### Completed
- first turn

### Active
- (none)

### Blocked
- (none)

## Next Move
1. none

## Relevant Files
- (none)

## Important Context
- smoke test summary
"""


def free_port() -> int:
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def text_parts(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        out = []
        for part in content:
            if isinstance(part, dict) and part.get("type") in ("text", "input_text"):
                out.append(str(part.get("text", "")))
        return "\n".join(out)
    return ""


class MockLLM(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    calls = []
    normal_calls = 0

    def log_message(self, fmt, *args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("content-length", "0")))
        body = json.loads(raw or b"{}")
        messages = body.get("messages", [])
        joined = "\n".join(text_parts(m.get("content")) for m in messages)
        is_summary = (
            "summarize the conversation above" in joined
            or "structured summary" in joined
            or "Update the existing checkpoint" in joined
        )
        last_user = ""
        for message in reversed(messages):
            if message.get("role") == "user":
                last_user = text_parts(message.get("content"))
                break
        content = SUMMARY if is_summary else f"FINAL[{last_user[:80]}]"
        if is_summary:
            prompt_tokens, completion_tokens = 500, 100
        else:
            MockLLM.normal_calls += 1
            if MockLLM.normal_calls == 1:
                prompt_tokens, completion_tokens = FIRST_PROMPT_TOKENS, FIRST_COMPLETION_TOKENS
            else:
                prompt_tokens, completion_tokens = 1_000, 100
            time.sleep(1.5)
        MockLLM.calls.append({"summary": is_summary, "last_user": last_user[:80], "prompt_tokens": prompt_tokens})
        chunks = [
            {
                "id": "mock",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": body.get("model", "mock-model"),
                "choices": [{"index": 0, "delta": {"role": "assistant", "content": content}, "finish_reason": None}],
            },
            {
                "id": "mock",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": body.get("model", "mock-model"),
                "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}],
                "usage": {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                },
            },
        ]
        payload = ("".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks) + "data: [DONE]\n\n").encode()
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def main() -> int:
    if not OPENCODE_BIN:
        print("opencode binary not found; set OPENCODE_BIN or add opencode to PATH", file=sys.stderr)
        return 2
    if not (REPO / "node_modules" / "@opencode" / "plugin").exists():
        print("node_modules/@opencode/plugin is missing; run `npm install` in the repo first", file=sys.stderr)
        return 2

    root = Path(tempfile.mkdtemp(prefix="oc-plugin-precompact-smoke-"))
    home = root / "home"
    config_dir = root / "config"
    work = root / "work"
    plugin_dir = config_dir / "plugins"
    for directory in (
        home / ".local/share",
        home / ".local/state",
        home / ".cache",
        plugin_dir,
        work,
        root / "tmp",
    ):
        directory.mkdir(parents=True, exist_ok=True)
    os.symlink(REPO, plugin_dir / "precompact")
    server_log_path = root / "server.log"

    mock_port = free_port()
    server_port = free_port()
    mock = ThreadingHTTPServer(("127.0.0.1", mock_port), MockLLM)
    threading.Thread(target=mock.serve_forever, daemon=True).start()

    (config_dir / "opencode.json").write_text(
        json.dumps(
            {
                "$schema": "https://opencode.ai/config.json",
                "model": "mock/mock-model",
                "default_agent": "build",
                "providers": {
                    "mock": {
                        "name": "Mock",
                        "package": "@opencode/ai/providers/openai-compatible",
                        "settings": {"baseURL": f"http://127.0.0.1:{mock_port}/v1", "apiKey": "test"},
                        "models": {
                            "mock-model": {
                                "name": "Mock Model",
                                "capabilities": {
                                    "tools": True,
                                    "temperature": True,
                                    "input": ["text"],
                                    "output": ["text"],
                                },
                                "limit": {"context": WINDOW, "output": 8_000},
                            }
                        },
                    }
                },
                "compaction": {"auto": True, "background": False, "keep": {"tokens": 4_000}, "buffer": "5%"},
                "plugins": [
                    {
                        "package": "./plugins/precompact",
                        "options": {"precompact": {"trigger": "50%", "log": True}},
                    }
                ],
                "instructions": [],
                "mcp": {"servers": {}},
            },
            indent=2,
        )
    )

    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin:/usr/sbin:/sbin"),
        "HOME": str(home),
        "USER": os.environ.get("USER", "smoke"),
        "TMPDIR": str(root / "tmp"),
        "XDG_DATA_HOME": str(home / ".local/share"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_STATE_HOME": str(home / ".local/state"),
        "OPENCODE_CONFIG_DIR": str(config_dir),
        "OPENCODE_PASSWORD": PASSWORD,
        "OPENCODE_DISABLE_MODELS_FETCH": "1",
        "OPENCODE_CONFIG_PROJECT_DISABLE": "1",
        "OPENCODE_DISABLE_CLAUDE_CODE": "1",
    }
    log_file = open(server_log_path, "w")
    proc = subprocess.Popen(
        [OPENCODE_BIN, "serve", "--hostname", "127.0.0.1", "--port", str(server_port)],
        cwd=str(work),
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    auth = "Basic " + base64.b64encode(f"opencode:{PASSWORD}".encode()).decode()
    base = f"http://127.0.0.1:{server_port}"

    def request(method, path, body=None, timeout=30):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            base + path,
            data=data,
            method=method,
            headers={"authorization": auth, "content-type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as response:
                raw = response.read()
                return response.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as error:
            return error.code, error.read().decode(errors="replace")

    try:
        ready = False
        for _ in range(100):
            if proc.poll() is not None:
                break
            try:
                status, _ = request("GET", "/api/session")
                if status == 200:
                    ready = True
                    break
            except Exception:
                pass
            time.sleep(0.2)
        if not ready:
            print("isolated server failed to start; log tail:")
            print(server_log_path.read_text()[-4000:])
            print("temp directory kept:", root)
            return 1

        query = "?location%5Bdirectory%5D=" + urllib.parse.quote(str(work))
        status, created = request("POST", "/api/session" + query, {"title": "precompact-smoke"})
        assert status == 200, (status, created)
        session_id = created["data"]["id"]

        status, _ = request("POST", f"/api/session/{session_id}/prompt" + query, {"text": "FIRST_PROMPT", "delivery": "steer"})
        assert status == 200, status
        time.sleep(0.4)
        status, _ = request("POST", f"/api/session/{session_id}/prompt" + query, {"text": "SECOND_PROMPT", "delivery": "queue"})
        assert status == 200, status
        status, _ = request("POST", f"/api/experimental/session/{session_id}/wait" + query, timeout=60)
        assert status == 204, status

        status, exported = request("GET", f"/api/experimental/session/{session_id}/export")
        assert status == 200, (status, exported)
        timeline = []
        for row in exported["data"]["messages"]:
            message = row.get("message", row)
            kind = message.get("type")
            if kind == "user":
                timeline.append(("user", message.get("text", "")))
            elif kind == "assistant":
                text = " ".join(
                    str(part.get("text", ""))
                    for part in (message.get("content") or [])
                    if isinstance(part, dict) and part.get("type") == "text"
                )
                timeline.append(("assistant", text))
            elif kind == "compaction":
                timeline.append(("compaction", f"{message.get('status')}:{message.get('reason')}"))
        print("timeline:", timeline)

        expected = [
            ("user", "FIRST_PROMPT"),
            ("assistant", "FINAL[FIRST_PROMPT]"),
            ("compaction", "completed:manual"),
            ("user", "SECOND_PROMPT"),
            ("assistant", "FINAL[SECOND_PROMPT]"),
        ]
        server_log = server_log_path.read_text()
        decision_lines = [line for line in server_log.splitlines() if "[precompact]" in line]
        print("plugin decisions:", decision_lines)
        ok = timeline == expected and any('"action":"compact"' in line for line in decision_lines)
        if ok:
            print("PASS: isolated server compacted before the queued turn without touching the live server")
        else:
            print("FAIL: expected", expected)
            print("server log tail:")
            print(server_log[-2500:])
            print("temp directory kept:", root)
        if ok and os.environ.get("KEEP") != "1":
            shutil.rmtree(root, ignore_errors=True)
        elif ok:
            print("temp directory kept:", root)
        return 0 if ok else 1
    finally:
        mock.shutdown()
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        log_file.close()


if __name__ == "__main__":
    sys.exit(main())
