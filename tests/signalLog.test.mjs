/** A merged signal row keeps the first signal's levels, which is what it is graded from. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mergeSignalLogEntry, evaluateSignalOutcome } from '../app/lib/signalLog.js';

test('a merge keeps the first levels and grading does not stop on a pre-signal bar', () => {
  const first = { id: 'a', action: 'BUY', instrument: 'NIFTY', confidence: 82, ts: '2026-08-17T04:30:00Z', time: '10:00',
    price: 24000, entry: 24000, target: 24100, stopLoss: 23970, rr: 3.3 };
  const later = { ...first, id: 'b', confidence: 85, ts: '2026-08-17T04:45:00Z', time: '10:15',
    price: 24070, entry: 24070, target: 24170, stopLoss: 24040, rr: 3.3 };
  const merged = mergeSignalLogEntry(first, later);
  assert.equal(merged.entry, 24000);
  assert.equal(merged.stopLoss, 23970);
  assert.equal(merged.confidence, 85);
  assert.equal(merged.updates, 2);
  const t0 = Date.parse('2026-08-17T04:35:00Z');
  const candles = [{ ts: t0, o: 24000, h: 24010, l: 23995, c: 24005 }];
  const out = evaluateSignalOutcome(merged, candles, t0 + 10 * 60_000);
  assert.notEqual(out?.status, 'stop');
});

test('previous close comes from the bars, not the range start', async () => {
  const { previousSessionClose } = await import('../app/lib/yahooServer.js');
  const day = (iso) => Date.parse(`${iso}T09:45:00Z`) / 1000;
  const result = {
    meta: { regularMarketTime: day('2026-12-21'), chartPreviousClose: 1565.1 },
    timestamp: [day('2026-12-17'), day('2026-12-18'), day('2026-12-21')],
    indicators: { quote: [{ close: [1250, 1244, 1230] }] },
  };
  assert.equal(previousSessionClose(result), 1244);
});
