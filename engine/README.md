# ScalpAI v2 — trading engine

Python backend that owns market data, indicators, signals, backtesting and
(later) execution. Runs on your own machine — no Vercel, no serverless. The
Next.js app becomes a read-only view over this.

Branch layout: `version-1.0` pins the v1 dashboard, `version-2.0` is this work.

---

## Setup

```bash
python3 -m venv .venv
.venv/bin/pip install -r engine/requirements.txt
```

Python 3.13. `pip` was missing from the system Python; `python3 -m ensurepip
--upgrade` fixes that if you rebuild the venv.

```bash
.venv/bin/python -m engine.cli status      # market open/closed
.venv/bin/python -m engine.cli probe       # which data providers work
.venv/bin/python -m engine.cli sync        # archive candles locally
.venv/bin/python -m engine.cli inventory   # what history is banked
.venv/bin/python -m engine.cli backtest --show 20
.venv/bin/python -m pytest engine/tests -q
```

---

## Market data

One `DataSource` contract, several providers, chosen by name. Swapping
providers is a config change.

| Provider | Cost | Intraday history | Options | Account |
|---|---|---|---|---|
| **yfinance** | free | rolling 60 days at 5m, 8 days at 1m | none | not needed |
| **Fyers** | free | 1m from 3 Jul 2017 | full chain | required |
| Groww | ₹499/mo | from 2020 | yes | required |

Two libraries commonly recommended for NSE data were tested and do **not**
work: `openchart` returns empty results and wrong symbol matches, and NSE's
`api/option-chain-indices` endpoint returns 404.

Groww is the most expensive of the three and has the shallowest history. Fyers
covers everything it does, for free, with six more years of minute data.

### Why the local archive exists

Every free provider serves a *rolling* window. yfinance drops 5-minute bars
older than 60 days permanently — that history is not retrievable later at any
price. `engine.cli sync` merges each pull into a SQLite store, so running it on
a schedule converts a disappearing window into history you own. Re-syncing an
overlapping range is idempotent.

Sources are ranked: a Fyers bar is never replaced by a yfinance one, so a plain
`sync` (yfinance by default) only fills gaps around Fyers history. Daily bars
keep one row per date even though the two providers timestamp them differently.
Only completed bars inside the 09:15–15:30 session are stored.

A weekly cron is enough (run from the repository root):

```
0 18 * * 6 cd /path/to/Scalpai && .venv/bin/python -m engine.cli sync
```

### Fyers setup

1. Open a Fyers account, create an app at <https://myapi.fyers.in/dashboard>
2. Put `FYERS_CLIENT_ID`, `FYERS_SECRET_KEY`, `FYERS_REDIRECT_URI` in `.env.local`
3. `python -m engine.cli fyers-auth` — **tokens expire daily**, so this is a
   morning ritual, not a one-off

The adapter talks to the v3 REST API directly rather than through the official
`fyers-apiv3` SDK, which hard-pins `aiohttp==3.9.3` (no Python 3.13 wheel, fails
to build) and pulls `aws_lambda_powertools` and therefore boto3 into what will
eventually be an order-placing process.

---

## Layout

```
engine/
├── data/          provider adapters, SQLite archive, IST + NSE holiday calendar
├── core/          strategy ported from app/lib/*.js, behaviourally identical
├── backtest/      replay, cost models, option re-pricing, one-day straddle fair value
├── research/      hypothesis tests with multiple-testing correction
├── ml/            signal features and the walk-forward-validated filter
├── live/          paper trading: live ticks, strike selection, the book
├── positional/    monthly ETF allocation, plus momentum and rotation research
├── tests/         the suite, much of it parity against the live JavaScript
└── cli.py
```

Commands: `status`, `probe`, `sync`, `inventory`, `serve`, `backtest`, `ab`,
`strategies`, `sweep`, `smc`, `vwap-cross`, `ml`, `costs`, `option-pnl`,
`regime`, `research`, `train`, `paper`, `cross-paper`, `positional`, `day-options`,
`fyers-auth`.
`python -m engine.cli <command> --help` lists each one's options.

### On the port

`core/` reproduces `indicators.js`, `signals.js`, `suggestion.js` and
`signalLog.js` exactly, pinned by tests that run the real JavaScript under Node
and diff the output. That matters because a backtest of an *approximation* of
your strategy tells you nothing about your strategy.

Most of the difficulty was JavaScript semantics, not trading logic: `toFixed`
rounds ties away from zero while Python uses banker's rounding, `Math.round`
breaks ties toward +∞, `String(12.0)` is `"12"` not `"12.0"`, `toLocaleString
('en-IN')` groups by twos above the last three digits, `{}` is truthy in JS and
falsy in Python, and `JSON.stringify` drops `undefined` keys. `core/jsnum.py`
carries these.

Two v1 behaviours are preserved even though they look like bugs: the EMA seeds
from the first value rather than an SMA, and the RSI uses a simple mean instead
of Wilder's smoothing. Both are worth revisiting — as measured changes, in
their own commits, so a port bug and a deliberate change stay distinguishable.

---

## Open-source AI stack

The AI that decides trades is not a language model, and the part that matters
runs comfortably on CPU. No GPU is required for any of it.

| Layer | Tool | RAM | Role |
|---|---|---|---|
| Trade confidence | **LightGBM** + scikit-learn | <1 GB | Replaces the hand-tuned confidence formula with a probability calibrated on real graded outcomes |
| News sentiment | **FinBERT** (110M) | ~2 GB | Veto gate — blocks longs into hostile news |
| Chat / journaling | **Qwen2.5 7B** or **Llama 3.1 8B**, Q4 via Ollama | ~6 GB | Explaining and reviewing, never in the execution path |

LightGBM is the one that earns its keep. `suggestion.py` currently derives
confidence from `42 + agreement * 35 + |margin| * 4`, capped at 90, and the
80-point logging threshold inherits that formula's arbitrariness. Those
constants were chosen by hand and have never been validated against outcomes.

Keep the LLM out of the trading loop permanently — it is non-deterministic, and
an unattended order path needs decisions that are reproducible and auditable.

### System requirements

Measured against this machine: 32 vCPU AMD EPYC 7763, 30 GB RAM, 218 GB free,
**no GPU** (virtio display only).

| Workload | Verdict |
|---|---|
| LightGBM / XGBoost training | Trivial. Seconds on 32 cores, well under 1 GB |
| FinBERT inference | Fine. ~50–100 ms per headline on CPU |
| 7–8B LLM, Q4 | Fine. ~10–15 tok/s |
| 14B LLM, Q4 | Usable. ~5–8 tok/s |
| 32B LLM, Q4 | Painful. ~2–3 tok/s, ~20 GB |
| 70B | Won't fit — needs ~40 GB |

CPU inference is bottlenecked by memory bandwidth rather than core count, and
this is a VM slice, so treat the token rates as estimates until benchmarked.

Not installed yet, deliberately, to keep the environment light — add them when
the relevant phase starts:

```bash
.venv/bin/pip install transformers torch --index-url https://download.pytorch.org/whl/cpu
curl -fsSL https://ollama.com/install.sh | sh && ollama pull qwen2.5:7b
```

---

## Backtesting

```bash
.venv/bin/python -m engine.cli backtest --symbol NIFTY --interval 5m --show 20
.venv/bin/python -m engine.cli backtest --min-confidence 85
.venv/bin/python -m engine.cli option-pnl          # the same signals priced as option buys
```

The replay hands the engine the same 5-day trailing window production requests
and grades with the same `evaluate_signal_outcome` used on live signals, so the
backtest number and the live number are directly comparable.

Costs are modelled, not ignored. A scalp targeting fifty index points is
working with roughly 0.2% of notional, which is the same order of magnitude as
its own round-trip cost, so a cost-free backtest answers a different question
than the one being asked. Models cover option-buy, equity intraday and equity
delivery with STT, exchange fees, SEBI turnover, stamp duty, GST and spread.

Where a single bar contains both target and stop, the stop wins. Intrabar
ordering is unknown, and assuming the favourable fill is the standard way a
backtest flatters itself.

### Current result: a real but too-thin edge

> **Superseded (20 Nov 2026).** The numbers in this section and below were
> measured while the replay stamped each signal at its bar's *start*, so grading
> could resolve a trade on the bar that produced it. With signals stamped at
> the bar's close, the same replay gives a profit factor of **1.08** (was 1.21)
> and **−3.63** net points per trade (was −0.35): 1,342 resolved, 40% win rate,
> max drawdown 5,921 points. Later sections' figures, and the trained filter,
> rest on the old replay and should be re-run (`ml`, then `train`) before
> they are relied on.

On the full 5-minute archive — 168,177 bars, 21 Jul 2017 to 11 Aug 2026:

```
signals logged    1494        win rate          42%
resolved          1356        avg win           +78.3 pts
                              avg loss          −46.4 pts
profit factor     1.21        gross/trade       +5.65 pts
max drawdown      3402 pts    cost/trade        −6.00 pts
                              net/trade         −0.35 pts
```

The number that matters is the profit factor of **1.21 gross**. The indicators
do carry signal; over nine years they extracted about 7,660 index points. Costs
took 8,140. The strategy is not wrong about direction — it is too small to
survive its own friction.

That distinction changes what "improve the strategy" means. Break-even needs
either 6% more gross per trade or 6% fewer trades at the same quality, so
**cutting bad trades is worth more than finding a new signal**.

Longer timeframes on the same code, for reference:

