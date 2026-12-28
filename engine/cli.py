"""Engine CLI.

    python -m engine.cli probe                     # which providers work today
    python -m engine.cli sync                      # pull + archive the default set
    python -m engine.cli sync --symbol NIFTY --interval 5m
    python -m engine.cli inventory                 # what history is banked
    python -m engine.cli status                    # market open/closed
"""
from __future__ import annotations

import argparse
import logging
import sys

from .config import load_env
from .data import CandleStore, available_sources, get_source, market_status, now_ist
from .data.base import DataSourceError
from .core.contracts import NIFTY_LOT_SIZE
from .data.timeutil import HolidayCalendarMissing

# Replays measure gross in index points, and `summarize` refuses a cost model in
# rupees rather than subtract one unit from the other. The rupee models
# (option_buy, equity_*) used to be offered here anyway, so the README's own
# `--costs option_buy` example crashed after the whole replay had run. Option
# economics are priced by `option-pnl` instead.
REPLAY_COSTS = ["index_points"]
REPLAY_COSTS_HELP = "index_points only; price options with `option-pnl`"


def _mlset_path(symbol: str, interval: str, variant: str = "prod"):
    """Where a collected training set is cached.

    One name per (series, collection settings). `ml` used to write the
    production cache whatever flags it ran with, so `train --cached` could fit
    the live filter on a variant's signals; and `option-pnl` and `regime` read
    a pre-production name nothing writes any more, pricing a stale v1 set.
    """
    from pathlib import Path

    return Path(__file__).parent / "var" / f"mlset_{symbol}_{interval}_{variant}.json"


def _ml_variant(args) -> str:
    """`prod` for the settings `train` collects under, else a readable tag."""
    parts = []
    if args.no_opening_range:
        parts.append("noor")
    if args.min_confidence != 80:
        parts.append(f"c{args.min_confidence}")
    if args.min_pass_points != 50:
        parts.append(f"p{args.min_pass_points:g}")
    if args.step != 1:
        parts.append(f"s{args.step}")
    if args.mode != "scalp":
        parts.append(args.mode)
    if args.with_smc:
        parts.append("smc")
    return "-".join(parts) or "prod"

# Symbols archived by a bare `sync`. The 5m series is the scalp signal's input;
# the daily series is for the equity swing track and for long-horizon context.
#
# The fourth field caps the backfill. It exists for the 1-minute series, which
# the chart wants and no research does: a full backfill to the 2017 intraday
# epoch is roughly 850,000 rows fetched 100 days at a time, to draw a timeframe
# nobody looks at further back than a few sessions.
DEFAULT_SYNC: list[tuple[str, str, str, int | None]] = [
    ("NIFTY", "INDEX", "1m", 10),
    ("NIFTY", "INDEX", "5m", None),
    ("NIFTY", "INDEX", "15m", None),
    ("NIFTY", "INDEX", "1h", None),
    ("NIFTY", "INDEX", "1d", None),
    ("SENSEX", "INDEX", "1m", 10),
    ("SENSEX", "INDEX", "5m", None),
    ("SENSEX", "INDEX", "15m", None),
    ("SENSEX", "INDEX", "1h", None),
    ("SENSEX", "INDEX", "1d", None),
    ("BANKNIFTY", "INDEX", "5m", None),
    ("BANKNIFTY", "INDEX", "1d", None),
]


def cmd_probe(args) -> int:
    """Exit 0 when the provider answers at all.

    A source counts as working when any probed series comes back. Requiring
    all three made one empty series (an equity on a holiday, say) report a
    valid Fyers token as "missing or expired", and the morning script then
    sent you to re-authenticate for nothing.
    """
    from datetime import timedelta

    names = (args.source,) if args.source else available_sources()
    any_working = False

    for name in names:
        print(f"\n=== {name} ===")
        try:
            src = get_source(name)
        except DataSourceError as e:
            print(f"  unavailable: {e}")
            continue

        end = now_ist()
        answered = 0
        for symbol, segment, interval in [
            ("NIFTY", "INDEX", "5m"),
            ("NIFTY", "INDEX", "1d"),
            ("RELIANCE", "EQUITY", "1d"),
        ]:
            try:
                bars = src.candles(symbol, interval, end - timedelta(days=30), end, segment)
                if bars:
                    answered += 1
                    print(
                        f"  OK   {symbol:10} {segment:7} {interval:4} "
                        f"{len(bars):5} bars  last={bars[-1].c:.2f} @ {bars[-1].dt:%Y-%m-%d %H:%M}"
                    )
                else:
                    print(f"  EMPTY {symbol:10} {segment:7} {interval:4}")
            except Exception as e:
                print(f"  FAIL {symbol:10} {segment:7} {interval:4}  {type(e).__name__}: {e}")
        if answered:
            any_working = True

    # One provider (or, probing all, at least one of them) answering is enough.
    return 0 if any_working else 1


def cmd_sync(args) -> int:
    src = get_source(args.source)
    store = CandleStore()

    if args.symbol:
        targets = [(args.symbol, args.segment, args.interval, args.days)]
    else:
        # An explicit --days overrides the per-series cap; otherwise each series
        # keeps the depth it was listed with.
        targets = [(s, seg, i, args.days or cap) for s, seg, i, cap in DEFAULT_SYNC]

    total_new = 0
    for symbol, segment, interval, days in targets:
        try:
            res = store.sync(src, symbol, interval, segment, days=days)
        except Exception as e:
            print(f"FAIL {symbol:10} {interval:4}  {type(e).__name__}: {e}")
            continue
        total_new += res["new"]
        print(
            f"{symbol:10} {interval:4} fetched={res['fetched']:6} new={res['new']:6} "
            f"banked={res['count']:7}  {res['first'][:10] if res['first'] else '-'} "
            f".. {res['last'][:10] if res['last'] else '-'}"
        )
    print(f"\n{total_new} new bars archived.")
    return 0


def cmd_inventory(args) -> int:
    rows = CandleStore().inventory()
    if not rows:
        print("Store is empty. Run: python -m engine.cli sync")
        return 0
    print(f"{'symbol':12} {'seg':8} {'tf':5} {'bars':>8}  {'from':10} .. {'to':10}")
    print("-" * 62)
    for r in rows:
        print(
            f"{r['symbol']:12} {r['segment']:8} {r['interval']:5} "
            f"{r['count']:8}  {r['first']} .. {r['last']}"
        )
    return 0


def cmd_backtest(args) -> int:
    from .backtest import BacktestConfig, get_cost_model, run_backtest

    store = CandleStore()
    candles = store.read(args.symbol, args.segment, args.interval)
    if len(candles) < 200:
        print(
            f"Only {len(candles)} bars archived for {args.symbol} {args.interval}. "
            f"Run: python -m engine.cli sync --symbol {args.symbol} --interval {args.interval}"
        )
        return 1

    config = BacktestConfig(
        symbol=args.symbol,
        interval=args.interval,
        instrument=args.symbol,
        mode=args.mode,
        window=args.window,
        min_confidence=args.min_confidence,
        min_pass_points=args.min_pass_points,
        step=args.step,
        eval_window_ms=int(args.eval_hours * 3600 * 1000),
    )
    if args.profit_pct is not None:
        config.settings["profitPct"] = args.profit_pct
    if args.sl_pct is not None:
        config.settings["slPct"] = args.sl_pct

    result = run_backtest(candles, config, get_cost_model(args.costs))

    print()
    for line in result.summary_lines():
        print("  " + line)
    print()

    if args.show and result.logs:
        print(f"  {'date':12} {'time':11} {'act':4} {'conf':>4} "
              f"{'entry':>9} {'target':>9} {'stop':>9} {'outcome':8} {'pts':>7}")
        print("  " + "-" * 84)
        for e in result.logs[: args.show]:
            o = e.get("outcome") or {}
            pts = ""
            if o.get("resolvedPrice") is not None and e.get("entry") is not None:
                d = 1 if e["action"] == "BUY" else -1
                pts = f"{(o['resolvedPrice'] - e['entry']) * d:+.1f}"
            print(
                f"  {e['date']:12} {e['time']:11} {e['action']:4} {e['confidence']:4} "
                f"{e.get('entry') or 0:9.2f} {e.get('target') or 0:9.2f} "
                f"{e.get('stopLoss') or 0:9.2f} "
                f"{slog_label(o.get('status')):8} {pts:>7}"
            )
        print()

    stats = result.stats
    if stats["resolved"] and stats["expectancyNetPts"] <= 0:
        print("  Negative expectancy after costs. Automating this loses money faster.")
    return 0


def cmd_smc(args) -> int:
    """Replay the smart-money setup: sweep, break of structure, order block."""
    from .backtest import SmcParams, get_cost_model, run_smc_backtest

    candles = _load_candles(args.symbol, args.segment, args.interval)
    if candles is None:
        return 1

    params = SmcParams(
        swing_span=args.swing_span,
        min_sweep_pts=args.min_sweep,
        stop_buffer_pts=args.stop_buffer,
        max_risk_pts=args.max_risk,
        min_rr=args.min_rr,
        max_trades_per_session=args.max_trades,
        sides=args.sides,
        require_fvg=args.require_fvg,
    )

    if args.grid:
        return _smc_grid(candles, params, args)

    print(f"\n  replaying {len(candles)} bars of {args.symbol} {args.interval}…")
    result = run_smc_backtest(candles, params, get_cost_model(args.costs))

    print()
    for line in result.summary_lines():
        print("  " + line)
    if not result.trades:
        print()
        return 0

    print("\n  is that real?")
    for line in result.stress_lines():
        print("  " + line)
    print()
    for line in result.year_lines():
        print(line)

    if args.show:
        print(f"\n  {'date':12}{'dir':6}{'pool':21}{'brk':6}{'entry':>9}{'stop':>9}"
              f"{'target':>9}  {'in':5} {'out':5} {'status':10}{'pts':>8}{'R':>7}")
        print("  " + "-" * 116)
        for t in result.trades[-args.show:]:
            print(
                f"  {t.date:12}{t.direction:6}{t.pool:21}{t.break_kind:6}"
                f"{t.entry:9.1f}{t.stop:9.1f}{t.target:9.1f}  "
                f"{t.entry_time:5} {t.exit_time:5} {t.status:10}"
                f"{t.gross_pts:+8.1f}{t.r_multiple:+7.2f}"
            )

    print()
    net = result.stats["expectancyNetPts"]
    if net <= 0:
        print("  Negative expectancy after costs. The setup reads well on a chart")
        print("  that has already finished printing; forward, it does not pay.")
    elif result.stats["netWithoutBestThree"] <= 0:
        print("  Positive only because of its best three trades. That is a sample,")
        print("  not an edge.")
    else:
        print(f"  Positive at {net:+.2f} pts/trade after costs. Before trusting it:")
        print("    - fills here are a touch of the limit, which is generous")
        print("    - check it holds year by year above, not just in aggregate")
        print("    - re-price it as an option, where the real cost lives:")
        print("      python -m engine.cli option-pnl")
    print()
    return 0


