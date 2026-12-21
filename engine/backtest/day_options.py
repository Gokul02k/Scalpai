"""Is today's one-day straddle priced above or below the move that usually
follows?

Every intraday option trade is a bet on the size of the day's move against
the premium paid for it. A buyer needs the index to move more than the
premium; a seller needs it to move less. The archive cannot say what a
straddle cost on a past day, because there is no option history here. It can
say, very precisely, how far the index actually moved, and that turns out to
scale with India VIX almost perfectly:

    E|close - price at 09:20|  ~=  R x spot x VIX / sqrt(252)

with R near 0.52 for NIFTY, in every year from 2017 to 2026 and in every VIX
quartile. That stability is the useful finding. It gives a fair price for an
at-the-money straddle held from the open to the close, computed from two
numbers anyone can see at 09:20, before any trade.

What it does **not** give is an edge by itself. The edge, if there is one, is
the gap between that fair value and the straddle the market is quoting. So the
live side of this module compares the two and records the comparison, and
`record`/`journal` build the forward sample that decides whether the gap pays.

Directional ideas were tested on the same sessions and rejected; see
`intraday_momentum` and engine/README.md#one-day-options.
"""
from __future__ import annotations

import json
import math
import statistics
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path
from typing import Iterable, Sequence

from ..data.base import Candle
from ..data.timeutil import IST

SQRT252 = math.sqrt(252)

#: Where the GUI reads the measured multipliers from. The dashboard runs
#: without the engine, so the engine writes its numbers into the app.
EXPORT = Path(__file__).resolve().parents[2] / "app" / "lib" / "dayOptionsModel.json"
JOURNAL = Path(__file__).resolve().parents[1] / "var" / "day_options" / "journal.jsonl"

ENTRY = "09:20"    # close of the 09:15 bar: the first moment a decision is real
EXIT = "15:25"     # last bar's start; its close is the session close


@dataclass
class Session:
    day: str
    entry: float       # index at 09:20
    close: float
    vix: float         # previous session's VIX close: knowable at 09:20
    expiry: bool

    @property
    def move(self) -> float:
        return abs(self.close - self.entry)

    @property
    def sigma(self) -> float:
        """One trading day's standard deviation, as VIX implies it, in points."""
        return self.entry * self.vix / 100 / SQRT252

    @property
    def r(self) -> float:
        return self.move / self.sigma if self.sigma else float("nan")


def is_weekly_expiry(day: str) -> bool:
    """NIFTY's expiry calendar, approximately: monthly last Thursday until
    weekly options launched in Feb 2019, weekly Thursday until Aug 2025,
    weekly Tuesday since. Holiday shifts are ignored, which mislabels a few
    days a year and does not move the averages."""
    d = datetime.strptime(day, "%Y-%m-%d")
    if day < "2019-02-11":
        return d.weekday() == 3 and (d.day + 7) > _days_in_month(d)
    return d.weekday() == (3 if day < "2025-09-01" else 1)


def _days_in_month(d: datetime) -> int:
    nxt = d.replace(year=d.year + (d.month == 12), month=d.month % 12 + 1, day=1)
    return (nxt - d.replace(day=1)).days


def sessions(candles: Sequence[Candle], vix_prev: dict[str, float]) -> list[Session]:
    """One record per complete session: the 09:15 bar's close and the final
    bar's close, with the VIX close from the session before."""
    by_day: dict[str, dict[str, Candle]] = {}
    for c in candles:
        t = datetime.fromtimestamp(c.ts / 1000, tz=IST)
        by_day.setdefault(t.strftime("%Y-%m-%d"), {})[t.strftime("%H:%M")] = c
    out = []
    for day in sorted(by_day):
        bars = by_day[day]
        first, last = bars.get("09:15"), bars.get(EXIT)
        vix = vix_prev.get(day)
        if not first or not last or not vix:
            continue
        out.append(Session(day, first.c, last.c, vix, is_weekly_expiry(day)))
    return out


