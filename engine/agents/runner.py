"""The loop that keeps the agents watching, and the state the dashboard reads.

A round runs once per newly closed bar, never twice on the same one, so the
agents are asked again only when there is something new to look at. Three
things stop the loop without anyone pressing Stop: the round limit, repeated
provider failures, and the market closing. Each exists because the loop spends
AI credit for as long as it runs.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from . import debate
from .llm import Claude, LLMError
from ..data.timeutil import IST, from_epoch_ms
from .snapshot import build_snapshot

log = logging.getLogger(__name__)

INTERVALS = ("1m", "5m", "15m")
SYMBOLS = ("NIFTY", "BANKNIFTY", "SENSEX")
MAX_ROUNDS_CAP = 400
HISTORY = 30
MAX_ERRORS_IN_A_ROW = 3
#: With the market shut, the newest bar should be from the last session. Five
#: days covers a long weekend; anything older means the archive was never
#: synced, and an answer about it would read as an answer about today.
MAX_BAR_AGE_DAYS = 5
DEFAULT_LOG = Path(__file__).resolve().parents[1] / "var" / "agents" / "verdicts.jsonl"


@dataclass(frozen=True)
class RunConfig:
    symbol: str = "NIFTY"
    interval: str = "5m"
    strategies: str = ""
    min_confidence: int = 70
    max_rounds: int = 60

    @classmethod
    def from_request(cls, body: dict) -> "RunConfig":
        """Validate what the dashboard sent. Raises ValueError with a message
        fit to show the user."""
        symbol = str(body.get("symbol") or "NIFTY").upper()
        if symbol not in SYMBOLS:
            raise ValueError(f"symbol must be one of {', '.join(SYMBOLS)}")
        interval = str(body.get("interval") or "5m")
        if interval not in INTERVALS:
            raise ValueError(f"interval must be one of {', '.join(INTERVALS)}")
        try:
            confidence = int(body.get("minConfidence", 70))
            rounds = int(body.get("maxRounds", 60))
        except (TypeError, ValueError):
            raise ValueError("minConfidence and maxRounds must be whole numbers") from None
        if not 50 <= confidence <= 95:
            raise ValueError("minConfidence must be between 50 and 95")
        if not 1 <= rounds <= MAX_ROUNDS_CAP:
            raise ValueError(f"maxRounds must be between 1 and {MAX_ROUNDS_CAP}")
        return cls(symbol, interval, debate.clean_strategies(body.get("strategies")),
                   confidence, rounds)

    def as_dict(self) -> dict:
        """In the dashboard's spelling, the same keys `from_request` reads."""
        return {
            "symbol": self.symbol, "interval": self.interval,
            "strategies": self.strategies, "minConfidence": self.min_confidence,
            "maxRounds": self.max_rounds,
        }


@dataclass
class MarketView:
    bars: list[dict]
    daily: list[dict]
    vix: float | None
    stale: bool
    market_open: bool


Market = Callable[[str, str], MarketView]


class AlreadyRunning(Exception):
    pass


