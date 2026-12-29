// Timing contract checks for Pending -> Confirmed -> Delivered.
// Run: node scripts/verify-order-timing.js
const assert = require('assert');
const { computeOrderTimings, summarizeTimings, MAX_TIMING_HOURS } = require('../backend/src/utils/orderTiming');
const { lifecycleFields, statusEvent } = require('../backend/src/utils/orderLifecycle');
const { diffOrder } = require('../backend/src/services/nepalcanOrderStatsService');

const close = (actual, expected, message) => {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 0.001,
    `${message}: expected ${expected}, got ${actual}`
  );
};

// Non-adjacent history must still measure first Pending -> first Confirmed ->
// first Delivered instead of only summing adjacent transitions.
const nonAdjacent = computeOrderTimings({
  orderStatus: 'Delivered',
  statusHistory: [
    { status: 'Pending', timestamp: '2026-11-01T00:00:00.000Z', accuracy: 'exact' },
    { status: 'Processing', timestamp: '2026-11-01T02:00:00.000Z', accuracy: 'exact' },
    { status: 'Confirmed', timestamp: '2026-11-01T05:00:00.000Z', accuracy: 'exact' },
    { status: 'Shipped', timestamp: '2026-11-01T08:00:00.000Z', accuracy: 'exact' },
    { status: 'Delivered', timestamp: '2026-11-01T10:00:00.000Z', accuracy: 'exact' }
  ]
});
assert.strictEqual(nonAdjacent.hasConfirmed, true);
close(nonAdjacent.pendingToConfirmed?.hours, 5, 'Pending -> Confirmed skips Processing');
close(nonAdjacent.confirmedToDelivered?.hours, 5, 'Confirmed -> Delivered skips Shipped');
close(nonAdjacent.pendingToDelivered?.hours, 10, 'Pending -> Delivered total');
assert.strictEqual(nonAdjacent.pendingToConfirmed.accuracy, 'exact');

// Full chain: Pending -> Confirmed -> Processing -> Delivered.
const fullChain = computeOrderTimings({
  orderStatus: 'Delivered',
  statusHistory: [
    { status: 'Pending', timestamp: '2026-11-01T00:00:00.000Z', accuracy: 'exact' },
    { status: 'Confirmed', timestamp: '2026-11-01T02:00:00.000Z', accuracy: 'exact' },
    { status: 'Processing', timestamp: '2026-11-01T05:00:00.000Z', accuracy: 'exact' },
    { status: 'Delivered', timestamp: '2026-11-01T10:00:00.000Z', accuracy: 'exact' }
  ]
});
assert.strictEqual(fullChain.hasProcessing, true);
close(fullChain.pendingToConfirmed?.hours, 2, 'Pending -> Confirmed');
close(fullChain.confirmedToProcessing?.hours, 3, 'Confirmed -> Processing');
close(fullChain.processingToDelivered?.hours, 5, 'Processing -> Delivered');
close(fullChain.pendingToDelivered?.hours, 10, 'full chain Pending -> Delivered');



// Missing Pending falls back to createdAt.
const noPending = computeOrderTimings({
  createdAt: '2026-11-01T00:00:00.000Z',
  confirmedAt: '2026-11-01T03:00:00.000Z',
  deliveredAt: '2026-11-01T09:00:00.000Z'
});
close(noPending.pendingToConfirmed?.hours, 3, 'createdAt fallback -> Confirmed');
close(noPending.confirmedToDelivered?.hours, 6, 'Confirmed -> explicit deliveredAt');

// Explicit deliveredAt wins over tracking/logistics observations.
const explicitWins = computeOrderTimings({
  createdAt: '2026-11-01T00:00:00.000Z',
  confirmedAt: '2026-11-01T02:00:00.000Z',
  deliveredAt: '2026-11-02T02:00:00.000Z',
  trackingData: {
    marketplaceProcesses: [
      { process: 'delivered', createdAt: '2026-11-01T12:00:00.000Z' }
    ]
  },
  statusHistory: [
    { status: 'Delivered', timestamp: '2026-11-01T12:00:00.000Z', accuracy: 'estimated' }
  ]
});
close(explicitWins.confirmedToDelivered?.hours, 24, 'explicit deliveredAt preferred over tracking event');
assert.strictEqual(statusEvent({ deliveredAt: '2026-11-02T02:00:00.000Z', trackingData: { deliveryDate: '2026-11-01T12:00:00.000Z' } }, 'Delivered').at.toISOString(), '2026-11-02T02:00:00.000Z');

// Multiple Confirmed observations use the first (earliest) event.
const repeatedConfirmed = computeOrderTimings({
  createdAt: '2026-11-01T00:00:00.000Z',
  statusHistory: [
    { status: 'Confirmed', timestamp: '2026-11-01T06:00:00.000Z', accuracy: 'exact' },
    { status: 'Confirmed', timestamp: '2026-11-01T04:00:00.000Z', accuracy: 'exact' },
    { status: 'Delivered', timestamp: '2026-11-01T10:00:00.000Z', accuracy: 'exact' }
  ]
});
close(repeatedConfirmed.pendingToConfirmed?.hours, 4, 'first Confirmed event wins');
close(repeatedConfirmed.confirmedToDelivered?.hours, 6, 'first Confirmed -> Delivered');