| Timeframe | Mode | Trades | Period | Win rate | Profit factor | Net pts/trade |
|---|---|---|---|---|---|---|
| 5m | scalp | 1,356 | 9 years | 42% | 1.21 | −0.35 |
| 1h | scalp | 292 | 23 months | 36% | 0.92 | −12.4 |
| 1d | swing | 1,235 | 19 years | 37% | 0.99 | −6.5 |
| 1d | longterm | 1,150 | 19 years | 47% | 1.02 | −3.5 |

One supporting observation that motivated everything below: **raising the
confidence threshold does not help.** Results are flat from 75 through 90. If
`vote_from_factors` ranked signals by quality, the 90+ subset would outperform.
It does not, so the number reads like a confidence without behaving like one —
and that is a fixable problem rather than an absence of edge.

---

## Strategy variants

```bash
.venv/bin/python -m engine.cli ab      # v1 vs variants over identical bars
```

Variants live behind `StrategyFlags` rather than as edits to the strategy, so
the default path stays byte-identical to v1 and the parity tests keep meaning
what they say. A failing parity test is then always a port bug, never an
intentional change hiding in the same diff.

### Removing the opening-range factor makes things worse

The research below finds no directional edge in opening-range breaks
(mean ≈ 0.0003%, p = 0.99), which looked like a clear case for deleting the
factor. Measured over the same 168k bars, it is not:

| | v1 | opening range removed |
|---|---|---|
| trades | 1,356 | 1,298 |
| win rate | 42.0% | 41.0% |
| gross pts/trade | +5.65 | +5.16 |
| **net pts/trade** | **−0.35** | **−0.84** |
| profit factor | 1.21 | 1.19 |
| max drawdown | 3,402 | 4,054 |

The factor is not a directional predictor, and it is also not noise. It votes
`HOLD` while price sits inside the opening range, which damps confidence on
setups that have not yet chosen a side, and removing that damping lets worse
trades through. The learned filter independently agrees: `or_pos` is its third
most useful feature.

The general lesson is worth more than the specific result. A univariate test
answers "does this predict direction on its own", which is not the question
"does removing this from a multi-factor vote help".

---

## Splitting the vote into strategies

`engine/core/strategies.py`, mirrored by `app/lib/strategies.js` and diffed with
zero tolerance in `test_strategies_parity.py`. Served by `/analysis` beside the
call, and shown as a four-row panel under each index scalp on the dashboard.

The blended vote reports one number, which hides which kind of edge is talking.
A BUY built from "bounced off support, RSI oversold" is a bet that the range
holds; the same BUY built from "broke the opening range, holds above VWAP" is a
bet that it breaks. Blended, a disagreement between the two comes out as low
confidence — indistinguishable from nothing happening. On a recent 5-minute bar:

| | call | agreement | factors |
|---|---|---:|---:|
| **blended** | **HOLD** | **50%** | 9 |
| Momentum — MACD, EMA, drift | SELL | 85% | 2 |
| Mean reversion — RSI, Bollinger, S/R | BUY | 90% | 3 |
| Session — VWAP, opening range, volume | SELL | 85% | 3 |
| Imbalance — fair-value gaps | BUY | 89% | 1 |

The HOLD is not indecision. It is two strategies buying against two selling, and
that is only visible once the vote is split.

The partition is enforced rather than assumed: every factor lands in exactly one
bucket, `unassigned` is returned rather than swallowed, and a test pins it at
zero on the NIFTY scalp path. The day's change votes in momentum only — counted
four times it would make all four agree for a reason unrelated to what they
measure.

**Three caveats, and they matter more than the table.** Each strategy is scored
by the same `vote_from_factors` with no re-tuned weights or thresholds, so:

1. **The subsets are unbalanced, because v1's weights are.** Reversion can reach
   a margin of 6 — a support zone alone is weight 4 — where momentum tops out at
   2. So the blended vote is structurally dominated by reversion and session.
   That is a fact about v1's hand-chosen constants, not a finding about markets,
   and it is a candidate for the same treatment the stop floor got.
2. **Agreement rises as a subset shrinks.** Confidence is
   `42 + agreement * 35 + |margin| * 4` where `agreement = |margin| / total`, so
   two factors that agree score the same 85% that eight need. The panel prints
   the factor count next to every percentage for this reason, and calls the
   number agreement rather than confidence — the same choice the trend panel
   makes, for the same reason.
3. **None of the four has been backtested on its own.** Only the blended call has
   a measured cost model, the VIX gate and the fitted filter behind it. These
   read the tape; they do not call it, and the UI says so.

Re-tuning per strategy would fix (1) and (2) at the cost of four unmeasured
parameter choices stacked on an unmeasured split, and would stop the numbers
being comparable to the blended call or to each other. So measure first.

### Each strategy replayed on its own

```bash
.venv/bin/python -m engine.cli strategies              # all five, in parallel
.venv/bin/python -m engine.cli strategies --step 4     # a quarter of the bars
```

`StrategyFlags(strategy="momentum")` restricts the vote to one subset, so the
existing variant harness measures it with no new plumbing — same replay, same
grading, same cost model, production flags throughout. 168,591 bars at
`--step 4`, confidence ≥ 80, volatility stop floor:

| | trades | win% | gross | net | PF | net vs blend |
|---|---:|---:|---:|---:|---:|---:|
| **blended (all factors)** | 2,174 | 32.0 | +3.25 | **−2.75** | 1.21 | base |
| Mean reversion | 13,948 | 36.0 | **+4.04** | **−1.96** | 1.19 | **+0.80** |
| Momentum | 3,154 | 20.0 | +0.31 | −5.69 | 1.02 | −2.93 |
| Imbalance | 8,462 | 27.0 | +0.96 | −5.04 | 1.06 | −2.28 |
| Session | 7,434 | 25.0 | **−0.46** | −6.46 | 0.97 | −3.71 |

**Mean reversion is the only subset that beats the blend**, on gross and net
both, and it is the only one whose win rate exceeds it. Everything the blend
adds to it — momentum, session, imbalance — is dilution by this measure.

**Session is gross-negative.** It loses 0.46 points a trade *before* the 6-point
round trip, at a profit factor of 0.97, and it carries weight 4 in the blend
(VWAP 2, opening range 2). That is the largest single thing this table found.

**Momentum barely exists.** +0.31 gross at PF 1.02 over 3,154 trades is
indistinguishable from a coin, which is consistent with the edge research
finding no tradeable intraday drift.

Three things this table does **not** say.

*The trade counts are not comparable, and the reason is caveat (2) above.*
Confidence is `42 + agreement * 35 + |margin| * 4`, so a two-factor subset
clears 80 whenever both factors agree while the blend needs eight to line up.
Reversion firing 6.4× more often than the blend is that arithmetic, not a wider
edge. Read gross per trade, win rate and profit factor, which are per-trade;
`total` and `maxDD` scale with count and are not cross-comparable at all.

*A subset losing alone does not mean the blend is better without it.* The
opening-range factor is the case already documented above: no directional edge
univariately, gross-negative inside session here, and **removing it from the
blend still costs 0.49 net points a trade**, because voting HOLD inside the
range damps confidence on setups that have not picked a side. A factor can be
worthless as a strategy and load-bearing as a brake. Session's -0.46 is a
reason to test removing it, not a result about removing it.

*Nothing here is tradeable.* Every row is net-negative, the learned filter is
not applied, and this is five arms on one archive. The next question is whether
the filter over reversion-only beats the filter over the blend, since the filter
is where the measured edge actually lives.

---

## Learned signal filter

```bash
.venv/bin/python -m engine.cli ml               # collect, train, validate
.venv/bin/python -m engine.cli ml --cached      # reuse the dataset (fast)
```

Replaces the hand-tuned confidence with a LightGBM model fit on 37 features
extracted at signal time, trained on the strategy's own graded outcomes. It
does not predict the market; it predicts which of *this strategy's* signals
reach target, so the rest can be skipped.

Validation is chronological and expanding: fold *k* trains on everything before
a cut date and tests after it. The keep-threshold is a quantile of the
**training** predictions, never the test set — choosing it on test data is the
easiest way to leak the answer and the hardest to notice afterwards.

### Result

Out-of-sample AUC is **0.528**, which is barely above chance. Taken alone that
reads as failure, and the economics still improve sharply:

| Keep | Trades | Win rate | Gross/trade | Net/trade |
|---|---|---|---|---|
| all (baseline) | 956 | 41.0% | +4.21 | **−1.79** |
| top 50% | 483 | 44.1% | +9.20 | **+3.20** |
| top 40% | 344 | 43.9% | +11.86 | +5.86 |
| top 30% | 196 | 44.9% | +12.60 | +6.60 |
| top 20% | 94 | 46.8% | +13.13 | +7.13 |

Win rate moves only 3 points while gross more than doubles, which says the
model is selecting for **payoff rather than direction** — it is finding setups
where the fixed target/stop geometry is favourable, not calling the market
better. That is a weaker claim than "it predicts winners", and it is the claim
the data actually supports.

Two checks before believing it. Across 10 seeds, every keep-fraction stays
positive (top 50%: +1.62 to +3.09, 10/10 positive), so the result is not a
lucky draw. And by fold:

| Fold | Period | Train | AUC | Baseline | Filtered |
|---|---|---|---|---|---|
| 0 | Apr 2020 – Jan 2021 | 400 | 0.452 | −7.86 | **−9.95** |
| 1 | Jan 2021 – Feb 2022 | 639 | 0.576 | −2.60 | +5.30 |
| 2 | Feb 2022 – Feb 2024 | 878 | 0.566 | +4.01 | +11.76 |
| 3 | **Feb 2024 – Aug 2026** | 1,117 | 0.549 | −0.69 | **+8.08** |

