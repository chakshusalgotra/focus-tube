'use strict';

// In-memory fixed-window budgets for cheap, high-volume routes. Unlike the durable
// login budgets in db.js, a restart resets these windows, which is acceptable for
// throttling outbound traffic and keeps per-request SQLite writes off the hot path.
function createRateLimiter({ windowMs = 60_000, maxKeys = 10_000, now = Date.now } = {}) {
  const windows = new Map();

  function prune(timestamp) {
    for (const [key, window] of windows) if (window.resetAt <= timestamp) windows.delete(key);
  }

  // Reserves one attempt against every budget, or none if any budget is exhausted.
  // Returns 0 when admitted, otherwise the whole seconds until the caller may retry.
  function reserve(budgets) {
    const timestamp = now();
    const current = budgets.map(budget => {
      const window = windows.get(budget.key);
      return { ...budget, window: window && window.resetAt > timestamp ? window : null };
    });
    const blocked = current.filter(budget => budget.window && budget.window.count >= budget.limit);
    if (blocked.length) return Math.max(...blocked.map(budget => Math.max(1, Math.ceil((budget.window.resetAt - timestamp) / 1000))));
    const added = current.filter(budget => !budget.window).length;
    if (windows.size + added > maxKeys) prune(timestamp);
    if (windows.size + added > maxKeys) return Math.ceil(windowMs / 1000);
    for (const budget of current) {
      if (budget.window) budget.window.count++;
      else windows.set(budget.key, { count: 1, resetAt: timestamp + windowMs });
    }
    return 0;
  }

  return { reserve, size: () => windows.size };
}

function budgetLimit(environment, name, fallback) {
  if (environment[name] === undefined || environment[name] === '') return fallback;
  const value = Number(environment[name]);
  if (!Number.isInteger(value) || value < 1 || value > 10_000) throw new Error(`${name} must be an integer between 1 and 10000.`);
  return value;
}

module.exports = { createRateLimiter, budgetLimit };
