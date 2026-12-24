const mongoose = require('mongoose');

const extensionEventSchema = new mongoose.Schema({
  event_type: {
    type: String,
    enum: ['listing_created', 'product_created', 'product_updated', 'product_viewed', 'qc_approved', 'qc_rejected', 'qc_pending', 'spec_added', 'session_ended'],
    required: true
  },
  product_id: {
    type: String,
    default: null
  },
  vendor_id: {
    type: String,
    default: null
  },
  product_name: {
    type: String,
    default: null
  },
  product_sku: {
    type: String,
    default: null
  },
  has_variant: {
    type: Boolean,
    default: false
  },
  variant_count: {
    type: Number,
    default: 0
  },
  variant_skus: [{
    type: String
  }],
  qc_status: {
    type: String,
    default: null
  },
  pending_count: {
    type: Number,
    default: null
  },
  bulk_count: {
    type: Number,
    default: null
  },
  user_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true
  },
  lead_id: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Lead',
    default: null
  },
  workflow_state: {
    type: String,
    default: null
  },
  session_duration: {
    type: Number,
    default: null
  },
  metadata: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  created_at: {
    type: Date,
    default: Date.now
  }
});

extensionEventSchema.index({ created_at: -1 });
extensionEventSchema.index({ event_type: 1, created_at: -1 });
extensionEventSchema.index({ user_id: 1, created_at: -1 });
extensionEventSchema.index({ user_id: 1, event_type: 1, created_at: -1 });
extensionEventSchema.index({ event_type: 1, pending_count: 1, created_at: -1 });
extensionEventSchema.index({ product_id: 1, event_type: 1, created_at: -1 });
extensionEventSchema.index({ event_type: 1, has_variant: 1, created_at: -1 });

const ExtensionEvent = mongoose.model('ExtensionEvent', extensionEventSchema);
module.exports = ExtensionEvent;