Fold 0 is a genuine failure — the filter made a bad period worse, on the
smallest training set and with sub-chance AUC. That the failure is at the
*start* rather than the end is the encouraging direction: it looks like a
learning curve, not a decaying edge. Fold 3 is the current regime and the only
one that speaks to switching this on today; it holds at +5.31 to +11.30 across
all 10 seeds.

### What this does not establish

* 130 trades in the deployable fold. Meaningful, not conclusive.
* Fold 0 shows the filter needs roughly 600+ graded trades before it helps.
* Backtest, not live. Nothing here has met a real spread.

---

## What a round trip really costs

```bash
.venv/bin/python -m engine.cli costs                  # measure a live chain
.venv/bin/python -m engine.cli option-pnl --sweep     # re-price the backtest
```

Everything above is denominated in index points, but the index is not
tradeable. The execution vehicle is a weekly option, and until its cost is
measured the whole result rests on an assumed 6 points per round trip.

### Measuring the chain

Measured on a live NIFTY weekly chain (18 Aug 2026 expiry, 4.7 days out,
India VIX 11.4), for strikes with delta between 0.35 and 0.70:

| | |
|---|---|
| median spread | 0.60 premium pts |
| median statutory charges | 0.83 premium pts |
| median delta | 0.52 |
| **round trip** | **2.75 index pts** |

The conversion is the part worth internalising: **premium points divide by
delta to become index points.** At delta 0.52, every premium point of cost is
about two index points. A 0.60-point spread that looks trivial against a
78-point average win is really 1.15 index points before any fee.

One correction was needed to get this right. The chain reports a futures price
of 24,467 while put-call parity across all 21 strikes gives 24,438 — the
reported figure belongs to a different contract. Feeding the wrong forward to
the solver split call and put implied vols apart (6–8% against 10–15%) and
biased every delta. `forward_from_parity` recovers the right one, after which
both sides agree at 9–11%, consistent with VIX at 11.4.

### Re-pricing the trades as options

A scalar cost cannot represent an option, because the instrument is nonlinear
in two directions at once:

* **Theta** bleeds the position while held — a cost the index-points backtest
  cannot see at all.
* **Gamma** pays the buyer. A winning move earns more than `delta x move`
  because delta grows into it, and a losing move costs less for the same
  reason.

So `option-pnl` prices each of the 1,494 trades at entry and at exit with
Black-76, using its actual holding period. Median hold is 1.4 hours, which
matters: an assumed six-hour hold overstates theta roughly fourfold.

| Per trade, in index points | |
|---|---|
| theta | −5.06 |
| gamma | **+6.66** |
| spread + charges | −2.86 |
| **net effect of using options** | **−1.26** |
| index-points gross | +6.32 |
| **option net** | **+5.07** |

Gamma more than covers theta. The effective all-in cost is about **1.3 index
points, not 6.0** — because this strategy's payoff shape (+78 average win
against −46 average loss) is exactly what long convexity rewards.

Expired signals are included. They are the trades that sat there decaying and
paid nothing, and dropping them — as an earlier version of this did — removes
the worst cases and flatters the answer.

### Correction: that number was measured in the wrong regime

The +5.07 above prices every trade at one snapshot's 10% implied vol — a calm
day in August 2026. Nine years of trades did not happen in August 2026.

Pricing each trade at the India VIX that actually prevailed on its date
reverses the conclusion:

| VIX regime | Trades | Share | Index pts | Option pts |
|---|---|---|---|---|
| below 12 | 57 | 3.8% | −5.43 | **−10.02** |
| 12–14 | 163 | 10.9% | +12.35 | **+9.17** |
| 14–18 | 421 | 28.2% | +6.38 | +1.50 |
| 18–25 | 548 | 36.7% | +2.87 | −4.63 |
| above 25 | 305 | 20.4% | +11.43 | −3.58 |

*(weekly IV taken as 0.85 x VIX, the ratio measured on the live chain: 9.7%
against VIX 11.4)*

**The strategy's signals cluster in exactly the regimes where options are
expensive.** Fifty-seven percent of trades fire above VIX 18, and those lose
money as options no matter how good the index-point call was. The
index-points column stays positive throughout; the option column does not.
That gap is the cost of the instrument, and it is regime-dependent.

The bottom row of the earlier sensitivity table was not hypothetical. It was
where most of the trades actually lived.

Note also that **below 12 is bad too**, and not because of cost — the
index-point P&L is itself negative there. Dead-calm tape gives the signals
nothing to catch. The strategy needs movement to be right and cheap options to
get paid, and those two conditions overlap in a narrow band.

For reference, the sensitivity that produced this, holding realised moves
fixed and varying implied vol:

| IV | spread 0.30 | 0.60 | 1.20 | 2.00 |
|---|---|---|---|---|
| 8% | +8.34 | +7.74 | +6.54 | +4.95 |
| 10% | +5.66 | **+5.07** | +3.87 | +2.28 |
| 14% | +1.63 | +1.04 | −0.16 | −1.75 |
| 18% | −1.58 | −2.17 | −3.37 | −4.95 |
| 25% | −6.38 | −6.97 | −8.16 | −9.74 |

**Break-even is around 14% implied vol.** Below it the strategy is a buyer of
cheap convexity; above it, it is paying for movement it does not get.

Shorter-dated options score better (+12.97 at half a day against +5.07 at 4.7
days) because gamma concentrates near expiry. Treat that with suspicion: on
expiry day the constant-vol assumption breaks down, and holds routinely exceed
the option's remaining life.

---

## Regime gate plus filter

```bash
.venv/bin/python -m engine.cli regime --iv-scale 0.85 --with-filter
```

Standing aside above VIX 14 and keeping the top half of the filter's picks, on
out-of-sample trades only:

| | Trades | Net/trade | Total |
|---|---|---|---|
| neither | 956 | −1.67 | −1,600 |
| gate only | 130 | +7.86 | +1,022 |
| filter only | 477 | +2.13 | +1,016 |
| **both** | **57** | **+37.53** | **+2,139** |

They stack rather than overlap, which makes sense — they filter on different
things. The gate asks whether the instrument is cheap; the filter asks whether
the setup is good.

### Checking whether 57 trades means anything

A large mean over a small sample is the most common way a backtest lies, so:

```
mean                 +37.53      median               +58.31
winners              31/57 (54%) mean without best 3   +21.38
by year   2021:+32(6) 2022:+70(1) 2023:+12(16) 2024:+72(11) 2025:+25(14) 2026:+61(9)
```

The median sits *above* the mean, so the result is not a few lucky winners
carrying a mass of losers — if anything a few large losers drag the average
down. Removing the best three trades still leaves +21.38. All six years are
positive.

It is also not knife-edge on the gate level, which would suggest a threshold
fitted to noise. Sweeping it gives a plateau:

| Gate | Trades | Net/trade | Total | Net/trade at IV = 1.0 x VIX |
|---|---|---|---|---|
| 12 | 15 | −4.17 | −63 | — |
| 13 | 29 | +25.00 | +725 | — |
| 14 | 57 | +37.53 | +2,139 | +34.48 |
| 16 | 128 | +21.21 | +2,715 | +18.48 |
| 18 | 160 | +18.51 | +2,962 | +15.82 |

Anywhere from 13 to 18 works, trading per-trade edge against trade count, and
it survives the pessimistic assumption that weekly IV equals VIX outright.
Gate 16–18 is the more practical setting: roughly 21–27 trades a year instead
of 9, at a still-large per-trade edge.

### What this is worth, concretely

At gate 18: ~27 trades a year at +18.5 index points, which at delta 0.52 on a
75-unit lot is about **₹21,600 per year per lot**. Real, but small enough that
execution quality and a single bad fill matter. This is not a strategy that
tolerates sloppiness, and the trade count is low enough that a bad quarter
tells you very little.

### Still not modelled

* **Vega.** Implied vol is held constant from entry to exit. A vol crush after
  a directional move is common and would eat into the gamma gain.
* **The VIX proxy.** VIX is a 30-day measure applied to weeklies, at a fixed
  0.85 ratio taken from one calm chain. In stress the weekly term structure
  inverts and weekly IV exceeds VIX, so the high-VIX buckets are flattered
  here — which strengthens the case for the gate rather than weakening it.
* Spread is held at 0.60 premium points across all regimes. It widens in
  stress, again penalising the buckets the gate already excludes.
* Closing quotes, measured with the market shut, at one point in a calm
  regime. Depth past one lot is unmeasured.

---

## Changing the strategy

```bash
.venv/bin/python -m engine.cli sweep --jobs 6 --atr-target 2.0 2.5 3.0 4.0
```

Everything up to here left v1's decision logic alone and filtered its output.
This section changes the logic itself. Three candidates, chosen because each
attacks something the earlier measurements pointed at rather than because it
sounded plausible.

### First, an accounting fix

`summarize` used to discard signals that ran their window out without touching
either level. Those trades paid the spread and got nothing, so dropping them
flatters the result — and worse, it makes a time-based exit unmeasurable, since
a shorter window converts resolutions into exactly the expiries being deleted.
`count_expired` settles them at the prevailing price instead.

It moves the baseline from **−0.35 to +0.32** net points per trade over 1,494
trades. The expired trades were slightly profitable on average, which is not
what I expected. The old default is kept so earlier numbers here still mean
what they said.