// Legacy rows without Confirmed are excluded from Confirmed metrics while
// keeping Pending -> Delivered as a separate fulfillment measure.
const missingConfirmed = computeOrderTimings({
  createdAt: '2026-11-01T00:00:00.000Z',
  statusHistory: [
    { status: 'Pending', timestamp: '2026-11-01T00:00:00.000Z', accuracy: 'exact' },
    { status: 'Processing', timestamp: '2026-11-01T02:00:00.000Z', accuracy: 'exact' },
    { status: 'Delivered', timestamp: '2026-11-01T10:00:00.000Z', accuracy: 'exact' }
  ]
});
assert.strictEqual(missingConfirmed.hasConfirmed, false);
assert.strictEqual(missingConfirmed.pendingToConfirmed, null);
assert.strictEqual(missingConfirmed.confirmedToDelivered, null);
close(missingConfirmed.pendingToDelivered?.hours, 10, 'legacy fulfillment still measured');
assert.strictEqual(missingConfirmed.confirmedToProcessing, null);
close(missingConfirmed.processingToDelivered?.hours, 8, 'Processing -> Delivered works without Confirmed');

// rawData fallback recovers legacy Confirmed observations when no field/history exists.
const rawFallback = computeOrderTimings({
  createdAt: '2026-11-01T00:00:00.000Z',
  rawData: { orderStatus: 'confirmed', updatedAt: '2026-11-01T03:00:00.000Z' },
  deliveredAt: '2026-11-01T09:00:00.000Z'
});
assert.strictEqual(rawFallback.hasConfirmed, true);
close(rawFallback.pendingToConfirmed?.hours, 3, 'rawData Confirmed fallback');
close(rawFallback.confirmedToDelivered?.hours, 6, 'rawData Confirmed -> Delivered');

// summarizeTimings reports sample sizes and excludes missing/outlier spans.
const outlierHours = MAX_TIMING_HOURS + 1;
const summary = summarizeTimings([
  nonAdjacent,
  missingConfirmed,
  computeOrderTimings({
    createdAt: '2026-11-01T00:00:00.000Z',
    confirmedAt: '2026-11-01T01:00:00.000Z',
    deliveredAt: '2026-11-01T02:00:00.000Z'
  }),
  computeOrderTimings({
    createdAt: '2026-11-01T00:00:00.000Z',
    confirmedAt: new Date(new Date('2026-11-01T00:00:00.000Z').getTime() + outlierHours * 3600000).toISOString(),
    deliveredAt: new Date(new Date('2026-11-01T00:00:00.000Z').getTime() + (outlierHours + 1) * 3600000).toISOString()
  })
]);
assert.strictEqual(summary.pendingToConfirmed.sampleSize, 2, 'missing Confirmed and outlier excluded');
assert.strictEqual(summary.pendingToConfirmed.estimatedSampleSize, 1, 'exact history is not counted as estimated');
close(summary.pendingToConfirmed.averageHours, 3, 'confirmed average');
assert.strictEqual(summary.confirmedToDelivered.sampleSize, 3, 'valid Confirmed -> Delivered spans remain eligible');
close(summary.confirmedToDelivered.averageHours, 2.33, 'confirmed -> delivered average (2-decimal rounding)');
assert.strictEqual(summary.pendingToDelivered.sampleSize, 3, 'missing Confirmed still counts for fulfillment');
assert.ok(summary.pendingToDelivered.averageHours > 0);

// Stats deltas keep Confirmed as its own bucket (never relabeled Processing).
const delta = diffOrder(
  { orderStatus: 'Pending', totalAmount: 100, customer: 'Asha', deliveredAt: null },
  { orderStatus: 'Confirmed', totalAmount: 100, customer: 'Asha', deliveredAt: null }
);
assert.strictEqual(delta.statusCounts.Pending, -1);
assert.strictEqual(delta.statusCounts.Confirmed, 1);
assert.strictEqual(delta.statusCounts.Processing || 0, 0);
assert.strictEqual(delta.revenue, 0);
const confirmedNew = diffOrder(null, { orderStatus: 'Confirmed', totalAmount: 250, customer: 'Bikash', deliveredAt: null });
assert.strictEqual(confirmedNew.statusCounts.Confirmed, 1);

// lifecycleFields exposes Confirmed like the other lifecycle markers.
const fields = lifecycleFields({
  confirmedAt: '2026-11-01T03:00:00.000Z',
  deliveredAt: '2026-11-01T09:00:00.000Z'
});
assert.strictEqual(fields.confirmedAt.toISOString(), '2026-11-01T03:00:00.000Z');
assert.strictEqual(fields.dateQuality.confirmed.accuracy, 'estimated');

console.log('ORDER_TIMING_OK — non-adjacent, explicit dates, legacy exclusion, coverage, outliers, and stats deltas passed');
