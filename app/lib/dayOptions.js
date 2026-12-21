/**
 * One-day option check for the dashboard.
 *
 * Mirrors engine/backtest/day_options.py `verdict`. The measured multipliers
 * live in dayOptionsModel.json, which `engine.cli day-options research
 * --export` writes. The model is passed in rather than imported here, so this
 * file stays plain ESM that node's test runner can load.
 *
 * The idea: from 09:20 to the close, each index moves on average R x spot x
 * VIX / sqrt(252), with R stable for a decade. That is a fair price for an
 * expiry-day ATM straddle. A quote well above it favours a (defined-risk)
 * seller and one well below favours a buyer. Anything in between is no trade.
 */

export const DAY_INDICES = [
  { symbol: 'NIFTY', yahoo: '^NSEI', step: 50, expiry: 'every Tuesday' },
  { symbol: 'SENSEX', yahoo: '^BSESN', step: 100, expiry: 'every Thursday' },
  { symbol: 'BANKNIFTY', yahoo: '^NSEBANK', step: 100, expiry: 'last Tuesday of the month' },
];

const SQRT252 = Math.sqrt(252);

/** True when `date` (a JS Date read in IST) is the index's expiry day.
 *  Holiday shifts are not modelled: on a holiday week, check the chain. */
export function isExpiryDay(symbol, date) {
  const ist = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const wd = ist.getDay();
  if (symbol === 'NIFTY') return wd === 2;
  if (symbol === 'SENSEX') return wd === 4;
  if (symbol === 'BANKNIFTY') {
    const inAWeek = new Date(ist);
    inAWeek.setDate(ist.getDate() + 7);
    return wd === 2 && inAWeek.getMonth() !== ist.getMonth();
  }
  return false;
}

export function dayOptionsVerdict({ symbol, spot, vix, straddle, model }) {
  const m = model?.indices?.[symbol];
  if (!m || !(spot > 0) || !(vix > 0)) return null;
  const cost = model.straddle_cost_pts;
  const minEdge = model.min_edge_pts;
  const sigma = (spot * vix) / 100 / SQRT252;
  const fair = m.r * sigma;
  const ranges = {};
  for (const [q, v] of Object.entries(m.quantiles)) ranges[q] = v * sigma;
  const out = {
    symbol, spot, vix, r: m.r, fair, sigma, ranges,
    sellerBreakeven: fair + cost, buyerBreakeven: fair - cost,
    straddle: straddle > 0 ? straddle : null, edgeSeller: null, call: 'quote needed',
  };
  if (!(straddle > 0)) return out;
  const edgeSeller = straddle - fair - cost;
  const edgeBuyer = fair - straddle - cost;
  out.edgeSeller = edgeSeller;
  out.call = edgeSeller >= minEdge ? 'rich' : edgeBuyer >= minEdge ? 'cheap' : 'fair';
  out.edge = out.call === 'rich' ? edgeSeller : out.call === 'cheap' ? edgeBuyer : 0;
  return out;
}

/** What a seller of the recorded straddle made per unit, after costs. */
export function settleEntry(entry, close, model) {
  const strike = entry.strike ?? entry.spot;
  return entry.straddle - Math.abs(close - strike) - model.straddle_cost_pts;
}

export function atmStrike(spot, step) {
  return Math.round(spot / step) * step;
}
