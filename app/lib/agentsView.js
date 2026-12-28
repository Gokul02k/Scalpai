/**
 * What the AI agents card shows for a given server state.
 *
 * Pure, so the wording a trader acts on is tested rather than eyeballed, and
 * shared by the route and the card so "not running" means one thing.
 */

export const AGENTS_START_COMMAND = './start.sh agents';

export const AGENT_SYMBOLS = ['NIFTY', 'BANKNIFTY', 'SENSEX'];
export const AGENT_INTERVALS = ['1m', '5m', '15m'];

export const DEFAULT_AGENT_SETTINGS = {
  symbol: 'NIFTY',
  interval: '5m',
  strategies: '',
  minConfidence: 70,
  maxRounds: 60,
};

/** The body for an unreachable server, in the shape the card reads. */
export function unreachableState() {
  return { reachable: false, running: false, startCommand: AGENTS_START_COMMAND };
}

/** Settings as the server will accept them, whatever was typed or stored. */
export function cleanAgentSettings(raw) {
  const s = { ...DEFAULT_AGENT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const clamp = (value, lo, hi, fallback) => {
    const n = Math.round(Number(value));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
  };
  return {
    symbol: AGENT_SYMBOLS.includes(s.symbol) ? s.symbol : DEFAULT_AGENT_SETTINGS.symbol,
    interval: AGENT_INTERVALS.includes(s.interval) ? s.interval : DEFAULT_AGENT_SETTINGS.interval,
    strategies: String(s.strategies || '').slice(0, 2000),
    minConfidence: clamp(s.minConfidence, 50, 95, DEFAULT_AGENT_SETTINGS.minConfidence),
    maxRounds: clamp(s.maxRounds, 1, 400, DEFAULT_AGENT_SETTINGS.maxRounds),
  };
}

/**
 * The headline for the latest verdict.
 *
 * Only a verdict the engine marked as a signal reads as BUY or SELL. A BUY the
 * engine downgraded arrives as WAIT already, so nothing here second-guesses it.
 */
export function verdictHeadline(latest) {
  if (!latest) return { tone: 'idle', title: 'No answer yet' };
  if (latest.signal && latest.action === 'BUY') {
    return { tone: 'buy', title: `BUY · ${latest.confidence}% confidence` };
  }
  if (latest.signal && latest.action === 'SELL') {
    return { tone: 'sell', title: `SELL · ${latest.confidence}% confidence` };
  }
  return { tone: 'wait', title: 'WAIT · no trade' };
}

/** Rounds per hour and model calls per hour for a bar size. */
export function agentPace(interval) {
  const perHour = { '1m': 60, '5m': 12, '15m': 4 }[interval] || 12;
  return { roundsPerHour: perHour, callsPerHour: perHour * 3 };
}
