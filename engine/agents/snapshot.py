"""The market as text, for a model to read.

Only facts: prices, levels and textbook indicators. Nothing from the
dashboard's strategy vote goes in, so the agents form their own view.
"""
from __future__ import annotations

from typing import Sequence

from ..core import indicators as ind
from ..data.timeutil import IST, from_epoch_ms

#: Bars that make up the first 15 minutes of a session.
OPENING_RANGE_BARS = {"1m": 15, "5m": 3, "15m": 1}
RECENT_BARS = 12


def _day(ts_ms: int) -> str:
    return from_epoch_ms(ts_ms).astimezone(IST).strftime("%Y-%m-%d")


def _f(x: float) -> str:
    return f"{x:.2f}"


def build_snapshot(
    symbol: str,
    interval: str,
    bars: Sequence[dict],
    daily: Sequence[dict] = (),
    vix: float | None = None,
) -> str:
    """Describe the latest state of `bars` (oldest first, closed bars only)."""
    if len(bars) < 2:
        raise ValueError("need at least two bars to describe a market")

    last = bars[-1]
    today = _day(last["ts"])
    session = [b for b in bars if _day(b["ts"]) == today]
    earlier = [b for b in bars if _day(b["ts"]) < today]
    closes = [b["c"] for b in bars]
    price = last["c"]

    when = from_epoch_ms(last["ts"]).astimezone(IST).strftime("%a %d %b %Y")
    lines = [
        f"{symbol}, {interval} bars. Last closed bar: {when} {last['t']} IST.",
        f"Price: {_f(price)}",
    ]

    prev_close = None
    if earlier:
        prev_day = _day(earlier[-1]["ts"])
        prev = [b for b in earlier if _day(b["ts"]) == prev_day]
        prev_close = prev[-1]["c"]
        lines.append(
            f"Previous session: high {_f(max(b['h'] for b in prev))}, "
            f"low {_f(min(b['l'] for b in prev))}, close {_f(prev_close)}"
        )

    day_open = session[0]["o"]
    line = (
        f"Today: open {_f(day_open)}, high {_f(max(b['h'] for b in session))}, "
        f"low {_f(min(b['l'] for b in session))}, {len(session)} bars so far"
    )
    if prev_close:
        line += (
            f", gap at open {(day_open / prev_close - 1) * 100:+.2f}%, "
            f"change from previous close {(price / prev_close - 1) * 100:+.2f}%"
        )
    lines.append(line)

    n = OPENING_RANGE_BARS.get(interval, 3)
    if len(session) >= n:
        first = session[:n]
        lines.append(
            f"Opening range (first 15 min): {_f(min(b['l'] for b in first))} "
            f"to {_f(max(b['h'] for b in first))}"
        )

    lines.append(
        f"Indicators on {interval}: EMA9 {_f(ind.ema(closes, 9)[-1])}, "
        f"EMA21 {_f(ind.ema(closes, 21)[-1])}, EMA50 {_f(ind.ema(closes, 50)[-1])}, "
        f"RSI14 {ind.rsi(closes)}, ATR14 {ind.atr(bars)}"
    )
    sr = ind.support_resistance(bars, 20)
    lines.append(f"Last 20 bars: low {_f(sr['support'])}, high {_f(sr['resistance'])}")

    if vix is not None:
        lines.append(f"India VIX: {vix:.2f}")

    if len(daily) >= 20:
        d = [b["c"] for b in daily]
        lines.append(
            f"Daily closes, last 5: {', '.join(_f(x) for x in d[-5:])}. "
            f"20-day average {_f(sum(d[-20:]) / 20)}"
            + (f", 50-day average {_f(sum(d[-50:]) / 50)}" if len(d) >= 50 else "")
        )

    lines.append("")
    lines.append(f"Last {min(RECENT_BARS, len(bars))} bars (time open high low close):")
    for b in bars[-RECENT_BARS:]:
        lines.append(f"{b['t']} {_f(b['o'])} {_f(b['h'])} {_f(b['l'])} {_f(b['c'])}")
    return "\n".join(lines)
