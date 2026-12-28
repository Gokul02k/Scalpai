/**
 * The AI agents card: the settings it sends and the headline it shows.
 * The limits mirror `RunConfig.from_request` in engine/agents/runner.py.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  AGENTS_START_COMMAND,
  DEFAULT_AGENT_SETTINGS,
  agentPace,
  cleanAgentSettings,
  unreachableState,
  verdictHeadline,
} from '../app/lib/agentsView.js';

test('an unreachable server tells the user what to run', () => {
  assert.deepEqual(unreachableState(), {
    reachable: false, running: false, startCommand: './start.sh agents',
  });
  assert.equal(AGENTS_START_COMMAND, './start.sh agents');
});

test('settings fall back to defaults and stay inside the server limits', () => {
  assert.deepEqual(cleanAgentSettings(null), DEFAULT_AGENT_SETTINGS);
  assert.deepEqual(cleanAgentSettings({ symbol: 'TSLA', interval: '2m' }), DEFAULT_AGENT_SETTINGS);

  const s = cleanAgentSettings({
    symbol: 'BANKNIFTY', interval: '1m', minConfidence: 5, maxRounds: 99999,
    strategies: 'x'.repeat(5000), extra: 'dropped',
  });
  assert.equal(s.symbol, 'BANKNIFTY');
  assert.equal(s.interval, '1m');
  assert.equal(s.minConfidence, 50);
  assert.equal(s.maxRounds, 400);
  assert.equal(s.strategies.length, 2000);
  assert.equal('extra' in s, false);

  assert.equal(cleanAgentSettings({ minConfidence: 'abc' }).minConfidence, 70);
  assert.equal(cleanAgentSettings({ maxRounds: 0 }).maxRounds, 1);
});

test('only a verdict marked as a signal reads as BUY or SELL', () => {
  assert.equal(verdictHeadline(null).tone, 'idle');
  assert.deepEqual(verdictHeadline({ action: 'BUY', signal: true, confidence: 82 }),
    { tone: 'buy', title: 'BUY · 82% confidence' });
  assert.deepEqual(verdictHeadline({ action: 'SELL', signal: true, confidence: 75 }),
    { tone: 'sell', title: 'SELL · 75% confidence' });
  assert.equal(verdictHeadline({ action: 'WAIT', signal: false, confidence: 40 }).tone, 'wait');
  // Defensive: an action without the signal flag is never shown as a trade.
  assert.equal(verdictHeadline({ action: 'BUY', signal: false, confidence: 90 }).tone, 'wait');
});

test('pace is three model calls per closed bar', () => {
  assert.deepEqual(agentPace('5m'), { roundsPerHour: 12, callsPerHour: 36 });
  assert.deepEqual(agentPace('1m'), { roundsPerHour: 60, callsPerHour: 180 });
  assert.deepEqual(agentPace('15m'), { roundsPerHour: 4, callsPerHour: 12 });
});
