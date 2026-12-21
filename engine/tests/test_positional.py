"""The positional strategies: no look-ahead, costs charged, data repaired."""
from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from engine.positional import backtest as bt
from engine.positional import costs, data
from engine.positional import plan as pplan
from engine.positional import strategies as st


def _prices(n=600, cols=("A", "B", "C"), seed=1, drift=None) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    idx = pd.bdate_range("2015-01-01", periods=n)
    drift = drift or {c: 0.0 for c in cols}
    out = {c: 100 * np.cumprod(1 + drift[c] + rng.normal(0, 0.01, n)) for c in cols}
    return pd.DataFrame(out, index=idx)


def test_month_end_days_are_last_session_of_each_month():
    idx = pd.bdate_range("2020-01-01", "2020-03-31")
    days = bt.month_end_days(idx)
    assert [d.date().isoformat() for d in days] == ["2020-01-31", "2020-02-28", "2020-03-31"]


def test_buy_and_hold_matches_asset_return_net_of_entry_cost():
    px = _prices()
    res = bt.run("h", px, st.buy_and_hold("A"), costs.CostModel(0.0, 0.0),
                 cash_rate=0.0, warmup=20)
    fill = res.weights[0][0]
    held = res.returns[res.returns.index > fill]
    expect = px["A"].pct_change()[held.index]
    assert np.allclose(held.values, expect.values)


def test_cost_is_charged_on_the_fill_day():
    px = _prices()
    model = costs.CostModel(buy=0.01, sell=0.01)
    res = bt.run("h", px, st.buy_and_hold("A"), model, cash_rate=0.0, warmup=20)
    fill = res.weights[0][0]
    assert res.returns[fill] == pytest.approx(-0.01)
    assert res.costs == pytest.approx(0.01)


def test_decision_never_sees_the_fill_day():
    """The strategy is called on a month's last close and filled the next
    session; the history it receives must end on the decision day."""
    px = _prices()
    seen: list[pd.Timestamp] = []

    def spy(history, current):
        seen.append(history.index[-1])
        return {"A": 1.0}

    res = bt.run("spy", px, spy, costs.CostModel(0, 0), warmup=20)
    fills = [d for d, _ in res.weights]
    month_ends = set(bt.month_end_days(px.index))
    assert all(d in month_ends for d in seen)
    for decided, filled in zip(seen, fills):
        assert filled > decided


def test_future_prices_cannot_change_past_decisions():
    px = _prices(drift={"A": 0.001, "B": 0.0, "C": -0.001})
    strat = st.Rotation(lookbacks=(3,), top=1, cash_rate=0.0)
    full = bt.run("f", px, strat, costs.etfs(), warmup=100)
    cut = px.iloc[:450]
    part = bt.run("p", cut, strat, costs.etfs(), warmup=100)
    common = part.returns.index[:-25]  # leave out the last, still-pending month
    assert np.allclose(full.returns[common], part.returns[common])


def test_rotation_goes_to_cash_when_nothing_beats_the_hurdle():
    px = _prices(drift={"A": -0.002, "B": -0.002, "C": -0.002})
    strat = st.Rotation(lookbacks=(6,), top=1, cash_rate=0.065)
    assert strat(px, {}) == {}
    assert st.Rotation(lookbacks=(6,), top=1, absolute=False)(px, {}) != {}


def test_momentum_buffer_keeps_a_holding_that_slipped_a_little():
    rng = np.random.default_rng(3)
    cols = [f"S{i}" for i in range(30)]
    drift = {c: 0.002 - i * 0.0001 for i, c in enumerate(cols)}
    px = _prices(n=400, cols=cols, drift=drift)
    strat = st.Momentum(top=5, buffer=2.0, min_history=260)
    ranked = list(strat.score(px).sort_values(ascending=False).index)
    sixth = ranked[6]
    picks = strat(px, {sixth: 0.2})
    assert sixth in picks and len(picks) == 5
    strict = st.Momentum(top=5, buffer=1.0, min_history=260)(px, {sixth: 0.2})
    assert sixth not in strict


def test_trend_filter_moves_momentum_to_cash():
    cols = ["S1", "S2", "S3", "NIFTY"]
    px = _prices(n=400, cols=cols, drift={"S1": 0.001, "S2": 0.0, "S3": 0.0, "NIFTY": -0.003})
    strat = st.Momentum(top=2, trend_days=200, benchmark="NIFTY", min_history=260)
    assert strat(px, {}) == {}
    assert "NIFTY" not in st.Momentum(top=2, benchmark="NIFTY", min_history=260)(px, {})


