"""End-of-day prices for the positional strategies.

Daily closes are all these strategies need, and Yahoo serves them free and
adjusted for splits and dividends back to the mid-2000s. That is the one place
Yahoo is good enough to conclude something on: a monthly rebalance does not
care about a stalled quote or a missing minute.

Prices are cached under `engine/var/eod/` so a backtest is repeatable offline
and does not depend on Yahoo answering the same way twice.
"""
from __future__ import annotations

import csv
import logging
from pathlib import Path

import pandas as pd

log = logging.getLogger(__name__)

HERE = Path(__file__).resolve().parent
CACHE = HERE.parent / "var" / "eod"

#: The ETF rotation's menu. Each is a liquid NSE ETF a retail account can buy
#: in delivery, and each stands for a different asset class, which is what
#: gives rotation something to rotate between. `proxy` is an index with longer
#: history used only to extend the backtest before the ETF listed.
ETFS: dict[str, dict] = {
    "NIFTYBEES": {"label": "NIFTY 50", "ticker": "NIFTYBEES.NS", "proxy": "^NSEI"},
    "JUNIORBEES": {"label": "NIFTY Next 50", "ticker": "JUNIORBEES.NS", "proxy": None},
    "BANKBEES": {"label": "NIFTY Bank", "ticker": "BANKBEES.NS", "proxy": "^NSEBANK"},
    "GOLDBEES": {"label": "Gold", "ticker": "GOLDBEES.NS", "proxy": None},
    "MON100": {"label": "NASDAQ 100 (INR)", "ticker": "MON100.NS", "proxy": None},
}

#: Where idle money sits. LIQUIDBEES pays its yield as units, not price, so its
#: price series is flat and useless; a constant annual rate is closer to truth.
CASH_RATE = 0.065


def universe(name: str = "nifty200") -> list[str]:
    """Current constituents of a NIFTY index, as Yahoo tickers.

    These are *today's* members. Backtesting on them carries survivorship bias:
    every stock here is one that did well enough to be in the index now. The
    momentum backtest therefore measures itself against an equal-weight basket
    of the same list, so the bias inflates both sides and the spread between
    them is the number that means something.
    """
    path = HERE / f"{name}.csv"
    with path.open(newline="") as f:
        return [f"{row['Symbol'].strip()}.NS" for row in csv.DictReader(f)
                if row.get("Series", "EQ").strip() == "EQ"]


def _download(tickers: list[str], start: str) -> pd.DataFrame:
    import yfinance as yf

    raw = yf.download(tickers, start=start, auto_adjust=True, progress=False,
                      threads=True, group_by="column")
    if raw is None or raw.empty:
        raise RuntimeError("Yahoo returned no data")
    close = raw["Close"] if isinstance(raw.columns, pd.MultiIndex) else raw[["Close"]]
    if not isinstance(raw.columns, pd.MultiIndex):
        close.columns = tickers[:1]
    close.index = pd.to_datetime(close.index).tz_localize(None).normalize()
    return close.sort_index()


def closes(name: str, tickers: list[str], start: str = "2005-01-01",
           refresh: bool = False) -> pd.DataFrame:
    """Adjusted daily closes, one column per ticker, cached by `name`."""
    CACHE.mkdir(parents=True, exist_ok=True)
    path = CACHE / f"{name}.csv.gz"
    if path.exists() and not refresh:
        df = pd.read_csv(path, index_col=0, parse_dates=True)
        missing = [t for t in tickers if t not in df.columns]
        if not missing:
            return df[tickers] if tickers else df
        log.info("cache %s lacks %d tickers, refetching", name, len(missing))
    df = _download(tickers, start)
    df = df.dropna(how="all")
    df.to_csv(path, compression="gzip")
    return df


_SPLIT_FACTORS = (2, 3, 4, 5, 10, 20, 50, 100)