### What the sweep found

Full archive, 168,180 bars, every trade counted, 6 index points of cost:

| Variant | Trades | Win% | Net/trade | Total | PF | Max DD |
|---|---|---|---|---|---|---|
| v1 baseline | 1,494 | 42 | +0.32 | +482 | 1.25 | 3,383 |
| ATR target 2.0x | 948 | 41 | +1.62 | +1,540 | 1.39 | 2,171 |
| ATR target 3.0x | 1,373 | 40 | +0.59 | +811 | 1.29 | 3,452 |
| **v1 + long only** | **600** | **45** | **+5.17** | **+3,105** | **1.46** | **858** |
| ATR 4.0x + long only | 600 | 42 | +3.53 | +2,120 | 1.40 | 1,171 |

**Dropping short signals is worth more than anything else tried here**, and the
drawdown result is the more interesting half: 3,383 points down to 858, a
four-fold reduction, while total profit rises six-fold. That is a different risk
profile, not just a bigger number.

The mechanism is plausible. RSI and Bollinger are mean-reversion factors, so
they call "overbought, sell" continuously in an uptrend and get run over.

ATR-scaled levels help the full strategy (+1.30 at 2.0x) but **stop helping once
shorts are gone** — every ATR variant combined with long-only is worse than
plain v1 levels combined with long-only. Reading the trade counts explains it:
ATR scaling improves the baseline mostly by refusing trades (1,494 down to 948),
and long-only refuses a better-chosen subset. They are two solutions to the same
problem, and the cruder one wins.

### Time exits: a clean negative

Closing at market after N hours if neither level is reached:

| Window | 30m | 1h | 2h | 4h | 8h | 24h |
|---|---|---|---|---|---|---|
| all signals | −0.91 | −1.59 | −1.87 | −0.31 | −0.50 | **+0.32** |
| long only | +0.12 | +0.41 | +0.36 | +1.09 | +2.03 | **+5.17** |

Monotonic and unambiguous: longer is better, and the inherited 24-hour window
is the best of the six. The hypothesis was that a scalp sitting for hours is
dead money; the data says those positions are where the profit is.

**This conclusion is measured in index points and does not transfer to options
unchanged.** A flat six-point cost does not care how long a position is held; a
bought option does, and median hold is 0.92 hours against a mean of 4.27. The
long tail that pays in index terms is the same tail that bleeds theta. Re-run
this against `option_buy` before believing it either way.

### VIX as features rather than a gate

The gate stands aside above a threshold, which throws away the information that
14 after a stressed month is not 14 after a quiet one. Three columns instead —
the level, its ratio to the trailing month, and its position within the trailing
year — all built from closes strictly before the trade's own day.

| | AUC | keep 40% | recent fold | seeds positive |
|---|---|---|---|---|
| without VIX | 0.528 | +5.86 | +8.08 | 10/10 |
| **with VIX** | **0.534–0.554** | **+10.04** | **+9.01** | **10/10** |

The three VIX columns land at 3rd, 6th and 8th by importance, about 14% of the
total between them — the largest thematic block in the model. Fold 0 still
fails, consistent with the filter needing roughly 600 graded trades before it
helps.

### Stacking everything, out of sample

| | Trades | Win% | Net/trade |
|---|---|---|---|
| baseline | 956 | 41.0 | −1.79 |
| long only | 357 | 44.3 | +3.55 |
| gate ≤ 16 | 257 | 42.0 | +0.27 |
| filter top 50% | 503 | 43.7 | +3.26 |
| gate + filter | 159 | 48.4 | +11.43 |
| **long + gate + filter** | **72** | **54.2** | **+19.43** |

### Why long-only is a candidate and not a conclusion

Three reasons to hold it at arm's length, in increasing order of seriousness.

It was **discovered in the data it is measured on**. Unlike the learned filter,
nothing here is walk-forward — the split was found by looking, and then scored
on the same nine years.

**NIFTY roughly tripled over the sample.** A long bias in a bull market is
expected to look good, and this test cannot separate the strategy's skill from
the market's drift.

**It fails in the current year.** Long-only is positive in 7 of 10 years, but
2026 runs at −10.30 per trade while shorts run at +12.28 — the split inverts,
and 2017 inverts too. Stacked with the gate and filter it leaves 4 trades in
2026 against 15 for gate-plus-filter alone, which returned +39.52 each.

So: ship the VIX features, which are validated walk-forward and improve every
fold. Treat long-only as the most promising lead on the list and the one most
likely to be an artifact, and do not switch it on because of a table.

---

## Paper trading

Everything above is measurement on archived bars. This is the part that runs
against the live market, and it exists to find the gap between the backtest and
reality before any money is involved.

```bash
./engine/paper_day.sh              # run once, a few minutes before the open
```

That checks the four things that silently ruin a session — an expired Fyers
token, stale candles, a missing model, market status — fixes what it can, and
stops with an instruction for what it cannot. `--dry-run` checks without
starting. The pieces are also available separately:

```bash
.venv/bin/python -m engine.cli fyers-auth              # tokens die overnight
.venv/bin/python -m engine.cli train --cached          # fit and save the filter
.venv/bin/python -m engine.cli paper --gate 16         # 9:15 to square-off
```

### Why the engine now trades geometry v1 never allowed

A 108-point NIFTY day produced 22 directional votes and zero trades. Neither
the VIX gate nor the filter was responsible — every call died on v1's
risk:reward viability check, driven by one constant:

```346:349:engine/core/suggestion.py
    min_rr = settings.get("minRR", 1.2 if mode == "longterm" else 1.5)
    min_stop_pct = (
        flags.min_stop_pct if flags.min_stop_pct is not None
        else 0.01 if mode == "longterm" else 0.005 if mode == "swing" else 0.002
```

0.2% of price is a 48.7-point stop on NIFTY at 24,350, against a 5-minute ATR
of 22. Since a setup is only viable when reward clears `floor × minRR`, it
silently demands 73 points of room. Available room that day: 0.7 to 49.5.

Removing it and taking everything is much worse — 1,491 trades become 4,994
while gross falls from +6.41 to +3.58 and net from +0.41 to −2.42. Gross
declining monotonically is the tell: the extra setups are genuinely poorer.

Removing it and letting the **filter** choose from the wider pool is better
than either:

| | v1 floor | ATR floor |
|---|---|---|
| training samples | 1,354 | 4,743 |
| out-of-sample AUC | 0.548 | **0.612** |
| per-fold AUC | 0.488 – 0.588 | 0.600 – 0.614 |
| samples surviving the gate | 384 | 2,368 |

Under the gate at the top 20%, the recent fold runs **+13.33 per trade over 86
trades, positive under all six seeds**. The whole-period average is thin
(+2.97) because the two earliest folds are negative, so this is a bet that the
recent regime persists — stated plainly rather than buried.

The decisive argument is not the average. It is that v1's floor leaves 384
samples once the gate is applied, which is too few to validate honestly: the
configuration that ran before this could not be checked at all.

Expect roughly 50 trades a year rather than 26.

### The configuration, and why

**VIX gate at 16, learned filter at the top 20%, both directions,
volatility-scaled stop floor, 24-hour maximum hold.** See above for why the
floor changed and what it is worth.

Long-only tested better over the full nine years (+19.43 stacked, against
+11.43) and is implemented behind `StrategyFlags(long_only=True)`, but it is
**off**. It was found by looking at the same data it scores on, NIFTY tripled
across the sample, and it loses money in 2026 — the year that matters most for
a run starting now. Switching it on would also cut this year's trade count from
15 to 4, which is the wrong direction when the whole problem is too few trades
to learn from.

`paper` ticks every two minutes. Each tick reads live 5-minute bars, India VIX
and the option chain, runs the same decision path as the backtest, and — when a
signal survives both gates — picks a real strike and records what it would have
paid. No order reaches a broker.

```
10:42:05  nifty 24,410.2  vix 12.80  BUY  c= 86 s=0.512  ENTER  bought CE 24400 @ 118.35 (target 24530 / stop 24340)
11:58:05  nifty 24,533.9  vix 12.74  HOLD c= 41 s=  -      .    no directional call
          closed NSE:NIFTY2682124400CE target @ 171.20  ->  Rs +3,908
```

The book is written to `engine/var/paper/<date>.json` after every tick, so the
process can be killed and restarted mid-session without losing state. Review a
finished day with `paper --report --book engine/var/paper/2026-08-14.json`.

### Following the trades it refused

At roughly twenty trades a year through the gate, a paper run that records only
what the filter *took* is close to useless — weeks pass with an empty book, and
the evidence about whether the filter is right lives entirely in the signals it
turned down.

So declined signals are followed too, as a **shadow book**: same strike, same
quoted fills, same grading, kept in separate lists and never counted as
results. At the end of a session you get both, and a scorecard comparing them:

```
  paper results
  closed trades     1   (0 still open)
  net               Rs +3,908

  declined signals, followed but not counted
  closed trades     4   (1 still open)
  net               Rs -2,140

  filter scorecard
    took       1 trades  Rs +3,908
    declined   4 trades  Rs -2,140
    the trades it took ran Rs 4,443 better each than the ones it refused
    (far too few trades to mean anything yet)
```

That last line stays until there are thirty trades between the two books,
because a scorecard on three trades invites exactly the wrong conclusion.
`--no-shadow` turns it off.

### What makes the paper number honest

The temptation in a paper runner is to make it agree with the backtest. These
choices all push the other way:

