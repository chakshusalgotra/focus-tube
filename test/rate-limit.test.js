'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter, budgetLimit } = require('../rate-limit');

test('reserves every budget or none, and reports seconds until the window resets', () => {
  let timestamp = 1_000_000;
  const limiter = createRateLimiter({ windowMs: 60_000, now: () => timestamp });
  const member = { key: 'member:1', limit: 2 };
  const source = { key: 'source:a', limit: 3 };
  assert.equal(limiter.reserve([member, source]), 0);
  assert.equal(limiter.reserve([member, source]), 0);
  timestamp += 15_000;
  assert.equal(limiter.reserve([member, source]), 45);
  // The rejected attempt did not spend the source budget.
  assert.equal(limiter.reserve([{ key: 'member:2', limit: 2 }, source]), 0);
  assert.equal(limiter.reserve([{ key: 'member:2', limit: 2 }, source]), 45);
  timestamp += 45_000;
  assert.equal(limiter.reserve([member, source]), 0);
});

test('never reports less than one second while a budget is exhausted', () => {
  let timestamp = 0;
  const limiter = createRateLimiter({ windowMs: 1_000, now: () => timestamp });
  assert.equal(limiter.reserve([{ key: 'k', limit: 1 }]), 0);
  timestamp = 999;
  assert.equal(limiter.reserve([{ key: 'k', limit: 1 }]), 1);
});

test('bounds memory by pruning expired windows and failing closed when full', () => {
  let timestamp = 0;
  const limiter = createRateLimiter({ windowMs: 10_000, maxKeys: 2, now: () => timestamp });
  assert.equal(limiter.reserve([{ key: 'a', limit: 5 }]), 0);
  assert.equal(limiter.reserve([{ key: 'b', limit: 5 }]), 0);
  assert.equal(limiter.reserve([{ key: 'c', limit: 5 }]), 10);
  timestamp = 10_000;
  assert.equal(limiter.reserve([{ key: 'c', limit: 5 }]), 0);
  assert.equal(limiter.size(), 1);
});

test('parses optional integer limits from the environment', () => {
  assert.equal(budgetLimit({}, 'LIMIT', 60), 60);
  assert.equal(budgetLimit({ LIMIT: '' }, 'LIMIT', 60), 60);
  assert.equal(budgetLimit({ LIMIT: '25' }, 'LIMIT', 60), 25);
  for (const value of ['0', '-3', '2.5', 'ten', '10001']) assert.throws(() => budgetLimit({ LIMIT: value }, 'LIMIT', 60), /LIMIT must be an integer/);
});