def cmd_vwap_cross(args) -> int:
    """Replay the EMA-9 / VWAP cross that buys a call or a put on the cross."""
    from .backtest import VwapCrossParams, get_cost_model, run_vwap_cross_backtest
    from .backtest.vwap_cross import stop_points

    candles = _load_candles(args.symbol, args.segment, args.interval)
    if candles is None:
        return 1

    stop = args.stop_pts if args.stop_pts else stop_points(args.rupee_stop, delta=args.delta)
    params = VwapCrossParams(
        ema_period=args.ema,
        stop_pts=stop,
        sr_lookback=args.sr_lookback,
        min_rr=args.min_rr,
        sides=args.sides,
    )

    if args.grid:
        return _vwap_cross_grid(candles, params, args)

    if not args.stop_pts:
        print(f"\n  ₹{args.rupee_stop:.0f} on one lot of {NIFTY_LOT_SIZE} at delta {args.delta} "
              f"= {stop:.1f} index points")
    print(f"  replaying {len(candles)} bars of {args.symbol} {args.interval}…")
    result = run_vwap_cross_backtest(candles, params, get_cost_model(args.costs))

    print()
    for line in result.summary_lines():
        print("  " + line)

    if result.sessions_without_volume:
        total = result.sessions + result.sessions_without_volume
        print(f"\n  {result.sessions_without_volume} of {total} sessions carry no "
              f"volume on this feed, and VWAP")
        print("  cannot be computed without it. They are skipped rather than filled")
        print("  in from the close, which would silently turn this into 'EMA crosses")
        print(f"  price'. The result below rests on {result.sessions} sessions, not "
              f"{total}.")

    if not result.trades:
        print()
        return 0

    print("\n  is that real?")
    for line in result.stress_lines():
        print("  " + line)
    print()
    for line in result.year_lines():
        print(line)

    if args.show:
        print(f"\n  {'date':12}{'dir':7}{'entry':>9}{'stop':>9}{'target':>9}"
              f"  {'in':5} {'out':5} {'status':11}{'pts':>8}{'R':>7}")
        print("  " + "-" * 90)
        for t in result.trades[-args.show:]:
            print(
                f"  {t.date:12}{t.direction:7}{t.entry:9.1f}{t.stop:9.1f}"
                f"{t.target:9.1f}  {t.entry_time:5} {t.exit_time:5} "
                f"{t.status:11}{t.gross_pts:+8.1f}{t.r_multiple:+7.2f}"
            )

    print()
    refused = result.counts["skipped_rr"]
    crosses = result.counts["crosses"] or 1
    if refused:
        print(f"  The reward:risk gate refused {refused} of {crosses} crosses "
              f"({refused / crosses * 100:.0f}%). A {params.stop_pts:.1f}-point stop")
        print("  against a target at the nearest level is often under 1:1; that is a")
        print("  property of the rules, not of the market.")
    net = result.stats["expectancyNetPts"]
    if net <= 0:
        print(f"\n  Negative expectancy at {net:+.2f} pts/trade after costs. The cross")
        print("  marks the move it has already made, and the nearest level is too")
        print("  close to pay for a stop this wide.")
    elif result.stats["netWithoutBestThree"] <= 0:
        print("\n  Positive only because of its best three trades. That is a sample,")
        print("  not an edge.")
    else:
        print(f"\n  Positive at {net:+.2f} pts/trade after costs. Before trusting it:")
        print("    - the stop is a rupee figure read through an assumed delta;")
        print("      check `--grid` holds across 0.40 and 0.60")
        print("    - gross ignores theta, which a premium buyer pays:")
        print("      python -m engine.cli option-pnl")
    print()
    return 0


def _vwap_cross_grid(candles, params, args) -> int:
    """Vary the assumption behind the stop, and the gate that does the work."""
    from .backtest.vwap_cross import GridRow, default_grid, run_grid
    from .core.indicators import candles_to_dicts

    variants = default_grid(params)
    print(f"\n  {len(candles)} bars, {len(variants)} variants across {args.jobs} cores\n")
    rows = run_grid(candles_to_dicts(candles), variants, args.costs, args.jobs)

    print(GridRow.header())
    print("  " + "-" * 94)
    for row in rows:
        print(row.line())
    print()
    winners = [r for r in rows if r.trades and r.stats["expectancyNetPts"] > 0]
    if not winners:
        print("  No variant pays after costs. The setup is not a parameter away from")
        print("  working.")
        print()
        return 0

    # A variant that is positive in aggregate but negative without its best
    # three trades has not found an edge, it has found three trades. Saying so
    # here rather than leaving it in a column is the difference between a
    # result and a result someone will quote.
    fragile = [r for r in winners if r.stats["netWithoutBestThree"] <= 0]
    print(f"  {len(winners)} of {len(rows)} variants positive after costs.")
    if fragile:
        print(f"  {len(fragile)} of those turn negative without their best three "
              f"trades:")
        for r in fragile:
            print(f"    {r.name:24}{r.trades:>5} trades"
                  f"{r.stats['expectancyNetPts']:>+9.2f} net"
                  f"{r.stats['netWithoutBestThree']:>+9.2f} ex-best-3")
        print("  On that sample size that is three trades, not an edge.")
    solid = [r for r in winners if r not in fragile]
    if solid:
        print("  Surviving that check:", ", ".join(r.name for r in solid))
        print("  Check they hold year by year before reading it as an edge.")
    print()
    return 0


def _check_smc_columns(samples) -> None:
    """A cache collected without the columns cannot be scored with them."""
    from .ml.smc_features import SMC_FEATURE_NAMES

    if samples and SMC_FEATURE_NAMES[0] not in (samples[0].features or {}):
        print("  this cached dataset was collected without the smart-money columns,")
        print("  so they would read as zeros. Re-run without --cached.")


def _smc_grid(candles, params, args) -> int:
    """Run the setup's degrees of freedom, to separate it from its parameters."""
    from .backtest.smc_replay import GridRow, default_grid, run_grid
    from .core.indicators import candles_to_dicts

    variants = default_grid(params)
    print(f"\n  {len(candles)} bars, {len(variants)} variants across {args.jobs} cores\n")
    rows = run_grid(candles_to_dicts(candles), variants, args.costs, args.jobs)

    print(GridRow.header())
    print("  " + "-" * 80)
    for row in rows:
        print(row.line())

    winners = [r for r in rows if r.trades and r.stats["expectancyNetPts"] > 0]
    print()
    if not winners:
        print("  No variant is positive after costs. The result belongs to the setup,")
        print("  not to a parameter choice.")
    else:
        print(f"  {len(winners)} of {len(rows)} variants are positive. Thirteen tries at")
        print("  a coin gets one or two heads in a row, so a cell that clears zero here")
        print("  has not earned anything — check it holds year by year and out of")
        print("  sample before treating it as a finding.")
    print()
    return 0


def _load_candles(symbol: str, segment: str, interval: str):
    store = CandleStore()
    candles = store.read(symbol, segment, interval)
    if len(candles) < 200:
        print(
            f"Only {len(candles)} bars archived for {symbol} {interval}. "
            f"Run: python -m engine.cli sync --symbol {symbol} --interval {interval}"
        )
        return None
    return candles


def cmd_ab(args) -> int:
    """Measure strategy variants against v1 over identical bars."""
    from .backtest import BacktestConfig, Variant, format_comparison, get_cost_model, run_variants
    from .core.suggestion import StrategyFlags

    candles = _load_candles(args.symbol, args.segment, args.interval)
    if candles is None:
        return 1

    def cfg(**kw) -> BacktestConfig:
        c = BacktestConfig(
            symbol=args.symbol,
            interval=args.interval,
            instrument=args.symbol,
            mode=args.mode,
            min_confidence=args.min_confidence,
            min_pass_points=args.min_pass_points,
            step=args.step,
        )
        for k, v in kw.items():
            setattr(c, k, v)
        return c

    variants = [
        Variant("v1", cfg()),
        Variant("no-opening-range", cfg(flags=StrategyFlags(use_opening_range=False))),
    ]

    print(f"\n  {len(candles)} bars, {args.symbol} {args.interval}\n")
    results = run_variants(candles, variants, get_cost_model(args.costs))
    for line in format_comparison(results):
        print(line)
    print()
    return 0


def cmd_strategies(args) -> int:
    """Replay each strategy in the split on its own, against the blended vote."""
    from dataclasses import replace

    from .backtest import BacktestConfig
    from .backtest.sweep import VariantSpec, format_rows, run_sweep
    from .core.strategies import STRATEGIES
    from .core.suggestion import PRODUCTION_FLAGS

    candles = _load_candles(args.symbol, args.segment, args.interval)
    if candles is None:
        return 1

    base = BacktestConfig(
        symbol=args.symbol, interval=args.interval, instrument=args.symbol,
        mode=args.mode, min_confidence=args.min_confidence,
        min_pass_points=args.min_pass_points, step=args.step, count_expired=True,
    )

    # Against production flags rather than v1's, because the stop floor is the
    # difference between a strategy that fires and one that cannot: v1's 0.2%
    # admits so little on a quiet day that a four-factor subset would report on
    # almost no trades and the comparison would be about the floor, not the split.
    flags = PRODUCTION_FLAGS
    specs = [VariantSpec("blended (all factors)", flags)]
    specs += [
        VariantSpec(meta["name"], replace(flags, strategy=meta["key"]))
        for meta in STRATEGIES
    ]

    print(f"\n  {len(candles)} bars, {len(specs)} replays across {args.jobs} cores")
    print(f"  confidence >= {args.min_confidence}, "
          f"stop floor {'volatility' if flags.min_stop_pct == 0 else 'v1 0.2%'}\n")

    results = run_sweep(candles, specs, base, args.costs, args.jobs)
    for line in format_rows([(r.name, r.stats) for r in results],
                            baseline="blended (all factors)"):
        print(line)

    thin = [r.name for r in results if r.stats.get("resolved", 0) < args.min_trades]
    if thin:
        print(f"\n  Too few trades to read as a result (<{args.min_trades}): "
              f"{', '.join(thin)}.")
        print("  A subset that rarely clears the confidence threshold has not been")
        print("  measured, it has been starved -- its row is noise, not evidence.")

    print("\n  Same bars, grading and cost model throughout; the only difference is")
    print("  which factors were allowed to vote.")
    print()
    print("  The trade counts are not comparable. Confidence is 42 + agreement*35")
    print("  + |margin|*4 with agreement = |margin|/total, so a two-factor subset")
    print(f"  clears {args.min_confidence} whenever both factors agree, while the blend needs")
    print("  eight to line up. A subset firing 5x more often is that arithmetic,")
    print("  not a wider edge -- compare gross per trade and profit factor, which")
    print("  are per-trade, and treat total and maxDD as scale-dependent.")
    print()
    print("  And a subset losing on its own does not mean the blend is better")
    print("  without it: the opening-range factor is gross-negative alone and")
    print("  removing it from the blend still costs 0.49 net points a trade,")
    print("  because voting HOLD inside the range damps confidence on setups")
    print("  that have not picked a side. See engine/README.md.\n")
    return 0


