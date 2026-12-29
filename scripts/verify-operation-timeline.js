// Operations timeline contract checks: internal ops (before collection) vs
// external logistics (from drop-off collected / pickup complete onward).
// Run: node scripts/verify-operation-timeline.js
const assert = require('assert');
const { buildOperationTimeline, parseNcmDate, handoverType } = require('../backend/src/utils/operationTimeline');

const assertEqual = (actual, expected, message) => {
  assert.strictEqual(actual, expected, `${message}: expected ${expected}, got ${actual}`);
};

// NCM portal date parsing (Nepal time UTC+05:45)
assertEqual(parseNcmDate('Nov. 26, 2026, 12:10 p.m.').toISOString(), '2026-11-26T06:25:00.000Z', 'NCM p.m. parse');
assertEqual(parseNcmDate('Aug. 9, 2026, 10:04 a.m.').toISOString(), '2026-08-09T04:19:00.000Z', 'NCM a.m. parse');
assertEqual(parseNcmDate('Sept. 30, 2026, 3:15 p.m.').toISOString(), '2026-09-30T09:30:00.000Z', 'NCM Sept parse');
assertEqual(handoverType('Drop off Order Collected'), 'dropoff', 'drop-off handover');
assertEqual(handoverType('Pickup Complete'), 'pickup', 'pickup handover');
assertEqual(handoverType('Pickup Order Created'), null, 'pickup creation is not handover');
assertEqual(handoverType('Drop off Order Created'), null, 'drop-off creation is not handover');

const now = new Date('2026-12-01T00:00:00.000Z');

// 1. Synced order still pre-handover: pickup created/sent for pickup only.
const preHandover = buildOperationTimeline({
  orderStatus: 'Processing',
  createdAt: '2026-11-01T00:00:00.000Z',
  confirmedAt: '2026-11-01T02:00:00.000Z',
  processingAt: '2026-11-01T04:00:00.000Z',
  statusHistory: [
    { status: 'Pending', timestamp: '2026-11-01T00:00:00.000Z', source: 'commerce_api' },
    { status: 'Confirmed', timestamp: '2026-11-01T02:00:00.000Z', source: 'commerce_api' },
    { status: 'Processing', timestamp: '2026-11-01T04:00:00.000Z', source: 'commerce_api' }
  ],
  ncmStatusTimeline: [
    { status: 'Sent for Pickup', at: 'Nov. 4, 2026, 10:53 p.m.' },
    { status: 'Pickup Order Created', at: 'Nov. 4, 2026, 5:02 p.m.' }
  ]
}, now);
assertEqual(preHandover.phase, 'internal', 'pre-handover phase');
assertEqual(preHandover.handover, null, 'pre-handover has no handover');
assertEqual(preHandover.waitingFor, 'Drop-off or pickup collection', 'waiting for collection');
assert.deepStrictEqual(preHandover.external, [], 'pre-handover external empty');
assert.ok(preHandover.internal.some(e => e.label === 'Pickup Order Created'), 'pickup created is internal');
assert.ok(preHandover.internal.some(e => e.label === 'Sent for Pickup'), 'sent for pickup is internal');
// Processing (Nov 1 04:00) -> now (Dec 1) = 29.833d = 716h
assertEqual(preHandover.internalHours, 716, 'internal wait hours');

// 2. Drop-off handed over and in transit: collection begins external timeline.
const inTransit = buildOperationTimeline({
  orderStatus: 'Processing',
  createdAt: '2026-11-25T00:00:00.000Z',
  confirmedAt: '2026-11-25T02:00:00.000Z',
  processingAt: '2026-11-25T04:00:00.000Z',
  ncmStatusTimeline: [
    { status: 'Arrived at LUBHU', at: 'Nov. 26, 2026, 2:40 p.m.' },
    { status: 'Dispatched to LUBHU', at: 'Nov. 26, 2026, 2:18 p.m.' },
    { status: 'Drop off Order Collected', at: 'Nov. 26, 2026, 12:10 p.m.' },
    { status: 'Drop off Order Created', at: 'Nov. 25, 2026, 7:13 p.m.' }
  ]
}, now);
assertEqual(inTransit.phase, 'external', 'external phase after collection');
assertEqual(inTransit.handover.type, 'dropoff', 'dropoff handover type');
assertEqual(inTransit.handover.label, 'Drop off Order Collected', 'handover label');
assertEqual(inTransit.external[0].label, 'Drop off Order Collected', 'handover first external event');
assert.deepStrictEqual(
  inTransit.external.map(e => e.label),
  ['Drop off Order Collected', 'Dispatched to LUBHU', 'Arrived at LUBHU'],
  'external events chronological'
);
assert.ok(inTransit.internal.some(e => e.label === 'Drop off Order Created'), 'drop off created internal');
// Processing Nov 25 04:00Z -> handover Nov 26 06:25Z = 26.4h
assertEqual(inTransit.internalHours, 26.4, 'internal hours to handover');
// Handover Nov 26 06:25Z -> now Dec 1 00:00Z = 113.6h
assertEqual(inTransit.externalHours, 113.6, 'external hours in transit');

