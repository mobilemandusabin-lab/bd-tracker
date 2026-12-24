const mongoose = require('mongoose');

const statusHistorySchema = new mongoose.Schema({
  status: {
    type: String,
    required: true,
    enum: ['Pending', 'Hold', 'Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered']
  },
  timestamp: {
    type: Date,
    default: Date.now
  },
  source: {
    type: String,
    enum: ['commerce_api', 'logistics_api', 'ncm_portal', 'manual', 'observed', 'legacy'],
    default: 'legacy'
  },
  accuracy: {
    type: String,
    enum: ['exact', 'estimated', 'unknown'],
    default: 'estimated'
  }
});

const nepalcanOrderSchema = new mongoose.Schema({
  // Nepalcan order ID
  orderId: {
    type: String,
    required: true,
    unique: true
  },
  // Internal ID from Nepalcan
  nepalcanId: {
    type: String,
    unique: true,
    sparse: true
  },
  // External logistics IDs from Commerce API (processing orders)
  // NCM = externalNonHeavyLogisticsId, NCL = externalLogisticsOrderId
  ncmOrderId: {
    type: String,
    default: null
  },
  nclOrderId: {
    type: String,
    default: null
  },
  // Manually added NCM ID (takes precedence for portal sync). Commerce-synced ID remains read-only.
  ncmManualOrderId: {
    type: String,
    default: null
  },
  ncmIdChangeLogs: [{
    field: { type: String },
    oldValue: { type: String, default: null },
    newValue: { type: String, default: null },
    changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    changedByName: { type: String, default: null },
    changedAt: { type: Date, default: Date.now }
  }],
  // NCM portal logistics data (synced from portal.nepalcanmove.com for Processing orders only)
  ncmOriginBranch: { type: String, default: null },
  ncmDestinationBranch: { type: String, default: null },
  ncmWeight: { type: String, default: null },
  ncmDeliveryCharge: { type: String, default: null },
  ncmDeliveryType: { type: String, default: null },
  ncmPortalStatus: { type: String, default: null },
  ncmPriceChangeLogs: [{ type: mongoose.Schema.Types.Mixed }],
  ncmRedirectLogs: [{ type: mongoose.Schema.Types.Mixed }],
  ncmStatusTimeline: [{ type: mongoose.Schema.Types.Mixed }],
  ncmPortalSyncedAt: { type: Date, default: null },
  // Weight/price issue tracking
  ourWeight: { type: String, default: null },
  ourWeightKg: { type: Number, default: null },
  ncmWeightKg: { type: Number, default: null },
  weightMismatch: { type: Boolean, default: false },
  weightIssueResolved: { type: Boolean, default: false },
  weightResolutionNote: { type: String, default: null },
  weightResolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  weightResolvedByName: { type: String, default: null },
  weightResolvedAt: { type: Date, default: null },
  priceIssueResolved: { type: Boolean, default: false },
  priceResolutionNote: { type: String, default: null },
  priceResolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  priceResolvedByName: { type: String, default: null },
  priceResolvedAt: { type: Date, default: null },
  // Follow-up operations dismiss (admin hide)
  followUpDismissed: { type: Boolean, default: false },
  followUpDismissedAt: { type: Date, default: null },
  followUpDismissedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  followUpDismissedByName: { type: String, default: null },
  // Nepalcan sync (Commerce) route - source of truth for city classification
  originBranch: { type: String, default: null },
  originBranchName: { type: String, default: null },
  destinationBranch: { type: String, default: null },
  destinationBranchName: { type: String, default: null },
  cityCategory: {
    type: String,
    enum: ['same_city', 'major_city', 'third_tier_city', 'na'],
    default: null
  },
  ncmRouteMismatch: { type: Boolean, default: false },
  ncmRouteMismatchDetails: { type: mongoose.Schema.Types.Mixed, default: null },
  customer: {
    type: String,
    required: true
  },
  vendor: {
    type: String
  },
  vendor_lead_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Lead',
    default: null
  },
  vendor_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Vendor',
    default: null
  },
  source: {
    type: String
  },
  orderStatus: {
    type: String,
    // Confirmed is a first-class lifecycle state (Pending -> Confirmed -> Delivered).
    enum: ['Pending', 'Hold', 'Processing', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled', 'Returned', 'Returning', 'Return Processing', 'Return Delivered'],
    default: 'Pending'
  },
  isRTV: { type: Boolean, default: false },
  externalDeliveryEvent: { type: String, default: null },
  externalDeliveryCharge: { type: Number, default: null },
  externalCodCollected: { type: mongoose.Schema.Types.Mixed, default: null },
  externalPriceChanged: { type: Boolean, default: false },
  lastStatusChangedAt: { type: Date, default: null },
  paymentStatus: {
    type: String
  },
  paymentMethod: {
    type: String
  },
  totalAmount: {
    type: Number,
    required: true,
    min: 0
  },
  shippingAmount: {
    type: Number,
    default: 0
  },
  createdAt: {
    type: Date
  },
  // Lifecycle dates are deliberately separate from createdAt. Revenue and
  // status-event reporting must use these dates, not the order placement date.
  confirmedAt: { type: Date, default: null },
  processingAt: { type: Date, default: null },
  shippedAt: { type: Date, default: null },
  deliveredAt: { type: Date, default: null },
  cancelledAt: { type: Date, default: null },
  returnedAt: { type: Date, default: null },
  // Nepalcan API's last-modified timestamp — used for delta sync
  apiUpdatedAt: {
    type: Date
  },
  // ponytail: sha1 of synced commerce fields — skip rows whose hash matches
  syncHash: {
    type: String,
    default: null
  },
  // Track status changes with timestamps
  statusHistory: [statusHistorySchema],
  // Full order data from API
  rawData: {
    type: mongoose.Schema.Types.Mixed
  },
  // Full tracking snapshot from logistics API, captured during sync
  trackingData: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  // Detailed Commerce order snapshot; image objects are stored as URL-only
  detailData: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  detailFetchedAt: {
    type: Date,
    default: null
  },
  // Retry tracking for failed detail fetches; failures must not be marked as fetched.
  detailFetchAttempts: {
    type: Number,
    default: 0
  },
  detailLastAttemptAt: {
    type: Date,
    default: null
  },
  // Order-level amount change history
  priceHistory: [{
    field: { type: String },
    oldValue: { type: Number },
    newValue: { type: Number },
    source: { type: String, enum: ['sync', 'manual'], default: 'sync' },
    timestamp: { type: Date, default: Date.now }
  }],
  // Last synced with Nepalcan
  lastSyncedAt: {
    type: Date,
    default: Date.now
  },
  // Pre-computed total processing duration in hours (first status to last status)
  processingDurationHours: {
    type: Number,
    default: null
  },
  // Source of the current orderStatus value
  statusSource: {
    type: String,
    enum: ['commerce_api', 'logistics_api', 'manual'],
    default: 'commerce_api'
  }
}, {
  // ponytail: createdAt must stay API time — auto-createdAt stomps explicit
  // $setOnInsert values on upsert, so only updatedAt is automatic
  timestamps: { createdAt: false, updatedAt: true }
});

