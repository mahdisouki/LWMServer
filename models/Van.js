const mongoose = require('mongoose');
const { Schema } = mongoose;
const vanSchema = new Schema({
  name: { type: String }, // optional display / lookup (e.g. legacy truck name)
  matricule: { type: String, required: true },
  // A subcontractor's van. It may have no fuel number.
  isSubcontractor: { type: Boolean, default: false },
  fuelNumber: { type: String, required: function () { return !this.isSubcontractor; } },
  fuelLevel: { type: Number, default: null },           // e.g. percentage or litres; null = unknown
  loadCapacity: { type: Number },
  vanHire: { type: Number, default: 0 },
  insurance: { type: Number, default: 0 },
  /** Load on this physical van (%, summed from completed jobs). Lives on Van so it follows the asset when units swap vans. */
  currentCapacity: { type: Number, default: 0 },
  itemsInTruck: [{
    item: { type: String },
    quantity: { type: Number, default: 0 },
    spaceOfVan: { type: Number, default: 0 },
  }],
}, { timestamps: true });
const Van = mongoose.model('Van', vanSchema);
module.exports = Van;