const BlockedCustomer = require('../models/BlockedCustomer');
const { normalizePhone } = require('./quotationTaskMatchingService');

const PLACEHOLDER_EMAILS = new Set(['no-email@broker.local']);

function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (!value || PLACEHOLDER_EMAILS.has(value)) return '';
  return value;
}

function normalizeBlockPhone(phone) {
  const digits = normalizePhone(phone);
  if (!digits || digits.length < 9 || /^0+$/.test(digits)) return '';
  return digits;
}

function normalizeAddress(address) {
  const value = String(address || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!value || value === 'address pending') return '';
  return value;
}

const UK_POSTCODE = /\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/gi;

function addressParts(address) {
  const value = normalizeAddress(address).replace(UK_POSTCODE, ' ');
  const cleaned = value
    .replace(/\s+/g, ' ')
    .replace(/\s*,\s*/g, ',')
    .replace(/,+/g, ',')
    .replace(/^,|,$/g, '')
    .trim();
  if (!cleaned) return [];
  return cleaned.split(',').map((part) => part.trim()).filter(Boolean);
}

function addressPostcode(address) {
  const pattern = new RegExp(UK_POSTCODE.source, 'gi');
  const found = normalizeAddress(address).match(pattern);
  return found ? found[found.length - 1].replace(/\s+/g, '') : '';
}

function addressKey(address) {
  return addressParts(address).join(' ').replace(/\s+/g, ' ').trim();
}

const UNIT_LABEL = /\b(?:flat|apartment|apt|unit|room|studio|suite)\s*(?:\d+[a-z]?|[a-z])\b/g;
const NUMBERED_STREET = /\b\d+[a-z]?\s+[a-z]{2,}/;
const STREET_WORD = /\b(?:road|rd|street|st|lane|ln|avenue|ave|close|drive|way|place|gardens|crescent|terrace|grove|court|square|hill|mews|row|walk)$/;
const STREET_TYPE = /^(?:road|rd|street|st|lane|ln|avenue|ave|close|drive|way|place|gardens|crescent|terrace|grove|court|square|hill|mews|row|walk)$/;

function expandStreetAbbreviations(key) {
  const tokens = key.split(' ').filter(Boolean);
  return tokens.map((token, tokenIndex) => {
    if (token === 'rd') return 'road';
    if (token !== 'st') return token;

    const following = tokens.slice(tokenIndex + 1);
    const saintName = following.some((part) => STREET_TYPE.test(part) || /\d/.test(part));
    if (saintName) return token;
    return 'street';
  }).join(' ');
}

function matchKey(address) {
  return expandStreetAbbreviations(addressKey(address));
}

function addressesMatch(leftAddress, rightAddress) {
  const leftPostcode = addressPostcode(leftAddress);
  const rightPostcode = addressPostcode(rightAddress);
  if (!leftPostcode || !rightPostcode || leftPostcode !== rightPostcode) return false;

  const left = matchKey(leftAddress);
  const right = matchKey(rightAddress);
  return Boolean(left) && left === right;
}

function hasStreet(address) {
  return addressParts(address).some((part) => {
    const withoutUnit = part.replace(UNIT_LABEL, ' ').trim();
    return NUMBERED_STREET.test(withoutUnit) || STREET_WORD.test(withoutUnit);
  });
}

const HOUSE_NUMBER = /\b\d+[a-z]?\b/;