def cmd_costs(args) -> int:
    """Measure the real round-trip cost from a live option chain."""
    from .backtest.calibrate import (
        StrikeCost, measure_chain, summarize, theta_for_hold, tradeable,
    )
    from .backtest.costs import OptionBuyCost
    from .data import get_source

    try:
        chain = get_source("fyers").option_chain(args.symbol, strike_count=args.strikes)
    except Exception as e:
        print(f"Cannot fetch chain: {e}")
        print("Fyers token expires daily. Refresh: python -m engine.cli fyers-auth")
        return 1

    rows, meta = measure_chain(chain, OptionBuyCost(lot_size=args.lot_size))
    if not rows:
        print("Chain returned no usable quotes.")
        return 1

    status = market_status()
    print(f"\n  {args.symbol}  spot {meta['spot']:.2f}  "
          f"forward {meta['future']:.2f} (parity)  "
          f"expiry {meta['expiry_date']} ({meta['days_to_expiry']:.1f}d)  "
          f"VIX {meta['vix']:.2f}  lot {meta['lot_size']}")
    drift = meta["future"] - meta["reported_future"]
    if abs(drift) > 5:
        print(f"  chain reports fp={meta['reported_future']:.2f}, {drift:+.1f} from the "
              f"parity forward — using parity, fp is a different contract")
    if not status.get("open"):
        print("\n  MARKET CLOSED — these are closing quotes. Spreads at the close are")
        print("  usually wider than during active trading, so read this as an upper")
        print("  bound and re-run between 09:15 and 15:30 before acting on it.")
    print()

    print(StrikeCost.header())
    print("  " + "-" * 112)
    for r in rows:
        print(r.line())

    near = tradeable(rows)
    print(f"\n  tradeable strikes (delta 0.35-0.70, with volume), {len(near)} of them:")
    stats = summarize(near) or summarize(rows)
    if not stats:
        print("  no strike had a solvable delta")
        return 1

    print(f"    median spread          {stats['median_spread_pts']:.2f} premium pts")
    print(f"    median statutory       {stats['median_charges_pts']:.2f} premium pts")
    print(f"    median delta           {stats['median_delta']:.2f}")
    print(f"    MEDIAN INDEX-PT COST   {stats['median_index_pts']:.2f} pts per round trip")
    print(f"    best / worst strike    {stats['best_index_pts']:.2f} / "
          f"{stats['worst_index_pts']:.2f}")

    friction = stats["median_index_pts"]
    theta = theta_for_hold(near, meta["future"], meta["days_to_expiry"] / 365, args.hold_hours)

    print(f"\n  spread + charges       {friction:.2f} index pts")
    if theta:
        print(f"    theta over {args.hold_hours:.1f}h      {theta.index_pts:.2f} index pts  "
              f"({theta.theta_per_day:.1f} premium pts/day at delta {theta.delta:.2f})")
        total = friction + theta.index_pts
        print(f"  TOTAL ROUND TRIP       {total:.2f} index pts")
    else:
        total = friction
        print("  (theta not priced — no strike had a solvable vol)")

    print(f"\n  The backtest assumes 6.00. Measured: {total:.2f}.")
    if total > 6.0:
        print(f"  Understated by {total - 6.0:.2f} pts/trade.")
    else:
        print(f"  Conservative by {6.0 - total:.2f} pts/trade.")
    print(f"    python -m engine.cli ml --cached --cost-pts {total:.2f}")

    print("\n  Not included: slippage beyond the touch on market orders, book depth")
    print("  past one lot, and spread widening in fast conditions. VIX is "
          f"{meta['vix']:.1f} here,")
    print("  which is a calm regime — measure again when it is 20+.")
    print()
    return 0


def cmd_option_pnl(args) -> int:
    """Re-price the strategy's trades as options rather than index points."""

    from .backtest.option_pnl import OptionMarket, repriced
    from .ml.model import load_dataset

    cache = _mlset_path(args.symbol, args.interval)
    if not cache.exists():
        print(f"No dataset at {cache.name}. Run: python -m engine.cli ml")
        return 1

    samples, _ = load_dataset(cache)
    if args.resolved_only:
        samples = [s for s in samples if s.status in ("target", "stop")]
    market = OptionMarket(
        days_to_expiry=args.days_to_expiry,
        iv=args.iv / 100,
        spread_pts=args.spread,
        lot_size=args.lot_size,
        strike_offset=args.strike_offset,
    )

    n_expired = sum(1 for s in samples if s.status == "expired")
    print(f"\n  {len(samples)} trades re-priced as long options"
          + (f" ({n_expired} expired, held to the window and closed out)"
             if n_expired else ""))
    print(f"  {market.days_to_expiry:.1f}d to expiry, IV {args.iv:.1f}%, "
          f"spread {market.spread_pts:.2f} premium pts, "
          f"strike {market.strike_offset:+.0f} from spot\n")

    result = repriced(samples, market)
    if result is None:
        print("  Could not price any trade.")
        return 1

    for line in result.lines():
        print(line)

    if args.sweep:
        print("\n  sensitivity — net index pts/trade:\n")
        ivs = [8.0, 10.0, 14.0, 18.0, 25.0]
        spreads = [0.30, 0.60, 1.20, 2.00]
        print("    " + "IV%".ljust(8) + "".join(f"sprd {s:<7.2f}" for s in spreads))
        for iv in ivs:
            cells = []
            for sp in spreads:
                r = repriced(samples, OptionMarket(
                    days_to_expiry=args.days_to_expiry, iv=iv / 100, spread_pts=sp,
                    lot_size=args.lot_size, strike_offset=args.strike_offset,
                ))
                cells.append(f"{r.option_net_per_trade:+11.2f}" if r else f"{'-':>11}")
            print(f"    {iv:<8.0f}" + "".join(cells))
        print("\n  Higher IV cuts both ways: it raises the premium paid and the theta")
        print("  bled, but the same move earns less because delta is spread wider.")

    print()
    if result.option_net_per_trade > 0:
        print("  Survives as an option.")
    else:
        print("  Does not survive as an option. The index-point edge is consumed by")
        print("  the cost of the instrument used to capture it.")
    print()
    return 0


def cmd_regime(args) -> int:
    """Slice results by volatility regime, pricing each trade at its own VIX."""

    from .backtest.option_pnl import OptionMarket, price_all
    from .backtest.regime import load_vix, split_by_regime
    from .ml.model import load_dataset

    cache = _mlset_path(args.symbol, args.interval)
    if not cache.exists():
        print(f"No dataset at {cache.name}. Run: python -m engine.cli ml")
        return 1

    samples, _ = load_dataset(cache)
    vix = load_vix()
    if not len(vix):
        print("No VIX history archived. Run:")
        print("  python -m engine.cli sync --source fyers --symbol INDIAVIX "
              "--interval 1d --days 4000")
        return 1

    lo, hi = vix.span
    print(f"\n  {len(vix)} daily VIX bars, {lo} .. {hi}")
    print(f"  {len(samples)} trades, priced at the VIX prevailing on each date")
    print("  (previous close — the day's own close is not knowable intraday)\n")

    market = OptionMarket(
        days_to_expiry=args.days_to_expiry, spread_pts=args.spread, lot_size=args.lot_size
    )
    scale = args.iv_scale
    if scale != 1.0:
        print(f"  weekly IV taken as {scale:.2f} x VIX "
              f"(measured 9.7% against VIX 11.4 on a live chain)\n")
    rows = price_all(
        samples, market,
        iv_for=lambda s: (v * scale / 100 if (v := vix.vix_at(s.ts_ms)) else None),
    )
    priced = [s for s, _, _ in rows]
    nets = [r.net_index_pts for _, r, _ in rows]

    stats, unmatched = split_by_regime(priced, vix, option_net=nets)
    print(f"  {'regime':12} {'trades':>6} {'share':>6}  {'win':>9}   "
          f"{'index pts':>13}   {'option pts':>15}")
    print("  " + "-" * 76)
    for s in stats:
        if s.trades:
            print(s.line())
    if unmatched:
        print(f"\n  {unmatched} trades had no VIX reading and were skipped")

    import statistics as st

    below = [n for (s, _, _), n in zip(rows, nets) if (v := vix.vix_at(s.ts_ms)) and v <= args.gate]
    above = [n for (s, _, _), n in zip(rows, nets) if (v := vix.vix_at(s.ts_ms)) and v > args.gate]
    print(f"\n  gate at VIX {args.gate:.0f}:")
    if below:
        print(f"    below   {len(below):5d} trades   net {st.mean(below):+7.2f} pts/trade   "
              f"total {sum(below):+9.0f}")
    if above:
        print(f"    above   {len(above):5d} trades   net {st.mean(above):+7.2f} pts/trade   "
              f"total {sum(above):+9.0f}")
    if below and above:
        kept = len(below) / (len(below) + len(above)) * 100
        print(f"    gating keeps {kept:.0f}% of trades and avoids "
              f"{sum(above):+.0f} pts")
        if st.mean(above) > 0:
            print("\n  The high-vol side is also positive, so the gate is not obviously")
            print("  needed. Prefer fewer moving parts unless it earns its place.")

    if args.with_filter:
        _gate_and_filter(rows, nets, vix, args, st)
    print()
    return 0


def _gate_and_filter(rows, nets, vix, args, st) -> None:
    """Do the VIX gate and the learned filter stack, or overlap?"""
    from .ml.model import out_of_sample_indices, walk_forward_selection

    resolved = [(i, s) for i, (s, _, _) in enumerate(rows)
                if s.status in ("target", "stop")]
    trainable = [s for _, s in resolved]
    if len(trainable) < 500:
        print("\n  Too few resolved trades to fit the filter.")
        return

    print(f"\n  stacking the filter on the gate ({len(trainable)} resolved trades,"
          f" {args.seeds} seeds):")

    kept = walk_forward_selection(trainable, keep_frac=args.keep, seeds=range(args.seeds))
    scored = out_of_sample_indices(trainable)

    # Map positions in `trainable` back to positions in `rows`.
    row_of = {j: i for j, (i, _) in enumerate(resolved)}

    def net_of(js) -> list[float]:
        return [nets[row_of[j]] for j in js]

    def calm(j) -> bool:
        v = vix.vix_at(trainable[j].ts_ms)
        return v is not None and v < args.gate

    groups = {
        "no filter, no gate": [j for j in scored],
        "gate only": [j for j in scored if calm(j)],
        "filter only": [j for j in scored if j in kept],
        "filter + gate": [j for j in scored if j in kept and calm(j)],
    }

    print(f"    {'':22}{'trades':>7}{'net/trade':>12}{'total':>10}")
    for label, js in groups.items():
        vals = net_of(js)
        if not vals:
            print(f"    {label:22}{0:>7}{'-':>12}{'-':>10}")
            continue
        print(f"    {label:22}{len(vals):>7}{st.mean(vals):>+12.2f}{sum(vals):>+10.0f}")

    both, gate_only = net_of(groups["filter + gate"]), net_of(groups["gate only"])
    if both and gate_only and st.mean(both) <= st.mean(gate_only):
        print("\n    The filter adds nothing on top of the gate. Once the regime is")
        print("    right, it is not finding anything further.")

    if both:
        _stress(both, groups["filter + gate"], trainable, st)


def _stress(values: list[float], js: list[int], samples, st) -> None:
    """Is the mean the population, or a handful of trades?

    A large mean over a small sample is the most common way a backtest lies.
    Three checks that usually expose it: the median (unaffected by outliers),
    the mean after removing the best few, and whether the result appears in
    more than one year.
    """
    n = len(values)
    ordered = sorted(values, reverse=True)
    top3 = sum(ordered[:3])
    without_top3 = st.mean(ordered[3:]) if n > 3 else 0.0
    positive = sum(1 for v in values if v > 0)

    print(f"\n    is that real? {n} trades is few enough to check:")
    print(f"      mean                 {st.mean(values):+.2f}")
    print(f"      median               {st.median(values):+.2f}")
    print(f"      winners              {positive}/{n} ({positive / n * 100:.0f}%)")
    print(f"      best 3 contribute    {top3:+.0f} of {sum(values):+.0f} "
          f"({top3 / sum(values) * 100:.0f}%)" if sum(values) else "")
    print(f"      mean without best 3  {without_top3:+.2f}")

    by_year: dict[str, list[float]] = {}
    for j, v in zip(js, values):
        year = (samples[j].date or "")[-4:]
        by_year.setdefault(year, []).append(v)
    spread = " ".join(
        f"{y}:{st.mean(vs):+.0f}({len(vs)})" for y, vs in sorted(by_year.items()) if y
    )
    print(f"      by year              {spread}")

    years_positive = sum(1 for vs in by_year.values() if st.mean(vs) > 0)
    if without_top3 <= 0:
        print("\n      Remove three trades and the edge is gone. This is a handful of")
        print("      outliers, not a strategy.")
    elif years_positive < len(by_year) * 0.6:
        print("\n      Most years are negative. The mean is carried by a minority of")
        print("      the period, which is not something to trade forward.")


