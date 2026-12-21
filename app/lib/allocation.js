/**
 * The diversified ETF allocation, for the Invest tab.
 *
 * Mirrors engine/positional/plan.py (`orders`, `needs_rebalance`) and
 * strategies.Allocation. The engine measured it; this only does the
 * arithmetic of "what do I hold, what should I hold, what do I place", so it
 * runs in the browser with no engine behind it.
 *
 * Backtest figures shown beside it are copied from
 * `engine.cli positional backtest` (21 Dec 2026) and say so on screen.
 */

export const ALLOCATION = [
  { symbol: 'NIFTYBEES', label: 'NIFTY 50', yahoo: 'NIFTYBEES.NS', weight: 0.25 },
  { symbol: 'JUNIORBEES', label: 'NIFTY Next 50', yahoo: 'JUNIORBEES.NS', weight: 0.25 },
  { symbol: 'GOLDBEES', label: 'Gold', yahoo: 'GOLDBEES.NS', weight: 0.25 },
  { symbol: 'MON100', label: 'NASDAQ 100', yahoo: 'MON100.NS', weight: 0.25 },
];

/** Rebalance only when a weight is more than this far from target. */
export const BAND = 0.05;

export const BACKTEST = {
  measured: '21 Dec 2026',
  since: 'Jun 2012',
  allocation: { cagr: 0.166, maxDd: -0.24, sharpe: 0.85 },
  niftybees: { cagr: 0.127, maxDd: -0.363, sharpe: 0.46 },
};

export function targetWeights(allocation = ALLOCATION) {
  const out = {};
  for (const a of allocation) out[a.symbol] = a.weight;
  return out;
}

export function needsRebalance(target, weightsNow, band = BAND) {
  return Object.entries(target).some(([a, w]) => Math.abs((weightsNow[a] || 0) - w) > band);
}

/**
 * Whole-unit orders moving `holdings` (+ `cash`) towards `target`.
 *
 * With `sell: false` only buys are produced, and new cash goes to whatever is
 * furthest under target. That rebalances without realising a taxable gain.
 * Units truncate toward zero, so orders never spend more than is available.
 */
export function allocationOrders({ target, prices, holdings = {}, cash = 0, sell = true }) {
  const symbols = Object.keys(target).filter((a) => Number(prices[a]) > 0);
  const value = {};
  for (const a of symbols) value[a] = (Number(holdings[a]) || 0) * prices[a];
  const total = symbols.reduce((s, a) => s + value[a], 0) + (Number(cash) || 0);
  if (!(total > 0)) return [];

  let gap = {};
  for (const a of symbols) gap[a] = total * target[a] - value[a];
  if (!sell) {
    const need = symbols.reduce((s, a) => s + Math.max(gap[a], 0), 0);
    const scale = need > 0 ? Math.min(1, cash / need) : 0;
    const buys = {};
    for (const a of symbols) buys[a] = Math.max(gap[a], 0) * scale;
    gap = buys;
  }

  return symbols.sort().map((a) => {
    const units = Math.trunc(gap[a] / prices[a]);
    const side = units > 0 ? 'BUY' : units < 0 ? 'SELL' : 'HOLD';
    return {
      symbol: a,
      side,
      qty: Math.abs(units),
      price: prices[a],
      value: Math.abs(units) * prices[a],
      weightNow: value[a] / total,
      weightTarget: target[a],
    };
  });
}

/** The whole readout: current weights, whether to act, and the orders. */
export function allocationPlan({ prices, holdings = {}, cash = 0, allocation = ALLOCATION, band = BAND }) {
  const target = targetWeights(allocation);
  const symbols = Object.keys(target);
  const missing = symbols.filter((a) => !(Number(prices[a]) > 0));
  const invested = {};
  for (const a of symbols) invested[a] = (Number(holdings[a]) || 0) * (Number(prices[a]) || 0);
  const value = symbols.reduce((s, a) => s + invested[a], 0);
  const weightsNow = {};
  for (const a of symbols) weightsNow[a] = value > 0 ? invested[a] / value : 0;

  const rebalance = value > 0 && needsRebalance(target, weightsNow, band);
  let orders = [];
  if (missing.length === 0) {
    if (rebalance || value === 0) orders = allocationOrders({ target, prices, holdings, cash, sell: true });
    else if (cash > 0) orders = allocationOrders({ target, prices, holdings, cash, sell: false });
  }
  return { target, weightsNow, value, rebalance, orders, missing };
}