* **Entry fills at the ask, exit at the bid.** Never the mid. Filling at the mid
  would beat live trading by roughly half a spread per leg, invisibly.
* **Exits are graded by `evaluate_signal_outcome`** — the same function the
  backtest and the live dashboard use. The stop wins on a bar that contains both
  levels, because intrabar ordering is unknowable.
* **Statutory charges are applied** on top of the spread, and the round trip is
  reported in index points so a paper day sits directly alongside the backtest's
  per-trade figures.
* **A strike that falls out of the fetched chain is marked to Black-76**, less
  half the entry spread, rather than being frozen at its last known price.
* **Declined ticks are logged too.** The skips are the evidence for whether the
  gate is set right; a log of only the entries cannot answer that.

### Where it deliberately differs from the backtest

The gate reads the **current** VIX print, while the backtest used the previous
day's close — daily VIX history was all that was available offline. Live, the
number is on the screen, so using it is both more accurate and what a real
system would do. The gate is a coarse threshold, so the two rarely disagree.

Strike choice is also new. The backtest assumed a fixed offset from the money;
here the strike is chosen from the live chain by delta (0.35–0.70) with volume
required, and among those the cheapest round trip in index-point terms wins.

### What a paper run can and cannot tell you

It can tell you whether signals fire at the rate the backtest implies, whether
the strikes are liquid when you need them, and what the spread actually costs at
the moment of entry rather than at a calm close.

It cannot tell you whether the edge is real. At roughly 27 trades a year through
the gate, a month of paper trading is a handful of trades — far too few to
confirm or refute anything. Treat it as a test of the plumbing and the cost
assumptions, not of the strategy.

---

## Edge research

```bash
.venv/bin/python -m engine.cli research --symbol NIFTY
```

Different in kind from the backtest. The backtest asks "does this strategy make
money"; this asks "is there any conditional structure worth building a strategy
around". Measuring the conditional distribution first is what stops rules being
fitted to noise.

Every test reports sample size, effect size and a 95% confidence interval, not
just a p-value — on nineteen years of data an effect can be highly significant
and still far too small to survive costs. Fifty hypotheses are tested, so the
bar is Bonferroni-corrected to p < 0.001; at plain p < 0.05 you would expect
two or three false positives by construction.

### What it found

Most of the usual suspects are empty: weekday effects, month effects, gap
continuation, streak reversal and opening-range breakout all fail to clear the
corrected bar.

The opening-range result looked like an immediate fix for v1, since
`suggestion.py` votes on breaks of the opening range. Backtesting the removal
showed the opposite (see above) — a univariate test cannot answer what a factor
contributes inside a multi-factor vote.

The strongest survivor-adjacent finding, and the best untested lead here, is
**momentum after a large up day**: following any close of +1% or more, the next
day averages +0.238% (n=698, CI [+0.111, +0.365], p=0.0029). That misses the
corrected bar of p<0.001, but +0.238% is roughly 57 index points against ~6
points of cost, so the effect size is large enough to be worth a proper test.

One large effect is real. **NIFTY's entire return happens overnight:**

| Component | Mean per day | 95% CI | p |
|---|---|---|---|
| Overnight (prev close → open) | **+0.094%** | [+0.078, +0.111] | ~0 |
| Intraday (open → close) | **−0.049%** | [−0.083, −0.015] | 0.004 |
| Full day (close → close) | +0.045% | [+0.008, +0.082] | 0.018 |

The session itself has *negative* drift. Over 250 sessions that is roughly
−12% a year, which means **any intraday long-biased strategy starts behind
before its signals do anything at all**. That is structural, not a flaw in the
signal logic, and it is part of why the scalp cannot get above break-even.

### And why it is not a free lunch

Splitting by period shows the effect decaying:

| Period | NIFTY overnight | BANKNIFTY overnight |
|---|---|---|
| 2008–2011 | +0.053% | +0.086% |
| 2012–2015 | +0.101% | +0.126% |
| 2016–2019 | +0.127% | +0.113% |
| 2020–2023 | +0.133% | +0.127% |
| **2024–2027** | **+0.049%** (p=0.03) | **+0.016%** (p=0.55) |

NIFTY's overnight drift is now roughly a third of its 2020–2023 level and no
longer clears the corrected bar. BANKNIFTY's has gone entirely. This is the
ordinary life cycle of a published anomaly, and it is exactly what the
period-split test exists to catch.

What remains for NIFTY is about 12 index points a night against roughly 8
points of round-trip cost on futures — and it requires carrying overnight gap
risk, which is the fat tail that ends accounts. Not worth trading on that
margin.

---

## The trend panel, and why it is not a signal

`engine/core/trend.py` and its mirror `app/lib/trend.js` answer a question the
dashboard could not previously answer: *what is the bias today?* Two calls, from
different information.

**Pre-open** runs on yesterday's daily bars and yesterday's VIX close — the
daily trend against a 20-day EMA, three-day momentum, the large-up-day lead from
the research table, where price closed inside yesterday's range, and the
volatility regime. Nothing about today is knowable, so it is a forecast.

**Post-open** adds today's session: the gap, whether the gap held, price against
VWAP, and the opening range. It is a reading of the tape rather than a guess.

### It was measured before it shipped

The obvious use is the one to rule out first — take a directional scalp off the
call in the first fifteen minutes. Run `python -m engine.tools.trend_backtest`:

| Call | Horizon | Days | Per day | Hit rate |
|---|---|---:|---:|---:|
| Pre-open | open → close | 2,500 | **−0.032%** | 47.6% |
| Post-open at 9:30 | 9:30 → close | 1,718 | **−0.050%** | 49.7% |
| Post-open at 9:30 | next 30 min | 1,718 | **−0.005%** | 51.6% |

Every row is negative *before* costs, and a round trip costs about 0.025%. The
pre-open UP call is the worst of them: −0.077% a day against −0.061% for simply
holding long, so it is slightly worse than no call at all.

Its own confidence does not sort outcomes either, which is the tell that there
is no signal underneath:

| Agreement | Days | Per day | Hit rate |
|---|---:|---:|---:|
| 50–59 | 34 | +0.020% | 52.9% |
| 60–69 | 583 | +0.009% | 52.3% |
| 70+ | 1,101 | −0.012% | **51.1%** |

The most confident bucket is the least accurate. That number is therefore
labelled *agreement between factors* in the UI, never *confidence*, because it
carries no calibration.

None of this is surprising. Gap continuation and opening-range breakout both
failed the corrected significance bar in the 19-year run above, and the intraday
session has negative drift (−0.049%, p=0.004) while all of NIFTY's return
happens overnight. A pre-open directional scalp is the one trade the research
already said not to take.

So the module is descriptive. It is not imported by `suggestion.py`,
`signals.py`, `runner.py`, `replay.py` or the feature builder, and
`test_trend.py::test_the_trend_module_is_not_wired_into_signal_generation`
fails if that changes — the intent being that anyone wiring it into the decision
path has to redo the backtest first.

### The open interest question

The original ask was to build this from option-chain OI. That is not possible to
validate: the `oi` column is NULL across all 187,942 archived rows and no chain
snapshots are stored, so an OI-based call can be computed live but never
backtested. Given that price-based pre-open bias measures negative, adding an
untestable input to it would produce a number nobody could check. If OI is
wanted later, the honest order is to archive chain snapshots daily first, wait
for a year of them, and only then test.

---

## Serving the dashboard from the engine

```bash
python -m engine.cli serve            # http://127.0.0.1:8787
```

`engine/api.py` exposes the archive and the decision path as read-only JSON:
`/status`, `/candles`, `/quote`, `/analysis`, `/inventory`, `/health`. Set
`ENGINE_URL=http://127.0.0.1:8787` in `.env.local` and the existing
`/api/candles` and `/api/market` routes prefer it, so the chart renders the same
Fyers-sourced bars the backtest runs on instead of Yahoo's. Unset — as on Vercel
— nothing changes.

This is the Phase 4 architecture line, half done: the engine owns the data. The
dashboard still computes its own indicators, because the parity tests already
guarantee the two agree and a read-only view that goes blank when a Python
process dies is a worse view.

### One decision, two renderings

`/analysis` serves the verdict as well as the call. The dashboard used to gate
the raw vote itself — v1's 0.2% stop floor plus a 50-point minimum move — while
the paper trader applied production levels, the VIX gate and the fitted filter.
Same bars, two verdicts, and the dashboard's was the one with no backtest behind
it. It would show a trade on a range day the runner had already refused, and
call it the strategy's signal.

Both now import `engine/live/decide.py`, so the card shows what the runner would
have done, including when that is nothing. What stays in the runner is what needs
a book or a broker: position caps, cooldowns, strike choice, fills.

The response says which filters it could actually apply (`policy.filter`,
`policy.vixRead`). An unfiltered call is a weaker claim than a filtered one and
most of the measured edge is in the difference, so a caller that could not tell
them apart would present the weaker one as the stronger. With the engine
unreachable the dashboard falls back to its own v1 call and labels it — that
fallback is a different decision, not a staler one.

### Falling back is the interesting part

Three ways it declines to answer, each on purpose:

- **Not configured or not running** — `ENGINE_URL` unset, or nothing listening.
  Yahoo, silently. No log line per poll.
- **Nothing archived for that symbol** — GOLDBEES has no engine series, so it
  stays on Yahoo. NIFTY and BANKNIFTY do not.
