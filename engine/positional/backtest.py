"""A monthly-rebalance portfolio simulator.

One loop serves both positional strategies. A strategy is a function from the
price history *up to and including* a decision day to target weights. The
simulator then:

  * decides on the close of the last trading day of each month,
  * trades on the close of the **next** trading day, so a decision can never
    be filled at the price that produced it,
  * charges costs on the turnover that trade causes,
  * pays a cash rate on whatever is not invested, and
  * lets weights drift with prices between rebalances, as a real account does.

Everything is in fractions (0.01 = 1%), daily.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Callable

import numpy as np
import pandas as pd

from .costs import CostModel

Strategy = Callable[[pd.DataFrame, dict[str, float]], dict[str, float]]

TRADING_DAYS = 252


@dataclass
class Result:
    name: str
    returns: pd.Series                      # daily net returns
    weights: list[tuple[pd.Timestamp, dict[str, float]]] = field(default_factory=list)
    turnover: float = 0.0                   # total one-way turnover, sum over trades
    costs: float = 0.0                      # total cost paid, as a fraction of equity

    @property
    def years(self) -> float:
        return max(len(self.returns) / TRADING_DAYS, 1e-9)

    def stats(self, cash_rate: float = 0.0) -> dict:
        return summarize(self.returns, cash_rate) | {
            "turnover_pa": self.turnover / self.years,
            "cost_pa": self.costs / self.years,
        }


def month_end_days(index: pd.DatetimeIndex) -> list[pd.Timestamp]:
    """The last trading day of each month present in `index`."""
    s = pd.Series(index, index=index)
    return list(s.groupby([index.year, index.month]).max())


def run(name: str, prices: pd.DataFrame, strategy: Strategy, costs: CostModel,
        start: str | pd.Timestamp | None = None, cash_rate: float = 0.065,
        warmup: int = 260) -> Result:
    """Simulate `strategy` over `prices` (adjusted closes, one column per asset)."""
    prices = prices.sort_index()
    rets = prices.pct_change(fill_method=None).fillna(0.0)
    days = prices.index
    first = warmup if start is None else max(warmup, int(days.searchsorted(pd.Timestamp(start))))
    if first >= len(days) - 2:
        raise ValueError("not enough history after warmup")

    decision_days = {d for d in month_end_days(days[first:])}
    cash_daily = (1 + cash_rate) ** (1 / TRADING_DAYS) - 1

    weights: dict[str, float] = {}
    pending: dict[str, float] | None = None
    out = np.zeros(len(days) - first)
    log: list[tuple[pd.Timestamp, dict[str, float]]] = []
    turnover = cost_total = 0.0

    for i in range(first, len(days)):
        day = days[i]
        # 1. Today's return on yesterday's holdings.
        r_assets = sum(w * rets.iat[i, prices.columns.get_loc(a)] for a, w in weights.items())
        invested = sum(weights.values())
        r = r_assets + (1 - invested) * cash_daily

        # 2. Weights drift with prices.
        if weights:
            grown = {a: w * (1 + rets.iat[i, prices.columns.get_loc(a)]) for a, w in weights.items()}
            total = sum(grown.values()) + (1 - invested) * (1 + cash_daily)
            weights = {a: w / total for a, w in grown.items() if w > 0}

        # 3. Yesterday's decision fills at today's close.
        if pending is not None:
            names = set(weights) | set(pending)
            trades = {a: pending.get(a, 0.0) - weights.get(a, 0.0) for a in names}
            c = costs.charge(trades)
            turnover += sum(abs(t) for t in trades.values()) / 2
            cost_total += c
            r -= c
            weights = {a: w for a, w in pending.items() if w > 0}
            log.append((day, dict(weights)))
            pending = None

        out[i - first] = r

        # 4. Decide on the close of a month's last day, to fill tomorrow.
        if day in decision_days and i + 1 < len(days):
            history = prices.iloc[: i + 1]
            target = strategy(history, dict(weights))
            gross = sum(target.values())
            if gross > 1 + 1e-9:
                target = {a: w / gross for a, w in target.items()}
            pending = target

    return Result(name, pd.Series(out, index=days[first:]), log, turnover, cost_total)


def summarize(returns: pd.Series, cash_rate: float = 0.0) -> dict:
    r = returns.dropna()
    if r.empty:
        return {}
    equity = (1 + r).cumprod()
    years = len(r) / TRADING_DAYS
    cagr = equity.iloc[-1] ** (1 / years) - 1 if years > 0 else 0.0
    vol = r.std() * math.sqrt(TRADING_DAYS)
    excess = r - ((1 + cash_rate) ** (1 / TRADING_DAYS) - 1)
    sharpe = excess.mean() / r.std() * math.sqrt(TRADING_DAYS) if r.std() > 0 else 0.0
    dd = (equity / equity.cummax() - 1).min()
    return {
        "start": r.index[0].date().isoformat(),
        "end": r.index[-1].date().isoformat(),
        "years": years,
        "cagr": cagr,
        "vol": vol,
        "sharpe": sharpe,
        "max_dd": dd,
        "calmar": cagr / abs(dd) if dd < 0 else float("nan"),
    }


def yearly(returns: pd.Series) -> pd.Series:
    return (1 + returns).groupby(returns.index.year).prod() - 1


def after_tax_cagr(returns: pd.Series, rate: float = 0.20) -> float:
    """Rough after-tax CAGR for a strategy whose gains are all short-term.

    Taxes each calendar year's gain at `rate` (India's 20% STCG) and gives no
    credit for losses carried forward, so it errs on the pessimistic side.
    Buy-and-hold defers its tax to the sale and pays 12.5% LTCG instead, which
    is a real and often-forgotten advantage of doing nothing.
    """
    eq = 1.0
    ys = yearly(returns)
    for g in ys:
        eq *= 1 + (g * (1 - rate) if g > 0 else g)
    years = len(returns) / TRADING_DAYS
    return eq ** (1 / years) - 1 if years > 0 else 0.0


def buy_and_hold_after_tax(returns: pd.Series, rate: float = 0.125,
                           exempt_fraction: float = 0.0) -> float:
    """CAGR of holding throughout and paying LTCG once at the end."""
    eq = float((1 + returns).prod())
    gain = max(eq - 1, 0.0) * (1 - exempt_fraction)
    eq -= gain * rate
    years = len(returns) / TRADING_DAYS
    return eq ** (1 / years) - 1 if years > 0 else 0.0


def walk_forward(results: dict[str, Result], train_years: int = 5,
                 cash_rate: float = 0.065) -> tuple[pd.Series, list[tuple[int, str]]]:
    """Stitch an out-of-sample series by choosing, each calendar year, the
    configuration with the best Sharpe over the preceding `train_years`.

    The point is to stop the reported number being the best of a grid chosen
    with hindsight. Each year's choice only sees years strictly before it.

    One simplification: switching configuration at a year boundary is not
    charged the turnover it would really cause. At one switch a year at most,
    that is a few basis points.
    """
    frame = pd.DataFrame({k: v.returns for k, v in results.items()}).dropna()
    years = sorted(set(frame.index.year))
    picks: list[tuple[int, str]] = []
    pieces = []
    for y in years[train_years:]:
        train = frame[(frame.index.year >= y - train_years) & (frame.index.year < y)]
        scores = {k: summarize(train[k], cash_rate)["sharpe"] for k in frame.columns}
        best = max(scores, key=scores.get)
        picks.append((y, best))
        pieces.append(frame.loc[frame.index.year == y, best])
    if not pieces:
        return pd.Series(dtype=float), picks
    return pd.concat(pieces), picks
