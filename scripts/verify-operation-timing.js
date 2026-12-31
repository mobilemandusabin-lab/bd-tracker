// Operation timing contract checks: internal (placed -> pickup/drop-off created),
// awaiting collection (created -> collected), external (collected -> delivered),
// total (placed -> delivered), plus sample/outlier handling.
// Run: node scripts/verify-operation-timing.js
const assert = require('assert');
const {
  computeOperationTimings,
  summarizeOperationTimings,
  isHandoverCreatedLabel
} = require('../backend/src/utils/operationTimeline');
const { MAX_TIMING_HOURS } = require('../backend/src/utils/orderTiming');

const close = (actual, expected, message) => {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 0.001,
    `${message}: expected ${expected}, got ${actual}`
  );
};

assert.strictEqual(isHandoverCreatedLabel('Pickup Order Created'), true, 'pickup created label');
assert.strictEqual(isHandoverCreatedLabel('Drop off Order Created'), true, 'drop-off created label');
assert.strictEqual(isHandoverCreatedLabel('Drop off Order Collected'), false, 'collected is not created');
assert.strictEqual(isHandoverCreatedLabel('Order Created'), false, 'commerce order created ignored');

// 1. Pickup flow with NCM portal timeline (newest-first, Nepal time).
const pickup = computeOperationTimings({
  orderStatus: 'Delivered',
  createdAt: '2026-11-01T00:00:00.000Z',
  ncmStatusTimeline: [
    { status: 'Delivered', at: 'Nov. 4, 2026, 10:00 a.m.' },
    { status: 'Pickup Complete', at: 'Nov. 2, 2026, 10:00 a.m.' },
    { status: 'Pickup Order Created', at: 'Nov. 1, 2026, 12:00 p.m.' }
  ]
});
assert.strictEqual(pickup.hasCreated, true, 'pickup has created');
assert.strictEqual(pickup.hasCollected, true, 'pickup has collected');
assert.strictEqual(pickup.hasDelivered, true, 'pickup has delivered');
close(pickup.internal.hours, 6.25, 'pickup internal hours');
close(pickup.awaitingCollection.hours, 22, 'pickup awaiting collection hours');
close(pickup.external.hours, 48, 'pickup external hours');
close(pickup.total.hours, 76.25, 'pickup total hours');
assert.strictEqual(pickup.external.accuracy, 'exact', 'portal timeline is exact');

// 2. Drop-off flow where delivery comes from lifecycle deliveredAt fallback.
const dropoff = computeOperationTimings({
  orderStatus: 'Delivered',
  createdAt: '2026-11-01T00:00:00.000Z',
  deliveredAt: '2026-11-03T00:00:00.000Z',
  statusHistory: [
    { status: 'Delivered', timestamp: '2026-11-03T00:00:00.000Z', source: 'ncm_portal', accuracy: 'estimated' }
  ],
  ncmStatusTimeline: [
    { status: 'Drop off Order Collected', at: 'Nov. 1, 2026, 5:00 p.m.' },
    { status: 'Drop off Order Created', at: 'Nov. 1, 2026, 10:00 a.m.' }
  ]
});
close(dropoff.internal.hours, 4.25, 'drop-off internal hours');
close(dropoff.awaitingCollection.hours, 7, 'drop-off awaiting collection hours');
close(dropoff.external.hours, 36.75, 'drop-off external hours to lifecycle deliveredAt');
assert.strictEqual(dropoff.external.accuracy, 'estimated', 'lifecycle fallback marked estimated');

// 3. Logistics tracker fallback with no handover-created event: external leg
// still works, internal/awaiting remain missing instead of being fabricated.
const trackingFallback = computeOperationTimings({
  orderStatus: 'Delivered',
  createdAt: '2026-09-27T00:00:00.000Z',
  trackingData: {
    processHistory: [
      { date: '2026-09-27T05:35:04.864Z', label: 'Order Created' },
      { date: '2026-09-30T09:30:21.856Z', label: 'Pickup Completed' },
      { date: '2026-10-01T03:20:14.203Z', label: 'Delivery Completed' }
    ]
  }
});
assert.strictEqual(trackingFallback.internal, null, 'no handover created -> no internal span');
assert.strictEqual(trackingFallback.awaitingCollection, null, 'no created -> no awaiting span');
assert.strictEqual(trackingFallback.hasCollected, true, 'tracking collected detected');
close(trackingFallback.external.hours, 17.8312, 'tracking fallback external hours');
assert.ok(trackingFallback.total, 'tracking fallback total exists');

// 4. Missing delivered event: internal completed, external/total null.
const inTransit = computeOperationTimings({
  orderStatus: 'Processing',
  createdAt: '2026-11-01T00:00:00.000Z',
  ncmStatusTimeline: [
    { status: 'Pickup Complete', at: 'Nov. 2, 2026, 10:00 a.m.' },
    { status: 'Pickup Order Created', at: 'Nov. 1, 2026, 12:00 p.m.' }
  ]
});
assert.strictEqual(inTransit.hasDelivered, false, 'in-transit has no delivered');
assert.ok(inTransit.internal, 'in-transit internal exists');
assert.ok(inTransit.awaitingCollection, 'in-transit awaiting exists');
assert.strictEqual(inTransit.external, null, 'in-transit external missing');
assert.strictEqual(inTransit.total, null, 'in-transit total missing');

// 5. Summary excludes outliers and reports sample/estimated counts.
const outlier = computeOperationTimings({
  createdAt: '2026-01-01T00:00:00.000Z',
  ncmStatusTimeline: [
    { status: 'Pickup Order Created', at: 'Jan. 2, 2026, 12:00 p.m.' },
    { status: 'Pickup Complete', at: 'Jan. 3, 2026, 12:00 p.m.' },
    { status: 'Delivered', at: 'Feb. 15, 2026, 12:00 p.m.' }
  ]
});
assert.ok(outlier.total.hours > MAX_TIMING_HOURS, 'fixture exceeds outlier cap');
const summary = summarizeOperationTimings([pickup, dropoff, trackingFallback, inTransit, outlier]);
assert.strictEqual(summary.internal.sampleSize, 4, 'internal samples (pickup, dropoff, in-transit, outlier)');
assert.strictEqual(summary.awaitingCollection.sampleSize, 4, 'awaiting samples (pickup, dropoff, in-transit, outlier)');
assert.strictEqual(summary.external.sampleSize, 3, 'external samples exclude in-transit and cap outlier external');
assert.strictEqual(summary.total.sampleSize, 3, 'total samples exclude in-transit and outlier total');
assert.strictEqual(summary.internal.estimatedSampleSize, 0, 'internal exact samples');
assert.strictEqual(summary.external.estimatedSampleSize, 1, 'dropoff lifecycle fallback is estimated');
assert.strictEqual(summary.coverage.orders, 5, 'coverage total orders');
assert.strictEqual(summary.coverage.withCreated, 4, 'coverage with created');
assert.strictEqual(summary.coverage.withCollected, 5, 'coverage with collected');
assert.strictEqual(summary.coverage.deliveredOrders, 4, 'coverage delivered');

console.log('OPERATION_TIMING_OK — internal, awaiting, external, total, fallback, missing, outlier and coverage checks passed');