- **Knowingly behind the tape** — this is the one that matters. Fyers tokens
  expire overnight, so at 11:00 the engine's newest bar is yesterday's 15:25
  close. It says `stale: true`, the routes fall back to Yahoo's live bars, and
  the log says exactly what to run:

```
WARNING engine.api: refresh NIFTY:INDEX:5m failed: No valid Fyers token for
today. Run: python -m engine.cli fyers-auth
```

Staleness is measured from the newest bar against market hours, not from whether
the provider call succeeded — outside market hours a bar from yesterday is
correct and the engine serves it. The practical consequence is that **the chart
is only as live as the last `fyers-auth`**, which is the pre-open re-auth job
Phase 4 still lists as required.

The service is GET-only and bound to localhost. There is no authentication
because there is nothing yet to authenticate to; when positions and orders
arrive they belong behind a separate authenticated service, not a new verb here.

---

## The smart-money setup, measured

`engine/core/smc.py` finds the objects the SMC/ICT reading of a chart is built
from, and `engine/backtest/smc_replay.py` trades them. The sequence, as it is
taught: price takes out an obvious high, closes back below it, breaks the last
swing low, and the last up candle before that break becomes supply — sell its
retest, stop above the sweep, target the opposite pool. Mirror image for longs.

```bash
python -m engine.cli smc --show 20      # replay the setup over the archive
python -m engine.cli smc --grid         # and over its parameters
```

Definitions are strict, because the loose versions are what make this strategy
look good. A sweep must *close back inside* the pool — a close beyond it is a
break, not a sweep. A break of structure must be a close, not a wick. And a
swing high is not a level until `span` bars have printed without exceeding it,
so a level can never be swept before the market had formed it.

### It does not pay

2,228 sessions of NIFTY 5-minute bars, 2017-07-17 to 2026-08-17:

| | |
|---|---:|
| sweeps taken | 19,099 |
| …that broke structure | 4,342 |
| …that armed an entry | 2,822 |
| …that filled | **1,663** |
| win rate | 31.7% |
| avg win / avg loss | +49.6 / −23.9 pts |
| expectancy gross | **−0.62 pts/trade** |
| expectancy net | **−6.62 pts/trade** |
| profit factor | 0.96 |
| positive years | **0 of 10** |

The setup is not merely eaten by costs; it is fractionally negative before them,
at a 25.5-point average risk and a 2R target that hits 31.7% of the time against
the 33% it needs. Removing its three best trades moves the average from −6.62 to
−7.02, so this is not one bad year or a few outliers — every year from 2017 to
2026 loses.

Nor is it the parameters. Thirteen variants, all negative after costs:

| variant | trades | gross | net | positive years |
|---|---:|---:|---:|---:|
| baseline | 1,663 | −0.62 | −6.62 | 0/10 |
| shorts only | 1,312 | **+1.50** | −4.50 | 1/10 |
| require FVG | 1,189 | +0.67 | −5.33 | 1/10 |
| target 4R | 1,683 | +0.57 | −5.43 | 0/10 |
| longs only | 1,343 | −2.81 | −8.81 | 0/10 |

The best cell is gross-positive by 1.5 points against a 6-point round trip, and
it is the best of thirteen tries. The direction split is the only interesting
row — shorts beat longs by 4.3 points a trade — and it says the same thing the
edge research already said: NIFTY's intraday drift is negative and all of its
return happens overnight. That is a property of the session, not a discovery
about order blocks.

### Nor does it help the filter

Losing as a strategy does not rule out the weaker claim: that *where price sits
in the structure* helps rank v1's signals. A signal fired just after a sweep in
the same direction is a different proposition from the same signal fired into an
untouched pool, even when every indicator reads identically.

`engine/ml/smc_features.py` hands the filter nine columns saying exactly that —
whether the last sweep and the last break agree with the signal, how long ago
they were, whether the break was a CHoCH, whether price is sitting in an order
block, and how far the previous day's high and low are. Same 4,746 resolved
signals, same folds, same seeds; the only difference is the columns:

| | v1 columns | + smart money |
|---|---:|---:|
| out-of-sample AUC | **0.614** | **0.613** |
| keep top 40% | +0.60 ± 0.27 | +0.82 ± 0.24 |
| keep top 20% | +3.95 ± 0.74 | +5.25 ± 0.95 |
| keep top 10% | +14.21 ± 1.59 | +15.70 ± 1.77 |
| most recent fold | **+0.86 .. +2.71**, 10/10 seeds | **−0.26 .. +1.37**, 9/10 |

AUC is the honest column and it does not move: the structure adds nothing to the
model's ability to rank a winner above a loser. The keep-20% and keep-10% rows
look better with the columns in, but those are 754 and 260 trades over eight
years, and the fold that decides whether anything gets deployed — the most
recent one — is *worse* with them. `smc_sweep_depth_pct` reads as the fifth most
important feature by gain, which is a good demonstration that gain-based
importance measures how often a booster split on a column, not whether the
column was worth anything.

So the columns are off by default. `FEATURE_NAMES` stays the v1 layout, the
saved `var/filter.txt` keeps loading, and `python -m engine.cli ml --with-smc`
splices them back in for anyone who wants to re-run the comparison:

```bash
python -m engine.cli ml --cached --seeds 10              # v1 columns
python -m engine.cli ml --cached --seeds 10 --with-smc   # with the structure
```

### On the chart, though

`app/lib/smc.js` draws it: resting liquidity (BSL/BSL labels at highs and lows
nobody has taken yet), sweep markers, BOS and CHoCH lines, and unmitigated order
blocks. Toggle **Structure** above the chart. Mitigated blocks are dropped
rather than faded — a block price has already traded back into has done its job,
and the panel is 260 pixels tall.

It is mirrored by `engine.core.smc.annotate` and diffed against it with zero
tolerance in `test_smc_parity.py`, so the chart a trader reads and the backtest
that says the setup does not pay cannot drift into disagreeing about where the
structure is.

### What this does not establish

The backtest trades one formalisation of the setup. A discretionary trader picks
*which* pool matters, reads higher-timeframe context, and skips the session when
it looks wrong; none of that is here, and someone who trades this well would say
so. What the numbers do establish is narrower and still useful: the mechanical
core of the setup — sweep, break, block, retest — carries no edge on NIFTY by
itself, so any live version of it is being carried entirely by the judgment laid
on top, and that judgment is what would need measuring.

Two places the replay is deliberately generous, which makes the negative result
stronger rather than weaker: a bar merely touching the order block edge counts
as a filled limit order, and ambiguity is the only thing resolved against the
trade (a bar holding both stop and target is booked as a stop, because 5-minute
data cannot say which came first).

So, like the trend panel, this is analysis and not a signal. Nothing in
`signals.py`, `suggestion.py`, `indicators.py`, `runner.py` or `replay.py`
imports it, and
`test_smc.py::test_the_smc_modules_are_not_wired_into_signal_generation` fails
if that changes. The feature builder is the one deliberate exception, because a
column handed to a model gets audited out of sample by the run above, which is
an audit a hand-written rule never gets.

---

## The EMA-9 / VWAP cross, measured

The most widely traded intraday options setup on NIFTY, and the one this
project gets asked about most: on the 5-minute chart, EMA 9 crosses session
VWAP upward and you buy a call, downward and you buy a put. Target the nearest
support or resistance, stop at a fixed rupee loss, one lot, one position at a
time. `engine/backtest/vwap_cross.py` replays it.

```bash
python -m engine.cli vwap-cross --show 20   # replay it over the archive
python -m engine.cli vwap-cross --grid      # and over its parameters
```

Two translations were needed to test it at all, and both are assumptions rather
than measurements. **The rupee stop becomes an index-point stop**, because the
archive holds index series and no option bars, so a stop denominated in premium
cannot be graded against the tape: ₹800 on one lot of 75 is 10.67 premium
points, and at an at-the-money delta near 0.52 that is **20.5 index points** of
adverse move. **Gross is measured in index points**, which ignores theta and
gamma — the first of which a premium buyer pays every minute they hold.

### First, the reason most of the archive cannot answer this

NIFTY is an index, not a traded instrument, so it has no volume of its own —
and a volume-weighted average price is undefined without volume. Only **269 of
2,260 archived sessions** carry any volume on this feed at all, all of them
from 2025-07-01 onward; the 1,991 sessions before that are strictly zero.

This is not a footnote, it is the first result. The obvious way to handle a
zero-volume bar is to fall back to the close, and that fallback produces a
"VWAP" line that *is* the close price — which turns the strategy into "EMA 9
crosses price", makes it cross on almost every bar, and reports a confident
nine-year number for a strategy nobody described. The first version of this
replay did exactly that and produced 28,247 crosses over 2,249 sessions, 12.6 a
day, every one of them printing with close and VWAP identical.

Two separate things were needed to fix it, and conflating them was the second
mistake. **What VWAP is**: a bar with no volume contributes nothing to either
side of `Σ(tp·v)/Σv`, so VWAP after it simply equals VWAP before it — it does
not corrupt the average, and the only genuinely undefined case is a session
where nothing has traded at all. `core.vwap_cross.session_vwaps` returns `None`
for exactly that case and carries the line through padded bars otherwise, which
matters because live feeds pad the tail of a finished session with zero-volume
bars. **What the replay will measure against**: `fully_volumed` is a stricter,
separate test requiring every bar of a session to have traded, because volume
arriving sporadically produces a VWAP that lurches as the weighting appears.
The replay applies it and the live panel does not. Keeping them apart is what
lets the panel keep reading at 15:25 while the backtest still refuses to score
a session it cannot trust.