class AgentRunner:
    def __init__(self, market: Market, log_path: Path | None = DEFAULT_LOG,
                 poll_seconds: float = 10.0,
                 now: Callable[[], float] = time.time) -> None:
        self._market = market
        self._now = now
        self._log_path = log_path
        self._poll = poll_seconds
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._state: dict = {
            "running": False, "status": "Not started.", "config": None,
            "providers": [], "startedAt": None, "rounds": 0, "calls": 0,
            "tokensIn": 0, "tokensOut": 0, "latest": None, "history": [],
            "lastError": None,
        }

    # -- control ------------------------------------------------------------

    def start(self, config: RunConfig, chain: Claude) -> None:
        with self._lock:
            if self._state["running"]:
                raise AlreadyRunning("the agents are already running")
            # A stopped run may still be finishing a model call. Its stop event
            # is no longer the current one, so nothing it writes lands here.
            self._stop = threading.Event()
            self._state.update(
                running=True, status="Starting…", config=config.as_dict(),
                providers=chain.names, startedAt=int(time.time() * 1000),
                rounds=0, calls=0, tokensIn=0, tokensOut=0, latest=None,
                history=[], lastError=None,
            )
            self._thread = threading.Thread(
                target=self._loop, args=(config, chain, self._stop),
                name="agents", daemon=True,
            )
            self._thread.start()

    def stop(self, reason: str = "Stopped.") -> None:
        self._stop.set()
        with self._lock:
            if self._state["running"]:
                self._state.update(running=False, status=reason)

    def join(self, timeout: float | None = None) -> None:
        thread = self._thread
        if thread:
            thread.join(timeout)

    def state(self) -> dict:
        with self._lock:
            return json.loads(json.dumps(self._state))

    # -- the loop -----------------------------------------------------------

    def _set(self, stop: threading.Event, **changes) -> None:
        """Update state for the run that owns `stop`, unless it has ended.

        Without the check, a round that was mid-flight when Stop was pressed
        would overwrite "Stopped by you." with its own progress message, or
        write into the run that replaced it.
        """
        with self._lock:
            if stop is self._stop and not stop.is_set():
                self._state.update(changes)

    def _finish(self, stop: threading.Event, reason: str) -> None:
        self._set(stop, running=False, status=reason)
        stop.set()

    def _loop(self, config: RunConfig, chain: Claude, stop: threading.Event) -> None:
        last_bar: int | None = None
        errors = 0
        rounds = 0
        while not stop.is_set():
            try:
                view = self._market(config.symbol, config.interval)
            except Exception as e:
                log.warning("market read failed: %s", e)
                self._finish(stop, f"Stopped: could not read market data ({e}).")
                return

            if view.market_open and view.stale:
                self._set(stop, status="Waiting: market data is behind the live market. "
                                 "Refresh the Fyers token with ./start.sh fyers.")
            elif len(view.bars) < 30:
                self._finish(stop, f"Stopped: only {len(view.bars)} {config.interval} bars "
                                   f"archived for {config.symbol}. Run ./start.sh sync.")
                return
            elif (not view.market_open
                  and self._now() * 1000 - view.bars[-1]["ts"] > MAX_BAR_AGE_DAYS * 86_400_000):
                day = from_epoch_ms(view.bars[-1]["ts"]).astimezone(IST).strftime("%d %b %Y")
                self._finish(stop, f"Stopped: the newest {config.interval} bar archived for "
                                   f"{config.symbol} is from {day}. Run ./start.sh sync, "
                                   f"then start again.")
                return
            elif view.bars[-1]["ts"] == last_bar:
                if not view.market_open:
                    self._finish(stop, "Stopped: the market is closed. The agents "
                                       "analysed the last closed bar once.")
                    return
                self._set(stop, status=f"Watching. Waiting for the next {config.interval} bar to close.")
            else:
                self._set(stop, status="The agents are analysing the latest bar…")
                try:
                    entry = self._round(config, chain, view, stop)
                    errors = 0
                except LLMError as e:
                    errors += 1
                    self._set(stop, lastError=str(e))
                    if errors >= MAX_ERRORS_IN_A_ROW:
                        self._finish(stop, f"Stopped: Claude failed {errors} "
                                           f"times in a row ({e}).")
                        return
                    self._set(stop, status="Claude did not answer; retrying shortly.")
                except Exception as e:
                    # Anything unforeseen must end the run visibly. Left to
                    # escape, it would kill this thread and leave the dashboard
                    # showing "running" for a loop that no longer exists.
                    log.exception("agents round failed")
                    self._set(stop, lastError=f"{type(e).__name__}: {e}")
                    self._finish(stop, f"Stopped: unexpected error ({type(e).__name__}: {e}).")
                    return
                else:
                    last_bar = view.bars[-1]["ts"]
                    rounds += 1
                    self._record(entry, rounds, stop)
                    if rounds >= config.max_rounds:
                        self._finish(stop, f"Stopped: reached the limit of "
                                           f"{config.max_rounds} rounds.")
                        return
            stop.wait(self._poll)

    def _round(self, config: RunConfig, chain: Claude, view: MarketView,
               stop: threading.Event) -> dict:
        last = view.bars[-1]
        snapshot = build_snapshot(config.symbol, config.interval, view.bars, view.daily, view.vix)
        prompt = debate.advocate_prompt(snapshot, config.strategies)

        replies = []

        def ask(system: str, text: str, as_json: bool = False):
            reply = chain.complete(system, text, as_json)
            replies.append(reply)
            return reply

        with ThreadPoolExecutor(max_workers=2) as pool:
            bull_job = pool.submit(ask, debate.BULL_SYSTEM, prompt)
            bear_job = pool.submit(ask, debate.BEAR_SYSTEM, prompt)
            try:
                bull, bear = bull_job.result(), bear_job.result()
            finally:
                self._count(replies, stop)
        judged = ask(debate.JUDGE_SYSTEM,
                     debate.judge_prompt(snapshot, bull.text, bear.text, config.strategies),
                     as_json=True)
        self._count([judged], stop)

        verdict = debate.parse_verdict(judged.text, last["c"], config.min_confidence)
        return {
            "at": int(time.time() * 1000),
            "barTs": last["ts"],
            "barTime": last["t"],
            "barDate": from_epoch_ms(last["ts"]).astimezone(IST).strftime("%d %b"),
            "symbol": config.symbol,
            "interval": config.interval,
            "price": last["c"],
            **verdict.as_dict(),
            "buyCase": bull.text,
            "sellCase": bear.text,
            "provider": judged.provider,
            "model": judged.model,
            "marketOpen": view.market_open,
        }

    def _count(self, replies: list, stop: threading.Event) -> None:
        with self._lock:
            if stop is not self._stop:
                replies.clear()
                return
            self._state["calls"] += len(replies)
            self._state["tokensIn"] += sum(r.tokens_in for r in replies)
            self._state["tokensOut"] += sum(r.tokens_out for r in replies)
        replies.clear()

    def _record(self, entry: dict, rounds: int, stop: threading.Event) -> None:
        brief = {k: v for k, v in entry.items() if k not in ("buyCase", "sellCase")}
        with self._lock:
            if stop is not self._stop:
                return
            self._state["rounds"] = rounds
            self._state["latest"] = entry
            self._state["lastError"] = None
            self._state["history"] = ([brief] + self._state["history"])[:HISTORY]
        if self._log_path:
            try:
                self._log_path.parent.mkdir(parents=True, exist_ok=True)
                with self._log_path.open("a") as f:
                    f.write(json.dumps(entry) + "\n")
            except OSError as e:
                log.warning("could not write %s: %s", self._log_path, e)
