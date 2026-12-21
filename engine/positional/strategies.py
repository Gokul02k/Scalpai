"""The two positional strategies, as pure functions of past prices.

Both are well-documented effects with decades of out-of-sample evidence
outside this repo, which is the reason to try them rather than mining for
something new:

* **ETF rotation** (time-series plus cross-sectional momentum across asset
  classes). Hold whichever of a handful of ETFs has the strongest recent
  trend, but only if that trend beats cash. Its value is less return than
  avoiding the deepest part of equity bear markets.

* **Stock momentum** (cross-sectional). Rank large and mid caps by
  risk-adjusted 6- and 12-month return, hold the top slice, rebalance
  monthly. This is the published methodology behind NSE's NIFTY200
  Momentum 30 index, simplified to equal weights.

Every function receives only history up to the decision day. Nothing here
may look at a later row; the tests check that.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import pandas as pd

MONTH = 21


def _ret(history: pd.DataFrame, lookback: int, skip: int = 0) -> pd.Series:
    end = history.iloc[-1 - skip] if skip else history.iloc[-1]
    if len(history) <= lookback + skip:
        return pd.Series(np.nan, index=history.columns)
    start = history.iloc[-1 - skip - lookback]
    return end / start - 1


# ── ETF rotation ───────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Rotation:
    lookbacks: tuple[int, ...] = (3, 6, 12)   # months, averaged
    top: int = 1
    cash_rate: float = 0.065
    absolute: bool = True                     # require momentum to beat cash

    @property
    def name(self) -> str:
        lb = "/".join(str(m) for m in self.lookbacks)
        return f"rotation top{self.top} {lb}m{'' if self.absolute else ' rel'}"

    def score(self, history: pd.DataFrame) -> pd.Series:
        parts = [_ret(history, m * MONTH) for m in self.lookbacks]
        return sum(parts) / len(parts)

    def __call__(self, history: pd.DataFrame, current: dict[str, float]) -> dict[str, float]:
        score = self.score(history).dropna()
        if score.empty:
            return {}
        avg_months = sum(self.lookbacks) / len(self.lookbacks)
        hurdle = (1 + self.cash_rate) ** (avg_months / 12) - 1
        ranked = score.sort_values(ascending=False)
        picks = [a for a in ranked.index[: self.top]
                 if not self.absolute or ranked[a] > hurdle]
        w = 1.0 / self.top
        return {a: w for a in picks}


# ── Stock momentum ─────────────────────────────────────────────────────────

@dataclass(frozen=True)
class Momentum:
    top: int = 20
    #: Keep a holding until it falls out of the top `top * buffer`. Cuts
    #: turnover, and turnover is most of what this strategy pays.
    buffer: float = 1.5
    #: Go to cash when the benchmark closes under its N-day average. 0 = never.
    trend_days: int = 0
    benchmark: str | None = None
    min_history: int = 260

    @property
    def name(self) -> str:
        t = f" trend{self.trend_days}" if self.trend_days else ""
        return f"momentum top{self.top} buf{self.buffer:g}{t}"

    def score(self, history: pd.DataFrame) -> pd.Series:
        """NSE's momentum score, simplified: the average of 6- and 12-month
        returns, each divided by annualised volatility, then z-scored."""
        cols = [c for c in history.columns if c != self.benchmark]
        h = history[cols]
        enough = h.iloc[-self.min_history:].notna().all()
        h = h.loc[:, enough[enough].index]
        if h.shape[1] == 0 or len(h) < self.min_history:
            return pd.Series(dtype=float)
        vol = h.iloc[-TRADING_YEAR:].pct_change(fill_method=None).std() * math.sqrt(TRADING_YEAR)
        vol = vol.replace(0, np.nan)
        scores = []
        for months in (6, 12):
            r = _ret(h, months * MONTH) / vol
            scores.append((r - r.mean()) / r.std())
        return (sum(scores) / 2).dropna()

    def risk_on(self, history: pd.DataFrame) -> bool:
        if not self.trend_days or not self.benchmark or self.benchmark not in history:
            return True
        b = history[self.benchmark].dropna()
        if len(b) < self.trend_days:
            return True
        return bool(b.iloc[-1] >= b.iloc[-self.trend_days:].mean())

    def __call__(self, history: pd.DataFrame, current: dict[str, float]) -> dict[str, float]:
        if not self.risk_on(history):
            return {}
        score = self.score(history)
        if score.empty:
            return {}
        ranked = list(score.sort_values(ascending=False).index)
        keep_rank = int(self.top * self.buffer)
        keep = [a for a in current if a in ranked[:keep_rank]]
        picks = keep[: self.top]
        for a in ranked:
            if len(picks) >= self.top:
                break
            if a not in picks:
                picks.append(a)
        w = 1.0 / self.top
        return {a: w for a in picks}


TRADING_YEAR = 252


def buy_and_hold(asset: str):
    def strat(history: pd.DataFrame, current: dict[str, float]) -> dict[str, float]:
        return {asset: 1.0}
    strat.name = f"hold {asset}"  # type: ignore[attr-defined]
    return strat


def equal_weight(min_history: int = 260, exclude: tuple[str, ...] = ()):
    """Every name with enough history, equal weight, rebalanced monthly. The
    fair benchmark for the momentum strategy: same universe, same bias."""
    def strat(history: pd.DataFrame, current: dict[str, float]) -> dict[str, float]:
        h = history[[c for c in history.columns if c not in exclude]]
        ok = h.iloc[-min_history:].notna().all()
        names = list(ok[ok].index)
        return {a: 1.0 / len(names) for a in names} if names else {}
    return strat


# ── Fixed allocation ───────────────────────────────────────────────────────

@dataclass(frozen=True)
class Allocation:
    """Hold fixed weights across uncorrelated ETFs; trade only when one drifts
    more than `band` (absolute) from its target.

    This is the only thing in this module that is not a bet on momentum. Its
    return comes from holding assets that do not fall together, and from
    selling whatever rose to buy whatever fell. The band is there for tax as
    much as cost: every rebalance realises gains, and a holding kept past a
    year is taxed at 12.5% LTCG instead of 20% STCG.
    """
    weights: tuple[tuple[str, float], ...] = (
        ("NIFTYBEES", 0.25), ("JUNIORBEES", 0.25), ("GOLDBEES", 0.25), ("MON100", 0.25))
    band: float = 0.05

    @property
    def name(self) -> str:
        mix = "/".join(f"{a}:{w:.0%}" for a, w in self.weights)
        return f"allocation band{self.band:.0%} {mix}"

    def __call__(self, history: pd.DataFrame, current: dict[str, float]) -> dict[str, float]:
        target = {a: w for a, w in self.weights
                  if a in history and pd.notna(history[a].iloc[-1])}
        total = sum(target.values())
        target = {a: w / total for a, w in target.items()} if total else {}
        if current and all(abs(current.get(a, 0.0) - w) <= self.band for a, w in target.items()):
            return dict(current)
        return target