It also generalises past this project: anyone reading a VWAP line on a NIFTY
*index* chart is reading a volume proxy their platform chose, and two platforms
will disagree. That is worth knowing before attributing a backtest's behaviour
to the strategy.

### It does not pay

246 fully volumed sessions, 2025-07-01 to 2026-07-31 — one year of evidence,
not nine:

| | |
|---|---:|
| crosses seen | 510 |
| …refused, reward:risk under 1.5 | 335 |
| …dropped, already in a trade | 27 |
| …taken | **118** |
| win rate | 25.4% |
| avg win / avg loss | +45.6 / −20.5 pts |
| expectancy gross | **−3.71 pts/trade** |
| expectancy net | **−9.71 pts/trade** |
| profit factor | 0.76 |
| positive years | **0 of 2** |

Removing its three best trades moves the average from −9.71 to −12.81, so this
is not a few bad outliers — the median trade loses 26.5 points.

Nor is it the parameters. Eleven variants:

| variant | trades | gross | net | ex-best-3 | positive years |
|---|---:|---:|---:|---:|---:|
| baseline (delta 0.52) | 118 | −3.71 | −9.71 | −12.81 | 0/2 |
| stop @ delta 0.40 | 74 | −2.17 | −8.17 | −15.70 | 0/2 |
| stop @ delta 0.60 | 141 | −2.12 | −8.12 | −10.67 | 0/2 |
| no reward:risk gate | 432 | +0.31 | −5.69 | −6.49 | 0/2 |
| shorts only | 74 | +1.64 | −4.36 | −9.16 | 0/2 |
| longs only | 53 | −10.49 | −16.49 | −19.72 | 0/2 |
| S/R lookback 40 | 233 | +1.18 | −4.82 | −6.81 | 0/2 |
| stop 40 pts | 32 | +9.36 | **+3.36** | −16.07 | 1/2 |
| stop 60 pts | 20 | +21.13 | **+15.13** | −15.94 | 1/2 |

Two cells are net-positive, and both are the trap the `ex-best-3` column exists
to catch. `stop 60 pts` returns +15.13 points a trade across **20 trades**, and
−15.94 without its best three: three trades out of twenty carry the entire
result. `stop 40 pts` is the same story at 32 trades. Widening the stop does
not improve the strategy, it reduces the sample until noise can look like an
edge — and a 60-point stop is ₹2,340 a trade at ATM delta, which is no longer
the rule anyone described.

### Why it fails, mechanically

Two things the replay makes visible that a chart does not.

**The target is structurally too close.** This is the finding. A ₹800 stop is
~20 index points, and "nearest support or resistance" on a 20-bar window is
frequently nearer than that, so the reward:risk gate refuses **335 of 510
crosses — 66%**. Widening the stop cannot fix it, because a wider stop needs a
proportionally further target; the gate bites *harder* at 60 points than at 20,
which
`test_vwap_cross.py::test_widening_the_stop_cannot_reduce_the_share_the_gate_refuses`
pins. The rule is self-defeating: the cross fires *because* price has already
moved toward the level it then wants to target.

**Dropping the gate does not rescue it either.** Taking all 432 crosses lifts
the win rate to 60.2% — the nearest level is easy to reach when it is close —
and gross expectancy to +0.31 points, which a 6-point round trip erases. A
strategy that wins three times in five and still loses money is one whose
winners are smaller than its costs.

### What this does not establish

The replay trades one formalisation. A discretionary trader takes the cross
only when the day is trending and stands aside in a range — none of that is
here. The mechanical core carries no edge on NIFTY by itself, so any live
version is carried entirely by the judgment laid on top, and that judgment is
what would need measuring.

The sample is also genuinely small: 246 sessions and 118 trades is not the
2,249-session evidence base the other results here rest on, and it cannot be
grown until the feed supplies volume for older sessions. What can be said is
that on the year that *can* be measured, the strategy loses in both halves.

Two places the result is understated rather than overstated. **Theta is not
charged**: gross is in index points, and a premium buyer holding through a chop
pays for the privilege, so the real number for the strategy as traded is worse
than −9.71. **Ambiguity resolves against the trade** — a bar holding both stop
and target is booked as a stop, because 5-minute data cannot order two touches.

The one variant not tested is the 1-ITM strike some published versions use. A
deeper strike is a higher delta, and the delta-0.60 row is the closest proxy:
more trades, still −8.12 points each.

### It is on the screen, with its number attached

The dashboard shows this inside the NIFTY detail view, because it is the setup
people ask about most and refusing to draw it does not make anyone stop trading
it. `app/lib/vwapCross.js` computes the live reading and mirrors
`engine/core/vwap_cross.py` — both import the same `cross_direction`, and
`test_vwap_cross_parity.py` diffs them at zero tolerance, so the panel cannot
show a cross the replay never priced.

What the panel deliberately does *not* look like is the scalp card above it. No
"Ask EA", no confidence percentage, and the reward:risk verdict gets the same
billing as the direction — because the finding is that those two disagree two
thirds of the time. A live example, from the session this was written on: EMA 9
sitting 11.9 points above VWAP, bullish bias, and the gate refusing anyway
because the nearest resistance was 17 points away against a 21-point stop,
which is 0.81:1. A panel printing only "BUY CE" there would be showing the
losing half of the rule.

The footer carries the measurement, and the `Crosses` chart toggle marks where
each cross printed — hollow circles rather than "BUY"/"SELL" labels, since a
cross having happened is a fact and its being worth taking is not.

So, like the trend panel and the smart-money setup, this is analysis and not a
signal. Nothing in `signals.py`, `suggestion.py`, `indicators.py`, `runner.py`
or `replay.py` imports it, nothing in `app/lib/suggestion.js`, `signals.js` or
`strategies.js` imports its JavaScript, and two tests —
`test_the_replay_is_not_wired_into_signal_generation` and
`test_the_panel_is_not_wired_into_the_tradeable_call` — fail if that changes.

---

## Positional strategies

```bash
.venv/bin/python -m engine.cli positional backtest            # everything below
.venv/bin/python -m engine.cli positional plan --cash 200000  # a first purchase
.venv/bin/python -m engine.cli positional plan --holdings my.json --cash 20000 --save
.venv/bin/python -m engine.cli positional review              # the forward record
```