def cmd_ml(args) -> int:
    """Fit the signal filter and report what it is worth out of sample."""

    from .backtest import BacktestConfig, get_cost_model, run_backtest
    from .core.suggestion import PRODUCTION_FLAGS, StrategyFlags
    from .ml.model import (
        build_dataset, importances, load_dataset, save_dataset, seed_robustness,
        train, walk_forward,
    )

    from .ml.features import use_smc_columns

    columns = use_smc_columns(args.with_smc)
    if args.with_smc:
        print(f"\n  smart-money columns spliced in — {len(columns)} features")

    cache = _mlset_path(args.symbol, args.interval, _ml_variant(args))

    if args.cached and cache.exists():
        samples, cost = load_dataset(cache)
        print(f"\n  loaded {len(samples)} cached samples from {cache.name}\n")
        if args.cost_pts is not None:
            cost = args.cost_pts
    else:
        candles = _load_candles(args.symbol, args.segment, args.interval)
        if candles is None:
            return 1

        config = BacktestConfig(
            symbol=args.symbol,
            interval=args.interval,
            instrument=args.symbol,
            mode=args.mode,
            min_confidence=args.min_confidence,
            min_pass_points=args.min_pass_points,
            step=args.step,
            collect_features=True,
            # Validation has to measure the geometry production trades, or the
            # number it reports belongs to a strategy nobody runs.
            flags=StrategyFlags(
                use_opening_range=not args.no_opening_range,
                min_stop_pct=PRODUCTION_FLAGS.min_stop_pct,
            ),
        )
        print(f"\n  replaying {len(candles)} bars to collect training data…")
        result = run_backtest(candles, config, get_cost_model(args.costs))
        # Cached with expired trades included so `option-pnl` can price them;
        # training drops them below.
        samples = build_dataset(result.logs, include_expired=True)
        cost = result.stats.get("costPerTradePts") or 6.0
        save_dataset(samples, cache, cost)
        print(f"  {len(samples)} signals with features (cached to {cache.name})\n")
        if args.cost_pts is not None:
            cost = args.cost_pts

    if not args.no_vix:
        from .backtest.regime import load_vix
        from .ml.model import enrich_with_vix

        vix = load_vix()
        if len(vix):
            matched = enrich_with_vix(samples, vix)
            print(f"  joined VIX regime to {matched}/{len(samples)} samples")
        else:
            print("  no VIX history archived — regime columns will be zero")

    if args.with_smc:
        _check_smc_columns(samples)

    expired = [s for s in samples if s.status == "expired"]
    samples = [s for s in samples if s.status in ("target", "stop")]
    if expired:
        print(f"  {len(expired)} expired signals held back from training "
              f"(no target/stop to learn from)")
    print(f"  {len(samples)} resolved signals, cost assumption {cost:.2f} index pts")
    if len(samples) < 500:
        print("  Too few samples to validate a model honestly. Widen the period.")
        return 1

    report = walk_forward(samples, cost_pts=cost, n_folds=args.folds)
    if report is None:
        print("  Not enough samples to build walk-forward folds.")
        return 1

    for line in report.lines():
        print(line)

    if args.seeds > 1:
        print(f"\n  re-running under {args.seeds} seeds — a result that depends on the")
        print("  draw is not a result:\n")
        spreads, aucs, recent = seed_robustness(
            samples, cost_pts=cost, n_folds=args.folds, seeds=range(args.seeds)
        )
        for s in spreads:
            print(s.line())
        print(f"\n  AUC across seeds  {min(aucs):.3f} .. {max(aucs):.3f}")
        if recent:
            ok = sum(1 for v in recent if v > 0)
            print(f"  most recent fold  net {min(recent):+.2f} .. {max(recent):+.2f} "
                  f"across seeds, {ok}/{len(recent)} positive")
            if ok < len(recent):
                print("  The filter does not hold in the current regime. Older folds")
                print("  carrying the average is not a reason to switch it on.")
        if not any(s.robust for s in spreads):
            print("\n  No keep-fraction holds up across seeds. The apparent gain is")
            print("  sampling noise, not an edge.")

    print("\n  feature importance (model fit on all samples, for reading only):")
    for name, pct in importances(train(samples))[:12]:
        print(f"    {name:22} {pct:5.1f}%")

    print()
    if report.oos_auc < 0.55:
        print("  AUC is close to chance, so the model barely ranks winners above")
        print("  losers. Any economic gain is coming from trade selection by size")
        print("  rather than by direction — check it holds across seeds before")
        print("  trusting it.")
    print()
    return 0


def slog_label(status: str | None) -> str:
    from .core.signal_log import OUTCOME_LABELS

    return OUTCOME_LABELS.get(status or "pending", "Active")


def cmd_research(args) -> int:
    from .research import bonferroni_threshold, run_all

    store = CandleStore()
    daily = store.read(args.symbol, "INDEX", "1d")
    hourly = store.read(args.symbol, "INDEX", "1h")
    intraday = store.read(args.symbol, "INDEX", "5m")

    if not daily:
        print(f"No daily history for {args.symbol}. Run: python -m engine.cli sync")
        return 1

    print(f"\n  {args.symbol}: {len(daily)} daily, {len(hourly)} hourly, "
          f"{len(intraday)} 5m bars")

    findings = run_all(daily, hourly, intraday)
    threshold = bonferroni_threshold(len(findings))

    print(f"  {len(findings)} hypotheses tested — significance bar after "
          f"multiple-testing correction: p < {threshold:.4f}\n")
    print(f"  {'hypothesis':46} {'n':>6} {'mean%':>8} {'95% CI':>19} {'p':>8}")
    print("  " + "-" * 92)

    survivors = []
    for f in findings:
        lo, hi = f.ci95
        mark = "  <-- survives" if (f.p_value < threshold and f.n >= 30) else ""
        if mark:
            survivors.append(f)
        print(
            f"  {f.name[:46]:46} {f.n:6} {f.mean:+8.4f} "
            f"[{lo:+7.4f},{hi:+7.4f}] {f.p_value:8.4f}{mark}"
        )

    print()
    if not survivors:
        print("  Nothing survives correction. No conditional structure large enough")
        print("  to build on was found in this data.")
    else:
        print(f"  {len(survivors)} effect(s) survive. Before trusting any of them, check")
        print("  the effect size against round-trip costs — significance is not edge:")
        for f in survivors:
            print(f"    {f.name}: {f.mean:+.4f}% per occurrence, n={f.n}")
            if f.note:
                print(f"      {f.note}")
    print()
    return 0


def cmd_sweep(args) -> int:
    """Test the Tier-1 strategy changes against v1 over the whole archive."""
    from .backtest import BacktestConfig, get_cost_model
    from .backtest.sweep import (
        DEFAULT_WINDOWS, VariantSpec, format_rows, longs_only, regrade,
        rows_to_dicts, run_sweep,
    )
    from .core.suggestion import StrategyFlags

    candles = _load_candles(args.symbol, args.segment, args.interval)
    if candles is None:
        return 1

    base = BacktestConfig(
        symbol=args.symbol, interval=args.interval, instrument=args.symbol,
        min_confidence=args.min_confidence, step=args.step, count_expired=True,
    )
    cost = args.costs

    specs = [VariantSpec("v1 baseline", StrategyFlags())]
    for tgt in args.atr_target:
        specs.append(VariantSpec(
            f"atr target {tgt:.1f}x",
            StrategyFlags(atr_target_mult=tgt, atr_stop_mult=tgt / 2),
        ))

    print(f"\n  {len(candles)} bars, {len(specs)} replays across {args.jobs} cores")
    print("  (long-only and the time exits are derived, not replayed)\n")

    results = run_sweep(candles, specs, base, cost, args.jobs)
    rows = rows_to_dicts(candles)

    print("  Levels and direction, at the inherited 24-hour window")
    print("  every trade counted, including those that expired flat\n")
    table = [(r.name, r.stats) for r in results]
    table += [(f"{r.name} + long only",
               regrade(longs_only(r.logs), rows, 24 * 60 * 60 * 1000,
                       get_cost_model(cost)))
              for r in results]
    for line in format_rows(table, baseline="v1 baseline"):
        print(line)

    print("\n\n  Time-based exit: close at market after N hours if neither")
    print("  level was reached. Same signals throughout.\n")
    baseline = next(r for r in results if r.name == "v1 baseline")
    arms = [("all signals", baseline.logs), ("long only", longs_only(baseline.logs))]
    for label, logs in arms:
        table = [
            (f"{label} @ {name}", regrade(logs, rows, ms, get_cost_model(cost)))
            for name, ms in DEFAULT_WINDOWS
        ]
        for line in format_rows(table):
            print(line)
        print()

    return 0


def cmd_train(args) -> int:
    """Fit the filter on all history and save it for the live runner.

    Deliberately separate from `ml`, which validates. This one trains on
    everything including the most recent period, so the saved model has no
    out-of-sample score of its own — `ml` is where that question is answered,
    and it should be answered before this file is trusted.
    """
    from pathlib import Path

    from .backtest import BacktestConfig, get_cost_model, run_backtest
    from .core.suggestion import PRODUCTION_FLAGS
    from .ml.model import (
        build_dataset, load_dataset, save_dataset, save_model, threshold_for, train,
    )

    out = Path(args.out or Path(__file__).parent / "var" / "filter.txt")
    # Keyed to the flags it was collected under. Sharing one cache with the v1
    # geometry would train the filter on a signal set the live runner does not
    # produce, and nothing downstream would notice.
    cache = _mlset_path(args.symbol, args.interval)

    if args.cached and cache.exists():
        samples, _ = load_dataset(cache)
        print(f"\n  loaded {len(samples)} cached samples")
    else:
        candles = _load_candles(args.symbol, args.segment, args.interval)
        if candles is None:
            return 1
        print(f"\n  replaying {len(candles)} bars…")
        result = run_backtest(
            candles,
            BacktestConfig(symbol=args.symbol, interval=args.interval,
                           instrument=args.symbol, collect_features=True,
                           flags=PRODUCTION_FLAGS),
            # Labels come from whether the trade reached target or stop, so the
            # cost model does not touch them; it only prices the summary this
            # command discards. Index points is the only unit a replay over
            # index candles can express.
            get_cost_model("index_points"),
        )
        samples = build_dataset(result.logs, include_expired=True)
        save_dataset(samples, cache, result.stats.get("costPerTradePts") or 6.0)
        print(f"  {len(samples)} signals collected")

    if not args.no_vix:
        from .backtest.regime import load_vix
        from .ml.model import enrich_with_vix

        vix = load_vix()
        if len(vix):
            matched = enrich_with_vix(samples, vix)
            print(f"  joined VIX regime to {matched}/{len(samples)} samples")
        else:
            print("  no VIX history archived — regime columns will be zero")

    trainable = [s for s in samples if s.status in ("target", "stop")]
    if len(trainable) < 200:
        print(f"  only {len(trainable)} resolved trades — too few to fit. Sync more history.")
        return 1

    model = train(trainable, {
        "seed": args.seed,
        "bagging_seed": args.seed,
        "feature_fraction_seed": args.seed,
    })
    cutoff = threshold_for(model, trainable, args.keep_frac)
    save_model(model, out, {
        "trained_on": len(trainable),
        "keep_frac": args.keep_frac,
        "threshold": cutoff,
        "period": f"{trainable[0].date} .. {trainable[-1].date}",
        "seed": args.seed,
    })

    print(f"\n  trained on   {len(trainable)} resolved trades")
    print(f"  period       {trainable[0].date} .. {trainable[-1].date}")
    print(f"  keep frac    {args.keep_frac:.0%}  ->  score threshold {cutoff:.4f}")
    print(f"  saved        {out}\n")
    print("  Validate before trusting it:  python -m engine.cli ml --cached")
    print(f"  Then run:                     python -m engine.cli paper --gate {args.gate}\n")
    return 0