def daily_sessions(daily: Sequence[Candle], vix_prev: dict[str, float]) -> list[Session]:
    """The same record from daily bars (open to close), for indices whose
    5-minute archive is short. Yahoo sometimes reports an index's open as the
    previous close; those days are dropped."""
    out, prev_close = [], None
    for c in daily:
        day = datetime.fromtimestamp(c.ts / 1000, tz=IST).strftime("%Y-%m-%d")
        vix = vix_prev.get(day)
        if vix and c.o > 0 and c.o != prev_close and abs(c.c / c.o - 1) < 0.2:
            out.append(Session(day, c.o, c.c, vix, is_weekly_expiry(day)))
        prev_close = c.c
    return out


# ── the multiplier ─────────────────────────────────────────────────────────

QUANTILES = (0.5, 0.8, 0.9, 0.95, 0.99)


def quantile(xs: Sequence[float], q: float) -> float:
    s = sorted(xs)
    if not s:
        return float("nan")
    pos = q * (len(s) - 1)
    lo, hi = math.floor(pos), math.ceil(pos)
    return s[lo] + (s[hi] - s[lo]) * (pos - lo)


@dataclass
class Multiplier:
    n: int
    mean: float
    stderr: float
    quantiles: dict[str, float]
    by_year: dict[str, float]
    recent_mean: float          # last ~2 years: the number to trade on
    recent_n: int


def multiplier(rows: Sequence[Session], recent_from: str = "2024-09-01") -> Multiplier:
    rs = [s.r for s in rows if math.isfinite(s.r)]
    years: dict[str, list[float]] = {}
    for s in rows:
        years.setdefault(s.day[:4], []).append(s.r)
    recent = [s.r for s in rows if s.day >= recent_from]
    return Multiplier(
        n=len(rs),
        mean=statistics.fmean(rs),
        stderr=statistics.stdev(rs) / math.sqrt(len(rs)) if len(rs) > 1 else float("nan"),
        quantiles={f"{q:g}": quantile(rs, q) for q in QUANTILES},
        by_year={y: statistics.fmean(v) for y, v in sorted(years.items())},
        recent_mean=statistics.fmean(recent) if recent else float("nan"),
        recent_n=len(recent),
    )


# ── the live comparison ────────────────────────────────────────────────────

#: Round trip for a short (or long) ATM straddle, in index points per unit:
#: half the measured 0.60 spread on each of four fills, plus brokerage of
#: ₹20 x 4 orders over a 65-unit lot and statutory charges. A defined-risk
#: iron fly adds two more legs.
STRADDLE_COST_PTS = 3.0
IRON_FLY_COST_PTS = 5.0
#: Below this gap, in points, the call is "no edge": the multiplier's own
#: uncertainty and the day-to-day noise swamp it.
MIN_EDGE_PTS = 5.0


@dataclass
class Verdict:
    spot: float
    vix: float
    r: float
    fair: float                 # expected |move| to the close, points
    seller_breakeven: float     # straddle must be above this to sell
    buyer_breakeven: float      # and below this to buy
    ranges: dict[str, float]    # |move| not exceeded on q of days
    straddle: float | None
    edge_seller: float | None   # expected points per unit for a seller
    call: str
    reason: str


def verdict(spot: float, vix: float, r: float, quantiles: dict[str, float],
            straddle: float | None = None, cost: float = STRADDLE_COST_PTS) -> Verdict:
    sigma = spot * vix / 100 / SQRT252
    fair = r * sigma
    ranges = {q: v * sigma for q, v in quantiles.items()}
    seller_be, buyer_be = fair + cost, fair - cost
    edge = call = reason = None
    if straddle is None:
        call, reason = "quote needed", (
            f"Fair value is {fair:.0f} points. Enter today's ATM straddle to compare.")
    else:
        edge = straddle - fair - cost      # seller's expected points; buyer's is -edge - 2*cost
        buyer_edge = fair - straddle - cost
        if edge >= MIN_EDGE_PTS:
            call, reason = "rich", (
                f"Quoted {straddle:.0f} vs fair {fair:.0f}: a seller is ahead by about "
                f"{edge:.0f} points on an average day. Only with defined risk; 1 day in "
                f"20 moves more than {ranges.get('0.95', float('nan')):.0f}.")
        elif buyer_edge >= MIN_EDGE_PTS:
            call, reason = "cheap", (
                f"Quoted {straddle:.0f} vs fair {fair:.0f}: a straddle buyer is ahead by "
                f"about {buyer_edge:.0f} points on an average day, and loses on about "
                f"half of days.")
        else:
            call, reason = "fair", (
                f"Quoted {straddle:.0f} vs fair {fair:.0f}: inside the cost and noise "
                f"band. No edge either side; stand aside.")
    return Verdict(spot, vix, r, fair, seller_be, buyer_be, ranges, straddle, edge, call, reason)


