"""From backtest to orders you can actually place.

What survived measurement here is the diversified allocation
(`strategies.Allocation`), so the plan is built around it: where your holdings
have drifted, whether that is far enough to act on, and how to place new money
so you reach the target by buying, without selling and realising tax.

Momentum and sector rotation stay as research commands. Each was measured and
rejected for a reason recorded in `engine/README.md#positional-strategies`, and
`survivorship_check` keeps the momentum reason re-runnable.

Each saved plan is appended to `engine/var/positional/book.jsonl`, so the
forward record builds up next to the backtest.
"""
from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass
from datetime import date
from pathlib import Path

import pandas as pd

from . import backtest as bt
from . import costs, data
from . import strategies as st

VAR = Path(__file__).resolve().parent.parent / "var" / "positional"
BOOK = VAR / "book.jsonl"
LATEST = VAR / "latest.json"

BENCH = "NIFTY"
TRAIN_YEARS = 5
ALLOCATION_START = "2012-06-01"


# ── research grids ─────────────────────────────────────────────────────────

def momentum_grid() -> list[st.Momentum]:
    """Kept deliberately small. Every extra configuration is another chance
    for the walk-forward pick to have chosen noise."""
    return [st.Momentum(top=top, buffer=1.5, trend_days=trend, benchmark=BENCH)
            for top in (10, 20, 30) for trend in (0, 200)]


def rotation_grid() -> list[st.Rotation]:
    return [st.Rotation(lookbacks=lb, top=top)
            for lb in ((3, 6, 12), (6,), (1, 3, 6)) for top in (1, 2)]


def stock_prices(refresh: bool = False, universe: str = "nifty200") -> pd.DataFrame:
    tickers = data.universe(universe)
    raw = data.closes(universe, tickers + ["^NSEI"], refresh=refresh)
    px = pd.DataFrame({c: data.clean(raw[c]) for c in raw.columns}).sort_index()
    return px.rename(columns={"^NSEI": BENCH})


def evaluate(px: pd.DataFrame, grid, cost_model, start: str) -> dict[str, bt.Result]:
    return {s.name: bt.run(s.name, px, s, cost_model, start=start) for s in grid}


def survivorship_check(momentum: bt.Result, equal_weight: bt.Result,
                       etf: str = "MOMENTUM.NS", start: str = "2022-09-01") -> dict:
    """Compare the backtest with a real ETF on NSE's point-in-time NIFTY200
    Momentum 30 index over the period both exist.

    The ETF's index chose from the NIFTY 200 *as it was each month*; the
    backtest chooses from today's members. The gap between them is roughly
    what survivorship adds, and it is not small.
    """
    raw = data.closes("momentum_etf", [etf, "NIFTYBEES.NS"], start="2022-01-01")
    real = data.clean(raw[etf]).pct_change(fill_method=None)[start:].dropna()
    nifty = data.clean(raw["NIFTYBEES.NS"]).pct_change(fill_method=None)[start:].dropna()

    def cagr(r: pd.Series) -> float:
        return bt.summarize(r)["cagr"] if len(r) > 20 else float("nan")

    return {
        "since": start,
        "real_momentum_etf": cagr(real),
        "niftybees": cagr(nifty),
        "backtest_momentum": cagr(momentum.returns[start:]),
        "backtest_equal_weight": cagr(equal_weight.returns[start:]),
    }


# ── allocation ─────────────────────────────────────────────────────────────

@dataclass
class Order:
    symbol: str
    side: str          # BUY / SELL / HOLD
    qty: int
    price: float
    value: float
    weight_now: float
    weight_target: float


def orders(target: dict[str, float], prices: pd.Series, holdings: dict[str, int],
           cash: float = 0.0, sell: bool = True) -> list[Order]:
    """Whole-unit orders that move `holdings` (+ `cash`) towards `target`.

    With `sell=False` only buys are produced: new cash goes to whatever is
    furthest under target, which rebalances without realising any gain.
    Quantities round down, so orders never spend more than is available.
    """
    value = {a: holdings.get(a, 0) * float(prices[a]) for a in target if a in prices}
    total = sum(value.values()) + cash
    if total <= 0:
        return []
    want_value = {a: total * w for a, w in target.items()}
    gap = {a: want_value[a] - value.get(a, 0.0) for a in target}
    if not sell:
        buys = {a: g for a, g in gap.items() if g > 0}
        need = sum(buys.values())
        scale = min(1.0, cash / need) if need > 0 else 0.0
        gap = {a: buys.get(a, 0.0) * scale for a in target}

    out = []
    for a in sorted(target):
        price = float(prices.get(a, float("nan")))
        if not math.isfinite(price) or price <= 0:
            continue
        units = int(gap[a] / price)  # truncates toward zero for both sides
        side = "BUY" if units > 0 else "SELL" if units < 0 else "HOLD"
        out.append(Order(a, side, abs(units), price, abs(units) * price,
                         value.get(a, 0.0) / total, target[a]))
    return out