def cmd_paper(args) -> int:
    """Trade on paper against the live market: signals, strikes, fills, P&L."""
    import time as _time
    from pathlib import Path

    from .live.book import PaperBook
    from .live.runner import PaperConfig

    var = Path(__file__).parent / "var" / "paper"
    book = PaperBook.load(Path(args.book) if args.book
                          else var / f"{now_ist():%Y-%m-%d}.json")

    if args.report:
        print(f"\n  {book.path}")
        return _paper_report(book)

    model, threshold = None, args.min_score
    if not args.no_filter:
        from .ml.model import load_model

        path = Path(args.model or Path(__file__).parent / "var" / "filter.txt")
        if not path.exists():
            print(f"\n  no model at {path}. Train one first:")
            print("    python -m engine.cli train\n")
            print("  Or run the strategy unfiltered with --no-filter\n")
            return 1
        model, meta = load_model(path)
        if threshold is None:
            threshold = meta.get("threshold")
        if threshold is None:
            print(f"\n  {path.name} records no score threshold. Retrain it, or pass "
                  "--min-score explicitly.\n")
            return 1
        print(f"\n  filter    {path.name}  threshold {threshold:.4f} "
              f"(trained on {meta.get('trained_on', '?')} trades)")
        if meta.get("stale"):
            print(f"\n  WARNING   {meta['stale']}\n")

    config = PaperConfig(
        symbol=args.symbol, interval=args.interval, instrument=args.symbol,
        gate=args.gate, min_score=threshold, lots=args.lots,
        max_open=args.max_open, min_confidence=args.min_confidence,
        shadow=not args.no_shadow,
    )

    try:
        source = get_source(args.source)
    except Exception as e:
        print(f"\n  cannot reach {args.source}: {e}\n")
        return 1

    print(f"  gate      stand aside above VIX {config.gate:.1f}")
    print(f"  size      {config.lots} lot ({config.lots * config.lot_size} qty), "
          f"max {config.max_open} open")
    if config.shadow:
        print("  shadow    declined signals followed separately, not counted")
    print(f"  book      {book.path}")
    print(f"  source    {args.source}\n")

    if args.once:
        _paper_tick(source, book, config, model)
        return _paper_report(book)

    status = _session_status()
    if status.get("aborted"):
        return 0
    if not status["open"] and not args.force:
        print(f"  market is {status['label']} ({status['reason']}).")
        print("  Use --force to run anyway against the last available bars.\n")
        return 0

    print(f"  ticking every {args.every}s until square-off. Ctrl-C to stop.\n")
    try:
        while True:
            _paper_tick(source, book, config, model)
            if now_ist().time() >= config.squareoff_at and not book.open_positions:
                print("\n  square-off passed and the book is flat.\n")
                break
            _time.sleep(args.every)
    except KeyboardInterrupt:
        print("\n  stopped.\n")
    return _paper_report(book)


def _paper_tick(source, book, config, model) -> None:
    """One tick, with network failures survivable and bugs still visible.

    A dropped connection at 11:04 must not end the session, but swallowing
    every exception into a one-line message hides real defects for a whole
    trading day, so anything that is not a data-source failure prints its
    traceback.
    """
    import traceback

    from .data.base import DataSourceError
    from .live.runner import evaluate

    try:
        result = evaluate(source, book, config, model)
    except DataSourceError as e:
        book.note("error", str(e))
        book.save()
        print(f"{now_ist():%H:%M:%S}  data source: {e}")
        return
    except Exception as e:
        book.note("bug", f"{type(e).__name__}: {e}")
        book.save()
        print(f"{now_ist():%H:%M:%S}  unexpected {type(e).__name__}: {e}")
        traceback.print_exc()
        return

    print(result.line())
    for trade in result.closed:
        print(f"          closed {trade.position['symbol']} {trade.exit_reason} "
              f"@ {trade.exit_premium:.2f}  ->  Rs {trade.net_rupees:+,.0f}")
    book.save()


def cmd_cross_paper(args) -> int:
    """Shadow-trade the EMA 9 / VWAP cross: two arms, index points, no orders."""
    import time as _time
    from pathlib import Path

    from .live.cross_shadow import ARMS, CrossBook, CrossConfig

    var = Path(__file__).parent / "var" / "cross"
    book = CrossBook.load(Path(args.book) if args.book
                          else var / f"{now_ist():%Y-%m-%d}.json")

    config = CrossConfig(
        symbol=args.symbol, interval=args.interval, ema_period=args.ema,
        min_rr=args.min_rr, sr_lookback=args.sr_lookback, cost_pts=args.cost_pts,
    )
    if args.stop_pts:
        config.stop_pts = args.stop_pts
    book.cost_pts = config.cost_pts

    if args.report:
        print(f"\n  {book.path}")
        return _cross_report(book)

    try:
        source = get_source(args.source)
    except Exception as e:
        print(f"\n  cannot reach {args.source}: {e}\n")
        return 1

    print(f"\n  EMA {config.ema_period} x session VWAP on {config.symbol} "
          f"{config.interval}")
    print(f"  stop      {config.stop_pts:.1f} index pts  "
          f"(Rs 800 / {NIFTY_LOT_SIZE} at delta 0.52)" if not args.stop_pts else "(set by --stop-pts)")
    print(f"  arms      gated (R:R >= {config.min_rr:g}) and ungated (every cross)")
    print(f"  costs     {config.cost_pts:.1f} pts round trip deducted from net")
    print(f"  book      {book.path}")
    print(f"  source    {args.source}")
    print("\n  Shadow only. No orders, and nothing here reaches the paper book")
    print("  or the dashboard's call. Replayed over 246 sessions this rule")
    print("  returned -9.71 pts/trade after costs, so treat today as one sample.\n")

    if args.once:
        _cross_tick(source, book, config)
        return _cross_report(book)

    status = _session_status()
    if status.get("aborted"):
        return 0
    if not status["open"] and not args.force:
        print(f"  market is {status['label']} ({status['reason']}).")
        print("  Use --force to run anyway against the last available bars.\n")
        return 0

    print(f"  ticking every {args.every}s until square-off. Ctrl-C to stop.\n")
    try:
        while True:
            _cross_tick(source, book, config)
            flat = all(book.open_trades.get(arm) is None for arm in ARMS)
            if now_ist().time() >= config.squareoff_at and flat:
                print("\n  square-off passed and both arms are flat.\n")
                break
            _time.sleep(args.every)
    except KeyboardInterrupt:
        print("\n  stopped.\n")
    return _cross_report(book)


def _cross_tick(source, book, config) -> None:
    """One tick. Same policy as the paper trader: data failures are survivable,
    bugs print their traceback rather than hiding for a whole session."""
    import traceback

    from .data.base import DataSourceError
    from .live.cross_shadow import evaluate

    try:
        tick = evaluate(source, book, config)
    except DataSourceError as e:
        book.note("error", str(e))
        book.save()
        print(f"{now_ist():%H:%M:%S}  data source: {e}")
        return
    except Exception as e:
        book.note("bug", f"{type(e).__name__}: {e}")
        book.save()
        print(f"{now_ist():%H:%M:%S}  unexpected {type(e).__name__}: {e}")
        traceback.print_exc()
        return

    print(tick.line())
    book.save()


def _cross_report(book) -> int:
    from .live.cross_shadow import ARMS, GATED

    print("\n  shadow results (index points, costs deducted)")
    for line in book.summary_lines():
        print(line)

    for arm in ARMS:
        trades = book.closed_for(arm)
        if not trades:
            continue
        s = book.summary(arm)
        print(f"\n  {arm}: {s['targets']} target, {s['stops']} stop, "
              f"{s['squareoffs']} squared off")
        print(f"    {'time':7}{'dir':7}{'entry':>9}{'stop':>9}{'target':>9}"
              f"{'R:R':>6}  {'status':10}{'pts':>8}")
        print("    " + "-" * 74)
        for t in trades:
            print(f"    {t.signal_bar:7}{t.direction:7}{t.entry:9.1f}{t.stop:9.1f}"
                  f"{t.target:9.1f}{(t.rr or 0):6.2f}  {t.status:10}"
                  f"{t.gross_pts:+8.1f}")

    refused = sum(1 for e in book.log
                  if e.get("kind") == GATED and "refused" in e.get("msg", ""))
    if refused:
        print(f"\n  the gate refused {refused} cross"
              f"{'es' if refused != 1 else ''} the ungated arm took")

    gated, ungated = book.summary("gated"), book.summary("ungated")
    if gated["trades"] and ungated["trades"]:
        delta = gated["net_pts"] - ungated["net_pts"]
        verb = "better" if delta > 0 else "worse"
        print(f"  gating ran {abs(delta):.2f} pts/trade {verb} today")
    if gated["trades"] + ungated["trades"] < 20:
        print("  (far too few trades to mean anything — the replay took 118 "
              "over a year)")
    print()
    return 0


def _paper_report(book) -> int:
    print("\n  paper results")
    for line in book.summary_lines():
        print(line)
    for pos in book.open_positions:
        print(f"  open: {pos.action} {pos.symbol} @ {pos.entry_premium:.2f} "
              f"(target {pos.target_index:,.0f} / stop {pos.stop_index:,.0f})")

    if book.shadow_closed or book.shadow_open:
        print("\n  declined signals, followed but not counted")
        for line in book.summary_lines(shadow=True):
            print(line)
    for line in book.verdict_lines():
        print(line)
    print()
    return 0


def cmd_fyers_auth(args) -> int:
    """Fyers tokens last one trading day, so this runs every morning."""
    from .data.fyers_source import build_auth_url, exchange_auth_code

    if args.auth_code:
        exchange_auth_code(args.auth_code)
        print("Token saved. Verify with: python -m engine.cli probe --source fyers")
        return 0

    try:
        url = build_auth_url()
    except Exception as e:
        print(f"Cannot build auth URL: {e}")
        return 1

    print("1. Open this URL in a browser and log in:\n")
    print(f"   {url}\n")
    print("2. You land on your redirect URI with ?auth_code=... in the address bar.")
    print("3. Copy that value and run:\n")
    print("   python -m engine.cli fyers-auth --auth-code <PASTE>\n")
    return 0


def cmd_serve(args) -> int:
    """Serve the archive and the decision path as read-only JSON."""
    from .api import ApiConfig, serve

    serve(ApiConfig(
        host=args.host,
        port=args.port,
        source=args.source,
        live=not args.no_live,
        bars=args.bars,
    ))
    return 0


def cmd_agents(args) -> int:
    """Run the AI agents server the dashboard's Start button talks to."""
    from .agents.server import serve

    serve(host=args.host, port=args.port, source=args.source, live=not args.no_live)
    return 0


def _session_status(*, wait_for_open: bool = True) -> dict:
    """Market status for a trading loop, waiting through the pre-open.

    The morning scripts start the session a few minutes before 9:15 so
    everything is warm at the open. Before this waited, a start at 9:05 read
    "Pre-Market", printed a hint about --force and exited, so the documented
    morning flow never placed a trade.

    With no holiday list for the year, weekends and session hours still apply
    and only holidays are unknown. The old fallback reported the market as
    open outright, so a loop started at 3am on New Year's Day would trade.
    """
    import time as _time

    from .data.timeutil import IST, MARKET_OPEN

    def status() -> dict:
        try:
            return market_status()
        except HolidayCalendarMissing as e:
            print(f"  WARNING: {e}\n  Treating every weekday as a trading day.\n")
            return market_status(strict=False)

    st = status()
    if not wait_for_open or st["reason"] != "pre_open":
        return st

    now = now_ist().astimezone(IST)
    opens = now.replace(hour=MARKET_OPEN[0], minute=MARKET_OPEN[1], second=5, microsecond=0)
    print(f"  pre-open: waiting until {opens:%H:%M} IST. Ctrl-C to stop.")
    try:
        while (left := (opens - now_ist()).total_seconds()) > 0:
            _time.sleep(min(left, 30))
    except KeyboardInterrupt:
        print("\n  stopped before the open.\n")
        return {**st, "aborted": True}
    return status()


