// Recompute cityCategory for every Nepalcan order using the current
// DeliveryZoneGroup definitions.
//
// Usage: node src/scripts/backfillCityCategories.js [--apply]
// Without --apply it only reports what would change.
const path = require('path');
const mongoose = require('mongoose');
const NepalcanOrder = require('../models/NepalcanOrder');
const { loadGroups, classifyCityCategory } = require('../services/cityCategoryService');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const apply = process.argv.includes('--apply');
const BATCH_SIZE = 1000;

async function main() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');

  await mongoose.connect(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 15000,
    family: 4
  });

  const groups = await loadGroups({ force: true });
  console.log('Delivery zone groups:', groups.map((g) => `${g.name} => ${g.category || 'UNCLASSIFIED'}`));
  if (groups.some((g) => !g.category)) {
    throw new Error('Unclassified delivery zone group found; refusing to backfill');
  }

  const rows = await NepalcanOrder.find({})
    .select('orderId cityCategory originBranch originBranchName destinationBranch destinationBranchName detailData.originBranch detailData.originBranchName detailData.destinationBranch detailData.destinationBranchName')
    .lean();

  console.log(`Orders to check: ${rows.length}${apply ? '' : ' (dry run)'}`);

  const transitions = {};
  const ops = [];
  for (const row of rows) {
    const detail = row.detailData || {};
    const originBranch = row.originBranch ?? detail.originBranch ?? null;
    const originBranchName = row.originBranchName ?? detail.originBranchName ?? null;
    const destinationBranch = row.destinationBranch ?? detail.destinationBranch ?? null;
    const destinationBranchName = row.destinationBranchName ?? detail.destinationBranchName ?? null;

    const next = await classifyCityCategory({
      originBranch,
      originBranchName,
      destinationBranch,
      destinationBranchName
    }, { groups });
    const prev = row.cityCategory || 'na';
    if (prev === next) continue;

    const key = `${prev} -> ${next}`;
    transitions[key] = (transitions[key] || 0) + 1;
    ops.push({
      updateOne: {
        filter: { _id: row._id },
        update: { $set: { cityCategory: next } }
      }
    });
  }

  console.log('Changes:', transitions);
  if (!apply) {
    console.log('Dry run. Re-run with --apply to save changes.');
    return;
  }

  let modified = 0;
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const result = await NepalcanOrder.bulkWrite(ops.slice(i, i + BATCH_SIZE), { ordered: false });
    modified += result.modifiedCount;
  }
  console.log(`Updated ${modified} orders`);

  const counts = await NepalcanOrder.aggregate([
    { $group: { _id: { $ifNull: ['$cityCategory', 'na'] }, count: { $sum: 1 } } },
    { $sort: { count: -1 } }
  ]);
  console.log('Category totals:', counts);

  const processing = await NepalcanOrder.aggregate([
    { $match: { orderStatus: 'Processing', followUpDismissed: { $ne: true } } },
    { $group: { _id: { $ifNull: ['$cityCategory', 'na'] }, count: { $sum: 1 } } },
    { $sort: { count: -1 } }
  ]);
  console.log('Active Processing by category:', processing);
}

main()
  .catch((error) => {
    console.error('City category backfill failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect();
  });
