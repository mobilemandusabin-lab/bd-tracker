const DeliveryZoneGroup = require('../models/DeliveryZoneGroup');

const CATEGORY_PRIORITY = ['same_city', 'major_city', 'third_tier_city'];

const normalizeName = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

const categoryFromGroupName = (name) => {
  const n = normalizeName(name);
  if (!n) return null;
  if (n.includes('same city') || n.includes('inside valley')) return 'same_city';
  if (n.includes('major city') && (n.includes('to major') || n.includes('major cities'))) return 'major_city';
  if (n.includes('except major') || n.includes('third tier')) return 'third_tier_city';
  return null;
};

let groupsCache = null;
let groupsCacheAt = 0;
const GROUPS_TTL_MS = 5 * 60 * 1000;

const loadGroups = async ({ force = false } = {}) => {
  if (!force && groupsCache && (Date.now() - groupsCacheAt) < GROUPS_TTL_MS) return groupsCache;
  const groups = await DeliveryZoneGroup.find({}).lean();
  groupsCache = groups.map((g) => {
    const category = categoryFromGroupName(g.name);
    const branchIds = new Set();
    const branchNames = new Set();
    for (const b of g.branches || []) {
      if (b?.nepalcanId) branchIds.add(String(b.nepalcanId).trim());
      if (b?.name) branchNames.add(normalizeName(b.name));
    }
    return { ...g, category, branchIds, branchNames };
  });
  groupsCacheAt = Date.now();
  return groupsCache;
};

const branchInGroup = (group, branchId, branchName) => {
  const id = branchId ? String(branchId).trim() : '';
  const name = normalizeName(branchName);
  if (id && group.branchIds.has(id)) return true;
  if (name && group.branchNames.has(name)) return true;
  return false;
};

const classifyCityCategory = async ({ originBranch, originBranchName, destinationBranch, destinationBranchName }, opts = {}) => {
  const groups = opts.groups || await loadGroups(opts);
  const hasAnyBranch = Boolean(originBranch || originBranchName || destinationBranch || destinationBranchName);
  if (!hasAnyBranch) return 'na';

  for (const category of CATEGORY_PRIORITY) {
    const group = groups.find((g) => g.category === category);
    if (!group) continue;
    const originIn = branchInGroup(group, originBranch, originBranchName);
    const destIn = branchInGroup(group, destinationBranch, destinationBranchName);
    if (originIn && destIn) return category;
  }
  return 'na';
};

const classifyAndGetDetails = async (order, opts = {}) => {
  const groups = opts.groups || await loadGroups(opts);
  const cityCategory = await classifyCityCategory({
    originBranch: order.originBranch,
    originBranchName: order.originBranchName,
    destinationBranch: order.destinationBranch,
    destinationBranchName: order.destinationBranchName
  }, { groups });

  const nepalcanRoute = [order.originBranchName || order.originBranch, order.destinationBranchName || order.destinationBranch]
    .map((v) => String(v || '').trim()).filter(Boolean);
  const ncmRoute = [order.ncmOriginBranch, order.ncmDestinationBranch]
    .map((v) => String(v || '').trim()).filter(Boolean);

  let ncmRouteMismatch = false;
  let ncmRouteMismatchDetails = null;
  if (nepalcanRoute.length === 2 && ncmRoute.length === 2) {
    const n1 = nepalcanRoute.map(normalizeName);
    const n2 = ncmRoute.map(normalizeName);
    ncmRouteMismatch = n1[0] !== n2[0] || n1[1] !== n2[1];
    if (ncmRouteMismatch) {
      ncmRouteMismatchDetails = {
        nepalcanOrigin: nepalcanRoute[0],
        nepalcanDestination: nepalcanRoute[1],
        ncmOrigin: ncmRoute[0],
        ncmDestination: ncmRoute[1]
      };
    }
  }

  return { cityCategory, ncmRouteMismatch, ncmRouteMismatchDetails };
};

module.exports = {
  loadGroups,
  classifyCityCategory,
  classifyAndGetDetails,
  categoryFromGroupName,
  normalizeName
};