def cmd_status(args) -> int:
    try:
        st = market_status()
    except HolidayCalendarMissing as e:
        print(f"holiday calendar: {e}")
        return 1
    print(f"{now_ist():%Y-%m-%d %H:%M:%S %Z}  ->  {st['label']}  ({st['reason']})")
    if st.get("past_square_off"):
        print("  past intraday square-off time (15:20)")
    return 0



def cmd_positional(args) -> int:
    """Monthly ETF rotation and stock momentum: backtest, plan, review."""
    import json
    import warnings
    from pathlib import Path

    import pandas as pd

    from .positional import backtest as pbt
    from .positional import costs as pcosts
    from .positional import data as pdata
    from .positional import plan as pplan
    from .positional import strategies as pst

    warnings.filterwarnings("ignore", category=FutureWarning)

    def pct(x: float) -> str:
        return f"{x * 100:+6.1f}%" if x == x else "    n/a"

    def row(name: str, r: "pd.Series", res=None) -> None:
        s = pbt.summarize(r, pdata.CASH_RATE)
        extra = (f" {res.stats(pdata.CASH_RATE)['turnover_pa']:5.2f}x"
                 f" {res.stats(pdata.CASH_RATE)['cost_pa'] * 100:5.2f}%") if res else " " * 14
        print(f"  {name[:34]:34} {pct(s['cagr'])} {pct(pbt.after_tax_cagr(r))} "
              f"{s['vol'] * 100:5.1f}% {s['sharpe']:5.2f} {pct(s['max_dd'])}{extra}")

    header = (f"  {'':34} {'CAGR':>7} {'post-tax':>7} {'vol':>6} {'Sharpe':>5} "
              f"{'max DD':>7} {'turn':>6} {'cost':>6}")

    if args.action == "backtest":
        if args.what in ("allocation", "all"):
            etf = pdata.etf_closes(refresh=args.refresh)
            start = pplan.ALLOCATION_START
            print(f"\n  Diversified ETF allocation, from {start}, costs "
                  f"{pcosts.etfs().round_trip * 100:.2f}% round trip. Bands are not tuned:")
            print("  the result barely moves across them, which is the point of showing them.")
            print(header)
            for band in (0.0, 0.05, 0.10):
                s = pst.Allocation(band=band)
                r = pbt.run(s.name, etf, s, pcosts.etfs(), start=start)
                row(f"equal 4, band {band:.0%}", r.returns, r)
            hold = pbt.run("hold", etf, pst.buy_and_hold("NIFTYBEES"), pcosts.etfs(), start=start)
            row("hold NIFTYBEES", hold.returns, hold)
            print("  (post-tax here assumes every year's gain is short-term; holding a year")
            print("  and rebalancing with new money does better, see `positional plan`.)")
        if args.what in ("sectors", "all"):
            sec = pdata.sector_closes(refresh=args.refresh)
            start = "2012-03-01"
            print(f"\n  Sector rotation across {sec.shape[1]} NSE sector indices, from {start}")
            print(header)
            grid = [pst.Rotation(lookbacks=lb, top=top) for lb in ((3, 6, 12), (6,), (1, 3, 6))
                    for top in (1, 2, 3)]
            res = pplan.evaluate(sec, grid, pcosts.etfs(slippage=0.0015), start)
            for k, v in res.items():
                row(k, v.returns, v)
            ew = pbt.run("ew", sec, pst.equal_weight(), pcosts.etfs(), start=start)
            row("equal weight, all sectors", ew.returns, ew)
            wf, _ = pbt.walk_forward(res, pplan.TRAIN_YEARS, pdata.CASH_RATE)
            row("rotation, walk-forward", wf)
            row("equal weight, same period", ew.returns[wf.index[0]:])
            print("  Price indices, no dividends, so compare rows with each other only.")
        if args.what in ("momentum", "all"):
            px = pplan.stock_prices(refresh=args.refresh)
            print(f"\n  Stock momentum, NIFTY 200 (today's members), {args.start} .. "
                  f"{px.index[-1].date()}, rebalanced monthly, costs {pcosts.stocks().round_trip * 100:.2f}% round trip")
            res = pplan.evaluate(px, pplan.momentum_grid(), pcosts.stocks(), args.start)
            print(header)
            for k, v in res.items():
                row(k, v.returns, v)
            ew = pbt.run("ew", px, pst.equal_weight(exclude=(pplan.BENCH,)), pcosts.stocks(), start=args.start)
            row("equal weight, same 200 stocks", ew.returns, ew)
            bench = px[pplan.BENCH].pct_change(fill_method=None).fillna(0.0)[ew.returns.index]
            row("NIFTY 50 price index", bench)
            wf, picks = pbt.walk_forward(res, pplan.TRAIN_YEARS, pdata.CASH_RATE)
            print(f"\n  Walk-forward (each year uses the best Sharpe of the {pplan.TRAIN_YEARS} before it):")
            print(header)
            row("momentum, walk-forward", wf)
            row("equal weight, same period", ew.returns[wf.index[0]:])
            row("NIFTY 50, same period", bench[wf.index[0]:])
            print("\n  Year by year (walk-forward vs equal weight):")
            ys = pd.DataFrame({"wf": pbt.yearly(wf), "ew": pbt.yearly(ew.returns[wf.index[0]:]),
                               "nifty": pbt.yearly(bench[wf.index[0]:])})
            for y, r in ys.iterrows():
                pk = dict(picks).get(y, "")
                print(f"    {y}  {pct(r['wf'])}  {pct(r['ew'])}  {pct(r['nifty'])}   {pk}")
            try:
                sc = pplan.survivorship_check(res["momentum top30 buf1.5"], ew)
                print(f"\n  Survivorship check, {sc['since']} on (CAGR):")
                print(f"    real NIFTY200 Momentum 30 ETF   {pct(sc['real_momentum_etf'])}   <- point-in-time members")
                print(f"    this backtest, top 30           {pct(sc['backtest_momentum'])}   <- today's members")
                print(f"    equal weight, today's members   {pct(sc['backtest_equal_weight'])}")
                print(f"    NIFTYBEES                       {pct(sc['niftybees'])}")
                print("  The backtest's lead is mostly survivorship: it picks from stocks already")
                print("  known to have done well enough to be in the index today. Do not trade it.")
            except Exception as e:  # network, or the ETF delisted
                print(f"\n  survivorship check unavailable: {e}")
        if args.what in ("rotation", "all"):
            etf = pdata.etf_closes(refresh=args.refresh)
            print(f"\n  ETF rotation ({', '.join(pdata.ETFS)}), from 2012-06, costs "
                  f"{pcosts.etfs().round_trip * 100:.2f}% round trip")
            res = pplan.evaluate(etf, pplan.rotation_grid(), pcosts.etfs(), "2012-06-01")
            print(header)
            for k, v in res.items():
                row(k, v.returns, v)
            hold = pbt.run("hold", etf, pst.buy_and_hold("NIFTYBEES"), pcosts.etfs(), start="2012-06-01")
            row("hold NIFTYBEES", hold.returns, hold)
            wf, _ = pbt.walk_forward(res, pplan.TRAIN_YEARS, pdata.CASH_RATE)
            print()
            row("rotation, walk-forward", wf)
            row("hold NIFTYBEES, same period", hold.returns[wf.index[0]:])
        return 0

    if args.action == "plan":
        holdings = {}
        if args.holdings:
            raw = json.loads(Path(args.holdings).read_text())
            holdings = {k.removesuffix(".NS").upper(): int(v) for k, v in raw.items()}
            unknown = set(holdings) - set(pdata.ETFS)
            if unknown:
                print(f"  ignoring holdings outside the allocation: {', '.join(sorted(unknown))}")
        plan = pplan.build(holdings=holdings, cash=args.cash, refresh=args.refresh)
        bk = plan["backtest"]
        print(f"\n  Diversified allocation, prices as of {plan['asof']}")
        print("  " + "  ".join(f"{a} {w:.0%}" for a, w in plan["target"].items())
              + f"   (rebalance when any weight drifts more than {plan['band']:.0%})")
        print(f"\n  {'backtest':34} {'CAGR':>7} {'post-tax':>7} {'Sharpe':>6} {'max DD':>7}")
        for label, key in (("allocation, 2012..", "allocation"),
                           ("  first half, 2012-2018", "allocation_first_half"),
                           ("  second half, 2019..", "allocation_second_half"),
                           ("hold NIFTYBEES, 2012..", "hold_niftybees")):
            x = bk[key]
            print(f"  {label:34} {pct(x['cagr'])} {pct(x['post_tax_cagr'])} {x['sharpe']:6.2f} {pct(x['max_dd'])}")
        if plan["portfolio_value"]:
            print(f"\n  Your holdings: Rs {plan['portfolio_value']:,.0f}")
            for a, w in plan["target"].items():
                print(f"    {a:11} now {plan['weights_now'][a]:6.1%}   target {w:6.1%}")
            print("  " + ("Drift is past the band: rebalance." if plan["rebalance"]
                          else "Within the band: no trade needed."
                          + (" New cash is placed below without selling." if args.cash else "")))
        if plan["orders"]:
            print(f"\n  {'ETF':11} {'side':5} {'units':>7} {'price':>9} {'value':>12}")
            for o in plan["orders"]:
                if o["side"] != "HOLD":
                    print(f"  {o['symbol']:11} {o['side']:5} {o['qty']:7d} {o['price']:9.2f} {o['value']:12,.0f}")
        elif not plan["portfolio_value"] and not args.cash:
            print("\n  Pass --cash <rupees> to size a first purchase, or --holdings <file.json>.")
        print()
        for c in plan["caveats"]:
            print(f"  ! {c}")
        if args.save:
            print(f"\n  saved {pplan.save(plan)} and appended to {pplan.BOOK}")
        return 0

    if args.action == "review":
        rv = pplan.review()
        if not rv.get("days"):
            print(f"\n  {rv.get('records', 0)} saved plan(s), nothing to price forward yet.")
            print("  Save one with: python -m engine.cli positional plan --save")
            return 0
        print(f"\n  Forward record since {rv['since']}: {rv['records']} plan(s), {rv['days']} sessions")
        print(f"  allocation {pct(rv['allocation_return'])}   NIFTYBEES {pct(rv['niftybees_return'])}")
        return 0
    return 1