def clean(s: pd.Series, window: int = 5, spike: float = 0.12) -> pd.Series:
    """Repair the two artefacts Yahoo's adjusted NSE series actually contain.

    1. A unit split applied a few days late: the price drops to 1/k of itself
       and jumps back by k a few sessions later (NIFTYBEES, GOLDBEES and
       BANKBEES in Dec 2019 all do this). The days in between are rescaled.
    2. A one-day bad print that reverses the next day (NIFTYBEES, Oct 2010).

    An unreversed jump by an exact split factor is treated as an unadjusted
    split and the history before it is rescaled. Anything else is left alone:
    a real 20% day has to stay a 20% day.
    """
    s = s.dropna().astype(float).copy()
    if len(s) < 3:
        return s
    i = 1
    vals = s.to_numpy().copy()
    while i < len(vals):
        ratio = vals[i] / vals[i - 1] if vals[i - 1] else 1.0
        k = _split_factor(ratio)
        if k:
            back = next((j for j in range(i + 1, min(i + 1 + window, len(vals)))
                         if _split_factor(vals[j] / vals[j - 1]) == 1 / k), None)
            if back is not None:
                vals[i:back] = vals[i:back] / k
                i = back + 1
                continue
            vals[:i] = vals[:i] * k
        elif abs(ratio - 1) > spike and i + 1 < len(vals):
            nxt = vals[i + 1] / vals[i - 1]
            if abs(nxt - 1) < 0.03:
                vals[i] = vals[i - 1]
        i += 1
    return pd.Series(vals, index=s.index, name=s.name)


def _split_factor(ratio: float) -> float | None:
    """`k` if `ratio` is within 3% of k or 1/k for a common split factor."""
    for f in _SPLIT_FACTORS:
        for k in (f, 1 / f):
            if abs(ratio / k - 1) < 0.03:
                return k
    return None


def etf_closes(refresh: bool = False) -> pd.DataFrame:
    """Each ETF's adjusted close, back-filled with its proxy index's returns
    where the ETF had not listed yet."""
    tickers = [m["ticker"] for m in ETFS.values()]
    proxies = [m["proxy"] for m in ETFS.values() if m["proxy"]]
    df = closes("etfs", tickers + proxies, refresh=refresh)
    out = {}
    for key, meta in ETFS.items():
        s = clean(df[meta["ticker"]])
        if meta["proxy"] and meta["proxy"] in df:
            out[key] = splice(s, df[meta["proxy"]].dropna())
        else:
            out[key] = s
    return pd.DataFrame(out).sort_index()


def splice(primary: pd.Series, proxy: pd.Series) -> pd.Series:
    """Extend `primary` backwards using `proxy`'s returns, scaled to meet it."""
    if primary.empty:
        return proxy
    first = primary.index[0]
    before = proxy[proxy.index <= first]
    if len(before) < 2:
        return primary
    scale = primary.iloc[0] / before.iloc[-1]
    return pd.concat([before.iloc[:-1] * scale, primary])


#: NSE sector indices with history from 2011. Index levels have no
#: survivorship problem, which is why sector rotation is the honest way to
#: test momentum here. They are price indices: no dividends.
SECTORS: dict[str, str] = {
    "IT": "^CNXIT", "AUTO": "^CNXAUTO", "PHARMA": "^CNXPHARMA", "FMCG": "^CNXFMCG",
    "METAL": "^CNXMETAL", "REALTY": "^CNXREALTY", "ENERGY": "^CNXENERGY",
    "INFRA": "^CNXINFRA", "BANK": "^NSEBANK", "PSUBANK": "^CNXPSUBANK",
    "PSE": "^CNXPSE", "CONSUMPTION": "^CNXCONSUM", "MNC": "^CNXMNC",
    "MIDCAP50": "^NSEMDCP50",
}


def sector_closes(refresh: bool = False) -> pd.DataFrame:
    df = closes("sectors", list(SECTORS.values()), refresh=refresh)
    out = pd.DataFrame({k: clean(df[t]) for k, t in SECTORS.items()}).sort_index()
    return out[out.index >= "2011-02-01"]
