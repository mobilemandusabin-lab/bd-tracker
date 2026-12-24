// Recompute the pre-calculated overview analytics snapshots from scratch.
//
// Usage: node src/scripts/rebuildAnalyticsSnapshots.js
const path = require('path');
const mongoose = require('mongoose');
const { refreshAllSnapshots, PERIODS } = require('../services/analyticsService');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');

  await mongoose.connect(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 15000,
    family: 4
  });

  console.log('Rebuilding analytics snapshots for periods:', PERIODS.join(', '));
  const refreshed = await refreshAllSnapshots();
  console.log('Analytics snapshots refreshed:', refreshed);
}

main()
  .catch((error) => {
    console.error('Rebuild failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