function addressRemainder(address) {
  return addressKey(address)
    .replace(new RegExp(UNIT_LABEL.source, 'gi'), ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasBuildingOrHouse(address) {
  const remainder = addressRemainder(address);
  if (!remainder) return false;
  return HOUSE_NUMBER.test(remainder) || /[a-z]{2,}/.test(remainder);
}

function hasUsableAddress(source, address) {
  if (hasStreet(address)) return true;
  const postcode = addressPostcode(address) || addressPostcode(source && source.postcode);
  return Boolean(postcode) && hasBuildingOrHouse(address);
}

// A flat number alone is ignored. A street address is enough.
// Without a street, a postcode plus a house number or building name is required.
// The order's postcode field is added when the address text has no postcode.
function fullAddress(source) {
  const address = normalizeAddress(source && source.collectionAddress);
  if (!hasUsableAddress(source, address)) return '';
  if (addressPostcode(address)) return address;
  const postcode = addressPostcode(source.postcode);
  return postcode ? `${address}, ${postcode}` : address;
}

function identityFrom(source) {
  const email = normalizeEmail(source && source.email);
  const phones = [...new Set(
    [source && source.phoneNumber, source && source.phoneNumber2]
      .map(normalizeBlockPhone)
      .filter(Boolean),
  )];
  const address = fullAddress(source);
  return { email, phones, address };
}

function hasIdentity(identity) {
  return Boolean(identity.email || identity.phones.length || identity.address);
}

// Blocks saved before the lists existed only have the single email and address fields.
function blockEmails(block) {
  return [...new Set([block.email, ...(block.emails || [])].filter(Boolean))];
}

function blockAddresses(block) {
  return [...new Set(
    [block.collectionAddressNormalized, ...(block.collectionAddresses || [])].filter(Boolean),
  )];
}

function matchQuery(identity) {
  const ors = [];
  if (identity.email) {
    ors.push({ email: identity.email, active: true });
    ors.push({ emails: identity.email, active: true });
  }
  if (identity.phones.length) ors.push({ phones: { $in: identity.phones }, active: true });
  if (identity.address) {
    ors.push({ collectionAddressNormalized: identity.address, active: true });
    ors.push({ collectionAddresses: identity.address, active: true });
  }
  if (!ors.length) return null;
  return { $or: ors };
}

function matchedOn(identity, block) {
  const labels = [];
  if (identity.email && blockEmails(block).includes(identity.email)) labels.push('email');
  const storedPhones = Array.isArray(block.phones) ? block.phones : [];
  if (identity.phones.some((phone) => storedPhones.includes(phone))) labels.push('phone');
  if (identity.address && blockAddresses(block).some((stored) => addressesMatch(identity.address, stored))) {
    labels.push('collection address');
  }
  return labels;
}

function customerName(task) {
  const person = [task && task.firstName, task && task.lastName].filter(Boolean).join(' ').trim();
  return person || (task && task.bussinessName) || 'Customer';
}

function labelsFromIdentity(identity) {
  const labels = [];
  if (identity.email) labels.push('email');
  if (identity.phones.length) labels.push('phone');
  if (identity.address) labels.push('collection address');
  return labels;
}

async function findAddressBlock(address) {
  if (!address) return null;
  const candidates = await BlockedCustomer.find({
    active: true,
    $or: [
      { collectionAddressNormalized: { $nin: ['', null] } },
      { 'collectionAddresses.0': { $exists: true } },
    ],
  });
  return candidates.find((candidate) =>
    blockAddresses(candidate).some((stored) => addressesMatch(address, stored)),
  ) || null;
}

async function findActiveBlock(source) {
  const identity = identityFrom(source);
  const query = matchQuery(identity);
  const direct = query ? await BlockedCustomer.findOne(query).sort({ createdAt: -1 }) : null;
  const block = direct || await findAddressBlock(identity.address);
  if (!block) return null;
  const labels = matchedOn(identity, block);
  if (!labels.length) return null;
  return { block, matchedOn: labels, identity };
}

function applyBlockedMatch(target, match) {
  if (!match) {
    target.blockedCustomer = false;
    target.blockedMatchOn = [];
    target.blockedReason = '';
    target.blockedCustomerId = null;
    return null;
  }
  target.blockedCustomer = true;
  target.blockedMatchOn = match.matchedOn;
  target.blockedReason = match.block.reason || '';
  target.blockedCustomerId = match.block._id;
  return match;
}

/**
 * Keeps an order listed under the block it matches, and only that active block.
 * Unblocked records keep their list as history. Never throws: the order is already saved.
 */
async function recordBlockedOrder(taskId, blockId) {
  try {
    await BlockedCustomer.updateMany(
      { blockedOrders: taskId, active: true, _id: { $ne: blockId || null } },
      { $pull: { blockedOrders: taskId } },
    );
    if (!blockId) return null;
    return await BlockedCustomer.findByIdAndUpdate(
      blockId,
      { $addToSet: { blockedOrders: taskId } },
      { new: true },
    );
  } catch (error) {
    console.error('Error recording blocked order:', error);
    return null;
  }
}

async function notifyAdminsBlockedCustomer(task) {
  if (!task || task.blockedCustomer !== true) return;
  const { emitNotificationToUser, emitRefresh } = require('../socket');
  const { User } = require('../models/User');
  const name = customerName(task);
  const orderRef = task.orderNumber || task._id;
  const reason = String(task.blockedReason || '').trim();
  const message = reason
    ? `Blocked customer — Order #${orderRef} (${name}): ${reason}`
    : `Blocked customer — Order #${orderRef} (${name}). Manual review required.`;
  const date = task.date ? new Date(task.date).toISOString().split('T')[0] : '';
  const metadata = {
    notificationKind: 'blocked_customer',
    taskId: String(task._id),
    orderNumber: task.orderNumber ? String(task.orderNumber) : '',
    matchedOn: task.blockedMatchOn || [],
    createdByType: task.createdByType || '',
    date,
  };
  const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
  for (const admin of adminUsers) {
    if (!admin._id) continue;
    await emitNotificationToUser(admin._id.toString(), 'Orders', message, name, metadata);
  }
  emitRefresh({
    resource: 'tasks',
    action: 'blocked-customer',
    date: date || null,
    meta: { taskId: metadata.taskId, orderNumber: metadata.orderNumber },
  });
}

module.exports = {
  identityFrom,
  hasIdentity,
  blockEmails,
  blockAddresses,
  matchQuery,
  labelsFromIdentity,
  findActiveBlock,
  applyBlockedMatch,
  recordBlockedOrder,
  notifyAdminsBlockedCustomer,
  customerName,
  addressesMatch,
  fullAddress,
  matchedOn,
};