def cmd_day_options(args) -> int:
    """One-day option trades: what moves, what a straddle should cost, and
    whether today's quote is rich or cheap against that."""
    import json as _json
    import statistics as _st
    from datetime import datetime

    from .backtest import day_options as do
    from .data.timeutil import IST
    from .backtest.regime import load_vix

    store = CandleStore()
    vix = load_vix(store)
    today = now_ist().strftime("%Y-%m-%d")

    def measure() -> dict:
        out = {}
        five = do.sessions(store.read("NIFTY", "INDEX", "5m"), vix._prev)
        out["NIFTY"] = (do.multiplier([s for s in five if s.day < today]), five, "5m 09:20->close")
        for sym in ("BANKNIFTY", "SENSEX"):
            rows = [s for s in do.daily_sessions(store.read(sym, "INDEX", "1d"), vix._prev)
                    if s.day < today]
            if rows:
                out[sym] = (do.multiplier(rows), rows, "daily open->close")
        return out

    if args.action == "research":
        res = measure()
        print("\n  How far each index moves from the open to the close, in units of the")
        print("  day's VIX-implied sigma (spot x VIX / sqrt 252). Normal returns would give 0.80.")
        print(f"\n  {'index':10} {'bars':18} {'days':>5} {'R all':>6} {'R recent':>9} "
              f"{'p50':>5} {'p80':>5} {'p95':>5} {'p99':>5}")
        for sym, (m, rows, how) in res.items():
            q = m.quantiles
            print(f"  {sym:10} {how:18} {m.n:5d} {m.mean:6.3f} {m.recent_mean:9.3f} "
                  f"{q['0.5']:5.2f} {q['0.8']:5.2f} {q['0.95']:5.2f} {q['0.99']:5.2f}")
        m, rows, _ = res["NIFTY"]
        print("\n  NIFTY by year: " + "  ".join(f"{y} {v:.2f}" for y, v in m.by_year.items()))
        exp = [s.r for s in rows if s.expiry]
        oth = [s.r for s in rows if not s.expiry]
        print(f"  expiry days {_st.fmean(exp):.3f} (n={len(exp)})   other days "
              f"{_st.fmean(oth):.3f} (n={len(oth)})")
        quart = sorted(rows, key=lambda s: s.vix)
        k = len(quart) // 4
        print("  by VIX quartile: " + "  ".join(
            f"{quart[i * k].vix:.0f}-{quart[min((i + 1) * k, len(quart)) - 1].vix:.0f}: "
            f"{_st.fmean(s.r for s in quart[i * k:(i + 1) * k]):.2f}" for i in range(4)))
        mom = do.intraday_momentum(store.read("NIFTY", "INDEX", "5m"))
        print("\n  Rejected: intraday momentum into the last half hour (points per trade, gross)")
        for name, x in mom.items():
            print(f"    signal {name:11} n={x['n']}  mean {x['mean_pts']:+.2f}  t {x['t']:.2f}  "
                  f"hit {x['hit']:.1%}")
        print(f"    an ATM option round trip costs ~{do.STRADDLE_COST_PTS / 2:.1f}+ index points: neither clears it")
        if args.export:
            model = do.model_from({k: v[0] for k, v in res.items()}, today)
            print(f"\n  wrote {do.export(model)}")
        return 0

    if args.action == "check":
        model = _json.loads(do.EXPORT.read_text())["indices"].get(args.symbol)
        if not model:
            print(f"  no measured multiplier for {args.symbol}; run day-options research --export")
            return 1
        spot, level, straddle, strike = args.spot, args.vix, args.straddle, None
        if args.live:
            try:
                from .backtest.calibrate import measure_chain
                chain = get_source("fyers").option_chain(args.symbol, strike_count=4)
                rows, meta = measure_chain(chain)
                spot, level = meta["spot"], meta["vix"]
                strike = min({r.strike for r in rows}, key=lambda k: abs(k - spot))
                legs = {r.option_type: r.mid for r in rows if r.strike == strike}
                straddle = legs.get("CE", 0) + legs.get("PE", 0) if len(legs) == 2 else None
                print(f"  live chain: strike {strike}, CE+PE mid {straddle}, expiry "
                      f"{meta['expiry_date']} ({meta['days_to_expiry']:.1f}d)")
                if meta["days_to_expiry"] > 1.2:
                    print("  ! not an expiry-day straddle: part of its premium is for later days,")
                    print("    so it will look rich against a one-day fair value. Compare on expiry days.")
            except Exception as e:
                print(f"  cannot read the live chain ({e}); pass --spot --vix --straddle instead")
                return 1
        if not spot or not level:
            print("  need --spot and --vix (previous VIX close), or --live")
            return 1
        v = do.verdict(spot, level, model["r"], model["quantiles"], straddle)
        print(f"\n  {args.symbol}  spot {spot:,.1f}  VIX {level:.2f}  R {v.r:.3f}")
        print(f"  fair straddle (expected |move| to close)  {v.fair:7.1f} pts")
        print(f"  sell only above                            {v.seller_breakeven:7.1f}")
        print(f"  buy only below                             {v.buyer_breakeven:7.1f}")
        print("  move not exceeded on: " + "  ".join(
            f"{float(q):.0%} of days {x:.0f}" for q, x in v.ranges.items()))
        print(f"\n  {v.call.upper()}: {v.reason}")
        if args.record and straddle:
            path = do.record({"day": today, "symbol": args.symbol, "spot": spot, "vix": level,
                              "strike": strike or round(spot / 50) * 50, "straddle": straddle,
                              "fair": v.fair, "call": v.call})
            print(f"  recorded in {path}")
        return 0

    if args.action == "journal":
        if not do.JOURNAL.exists():
            print("  journal is empty: record with day-options check ... --record")
            return 0
        entries = [_json.loads(x) for x in do.JOURNAL.read_text().splitlines() if x.strip()]
        closes = {}
        for sym in {e["symbol"] for e in entries}:
            for c in store.read(sym, "INDEX", "1d"):
                closes[(datetime.fromtimestamp(c.ts / 1000, tz=IST).strftime("%Y-%m-%d"), sym)] = c.c
        done = do.settle(entries, closes)
        print(f"\n  {len(entries)} quotes recorded, {len(done)} settled")
        for d in done:
            print(f"  {d['day']} {d['symbol']:9} straddle {d['straddle']:7.1f} fair {d['fair']:7.1f} "
                  f"{d['call']:6} seller {d['seller_pts']:+7.1f}")
        if done:
            rich = [d["seller_pts"] for d in done if d["call"] == "rich"]
            print(f"\n  seller, all days {_st.fmean(d['seller_pts'] for d in done):+.1f} pts/unit; "
                  f"on 'rich' days {(_st.fmean(rich) if rich else float('nan')):+.1f} (n={len(rich)})")
        return 0
    return 1