def needs_rebalance(target: dict[str, float], weights_now: dict[str, float],
                    band: float) -> bool:
    return any(abs(weights_now.get(a, 0.0) - w) > band for a, w in target.items())


def build(holdings: dict[str, int] | None = None, cash: float = 0.0,
          refresh: bool = False, allocation: st.Allocation | None = None) -> dict:
    """Today's allocation plan for `holdings` (units per ETF) plus `cash`."""
    allocation = allocation or st.Allocation()
    holdings = holdings or {}
    etf = data.etf_closes(refresh=refresh)
    prices = etf.ffill().iloc[-1]
    target = dict(allocation.weights)

    result = bt.run(allocation.name, etf, allocation, costs.etfs(), start=ALLOCATION_START)
    hold = bt.run("hold", etf, st.buy_and_hold("NIFTYBEES"), costs.etfs(), start=ALLOCATION_START)
    split = "2019-01-01"

    def stats(r: pd.Series) -> dict:
        s = bt.summarize(r, data.CASH_RATE)
        s["post_tax_cagr"] = bt.buy_and_hold_after_tax(r)
        return s

    invested = {a: holdings.get(a, 0) * float(prices[a]) for a in target}
    total = sum(invested.values())
    now = {a: (v / total if total else 0.0) for a, v in invested.items()}
    rebalance = total > 0 and needs_rebalance(target, now, allocation.band)

    plan = {
        "asof": etf.index[-1].date().isoformat(),
        "strategy": allocation.name,
        "band": allocation.band,
        "target": target,
        "prices": {a: float(prices[a]) for a in target},
        "holdings": holdings,
        "weights_now": now,
        "portfolio_value": total,
        "cash": cash,
        "rebalance": rebalance,
        "orders": [asdict(o) for o in (
            orders(target, prices, holdings, cash, sell=True) if rebalance or total == 0
            else orders(target, prices, holdings, cash, sell=False) if cash > 0 else [])],
        "backtest": {
            "allocation": stats(result.returns),
            "allocation_first_half": stats(result.returns[:split]),
            "allocation_second_half": stats(result.returns[split:]),
            "hold_niftybees": stats(hold.returns),
        },
        "caveats": [
            "Past diversification benefit is not a promise: 2012-2026 was kind to "
            "gold and to the US tech index, and to anyone holding dollars against "
            "the rupee.",
            "MON100 can trade at a premium to its NAV when fund houses hit the "
            "overseas investment limit. Check the iNAV before buying; if the "
            "premium is over ~2%, buy a NASDAQ 100 fund-of-fund instead.",
            "Selling a unit held under a year is taxed at 20% (STCG); over a year, "
            "12.5% above the annual exemption. Prefer rebalancing with new money.",
        ],
    }
    return plan


# ── forward record ─────────────────────────────────────────────────────────

def save(plan: dict) -> Path:
    VAR.mkdir(parents=True, exist_ok=True)
    LATEST.write_text(json.dumps(plan, indent=1, default=_json))
    record = {k: plan[k] for k in ("asof", "strategy", "target", "prices", "holdings",
                                    "portfolio_value", "rebalance")}
    lines = BOOK.read_text().splitlines() if BOOK.exists() else []
    # One record per day; re-running the same day replaces it.
    lines = [ln for ln in lines if ln.strip() and json.loads(ln).get("asof") != plan["asof"]]
    lines.append(json.dumps(record, default=_json))
    BOOK.write_text("\n".join(lines) + "\n")
    return LATEST


def review(etf: pd.DataFrame | None = None) -> dict:
    """Price the first saved target forward against NIFTYBEES: what holding
    the allocation from the first plan would have done since."""
    if not BOOK.exists():
        return {"records": 0}
    records = [json.loads(ln) for ln in BOOK.read_text().splitlines() if ln.strip()]
    if not records:
        return {"records": 0}
    etf = etf if etf is not None else data.etf_closes()
    first = records[0]
    span = etf[etf.index > pd.Timestamp(first["asof"])].ffill()
    if span.empty:
        return {"records": len(records), "since": first["asof"], "days": 0}
    start = pd.Series(first["prices"])
    growth = sum(w * span[a].iloc[-1] / start[a] for a, w in first["target"].items())
    return {
        "records": len(records),
        "since": first["asof"],
        "days": len(span),
        "allocation_return": float(growth - 1),
        "niftybees_return": float(span["NIFTYBEES"].iloc[-1] / start.get(
            "NIFTYBEES", span["NIFTYBEES"].iloc[0]) - 1),
    }


def _json(o):
    if isinstance(o, (pd.Timestamp, date)):
        return o.isoformat()
    if hasattr(o, "item"):
        return o.item()
    raise TypeError(type(o))