def test_clean_repairs_a_late_split_and_a_bad_print():
    idx = pd.bdate_range("2019-12-01", periods=12)
    s = pd.Series([100, 101, 102, 10.2, 10.3, 104, 105, 150, 106, 107, 108, 109.0], index=idx)
    out = data.clean(s)
    assert out.pct_change().abs().max() < 0.05


def test_clean_rescales_history_before_an_unreversed_split():
    idx = pd.bdate_range("2020-01-01", periods=6)
    s = pd.Series([1000, 1010, 1020, 102, 103, 104.0], index=idx)
    out = data.clean(s)
    assert out.iloc[0] == pytest.approx(100)
    assert out.pct_change().abs().max() < 0.05


def test_clean_keeps_a_real_crash():
    idx = pd.bdate_range("2020-03-01", periods=5)
    s = pd.Series([100, 100, 80, 79, 78.0], index=idx)
    assert data.clean(s).iloc[2] == 80


def test_walk_forward_only_uses_prior_years():
    idx = pd.bdate_range("2010-01-01", "2016-12-31")
    good_early = pd.Series(np.where(idx.year < 2014, 0.002, -0.001), index=idx)
    good_late = pd.Series(np.where(idx.year < 2014, -0.001, 0.002), index=idx)
    res = {"early": bt.Result("early", good_early), "late": bt.Result("late", good_late)}
    _, picks = bt.walk_forward(res, train_years=3, cash_rate=0.0)
    assert dict(picks)[2013] == "early"     # trained on 2010-2012 only
    assert dict(picks)[2014] == "early"     # 2014's switch is not yet visible


def test_rebalance_orders_round_down_and_reach_target():
    prices = pd.Series({"A": 100.0, "B": 50.0})
    out = pplan.orders({"A": 0.5, "B": 0.5}, prices, {"A": 80, "B": 40}, cash=0.0)
    by = {o.symbol: o for o in out}
    # 8000 + 2000 = 10000; target 5000 each -> sell 30 A, buy 60 B
    assert by["A"].side == "SELL" and by["A"].qty == 30
    assert by["B"].side == "BUY" and by["B"].qty == 60


def test_new_cash_only_buys_and_never_overspends():
    prices = pd.Series({"A": 100.0, "B": 33.0})
    out = pplan.orders({"A": 0.5, "B": 0.5}, prices, {"A": 80, "B": 40}, cash=1_000.0, sell=False)
    assert all(o.side != "SELL" for o in out)
    assert sum(o.value for o in out) <= 1_000
    by = {o.symbol: o for o in out}
    assert by["B"].side == "BUY" and by["A"].side == "HOLD"


def test_needs_rebalance_respects_the_band():
    t = {"A": 0.5, "B": 0.5}
    assert not pplan.needs_rebalance(t, {"A": 0.54, "B": 0.46}, 0.05)
    assert pplan.needs_rebalance(t, {"A": 0.56, "B": 0.44}, 0.05)


def test_allocation_holds_inside_the_band_and_resets_outside_it():
    px = _prices(cols=("NIFTYBEES", "JUNIORBEES", "GOLDBEES", "MON100"))
    alloc = st.Allocation(band=0.05)
    inside = {"NIFTYBEES": 0.28, "JUNIORBEES": 0.24, "GOLDBEES": 0.24, "MON100": 0.24}
    assert alloc(px, inside) == inside
    outside = dict(inside, NIFTYBEES=0.31, MON100=0.21)
    assert alloc(px, outside) == {a: 0.25 for a in inside}


def test_stock_costs_include_stt_both_sides():
    m = costs.stocks(slippage=0.0)
    assert m.buy > 0.001 and m.sell > 0.001
    assert costs.etfs(slippage=0.0).round_trip < 0.0005


def test_after_tax_is_never_above_pre_tax():
    r = pd.Series([0.001] * 504, index=pd.bdate_range("2020-01-01", periods=504))
    pre = bt.summarize(r)["cagr"]
    assert bt.after_tax_cagr(r) < pre
    assert bt.buy_and_hold_after_tax(r) < pre
