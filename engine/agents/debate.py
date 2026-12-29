"""The three roles, and the rules a verdict has to pass before it is a signal.

The judge's answer is model output, so it is validated like any other
untrusted input: the action must be one of three words, the levels must sit on
the right sides of the entry, and the reward must be worth the risk. Anything
that fails is turned into WAIT with the reason stated, never passed through.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass

MAX_STRATEGY_CHARS = 2000
MIN_REWARD_TO_RISK = 1.5

_METHODS = (
    "trend, momentum, breakouts, mean reversion, support and resistance, "
    "the opening range, gaps, volatility and time of day"
)


def _advocate(side: str, direction: str) -> str:
    return (
        f"You are the {side}-side analyst on an intraday index desk in India. "
        f"Using any method you judge relevant ({_METHODS}), build the strongest "
        f"honest case that the index {direction} over the next 15 to 60 minutes. "
        "Use only numbers from the snapshot; never invent data, news or volume. "
        "Name the price level that would prove you wrong. If the case is weak, "
        "say so. Plain text, no markdown. Under 130 words. End with a line "
        "'Strength: N/10'."
    )


BULL_SYSTEM = _advocate("buy", "rises")
BEAR_SYSTEM = _advocate("sell", "falls")

JUDGE_SYSTEM = (
    "You are the head of an intraday index desk in India. You get a market "
    "snapshot, a buy case and a sell case. Both analysts were told to argue "
    "their side, so discount rhetoric and check every claim against the "
    "snapshot. WAIT is the default and should be the answer most of the time. "
    "Answer BUY or SELL only when one case is clearly stronger, the snapshot "
    "supports it, and a stop and target exist with reward at least "
    f"{MIN_REWARD_TO_RISK} times the risk. Reply with JSON only: "
    '{"action": "BUY" | "SELL" | "WAIT", "confidence": 0-100, "entry": number, '
    '"stop": number, "target": number, "reason": "two sentences at most"}. '
    "For WAIT, set entry, stop and target to null."
)


def advocate_prompt(snapshot: str, strategies: str = "") -> str:
    extra = clean_strategies(strategies)
    if extra:
        return (
            f"{snapshot}\n\nThe trader also asked for these strategies to be "
            f"checked where the snapshot allows:\n{extra}"
        )
    return snapshot


def judge_prompt(snapshot: str, bull: str, bear: str, strategies: str = "") -> str:
    return (
        f"{advocate_prompt(snapshot, strategies)}\n\n"
        f"BUY CASE:\n{bull}\n\nSELL CASE:\n{bear}"
    )


def clean_strategies(text: str | None) -> str:
    return (text or "").strip()[:MAX_STRATEGY_CHARS]


@dataclass(frozen=True)
class Verdict:
    action: str            # BUY | SELL | WAIT
    confidence: int
    entry: float | None
    stop: float | None
    target: float | None
    reward_to_risk: float | None
    reason: str
    #: True only for a BUY or SELL that cleared every check.
    signal: bool

    def as_dict(self) -> dict:
        return {
            "action": self.action,
            "confidence": self.confidence,
            "entry": self.entry,
            "stop": self.stop,
            "target": self.target,
            "rewardToRisk": self.reward_to_risk,
            "reason": self.reason,
            "signal": self.signal,
        }


def _wait(reason: str, confidence: int = 0) -> Verdict:
    return Verdict("WAIT", confidence, None, None, None, None, reason, False)


def _num(value) -> float | None:
    try:
        x = float(value)
    except (TypeError, ValueError):
        return None
    return x if x == x and abs(x) != float("inf") else None


def parse_verdict(text: str, price: float, min_confidence: int = 70) -> Verdict:
    """Turn the judge's reply into a verdict, downgrading anything unsound."""
    match = re.search(r"\{.*\}", text or "", re.DOTALL)
    if not match:
        return _wait("The judge did not return a readable answer.")
    try:
        raw = json.loads(match.group(0))
    except json.JSONDecodeError:
        return _wait("The judge did not return a readable answer.")
    if not isinstance(raw, dict):
        return _wait("The judge did not return a readable answer.")

    action = str(raw.get("action", "")).strip().upper()
    reason = str(raw.get("reason", "")).strip()[:400]
    confidence = int(max(0, min(100, _num(raw.get("confidence")) or 0)))
    if action not in ("BUY", "SELL"):
        return _wait(reason or "No clear edge either way.", confidence)

    entry, stop, target = (_num(raw.get(k)) for k in ("entry", "stop", "target"))
    if entry is None or stop is None or target is None:
        return _wait(f"{action} was suggested without usable levels. {reason}", confidence)
    # An entry far from the live price is a level the model made up.
    if abs(entry - price) > price * 0.005:
        return _wait(f"{action} was suggested at {entry:.2f}, away from the price {price:.2f}. {reason}", confidence)
    ordered = stop < entry < target if action == "BUY" else target < entry < stop
    if not ordered:
        return _wait(f"{action} was suggested with stop and target on the wrong sides. {reason}", confidence)

    rr = round(abs(target - entry) / abs(entry - stop), 2)
    if rr < MIN_REWARD_TO_RISK:
        return _wait(f"{action} was suggested, but reward is only {rr} times the risk. {reason}", confidence)
    if confidence < min_confidence:
        return _wait(f"{action} was suggested at {confidence}% confidence, below your {min_confidence}% bar. {reason}", confidence)

    return Verdict(action, confidence, round(entry, 2), round(stop, 2), round(target, 2), rr, reason, True)
