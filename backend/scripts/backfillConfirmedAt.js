// Backfill confirmedAt for legacy orders that recorded Confirmed directly in
// statusHistory, trackingData, or rawData (Commerce API status/updatedAt).
//
// Usage:
//   node scripts/backfillConfirmedAt.js           # dry run
//   node scripts/backfillConfirmedAt.js --apply   # write updates
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });

const mongoose = require('mongoose');
const NepalcanOrder = require('../src/models/NepalcanOrder');
const { lifecycleFields } = require('../src/utils/orderLifecycle');
const { computeOrderTimings } = require('../src/utils/orderTiming');

const apply = process.argv.includes('--apply');
const BATCH_SIZE = 500;

(async () => {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
  await mongoose.connect(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 60000,
    connectTimeoutMS: 30000,
    socketTimeoutMS: 120000
  });

  const report = {
    scannedMissingConfirmed: 0,
    resolvedFromLifecycle: 0,
    resolvedFromRawFallback: 0,
    unresolved: 0,
    modified: 0
  };
  let operations = [];

  const flush = async () => {
    if (!operations.length) return;
    if (apply) {
      const result = await NepalcanOrder.bulkWrite(operations, { ordered: false });
      report.modified += result.modifiedCount || 0;
    }
    operations = [];
  };

  const cursor = NepalcanOrder.find({ confirmedAt: null })
    .select('_id statusHistory trackingData rawData.orderStatus rawData.status rawData.updatedAt rawData.updated_at')
    .lean()
    .cursor();

  for await (const order of cursor) {
    report.scannedMissingConfirmed += 1;
    const lifecycle = lifecycleFields(order);
    const timings = computeOrderTimings(order);
    const confirmedAt = lifecycle.confirmedAt || timings.confirmedAt;
    if (!confirmedAt) {
      report.unresolved += 1;
      continue;
    }
    if (lifecycle.confirmedAt) report.resolvedFromLifecycle += 1;
    else report.resolvedFromRawFallback += 1;
    operations.push({
      updateOne: {
        filter: { _id: order._id, confirmedAt: null },
        update: { $set: { confirmedAt } }
      }
    });
    if (operations.length >= BATCH_SIZE) await flush();
  }
  await flush();

  console.log(JSON.stringify({ mode: apply ? 'applied' : 'dry-run', ...report }, null, 2));
  await mongoose.disconnect();
})().catch(async (error) => {
  console.error(error.message);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exit(1);
});