# ── forward journal ────────────────────────────────────────────────────────

def record(entry: dict, path: Path = JOURNAL) -> Path:
    """Append one day's quote; a second record for the same day and symbol
    replaces the first."""
    path.parent.mkdir(parents=True, exist_ok=True)
    key = (entry["day"], entry["symbol"])
    lines = path.read_text().splitlines() if path.exists() else []
    lines = [ln for ln in lines if ln.strip()
             and (json.loads(ln)["day"], json.loads(ln)["symbol"]) != key]
    lines.append(json.dumps(entry))
    path.write_text("\n".join(lines) + "\n")
    return path


def settle(entries: Iterable[dict], closes: dict[tuple[str, str], float]) -> list[dict]:
    """Attach each day's close and what a seller of the quoted straddle made,
    per unit, after costs. `closes` maps (day, symbol) to the session close."""
    out = []
    for e in entries:
        close = closes.get((e["day"], e["symbol"]))
        if close is None or e.get("straddle") is None:
            continue
        strike = e.get("strike") or e["spot"]
        seller = e["straddle"] - abs(close - strike) - STRADDLE_COST_PTS
        out.append({**e, "close": close, "seller_pts": seller,
                    "predicted_pts": e["straddle"] - e["fair"] - STRADDLE_COST_PTS})
    return out


# ── rejected: intraday momentum ────────────────────────────────────────────

def intraday_momentum(candles: Sequence[Candle]) -> dict:
    """Does the move from 10:00 to 15:00 predict 15:00 to the close?

    The published version (Gao, Han, Li and Zhou, 2018) uses the first half
    hour; both are tested. Reported in index points per trade before costs,
    because if it cannot clear an option's round trip gross, nothing else
    matters.
    """
    by_day: dict[str, dict[str, float]] = {}
    for c in candles:
        t = datetime.fromtimestamp(c.ts / 1000, tz=IST)
        by_day.setdefault(t.strftime("%Y-%m-%d"), {})[t.strftime("%H:%M")] = c.c
    days = sorted(by_day)
    first, mid = [], []
    prev_close = None
    for day in days:
        b = by_day[day]
        need = ("09:55", "14:55", EXIT)
        if prev_close and all(k in b for k in need):
            last = b[EXIT] - b["14:55"]
            first.append(math.copysign(1, b["09:55"] - prev_close) * last)
            mid.append(math.copysign(1, b["14:55"] - b["09:55"]) * last)
        prev_close = b.get(EXIT, prev_close)

    def stat(xs: list[float]) -> dict:
        m = statistics.fmean(xs)
        se = statistics.stdev(xs) / math.sqrt(len(xs))
        return {"n": len(xs), "mean_pts": m, "t": m / se,
                "hit": sum(x > 0 for x in xs) / len(xs)}

    return {"open_to_10": stat(first), "10_to_15": stat(mid)}


def export(model: dict, path: Path = EXPORT) -> Path:
    path.write_text(json.dumps(model, indent=1) + "\n")
    return path


def model_from(results: dict[str, Multiplier], measured: str) -> dict:
    """The JSON the dashboard reads: recent multiplier and quantiles per index."""
    return {
        "measured": measured,
        "entry": ENTRY,
        "straddle_cost_pts": STRADDLE_COST_PTS,
        "iron_fly_cost_pts": IRON_FLY_COST_PTS,
        "min_edge_pts": MIN_EDGE_PTS,
        "indices": {
            sym: {"r": round(m.recent_mean, 4), "r_all": round(m.mean, 4), "n": m.n,
                  "quantiles": {k: round(v, 4) for k, v in m.quantiles.items()}}
            for sym, m in results.items()
        },
    }


def as_dict(v) -> dict:
    return asdict(v)