// 3. Pickup complete and delivered: full external leg up to delivered.
const delivered = buildOperationTimeline({
  orderStatus: 'Delivered',
  createdAt: '2026-09-28T00:00:00.000Z',
  processingAt: '2026-09-28T06:00:00.000Z',
  deliveredAt: '2026-10-01T03:38:42.881Z',
  ncmStatusTimeline: [
    { status: 'Delivered', at: 'Oct. 1, 2026, 9:23 a.m.' },
    { status: 'Sent for Delivery', at: 'Oct. 1, 2026, 9:05 a.m.' },
    { status: 'Arrived at GODAWARI', at: 'Oct. 1, 2026, 8:57 a.m.' },
    { status: 'Pickup Complete', at: 'Sept. 30, 2026, 3:15 p.m.' },
    { status: 'Sent for Pickup', at: 'Sept. 28, 2026, 6:46 p.m.' },
    { status: 'Pickup Order Created', at: 'Sept. 28, 2026, 4:57 p.m.' }
  ]
}, now);
assertEqual(delivered.phase, 'delivered', 'delivered phase');
assertEqual(delivered.handover.type, 'pickup', 'pickup handover type');
assertEqual(delivered.external[0].label, 'Pickup Complete', 'handover first external event');
assert.ok(delivered.internal.some(e => e.label === 'Sent for Pickup'), 'sent for pickup internal');
assert.equal(delivered.external.filter(e => /^delivered$/i.test(e.label)).length, 1, 'single Delivered event');
assert.ok(delivered.external.some(e => e.label === 'Sent for Delivery'), 'sent for delivery external');
assert.equal(delivered.externalHours, 18.1, 'external hours to delivered');

// 4. No portal timeline (most follow-up orders): internal only, no faked external events.
const noTimeline = buildOperationTimeline({
  orderStatus: 'Processing',
  createdAt: '2026-11-10T00:00:00.000Z',
  processingAt: '2026-11-10T03:00:00.000Z',
  statusHistory: [
    { status: 'Pending', timestamp: '2026-11-10T00:00:00.000Z', source: 'commerce_api' },
    { status: 'Processing', timestamp: '2026-11-10T03:00:00.000Z', source: 'commerce_api' }
  ]
}, now);
assertEqual(noTimeline.phase, 'internal', 'no timeline phase');
assertEqual(noTimeline.hasNcmTimeline, false, 'no ncm timeline flag');
assert.deepStrictEqual(noTimeline.external, [], 'no external events');
assert.deepStrictEqual(noTimeline.internal.map(e => e.label), ['Order Placed', 'Processing'], 'lifecycle internal steps');
assertEqual(noTimeline.waitingFor, 'Drop-off or pickup collection', 'waiting for collection');

// 5. Logistics tracker fallback (processHistory) when NCM portal not synced.
const fallback = buildOperationTimeline({
  orderStatus: 'Processing',
  createdAt: '2026-09-27T00:00:00.000Z',
  processingAt: '2026-09-27T00:30:00.000Z',
  trackingData: {
    processHistory: [
      { date: '2026-09-27T05:35:04.864Z', label: 'Order Created' },
      { date: '2026-09-28T11:12:37.981Z', label: 'Order Dispatched' },
      { date: '2026-09-30T09:30:21.856Z', label: 'Pickup Completed' },
      { date: '2026-09-30T14:41:08.300Z', label: 'Shipment Dispatched' },
      { date: '2026-10-01T03:20:14.203Z', label: 'Sent for Delivery' }
    ]
  }
}, now);
assertEqual(fallback.phase, 'external', 'fallback external phase');
assertEqual(fallback.handover.type, 'pickup', 'fallback pickup handover');
assert.equal(fallback.external.filter(e => e.label === 'Pickup Completed').length, 1, 'fallback single handover');
assert.ok(fallback.external.some(e => e.label === 'Shipment Dispatched'), 'fallback shipment dispatch external');
assert.ok(fallback.internal.some(e => e.label === 'Order Dispatched'), 'fallback order dispatched internal');

console.log('OPERATION_TIMELINE_OK — drop-off, pickup, pre-handover, no-timeline and fallback checks passed');
