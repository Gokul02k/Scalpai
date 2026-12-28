"""HTTP control for the agents: start, stop, and read their state.

Kept apart from `engine.api`, which is read-only by design. This one accepts
two writes, start and stop, and neither can place an order: the agents only
publish an opinion.

It has no login, so two things limit who can reach it. It binds to localhost,
and every POST must carry the `X-ScalpAI-Agents` header. A web page on another
site cannot send a custom header without a CORS preflight, which this server
never answers, so a stray page cannot start a loop that spends your AI credit.
The dashboard's `/api/agents` route is the intended caller.
"""
from __future__ import annotations

import json
import logging
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from ..api import ApiConfig, ApiError, Engine
from .llm import LLMError, chain_from_keys
from .runner import AgentRunner, AlreadyRunning, MarketView, RunConfig

log = logging.getLogger(__name__)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8788
GUARD_HEADER = "X-ScalpAI-Agents"
MAX_BODY_BYTES = 20_000
BARS = 200


def engine_market(engine: Engine):
    """Read bars through the engine, so the agents see the same archive, with
    the same live top-up, as the dashboard's charts."""

    def read(symbol: str, interval: str) -> MarketView:
        intraday = engine.candles(symbol, "INDEX", interval, BARS)
        try:
            daily = engine.candles(symbol, "INDEX", "1d", 60)["candles"]
        except ApiError:
            daily = []
        return MarketView(
            bars=intraday["candles"],
            daily=daily,
            vix=engine.vix(),
            stale=bool(intraday["stale"]),
            market_open=engine._is_open(),
        )

    return read


def make_handler(runner: AgentRunner) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "ScalpAIAgents/1.0"

        def _send(self, payload: dict, status: int = 200) -> None:
            body = json.dumps(payload, default=str).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 - http.server's interface
            path = urlparse(self.path).path.rstrip("/")
            if path in ("", "/health"):
                self._send({"ok": True, "service": "agents"})
            elif path == "/state":
                self._send(runner.state())
            else:
                self._send({"error": f"no route {path}"}, 404)

        def do_POST(self) -> None:  # noqa: N802
            if not self.headers.get(GUARD_HEADER):
                self._send({"error": f"missing {GUARD_HEADER} header"}, 403)
                return
            path = urlparse(self.path).path.rstrip("/")
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if not 0 <= length <= MAX_BODY_BYTES:
                self._send({"error": "request body too large"}, 413)
                return
            try:
                body = json.loads(self.rfile.read(length) or b"{}")
            except json.JSONDecodeError:
                body = None
            if not isinstance(body, dict):
                self._send({"error": "body must be a JSON object"}, 400)
                return

            if path == "/stop":
                runner.stop("Stopped by you.")
                self._send(runner.state())
            elif path == "/start":
                try:
                    config = RunConfig.from_request(body)
                    keys = body.get("keys") if isinstance(body.get("keys"), dict) else None
                    runner.start(config, chain_from_keys(keys))
                except ValueError as e:
                    self._send({"error": str(e)}, 400)
                except LLMError as e:
                    self._send({"error": str(e), "needsKey": True}, 400)
                except AlreadyRunning as e:
                    self._send({"error": str(e)}, 409)
                else:
                    self._send(runner.state())
            else:
                self._send({"error": f"no route {path}"}, 404)

        def log_message(self, fmt: str, *args) -> None:
            log.debug("%s %s", self.address_string(), fmt % args)

    return Handler


def serve(host: str = DEFAULT_HOST, port: int = DEFAULT_PORT,
          source: str = "fyers", live: bool = True) -> None:
    engine = Engine(ApiConfig(source=source, live=live, ttl=0.0))
    runner = AgentRunner(engine_market(engine))
    httpd = ThreadingHTTPServer((host, port), make_handler(runner))

    print(f"\n  agents server on http://{host}:{port}")
    print(f"  data      {source}  (live top-up {'on' if live else 'off'})")
    print("  Idle until you press Start in the dashboard.")
    if host not in ("127.0.0.1", "localhost"):
        print("\n  WARNING: bound beyond localhost with no login. Anyone who can")
        print("  reach this port can start the agents and spend your AI credit.")
    print("\n  Ctrl-C to stop.\n")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  stopped.\n")
    finally:
        runner.stop("The agents server was shut down.")
        httpd.server_close()
