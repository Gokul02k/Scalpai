/**
 * The Invest tab's arithmetic. Same cases as engine/tests/test_positional.py,
 * so the browser and the engine agree on what to place.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { allocationOrders, allocationPlan, needsRebalance } from '../app/lib/allocation.js';

const bySymbol = (orders) => Object.fromEntries(orders.map((o) => [o.symbol, o]));

test('rebalance orders round down and reach target', () => {
  const o = bySymbol(allocationOrders({
    target: { A: 0.5, B: 0.5 }, prices: { A: 100, B: 50 }, holdings: { A: 80, B: 40 },
  }));
  assert.equal(o.A.side, 'SELL');
  assert.equal(o.A.qty, 30);
  assert.equal(o.B.side, 'BUY');
  assert.equal(o.B.qty, 60);
});

test('new cash only buys and never overspends', () => {
  const orders = allocationOrders({
    target: { A: 0.5, B: 0.5 }, prices: { A: 100, B: 33 }, holdings: { A: 80, B: 40 },
    cash: 1000, sell: false,
  });
  assert.ok(orders.every((o) => o.side !== 'SELL'));
  assert.ok(orders.reduce((s, o) => s + o.value, 0) <= 1000);
  const o = bySymbol(orders);
  assert.equal(o.B.side, 'BUY');
  assert.equal(o.A.side, 'HOLD');
});

test('the band decides whether to rebalance', () => {
  const t = { A: 0.5, B: 0.5 };
  assert.equal(needsRebalance(t, { A: 0.54, B: 0.46 }, 0.05), false);
  assert.equal(needsRebalance(t, { A: 0.56, B: 0.44 }, 0.05), true);
});

test('a first purchase splits cash across all four', () => {
  const prices = { NIFTYBEES: 290, JUNIORBEES: 780, GOLDBEES: 102, MON100: 291 };
  const plan = allocationPlan({ prices, cash: 200000 });
  assert.equal(plan.orders.length, 4);
  assert.ok(plan.orders.every((o) => o.side === 'BUY'));
  const spent = plan.orders.reduce((s, o) => s + o.value, 0);
  assert.ok(spent <= 200000 && spent > 195000);
});

test('inside the band with no cash, nothing is placed', () => {
  const prices = { NIFTYBEES: 100, JUNIORBEES: 100, GOLDBEES: 100, MON100: 100 };
  const plan = allocationPlan({ prices, holdings: { NIFTYBEES: 27, JUNIORBEES: 25, GOLDBEES: 24, MON100: 24 } });
  assert.equal(plan.rebalance, false);
  assert.deepEqual(plan.orders, []);
});

test('a missing price withholds orders rather than guessing', () => {
  const plan = allocationPlan({ prices: { NIFTYBEES: 100, JUNIORBEES: 100, GOLDBEES: 100 }, cash: 10000 });
  assert.deepEqual(plan.missing, ['MON100']);
  assert.deepEqual(plan.orders, []);
});