The scalp loses to costs (see [the re-measured filter](#the-filter-after-the-look-ahead-fix)).
This section asks a different question. Are there slower strategies where
costs stop mattering, and does any of them beat simply holding NIFTY?
Measured 21 Dec 2026 on daily Yahoo closes, adjusted for splits and
dividends, with delivery costs from `positional/costs.py`. Those are STT,
stamp, exchange fees and an assumed slippage: 0.42% round trip on stocks and
0.18% on ETFs.

Yahoo's adjusted NSE series contain two kinds of error. Unit splits are
sometimes applied a few sessions late; NIFTYBEES, GOLDBEES and BANKBEES all
fall 90% and recover in Dec 2019. There are also single bad prints.
`data.clean` repairs both, and the tests check that it leaves a real crash
alone. Without the repair, NIFTYBEES shows a 90% drawdown.

The simulator decides on a month's last close and fills at the next session's
close. It charges costs on the turnover, pays 6.5% on cash, and lets weights
drift between rebalances. A test checks that appending future prices cannot
change a past decision.

### What survived: a diversified ETF allocation

Equal weights in NIFTYBEES, JUNIORBEES, GOLDBEES and MON100 (NASDAQ 100 in
rupees). Trade only when a weight drifts more than 5 points from 25%.

| From Jun 2012 | CAGR | Sharpe | Max drawdown |
|---|---|---|---|
| Allocation, 5% band | **+16.6%** | 0.85 | **−24.0%** |
| ...first half, 2012–2018 | +12.8% | 0.65 | −12.2% |
| ...second half, 2019– | +19.8% | 1.00 | −24.0% |
| Hold NIFTYBEES | +12.7% | 0.46 | −36.3% |

It beats NIFTY in both halves, with about two thirds of its volatility. The
band was not tuned. At 0%, 5% and 10% the CAGR is 16.2%, 16.6% and 16.0%. No
parameter here was chosen by looking at the result. There is no signal at
all, only the bet that these four assets do not all fall together.

Rolling windows show how often a holder would actually have been ahead:

| Holding period | Beat NIFTYBEES | Median lead | Worst annualised return |
|---|---|---|---|
| 1 year | 63% of windows | +3.5 pts | allocation −7.7%, NIFTYBEES −28.8% |
| 3 years | 82% | +3.0 pts | allocation +3.2%, NIFTYBEES −2.9% |
| 5 years | 92% | +2.5 pts | allocation +6.4%, NIFTYBEES −0.7% |

One year in three it lags. That is the price of the smaller drawdowns, and
anyone who abandons the mix after a lagging year gets neither. The result
also does not hinge on the NASDAQ leg alone. Equal thirds of NIFTYBEES,
JUNIORBEES and GOLDBEES made +13.5% with a −24.7% max drawdown.

That bet is also its weakness. 2012–2026 was a good stretch for gold, for US
tech, and for holding dollars against the rupee. A decade in which all three
reverse would make this lag NIFTY. The return is diversification, not alpha.
Two practical points come with it:

* **MON100's premium.** When fund houses hit the RBI's overseas limit, the
  ETF can trade well above its NAV. Check the iNAV before buying. Above about
  a 2% premium, use a NASDAQ 100 fund-of-fund instead.
* **Tax.** Each sale realises gains: 20% if held under a year, 12.5% over a
  year above the exemption. `plan --cash` therefore rebalances by directing
  new money to the underweight ETFs without selling. It sells only once the
  band is breached.

### Rejected: stock momentum, a survivorship mirage

The NIFTY 200 momentum backtest, the top 20 by risk-adjusted 6- and 12-month
return, looks spectacular. It shows +30.7% CAGR since 2008, and +37.8%
walk-forward. That figure is not real. Yahoo only offers *today's* NIFTY 200
members, and a stock is a member today because it went up. An equal-weight
basket of the same list makes +22.4% against NIFTY's +7.4% price return.

Real momentum ETFs on NSE's point-in-time NIFTY200 Momentum 30 index give a
direct check:

| Sep 2022 – Dec 2026, CAGR | |
|---|---|
| Real momentum ETF (point-in-time members) | **+11.5%** |
| This backtest, top 30 (today's members) | +29.0% |
| Equal weight, today's members | +24.2% |
| NIFTYBEES | +10.2% |

Most of the backtest's lead is survivorship. The real index beat NIFTY by
about one point a year over this period, before a 20% STCG bill that an index
fund's holder does not pay. The command prints this check every time it is
run.

The factor itself is not dead. NSE reports roughly 4 points a year over the
NIFTY 200 since 2005, on point-in-time data. Someone who wants it should hold
a NIFTY200 Momentum 30 index fund rather than replicate it by hand. The fund
rebalances without passing STCG on to the holder.

### Rejected: rotation

* **ETF rotation.** Each month, hold the strongest of five ETFs if it beats
  cash. The walk-forward result is +12.3% against +13.6% for holding
  NIFTYBEES, so the static allocation beats it on every measure.
* **Sector rotation.** Hold the top 1–3 of 14 NSE sector indices by
  momentum. These are index levels, so there is no survivorship. The best
  in-sample configuration only matches an equal-weight sector basket, and
  the walk-forward pick makes +3.2% against +10.2%. Sector momentum in India
  over 2012–2026 is noise that costs 1.2–2.3% a year to trade.

### The filter after the look-ahead fix

Re-running `engine.cli ml` (5 seeds) on the corrected replay reverses the
"[Learned signal filter](#learned-signal-filter)" result:

| Keep | Trades | Net pts/trade | Seeds positive |
|---|---|---|---|
| all | 4,336 | −3.93 | — |
| top 50% | 2,560 | −3.66 ± 0.23 | 0/5 |
| top 20% | 779 | −1.64 ± 0.68 | 0/5 |
| top 10% | 242 | −0.23 ± 1.55 | 3/5 |

The most recent fold is −5.4 to −6.3 net in every seed. The out-of-sample
AUC rose to 0.58 but the scalp still does not clear costs. The saved
`var/filter.txt` was fit on the old labels. `load_model` now flags any model
without `replay_version` 2 as stale, and `paper` prints that warning at
startup.

---

## One-day options

```bash
.venv/bin/python -m engine.cli day-options research --export   # measure, write the dashboard's model
.venv/bin/python -m engine.cli day-options check --spot 25700 --vix 13.4 --straddle 120 --record
.venv/bin/python -m engine.cli day-options check --live --record  # from the Fyers chain
.venv/bin/python -m engine.cli day-options journal                # how the recorded calls did
```

Every intraday option trade is a bet on how far the index moves against the
premium paid for that move. There is no option history in the archive, so no
past straddle price can be replayed. The size of the move can be measured
exactly, though, and it turns out to scale with the previous day's India VIX:

    E|close - price at 09:20|  =  R x spot x VIX / sqrt(252)

| Index | Sessions | R, all | R, since Sep 2024 | 95% of days under | 99% |
|---|---|---|---|---|---|
| NIFTY (5m, 09:20 → close) | 2,249 | **0.517** | 0.517 | 1.35 | 1.97 |
| BANK NIFTY (daily open → close) | 2,834 | 0.715 | 0.657 | 1.90 | 2.78 |
| SENSEX (daily open → close) | 2,828 | 0.563 | 0.588 | 1.46 | 2.14 |

For NIFTY, R stays between 0.49 and 0.56 in every year from 2017 to 2026.
It is 0.49–0.54 in every VIX quartile, and 0.520 on expiry days against
0.516 on other days. Normally distributed returns at VIX volatility would
give 0.80. The day's move is therefore about two thirds of what VIX implies,
partly because VIX also prices the overnight gap.

That makes the fair value of an expiry-day ATM straddle, opened at 09:20 and
held to the close, something anyone can compute before trading. On a 25,700
NIFTY with VIX at 13, it is about 108 points:

* A quote more than 3 points of costs plus a 5-point margin **above** it is
  *rich*. A seller is ahead on an average day, but only with defined risk (an
  iron fly), because 1 day in 20 moves more than 1.35 sigma.
* A quote that far **below** it is *cheap*. A buyer is ahead on average, and
  still loses on about half of days.
* Anything between is no trade.

**What is not established yet** is whether the market's straddle is ever
rich or cheap by enough to matter. That needs real quotes, which this
archive does not have. `check --record` and the dashboard's **Log** button
build that sample. `journal` settles each entry against the close and
reports what a seller made, both on all days and on the days called rich.
Treat the rich/cheap call as a hypothesis until about 50 expiry days are
logged.

Three limits apply:

* **Compare only on the index's own expiry day.** NIFTY expires every
  Tuesday, SENSEX every Thursday, and BANK NIFTY on the last Tuesday of the
  month. On other days the quote carries time value for later sessions and
  always looks rich. The expiry calendar ignores holiday shifts.
* **The fair value is for a 09:20 entry.** Later in the day less of the move
  remains, and the figure overstates it.
* **BANK NIFTY and SENSEX use daily bars,** and so are measured from the open
  rather than from 09:20.

### Rejected: intraday momentum into the close

Gao, Han, Li and Zhou (2018) found that the first half hour predicts the
last half hour in US index futures. On NIFTY, 2,247 sessions:

| Signal | Mean, index pts per trade, gross | t | Hit rate |
|---|---|---|---|
| Previous close → 10:00 | +0.30 | 0.40 | 51.2% |
| 10:00 → 15:00 | +1.41 | 1.85 | 52.7% |

Neither result is significant, and neither clears the ~1.5 points an ATM
option round trip costs. Together with the
[VWAP cross](#the-ema-9--vwap-cross-measured),
[smart-money setup](#the-smart-money-setup-measured) and the
[v1 scalp](#the-filter-after-the-look-ahead-fix), that makes four
directional intraday ideas measured here, none of which pays. Pricing the
move, rather than guessing its direction, is what is left.

---

## Status

> **21 Dec 2026.** The scalp does not clear costs on the corrected replay, with
> or without the filter. What does hold up is slower and simpler: the
> diversified ETF allocation in [Positional strategies](#positional-strategies).
> The rest of this section predates that and is kept as the record.

Done: data layer, local archive, Fyers adapter, verified strategy port,
backtest with costs, edge research across 19 years, a strategy-variant harness,
a walk-forward-validated signal filter, and a paper trader that runs the same
decision path against live quotes without sending orders.

The picture changed with the full 5-minute archive. The raw strategy is not
edgeless — it is gross-positive at a profit factor of 1.21 and loses to costs.
Filtering it with a learned model turns the recent out-of-sample period from
−0.69 to +8.08 net points per trade, robust across seeds.

**That is still not a reason to build execution yet.** It is one backtest, on
130 deployable-fold trades, against an assumed cost model. But it is the first
result here that justifies continuing rather than stopping.

Costs are now measured rather than assumed, and measured *per regime* rather
than from one snapshot. That second step mattered more than the first: pricing
at a single calm-day vol said the strategy cleared costs comfortably, and
pricing at the vol that actually prevailed said it does not.

What survives is narrower and better supported than the raw strategy. Stand
aside above VIX 16–18, take the filter's better half, and roughly 25 trades a
year clear costs with a per-trade edge that holds up under seed changes, gate
changes, year-by-year splits, and the pessimistic IV assumption.

**This is still not a reason to send orders.** It is a backtest whose
conclusion has already flipped once, on a correction I would not have caught
without the VIX join.

Next steps, in rough order of expected value:

1. **Model vega.** Implied vol is frozen between entry and exit. A crush after
   a directional move is common and attacks the gamma term the whole result
   depends on. Largest remaining hole by some distance.
2. **Add VIX as a model feature** rather than a hard gate, and let the filter
   learn the interaction. The plateau from 13 to 18 suggests a soft boundary
   is closer to the truth than a cliff.
3. **Re-measure the chain intraday, and in a stressed tape.** Both the 0.85 IV
   ratio and the 0.60 spread come from one calm closing snapshot, and both are
   applied to regimes where neither holds.
4. **Accumulate paper sessions.** The runner exists; what it does not have yet
   is a sample. At ~27 trades a year through the gate, this is a slow measure of
   the strategy but a fast one for the cost assumptions, which is the point.
5. **Test momentum after a large up day** (+0.238%, n=698). Largest untested
   effect in the research table, and cheap to check.
6. **Options positioning.** Open-interest shifts, put/call skew, max-pain drift
   into expiry, VIX term structure. Information about *positioning* rather than
   past prices, so nothing above rules it out.
7. **Retrain cadence.** Fold 0 shows the filter needs ~600 graded trades to
   help. Decide how often it refits, and on what window, before it runs live.

Keeping v1 as decision support remains legitimate regardless. A dashboard that
surfaces levels and context for a human is useful independently of whether the
automated version clears costs.
