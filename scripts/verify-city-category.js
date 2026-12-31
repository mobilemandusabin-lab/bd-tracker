// City category classification contract checks.
// Run: node scripts/verify-city-category.js
const assert = require('assert');
const { categoryFromGroupName, classifyCityCategory } = require('../backend/src/services/cityCategoryService');

assert.strictEqual(categoryFromGroupName('To Major Cities (only main cities)'), 'major_city');
assert.strictEqual(categoryFromGroupName('Inside Valley / Same city (only add valley branches)'), 'same_city');
assert.strictEqual(categoryFromGroupName('Except Major city (all branches whole cluster)'), 'third_tier_city');
assert.strictEqual(categoryFromGroupName('Something else'), null);

const makeGroup = (name, category, branches) => ({
  name,
  category,
  branchIds: new Set(branches.map((b) => b.id)),
  branchNames: new Set(branches.map((b) => b.name.toLowerCase()))
});

const groups = [
  makeGroup('Inside Valley / Same city', 'same_city', [
    { id: '1', name: 'tinkune' }, { id: '2', name: 'newroad' }
  ]),
  makeGroup('To Major Cities (only main cities)', 'major_city', [
    { id: '1', name: 'tinkune' }, { id: '2', name: 'newroad' }, { id: '3', name: 'pokhara' }
  ]),
  makeGroup('Except Major city (all branches whole cluster)', 'third_tier_city', [
    { id: '1', name: 'tinkune' }, { id: '3', name: 'pokhara' }, { id: '4', name: 'parasi' }
  ])
];

(async () => {
  assert.strictEqual(await classifyCityCategory({ originBranch: '1', destinationBranch: '2' }, { groups }), 'same_city');
  assert.strictEqual(await classifyCityCategory({ originBranch: '1', destinationBranch: '3' }, { groups }), 'major_city');
  assert.strictEqual(await classifyCityCategory({ originBranch: '3', destinationBranch: '3' }, { groups }), 'major_city');
  assert.strictEqual(await classifyCityCategory({ originBranch: '1', destinationBranch: '4' }, { groups }), 'third_tier_city');
  assert.strictEqual(await classifyCityCategory({}, { groups }), 'na');
  console.log('CITY_CATEGORY_OK — major city group, same city, third tier, priority and missing route checks passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
