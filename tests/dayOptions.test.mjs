/**
 * The dashboard's one-day option check. Same cases as
 * engine/tests/test_day_options.py::test_verdict_bands, so both agree.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { dayOptionsVerdict, isExpiryDay, settleEntry, atmStrike } from '../app/lib/dayOptions.js';

const exported = JSON.parse(readFileSync(new URL('../app/lib/dayOptionsModel.json', import.meta.url)));
const model = {
  ...exported,
  indices: { TEST: { r: 0.5, quantiles: { '0.5': 0.4, '0.95': 1.35 } } },
};
const fair = (0.5 * 25000 * 0.12) / Math.sqrt(252);
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('verdict bands match the engine', () => {
  const v = (straddle) => dayOptionsVerdict({ symbol: 'TEST', spot: 25000, vix: 12, straddle, model });
  assert.equal(v(fair + 20).call, 'rich');
  near(v(fair + 20).edgeSeller, 20 - model.straddle_cost_pts);
  assert.equal(v(fair - 20).call, 'cheap');
  assert.equal(v(fair + 3).call, 'fair');
  assert.equal(v(undefined).call, 'quote needed');
  near(v(undefined).sellerBreakeven, fair + model.straddle_cost_pts);
});

test('the exported model covers all three indices', () => {
  for (const s of ['NIFTY', 'BANKNIFTY', 'SENSEX']) {
    const v = dayOptionsVerdict({ symbol: s, spot: 25000, vix: 12, model: exported });
    assert.ok(v.fair > 0 && v.ranges['0.95'] > v.fair);
  }
});

test('expiry days by index', () => {
  const at = (iso) => new Date(`${iso}T10:00:00+05:30`);
  assert.equal(isExpiryDay('NIFTY', at('2026-12-22')), true);    // Tuesday
  assert.equal(isExpiryDay('NIFTY', at('2026-12-24')), false);
  assert.equal(isExpiryDay('SENSEX', at('2026-12-24')), true);   // Thursday
  assert.equal(isExpiryDay('BANKNIFTY', at('2026-12-29')), true); // last Tuesday
  assert.equal(isExpiryDay('BANKNIFTY', at('2026-12-22')), false);
});

test('settlement and strikes', () => {
  near(settleEntry({ straddle: 110, strike: 25000, spot: 25010 }, 25040, model), 110 - 40 - model.straddle_cost_pts);
  assert.equal(atmStrike(25737, 50), 25750);
  assert.equal(atmStrike(57951, 100), 58000);
});