// Calculate time spent in each status
nepalcanOrderSchema.methods.getProcessingTimes = function() {
  const history = this.statusHistory.sort((a, b) => a.timestamp - b.timestamp);
  const times = {};
  
  for (let i = 0; i < history.length - 1; i++) {
    const current = history[i];
    const next = history[i + 1];
    const timeDiff = new Date(next.timestamp) - new Date(current.timestamp);
    const hours = Math.round(timeDiff / (1000 * 60 * 60));
    
    const key = `${current.status}_to_${next.status}`;
    times[key] = hours;
  }
  
  return times;
};

// Calculate average time from Pending to Delivered
nepalcanOrderSchema.methods.getTotalFulfillmentTime = function() {
  const history = this.statusHistory.sort((a, b) => a.timestamp - b.timestamp);
  
  const pendingEntry = history.find(h => h.status === 'Pending');
  const deliveredEntry = history.find(h => h.status === 'Delivered');
  
  if (pendingEntry && deliveredEntry) {
    const timeDiff = new Date(deliveredEntry.timestamp) - new Date(pendingEntry.timestamp);
    return Math.round(timeDiff / (1000 * 60 * 60)); // in hours
  }
  
  return null;
};

// Indexes for analytics queries
nepalcanOrderSchema.index({ orderStatus: 1, createdAt: -1 });
nepalcanOrderSchema.index({ orderStatus: 1, ncmPortalSyncedAt: 1 });
nepalcanOrderSchema.index({ vendor_lead_id: 1 });
nepalcanOrderSchema.index({ createdAt: -1 });
nepalcanOrderSchema.index({ deliveredAt: -1 });
nepalcanOrderSchema.index({ orderStatus: 1, deliveredAt: 1 });
nepalcanOrderSchema.index({ returnedAt: -1 });
nepalcanOrderSchema.index({ vendor: 1 });
nepalcanOrderSchema.index({ customer: 1 });

module.exports = mongoose.model('NepalcanOrder', nepalcanOrderSchema);