def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="engine.cli", description="ScalpAI v2 engine")
    p.add_argument("-v", "--verbose", action="store_true")
    sub = p.add_subparsers(dest="cmd", required=True)

    pr = sub.add_parser("probe", help="check which data providers work right now")
    pr.add_argument("--source")
    pr.set_defaults(fn=cmd_probe)

    sy = sub.add_parser("sync", help="fetch and archive candles into the local store")
    sy.add_argument("--source", default="yfinance")
    sy.add_argument("--symbol")
    sy.add_argument("--segment", default="INDEX")
    sy.add_argument("--interval", default="5m")
    sy.add_argument("--days", type=int, help="override the lookback window")
    sy.set_defaults(fn=cmd_sync)

    inv = sub.add_parser("inventory", help="show archived history")
    inv.set_defaults(fn=cmd_inventory)

    st = sub.add_parser("status", help="market open/closed right now")
    st.set_defaults(fn=cmd_status)

    sv = sub.add_parser("serve", help="read-only JSON API for the dashboard to render")
    sv.add_argument("--host", default="127.0.0.1",
                    help="localhost by default; there is no authentication yet")
    sv.add_argument("--port", type=int, default=8787)
    sv.add_argument("--source", default="fyers",
                    help="provider used to top the archive up during market hours")
    sv.add_argument("--no-live", action="store_true",
                    help="serve the archive as-is, without calling the provider")
    sv.add_argument("--bars", type=int, default=375,
                    help="bars per response; 375 is one 5-minute session")
    sv.set_defaults(fn=cmd_serve)

    ag = sub.add_parser("agents", help="AI agents server: buy case, sell case and a judge")
    ag.add_argument("--host", default="127.0.0.1",
                    help="localhost by default; there is no login")
    ag.add_argument("--port", type=int, default=8788)
    ag.add_argument("--source", default="fyers",
                    help="provider used to top the archive up during market hours")
    ag.add_argument("--no-live", action="store_true",
                    help="read the archive as-is, without calling the provider")
    ag.set_defaults(fn=cmd_agents)

    bt = sub.add_parser("backtest", help="replay the live decision path over archived candles")
    bt.add_argument("--symbol", default="NIFTY")
    bt.add_argument("--segment", default="INDEX")
    bt.add_argument("--interval", default="5m")
    bt.add_argument("--mode", default="scalp", choices=["scalp", "swing", "longterm"])
    bt.add_argument("--window", type=int, default=375,
                    help="bars fed to the engine per evaluation (default matches production)")
    bt.add_argument("--min-confidence", type=int, default=80)
    bt.add_argument("--min-pass-points", type=float, default=50,
                    help="favourable move required to count as a pass")
    bt.add_argument("--eval-hours", type=float, default=24,
                    help="how long a signal stays live before expiring; scale this "
                         "with the timeframe or every daily-bar signal expires unresolved")
    bt.add_argument("--profit-pct", type=float, help="override settings.profitPct")
    bt.add_argument("--sl-pct", type=float, help="override settings.slPct")
    bt.add_argument("--step", type=int, default=1, help="evaluate every Nth bar")
    bt.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    bt.add_argument("--show", type=int, default=0, help="print the N most recent signals")
    bt.set_defaults(fn=cmd_backtest)

    ab = sub.add_parser("ab", help="compare strategy variants over identical bars")
    ab.add_argument("--symbol", default="NIFTY")
    ab.add_argument("--segment", default="INDEX")
    ab.add_argument("--interval", default="5m")
    ab.add_argument("--mode", default="scalp", choices=["scalp", "swing", "longterm"])
    ab.add_argument("--min-confidence", type=int, default=80)
    ab.add_argument("--min-pass-points", type=float, default=50)
    ab.add_argument("--step", type=int, default=1)
    ab.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    ab.set_defaults(fn=cmd_ab)

    ml = sub.add_parser("ml", help="fit and validate the learned signal filter")
    ml.add_argument("--symbol", default="NIFTY")
    ml.add_argument("--segment", default="INDEX")
    ml.add_argument("--interval", default="5m")
    ml.add_argument("--mode", default="scalp", choices=["scalp", "swing", "longterm"])
    ml.add_argument("--min-confidence", type=int, default=80)
    ml.add_argument("--min-pass-points", type=float, default=50)
    ml.add_argument("--step", type=int, default=1)
    ml.add_argument("--folds", type=int, default=4)
    ml.add_argument("--cached", action="store_true",
                    help="reuse the last collected dataset instead of replaying")
    ml.add_argument("--seeds", type=int, default=10,
                    help="rerun under N seeds to separate edge from luck (1 to skip)")
    ml.add_argument("--cost-pts", type=float,
                    help="override the round-trip cost, e.g. from `engine.cli costs`")
    ml.add_argument("--no-vix", action="store_true",
                    help="omit the volatility-regime features, to measure what they add")
    ml.add_argument("--with-smc", action="store_true",
                    help="splice in the smart-money columns; off by default because "
                         "measured against a run without them they add nothing")

    st = sub.add_parser("strategies",
                        help="replay each strategy in the split against the blended vote")
    st.add_argument("--symbol", default="NIFTY")
    st.add_argument("--segment", default="INDEX")
    st.add_argument("--interval", default="5m")
    st.add_argument("--mode", default="scalp", choices=["scalp", "swing", "longterm"])
    st.add_argument("--min-confidence", type=int, default=80)
    st.add_argument("--min-pass-points", type=float, default=50)
    st.add_argument("--step", type=int, default=1)
    st.add_argument("--jobs", type=int, default=8)
    st.add_argument("--min-trades", type=int, default=100,
                    help="below this a row is reported as unmeasured rather than read")
    st.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    st.set_defaults(fn=cmd_strategies)

    ct = sub.add_parser("costs", help="measure real round-trip cost from a live option chain")
    ct.add_argument("--symbol", default="NIFTY")
    ct.add_argument("--strikes", type=int, default=10, help="strikes each side of ATM")
    ct.add_argument("--lot-size", type=int, default=NIFTY_LOT_SIZE)
    ct.add_argument("--hold-hours", type=float, default=6.0,
                    help="average holding period, for pricing theta")
    ct.set_defaults(fn=cmd_costs)

    op = sub.add_parser("option-pnl",
                        help="re-price the backtest's trades as options, with theta and gamma")
    op.add_argument("--symbol", default="NIFTY")
    op.add_argument("--interval", default="5m")
    op.add_argument("--days-to-expiry", type=float, default=4.7)
    op.add_argument("--iv", type=float, default=10.0, help="implied vol in percent")
    op.add_argument("--spread", type=float, default=0.60, help="premium points of spread")
    op.add_argument("--lot-size", type=int, default=NIFTY_LOT_SIZE)
    op.add_argument("--strike-offset", type=float, default=0.0,
                    help="strike distance from spot in index points; 0 is ATM")
    op.add_argument("--resolved-only", action="store_true",
                    help="exclude expired trades (flatters the result; for comparison only)")
    op.add_argument("--sweep", action="store_true",
                    help="grid the result over implied vol and spread")
    op.set_defaults(fn=cmd_option_pnl)

    rg = sub.add_parser("regime", help="slice results by India VIX regime")
    rg.add_argument("--symbol", default="NIFTY")
    rg.add_argument("--interval", default="5m")
    rg.add_argument("--days-to-expiry", type=float, default=4.7)
    rg.add_argument("--spread", type=float, default=0.60)
    rg.add_argument("--lot-size", type=int, default=NIFTY_LOT_SIZE)
    # 16 and "strictly above" both match `live/decide.py`, so this reports the
    # gate the paper trader applies rather than a neighbouring one.
    rg.add_argument("--gate", type=float, default=16.0,
                    help="VIX level to test as a stand-aside threshold")
    rg.add_argument("--iv-scale", type=float, default=1.0,
                    help="weekly IV as a multiple of VIX; VIX is a 30-day measure")
    rg.add_argument("--with-filter", action="store_true",
                    help="also test the learned filter stacked on the gate")
    rg.add_argument("--keep", type=float, default=0.5, help="filter keep fraction")
    rg.add_argument("--seeds", type=int, default=10)
    rg.set_defaults(fn=cmd_regime)
    ml.add_argument("--no-opening-range", action="store_true",
                    help="collect data from the variant with the opening-range factor removed")
    ml.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    ml.set_defaults(fn=cmd_ml)

    sm = sub.add_parser("smc", help="replay the sweep / BOS / order-block setup")
    sm.add_argument("--symbol", default="NIFTY")
    sm.add_argument("--segment", default="INDEX")
    sm.add_argument("--interval", default="5m")
    sm.add_argument("--swing-span", type=int, default=2,
                    help="bars each side that confirm a swing; also the stop's swing window")
    sm.add_argument("--min-sweep", type=float, default=2.0,
                    help="points a sweep must clear the pool by")
    sm.add_argument("--stop-buffer", type=float, default=5.0,
                    help="points beyond the swing extreme for the stop")
    sm.add_argument("--max-risk", type=float, default=60.0,
                    help="skip setups whose stop is further than this")
    sm.add_argument("--min-rr", type=float, default=2.0,
                    help="reward multiple the target pool must be worth")
    sm.add_argument("--max-trades", type=int, default=1, help="trades per session")
    sm.add_argument("--sides", default="both", choices=["both", "long", "short"])
    sm.add_argument("--require-fvg", action="store_true",
                    help="only take setups whose displacement left an imbalance")
    sm.add_argument("--grid", action="store_true",
                    help="replay the setup's variants, to separate it from its parameters")
    sm.add_argument("--jobs", type=int, default=8, help="parallel replays for --grid")
    sm.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    sm.add_argument("--show", type=int, default=0, help="print the N most recent trades")
    sm.set_defaults(fn=cmd_smc)

    vc = sub.add_parser("vwap-cross",
                        help="replay the EMA-9 / VWAP cross that buys a call or a put")
    vc.add_argument("--symbol", default="NIFTY")
    vc.add_argument("--segment", default="INDEX")
    vc.add_argument("--interval", default="5m")
    vc.add_argument("--ema", type=int, default=9, help="EMA period crossing session VWAP")
    vc.add_argument("--rupee-stop", type=float, default=800.0,
                    help="the stop as stated, in rupees on one lot")
    vc.add_argument("--delta", type=float, default=0.52,
                    help="option delta used to turn the rupee stop into index points")
    vc.add_argument("--stop-pts", type=float,
                    help="set the stop in index points directly, ignoring --rupee-stop")
    vc.add_argument("--sr-lookback", type=int, default=20,
                    help="bars behind the support/resistance level used as the target")
    vc.add_argument("--min-rr", type=float, default=1.5,
                    help="refuse trades below this reward:risk; 0 measures the rule unfiltered")
    vc.add_argument("--sides", default="both", choices=["both", "long", "short"])
    vc.add_argument("--grid", action="store_true",
                    help="vary the delta behind the stop and the gate, across cores")
    vc.add_argument("--jobs", type=int, default=8, help="parallel replays for --grid")
    vc.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    vc.add_argument("--show", type=int, default=0, help="print the N most recent trades")
    vc.set_defaults(fn=cmd_vwap_cross)

    rs = sub.add_parser("research", help="test for conditional structure worth trading")
    rs.add_argument("--symbol", default="NIFTY")
    rs.set_defaults(fn=cmd_research)

    sw = sub.add_parser("sweep", help="test direction, levels and exit timing against v1")
    sw.add_argument("--symbol", default="NIFTY")
    sw.add_argument("--segment", default="INDEX")
    sw.add_argument("--interval", default="5m")
    sw.add_argument("--min-confidence", type=int, default=80)
    sw.add_argument("--step", type=int, default=1)
    sw.add_argument("--costs", default="index_points",
                    choices=REPLAY_COSTS, help=REPLAY_COSTS_HELP)
    sw.add_argument("--atr-target", type=float, nargs="*", default=[2.0, 3.0, 4.0],
                    help="ATR multiples to try for the target (stop gets half)")
    sw.add_argument("--jobs", type=int, default=8, help="parallel replays")
    sw.set_defaults(fn=cmd_sweep)

    tr = sub.add_parser("train", help="fit the filter on all history and save it for live use")
    tr.add_argument("--symbol", default="NIFTY")
    tr.add_argument("--segment", default="INDEX")
    tr.add_argument("--interval", default="5m")
    tr.add_argument("--keep-frac", type=float, default=0.2,
                    help="fraction of signals to take; sets the score threshold")
    tr.add_argument("--seed", type=int, default=7)
    tr.add_argument("--gate", type=float, default=16.0, help="shown in the next-step hint")
    tr.add_argument("--cached", action="store_true", help="reuse the last collected dataset")
    tr.add_argument("--no-vix", action="store_true",
                    help="omit the volatility-regime features")
    tr.add_argument("--out", help="where to write the model (default engine/var/filter.txt)")
    tr.set_defaults(fn=cmd_train)

    pp = sub.add_parser("paper", help="paper trade live: signals, strikes, simulated fills")
    pp.add_argument("--symbol", default="NIFTY")
    pp.add_argument("--interval", default="5m")
    pp.add_argument("--source", default="fyers",
                    help="fyers gives the option chain; others cannot price strikes")
    pp.add_argument("--gate", type=float, default=16.0,
                    help="stand aside when India VIX is above this")
    pp.add_argument("--min-confidence", type=int, default=80)
    pp.add_argument("--min-score", type=float,
                    help="override the filter threshold saved with the model")
    pp.add_argument("--no-filter", action="store_true",
                    help="run the raw v1 strategy with no learned filter")
    pp.add_argument("--model", help="path to a trained filter")
    pp.add_argument("--lots", type=int, default=1)
    pp.add_argument("--max-open", type=int, default=2)
    pp.add_argument("--no-shadow", action="store_true",
                    help="stop following the signals the filter declined")
    pp.add_argument("--every", type=int, default=120, help="seconds between ticks")
    pp.add_argument("--once", action="store_true", help="evaluate a single tick and exit")
    pp.add_argument("--report", action="store_true",
                    help="print a saved book without trading (use with --book)")
    pp.add_argument("--force", action="store_true", help="run even when the market is shut")
    pp.add_argument("--book", help="journal file (default engine/var/paper/<date>.json)")
    pp.set_defaults(fn=cmd_paper)

    cp = sub.add_parser("cross-paper",
                        help="shadow-trade the EMA 9 / VWAP cross, gated and ungated")
    cp.add_argument("--symbol", default="NIFTY")
    cp.add_argument("--interval", default="5m")
    cp.add_argument("--source", default="fyers")
    cp.add_argument("--ema", type=int, default=9, help="EMA period crossing session VWAP")
    cp.add_argument("--stop-pts", type=float,
                    help="stop in index points (default Rs 800 at delta 0.52)")
    cp.add_argument("--min-rr", type=float, default=1.5,
                    help="the floor the gated arm applies")
    cp.add_argument("--sr-lookback", type=int, default=20,
                    help="bars behind the level used as the target")
    cp.add_argument("--cost-pts", type=float, default=6.0,
                    help="round-trip cost deducted from net, matching the replay")
    cp.add_argument("--every", type=int, default=30, help="seconds between ticks")
    cp.add_argument("--once", action="store_true", help="evaluate a single tick and exit")
    cp.add_argument("--report", action="store_true",
                    help="print a saved book without trading (use with --book)")
    cp.add_argument("--force", action="store_true", help="run even when the market is shut")
    cp.add_argument("--book", help="journal file (default engine/var/cross/<date>.json)")
    cp.set_defaults(fn=cmd_cross_paper)

    po = sub.add_parser("positional", help="monthly stock momentum and ETF rotation: backtest, plan, review")
    po.add_argument("action", choices=["backtest", "plan", "review"])
    po.add_argument("--what", default="all", choices=["all", "allocation", "momentum", "rotation", "sectors"],
                    help="which strategy to backtest")
    po.add_argument("--start", default="2008-01-01")
    po.add_argument("--cash", type=float, default=0.0,
                    help="new rupees to invest; placed by buying only, never selling")
    po.add_argument("--holdings", help='JSON {"NIFTYBEES": units, ...} of what you hold now')
    po.add_argument("--save", action="store_true", help="record the plan in the forward book")
    po.add_argument("--refresh", action="store_true", help="re-download prices from Yahoo")
    po.set_defaults(fn=cmd_positional)

    dop = sub.add_parser("day-options", help="one-day options: fair straddle from VIX, rich/cheap check, journal")
    dop.add_argument("action", choices=["research", "check", "journal"])
    dop.add_argument("--symbol", default="NIFTY", choices=["NIFTY", "BANKNIFTY", "SENSEX"])
    dop.add_argument("--spot", type=float, help="index at 09:20")
    dop.add_argument("--vix", type=float, help="India VIX, previous close")
    dop.add_argument("--straddle", type=float, help="ATM CE + PE premium you can trade at")
    dop.add_argument("--live", action="store_true", help="read spot, VIX and straddle from the Fyers chain")
    dop.add_argument("--record", action="store_true", help="add the quote to the forward journal")
    dop.add_argument("--export", action="store_true", help="write the multipliers for the dashboard")
    dop.set_defaults(fn=cmd_day_options)

    fa = sub.add_parser("fyers-auth", help="daily Fyers login (tokens expire each day)")
    fa.add_argument("--auth-code", help="the code from the redirect URL")
    fa.set_defaults(fn=cmd_fyers_auth)

    args = p.parse_args(argv)
    logging.basicConfig(
        level=logging.INFO if args.verbose else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )
    load_env()
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
