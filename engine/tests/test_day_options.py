"""One-day options: session extraction, the multiplier, the verdict, the journal."""
from __future__ import annotations

import json
import math
from datetime import datetime

import pytest

from engine.backtest import day_options as do
from engine.data.base import Candle
from engine.data.timeutil import IST


def _bar(day: str, hm: str, o: float, c: float) -> Candle:
    t = datetime.strptime(f"{day} {hm}", "%Y-%m-%d %H:%M").replace(tzinfo=IST)
    return Candle(ts=int(t.timestamp() * 1000), o=o, h=max(o, c), l=min(o, c), c=c, v=0)


def test_session_uses_the_first_bar_close_and_the_previous_vix():
    bars = [_bar("2024-03-05", "09:15", 100, 101), _bar("2024-03-05", "12:00", 101, 130),
            _bar("2024-03-05", "15:25", 130, 104)]
    rows = do.sessions(bars, {"2024-03-05": 16.0})
    assert len(rows) == 1
    s = rows[0]
    assert (s.entry, s.close, s.vix) == (101, 104, 16.0)
    assert s.move == 3
    assert s.sigma == pytest.approx(101 * 0.16 / math.sqrt(252))


def test_incomplete_sessions_and_days_without_vix_are_skipped():
    bars = [_bar("2024-03-05", "09:15", 100, 101), _bar("2024-03-06", "09:15", 100, 101),
            _bar("2024-03-06", "15:25", 100, 102)]
    assert do.sessions(bars, {"2024-03-05": 15.0}) == []


def test_expiry_calendar_follows_the_rule_changes():
    assert do.is_weekly_expiry("2018-03-29")       # last Thursday, monthly era
    assert not do.is_weekly_expiry("2018-03-22")
    assert do.is_weekly_expiry("2023-06-15")       # weekly Thursday
    assert do.is_weekly_expiry("2025-09-02")       # weekly Tuesday
    assert not do.is_weekly_expiry("2025-09-04")


def test_daily_sessions_drop_opens_copied_from_the_previous_close():
    days = [("2024-01-01", 100, 101), ("2024-01-02", 101, 103), ("2024-01-03", 102, 101)]
    bars = [_bar(d, "09:15", o, c) for d, o, c in days]
    rows = do.daily_sessions(bars, {d: 15.0 for d, _, _ in days})
    assert [r.day for r in rows] == ["2024-01-01", "2024-01-03"]


def test_quantile_interpolates():
    assert do.quantile([1, 2, 3, 4, 5], 0.5) == 3
    assert do.quantile([0, 10], 0.25) == 2.5


def test_verdict_bands():
    q = {"0.5": 0.4, "0.95": 1.35}
    fair = 0.5 * 25000 * 0.12 / math.sqrt(252)     # ~94.5
    rich = do.verdict(25000, 12, 0.5, q, straddle=fair + 20)
    cheap = do.verdict(25000, 12, 0.5, q, straddle=fair - 20)
    flat = do.verdict(25000, 12, 0.5, q, straddle=fair + 3)
    none = do.verdict(25000, 12, 0.5, q)
    assert rich.call == "rich" and rich.edge_seller == pytest.approx(20 - do.STRADDLE_COST_PTS)
    assert cheap.call == "cheap"
    assert flat.call == "fair"
    assert none.call == "quote needed"
    assert rich.seller_breakeven == pytest.approx(fair + do.STRADDLE_COST_PTS)


def test_journal_replaces_same_day_and_settles(tmp_path):
    path = tmp_path / "j.jsonl"
    base = {"day": "2026-12-22", "symbol": "NIFTY", "spot": 25000, "strike": 25000,
            "vix": 12, "fair": 90.0, "call": "rich"}
    do.record({**base, "straddle": 100.0}, path)
    do.record({**base, "straddle": 110.0}, path)
    entries = [json.loads(x) for x in path.read_text().splitlines()]
    assert len(entries) == 1 and entries[0]["straddle"] == 110.0
    done = do.settle(entries, {("2026-12-22", "NIFTY"): 25040.0})
    assert done[0]["seller_pts"] == pytest.approx(110 - 40 - do.STRADDLE_COST_PTS)


def test_exported_model_matches_the_dashboard_shape():
    model = json.loads(do.EXPORT.read_text())
    for sym in ("NIFTY", "BANKNIFTY", "SENSEX"):
        m = model["indices"][sym]
        assert 0.3 < m["r"] < 1.0
        assert set(m["quantiles"]) == {f"{q:g}" for q in do.QUANTILES}
    assert model["straddle_cost_pts"] == do.STRADDLE_COST_PTS
