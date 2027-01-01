const BlockingDays = require('../models/BlockingDays');
const Task = require('../models/Task');
const TippingRequest = require('../models/TippingRequest');
const Truck = require('../models/Truck');
const Van = require('../models/Van');
const { findTruckByTruckName, truckDisplayName } = require('../utils/truckHelpers');
const { User } = require('../models/User');
const paypal = require('@paypal/checkout-server-sdk');
const mongoose = require('mongoose');
const { emitNotificationToUser, emitRefresh } = require('../socket.js');
const paginateQuery = require('../utils/paginationHelper');
const { escapeRegex } = require('../utils/brokerHelpers');
const { syncTaskQuotationLink } = require('../services/quotationTaskMatchingService');
const {
  buildCompletedPaidQuery,
  buildCompletedPaidCsv,
  buildCompletedPaidPdfBuffer,
} = require('../utils/completedPaidExport');
const {
  checkAvailability,
  ALL_TIME_SLOTS,
  DEFAULT_SUGGESTION_DAYS,
} = require('../services/taskAvailabilityService');
const { normalizeUtmSource, pickClickIds, mergeClickIdFields, hasAnyClickId } = require('../utils/trafficSource');
const { resolveClickIdsForNewTask, findMatchingTawkLead } = require('../services/tawkAttributionService');
const { applyContactClickIdsToTask } = require('../services/contactAttributionService');
const { applyMailtoClickIdsToTask, findMatchingMailtoLead } = require('../services/mailtoAttributionService');
const { usesAdminPricing, usesPublicAutomaticPricing, isBasketPercentageDiscount } = require('../utils/orderPricingMode');
const {
  catalogLinePrices,
  storedLineTotal,
  unitPriceForLine,
  positionFeeForLine,
  applyLinePricesForUpdate,
} = require('../utils/orderLinePrice');
const { getRealIP } = require('../middlewares/rateLimiter');
const bookingOffer = require('../services/bookingOffer');
const { syncCancelledVanAssignment } = require('../services/cancelledVanAssignment');
const {
  CANCELLED_STATUSES,
  parseCancellationFee,
  prepareStatusChange,
} = require('../services/cancellationFeeService');
const { resolveTaskLocation } = require('../services/mapboxGeocodeService');
const {
  findActiveBlock,
  applyBlockedMatch,
  recordBlockedOrder,
  notifyAdminsBlockedCustomer,
} = require('../services/blockedCustomerService');

const EXPORT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseExportDateRange(startDate, endDate) {
  if (!EXPORT_DATE_RE.test(startDate) || !EXPORT_DATE_RE.test(endDate)) {
    return null;
  }
  const rangeStart = new Date(startDate);
  const rangeEndExclusive = new Date(endDate);
  if (isNaN(rangeStart.getTime()) || isNaN(rangeEndExclusive.getTime())) {
    return null;
  }
  rangeEndExclusive.setUTCDate(rangeEndExclusive.getUTCDate() + 1);
  if (rangeStart >= rangeEndExclusive) {
    return { invalidOrder: true };
  }
  return { rangeStart, rangeEndExclusive };
}
const {
  getPayPalOrderDetails,
  capturePayPalPayment,
  createPaypalPaymentLink,
  createStripePaymentLink,
  createStripePaymentIntent,
  createPayPalOrder,
  PayPalClient,
  calculateTotalPriceUpdate,
  resolveReusableProviderCheckoutUrl,
  expireStripeCheckoutSessionIfOpen,
  getStripeCheckoutPaymentIdentifiers,
} = require('../services/paymentService.js');
const OrderLock = require('../models/Orderlock');
const { sendWasteTransferNoteEmail } = require('../services/emailsService');
const loggingService = require('../services/loggingService');
const dailySheetController = require('./dailySheetController');
const { getAssignedForDayFromRanges } = require('../services/unitAssignmentLogService');
const payrollCtrl = require('./payrollCtrl');
const NGROK_URL = 'https://api.londonwastemanagement.uk';
const CLIENT_URL = 'https://www.londonwastemanagement.com';
// const CLIENT_URL = 'http://localhost:5173';
const Handlebars = require('handlebars');
const LOCK_DURATION = 30 * 60 * 1000;
const PaymentHistory = require('../models/PaymentHistory.js');
const WebhookEventLog = require('../models/WebhookEventLog');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const nodemailer = require('nodemailer');
const sendPayementEmail = require('../utils/sendPayementEmail');
// const sendPaymentConfirmationEmail = require('../utils/sendPayementRecivedEmail');
const StandardItem = require('../models/StandardItem'); // Ajustez le chemin si nécessaire
const Coupon = require('../models/Coupon');
const AdditionalItemRequest = require('../models/AdditionalItemRequest');
const { sendBookingConfirmationEmail, sendPaymentConfirmationEmail, sendPaymentFailedEmail } = require('../services/emailsService');
const { sendRetargetingEmailForTask } = require('../services/retargetingService');
const { schedulePaymentLinkRetry } = require('../services/failedPaymentLinkService');
const { firePurchaseConversionUpload } = require('../services/googleAdsConversionService');
const { fireMicrosoftAdsPurchaseUpload } = require('../services/microsoftAdsConversionService');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { generateOfficialInvoicePDF } = require('../services/emailsService');
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASSWORD,
  },
});
const cloudinary = require('../helper/cloudinaryConfig');
const { createCalendarEvent, updateCalendarEvent, deleteCalendarEvent } = require('../services/calendarService');
const { addStagingToSubject, addStagingBanner } = require('../utils/emailHelpers');
const { syncRepeatCustomerForEmail } = require('../utils/repeatCustomerSync');
const {
  extractEmailDomain,
  addFreeEmailDomain,
} = require('../utils/businessEmail');
const PaymentLink = require('../models/PaymentLink');

const BUSINESS_CUSTOMER_FILTER_FIELDS = [
  'paymentStatus',
  'date',
  'createdAt',
  'orderNumber',
  'quotationId',
  'trafficSource',
];
const BUSINESS_CUSTOMER_SEARCH_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'username',
  'phoneNumber',
  'postcode',
  'orderNumber',
];

async function paginateBusinessCustomerTasks(queryParams) {
  const {
    page = 1,
    limit = 100,
    keyword,
    sort = '-createdAt',
  } = queryParams;

  const pageNum = parseInt(page, 10);
  const limitNum = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200);
  const skip = (pageNum - 1) * limitNum;
  const queryFilter = { isBusinessEmail: true };

  if (keyword && BUSINESS_CUSTOMER_SEARCH_FIELDS.length > 0) {
    const hasFirstName = BUSINESS_CUSTOMER_SEARCH_FIELDS.includes('firstName');
    const hasLastName = BUSINESS_CUSTOMER_SEARCH_FIELDS.includes('lastName');
    const keywordParts = keyword.trim().split(/\s+/);

    if (hasFirstName && hasLastName && keywordParts.length >= 2) {
      const orConditions = BUSINESS_CUSTOMER_SEARCH_FIELDS
        .filter((field) => field !== 'firstName' && field !== 'lastName')
        .map((field) => ({
          [field]: { $regex: keyword, $options: 'i' },
        }));

      orConditions.push(
        {
          $and: [
            { firstName: { $regex: keywordParts[0], $options: 'i' } },
            { lastName: { $regex: keywordParts.slice(1).join(' '), $options: 'i' } },
          ],
        },
        {
          $and: [
            { firstName: { $regex: keywordParts.slice(1).join(' '), $options: 'i' } },
            { lastName: { $regex: keywordParts[0], $options: 'i' } },
          ],
        },
      );

      queryFilter.$or = orConditions;
    } else {
      queryFilter.$or = BUSINESS_CUSTOMER_SEARCH_FIELDS.map((field) => ({
        [field]: { $regex: keyword, $options: 'i' },
      }));
    }
  }

  for (const field of BUSINESS_CUSTOMER_FILTER_FIELDS) {
    const value = queryParams[field];
    if (value !== undefined && value !== '') {
      paginateQuery.applyDateAwareFilter(queryFilter, field, value);
    }
  }

  const [total, data] = await Promise.all([
    Task.countDocuments(queryFilter),
    Task.find(queryFilter).sort(sort).skip(skip).limit(limitNum),
  ]);

  return {
    data,
    meta: {
      currentPage: pageNum,
      limit: limitNum,
      total,
      count: data.length,
    },
  };
}

/**
 * Calculate task van space as percentage (0–100) from items.
 * Delegates to calculateVanLoadPercentage so standard items, custom spaceOfVan,
 * and vanLoadOption (1/4 Load → 25%, etc.) are handled consistently.
 */
async function calculateTaskVanSpacePercent(allItems) {
  return calculateVanLoadPercentage({ items: allItems });
}

// Helper to update daily sheets when a task changes (e.g. status moved to Completed)
const updateDailySheetForTask = async (task) => {
  try {
    if (!task || !task.date) {
      return;
    }

    // Use task.date to determine which daily sheets to refresh
    const dateStr = new Date(task.date).toISOString().split('T')[0];

    const mockReq = {
      body: { date: dateStr },
    };
    const mockRes = {
      status: () => ({ json: () => { } }),
      json: () => { },
    };

    await dailySheetController.updateExistingDailySheets(mockReq, mockRes);
    console.log('Daily sheets updated for tasks on date:', dateStr);
  } catch (error) {
    console.error('Error updating daily sheet for task:', error);
    // Do not throw – main operation (status change, etc.) must not fail because of this
  }
};

function validateBreakdown(breakdown) {
  if (
    !Array.isArray(breakdown) ||
    breakdown.some((item) => {
      return isNaN(parseFloat(item.price)) && isNaN(parseFloat(item.amount));
    })
  ) {
    console.error('Invalid breakdown: ', breakdown);
    throw new Error(
      'Breakdown is not valid or contains undefined prices or descriptions',
    );
  }
}

function toArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

async function normalizeLinkedAdditionalTaskItems(rawItems) {
  const allowedPositions = ['Inside', 'Outside', 'InsideWithDismantling'];
  const parsedItems = toArray(rawItems);
  if (!parsedItems.length) {
    throw new Error('At least one item is required');
  }

  const normalizedItems = [];
  for (const item of parsedItems) {
    if (!item || typeof item !== 'object') {
      throw new Error('Each item must be an object');
    }

    const quantity = Number(item.quantity);
    const normalizedQuantity = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
    const Objectsposition = allowedPositions.includes(item.Objectsposition)
      ? item.Objectsposition
      : 'Outside';

    let normalizedItem = {
      quantity: normalizedQuantity,
      Objectsposition,
    };

    if (item.standardItemId) {
      normalizedItem.standardItemId = item.standardItemId;
      if (item.object) {
        normalizedItem.object = String(item.object).trim();
      }

      const standardItem = await StandardItem.findById(item.standardItemId)
        .select('price insidePrice insideWithDismantlingPrice')
        .lean();
      if (!standardItem) {
        throw new Error(`Standard item not found: ${item.standardItemId}`);
      }
      const linePrices = catalogLinePrices(standardItem);
      normalizedItem.price = linePrices.price;
      normalizedItem.positionFeeInside = linePrices.positionFeeInside;
      normalizedItem.positionFeeDismantling = linePrices.positionFeeDismantling;

      const customPrice = Number(item.customPrice);
      if (Number.isFinite(customPrice) && customPrice >= 0) {
        normalizedItem.customPrice = customPrice;
      }
    } else {
      const normalizedObject = String(item.object || '').trim();
      const customPrice = Number(item.customPrice);
      const explicitPrice = Number(item.price);
      const unitPrice = Number.isFinite(customPrice) ? customPrice : explicitPrice;

      if (!normalizedObject) {
        throw new Error('Custom item object is required');
      }
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new Error(`Custom item "${normalizedObject}" requires a valid price`);
      }

      normalizedItem = {
        ...normalizedItem,
        standardItemId: null,
        object: normalizedObject,
        price: unitPrice,
      };
    }

    if (item.ewcCode) normalizedItem.ewcCode = item.ewcCode;
    if (item.spaceOfVan !== undefined) normalizedItem.spaceOfVan = Number(item.spaceOfVan);
    if (item.timespentOutside !== undefined) normalizedItem.timespentOutside = Number(item.timespentOutside);
    if (item.timespentInside !== undefined) normalizedItem.timespentInside = Number(item.timespentInside);
    if (item.timespentInsdiewithDis !== undefined) normalizedItem.timespentInsdiewithDis = Number(item.timespentInsdiewithDis);
    if (item.vanLoadOption) normalizedItem.vanLoadOption = item.vanLoadOption;

    normalizedItems.push(normalizedItem);
  }

  return {
    items: normalizedItems,
  };
}

function buildNextLinkedOrderNumber(parentOrderNumber, existingChildrenCount) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const idx = existingChildrenCount;
  if (idx < alphabet.length) {
    return `${parentOrderNumber}${alphabet[idx]}`;
  }
  const rollover = Math.floor(idx / alphabet.length);
  const letter = alphabet[idx % alphabet.length];
  return `${parentOrderNumber}${letter}${rollover}`;
}

async function placeChildTaskNextToParentInTruckSequence(parentTask, childTaskId) {
  if (!parentTask?.truckId || !parentTask?.date) return;

  const taskDate = new Date(parentTask.date).toISOString().split('T')[0];
  const truck = await Truck.findById(parentTask.truckId);
  if (!truck) return;

  const tasksByDate = truck.tasks instanceof Map
    ? Object.fromEntries(truck.tasks)
    : (truck.tasks || {});

  const existing = Array.isArray(tasksByDate[taskDate]) ? tasksByDate[taskDate] : [];
  const normalized = existing.map((entry, idx) => {
    if (entry && typeof entry === 'object' && entry.taskId) {
      return {
        taskId: entry.taskId,
        type: entry.type === 'Task' ? 'task' : (entry.type || 'task'),
        order: Number(entry.order) || (idx + 1),
      };
    }
    return {
      taskId: entry,
      type: 'task',
      order: idx + 1,
    };
  });

  const parentIdStr = String(parentTask._id);
  const childIdStr = String(childTaskId);
  const withoutChild = normalized.filter((e) => String(e.taskId) !== childIdStr);
  const parentIndex = withoutChild.findIndex((e) => String(e.taskId) === parentIdStr);

  const childEntry = { taskId: childTaskId, type: 'task' };
  if (parentIndex >= 0) {
    withoutChild.splice(parentIndex + 1, 0, childEntry);
  } else {
    withoutChild.push(childEntry);
  }

  const resequenced = withoutChild.map((entry, idx) => ({
    taskId: entry.taskId,
    type: entry.type === 'Task' ? 'task' : (entry.type || 'task'),
    order: idx + 1,
  }));

  tasksByDate[taskDate] = resequenced;
  truck.tasks = new Map(Object.entries(tasksByDate));
  await truck.save();
}

async function getTruckCrewUserIdsForTaskDate(truckId, taskDate) {
  if (!truckId) return [];

  const dateStr = taskDate
    ? new Date(taskDate).toISOString().split('T')[0]
    : new Date().toISOString().split('T')[0];

  const assigned = await getAssignedForDayFromRanges(truckId, dateStr);
  const truck = await Truck.findById(truckId)
    .select('driverId helperId extraDrivers extraHelpers')
    .lean();
  if (!truck) return [];

  const ids = new Set();
  const driverId =
    assigned?.driverId?.toString?.() ?? truck.driverId?.toString?.() ?? null;
  const helperId =
    assigned?.helperId?.toString?.() ?? truck.helperId?.toString?.() ?? null;

  if (driverId) ids.add(driverId);
  if (helperId) ids.add(helperId);

  for (const extra of truck.extraDrivers || []) {
    const id = extra.driverId?.toString?.() ?? String(extra.driverId || '');
    if (id) ids.add(id);
  }
  for (const extra of truck.extraHelpers || []) {
    const id = extra.helperId?.toString?.() ?? String(extra.helperId || '');
    if (id) ids.add(id);
  }

  return [...ids];
}

const CREW_STAFF_SELECT = 'firstName lastName username';

function collectionDateKey(date) {
  if (!date) return null;
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString().split('T')[0];
}

function staffPublic(user) {
  if (!user) return null;
  return {
    _id: user._id,
    username: user.username || '',
    firstName: user.firstName || '',
    lastName: user.lastName || '',
  };
}

/**
 * Driver and helper who were on the unit for the order's collection day.
 * Source of truth is UnitAssignmentLogRange (same lookup as route management).
 */
async function loadDayCrewByTruckDate(pairs) {
  const unique = new Map();
  for (const pair of pairs) {
    if (!pair.truckId || !pair.dateKey) continue;
    unique.set(`${pair.truckId}:${pair.dateKey}`, pair);
  }

  const resolved = new Map();
  await Promise.all(
    [...unique.entries()].map(async ([key, { truckId, dateKey }]) => {
      const assigned = await getAssignedForDayFromRanges(truckId, dateKey);
      resolved.set(key, {
        driverId: assigned?.driverId || null,
        helperId: assigned?.helperId || null,
      });
    }),
  );

  const userIds = new Set();
  for (const crew of resolved.values()) {
    if (crew.driverId) userIds.add(String(crew.driverId));
    if (crew.helperId) userIds.add(String(crew.helperId));
  }

  const users = userIds.size
    ? await User.find({ _id: { $in: [...userIds] } }).select(CREW_STAFF_SELECT).lean()
    : [];
  const usersById = new Map(users.map((user) => [String(user._id), user]));

  const named = new Map();
  for (const [key, crew] of resolved) {
    named.set(key, {
      assignedDriver: staffPublic(crew.driverId ? usersById.get(String(crew.driverId)) : null),
      assignedHelper: staffPublic(crew.helperId ? usersById.get(String(crew.helperId)) : null),
    });
  }
  return named;
}

async function attachTruckAndDayCrew(tasks) {
  const trucks = await Promise.all(
    tasks.map((task) => (task.truckId ? Truck.findById(task.truckId).populate('vanId') : null)),
  );

  const assistIdLists = tasks.map((task) =>
    Array.isArray(task.assistingTruckIds)
      ? task.assistingTruckIds.map((id) => String(id)).filter(Boolean)
      : [],
  );
  const allAssistIds = [...new Set(assistIdLists.flat())];
  const assistTrucks = allAssistIds.length
    ? await Truck.find({ _id: { $in: allAssistIds } }).populate('vanId')
    : [];
  const assistTruckById = new Map(
    assistTrucks.map((t) => [String(t._id), t]),
  );

  const pairs = [];
  for (const task of tasks) {
    const dateKey = collectionDateKey(task.date);
    if (task.truckId) pairs.push({ truckId: task.truckId, dateKey });
    for (const aid of Array.isArray(task.assistingTruckIds) ? task.assistingTruckIds : []) {
      if (aid) pairs.push({ truckId: aid, dateKey });
    }
  }
  const crewByKey = await loadDayCrewByTruckDate(pairs);

  return tasks.map((task, index) => {
    const obj = typeof task.toObject === 'function' ? task.toObject() : { ...task };
    const truck = trucks[index];
    obj.truckName = truck ? truckDisplayName(truck) : obj.truckName || null;
    const dateKey = collectionDateKey(task.date);
    const primaryKey =
      task.truckId && dateKey ? `${task.truckId}:${dateKey}` : null;
    const crew = primaryKey ? crewByKey.get(primaryKey) : null;
    obj.assignedDriver = crew?.assignedDriver || null;
    obj.assignedHelper = crew?.assignedHelper || null;

    const assistIds = assistIdLists[index];
    obj.assistingTruckIds = assistIds;
    obj.assistingUnits = assistIds.map((id) => {
      const assistTruck = assistTruckById.get(String(id));
      const assistCrew =
        dateKey && id ? crewByKey.get(`${id}:${dateKey}`) : null;
      return {
        truckId: String(id),
        truckName: assistTruck ? truckDisplayName(assistTruck) : null,
        assignedDriver: assistCrew?.assignedDriver || null,
        assignedHelper: assistCrew?.assignedHelper || null,
      };
    });
    return obj;
  });
}

async function notifyTruckCrewLinkedAdditionalTaskAccepted({
  parentTask,
  childTask,
  createdByUser = null,
}) {
  try {
    const excludeId = createdByUser?._id?.toString?.() ?? null;
    const userIds = (await getTruckCrewUserIdsForTaskDate(parentTask.truckId, parentTask.date)).filter(
      (id) => id !== excludeId
    );
    if (!userIds.length) return;

    const senderName =
      createdByUser?.username ||
      `${createdByUser?.firstName || ''} ${createdByUser?.lastName || ''}`.trim() ||
      'Back office';
    const orderNumber = parentTask.orderNumber || String(parentTask._id);
    const childOrderNumber = childTask.orderNumber || String(childTask._id);
    const message = `Additional items were added to order #${orderNumber}. New linked job #${childOrderNumber} is on your route.`;

    await Promise.all(
      userIds.map((userId) =>
        emitNotificationToUser(userId, 'Orders', message, senderName, {
          type: 'linked_additional_task_created',
          taskId: parentTask._id.toString(),
          childTaskId: childTask._id.toString(),
          orderNumber,
          childOrderNumber,
          truckId: parentTask.truckId?.toString?.() ?? null,
        })
      )
    );

    emitRefresh({
      resource: 'tasks',
      action: 'created',
      truckId: parentTask.truckId?.toString?.() ?? parentTask.truckId ?? null,
      date: parentTask.date ? new Date(parentTask.date).toISOString().split('T')[0] : null,
      meta: {
        taskId: childTask._id.toString(),
        parentTaskId: parentTask._id.toString(),
        linkedTaskType: 'additional_items',
      },
    });
  } catch (err) {
    console.error('notifyTruckCrewLinkedAdditionalTaskAccepted:', err);
  }
}

async function createDirectLinkedAdditionalTaskFromItems({
  parentTask,
  media,
  items,
  createdByUser,
  pricingOptions = {},
}) {
  const childrenCount = await Task.countDocuments({ parentTaskId: parentTask._id });
  const childOrderNumber = buildNextLinkedOrderNumber(parentTask.orderNumber, childrenCount);
  const normalizedMedia = Array.isArray(media) ? media.filter(Boolean) : [];
  const normalizedItemPayload = await normalizeLinkedAdditionalTaskItems(items);
  const normalizedItems = normalizedItemPayload.items;
  if (!normalizedItems.length) {
    throw new Error('At least one valid item is required');
  }
  const applyMinFee = pricingOptions.applyMinFee === true;
  const applySundayFee = pricingOptions.applySundayFee === true;
  const customDiscountPercent = pricingOptions.customDiscountPercent;
  const discountType = pricingOptions.discountType;
  const hasDiscount = pricingOptions.hasDiscount;
  const couponCode = pricingOptions.couponCode || null;
  const customerEmail = pricingOptions.customerEmail || null;
  const available = pricingOptions.available || parentTask.available || 'AnyTime';
  const TASK_PAYMENT_METHODS = [
    'cash',
    'BankTransfer',
    'payment_link',
    'partial_payment',
    'online',
  ];
  const childPaymentMethod = TASK_PAYMENT_METHODS.includes(pricingOptions.paymentMethod)
    ? pricingOptions.paymentMethod
    : 'cash';
  const pricingItems = normalizedItems
    .filter((item) => item.standardItemId)
    .map((item) => ({
      standardItemId: item.standardItemId,
      quantity: item.quantity || 1,
      Objectsposition: item.Objectsposition || 'Outside',
      price: item.price,
      positionFeeInside: item.positionFeeInside,
      positionFeeDismantling: item.positionFeeDismantling,
      customPrice: item.customPrice,
    }));
  const pricingObjects = normalizedItems
    .filter((item) => !item.standardItemId && item.object)
    .map((item) => ({
      object: item.object,
      quantity: item.quantity || 1,
      price: item.customPrice !== undefined ? item.customPrice : item.price,
    }));
  const { totalPrice: calculatedTotalPrice } = await calculateTotalPrice({
    items: pricingItems,
    objects: pricingObjects,
    createdByType: 'Admin',
    available,
    customDiscountPercent,
    discountType,
    hasDiscount,
    applyMinFee,
    applySundayFee,
    taskDate: parentTask.date ? new Date(parentTask.date) : null,
    couponCode,
    customerEmail,
  });

  const childTask = await Task.create({
    orderNumber: childOrderNumber,
    parentTaskId: parentTask._id,
    linkedTaskType: 'additional_items',
    truckId: parentTask.truckId || null,
    firstName: parentTask.firstName,
    lastName: parentTask.lastName,
    bussinessName: parentTask.bussinessName,
    billingAddress: parentTask.billingAddress,
    collectionAddress: parentTask.collectionAddress,
    phoneNumber: parentTask.phoneNumber,
    phoneNumber2: parentTask.phoneNumber2,
    email: parentTask.email,
    postcode: parentTask.postcode,
    location: parentTask.location,
    available: parentTask.available,
    date: parentTask.date,
    createdBy: createdByUser?.username || 'system',
    createdByType: 'Admin',
    subsource: parentTask.subsource || null,
    paymentStatus: 'Unpaid',
    paymentMethod: childPaymentMethod,
    clientObjectPhotos: normalizedMedia,
    totalPrice: calculatedTotalPrice,
    items: normalizedItems,
    taskStatus: 'New',
  });

  const childBlockedMatch = await findActiveBlock(childTask);
  if (applyBlockedMatch(childTask, childBlockedMatch)) {
    await childTask.save();
    await recordBlockedOrder(childTask._id, childTask.blockedCustomerId);
    try {
      await notifyAdminsBlockedCustomer(childTask);
    } catch (notificationError) {
      console.error('Error sending blocked-customer notification:', notificationError);
    }
  }

  const labelingService = require('../services/labelingService');
  labelingService.enqueueTaskImages(childTask).catch((enqueueError) => {
    console.error('Failed to enqueue labeling jobs for additional-item order:', enqueueError);
  });

  // Keep child directly after parent in the truck daily sequence.
  try {
    await placeChildTaskNextToParentInTruckSequence(parentTask, childTask._id);
  } catch (err) {
    console.error('Failed to position child task next to parent in truck sequence:', err);
  }

  await notifyTruckCrewLinkedAdditionalTaskAccepted({
    parentTask,
    childTask,
    createdByUser,
  });

  await syncCancelledVanAssignment(childTask);

  return { childTask };
}


async function createPersistentPaymentLink({
  taskId,
  provider,
  paymentType,
  amountToPay,
  orderNumber,
}) {
  const token = generatePaymentToken();
  const tokenHash = hashPaymentToken(token);

  const paymentLink = await PaymentLink.create({
    taskId,
    provider,
    tokenHash,
    paymentType,
    amountToPay,
    status: 'active',
    metadata: {
      orderNumber,
    },
  });

  const stableLink = `${PAYMENT_LINK_BASE_URL}/api/payment-link/${encodeURIComponent(token)}/${provider}`;
  return { paymentLink, stableLink };
}

const TASK_PRIORITIES = ['low', 'high', 'critical'];
const REQUIRED_UNIT_COUNT_MAX = 10;
const PAYMENT_LINK_REFRESH_COOLDOWN_MS = 5 * 1000;
const PAYMENT_LINK_BASE_URL = process.env.PAYMENT_LINK_BASE_URL;

function normalizePaymentLinkType(paymentTypeRaw) {
  const normalized = String(paymentTypeRaw || 'total').toLowerCase();
  if (normalized === 'deposit') return 'deposit';
  if (normalized === 'remaining') return 'remaining';
  return 'total';
}

async function schedulePaymentLinkRetryAfterCheckout(taskId, paymentAmountType) {
  try {
    await schedulePaymentLinkRetry(taskId, {
      paymentType: normalizePaymentLinkType(paymentAmountType),
    });
  } catch (error) {
    console.error('[Payment Link Retry] Failed to schedule:', error.message);
  }
}

async function notifyAdminsExtraStripePayment(task, details = {}) {
  const orderRef = task.orderNumber || task._id;
  const message =
    `Extra Stripe payment detected for order #${orderRef} after it was already settled. ` +
    `Not auto-refunded — review in Stripe` +
    (details.sessionId ? ` (session ${details.sessionId})` : '') +
    '.';
  console.warn('[Stripe] Extra payment — manual review required', {
    taskId: String(task._id),
    orderNumber: task.orderNumber,
    ...details,
  });
  const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
  for (const admin of adminUsers) {
    if (admin._id) {
      await emitNotificationToUser(admin._id.toString(), 'Orders', message);
    }
  }
}

function resolvePaymentLinkAmount(task, paymentType) {
  const totalPrice = Number(task.totalPrice);
  const normalized = String(paymentType || 'total').toLowerCase();

  if (normalized === 'deposit') {
    const depositAmount = Number(task.paidAmount?.amount);
    if (Number.isFinite(depositAmount) && depositAmount > 0) {
      return depositAmount;
    }
    return 45;
  }

  if (normalized === 'remaining') {
    const remainingAmount = Number(task.remainingAmount?.amount);
    if (Number.isFinite(remainingAmount) && remainingAmount > 0) {
      return remainingAmount;
    }
    const paidAmount = Number(task.paidAmount?.amount) || 0;
    return Math.max(totalPrice - paidAmount, 0);
  }

  return totalPrice;
}

function hashPaymentToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function generatePaymentToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function parsePayPalCustomId(customIdRaw) {
  const [taskId, paymentType, paymentLinkId] = String(customIdRaw || '').split('|');
  return { taskId, paymentType, paymentLinkId };
}

function isPaymentTypeAlreadySettled(task, paymentTypeRaw) {
  const paymentType = String(paymentTypeRaw || '').toLowerCase();
  if (paymentType === 'deposit') {
    return task?.paidAmount?.status === 'Paid';
  }

  if (paymentType === 'remaining') {
    return task?.remainingAmount?.status === 'Paid';
  }

  return task?.paymentStatus === 'Paid';
}

async function invalidateSiblingPaymentLinks({ taskId, paymentType, excludePaymentLinkId = null }) {
  const normalizedPaymentType = normalizePaymentLinkType(paymentType);
  const query = {
    taskId,
    paymentType: normalizedPaymentType,
    status: 'active',
    usedAt: null,
  };

  if (excludePaymentLinkId && mongoose.Types.ObjectId.isValid(excludePaymentLinkId)) {
    query._id = { $ne: excludePaymentLinkId };
  }

  const siblings = await PaymentLink.find(query).select(
    '_id provider activeProviderSessionId'
  );

  await PaymentLink.updateMany(query, {
    $set: {
      status: 'cancelled',
      'metadata.cancelReason': 'completed_via_other_provider',
      'metadata.cancelledAt': new Date(),
    },
  });

  for (const link of siblings) {
    if (link.provider === 'stripe' && link.activeProviderSessionId) {
      await expireStripeCheckoutSessionIfOpen(link.activeProviderSessionId);
    }
  }
}

/** Expire other open Stripe Checkout sessions for the same task/payment type (do not cancel links). */
async function expireOtherOpenStripeSessions({
  taskId,
  paymentType,
  excludePaymentLinkId = null,
  excludeSessionId = null,
}) {
  const query = {
    taskId,
    paymentType: normalizePaymentLinkType(paymentType),
    provider: 'stripe',
    activeProviderSessionId: { $nin: [null, ''] },
  };

  if (excludePaymentLinkId && mongoose.Types.ObjectId.isValid(excludePaymentLinkId)) {
    query._id = { $ne: excludePaymentLinkId };
  }

  const links = await PaymentLink.find(query).select('_id activeProviderSessionId');
  for (const link of links) {
    if (
      excludeSessionId &&
      String(link.activeProviderSessionId) === String(excludeSessionId)
    ) {
      continue;
    }
    await expireStripeCheckoutSessionIfOpen(link.activeProviderSessionId);
    await PaymentLink.updateOne(
      { _id: link._id },
      {
        $set: {
          activeProviderSessionId: null,
          activeProviderSessionUrl: null,
        },
      },
    );
  }
}

async function resolveProviderCheckoutUrl(paymentLink, task, normalizedProvider) {
  const reusableUrl = await resolveReusableProviderCheckoutUrl(
    paymentLink,
    normalizedProvider
  );
  if (reusableUrl) {
    return reusableUrl;
  }

  const now = Date.now();
  if (
    paymentLink.lastRefreshedAt &&
    now - paymentLink.lastRefreshedAt.getTime() < PAYMENT_LINK_REFRESH_COOLDOWN_MS
  ) {
    const fresh = await PaymentLink.findById(paymentLink._id);
    if (fresh) {
      const retryUrl = await resolveReusableProviderCheckoutUrl(fresh, normalizedProvider);
      if (retryUrl) {
        return retryUrl;
      }
    }
    return null;
  }

  if (normalizedProvider === 'stripe') {
    // Prefer a single open Checkout session: expire siblings and this link's old session first.
    await expireOtherOpenStripeSessions({
      taskId: task._id,
      paymentType: paymentLink.paymentType,
      excludePaymentLinkId: paymentLink._id,
    });
    if (paymentLink.activeProviderSessionId) {
      await expireStripeCheckoutSessionIfOpen(paymentLink.activeProviderSessionId);
    }
  }

  let checkout;
  if (normalizedProvider === 'stripe') {
    checkout = await createStripePaymentLink(
      task._id,
      paymentLink.amountToPay,
      [],
      paymentLink.paymentType,
      task.orderNumber,
      paymentLink._id
    );
  } else {
    checkout = await createPaypalPaymentLink(
      task._id,
      paymentLink.amountToPay,
      [],
      paymentLink.paymentType,
      task.orderNumber,
      paymentLink._id
    );
  }

  const providerSessionId = checkout.sessionId || checkout.orderId;
  await PaymentLink.findOneAndUpdate(
    { _id: paymentLink._id, status: 'active', usedAt: null },
    {
      $set: {
        activeProviderSessionId: providerSessionId,
        activeProviderSessionUrl: checkout.url,
        lastRefreshedAt: new Date(),
      },
      $inc: { refreshCount: 1 },
    }
  );

  return checkout.url;
}

function buildPaymentEmailBreakdownFromTask(task) {
  let subtotal = 0;
  const breakdown = [];

  for (const item of task.items || []) {
    let itemPrice = 0;
    let itemDescription = '';
    let positionFee = 0;

    if (item.standardItemId) {
      itemPrice = unitPriceForLine(item, item.standardItemId);
      itemDescription = item.standardItemId.itemName;
      positionFee = positionFeeForLine(item, item.standardItemId);
    } else if (item.object) {
      itemPrice = Number(item.price);
      itemDescription = item.object;
    }

    const quantity = Number(item.quantity) || 1;
    let finalItemTotal;
    let displayPrice = itemPrice;

    if (item.standardItemId) {
      finalItemTotal = itemPrice * quantity + positionFee * quantity;
    } else {
      finalItemTotal = itemPrice * quantity;
    }

    if (task.hasDiscount && task.discountType === 'perItem' && item.customPrice) {
      displayPrice = Number(item.customPrice);
      if (item.standardItemId) {
        finalItemTotal = Number(item.customPrice) * quantity + positionFee * quantity;
      } else {
        finalItemTotal = Number(item.customPrice) * quantity;
      }
    }

    breakdown.push({
      itemDescription,
      quantity,
      price: displayPrice,
      total: finalItemTotal,
      Objectsposition: item.Objectsposition,
      standardItemId: item.standardItemId,
      insidePrice: item.standardItemId?.insidePrice,
      insideWithDismantlingPrice: item.standardItemId?.insideWithDismantlingPrice,
      positionFee,
    });
    subtotal += finalItemTotal;
  }

  const taskTotal = Number(task.totalPrice);
  const vat =
    Number.isFinite(taskTotal) && taskTotal > 0
      ? Number((taskTotal - taskTotal / 1.2).toFixed(2))
      : Number((subtotal * 0.2).toFixed(2));

  breakdown.push({
    description: 'VAT (20%)',
    amount: vat,
  });

  validateBreakdown(breakdown);
  return breakdown;
}

async function deliverPaymentLinksForTask(taskId, { paymentType = 'total', notes = '', introText = '', emailTitle = '' } = {}) {
  const task = await Task.findById(taskId).populate('items.standardItemId');
  if (!task) {
    throw new Error('Task not found');
  }

  const linkPaymentType = normalizePaymentLinkType(paymentType);
  if (isPaymentTypeAlreadySettled(task, linkPaymentType)) {
    return { sent: false, reason: 'already_paid' };
  }

  const customerEmail = String(task.email || '').trim();
  if (!customerEmail) {
    return { sent: false, reason: 'no_email' };
  }

  const totalPrice = Number(task.totalPrice);
  if (!Number.isFinite(totalPrice) || totalPrice <= 0) {
    return { sent: false, reason: 'no_amount' };
  }

  const amountToPay = resolvePaymentLinkAmount(task, linkPaymentType);
  if (!Number.isFinite(amountToPay) || amountToPay <= 0) {
    return { sent: false, reason: 'no_amount' };
  }

  const breakdown = buildPaymentEmailBreakdownFromTask(task);
  const orderNumber = task.orderNumber;

  const { stableLink: stripeLink } = await createPersistentPaymentLink({
    taskId: task._id,
    provider: 'stripe',
    paymentType: linkPaymentType,
    amountToPay,
    orderNumber,
  });
  const { stableLink: paypalLink } = await createPersistentPaymentLink({
    taskId: task._id,
    provider: 'paypal',
    paymentType: linkPaymentType,
    amountToPay,
    orderNumber,
  });

  await sendPayementEmail({
    taskId: task._id.toString(),
    customerEmail,
    stripeLink,
    paypalLink,
    totalPrice: amountToPay,
    totall: totalPrice,
    breakdown,
    notes,
    introText: introText || notes,
    emailTitle,
    taskDetails: task,
    paymentType: linkPaymentType,
    amountToPay,
  });

  return { sent: true, type: 'payment_link' };
}

async function deliverInvoiceForTask(taskId) {
  const task = await Task.findById(taskId).populate('items.standardItemId');
  if (!task) {
    throw new Error('Task not found');
  }

  const customerEmail = String(task.email || '').trim();
  if (!customerEmail) {
    return { sent: false, reason: 'no_email' };
  }

  const dirPath = path.join(__dirname, '../generated');
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }

  const fileName = `invoice-${task.orderNumber}.pdf`;
  const filePath = path.join(dirPath, fileName);

  await generateOfficialInvoicePDF(task, filePath);

  const total = Number(task.totalPrice) || 0;
  const subtotal = Number((total / 1.2).toFixed(2));
  const vat = Number((total - subtotal).toFixed(2));

  const paymentMethodLabel =
    task.paymentMethod === 'BankTransfer'
      ? 'Bank Transfer'
      : task.paymentMethod === 'cash'
        ? 'Cash'
        : task.paymentMethod || 'Invoice';

  const templatePath = path.join(
    __dirname,
    '../public/templates/invoiceConfirmation.html',
  );
  const templateSource = fs.readFileSync(templatePath, 'utf8');
  const template = Handlebars.compile(templateSource);

  const emailContent = template({
    firstName: task.firstName,
    lastName: task.lastName,
    orderNumber: task.orderNumber,
    totalPrice: total.toFixed(2),
    hasDiscount: false,
    hasAutomaticDiscount: false,
    automaticDiscountAmount: '0.00',
    isPerItemDiscount: false,
    discountType: 'percentage',
    customDiscountPercent: 0,
    discountAmount: '0.00',
    itemDiscountAmount: '0.00',
    hasCoupon: false,
    couponCode: '',
    couponPercentage: 0,
    couponDiscount: '0.00',
    couponLabel: '',
    subtotal: subtotal.toFixed(2),
    vat: vat.toFixed(2),
    total: total.toFixed(2),
    isPartialPaid: false,
    depositAmount: '0.00',
    remainingAmount: '0.00',
    paymentMethod: paymentMethodLabel,
    showCallOutFeeRow: false,
    callOutFee: '0.00',
    showSundayFeeRow: false,
    sundayFee: '50.00',
  });

  await transporter.sendMail({
    from: `"London Waste Management" <${process.env.EMAIL_USER}>`,
    to: customerEmail,
    subject: addStagingToSubject(`Invoice for Order #${task.orderNumber}`),
    html: addStagingBanner(emailContent),
    attachments: [{ filename: fileName, path: filePath }],
  });

  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }

  return { sent: true, type: 'invoice' };
}

async function autoSendClientBillingAfterAdditionalAccept(childTask, paymentMethod) {
  const customerEmail = String(childTask.email || '').trim();
  if (!customerEmail) {
    console.warn(
      'autoSendClientBillingAfterAdditionalAccept: no customer email on child task',
      childTask._id,
    );
    return { sent: false, reason: 'no_email' };
  }

  try {
    if (paymentMethod === 'payment_link') {
      return await deliverPaymentLinksForTask(childTask._id, { paymentType: 'total' });
    }
    if (paymentMethod === 'cash' || paymentMethod === 'BankTransfer') {
      return await deliverInvoiceForTask(childTask._id);
    }
    console.warn(
      'autoSendClientBillingAfterAdditionalAccept: unsupported payment method',
      paymentMethod,
      childTask._id,
    );
    return { sent: false, reason: 'unsupported_payment_method' };
  } catch (err) {
    console.error('autoSendClientBillingAfterAdditionalAccept:', err);
    return { sent: false, error: err.message };
  }
}

function sendPaymentLinkError(res, req, statusCode, title, message) {
  const acceptsHtml = String(req.headers.accept || '').includes('text/html');
  if (acceptsHtml) {
    return res.status(statusCode).type('html').send(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>
    body { font-family: Arial, sans-serif; background: #f7f8fb; color: #222; margin: 0; }
    .card { max-width: 560px; margin: 10vh auto; background: #fff; border: 1px solid #e4e7ee; border-radius: 12px; padding: 24px; box-shadow: 0 8px 24px rgba(0,0,0,0.05); }
    h1 { margin: 0 0 12px; font-size: 22px; }
    p { margin: 0; line-height: 1.5; color: #344054; }
  </style>
</head>
<body>
  <main class="card">
    <h1>${title}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`);
  }
  return res.status(statusCode).json({ message });
}

function normalizeTaskPriority(value) {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim().toLowerCase();
  if (s === '') return undefined;
  if (!TASK_PRIORITIES.includes(s)) return null;
  return s;
}

/**
 * Normalize requiredUnitCount from body (requiredUnitCount | required_unit_count | requiredUnits).
 * @returns {number|undefined|null} number if valid; undefined if omitted/empty; null if invalid
 */
function normalizeRequiredUnitCount(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && value.trim() === '') return undefined;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > REQUIRED_UNIT_COUNT_MAX) {
    return null;
  }
  return n;
}

function pickRequiredUnitCountFromBody(body) {
  if (!body || typeof body !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(body, 'requiredUnitCount')) {
    return body.requiredUnitCount;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'required_unit_count')) {
    return body.required_unit_count;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'requiredUnits')) {
    return body.requiredUnits;
  }
  return undefined;
}

// Fonction auxiliaire pour traiter les événements de commande approuvés
function getCouponDiscountFields(coupon) {
  if (!coupon) return null;
  if (coupon.type === 'custom') {
    const discountType = coupon.discountType;
    const discountValue = Number(coupon.discountValue) || 0;
    return {
      discountType,
      discountValue,
      percentage: discountType === 'percentage' ? discountValue : 0,
    };
  }
  const percentage = Number(coupon.percentage) || 0;
  return {
    discountType: 'percentage',
    discountValue: percentage,
    percentage,
  };
}

function applyCouponFieldsToSubtotal(subtotal, fields) {
  if (!fields || !(Number(fields.discountValue) > 0)) {
    return {
      subtotal,
      couponDiscount: 0,
      couponPercentage: 0,
      couponDiscountType: null,
      couponDiscountValue: null,
    };
  }

  let couponDiscount = 0;
  let couponPercentage = 0;
  if (fields.discountType === 'percentage') {
    couponPercentage = fields.discountValue;
    couponDiscount = (subtotal * couponPercentage) / 100;
  } else if (fields.discountType === 'amount') {
    couponDiscount = fields.discountValue;
    couponPercentage = 0;
  }

  return {
    subtotal: Number((subtotal - couponDiscount).toFixed(2)),
    couponDiscount,
    couponPercentage,
    couponDiscountType: fields.discountType,
    couponDiscountValue: fields.discountValue,
  };
}

async function calculateTotalPrice({
  standardItems = [],
  items = [], // Add items parameter for backward compatibility
  objects = [],
  customDiscountPercent,
  discountType,
  hasDiscount,
  createdByType,
  adminEditingEnabled = false,
  available, // Add available parameter for discount calculation
  applyMinFee = false, // Admin option to apply minimum fee
  applySundayFee = false, // Admin option to apply Sunday fee
  taskDate = null, // Date of the task (for Sunday fee)
  couponCode = null, // Coupon code to apply
  customerEmail = null, // Customer email for custom coupon validation
  skipCouponValidation = false, // Existing task: keep discount even if usage/expiry would fail
}) {
  console.log('🚀 CALCULATE TOTAL PRICE FUNCTION CALLED');
  console.log('Items received:', items);
  console.log('StandardItems received:', standardItems);
  console.log('Objects received:', objects);
  let subtotal = 0;

  // 1. Add custom items (objects) - NO position fee
  if (objects && Array.isArray(objects)) {
    objects.forEach((customObject) => {
      if (customObject.object && customObject.price) {
        const itemTotal =
          Number(customObject.price) * (Number(customObject.quantity) || 1);
        subtotal += itemTotal;
      }
    });
  }

  // 2. Add standard items (with per-item custom price if present) + position fee
  // Use items if provided, otherwise fall back to standardItems for backward compatibility
  const itemsToProcess = items.length > 0 ? items : standardItems;

  if (itemsToProcess && Array.isArray(itemsToProcess)) {
    for (const item of itemsToProcess) {
      if (!item.standardItemId) continue;
      const standardItem = await StandardItem.findById(item.standardItemId);
      if (!standardItem) continue;

      // Calculate base item subtotal using the price from the item itself
      let price = 0;
      const quantity = Number(item.quantity) || 1;

      // Calculate base item price (without position fees) multiplied by quantity
      const baseItemPrice = unitPriceForLine(item, standardItem);
      const positionFee = positionFeeForLine(item, standardItem);

      console.log('=== CALCULATE TOTAL PRICE DEBUG ===');
      console.log('Item:', item);
      console.log('StandardItem:', standardItem);
      console.log('Position:', item.Objectsposition, 'Type:', typeof item.Objectsposition);
      console.log('Base item price (without position fees):', baseItemPrice);
      console.log('Position fee (per unit):', positionFee);
      console.log('Quantity:', quantity);

      const itemSubtotal = (baseItemPrice * quantity) + (positionFee * quantity);
      console.log('Item subtotal (basePrice*quantity + positionFee*quantity):', itemSubtotal);
      console.log('Formula:', `(${baseItemPrice} × ${quantity}) + (${positionFee} × ${quantity}) = ${itemSubtotal}`);

      // Handle item-specific discount if discountType is "perItem"
      let finalItemTotal = itemSubtotal;
      if (
        hasDiscount &&
        discountType === 'perItem' &&
        typeof item.customPrice !== 'undefined' &&
        !isNaN(Number(item.customPrice))
      ) {
        const customPrice = Number(item.customPrice);
        finalItemTotal = (customPrice * quantity) + (positionFee * quantity);
      }

      subtotal += finalItemTotal;
    }
  }

  // Store original subtotal before any discounts for minimumOrderAmount validation
  const originalSubtotal = subtotal;

  // 3. Apply percentage discount if discountType is "percentage"
  if (
    hasDiscount &&
    discountType === 'percentage' &&
    typeof customDiscountPercent !== 'undefined' &&
    !isNaN(customDiscountPercent) &&
    customDiscountPercent > 0
  ) {
    const percentageDiscount = (subtotal * customDiscountPercent) / 100;
    subtotal -= percentageDiscount;
  }

  // 3.5. Apply coupon discount if coupon code is provided
  let couponDiscount = 0;
  let couponPercentage = 0;
  let couponDiscountType = null;
  let couponDiscountValue = null;
  if (couponCode) {
    try {
      // Ensure couponCode is a string before calling toUpperCase
      const couponCodeStr = String(couponCode).trim();
      if (couponCodeStr) {
        const coupon = await Coupon.findOne({ code: couponCodeStr.toUpperCase() });
        if (coupon) {
          const fields = getCouponDiscountFields(coupon);
          const validation = skipCouponValidation
            ? { valid: Boolean(fields && fields.discountValue > 0), ...fields }
            : coupon.validateCoupon(customerEmail, originalSubtotal);

          if (validation.valid) {
            const applied = applyCouponFieldsToSubtotal(subtotal, {
              discountType: validation.discountType,
              discountValue: validation.discountValue,
            });
            couponDiscountType = applied.couponDiscountType;
            couponDiscountValue = applied.couponDiscountValue;
            couponPercentage = applied.couponPercentage;
            couponDiscount = applied.couponDiscount;
            const subtotalBeforeCoupon = subtotal;
            subtotal = applied.subtotal;
            console.log(`=== COUPON DISCOUNT DEBUG ===`);
            console.log(`Coupon Code: "${couponCodeStr}"`);
            console.log(`Coupon Type: ${coupon.type}`);
            console.log(`Discount Type: ${couponDiscountType}`);
            console.log(`Discount Value: ${couponDiscountValue}`);
            console.log(`Coupon Percentage: ${couponPercentage}%`);
            console.log(`Subtotal before coupon: £${subtotalBeforeCoupon.toFixed(2)}`);
            console.log(`Coupon discount amount: £${couponDiscount.toFixed(2)}`);
            console.log(`Calculation: £${subtotalBeforeCoupon.toFixed(2)} - £${couponDiscount.toFixed(2)} = £${subtotal.toFixed(2)}`);
            console.log(`Subtotal after coupon: £${subtotal.toFixed(2)}`);
            console.log(`✅ Coupon "${couponCodeStr}" applied: ${couponDiscountType === 'percentage' ? couponPercentage + '%' : '£' + couponDiscountValue.toFixed(2)} discount = £${couponDiscount.toFixed(2)}`);
          } else {
            console.log(`⚠️ Coupon "${couponCodeStr}" is invalid: ${validation.message}`);
          }
        } else {
          console.log(`⚠️ Coupon code "${couponCodeStr}" not found`);
        }
      }
    } catch (error) {
      console.error('Error validating coupon:', error);
    }
  }

  // 4. Apply 10% discount if task is created by public, all items are 'Outside', and available === 'AnyTime'
  // Skip when a coupon or booking-hold basket % is applied — those do not stack with Outside/AnyTime 10%
  console.log('=== DISCOUNT CHECK DEBUG ===');
  console.log('available:', available, 'Type:', typeof available);
  console.log('createdByType:', createdByType, 'Type:', typeof createdByType);
  console.log('itemsToProcess.length:', itemsToProcess.length);
  console.log('All items Outside?', itemsToProcess.every((i) => i.Objectsposition === 'Outside'));
  console.log('Coupon discount applied:', couponDiscount);
  console.log('Subtotal before discount:', subtotal);

  const pricingSource = { createdByType, adminEditingEnabled };
  const isAvailableAnyTime = available === 'AnyTime';
  const isCreatedByPublic = usesPublicAutomaticPricing(pricingSource);
  const hasItems = itemsToProcess.length > 0;
  const allItemsOutside = itemsToProcess.every((i) => i.Objectsposition === 'Outside');
  const hasCoupon = couponDiscount > 0;
  const hasBasketOffer = isBasketPercentageDiscount(hasDiscount, discountType, customDiscountPercent);

  if (
    isAvailableAnyTime &&
    isCreatedByPublic &&
    hasItems &&
    allItemsOutside &&
    !hasCoupon &&
    !hasBasketOffer
  ) {
    console.log('✅ Applying 10% discount for Outside items with AnyTime and public type');
    subtotal *= 0.9;
    console.log('Subtotal after discount:', subtotal);
  } else {
    console.log('❌ Discount NOT applied - conditions not met');
    console.log('- available === "AnyTime":', isAvailableAnyTime);
    console.log('- createdByType === "public":', isCreatedByPublic);
    console.log('- itemsToProcess.length > 0:', hasItems);
    console.log('- All items Outside:', allItemsOutside);
    console.log('- No coupon applied:', !hasCoupon);
  }

  // 5. Enforce minimum price (before VAT) - if under £37.5, make it £37.5
  // When total is under £37.5, the full payment becomes £45 (this is a complete payment, not partial)
  // Skip minimum price enforcement if created by Admin, UNLESS applyMinFee is true
  if ((!usesAdminPricing(pricingSource) || applyMinFee === true) && subtotal < 37.5) {
    subtotal = 37.5;
  }

  // 6. Apply Sunday fee before VAT: +£50 when date is Sunday
  // - Public orders: always apply when Sunday
  // - Admin orders: apply only when applySundayFee is true
  let sundayFee = 0;
  if (taskDate instanceof Date && !isNaN(taskDate.getTime())) {
    const isSunday = taskDate.getDay && taskDate.getDay() === 0;
    if (isSunday && (usesPublicAutomaticPricing(pricingSource) || applySundayFee === true)) {
      sundayFee = 50;
      subtotal += sundayFee;
    }
  }

  // 7. Add VAT (20%)
  const vat = subtotal * 0.2;
  const totalPrice = subtotal + vat;

  console.log(`=== FINAL PRICE CALCULATION ===`);
  console.log(`Final subtotal (after all discounts): £${subtotal.toFixed(2)}`);
  console.log(`VAT (20%): £${vat.toFixed(2)}`);
  console.log(`Total Price: £${totalPrice.toFixed(2)}`);
  if (couponDiscount > 0) {
    console.log(`Coupon discount applied: £${couponDiscount.toFixed(2)} (${couponPercentage}%)`);
  }

  return {
    totalPrice: Number(totalPrice.toFixed(2)),
    vat: Number(vat.toFixed(2)),
    couponDiscount: Number(couponDiscount.toFixed(2)),
    couponPercentage: couponPercentage,
    couponDiscountType: couponDiscountType,
    couponDiscountValue: couponDiscountValue,
  };
}
function hasPerItemDiscount(arr) {
  if (!Array.isArray(arr)) return false;
  return arr.some(item =>
    item.customPrice !== undefined &&
    !isNaN(Number(item.customPrice)) &&
    Number(item.customPrice) > 0
  );
}

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function isMeaningfulTaskLineItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.standardItemId && String(item.standardItemId).trim()) return true;
  return Boolean(item.object && String(item.object).trim());
}

/**
 * Get duration in minutes for one item based on Objectsposition.
 * @param {Object} source - Object with timespentOutside, timespentInside, timespentInsdiewithDis (numbers or undefined)
 * @param {string} position - 'Outside' | 'Inside' | 'InsideWithDismantling'
 * @returns {number} minutes (0 if missing)
 */
function getDurationMinutesForPosition(source, position) {
  if (!source) return 0;
  const pos = position || 'Outside';
  let min = 0;
  if (pos === 'Outside') min = Number(source.timespentOutside);
  else if (pos === 'Inside') min = Number(source.timespentInside);
  else if (pos === 'InsideWithDismantling') min = Number(source.timespentInsdiewithDis);
  return Number.isFinite(min) && min >= 0 ? min : 0;
}

/** Standard items whose name indicates ¼/½/¾/full load: duration is multiplied by quantity. Others: duration added once per line. */
function isLoadSizeByName(itemName) {
  if (!itemName || typeof itemName !== 'string') return false;
  const n = itemName.toLowerCase().trim();
  return (
    n.includes('quarter load') || n.includes('¼ load') || n.includes('1/4 load') ||
    n.includes('half load') || n.includes('½ load') || n.includes('1/2 load') ||
    n.includes('three quarter') || n.includes('¾ load') || n.includes('3/4 load') ||
    n.includes('full load')
  );
}

/**
 * Calculate total task duration in minutes from items (standard + custom).
 * - Standard items (normal, e.g. Coffee Table): add duration once per line (quantity does not affect time).
 * - Standard items (¼/½/¾/full load by name): duration × quantity.
 * - Custom items: duration × quantity.
 */
async function calculateTaskDuration(allItems) {
  if (!allItems || !Array.isArray(allItems) || allItems.length === 0) return 0;
  let totalMinutes = 0;
  for (const item of allItems) {
    const qty = Math.max(0, Number(item.quantity) || 1);
    const position = item.Objectsposition || 'Outside';
    let minutesPerUnit = 0;
    let multiplyByQty = true;
    if (item.standardItemId) {
      const id = item.standardItemId._id != null ? item.standardItemId._id : item.standardItemId;
      const standardItem = await StandardItem.findById(id);
      if (standardItem) {
        minutesPerUnit = getDurationMinutesForPosition(standardItem, position);
        multiplyByQty = isLoadSizeByName(standardItem.itemName);
      }
    } else {
      minutesPerUnit = getDurationMinutesForPosition(item, position);
      multiplyByQty = true;
    }
    totalMinutes += multiplyByQty ? minutesPerUnit * qty : minutesPerUnit;
  }
  return Math.round(totalMinutes);
}

const VAN_LOAD_OPTION_PERCENT = {
  'Mini Load': 10,
  '1/4 Load': 25,
  '1/2 Load': 50,
  '3/4 Load': 75,
  'Full Load / Large Load': 100,
};

/**
 * Calculate van load percentage (0–100) from task items.
 * - Standard items: use spaceOfVan from item or StandardItem; add (quantity/spaceOfVan)*100.
 * - Custom items with vanLoadOption: add quantity * mapped percentage (Mini→10, 1/4→25, 1/2→50, 3/4→75, Full→100).
 * Result is capped at 100 and rounded.
 */
async function calculateVanLoadPercentage(task) {
  const items = task?.items;
  if (!items || !Array.isArray(items) || items.length === 0) return 0;
  let total = 0;
  for (const item of items) {
    const qty = Math.max(0, Number(item.quantity) || 1);
    if (item.standardItemId) {
      let spaceOfVan = Number(item.spaceOfVan);
      if (!Number.isFinite(spaceOfVan) || spaceOfVan <= 0) {
        const id = item.standardItemId._id != null ? item.standardItemId._id : item.standardItemId;
        const standardItem = await StandardItem.findById(id);
        if (standardItem && Number.isFinite(Number(standardItem.spaceOfVan)) && Number(standardItem.spaceOfVan) > 0) {
          spaceOfVan = Number(standardItem.spaceOfVan);
        }
      }
      if (spaceOfVan > 0) total += (qty / spaceOfVan) * 100;
    } else if (item.vanLoadOption && VAN_LOAD_OPTION_PERCENT[item.vanLoadOption] != null) {
      total += qty * VAN_LOAD_OPTION_PERCENT[item.vanLoadOption];
    }
  }
  return Math.min(100, Math.round(total));
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

/**
 * Same logic as `calculateVanLoadPercentage`, but returns a per-item breakdown so we
 * can update `Van.itemsInTruck` alongside `Van.currentCapacity` (unit's vanId → Van).
 */
async function resolveTaskVanLoadDetails(task) {
  const items = task?.items;
  if (!items || !Array.isArray(items) || items.length === 0) {
    return { usedSpace: 0, perItem: [] };
  }

  const perItemRaw = new Map(); // key -> { rawPercent, quantity }
  let totalRawPercent = 0;

  for (const item of items) {
    const qty = Math.max(0, Number(item.quantity) || 1);

    if (item.standardItemId) {
      const standardItem = await StandardItem.findById(item.standardItemId).select('itemName spaceOfVan').lean();

      let spaceOfVan = Number(item.spaceOfVan);
      if (!Number.isFinite(spaceOfVan) || spaceOfVan <= 0) {
        spaceOfVan = Number(standardItem?.spaceOfVan);
      }

      if (Number.isFinite(spaceOfVan) && spaceOfVan > 0) {
        const percent = (qty / spaceOfVan) * 100;
        totalRawPercent += percent;

        const key = standardItem?.itemName || item.standardItemId.toString();
        const prev = perItemRaw.get(key) || { rawPercent: 0, quantity: 0 };
        perItemRaw.set(key, { rawPercent: prev.rawPercent + percent, quantity: prev.quantity + qty });
      }
    } else if (item.vanLoadOption && VAN_LOAD_OPTION_PERCENT[item.vanLoadOption] != null) {
      const percent = qty * VAN_LOAD_OPTION_PERCENT[item.vanLoadOption];
      totalRawPercent += percent;

      const key = item.object || item.vanLoadOption || 'Custom';
      const prev = perItemRaw.get(key) || { rawPercent: 0, quantity: 0 };
      perItemRaw.set(key, { rawPercent: prev.rawPercent + percent, quantity: prev.quantity + qty });
    }
  }

  if (totalRawPercent <= 0) {
    return { usedSpace: 0, perItem: [] };
  }

  const totalCappedPercent = Math.min(100, totalRawPercent);
  const usedSpace = Math.round(totalCappedPercent);
  const scale = totalCappedPercent / totalRawPercent;

  const perItem = [...perItemRaw.entries()].map(([itemKey, v]) => ({
    item: itemKey,
    quantity: v.quantity,
    spaceOfVan: round2(v.rawPercent * scale),
  }));

  return { usedSpace, perItem };
}

const taskCtrl = {
  createTask: async (req, res) => {
    try {
      const {
        firstName,
        lastName,
        bussinessName,
        phoneNumber,
        phoneNumber2,
        email,
        available,
        location,
        date,
        createdBy,
        createdByType,
        cashReceived,
        cashReceivedBy,
        billingAddress,
        collectionAddress,
        objects, // Custom items (optional)
        items, // Standard items (from frontend)
        paymentStatus,
        paymentMethod,
        cloneClientObjectPhotos,
        postcode,
        customDiscountPercent,
        additionalNotes,
        privateNotes,
        discountType,
        applyMinFee, // Admin option to apply minimum fee
        orderNumber, // Optional order number (for migrations or manual entry)
        quotationId,
        couponCode, // Coupon code to apply
        priority,
        redflag,
        redflagNote,
        gclid,
        gbraid,
        wbraid,
        msclkid,
        fbclid,
        utm_source,
      } = req.body;
      const normalizedUtmSource = normalizeUtmSource(utm_source);
      // A linked quotation wins. Otherwise public checkout is website; admin orders are matched later.
      const hasQuotation = Boolean(quotationId && String(quotationId).trim());
      const subsourceToSet = hasQuotation
        ? 'quotation'
        : createdByType === 'public'
          ? 'website'
          : undefined;
      // Sanitize ObjectId: empty string cannot be cast to ObjectId (createTask)
      const cashReceivedBySanitized = (cashReceivedBy && String(cashReceivedBy).trim()) ? cashReceivedBy : undefined;
      const orderItems = parseJsonArray(items);
      const orderObjects = parseJsonArray(objects);
      if (createdByType === 'public') {
        const dateObj = new Date(date);
        const now = new Date();
        // Set time to midnight for date-only comparison (ignore time component)
        dateObj.setHours(0, 0, 0, 0);
        now.setHours(0, 0, 0, 0);

        console.log('date', date);
        console.log('dateObj', dateObj);
        console.log('now', now);

        if (isNaN(dateObj.getTime())) {
          return res.status(400).json({
            message: 'Invalid date format',
            error: 'INVALID_DATE'
          });
        }

        if (dateObj < now) {
          return res.status(400).json({
            message: 'Date cannot be in the past',
            error: 'DATE_IN_PAST'
          });
        }

        const availability = await checkAvailability(date);
        if (availability.error === 'INVALID_DATE') {
          return res.status(400).json({
            message: 'Invalid date format',
            error: 'INVALID_DATE',
          });
        }
        if (!availability.available) {
          const isDateBlocked = availability.reasons.includes('ALL_TIME_SLOTS_BLOCKED');
          return res.status(400).json({
            message: isDateBlocked
              ? 'The selected collection date is blocked. Please choose a valid date.'
              : 'The selected collection date is not available. Please choose a different date.',
            error: 'DATE_NOT_AVAILABLE',
            reasons: availability.reasons,
            blockedTimeSlots: availability.blockedTimeSlots,
            availableTimeSlots: availability.availableTimeSlots,
            suggestedDays: availability.suggestedDays,
          });
        }
      }
      console.log('req.body.location', req.body.location);
      // ✅ Convert FormData string to boolean
      // FormData sends boolean values as strings 'true' or 'false'
      const applyMinFeeBoolean = applyMinFee === 'true' || applyMinFee === true;
      const redflagBoolean = redflag === 'true' || redflag === true;
      const redflagNoteTrimmed = redflagNote != null ? String(redflagNote).trim() : '';
      let applySundayFeeBoolean = req.body.applySundayFee === 'true' || req.body.applySundayFee === true;

      // For debugging: see what you get from frontend
      console.log('Received items:', req.body.items);
      console.log('additionalNotes', additionalNotes);
      console.log('privateNotes', privateNotes);
      let clientObjectPhotos = [];
      if (cloneClientObjectPhotos) {
        clientObjectPhotos = cloneClientObjectPhotos;
      } else if (req.files && req.files.length > 0) {
        clientObjectPhotos = req.files.map((file) => file.path);
      }

      const taskDate = new Date(date);
      const isSunday =
        !isNaN(taskDate.getTime()) && taskDate.getDay && taskDate.getDay() === 0;
      // Public orders on Sunday always have Sunday fee applied
      if (createdByType === 'public' && isSunday) {
        applySundayFeeBoolean = true;
      }
      const hasDiscount =
        (customDiscountPercent !== undefined &&
          !isNaN(customDiscountPercent) &&
          customDiscountPercent > 0) ||
        hasPerItemDiscount(orderItems) ||
        hasPerItemDiscount(orderObjects);

      // Calculate preliminary subtotal for coupon validation (before discounts)
      let preliminarySubtotal = 0;

      // Add custom items (objects)
      if (orderObjects.length > 0) {
        orderObjects.forEach((customObject) => {
          if (customObject.object && customObject.price) {
            const itemTotal = Number(customObject.price) * (Number(customObject.quantity) || 1);
            preliminarySubtotal += itemTotal;
          }
        });
      }

      // Add standard items
      for (const item of orderItems) {
        if (!item.standardItemId) continue;
        const standardItem = await StandardItem.findById(item.standardItemId);
        if (!standardItem) {
          return res.status(400).json({
            message: `Standard item not found: ${item.standardItemId}`,
            error: 'STANDARD_ITEM_NOT_FOUND',
          });
        }

        const linePrices = catalogLinePrices(standardItem);
        item.price = linePrices.price;
        item.positionFeeInside = linePrices.positionFeeInside;
        item.positionFeeDismantling = linePrices.positionFeeDismantling;

        const quantity = Number(item.quantity) || 1;
        const baseItemPrice = item.price;
        const positionFee = positionFeeForLine(item, standardItem);

        const itemSubtotal = (baseItemPrice * quantity) + (positionFee * quantity);
        preliminarySubtotal += itemSubtotal;
      }

      // Validate coupon code if provided
      let coupon = null;
      let couponId = null;
      let appliedCouponCode = couponCode ? String(couponCode).trim() : '';
      if (couponCode) {
        try {
          // Ensure couponCode is a string before calling toUpperCase
          const couponCodeStr = String(couponCode).trim();
          if (!couponCodeStr) {
            return res.status(400).json({
              message: 'Coupon code cannot be empty',
              error: 'COUPON_INVALID'
            });
          }

          coupon = await Coupon.findOne({ code: couponCodeStr.toUpperCase() });
          console.log('coupon', couponCode);
          if (coupon) {
            // For custom coupons, pass customerEmail and preliminarySubtotal for validation
            const validation = coupon.validateCoupon(email, preliminarySubtotal);
            if (!validation.valid) {
              return res.status(400).json({
                message: `Invalid coupon code: ${validation.message}`,
                error: 'COUPON_INVALID'
              });
            }
            couponId = coupon._id;
            const discountInfo = validation.discountType === 'percentage'
              ? `${validation.discountValue}% discount`
              : `£${validation.discountValue.toFixed(2)} discount`;
            console.log(`✅ Coupon "${couponCodeStr}" validated: ${discountInfo}`);
          } else {
            return res.status(400).json({
              message: 'Coupon code not found',
              error: 'COUPON_NOT_FOUND'
            });
          }
        } catch (error) {
          console.error('Error validating coupon:', error);
          return res.status(500).json({
            message: 'Error validating coupon code',
            error: error.message
          });
        }
      }

      // Public checkout cannot set its own percentage. A booking hold is the only source.
      let appliedDiscountPercent = customDiscountPercent;
      let appliedDiscountType = discountType;
      let appliedHasDiscount = hasDiscount;
      let bookingHoldDoc = null;
      let discountSource;

      if (createdByType === 'public') {
        appliedDiscountPercent = undefined;
        if (appliedDiscountType === 'percentage') appliedDiscountType = undefined;
        appliedHasDiscount = hasPerItemDiscount(orderItems) || hasPerItemDiscount(orderObjects);

        const bookingHoldId = req.body.bookingHoldId
          ? String(req.body.bookingHoldId).trim()
          : '';
        if (bookingHoldId) {
          const resolved = await bookingOffer.resolveForOrder({
            id: bookingHoldId,
            ip: getRealIP(req),
            subtotal: preliminarySubtotal,
          });
          if (!resolved.ok) {
            return res.status(400).json({
              message: resolved.message,
              error: resolved.error,
            });
          }
          bookingHoldDoc = resolved.hold;
          const couponFields = getCouponDiscountFields(coupon);
          const winner = bookingOffer.chooseBookingOrCoupon({
            subtotal: preliminarySubtotal,
            percent: resolved.percent,
            coupon: couponFields,
          });
          if (winner === 'offer' && resolved.percent > 0) {
            appliedDiscountPercent = resolved.percent;
            appliedDiscountType = 'percentage';
            appliedHasDiscount = true;
            discountSource = 'booking-hold';
            coupon = null;
            couponId = null;
            appliedCouponCode = '';
          }
        }
      }

      // Calculate price using new logic
      console.log('=== PRICE CALCULATION DEBUG ===');
      console.log('Items being passed to calculateTotalPrice:', orderItems);
      console.log('Objects being passed to calculateTotalPrice:', orderObjects);
      console.log('available being passed:', available, 'Type:', typeof available);
      console.log('createdByType being passed:', createdByType, 'Type:', typeof createdByType);
      console.log('couponCode being passed:', appliedCouponCode);

      const { totalPrice, vat, couponDiscount, couponPercentage } = await calculateTotalPrice({
        items: orderItems,
        objects: orderObjects,
        customDiscountPercent: appliedDiscountPercent,
        discountType: appliedDiscountType,
        hasDiscount: appliedHasDiscount,
        available,
        createdByType, // Pass createdByType for discount calculation
        applyMinFee: applyMinFeeBoolean, // ✅ Use converted boolean
        applySundayFee: applySundayFeeBoolean,
        taskDate,
        couponCode: appliedCouponCode || null, // Pass coupon code
        customerEmail: email || null, // Pass customer email for custom coupon validation
        // customDiscountPercent !== undefined &&
        // !isNaN(customDiscountPercent) &&
        // customDiscountPercent > 0,
      });

      console.log('Calculated totalPrice:', totalPrice);
      console.log('Calculated vat:', vat);
      // Prepare items array for DB (merge standard and custom if needed)
      let allItems = [];
      if (orderItems.length > 0) {
        allItems.push(
          ...orderItems.map((item) => ({
            standardItemId: item.standardItemId || null,
            quantity: Number(item.quantity) || 1,
            Objectsposition: item.Objectsposition || 'Outside',
            customPrice:
              item.customPrice !== undefined
                ? Number(item.customPrice)
                : undefined,
            object: item.object || undefined,
            price: item.price !== undefined ? Number(item.price) : undefined,
            positionFeeInside:
              item.positionFeeInside !== undefined ? Number(item.positionFeeInside) : undefined,
            positionFeeDismantling:
              item.positionFeeDismantling !== undefined
                ? Number(item.positionFeeDismantling)
                : undefined,
          })),
        );
      }
      // Merge custom items (objects): validate vanLoadOption; when set, copy times/position from matching StandardItem
      const VAN_LOAD_OPTIONS = ['Mini Load', '1/4 Load', '1/2 Load', '3/4 Load', 'Full Load / Large Load'];
      if (orderObjects.length > 0) {
        console.log('objects', orderObjects);
        const customItems = [];
        for (const item of orderObjects) {
          const vanLoadOption = VAN_LOAD_OPTIONS.includes(item.vanLoadOption) ? item.vanLoadOption : undefined;
          let timespentOutside = item.timespentOutside !== undefined ? Number(item.timespentOutside) : undefined;
          let timespentInside = item.timespentInside !== undefined ? Number(item.timespentInside) : undefined;
          let timespentInsdiewithDis = item.timespentInsdiewithDis !== undefined ? Number(item.timespentInsdiewithDis) : undefined;
          let Objectsposition = item.Objectsposition || 'Outside';
          if (vanLoadOption) {
            const loadStandardItem = await StandardItem.findOne({ itemName: vanLoadOption });
            if (loadStandardItem) {
              timespentOutside = loadStandardItem.timespentOutside;
              timespentInside = loadStandardItem.timespentInside;
              timespentInsdiewithDis = loadStandardItem.timespentInsdiewithDis;
              Objectsposition = item.Objectsposition || loadStandardItem.Objectsposition || 'Outside';
            }
          }
          customItems.push({
            object: item.object || null,
            quantity: Number(item.quantity) || 1,
            price: Number(item.price) || 0,
            customPrice: item.customPrice !== undefined ? Number(item.customPrice) : undefined,
            Objectsposition,
            ewcCode: item.ewcCode || null,
            spaceOfVan: item.spaceOfVan !== undefined ? Number(item.spaceOfVan) : undefined,
            timespentOutside,
            timespentInside,
            timespentInsdiewithDis,
            vanLoadOption: vanLoadOption || undefined,
          });
        }
        allItems.push(...customItems);
      }

      if (!allItems.some(isMeaningfulTaskLineItem)) {
        return res.status(400).json({
          message: 'At least one item is required to create an order.',
          error: 'ITEMS_EMPTY',
        });
      }

      const taskDuration = await calculateTaskDuration(allItems);
      const taskVanSpacePercent = await calculateTaskVanSpacePercent(allItems);

      let priorityToSet;
      if (priority !== undefined && priority !== null && String(priority).trim() !== '') {
        const pNorm = normalizeTaskPriority(priority);
        if (pNorm === null) {
          return res.status(400).json({
            message: 'Invalid priority. Allowed values: low, high, critical.',
            error: 'INVALID_PRIORITY',
          });
        }
        priorityToSet = pNorm;
      }

      let requiredUnitCountToSet;
      const rawRequiredUnitCount = pickRequiredUnitCountFromBody(req.body);
      if (rawRequiredUnitCount !== undefined) {
        const unitsNorm = normalizeRequiredUnitCount(rawRequiredUnitCount);
        if (unitsNorm === null) {
          return res.status(400).json({
            message: `Invalid requiredUnitCount. Allowed: integer from 1 to ${REQUIRED_UNIT_COUNT_MAX}.`,
            error: 'INVALID_REQUIRED_UNIT_COUNT',
          });
        }
        if (unitsNorm !== undefined) requiredUnitCountToSet = unitsNorm;
      }

      const resolvedLocation = await resolveTaskLocation({
        location,
        collectionAddress,
        postcode,
      });

      // Create the task
      const newTask = new Task({
        firstName,
        lastName,
        bussinessName,
        phoneNumber,
        phoneNumber2,
        email,
        available,
        location: resolvedLocation,
        date: taskDate,
        createdBy,
        createdByType,
        ...(createdByType === 'public' ? { ipAddress: getRealIP(req) } : {}),
        cashReceived,
        cashReceivedBy: cashReceivedBySanitized,
        paymentStatus: paymentStatus || 'Unpaid',
        billingAddress,
        collectionAddress,
        paymentMethod,
        clientObjectPhotos,
        totalPrice,
        items: allItems,
        taskStatus: 'New',
        postcode,
        customDiscountPercent: appliedDiscountPercent,
        discountType: appliedDiscountType,
        hasDiscount: appliedHasDiscount,
        ...(discountSource ? { discountSource } : {}),
        orderNumber,
        couponCode: appliedCouponCode ? String(appliedCouponCode).trim().toUpperCase() : null,
        couponId: couponId,
        // customDiscountPercent !== undefined &&
        // !isNaN(customDiscountPercent) &&
        // customDiscountPercent > 0,
        additionalNotes,
        privateNotes,
        applyMinFee: applyMinFeeBoolean, // ✅ Use converted boolean
        applySundayFee: applySundayFeeBoolean,
        quotationId: quotationId || null,
        taskDuration: taskDuration || undefined,
        spaceOfVan: taskVanSpacePercent,
        ...(priorityToSet ? { priority: priorityToSet } : {}),
        ...(requiredUnitCountToSet !== undefined
          ? { requiredUnitCount: requiredUnitCountToSet }
          : {}),
        redflag: redflagBoolean,
        ...(redflagBoolean && redflagNoteTrimmed
          ? { redflagNote: redflagNoteTrimmed, redflagBy: req.user?._id, redflagAt: new Date() }
          : {}),
        ...(gclid ? { gclid: String(gclid).trim() } : {}),
        ...(gbraid ? { gbraid: String(gbraid).trim() } : {}),
        ...(wbraid ? { wbraid: String(wbraid).trim() } : {}),
        ...(msclkid ? { msclkid: String(msclkid).trim() } : {}),
        ...(fbclid ? { fbclid: String(fbclid).trim() } : {}),
        ...(normalizedUtmSource ? { utm_source: normalizedUtmSource } : {}),
        ...(subsourceToSet ? { subsource: subsourceToSet } : {}),
      });

      // Only Admin/phone jobs need Tawk backfill — public checkout already sends browser click IDs.
      if (createdByType === 'Admin') {
        try {
          const attributionIds = await resolveClickIdsForNewTask({
            email,
            phoneNumber,
            phoneNumber2,
            firstName,
            lastName,
            gclid,
            gbraid,
            wbraid,
            msclkid,
            fbclid,
            utm_source: normalizedUtmSource,
          });
          if (attributionIds.gclid) newTask.gclid = attributionIds.gclid;
          if (attributionIds.gbraid) newTask.gbraid = attributionIds.gbraid;
          if (attributionIds.wbraid) newTask.wbraid = attributionIds.wbraid;
          if (attributionIds.msclkid) newTask.msclkid = attributionIds.msclkid;
          if (attributionIds.fbclid) newTask.fbclid = attributionIds.fbclid;
          if (attributionIds.utm_source) newTask.utm_source = attributionIds.utm_source;
        } catch (err) {
          console.error('[Tawk Attribution] Error resolving click IDs on createTask:', err);
        }

        // Contact form: fill any still-missing click IDs (email / phone / name match).
        try {
          await applyContactClickIdsToTask(newTask);
        } catch (contactErr) {
          console.error('[Contact Attribution] Error matching contact on createTask:', contactErr);
        }

        // Mailto click: fill remaining click IDs from the same sender email.
        try {
          await applyMailtoClickIdsToTask(newTask);
        } catch (mailtoErr) {
          console.error('[Mailto Attribution] Error matching mailto lead on createTask:', mailtoErr);
        }

        // Quotation, Tawk, and mailto are the only admin intakes. Anything else,
        // including an organic phone call, stays unset.
        if (!newTask.subsource) {
          try {
            const tawkLead = await findMatchingTawkLead(newTask);
            if (tawkLead) {
              newTask.subsource = 'tawk';
            } else {
              const mailtoLead = await findMatchingMailtoLead(newTask);
              if (mailtoLead) newTask.subsource = 'email';
            }
          } catch (subsourceErr) {
            console.error('[Subsource] Error matching intake source on createTask:', subsourceErr);
          }
        }
      }

      let claimedHoldId = null;
      if (bookingHoldDoc && Number(appliedDiscountPercent) > 0) {
        const claimed = await bookingOffer.claimHold(bookingHoldDoc._id);
        if (!claimed) {
          return res.status(400).json({
            message: 'This offer has expired',
            error: 'OFFER_EXPIRED',
          });
        }
        claimedHoldId = claimed._id;
        newTask.bookingDiscountValue = Math.round(preliminarySubtotal * (Number(appliedDiscountPercent) / 100) * 100) / 100;
      }

      let savedTask;
      try {
        const blockedMatch = await findActiveBlock(newTask);
        applyBlockedMatch(newTask, blockedMatch);
        savedTask = await newTask.save();
      } catch (saveError) {
        if (claimedHoldId) {
          await bookingOffer.releaseHold(claimedHoldId);
        }
        throw saveError;
      }
      if (claimedHoldId) {
        await bookingOffer.attachTask(claimedHoldId, savedTask._id);
      }
      if (savedTask.blockedCustomer) {
        await recordBlockedOrder(savedTask._id, savedTask.blockedCustomerId);
      }

      try {
        const linkResult = await syncTaskQuotationLink(savedTask);
        if (linkResult.action === 'linked') {
          console.log(
            `[Quotation Link] Task ${savedTask._id} linked to quotation ${linkResult.quotationId}`,
          );
        }
      } catch (err) {
        console.error('[Quotation Link] Error syncing quotation link on createTask:', err);
      }

      /**
       * 🔁 Repeat customer handling
       * If a new task is created with an email that has been used before,
       * set `repeatCustomer` on ALL tasks for that email.
       * Tasks with paymentStatus 'Failed' are excluded from the count (see repeatCustomerSync).
       */
      try {
        if (savedTask.email) {
          await syncRepeatCustomerForEmail(savedTask.email);
        }
      } catch (err) {
        console.error('[RepeatCustomer] Error syncing repeatCustomer on createTask:', err);
        // Do not fail task creation if repeat-customer update fails
      }

      // NOTE:
      // - For online payments, coupon usage is incremented only after successful payment confirmation/capture.
      // - For manual payments (cash/BankTransfer) where the task is CREATED already paid, increment coupon usage here once.
      try {
        const isPaidOnCreate =
          String(savedTask.paymentStatus || '').toLowerCase() === 'paid' ||
          String(savedTask.paidAmount?.status || '').toLowerCase() === 'paid' ||
          String(savedTask.remainingAmount?.status || '').toLowerCase() === 'paid';

        if (
          isPaidOnCreate &&
          savedTask.couponId &&
          savedTask.couponCode &&
          savedTask.couponUsageIncremented !== true
        ) {
          const couponDoc = await Coupon.findById(savedTask.couponId);
          if (couponDoc) {
            const usageBefore = couponDoc.usageCount;
            await couponDoc.incrementUsage(savedTask.email || null);
            savedTask.couponUsageIncremented = true;
            await savedTask.save();
            console.log(
              `✅ Coupon "${savedTask.couponCode}" usage incremented on createTask (manual paid): ${usageBefore} → ${couponDoc.usageCount}`,
            );
          }
        }
      } catch (err) {
        console.error('Error incrementing coupon usage on createTask (manual paid):', err);
        // Do not fail task creation if coupon increment fails
      }

      // Recalculate payroll totalCash for the driver/helper who received cash on this task
      try {
        if (savedTask.cashReceived != null && savedTask.cashReceivedBy) {
          await payrollCtrl.recalculatePayrollTotalCash(savedTask.date, savedTask.cashReceivedBy);
        }
      } catch (err) {
        console.error('Error recalculating payroll totalCash on createTask:', err);
      }

      // Recalculate DailySheet totalCash for any sheet that contains this task
      try {
        if (savedTask.cashReceived != null) {
          await dailySheetController.recalculateDailySheetTotalCashForTask(savedTask._id);
        }
      } catch (err) {
        console.error('Error recalculating DailySheet totalCash on createTask:', err);
      }

      // Create a log of the task creation
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'CREATE',
          entityType: 'TASK',
          entityId: savedTask._id,
          changes: {
            created: savedTask.toObject(),
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      // Notify all admins when a public order is created
      if (createdByType !== 'public') {
        try {
          const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
          const customerName = savedTask.firstName && savedTask.lastName
            ? `${savedTask.firstName} ${savedTask.lastName}`
            : savedTask.bussinessName || 'Customer';
          const notificationMessage = `New public order created by ${customerName} - Order #${savedTask.orderNumber || savedTask._id}`;

          for (const admin of adminUsers) {
            if (admin._id) {
              await emitNotificationToUser(
                admin._id.toString(),
                'Orders',
                notificationMessage,
                customerName
              );
            }
          }
        } catch (notificationError) {
          console.error('Error sending notification to admins:', notificationError);
          // Don't fail the request if notification fails
        }
      }

      // Create Google Calendar event for the order
      let adminId = null; // Declare outside try block so it's accessible in catch
      try {
        // Get the first admin or the admin who created the task
        if (req.user && req.user.role && req.user.role.includes('Admin')) {
          adminId = req.user._id;
        } else {
          // Find first admin with Google tokens
          const admin = await User.findOne({
            role: 'Admin',
            gmailTokens: { $exists: true, $ne: null }
          });
          if (admin) {
            adminId = admin._id;
          }
        }

        if (adminId) {
          const calendarEvent = await createCalendarEvent(adminId.toString(), savedTask);

          // Save calendar event ID to task
          savedTask.googleCalendarEventId = calendarEvent.id;
          await savedTask.save();

          console.log('✅ Calendar event created for order:', savedTask.orderNumber);
        } else {
          console.log('⚠️ No admin with Google Calendar access found. Skipping calendar event creation.');
        }
      } catch (calendarError) {
        // Don't fail the task creation if calendar fails
        if (calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
          calendarError.message?.includes('INVALID_GRANT')) {
          console.error('⚠️ Calendar integration requires re-authentication.');
          console.error('💡 Admin should visit: /api/gmail/auth/google?adminId=' + (adminId ? adminId.toString() : 'ADMIN_ID'));
        } else {
          console.error('❌ Error creating calendar event:', calendarError.message);
        }
        // Optionally log this error but don't throw
      }

      if (savedTask.blockedCustomer) {
        try {
          await notifyAdminsBlockedCustomer(savedTask);
        } catch (notificationError) {
          console.error('Error sending blocked-customer notification:', notificationError);
        }
      }

      await syncCancelledVanAssignment(savedTask);

      res.status(201).json({
        message: 'Task created successfully',
        task: savedTask,
      });

      const labelingService = require('../services/labelingService');
      labelingService.enqueueTaskImages(savedTask).catch((enqueueError) => {
        console.error('Failed to enqueue labeling jobs for order:', enqueueError);
      });
    } catch (error) {
      console.log(error);
      res
        .status(400)
        .json({ message: 'Failed to create task', error: error.message });
    }
  },

  getTaskById: async (req, res) => {
    const { taskId } = req.params;

    try {
      const task = await Task.findById(taskId).populate(
        'createdBy',
        'email name',
      ).populate('couponId', 'code percentage discountType discountValue validFrom validTo maxUses currentUses'); // optional fields
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }
      const vanLoadPercentage = await calculateVanLoadPercentage(task);
      const [taskWithCrew] = await attachTruckAndDayCrew([task]);
      res.status(200).json({
        message: 'Task retrieved successfully',
        task: taskWithCrew,
        vanLoadPercentage,
      });
    } catch (error) {
      res
        .status(500)
        .json({ message: 'Failed to retrieve task', error: error.message });
    }
  },

  /**
   * Public: fill missing click IDs from the payer's browser (payment success page).
   * Never overwrites existing attribution fields. No ads conversion is fired here.
   */
  applyMissingAttribution: async (req, res) => {
    const { taskId } = req.params;

    try {
      if (!mongoose.Types.ObjectId.isValid(taskId)) {
        return res.status(400).json({ message: 'Invalid taskId', updated: false });
      }

      const incoming = pickClickIds({
        ...req.body,
        utm_source: normalizeUtmSource(req.body?.utm_source),
      });

      if (!hasAnyClickId(incoming)) {
        return res.status(200).json({ updated: false, reason: 'no_click_ids' });
      }

      const task = await Task.findById(taskId).select(
        'gclid gbraid wbraid msclkid fbclid utm_source trafficSource orderNumber',
      );
      if (!task) {
        return res.status(404).json({ message: 'Task not found', updated: false });
      }

      const { changed } = mergeClickIdFields(task, incoming);
      if (!changed) {
        return res.status(200).json({
          updated: false,
          reason: 'already_attributed',
          trafficSource: task.trafficSource || null,
        });
      }

      await task.save();

      return res.status(200).json({
        updated: true,
        trafficSource: task.trafficSource || null,
        orderNumber: task.orderNumber || null,
      });
    } catch (error) {
      console.error('[Attribution] applyMissingAttribution failed:', error.message);
      return res.status(500).json({
        message: 'Failed to apply attribution',
        updated: false,
        error: error.message,
      });
    }
  },

  getTaskByOrderNumber: async (req, res) => {
    const { orderNumber } = req.params;

    try {
      const task = await Task.findOne({ orderNumber }).populate(
        'createdBy',
        'email name',
      ).populate('couponId', 'code percentage discountType discountValue validFrom validTo maxUses currentUses'); // optional fields
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }
      const vanLoadPercentage = await calculateVanLoadPercentage(task);
      const [taskWithCrew] = await attachTruckAndDayCrew([task]);
      res.status(200).json({
        message: 'Task retrieved successfully',
        task: taskWithCrew,
        vanLoadPercentage,
      });
    } catch (error) {
      res
        .status(500)
        .json({ message: 'Failed to retrieve task', error: error.message });
    }
  },

  getAllTasks: async (req, res) => {
    try {
      // Support alias query params for collection date
      // Task schema uses `date` as the collection date field.
      if (req.query.collectiondate && !req.query.date) {
        req.query.date = req.query.collectiondate;
      }
      if (req.query.collectionDate && !req.query.date) {
        req.query.date = req.query.collectionDate;
      }

      const { data: tasks, meta } = await paginateQuery(
        Task,
        req.query,
        ['paymentStatus', 'taskStatus', 'date', 'createdAt', 'orderNumber', 'quotationId', 'trafficSource', 'blockedCustomer'], // filters
        [
          'firstName',
          'lastName',
          'email',
          'username',
          'phoneNumber',
          'postcode',
          'orderNumber',
        ], // searchable fields
      );

      await Task.populate(tasks, {
        path: 'couponId',
        select: 'code percentage discountType discountValue',
      });

      const tasksWithTrucks = await attachTruckAndDayCrew(tasks);

      res.status(200).json({
        message: 'All tasks retrieved successfully',
        tasks: tasksWithTrucks,
        meta: meta,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to retrieve tasks',
        error: error.message,
      });
    }
  },

  getBusinessCustomerTasks: async (req, res) => {
    try {
      if (req.query.collectiondate && !req.query.date) {
        req.query.date = req.query.collectiondate;
      }
      if (req.query.collectionDate && !req.query.date) {
        req.query.date = req.query.collectionDate;
      }

      const { data: tasks, meta } = await paginateBusinessCustomerTasks(req.query);

      const tasksWithTrucks = await attachTruckAndDayCrew(tasks);

      res.status(200).json({
        message: 'Business customer tasks retrieved successfully',
        tasks: tasksWithTrucks,
        meta,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to retrieve business customer tasks',
        error: error.message,
      });
    }
  },

  updateBusinessCustomerMeta: async (req, res) => {
    try {
      const { taskId } = req.params;
      const { note, followUp, industry, call, businessThankYou } = req.body;

      if (!mongoose.Types.ObjectId.isValid(taskId)) {
        return res.status(400).json({ message: 'Invalid task ID.' });
      }

      const task = await Task.findById(taskId).select('isBusinessEmail email businessThankYouSent');
      if (!task) {
        return res.status(404).json({ message: 'Task not found.' });
      }

      if (!task.isBusinessEmail) {
        return res.status(400).json({
          message: 'Task does not have a professional business email.',
        });
      }

      // Once the thank-you has gone out it can't be re-queued or unticked.
      if (businessThankYou !== undefined && task.businessThankYouSent) {
        return res.status(409).json({
          message: 'Thank-you email has already been sent to this customer.',
        });
      }

      const update = {};
      if (note !== undefined) update.note = String(note).trim();
      if (followUp !== undefined) update.followUp = String(followUp).trim();
      if (industry !== undefined) update.industry = String(industry).trim();
      if (call !== undefined) {
        update.call = call === true || call === 'true';
      }
      if (businessThankYou !== undefined) {
        update.businessThankYou = businessThankYou === true || businessThankYou === 'true';
        // Remember which order was ticked: the email uses this order's details.
        update.businessThankYouPicked = update.businessThankYou;
      }

      if (Object.keys(update).length === 0) {
        return res.status(400).json({
          message:
            'At least one of note, followUp, industry, call, or businessThankYou is required.',
        });
      }

      const updatedTask = await Task.findByIdAndUpdate(taskId, update, {
        new: true,
      });

      // The thank-you goes to an email address, not an order: tick/untick every
      // not-yet-sent order sharing this email so they stay in step.
      const email = task.email ? String(task.email).trim() : '';
      if (update.businessThankYou !== undefined && email) {
        await Task.updateMany(
          {
            _id: { $ne: task._id },
            email: new RegExp(`^\\s*${escapeRegex(email)}\\s*$`, 'i'),
            businessThankYouSent: { $ne: true },
          },
          {
            $set: {
              businessThankYou: update.businessThankYou,
              businessThankYouPicked: false,
            },
          },
        );
      }

      res.status(200).json({
        message: 'Business customer metadata updated successfully.',
        task: updatedTask,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to update business customer metadata',
        error: error.message,
      });
    }
  },

  removeFromBusinessCustomers: async (req, res) => {
    try {
      const { taskId } = req.params;

      if (!mongoose.Types.ObjectId.isValid(taskId)) {
        return res.status(400).json({ message: 'Invalid task ID.' });
      }

      const task = await Task.findById(taskId).select(
        'isBusinessEmail email',
      );
      if (!task) {
        return res.status(404).json({ message: 'Task not found.' });
      }

      if (!task.isBusinessEmail) {
        return res.status(400).json({
          message: 'Task is not in the business customer list.',
        });
      }

      const domain = extractEmailDomain(task.email);
      if (!domain) {
        return res.status(400).json({
          message: 'Task email has no domain to add to the free domain list.',
        });
      }

      const domainResult = await addFreeEmailDomain(domain);

      const updatedTask = await Task.findByIdAndUpdate(
        taskId,
        {
          $set: {
            isBusinessEmail: false,
            excludedFromBusinessList: true,
          },
        },
        { new: true },
      );

      const domainRegex = new RegExp(
        `@${domain.replace(/\./g, '\\.')}$`,
        'i',
      );
      const domainUpdate = await Task.updateMany(
        {
          _id: { $ne: taskId },
          email: domainRegex,
          isBusinessEmail: true,
        },
        { $set: { isBusinessEmail: false } },
      );

      res.status(200).json({
        message: 'Task removed from business customers.',
        task: updatedTask,
        freeEmailDomain: {
          domain: domainResult.domain,
          added: domainResult.added,
        },
        matchingDomainTasksUpdated: domainUpdate.modifiedCount,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to remove task from business customers',
        error: error.message,
      });
    }
  },

  /**
   * GET /api/tasks/by-date?date=YYYY-MM-DD
   * Same collection-date semantics as paginateQuery date filter; returns a slim task shape for routing/UI.
   */
  getAvailability: async (req, res) => {
    try {
      const dateVal =
        req.query.date || req.query.collectionDate || req.query.collectiondate;
      const { timeSlot } = req.query;
      const suggestionDays = Math.min(
        Math.max(parseInt(req.query.suggestionDays, 10) || DEFAULT_SUGGESTION_DAYS, 1),
        60,
      );

      if (!dateVal) {
        return res.status(400).json({
          message: 'date query parameter is required (e.g. YYYY-MM-DD)',
        });
      }

      if (timeSlot && !ALL_TIME_SLOTS.includes(timeSlot)) {
        return res.status(400).json({
          message: 'Invalid time slot',
          validTimeSlots: ALL_TIME_SLOTS,
        });
      }

      const parsedDate = new Date(dateVal);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ message: 'Invalid date format' });
      }

      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const requestedDay = new Date(parsedDate);
      requestedDay.setUTCHours(0, 0, 0, 0);
      // if (requestedDay < today) {
      //   return res.status(400).json({
      //     message: 'Date cannot be in the past',
      //     error: 'DATE_IN_PAST',
      //   });
      // }

      const result = await checkAvailability(dateVal, { timeSlot, suggestionDays });
      if (result.error === 'INVALID_DATE') {
        return res.status(400).json({ message: 'Invalid date format' });
      }

      return res.status(200).json({
        message: result.available
          ? 'Date is available for booking'
          : 'Date is not available for booking',
        ...result,
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to check availability',
        error: error.message,
      });
    }
  },

  getTasksByDateLite: async (req, res) => {
    try {
      const dateVal =
        req.query.date || req.query.collectionDate || req.query.collectiondate;
      if (!dateVal) {
        return res.status(400).json({
          message: 'date query parameter is required (e.g. YYYY-MM-DD)',
        });
      }

      const parsedDate = new Date(dateVal);
      if (isNaN(parsedDate.getTime())) {
        return res.status(400).json({ message: 'Invalid date format' });
      }

      const dayStart = new Date(parsedDate);
      dayStart.setUTCHours(0, 0, 0, 0);
      const dayEnd = new Date(dayStart);
      dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);

      const tasks = await Task.find({
        date: {
          $gte: dayStart,
          $lt: dayEnd,
        },
      })
        .select(
          'location date spaceOfVan taskStatus paymentStatus totalPrice available taskDuration firstName lastName priority requiredUnitCount truckId assistingTruckIds _id items postcode',
        )
        .populate('items.standardItemId', 'itemName')
        .sort({ createdAt: -1 })
        .lean();

      const tasksOut = tasks.map((t) => {
        const name = [t.firstName, t.lastName].filter(Boolean).join(' ').trim();
        const items = (t.items || []).map((item) => ({
          standardItemId:
            item?.standardItemId && typeof item.standardItemId === 'object'
              ? {
                _id: item.standardItemId._id,
                itemName: item.standardItemId.itemName,
              }
              : item?.standardItemId || null,
          object: item?.object || null,
          quantity: item?.quantity ?? 0,
        }));

        const requiredUnitCount =
          Number.isFinite(Number(t.requiredUnitCount)) && Number(t.requiredUnitCount) >= 1
            ? Math.floor(Number(t.requiredUnitCount))
            : 1;

        const assistingTruckIds = Array.isArray(t.assistingTruckIds)
          ? t.assistingTruckIds.map((id) => String(id))
          : [];

        return {
          location: t.location,
          date: t.date,
          spaceOfVan: t.spaceOfVan,
          totalPrice: t.totalPrice,
          timeSlot: t.available,
          taskDuration: t.taskDuration,
          taskStatus: t.taskStatus,
          paymentStatus: t.paymentStatus,
          priority: t.priority,
          requiredUnitCount,
          truckId: t.truckId ? String(t.truckId) : null,
          assistingTruckIds,
          postcode: t.postcode,
          _id: t._id,
          name: name || null,
          items,
        };
      });

      res.status(200).json({
        message: 'Tasks retrieved successfully',
        tasks: tasksOut,
        count: tasksOut.length,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to retrieve tasks',
        error: error.message,
      });
    }
  },

  assignTruckToTask: async (req, res) => {
    const { taskId } = req.params;
    const { truckName } = req.body;

    try {
      const truck = await findTruckByTruckName(truckName);
      if (!truck) {
        return res.status(404).json({ message: 'Truck not found' });
      }

      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Extract taskDate from the task's `date` field
      const taskDate = task.date.toISOString().split('T')[0]; // Format: 'YYYY-MM-DD'

      // Manual assign = primary only; clear any previous escorts
      task.truckId = truck._id;
      task.assistingTruckIds = [];
      await task.save();

      // Ensure `tasks` exists for the truck
      if (!truck.tasks) {
        truck.tasks = new Map();
      }

      // Convert `truck.tasks` to a plain object to update it
      const tasksByDate =
        truck.tasks instanceof Map
          ? Object.fromEntries(truck.tasks)
          : truck.tasks;

      // Add the task ID to the specific date
      if (!tasksByDate[taskDate]) {
        tasksByDate[taskDate] = [];
      }

      if (!tasksByDate[taskDate].includes(task._id.toString())) {
        tasksByDate[taskDate].push(task._id.toString());
      }

      // Save the updated `tasks` field
      truck.tasks = new Map(Object.entries(tasksByDate));
      await truck.save();

      // Update daily sheets for the driver
      try {
        if (truck.driverId) {
          console.log('Updating daily sheets for the driver1');
          // Call the updateExistingDailySheets function
          const mockReq = {
            body: { date: taskDate }
          };
          const mockRes = {
            status: () => ({ json: () => { } }),
            json: () => { }
          };

          await dailySheetController.updateExistingDailySheets(mockReq, mockRes);
          console.log('Daily sheets updated after task assignment for date:', taskDate);
        }
      } catch (dailySheetError) {
        console.error('Error updating daily sheets after task assignment:', dailySheetError);
        // Don't fail the main operation if daily sheet update fails
      }

      // Create a log of the truck assignment
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: taskId,
          changes: {
            assignment: {
              type: 'assign_truck',
              truckName,
              truckId: truck._id,
              taskDate,
            },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      res.status(200).json({
        message: 'Truck assigned to task successfully',
        task,
      });
    } catch (error) {
      console.log(error)
      res.status(500).json({
        message: 'Failed to assign truck',
        error: error.message,
      });
    }
  },

  deAssignTaskFromTruck: async (req, res) => {
    const { taskId } = req.params;

    try {
      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      if (!task.truckId) {
        return res
          .status(400)
          .json({ message: 'Task is not assigned to any truck' });
      }

      const truck = await Truck.findById(task.truckId);
      if (!truck) {
        return res.status(404).json({ message: 'Assigned truck not found' });
      }

      const taskDate = task.date.toISOString().split('T')[0]; // Extract the task date
      const assistIds = Array.isArray(task.assistingTruckIds)
        ? task.assistingTruckIds.map((id) => String(id))
        : [];

      // Clear primary + assist ownership
      await Task.findByIdAndUpdate(taskId, {
        $unset: { truckId: 1 },
        $set: { assistingTruckIds: [] },
      });

      const removeTaskFromTruckSchedule = async (truckDoc) => {
        if (!truckDoc) return;
        const tasksByDate =
          truckDoc.tasks instanceof Map
            ? Object.fromEntries(truckDoc.tasks)
            : truckDoc.tasks || {};
        const taskIdStr = task._id.toString();
        let changed = false;
        for (const dateKey of Object.keys(tasksByDate)) {
          const entries = tasksByDate[dateKey];
          if (!Array.isArray(entries)) continue;
          const filtered = entries.filter((entry) => {
            if (entry && typeof entry === 'object' && entry.taskId) {
              return String(entry.taskId) !== taskIdStr;
            }
            return String(entry) !== taskIdStr;
          });
          if (filtered.length === entries.length) continue;
          changed = true;
          if (filtered.length === 0) delete tasksByDate[dateKey];
          else tasksByDate[dateKey] = filtered;
        }
        if (!changed) return;
        truckDoc.tasks = new Map(Object.entries(tasksByDate));
        truckDoc.markModified('tasks');
        await truckDoc.save();
      };

      await removeTaskFromTruckSchedule(truck);
      if (assistIds.length) {
        const assistTrucks = await Truck.find({ _id: { $in: assistIds } });
        for (const assistTruck of assistTrucks) {
          await removeTaskFromTruckSchedule(assistTruck);
        }
      }

      // Update daily sheets for the driver
      try {
        if (truck.driverId) {
          // Call the updateExistingDailySheets function
          const mockReq = {
            body: { date: taskDate }
          };
          const mockRes = {
            status: () => ({ json: () => { } }),
            json: () => { }
          };

          await dailySheetController.updateExistingDailySheets(mockReq, mockRes);
          console.log('Daily sheets updated after task de-assignment for date:', taskDate);
        }
      } catch (dailySheetError) {
        console.error('Error updating daily sheets after task de-assignment:', dailySheetError);
        // Don't fail the main operation if daily sheet update fails
      }

      // Guard: PUT /tasks/order re-assigns truckId for every task still in its list
      await Task.updateOne(
        { _id: task._id },
        { $unset: { truckId: 1 }, $set: { assistingTruckIds: [] } }
      );

      // Create a log of the truck de-assignment
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: taskId,
          changes: {
            deassignment: {
              type: 'deassign_truck',
              truckId: truck._id,
              truckName: truckDisplayName(truck),
              taskDate,
            },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      res.status(200).json({
        message: 'Task de-assigned from truck successfully',
        task: await Task.findById(taskId),
      });
    } catch (error) {
      console.log(error)
      res.status(500).json({
        message: 'Failed to de-assign task from truck',
        error: error.message,
      });
    }
  },

  moveTaskToAnotherTruck: async (req, res) => {
    const { taskId } = req.params;
    const { newTruckName } = req.body;

    try {
      // Find the task by ID
      const task = await Task.findById(taskId).populate('truckId');
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Find the current truck assigned to the task
      const currentTruck = await Truck.findById(task.truckId);
      if (!currentTruck) {
        return res.status(404).json({ message: 'Current truck not found' });
      }

      // Find the new truck by name
      const newTruck = await findTruckByTruckName(newTruckName);
      if (!newTruck) {
        return res.status(404).json({ message: 'New truck not found' });
      }

      // Extract the task date
      const taskDate = task.date.toISOString().split('T')[0];

      // Remove the task from the current truck's tasks list
      if (currentTruck.tasks) {
        const currentTasksByDate = Object.fromEntries(currentTruck.tasks);

        if (currentTasksByDate[taskDate]) {
          currentTasksByDate[taskDate] = currentTasksByDate[taskDate].filter(
            (id) => id !== task._id.toString(),
          );

          // Remove the date entry if no tasks remain
          if (currentTasksByDate[taskDate].length === 0) {
            delete currentTasksByDate[taskDate];
          }
        }

        currentTruck.tasks = new Map(Object.entries(currentTasksByDate));
        await currentTruck.save();
      }

      // Add the task to the new truck's tasks list
      const newTasksByDate = newTruck.tasks
        ? Object.fromEntries(newTruck.tasks)
        : {};
      if (!newTasksByDate[taskDate]) {
        newTasksByDate[taskDate] = [];
      }

      if (!newTasksByDate[taskDate].includes(task._id.toString())) {
        newTasksByDate[taskDate].push(task._id.toString());
      }

      newTruck.tasks = new Map(Object.entries(newTasksByDate));
      await newTruck.save();

      // Update the task with the new truck ID
      task.truckId = newTruck._id;
      await task.save();

      // Create a log of the truck move
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: taskId,
          changes: {
            move: {
              type: 'move_truck',
              fromTruckId: currentTruck._id,
              fromTruckName: truckDisplayName(currentTruck),
              toTruckId: newTruck._id,
              toTruckName: newTruckName,
              taskDate,
            },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      res.status(200).json({
        message: 'Task moved to the new truck successfully',
        task,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to move task to another truck',
        error: error.message,
      });
    }
  },

  updateTaskOrderInTruck: async (req, res) => {
    const { truckId, date, reorderedTasks } = req.body;

    if (!truckId || !date || !Array.isArray(reorderedTasks)) {
      return res.status(400).json({ message: 'Invalid request data' });
    }

    try {
      // Validate the reorderedTasks structure
      const validatedTasks = reorderedTasks.map((task, index) => {
        if (!task.taskId || !task.type) {
          throw new Error(`Invalid task structure at index ${index}. Must have taskId and type.`);
        }
        return {
          taskId: task.taskId,
          type: task.type,
          order: index + 1 // Set order based on array position
        };
      });

      const truckBefore = await Truck.findById(truckId).select('tasks');
      const truckObjectId = mongoose.Types.ObjectId.isValid(truckId)
        ? new mongoose.Types.ObjectId(truckId)
        : truckId;

      const previousTaskIdsOnDate = new Set();
      if (truckBefore?.tasks) {
        let entries = [];
        if (truckBefore.tasks instanceof Map) entries = truckBefore.tasks.get(date) || [];
        else if (typeof truckBefore.tasks === 'object') entries = truckBefore.tasks[date] || [];
        entries.forEach((entry, idx) => {
          let id = null;
          let type = 'task';
          if (entry && typeof entry === 'object' && entry.taskId) {
            id = String(entry.taskId);
            type = entry.type === 'Task' ? 'task' : (entry.type || 'task');
          } else if (entry != null) {
            id = String(entry);
          }
          if (id && type === 'task') previousTaskIdsOnDate.add(id);
        });
      }

      const nextTaskIdsOnDate = new Set(
        validatedTasks
          .filter((t) => (t.type === 'Task' ? 'task' : t.type) === 'task')
          .map((t) => String(t.taskId)),
      );
      const removedFromSchedule = [...previousTaskIdsOnDate].filter(
        (id) => !nextTaskIdsOnDate.has(id),
      );

      const updatedTruck = await Truck.findOneAndUpdate(
        { _id: truckId }, // Query to find the truck
        { $set: { [`tasks.${date}`]: validatedTasks } }, // Dynamically update the tasks for the specific date
        { new: true }, // Return the updated document
      );

      if (!updatedTruck) {
        return res.status(404).json({ message: 'Truck not found' });
      }

      // Keep Task / TippingRequest documents in sync with this truck schedule
      const assignmentUpdates = validatedTasks.map((t) => {
        const normalizedType = t.type === 'Task' ? 'task' : t.type;
        if (normalizedType === 'task') {
          return Task.updateOne({ _id: t.taskId }, { $set: { truckId: truckObjectId } });
        }
        if (t.type === 'TippingRequest') {
          return TippingRequest.updateOne({ _id: t.taskId }, { $set: { truckId: truckObjectId } });
        }
        return Promise.resolve();
      });
      if (removedFromSchedule.length > 0) {
        assignmentUpdates.push(
          Task.updateMany(
            { _id: { $in: removedFromSchedule }, truckId: truckObjectId },
            { $unset: { truckId: 1 }, $set: { assistingTruckIds: [] } },
          ),
        );
        // Escort trucks: drop this truck from assistingTruckIds only
        assignmentUpdates.push(
          Task.updateMany(
            {
              _id: { $in: removedFromSchedule },
              assistingTruckIds: truckObjectId,
            },
            { $pull: { assistingTruckIds: truckObjectId } },
          ),
        );
      }
      await Promise.all(assignmentUpdates);

      // Update daily sheets for the driver
      try {
        if (updatedTruck.driverId) {
          console.log('Updating daily sheets after task order change for driver:', updatedTruck.driverId);

          // Call the updateExistingDailySheets function
          const mockReq = {
            body: { date: date }
          };
          const mockRes = {
            status: () => ({ json: () => { } }),
            json: () => { }
          };

          await dailySheetController.updateExistingDailySheets(mockReq, mockRes);
          console.log('Daily sheets updated after task order change for date:', date);
        }
      } catch (dailySheetError) {
        console.error('Error updating daily sheets after task order change:', dailySheetError);
        // Don't fail the main operation if daily sheet update fails
      }

      // Create a log of the task order update
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: null, // This affects multiple tasks
          changes: {
            orderUpdate: {
              type: 'update_task_order',
              truckId,
              date,
              reorderedTasks: validatedTasks,
            },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      res.status(200).json({
        message: 'Task order updated successfully',
        tasks: updatedTruck.tasks.get(date), // Get the updated tasks for the specific date
        totalTasks: validatedTasks.length
      });
    } catch (error) {
      console.error('Error updating truck:', error);
      res.status(500).json({
        message: 'Failed to update task order',
        error: error.message,
      });
    }
  },
  //this is used by admin to update task status
  traiterTask: async (req, res) => {
    const { taskId } = req.params;
    const { taskStatus, reasonForCancellation, cancellationFee } = req.body;

    try {
      if (
        ![
          'Declined',
          'Processing',
          'New',
          'Completed',
          'Cancelled',
          'Cancelled_Attended',
          'On_Hold',
          'Not_Completed',
          'Completed',
        ].includes(taskStatus)
      ) {
        return res.status(400).json({ message: 'Invalid task status' });
      }

      const updates = { taskStatus };
      if (taskStatus === 'Cancelled_Attended') {
        const reason = String(reasonForCancellation || '').trim();
        if (!reason) {
          return res.status(400).json({ message: 'reasonForCancellation is required when status is Cancelled_Attended' });
        }
        updates.reasonForCancellation = reason;
      }
      if (CANCELLED_STATUSES.includes(taskStatus)) {
        const fee = parseCancellationFee(cancellationFee);
        if (fee !== undefined) updates.cancellationFee = fee;
      }

      const oldTask = await Task.findById(taskId);
      if (!oldTask) {
        return res.status(404).json({ message: 'Task not found' });
      }

      await prepareStatusChange([taskId], taskStatus);
      const updatedTask = await Task.findByIdAndUpdate(
        taskId,
        { $set: updates },
        { new: true },
      );
      await syncCancelledVanAssignment(updatedTask);

      // Move the job into or out of the daily sheet's cancelled / attended group
      if (
        updatedTask &&
        updatedTask.taskStatus !== 'Completed' &&
        [oldTask.taskStatus, updatedTask.taskStatus].includes('Cancelled_Attended')
      ) {
        await updateDailySheetForTask(updatedTask);
      }

      // If the task status has just been switched to Completed, refresh daily sheets
      if (updatedTask && updatedTask.taskStatus === 'Completed') {
        if (oldTask.taskStatus !== 'Completed' && updatedTask.truckId && updatedTask.date) {
          const dateStr = new Date(updatedTask.date).toISOString().split('T')[0];
          const assigned = await getAssignedForDayFromRanges(updatedTask.truckId, dateStr);
          const truckRow = await Truck.findById(updatedTask.truckId).select('vanId').lean();
          const vanId = assigned.vanId || truckRow?.vanId;
          if (vanId) {
            const van = await Van.findById(vanId);
            if (van) {
              const { usedSpace, perItem } = await resolveTaskVanLoadDetails(updatedTask);
              if (usedSpace > 0) {
                van.currentCapacity = Number(van.currentCapacity || 0) + usedSpace;
                van.itemsInTruck = Array.isArray(van.itemsInTruck) ? van.itemsInTruck : [];

                for (const entry of perItem) {
                  if (!entry?.item || !Number.isFinite(entry.spaceOfVan) || entry.spaceOfVan <= 0) continue;
                  const idx = van.itemsInTruck.findIndex((x) => x.item === entry.item);
                  if (idx >= 0) {
                    van.itemsInTruck[idx].quantity = Number(van.itemsInTruck[idx].quantity || 0) + Number(entry.quantity || 0);
                    van.itemsInTruck[idx].spaceOfVan = Number(van.itemsInTruck[idx].spaceOfVan || 0) + entry.spaceOfVan;
                  } else {
                    van.itemsInTruck.push({ item: entry.item, quantity: Number(entry.quantity || 0), spaceOfVan: entry.spaceOfVan });
                  }
                }

                await van.save();
              }
            }
          }
        }
        await updateDailySheetForTask(updatedTask);
        // Send Waste Transfer Note only when the completed task is already paid.
        // Otherwise, noon cron will send it once payment becomes Paid.
        if (
          updatedTask.paymentStatus === 'Paid' ||
          (updatedTask.paymentStatus === 'partial_Paid' &&
            updatedTask.paidAmount?.status === 'Paid' &&
            updatedTask.remainingAmount?.status === 'Paid')
        ) {
          await sendWasteTransferNoteEmail(updatedTask._id);
        }
      }

      // Update Google Calendar event if it exists
      if (updatedTask.googleCalendarEventId) {
        try {
          let adminId = null;
          if (req.user && req.user.role && req.user.role.includes('Admin')) {
            adminId = req.user._id;
          } else {
            const admin = await User.findOne({
              role: 'Admin',
              gmailTokens: { $exists: true, $ne: null }
            });
            if (admin) adminId = admin._id;
          }

          if (adminId) {
            await updateCalendarEvent(adminId.toString(), updatedTask, updatedTask.googleCalendarEventId);
            console.log('✅ Calendar event updated for order:', updatedTask.orderNumber);
          }
        } catch (calendarError) {
          if (calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
            calendarError.message?.includes('INVALID_GRANT')) {
            console.error('⚠️ Calendar integration requires re-authentication.');
            console.error('💡 Admin should visit: /api/gmail/auth/google?adminId=' + (adminId || 'ADMIN_ID'));
          } else {
            console.error('❌ Error updating calendar event:', calendarError.message);
          }
        }
      }

      // Create a log of the status change
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: taskId,
          changes: {
            before: { taskStatus: oldTask.taskStatus },
            after: { taskStatus: updatedTask.taskStatus },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      res.status(200).json({
        message: `Task ${taskStatus} successfully`,
        task: updatedTask,
      });
    } catch (error) {
      res.status(error.status || 500).json({
        message: error.status ? error.message : 'Failed to update task status',
        error: error.message,
      });
    }
  },

  updateTask: async (req, res) => {
    try {
      const taskId = req.params.taskId;
      const updates = req.body;
      const { couponCode, removeCoupon } = req.body;
      const wantsRemoveCoupon =
        removeCoupon === true ||
        removeCoupon === 'true' ||
        (couponCode !== undefined && !String(couponCode || '').trim());

      console.log('=== UPDATE TASK START ===');
      console.log('Task ID:', taskId);
      console.log('Request body:', JSON.stringify(req.body, null, 2));

      const oldTask = await Task.findById(taskId);
      if (!oldTask) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Origin is fixed at creation. Unlocking a public order for admin editing
      // sets adminEditingEnabled and must not rewrite createdBy / createdByType.
      delete updates.createdBy;
      delete updates.createdByType;
      // These decide what a driver earns. Only the cancel actions, for admins, can set them.
      delete updates.cancellationFee;
      delete updates.cancelledAt;
      delete updates.cancelledFromTruckId;
      if (Object.prototype.hasOwnProperty.call(updates, 'adminEditingEnabled')) {
        const roleType = req.user?.roleType;
        const userRoles = Array.isArray(req.user?.role) ? req.user.role : [];
        const isAdmin = roleType === 'Admin' || userRoles.includes('Admin');
        if (!isAdmin || oldTask.createdByType !== 'public') {
          delete updates.adminEditingEnabled;
        } else {
          updates.adminEditingEnabled =
            updates.adminEditingEnabled === true || updates.adminEditingEnabled === 'true';
        }
      }

      // Calculate preliminary subtotal for coupon validation (before discounts)
      let preliminarySubtotal = 0;
      const populatedTask = await Task.findById(taskId).populate('items.standardItemId');

      if (populatedTask && populatedTask.items) {
        for (const item of populatedTask.items) {
          let itemPrice = 0;
          let positionFee = 0;
          const quantity = Number(item.quantity) || 1;

          if (item.standardItemId) {
            itemPrice = unitPriceForLine(item, item.standardItemId);
            positionFee = positionFeeForLine(item, item.standardItemId);
            preliminarySubtotal += (itemPrice * quantity) + (positionFee * quantity);
          } else if (item.object && item.price) {
            preliminarySubtotal += Number(item.price) * quantity;
          }
        }
      }

      // Validate coupon code if provided (similar to createTask)
      let coupon = null;
      let couponId = null;
      if (wantsRemoveCoupon) {
        if (oldTask.couponUsageIncremented === true && oldTask.couponId) {
          try {
            const couponDoc = await Coupon.findById(oldTask.couponId);
            if (couponDoc) {
              const usageBefore = couponDoc.usageCount;
              await couponDoc.decrementUsage(oldTask.email || null);
              console.log(
                `✅ Coupon "${oldTask.couponCode}" usage decremented on remove: ${usageBefore} → ${couponDoc.usageCount}`,
              );
            }
          } catch (error) {
            console.error('Error decrementing coupon usage on remove:', error);
          }
        }
        updates.couponCode = null;
        updates.couponId = null;
        updates.couponUsageIncremented = false;
        console.log(`✅ Coupon removed from task ${taskId}`);
      } else if (couponCode !== undefined) {
        if (couponCode) {
          try {
            const couponCodeStr = String(couponCode).trim();
            if (!couponCodeStr) {
              return res.status(400).json({
                message: 'Coupon code cannot be empty',
                error: 'COUPON_INVALID'
              });
            }

            const couponCodeUpper = couponCodeStr.toUpperCase();
            const existingCouponCode = oldTask.couponCode ? String(oldTask.couponCode).trim().toUpperCase() : '';

            // Only validate if it's a NEW/different coupon code (skip validation if same as existing)
            const isDifferentCoupon = couponCodeUpper !== existingCouponCode;

            coupon = await Coupon.findOne({ code: couponCodeUpper });
            if (coupon) {
              // Only validate if it's a different coupon from what's already saved
              if (isDifferentCoupon) {
                // For custom coupons, pass customerEmail and preliminarySubtotal for validation
                const validation = coupon.validateCoupon(oldTask.email || null, preliminarySubtotal);
                if (!validation.valid) {
                  return res.status(400).json({
                    message: `Invalid coupon code: ${validation.message}`,
                    error: 'COUPON_INVALID'
                  });
                }
                const discountInfo = validation.discountType === 'percentage'
                  ? `${validation.discountValue}% discount`
                  : `£${validation.discountValue.toFixed(2)} discount`;
                console.log(`✅ New coupon "${couponCodeUpper}" validated for update: ${discountInfo}`);
              } else {
                console.log(`ℹ️ Coupon "${couponCodeUpper}" unchanged - skipping validation (already exists on task)`);
              }
              couponId = coupon._id;
              updates.couponCode = couponCodeUpper;
              updates.couponId = couponId;
            } else {
              return res.status(400).json({
                message: 'Coupon code not found',
                error: 'COUPON_NOT_FOUND'
              });
            }
          } catch (error) {
            console.error('Error validating coupon:', error);
            return res.status(500).json({
              message: 'Error validating coupon code',
              error: error.message
            });
          }
        }
      }

      console.log('=== PHOTO HANDLING ===');
      // Handle clientObjectPhotos updates and deletions
      try {
        // Collect deleted media from various possible encodings
        let deletedMedia = [];
        if (Array.isArray(updates.deletedMedia)) {
          deletedMedia = updates.deletedMedia.filter(Boolean);
        } else if (typeof updates.deletedMedia === 'string') {
          try {
            const parsedDel = JSON.parse(updates.deletedMedia);
            if (Array.isArray(parsedDel)) deletedMedia = parsedDel.filter(Boolean);
            else if (parsedDel) deletedMedia = [parsedDel];
          } catch (_) {
            deletedMedia = [updates.deletedMedia];
          }
        } else if (updates && typeof updates === 'object') {
          // Handle deletedMedia[0], deletedMedia[1], ... style
          const dmKeys = Object.keys(updates).filter((k) => k.startsWith('deletedMedia['));
          if (dmKeys.length > 0) {
            // Sort by index inside brackets to be deterministic
            dmKeys.sort((a, b) => {
              const ai = Number(a.match(/deletedMedia\[(\d+)\]/)?.[1] || 0);
              const bi = Number(b.match(/deletedMedia\[(\d+)\]/)?.[1] || 0);
              return ai - bi;
            });
            deletedMedia = dmKeys.map((k) => updates[k]).filter(Boolean);
            // Clean these helper keys from updates
            dmKeys.forEach((k) => delete updates[k]);
          }
        }

        // Determine base set of photos
        let basePhotos = [];
        if (
          updates.cloneClientObjectPhotos &&
          Array.isArray(updates.cloneClientObjectPhotos)
        ) {
          basePhotos = updates.cloneClientObjectPhotos.filter(Boolean);
        } else if (oldTask && Array.isArray(oldTask.clientObjectPhotos)) {
          basePhotos = oldTask.clientObjectPhotos.slice();
        }

        // Remove deleted URLs from base
        if (deletedMedia.length > 0 && basePhotos.length > 0) {
          const toDeleteSet = new Set(deletedMedia);
          basePhotos = basePhotos.filter((url) => !toDeleteSet.has(url));
        }

        // Add newly uploaded files
        if (req.files && Array.isArray(req.files) && req.files.length > 0) {
          const uploaded = req.files.map((file) => file.path).filter(Boolean);
          basePhotos = basePhotos.concat(uploaded);
        }

        // Merge any photos provided in body
        if (typeof updates.clientObjectPhotos === 'string') {
          try {
            const parsed = JSON.parse(updates.clientObjectPhotos);
            if (Array.isArray(parsed)) {
              basePhotos = basePhotos.concat(parsed.filter(Boolean));
            } else if (parsed) {
              basePhotos = basePhotos.concat([parsed]);
            }
          } catch (_) {
            basePhotos = basePhotos.concat([updates.clientObjectPhotos]);
          }
        } else if (Array.isArray(updates.clientObjectPhotos)) {
          basePhotos = basePhotos.concat(updates.clientObjectPhotos.filter(Boolean));
        }

        // De-duplicate and finalize
        let nextPhotos = Array.from(new Set(basePhotos.filter(Boolean)));

        if (nextPhotos.length > 0) {
          updates.clientObjectPhotos = nextPhotos;
        } else {
          // Allow clearing all photos if nothing remains and deletions were requested
          if (deletedMedia.length > 0 || updates.clientObjectPhotos === '[]') {
            updates.clientObjectPhotos = [];
          } else {
            delete updates.clientObjectPhotos;
          }
        }

        // Attempt to delete removed Cloudinary assets
        if (deletedMedia.length > 0) {
          const parseCloudinaryInfo = (url) => {
            try {
              const u = new URL(url);
              if (!u.hostname.includes('res.cloudinary.com')) return null;
              const path = decodeURIComponent(u.pathname);
              const parts = path.split('/').filter(Boolean);
              const resourceType = parts[1];
              const uploadIndex = parts.indexOf('upload');
              if (uploadIndex === -1) return null;
              const rest = parts.slice(uploadIndex + 1);
              const withoutVersion = rest[0] && rest[0].startsWith('v') ? rest.slice(1) : rest;
              if (withoutVersion.length === 0) return null;
              const filePath = withoutVersion.join('/');
              const publicId = filePath.replace(/\.[^/.]+$/, '');
              return { resourceType: resourceType === 'video' ? 'video' : 'image', publicId };
            } catch (_) {
              return null;
            }
          };

          const deletions = deletedMedia
            .map((url) => parseCloudinaryInfo(url))
            .filter(Boolean)
            .map(({ resourceType, publicId }) =>
              cloudinary.uploader
                .destroy(publicId, { resource_type: resourceType })
                .catch((err) =>
                  console.warn('Cloudinary deletion failed for', publicId, err?.message || err),
                ),
            );

          if (deletions.length > 0) {
            await Promise.allSettled(deletions);
          }
        }
      } catch (e) {
        console.error('Error processing clientObjectPhotos/deletedMedia during update:', e);
      }

      // Do not persist helper fields
      delete updates.cloneClientObjectPhotos;
      delete updates.deletedMedia;

      console.log('=== ITEMS PROCESSING ===');
      // Check if we need to process items (either from updates.items or updates.objects)
      const hasItemsUpdate = updates.items !== undefined;
      const hasObjectsUpdate = updates.objects && Array.isArray(updates.objects) && updates.objects.length > 0;

      if (hasItemsUpdate || hasObjectsUpdate) {
        // Initialize items array
        if (updates.items === undefined) {
          // If items are not being updated but objects are, we need to handle this carefully
          // If objects are provided, we want to REPLACE existing custom items, not append
          if (hasObjectsUpdate) {
            // Start with existing standard items (items with standardItemId), exclude custom items
            updates.items = oldTask.items
              ? oldTask.items
                .map(item => item.toObject ? item.toObject() : item)
                .filter(item => item.standardItemId && mongoose.Types.ObjectId.isValid(item.standardItemId))
              : [];
            console.log('Preserved existing standard items, will replace custom items:', JSON.stringify(updates.items, null, 2));
          } else {
            // If no objects update, preserve all existing items
            updates.items = oldTask.items ? oldTask.items.map(item => item.toObject ? item.toObject() : item) : [];
            console.log('No items in update, preserving existing items:', JSON.stringify(updates.items, null, 2));
          }
        } else {
          console.log('Original items from request:', JSON.stringify(updates.items, null, 2));
        }

        // Clean and filter items
        updates.items = updates.items
          .map((item) => {
            console.log('Processing item:', JSON.stringify(item, null, 2));
            // Convert empty string standardItemId to null
            if (item.standardItemId === '') {
              item.standardItemId = null;
            }
            return item;
          })
          .filter((item) => {
            // Keep items that have either:
            // 1. A valid standardItemId, or
            // 2. A non-empty object attribute (for custom items)
            const isValid = (
              (item.standardItemId &&
                typeof item.standardItemId === 'string' &&
                item.standardItemId.trim() !== '' &&
                mongoose.Types.ObjectId.isValid(item.standardItemId)) ||
              (item.object && item.object.trim() !== '')
            );
            console.log('Item validation result:', isValid, 'for item:', item);
            return isValid;
          });

        console.log('Filtered items:', JSON.stringify(updates.items, null, 2));

        // Handle objects array (custom items) if present
        if (updates.objects && Array.isArray(updates.objects)) {
          console.log('Processing objects array:', JSON.stringify(updates.objects, null, 2));

          // Filter out empty/invalid objects
          const validObjects = updates.objects.filter((obj) => {
            return obj && obj.object && typeof obj.object === 'string' && obj.object.trim() !== '';
          });

          if (validObjects.length > 0) {
            const VAN_LOAD_OPTIONS = ['Mini Load', '1/4 Load', '1/2 Load', '3/4 Load', 'Full Load / Large Load'];
            const customItems = [];
            for (const obj of validObjects) {
              console.log('Processing custom object:', JSON.stringify(obj, null, 2));
              const vanLoadOption = VAN_LOAD_OPTIONS.includes(obj.vanLoadOption) ? obj.vanLoadOption : undefined;
              let timespentOutside = obj.timespentOutside !== undefined ? Number(obj.timespentOutside) : undefined;
              let timespentInside = obj.timespentInside !== undefined ? Number(obj.timespentInside) : undefined;
              let timespentInsdiewithDis = obj.timespentInsdiewithDis !== undefined ? Number(obj.timespentInsdiewithDis) : undefined;
              let Objectsposition = obj.Objectsposition || 'Outside';
              if (vanLoadOption) {
                const loadStandardItem = await StandardItem.findOne({ itemName: vanLoadOption });
                if (loadStandardItem) {
                  timespentOutside = loadStandardItem.timespentOutside;
                  timespentInside = loadStandardItem.timespentInside;
                  timespentInsdiewithDis = loadStandardItem.timespentInsdiewithDis;
                  Objectsposition = obj.Objectsposition || loadStandardItem.Objectsposition || 'Outside';
                }
              }
              const customItem = {
                standardItemId: null,
                object: obj.object,
                Objectsposition,
                quantity: Number(obj.quantity) || 1,
                customPrice: obj.customPrice !== undefined ? Number(obj.customPrice) : undefined,
                price: Number(obj.price) || 0,
                ewcCode: obj.ewcCode || null,
                spaceOfVan: obj.spaceOfVan !== undefined ? Number(obj.spaceOfVan) : undefined,
                timespentOutside,
                timespentInside,
                timespentInsdiewithDis,
                vanLoadOption: vanLoadOption || undefined,
              };
              console.log('Converted custom item:', JSON.stringify(customItem, null, 2));
              customItems.push(customItem);
            }

            // IMPORTANT: Remove existing custom items (items without standardItemId) before merging
            // This ensures we REPLACE custom items, not append to them
            const standardItems = updates.items.filter(item =>
              item.standardItemId && mongoose.Types.ObjectId.isValid(item.standardItemId)
            );

            // Merge standard items with new custom items
            updates.items = [...standardItems, ...customItems];
            console.log('Replaced custom items, merged with standard items:', JSON.stringify(updates.items, null, 2));
          } else {
            // If objects array is empty, remove all custom items (keep only standard items)
            updates.items = updates.items.filter(item =>
              item.standardItemId && mongoose.Types.ObjectId.isValid(item.standardItemId)
            );
            console.log('Objects array is empty, removed all custom items:', JSON.stringify(updates.items, null, 2));
          }
        }

        // Clean up helper field - objects array is merged into items, so remove it
        delete updates.objects;

        try {
          await applyLinePricesForUpdate(
            updates.items,
            oldTask.items,
            (standardItemId) => StandardItem.findById(standardItemId),
          );
        } catch (priceError) {
          return res.status(400).json({
            message: priceError.message || 'Failed to resolve item prices',
            error: 'STANDARD_ITEM_NOT_FOUND',
          });
        }

        console.log('Final items to save:', JSON.stringify(updates.items, null, 2));

        // Calculate and save van space % from items (same logic as createTask)
        const taskVanSpacePercent = await calculateTaskVanSpacePercent(updates.items);

        // Save the new items first
        await Task.findByIdAndUpdate(taskId, {
          $set: { items: updates.items, spaceOfVan: taskVanSpacePercent },
        });

        // Re-fetch the task with populated items
        const populatedTask = await Task.findById(taskId).populate('items.standardItemId');
        console.log('Populated task items:', JSON.stringify(populatedTask.items, null, 2));

        let subtotal = 0;
        const effectiveHasDiscount = updates.hasDiscount !== undefined
          ? (updates.hasDiscount === true || updates.hasDiscount === 'true')
          : populatedTask.hasDiscount;
        const effectiveDiscountType = updates.discountType !== undefined
          ? updates.discountType
          : populatedTask.discountType;
        const effectiveCustomDiscountPercent = updates.customDiscountPercent !== undefined
          ? Number(updates.customDiscountPercent)
          : Number(populatedTask.customDiscountPercent || 0);
        const effectiveCreatedByType = populatedTask.createdByType;
        const effectiveAdminEditingEnabled = updates.adminEditingEnabled !== undefined
          ? (updates.adminEditingEnabled === true || updates.adminEditingEnabled === 'true')
          : populatedTask.adminEditingEnabled === true;
        const pricingSource = {
          createdByType: effectiveCreatedByType,
          adminEditingEnabled: effectiveAdminEditingEnabled,
        };
        const effectiveAvailable = updates.available !== undefined
          ? updates.available
          : populatedTask.available;
        const effectiveApplyMinFee = updates.applyMinFee !== undefined
          ? (updates.applyMinFee === true || updates.applyMinFee === 'true')
          : populatedTask.applyMinFee === true;
        const effectiveApplySundayFee = updates.applySundayFee !== undefined
          ? (updates.applySundayFee === true || updates.applySundayFee === 'true')
          : populatedTask.applySundayFee === true;
        const effectiveTaskDate = updates.date ? new Date(updates.date) : new Date(populatedTask.date);

        console.log('=== PRICE CALCULATION ===');
        console.log('Task hasDiscount (effective):', effectiveHasDiscount);
        console.log('Task discountType (effective):', effectiveDiscountType);
        console.log('Task customDiscountPercent (effective):', effectiveCustomDiscountPercent);

        // Calculate subtotal with discount handling
        for (const item of populatedTask.items) {
          console.log('\n--- Processing Item ---');
          console.log('Item:', JSON.stringify(item, null, 2));

          let itemPrice = 0;
          let positionFee = 0;
          const isCustomItem = !item.standardItemId;

          console.log('Is custom item:', isCustomItem);
          console.log('Item customPrice:', item.customPrice, 'Type:', typeof item.customPrice);

          if (item.standardItemId) {
            itemPrice = unitPriceForLine(item, item.standardItemId);
            positionFee = positionFeeForLine(item, item.standardItemId);
            console.log('Standard item base price:', itemPrice);
            console.log('Position fee:', positionFee);
          } else if (item.price) {
            // Custom items use their own price
            itemPrice = Number(item.price);
            console.log('Custom item price:', itemPrice);
          }

          const quantity = Number(item.quantity) || 1;
          console.log('Quantity:', quantity);

          // Calculate total: (itemPrice * quantity) + (positionFee * quantity)
          let finalItemTotal;

          if (item.standardItemId) {
            // For standard items: (itemPrice * quantity) + (positionFee * quantity)
            finalItemTotal = (itemPrice * quantity) + (positionFee * quantity);
          } else {
            // For custom items: itemPrice * quantity (no position fee)
            finalItemTotal = itemPrice * quantity;
          }

          console.log('Initial finalItemTotal:', finalItemTotal);

          // Handle item-specific discount if discountType is "perItem"
          const discountCondition = (
            effectiveHasDiscount &&
            effectiveDiscountType === 'perItem' &&
            item.customPrice !== undefined &&
            item.customPrice !== null
          );

          console.log('Discount condition check:');
          console.log('- hasDiscount:', effectiveHasDiscount);
          console.log('- discountType === "perItem":', effectiveDiscountType === 'perItem');
          console.log('- customPrice !== undefined:', item.customPrice !== undefined);
          console.log('- customPrice !== null:', item.customPrice !== null);
          console.log('- Final discount condition:', discountCondition);

          if (discountCondition) {
            let customPrice = Number(item.customPrice);
            console.log('Applying custom price discount:', customPrice);

            if (item.standardItemId) {
              // For standard items with discount: (customPrice * quantity) + (positionFee * quantity)
              finalItemTotal = (customPrice * quantity) + (positionFee * quantity);
              console.log('Standard item with discount formula:', `(${customPrice} × ${quantity}) + (${positionFee} × ${quantity}) = ${finalItemTotal}`);
            } else {
              // For custom items with discount: customPrice * quantity
              finalItemTotal = customPrice * quantity;
              console.log('Custom item with discount formula:', `${customPrice} × ${quantity} = ${finalItemTotal}`);
            }
          }

          console.log('Final item total:', finalItemTotal);
          subtotal += finalItemTotal;
          console.log('Running subtotal:', subtotal);
        }

        // Store original subtotal before any discounts for minimumOrderAmount validation
        const originalSubtotalBeforeDiscounts = subtotal;

        // Handle percentage discount if discountType is "percentage"
        if (
          effectiveHasDiscount &&
          effectiveDiscountType === 'percentage' &&
          effectiveCustomDiscountPercent > 0
        ) {
          const percentageDiscount = (subtotal * effectiveCustomDiscountPercent) / 100;
          subtotal -= percentageDiscount;
          console.log('Applied percentage discount:', percentageDiscount, 'New subtotal:', subtotal);
        }

        // Apply coupon discount (AFTER percentage discount, BEFORE VAT)
        let couponDiscount = 0;
        // Use new coupon if provided, otherwise use existing coupon from task when recalculating
        // This ensures existing coupons are preserved when recalculating due to item updates
        const couponCodeToUse = updates.couponCode !== undefined
          ? (updates.couponCode || null) // Allow clearing coupon with empty string/null
          : populatedTask.couponCode; // Preserve existing coupon when recalculating

        // Determine if this is a new coupon (needs validation) or existing coupon (skip validation)
        // Skip validation if:
        // 1. No couponCode provided in update (undefined), OR
        // 2. The couponCode matches what's already saved in the database
        // Only validate if a new/different coupon code is being provided
        const isNewCoupon = updates.couponCode !== undefined &&
          String(updates.couponCode || '').trim().toUpperCase() !== String(populatedTask.couponCode || '').trim().toUpperCase();
        console.log('isNewCoupon:', isNewCoupon);
        console.log('String(updates.couponCode || "").trim().toUpperCase():', String(updates.couponCode || "").trim().toUpperCase());
        console.log('String(populatedTask.couponCode || "").trim().toUpperCase():', String(populatedTask.couponCode || "").trim().toUpperCase());
        console.log('=== COUPON APPLICATION DEBUG (updateTask) ===');
        console.log('updates.couponCode:', updates.couponCode);
        console.log('populatedTask.couponCode:', populatedTask.couponCode);
        console.log('couponCodeToUse:', couponCodeToUse);
        console.log('isNewCoupon:', isNewCoupon);
        console.log('coupon variable (from validation):', coupon ? coupon.code : 'null');

        if (couponCodeToUse) {
          try {
            const couponCodeStr = String(couponCodeToUse).trim().toUpperCase();
            console.log('Looking up coupon with code:', couponCodeStr);

            // Use already validated coupon from earlier if available, otherwise fetch it
            let couponToApply = coupon;
            if (!couponToApply) {
              console.log('Coupon not validated earlier, fetching from database...');
              couponToApply = await Coupon.findOne({ code: couponCodeStr });
              console.log('Coupon found from DB:', couponToApply ? 'Yes' : 'No');
            } else {
              console.log('Using already validated coupon from top section');
            }

            if (couponToApply) {
              const alreadyOnThisTask =
                String(populatedTask.couponCode || '').trim().toUpperCase() === couponCodeStr;
              const fields = getCouponDiscountFields(couponToApply);

              if (isNewCoupon && !alreadyOnThisTask) {
                const validation = couponToApply.validateCoupon(
                  populatedTask.email || null,
                  originalSubtotalBeforeDiscounts,
                );
                if (!validation.valid) {
                  return res.status(400).json({
                    message: `Invalid coupon code: ${validation.message}`,
                    error: 'COUPON_INVALID',
                  });
                }
                const applied = applyCouponFieldsToSubtotal(subtotal, {
                  discountType: validation.discountType,
                  discountValue: validation.discountValue,
                });
                couponDiscount = applied.couponDiscount;
                subtotal = applied.subtotal;
                console.log(`✅ New coupon applied in updateTask: ${validation.discountType} ${validation.discountValue}`);
              } else if (fields && fields.discountValue > 0) {
                const applied = applyCouponFieldsToSubtotal(subtotal, fields);
                couponDiscount = applied.couponDiscount;
                subtotal = applied.subtotal;
                console.log(
                  `✅ Existing coupon "${couponCodeStr}" kept on update (skipped re-validation)`,
                );
              } else {
                console.log(`⚠️ Coupon "${couponCodeStr}" has no discount value`);
              }
            } else {
              console.error(`❌ Coupon "${couponCodeStr}" not found in database!`);
              console.error('❌ Discount NOT applied - coupon lookup failed');
            }
          } catch (error) {
            console.error('❌ Error applying coupon in updateTask:', error);
            console.error('Error details:', error.message, error.stack);
          }
        } else {
          console.log('No coupon code to use (neither in update nor in existing task)');
        }

        // Apply minimum fee if needed (before Sunday fee / VAT)
        const enforceMinimumPrice = !usesAdminPricing(pricingSource) || effectiveApplyMinFee === true;
        if (enforceMinimumPrice && subtotal < 37.5) {
          subtotal = 37.5;
          console.log('Applied minimum price adjustment in updateTask');
        }

        // Apply Sunday fee before VAT: +£50 on Sundays
        // - Public orders: always apply on Sunday
        // - Admin orders: apply only when applySundayFee is true
        let sundayFee = 0;
        const taskDateForUpdate = effectiveTaskDate;
        if (!isNaN(taskDateForUpdate.getTime())) {
          const isSunday = taskDateForUpdate.getDay && taskDateForUpdate.getDay() === 0;
          if (isSunday && (usesPublicAutomaticPricing(pricingSource) || effectiveApplySundayFee)) {
            sundayFee = 50;
            subtotal += sundayFee;
          }
        }

        // Add VAT (after discounts / minimum fee / sunday fee)
        let vat = subtotal * 0.2;
        let totalPrice = subtotal + vat;

        console.log('Final subtotal:', subtotal);
        console.log('VAT:', vat);
        console.log('Sunday fee:', sundayFee);
        console.log('Calculated totalPrice with VAT:', totalPrice);

        updates.totalPrice = totalPrice;
      }

      console.log('=== CUSTOM PRICE SANITIZATION ===');
      // Before saving or updating a task, sanitize customPrice for all items
      if (updates.items) {
        console.log('Items before sanitization:', JSON.stringify(updates.items, null, 2));

        updates.items = updates.items.map((item) => {
          console.log('Sanitizing item:', JSON.stringify(item, null, 2));

          if (
            item.customPrice === '' ||
            item.customPrice === null ||
            item.customPrice === undefined ||
            item.customPrice === 'undefined' ||
            typeof item.customPrice === 'undefined'
          ) {
            console.log('Deleting customPrice for item:', item);
            delete item.customPrice;
          } else {
            // Convert to number, but preserve 0 as a valid value
            const numValue = Number(item.customPrice);
            if (!isNaN(numValue)) {
              item.customPrice = numValue;
              console.log('Set customPrice to:', numValue);
            } else {
              console.log('Deleting customPrice (NaN):', item.customPrice);
              delete item.customPrice;
            }
          }
          return item;
        });

        console.log('Items after sanitization:', JSON.stringify(updates.items, null, 2));
      }

      // Recalc taskDuration and spaceOfVan from updated items when provided, otherwise from existing task items
      const itemsToUse = updates.items && updates.items.length > 0 ? updates.items : (oldTask.items || []);
      if (itemsToUse.length > 0) {
        const plainItems = itemsToUse.map((item) => (item.toObject ? item.toObject() : item));
        updates.taskDuration = await calculateTaskDuration(plainItems);
        updates.spaceOfVan = await calculateTaskVanSpacePercent(plainItems);
      }

      // Sanitize ObjectId fields: empty string cannot be cast to ObjectId
      if (updates.cashReceivedBy === '' || (typeof updates.cashReceivedBy === 'string' && !updates.cashReceivedBy.trim())) {
        updates.cashReceivedBy = null;
      }

      // Intake channel is assigned automatically. Ignore any value sent by the dashboard.
      delete updates.subsource;

      if (Object.prototype.hasOwnProperty.call(updates, 'priority')) {
        const rawPriority = updates.priority;
        if (rawPriority === '' || rawPriority === null) {
          delete updates.priority;
        } else {
          const pNorm = normalizeTaskPriority(rawPriority);
          if (pNorm === null) {
            return res.status(400).json({
              message: 'Invalid priority. Allowed values: low, high, critical.',
              error: 'INVALID_PRIORITY',
            });
          }
          updates.priority = pNorm;
        }
      }

      // Accept requiredUnitCount / required_unit_count / requiredUnits like priority input
      const hasRequiredUnitCount =
        Object.prototype.hasOwnProperty.call(updates, 'requiredUnitCount') ||
        Object.prototype.hasOwnProperty.call(updates, 'required_unit_count') ||
        Object.prototype.hasOwnProperty.call(updates, 'requiredUnits');
      if (hasRequiredUnitCount) {
        const rawUnits = pickRequiredUnitCountFromBody(updates);
        delete updates.required_unit_count;
        delete updates.requiredUnits;
        if (rawUnits === '' || rawUnits === null) {
          delete updates.requiredUnitCount;
        } else {
          const unitsNorm = normalizeRequiredUnitCount(rawUnits);
          if (unitsNorm === null || unitsNorm === undefined) {
            return res.status(400).json({
              message: `Invalid requiredUnitCount. Allowed: integer from 1 to ${REQUIRED_UNIT_COUNT_MAX}.`,
              error: 'INVALID_REQUIRED_UNIT_COUNT',
            });
          }
          updates.requiredUnitCount = unitsNorm;
        }
      }

      if (Object.prototype.hasOwnProperty.call(updates, 'redflag')) {
        const v = updates.redflag;
        if (v === '' || v === null || v === undefined) {
          updates.redflag = false;
          updates.redflagNote = null;
          updates.redflagBy = null;
          updates.redflagAt = null;
        } else {
          const redflagOn = v === true || v === 'true';
          updates.redflag = redflagOn;
          if (redflagOn) {
            if (updates.redflagNote != null) {
              updates.redflagNote = String(updates.redflagNote).trim();
            }
            updates.redflagBy = req.user?._id ?? updates.redflagBy;
            updates.redflagAt = new Date();
          } else {
            updates.redflagNote = null;
            updates.redflagBy = null;
            updates.redflagAt = null;
          }
        }
      }

      delete updates.blockedCustomer;
      delete updates.blockedMatchOn;
      delete updates.blockedReason;
      delete updates.blockedCustomerId;

      const identityFields = ['email', 'phoneNumber', 'phoneNumber2', 'collectionAddress', 'postcode'];
      const identityChanged = identityFields.some((field) =>
        Object.prototype.hasOwnProperty.call(updates, field),
      );
      let notifyBlocked = false;
      if (identityChanged) {
        const nextIdentity = {
          email: updates.email !== undefined ? updates.email : oldTask.email,
          phoneNumber: updates.phoneNumber !== undefined ? updates.phoneNumber : oldTask.phoneNumber,
          phoneNumber2: updates.phoneNumber2 !== undefined ? updates.phoneNumber2 : oldTask.phoneNumber2,
          collectionAddress:
            updates.collectionAddress !== undefined ? updates.collectionAddress : oldTask.collectionAddress,
          postcode: updates.postcode !== undefined ? updates.postcode : oldTask.postcode,
        };
        const blockedMatch = await findActiveBlock(nextIdentity);
        applyBlockedMatch(updates, blockedMatch);
        const sameBlock = Boolean(
          blockedMatch &&
          oldTask.blockedCustomer === true &&
          String(oldTask.blockedCustomerId || '') === String(blockedMatch.block._id),
        );
        notifyBlocked = Boolean(blockedMatch) && !sameBlock;
      }

      console.log('=== FINAL UPDATE ===');
      console.log('Updates to apply:', JSON.stringify(updates, null, 2));

      // Update the task
      const updatedTask = await Task.findByIdAndUpdate(
        taskId,
        { $set: updates },
        { new: true },
      );

      if (identityChanged && updatedTask) {
        await recordBlockedOrder(updatedTask._id, updatedTask.blockedCustomerId);
      }

      if (notifyBlocked && updatedTask) {
        try {
          await notifyAdminsBlockedCustomer(updatedTask);
        } catch (notificationError) {
          console.error('Error sending blocked-customer notification:', notificationError);
        }
      }

      // If payment was manually marked as paid (cash/BankTransfer/admin), increment coupon usage once.
      // Online payments already do this in their confirmation/webhook handlers, guarded by couponUsageIncremented.
      try {
        const wasPaidBefore =
          String(oldTask.paymentStatus || '').toLowerCase() === 'paid' ||
          String(oldTask.paidAmount?.status || '').toLowerCase() === 'paid' ||
          String(oldTask.remainingAmount?.status || '').toLowerCase() === 'paid';

        const isPaidNow =
          String(updatedTask.paymentStatus || '').toLowerCase() === 'paid' ||
          String(updatedTask.paidAmount?.status || '').toLowerCase() === 'paid' ||
          String(updatedTask.remainingAmount?.status || '').toLowerCase() === 'paid';

        const becamePaid = !wasPaidBefore && isPaidNow;

        if (
          becamePaid &&
          updatedTask.couponId &&
          updatedTask.couponCode &&
          updatedTask.couponUsageIncremented !== true
        ) {
          const couponDoc = await Coupon.findById(updatedTask.couponId);
          if (couponDoc) {
            const usageBefore = couponDoc.usageCount;
            await couponDoc.incrementUsage(updatedTask.email || null);
            updatedTask.couponUsageIncremented = true;
            await updatedTask.save();
            console.log(
              `✅ Coupon "${updatedTask.couponCode}" usage incremented on updateTask (manual paid): ${usageBefore} → ${couponDoc.usageCount}`,
            );
          }
        }
      } catch (err) {
        console.error('Error incrementing coupon usage on updateTask (manual paid):', err);
        // Do not fail update if coupon increment fails
      }

      // Recalculate payroll totalCash whenever task cash or "received by" is set or updated
      try {
        const cashFieldsUpdated = 'cashReceived' in updates || 'cashReceivedBy' in updates;
        if (cashFieldsUpdated) {
          const newUserId = updatedTask.cashReceivedBy ? String(updatedTask.cashReceivedBy) : null;
          const oldUserId = oldTask.cashReceivedBy ? String(oldTask.cashReceivedBy) : null;
          // Recalc for current assignee (so their payroll reflects latest sum for that date)
          if (newUserId) {
            await payrollCtrl.recalculatePayrollTotalCash(updatedTask.date, updatedTask.cashReceivedBy);
          }
          // Recalc for previous assignee if different person or date (so their payroll drops)
          if (oldUserId && (oldUserId !== newUserId || (oldTask.date && updatedTask.date && oldTask.date.getTime() !== updatedTask.date.getTime()))) {
            await payrollCtrl.recalculatePayrollTotalCash(oldTask.date, oldTask.cashReceivedBy);
          }
        }
      } catch (err) {
        console.error('Error recalculating payroll totalCash on updateTask:', err);
      }

      // Recalculate DailySheet totalCash for any sheet that contains this task
      try {
        if ('cashReceived' in updates || 'paymentMethod' in updates) {
          await dailySheetController.recalculateDailySheetTotalCashForTask(updatedTask._id);
        }
      } catch (err) {
        console.error('Error recalculating DailySheet totalCash on updateTask:', err);
      }

      try {
        const paymentStatusChanged =
          Object.prototype.hasOwnProperty.call(updates, 'paymentStatus') ||
          String(oldTask.paymentStatus || '') !== String(updatedTask.paymentStatus || '');
        if (updatedTask.email && paymentStatusChanged) {
          await syncRepeatCustomerForEmail(updatedTask.email);
        }
      } catch (err) {
        console.error('[RepeatCustomer] Error syncing repeatCustomer on updateTask:', err);
      }

      await syncCancelledVanAssignment(updatedTask);

      console.log('Updated task:', JSON.stringify(updatedTask, null, 2));

      // Update Google Calendar event if it exists and relevant fields changed
      // if (updatedTask.googleCalendarEventId && (
      //   updates.date || updates.available || updates.taskStatus ||
      //   updates.firstName || updates.lastName || updates.location ||
      //   updates.items || updates.totalPrice
      // )) {
      //   try {
      //     let adminId = null;
      //     if (req.user && req.user.role && req.user.role.includes('Admin')) {
      //       adminId = req.user._id;
      //     } else {
      //       const admin = await User.findOne({
      //         role: 'Admin',
      //         gmailTokens: { $exists: true, $ne: null }
      //       });
      //       if (admin) adminId = admin._id;
      //     }

      //     if (adminId) {
      //       await updateCalendarEvent(adminId.toString(), updatedTask, updatedTask.googleCalendarEventId);
      //       console.log('✅ Calendar event updated for order:', updatedTask.orderNumber);
      //     }
      //   } catch (calendarError) {
      //     if (calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
      //       calendarError.message?.includes('INVALID_GRANT')) {
      //       console.error('⚠️ Calendar integration requires re-authentication.');
      //       console.error('💡 Admin should visit: /api/gmail/auth/google?adminId=' + (adminId || 'ADMIN_ID'));
      //     } else {
      //       console.error('❌ Error updating calendar event:', calendarError.message);
      //     }
      //   }
      // }

      // Create a log of the changes
      await loggingService.createLog({
        userId: req.user._id,
        username: req.user.username,
        action: 'UPDATE',
        entityType: 'TASK',
        entityId: taskId,
        changes: {
          before: oldTask.toObject(),
          after: updatedTask.toObject(),
        },
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
      });

      console.log('=== UPDATE TASK COMPLETE ===');
      res.status(200).json({
        message: 'Task updated successfully',
        task: updatedTask,
      });

      const labelingService = require('../services/labelingService');
      labelingService.enqueueTaskImages(updatedTask).catch((enqueueError) => {
        console.error('Failed to enqueue labeling jobs for order:', enqueueError);
      });
    } catch (error) {
      console.error('=== UPDATE TASK ERROR ===');
      console.error('Error:', error);
      res.status(500).json({
        message: 'Failed to update task',
        error: error.message,
      });
    }
  },
  //this api used by driver to mark the task as started or finished
  updateTaskStatus: async (req, res) => {
    const { taskId } = req.params;
    const { action } = req.body;

    try {
      const task = await Task.findById(taskId);

      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // The crew attended and the office cancelled the job: the cancellation wins over start and finish
      if (task.taskStatus === 'Cancelled_Attended') {
        return res.status(400).json({
          message: 'This job was cancelled by the office',
        });
      }

      const now = new Date();

      if (action === 'mark_start') {
        const oldStatus = task.taskStatus;
        task.startDate = now;
        task.taskStatus = 'Processing';
        await task.save();

        // Create a log of the status change
        if (req.user) {
          await loggingService.createLog({
            userId: req.user._id,
            username: req.user.username,
            action: 'UPDATE',
            entityType: 'TASK',
            entityId: taskId,
            changes: {
              before: { taskStatus: oldStatus, startDate: task.startDate },
              after: { taskStatus: task.taskStatus, startDate: now },
            },
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
          });
        }

        // Update Google Calendar event if it exists
        if (task.googleCalendarEventId) {
          try {
            let adminId = null;
            if (req.user && req.user.role && req.user.role.includes('Admin')) {
              adminId = req.user._id;
            } else {
              const admin = await User.findOne({
                role: 'Admin',
                gmailTokens: { $exists: true, $ne: null }
              });
              if (admin) adminId = admin._id;
            }

            if (adminId) {
              await updateCalendarEvent(adminId.toString(), task, task.googleCalendarEventId);
              console.log('✅ Calendar event updated for order:', task.orderNumber);
            }
          } catch (calendarError) {
            if (calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
              calendarError.message?.includes('INVALID_GRANT')) {
              console.error('⚠️ Calendar integration requires re-authentication.');
              console.error('💡 Admin should visit: /api/gmail/auth/google?adminId=' + (adminId || 'ADMIN_ID'));
            } else {
              console.error('❌ Error updating calendar event:', calendarError.message);
            }
          }
        }

        // Notify all admins that the task has been started (New -> Processing)
        try {
          const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
          const orderNumber = task.orderNumber || task._id;
          const notificationMessage = `Driver ${req.user?.username} has started the task order number #${orderNumber} `;

          for (const admin of adminUsers) {
            if (admin._id) {
              await emitNotificationToUser(
                admin._id.toString(),
                'Orders',
                notificationMessage,
                req.user?.username || null,
              );
            }
          }

        } catch (notificationError) {
          console.error('Error sending start notification to admins:', notificationError);
          // Do not fail the request if notification sending fails
        }

        emitRefresh({
          resource: 'tasks',
          action: 'updated',
          truckId: task.truckId?.toString?.() ?? task.truckId ?? null,
          date: task.date ? task.date.toISOString().split('T')[0] : null,
          meta: {
            taskId: task._id.toString(),
            taskStatus: task.taskStatus,
            statusAction: 'mark_start',
          },
        });

        return res.status(200).json({
          message: 'Task marked as started successfully',
          task,
        });
      }

      if (action === 'mark_finish') {
        const oldStatus = task.taskStatus;
        task.taskStatus = 'Completed';

        if (!task.startDate) {
          return res.status(400).json({
            message: "Task hasn't been started yet",
          });
        }

        if (
          !task.initialConditionPhotos ||
          task.initialConditionPhotos.length === 0
        ) {
          return res.status(400).json({
            message: 'Initial condition photos are required',
          });
        }

        if (
          !task.finalConditionPhotos ||
          task.finalConditionPhotos.length === 0
        ) {
          return res.status(400).json({
            message: 'Final condition photos are required',
          });
        }

        task.finishDate = now;
        console.log("task.finishDate", task.finishDate)
        const timeElapsed = (now - task.startDate) / 1000;
        console.log("timeElapsed", timeElapsed)
        task.timeSpent = timeElapsed;
        await task.save();

        // Send Waste Transfer Note only when the completed task is already paid.
        // Otherwise, noon cron will send it once payment becomes Paid.
        if (
          task.paymentStatus === 'Paid' ||
          (task.paymentStatus === 'partial_Paid' &&
            task.paidAmount?.status === 'Paid' &&
            task.remainingAmount?.status === 'Paid')
        ) {
          await sendWasteTransferNoteEmail(task._id);
        }

        // Create a log of the status change
        if (req.user) {
          await loggingService.createLog({
            userId: req.user._id,
            username: req.user.username,
            action: 'UPDATE',
            entityType: 'TASK',
            entityId: taskId,
            changes: {
              before: { taskStatus: oldStatus },
              after: { taskStatus: task.taskStatus, finishDate: now, timeSpent: timeElapsed },
            },
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
          });
        }

        // Update Google Calendar event if it exists
        if (task.googleCalendarEventId) {
          try {
            let adminId = null;
            if (req.user && req.user.role && req.user.role.includes('Admin')) {
              adminId = req.user._id;
            } else {
              const admin = await User.findOne({
                role: 'Admin',
                gmailTokens: { $exists: true, $ne: null }
              });
              if (admin) adminId = admin._id;
            }

            if (adminId) {
              await updateCalendarEvent(adminId.toString(), task, task.googleCalendarEventId);
              console.log('✅ Calendar event updated for order:', task.orderNumber);
            }
          } catch (calendarError) {
            if (calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
              calendarError.message?.includes('INVALID_GRANT')) {
              console.error('⚠️ Calendar integration requires re-authentication.');
              console.error('💡 Admin should visit: /api/gmail/auth/google?adminId=' + (adminId || 'ADMIN_ID'));
            } else {
              console.error('❌ Error updating calendar event:', calendarError.message);
            }
          }
        }

        // Notify all admins that the task has been completed (Processing -> Completed)
        try {
          const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
          const orderNumber = task.orderNumber || task._id;
          const notificationMessage = `Task order number #${orderNumber} has been completed`;

          for (const admin of adminUsers) {
            if (admin._id) {
              await emitNotificationToUser(
                admin._id.toString(),
                'Orders',
                notificationMessage,
                req.user?.username || null,
              );
            }
          }
        } catch (notificationError) {
          console.error('Error sending completion notification to admins:', notificationError);
          // Do not fail the request if notification sending fails
        }

        emitRefresh({
          resource: 'tasks',
          action: 'updated',
          truckId: task.truckId?.toString?.() ?? task.truckId ?? null,
          date: task.date ? task.date.toISOString().split('T')[0] : null,
          meta: {
            taskId: task._id.toString(),
            taskStatus: task.taskStatus,
            statusAction: 'mark_finish',
          },
        });

        return res.status(200).json({
          message: 'Task marked as finished successfully',
          task,
        });
      }

      return res.status(400).json({
        message:
          "Invalid action type. Please specify 'mark_start' or 'mark_finish'.",
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to update task status',
        error: error.message,
      });
    }
  },

  /**
   * Allow a driver (or any authenticated user assigned to the task) to put a
   * job on hold. Sets taskStatus to "On_Hold", logs the change and notifies
   * all admins.
   */
  markTaskOnHold: async (req, res) => {
    const { taskId } = req.params;

    try {
      const task = await Task.findById(taskId);

      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      if (['Completed', 'Cancelled', 'Cancelled_Attended', 'On_Hold'].includes(task.taskStatus)) {
        return res.status(400).json({
          message: `Cannot put task on hold while status is ${task.taskStatus}`,
        });
      }

      // If the caller is a Driver, make sure they are the one assigned
      // (either as main or extra driver) to this task's truck.
      if (req.user && req.user.roleType === 'Driver') {
        if (!task.truckId) {
          return res.status(403).json({
            message: 'Task is not assigned to any truck',
          });
        }

        const truck = await Truck.findById(task.truckId)
          .select('driverId extraDrivers')
          .lean();

        const driverIdStr = req.user._id.toString();
        const isMainDriver =
          truck && truck.driverId && truck.driverId.toString() === driverIdStr;
        const isExtraDriver =
          truck &&
          Array.isArray(truck.extraDrivers) &&
          truck.extraDrivers.some(
            (d) => d.driverId && d.driverId.toString() === driverIdStr,
          );

        if (!isMainDriver && !isExtraDriver) {
          return res.status(403).json({
            message: 'You are not assigned to this task',
          });
        }
      }

      const oldStatus = task.taskStatus;
      const oldStartDate = task.startDate;

      // On_Hold is treated as "not started yet" (like New). Clear any
      // start/finish/time tracking so that resuming via mark_start behaves
      // exactly like starting a New task.
      task.taskStatus = 'On_Hold';
      task.startDate = null;
      task.finishDate = null;
      task.timeSpent = null;

      await task.save();

      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'UPDATE',
          entityType: 'TASK',
          entityId: taskId,
          changes: {
            before: { taskStatus: oldStatus, startDate: oldStartDate },
            after: { taskStatus: task.taskStatus, startDate: null },
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent'],
        });
      }

      if (task.googleCalendarEventId) {
        try {
          let adminId = null;
          if (req.user && req.user.role && req.user.role.includes('Admin')) {
            adminId = req.user._id;
          } else {
            const admin = await User.findOne({
              role: 'Admin',
              gmailTokens: { $exists: true, $ne: null },
            });
            if (admin) adminId = admin._id;
          }

          if (adminId) {
            await updateCalendarEvent(
              adminId.toString(),
              task,
              task.googleCalendarEventId,
            );
            console.log(
              '✅ Calendar event updated for order:',
              task.orderNumber,
            );
          }
        } catch (calendarError) {
          if (
            calendarError.message?.includes('CALENDAR_SCOPE_MISSING') ||
            calendarError.message?.includes('INVALID_GRANT')
          ) {
            console.error('⚠️ Calendar integration requires re-authentication.');
          } else {
            console.error(
              '❌ Error updating calendar event:',
              calendarError.message,
            );
          }
        }
      }

      try {
        const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
        const orderNumber = task.orderNumber || task._id;
        const notificationMessage = `Driver ${req.user?.username || ''} put task order #${orderNumber} on hold.`;

        for (const admin of adminUsers) {
          if (admin._id) {
            await emitNotificationToUser(
              admin._id.toString(),
              'Orders',
              notificationMessage,
              req.user?.username || null,
            );
          }
        }
      } catch (notificationError) {
        console.error(
          'Error sending on-hold notification to admins:',
          notificationError,
        );
      }

      return res.status(200).json({
        message: 'Task marked as On_Hold successfully',
        task,
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to put task on hold',
        error: error.message,
      });
    }
  },

  processTaskPayment: async (req, res) => {
    const { taskId } = req.params;
    const { paymentType, paymentAmountType } = req.body;

    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      if (isPaymentTypeAlreadySettled(task, paymentAmountType)) {
        return res.status(409).json({
          message: 'This payment has already been completed.',
        });
      }

      // Retrieve coupon code from task if exists
      let coupon = null;
      let couponDiscount = 0;

      if (task.couponCode) {
        try {
          const couponCodeStr = String(task.couponCode).trim().toUpperCase();
          coupon = await Coupon.findOne({ code: couponCodeStr });

          if (!coupon) {
            // Coupon not found, remove from task
            task.couponCode = null;
            task.couponId = null;
            await task.save();
          }
          // Coupon already stored on this task — do not re-validate usage/expiry
        } catch (error) {
          console.error('Error validating coupon:', error);
          // Continue without coupon if validation fails
        }
      }

      // Build breakdown array - ONLY standard items with position fees
      const breakdown = task.items
        .filter((item) => item.standardItemId) // Only process standard items
        .map((item) => {
          const itemQuantity = item.quantity || 1;

          const baseItemPrice = unitPriceForLine(item, item.standardItemId);
          const positionFee = positionFeeForLine(item, item.standardItemId);
          const totalItemPrice = (baseItemPrice * itemQuantity) + (positionFee * itemQuantity);

          return {
            itemDescription: item.standardItemId.itemName,
            quantity: itemQuantity,
            price: baseItemPrice,
            totalPrice: totalItemPrice, // Include the total price with position fee
            Objectsposition: item.Objectsposition,
            insidePrice: item.standardItemId.insidePrice,
            insideWithDismantlingPrice: item.standardItemId.insideWithDismantlingPrice,
            positionFee: positionFee,
          };
        });

      // Use calculateTotalPrice to get accurate price with all discounts including coupon
      const itemsForCalculation = task.items.map(item => ({
        standardItemId: item.standardItemId?._id || item.standardItemId,
        quantity: item.quantity || 1,
        Objectsposition: item.Objectsposition || 'Outside',
        price: item.price,
        positionFeeInside: item.positionFeeInside,
        positionFeeDismantling: item.positionFeeDismantling,
        positionFee: item.positionFee,
        customPrice: item.customPrice
      }));

      const objectsForCalculation = task.items
        .filter(item => !item.standardItemId)
        .map(item => ({
          object: item.object,
          quantity: item.quantity || 1,
          price: item.price
        }));

      const { totalPrice: calculatedTotalPrice, vat: calculatedVat, couponDiscount: calculatedCouponDiscount, couponDiscountType, couponDiscountValue } = await calculateTotalPrice({
        items: itemsForCalculation,
        objects: objectsForCalculation,
        customDiscountPercent: task.customDiscountPercent,
        discountType: task.discountType,
        hasDiscount: task.hasDiscount,
        createdByType: task.createdByType,
        adminEditingEnabled: task.adminEditingEnabled === true,
        available: task.available,
        applyMinFee: task.applyMinFee,
        couponCode: task.couponCode,
        customerEmail: task.email || null,
        skipCouponValidation: true,
      });

      let basePrice = breakdown.reduce(
        (sum, item) => sum + item.totalPrice,
        0,
      );
      let finalPrice = basePrice;
      const hasCouponOnTask = Boolean(task.couponCode) || (calculatedCouponDiscount > 0);
      const basketPercent = isBasketPercentageDiscount(
        task.hasDiscount,
        task.discountType,
        task.customDiscountPercent,
      )
        ? Number(task.customDiscountPercent)
        : 0;
      let basketDiscountAmount = 0;
      if (basketPercent > 0) {
        basketDiscountAmount = finalPrice * (basketPercent / 100);
        finalPrice -= basketDiscountAmount;
      }
      // Outside/AnyTime 10% does not stack with a coupon or a basket percentage offer
      if (
        task.available === 'AnyTime' &&
        usesPublicAutomaticPricing(task) &&
        task.items.every((i) => i.Objectsposition === 'Outside') &&
        !hasCouponOnTask &&
        basketPercent === 0
      ) {
        finalPrice *= 0.9;
      }

      // Apply coupon discount if exists
      if (coupon && calculatedCouponDiscount > 0) {
        couponDiscount = calculatedCouponDiscount;
        finalPrice = finalPrice - couponDiscount;
      }

      // Apply minimum price (before VAT) - if under £37.5, make it £37.5
      // When total is under £37.5, the full payment becomes £45 (this is a complete payment, not partial)
      const enforceMinimumPrice = !usesAdminPricing(task) || task.applyMinFee === true;
      if (enforceMinimumPrice && finalPrice < 37.5) {
        finalPrice = 37.5;
      }

      // Apply Sunday fee (+£50 before VAT) when task date is Sunday
      // - Public orders: always apply
      // - Admin orders: only when applySundayFee is true
      if (
        task.date instanceof Date &&
        !isNaN(task.date.getTime()) &&
        typeof task.date.getDay === 'function' &&
        task.date.getDay() === 0 &&
        (usesPublicAutomaticPricing(task) || task.applySundayFee === true)
      ) {
        finalPrice += 50;
      }

      const vat = finalPrice * 0.2;
      finalPrice += vat;

      // Prepare fullBreakdown for PayPal
      const fullBreakdown = [
        ...breakdown,
      ];

      // Add coupon discount to breakdown if exists
      if (coupon && couponDiscount > 0) {
        let couponLabel = '';
        if (coupon.type === 'custom' && coupon.discountType === 'amount') {
          couponLabel = `Coupon Discount (${coupon.code} - £${coupon.discountValue.toFixed(2)})`;
        } else {
          const percentage = coupon.type === 'custom' ? coupon.discountValue : coupon.percentage;
          couponLabel = `Coupon Discount (${coupon.code} - ${percentage}%)`;
        }
        fullBreakdown.push({
          description: couponLabel,
          amount: -couponDiscount.toFixed(2)
        });
      }

      if (basketDiscountAmount > 0) {
        fullBreakdown.push({
          description: task.discountSource === 'booking-hold'
            ? `Basket offer (${basketPercent}%)`
            : `Discount (${basketPercent}%)`,
          amount: (-basketDiscountAmount).toFixed(2),
        });
      }

      fullBreakdown.push(
        { description: 'VAT (20%)', amount: vat.toFixed(2) },
        { description: 'Final Total Price', amount: finalPrice.toFixed(2) }
      );

      // ✅ Mettre à jour les montants pour les paiements partiels
      let amountToPay;
      let actualPaymentType = paymentAmountType; // Store the actual payment type for metadata

      if (paymentAmountType === 'deposit') {
        amountToPay = 45; // Dépôt de £36

        // Si le total final est £36, c'est un paiement complet, pas un dépôt
        if (finalPrice === 45) {
          actualPaymentType = 'full'; // Override to full payment
          amountToPay = finalPrice; // Use the full price

          // Pour paiement complet, tout sera payé
          task.paidAmount = {
            amount: finalPrice,
            method: 'online',
            status: 'Not_Paid', // Pas encore payé, sera confirmé après paiement
          };
          task.remainingAmount = {
            amount: 0,
            method: 'online',
            status: 'Not_Paid',
          };
          // For public users, keep 'Failed' status until payment succeeds (no 'Unpaid' state)
          // For others, set to 'Unpaid' until confirmation
          task.paymentStatus = task.createdByType === 'public' ? 'Failed' : 'Unpaid';
        } else {
          // Vrai dépôt partiel
          task.paidAmount = {
            amount: 45,
            method: 'online',
            status: 'Not_Paid', // Pas encore payé, sera confirmé après paiement
          };
          task.remainingAmount = {
            amount: finalPrice - 45,
            method: 'online',
            status: 'Not_Paid',
          };
          // For public users, keep 'Failed' status until payment succeeds (no 'Unpaid' state)
          // For others, set to 'Unpaid' until confirmation
          task.paymentStatus = task.createdByType === 'public' ? 'Failed' : 'Unpaid';
        }
      } else {
        amountToPay = finalPrice; // Paiement complet

        // Pour paiement complet, tout sera payé
        task.paidAmount = {
          amount: finalPrice,
          method: 'online',
          status: 'Not_Paid', // Pas encore payé, sera confirmé après paiement
        };
        task.remainingAmount = {
          amount: 0,
          method: 'online',
          status: 'Not_Paid',
        };
        // For public users, keep 'Failed' status until payment succeeds (no 'Unpaid' state)
        // For others, set to 'Unpaid' until confirmation
        task.paymentStatus = task.createdByType === 'public' ? 'Failed' : 'Unpaid';
      }

      const amountInPence = Math.round(amountToPay * 100);

      // Sauvegarder les montants mis à jour
      await task.save();
      await syncCancelledVanAssignment(task);
      if (task.email) {
        await syncRepeatCustomerForEmail(task.email);
      }
      try {
        await syncTaskQuotationLink(task);
      } catch (err) {
        console.error(
          '[Quotation Link] Error syncing quotation link after payment session create:',
          err,
        );
      }

      // Créer la session de paiement
      switch (paymentType) {
        case 'stripe':
          try {
            const orderNumber = task.orderNumber || String(taskId);
            const stripeMetadata = {
              taskId: String(taskId),
              orderNumber,
              paymentAmountType: actualPaymentType,
            };
            const session = await stripe.checkout.sessions.create({
              payment_method_types: ['card'],
              mode: 'payment',
              line_items: [
                {
                  price_data: {
                    currency: 'GBP',
                    product_data: {
                      name: `Payment for Task ${taskId}`,
                      images: [
                        'https://res.cloudinary.com/dehzhd6xs/image/upload/v1766479049/Group_1261156242_1_caq0t0.png',
                      ],
                    },
                    unit_amount: amountInPence,
                  },
                  quantity: 1,
                },
              ],
              success_url: `${CLIENT_URL}/payment/success?taskId=${taskId}&paymentAmountType=${paymentAmountType}&paymentType=stripe`,
              cancel_url: `${CLIENT_URL}/payment/failed?taskId=${taskId}&paymentAmountType=${paymentAmountType}&paymentType=stripe`,
              metadata: stripeMetadata,
              payment_intent_data: {
                metadata: {
                  taskId: String(taskId),
                  orderNumber,
                  paymentAmountType: actualPaymentType,
                },
              },
            });

            await schedulePaymentLinkRetryAfterCheckout(taskId, paymentAmountType);

            return res.json({
              message: 'Stripe payment initiated successfully',
              redirectUrl: session.url,
              paymentIntentId: session.payment_intent,
            });
          } catch (error) {
            console.error('Stripe Error:', error);
            return res.status(500).json({
              message: 'Failed to initiate payment',
              error: error.message,
            });
          }

        case 'paypal':
          const paymentResult = await createPayPalOrder(
            amountInPence,
            taskId,
            fullBreakdown,
            task,
            paymentAmountType,
          );
          await schedulePaymentLinkRetryAfterCheckout(taskId, paymentAmountType);
          return res.json({
            message: 'PayPal payment initiated successfully',
            orderID: paymentResult.result.id,
            approvalLink:
              paymentResult.result.links.find((link) => link.rel === 'approve')
                ?.href || null,
            amount: amountInPence,
            paymentType,
            paymentAmountType: actualPaymentType, // Return for frontend tracking
            breakdown: fullBreakdown,
          });

        default:
          return res.status(400).json({ message: 'Invalid payment method' });
      }
    } catch (error) {
      console.error('Payment Error:', error);
      return res
        .status(500)
        .json({ message: 'Failed to initiate payment', error: error.message });
    }
  },

  confirmStripeTaskPayment: async (req, res) => {
    const { paymentIntentId, paymentMethodId, taskId } = req.body;

    try {
      // Confirmer le paiement Stripe
      const paymentIntent = await stripe.paymentIntents.confirm(
        paymentIntentId,
        {
          payment_method: paymentMethodId,
        },
      );

      if (paymentIntent.status === 'succeeded') {
        const task = await Task.findById(taskId).populate(
          'items.standardItemId',
        );
        if (!task) return res.status(404).json({ message: 'Task not found' });

        // Store coupon info BEFORE validation (in case validation clears it)
        const storedCouponId = task.couponId;
        const storedCouponCode = task.couponCode;

        // Calculate preliminary subtotal for coupon validation (before discounts)
        let preliminarySubtotal = 0;
        for (const item of task.items) {
          let itemPrice = 0;
          let positionFee = 0;
          const quantity = Number(item.quantity) || 1;

          if (item.standardItemId) {
            itemPrice = unitPriceForLine(item, item.standardItemId);
            positionFee = positionFeeForLine(item, item.standardItemId);
            preliminarySubtotal += (itemPrice * quantity) + (positionFee * quantity);
          } else if (item.object && item.price) {
            preliminarySubtotal += Number(item.price) * quantity;
          }
        }

        // Retrieve coupon code from task if exists and validate it
        if (task.couponCode) {
          try {
            const couponCodeStr = String(task.couponCode).trim().toUpperCase();
            const coupon = await Coupon.findOne({ code: couponCodeStr });

            if (!coupon) {
              // Coupon not found, remove from task
              task.couponCode = null;
              task.couponId = null;
              await task.save();
            }
            // Coupon already stored on this task — do not re-validate usage/expiry
          } catch (error) {
            console.error('Error validating coupon in payment confirmation:', error);
            // Continue without coupon if validation fails
          }
        }

        const amountInCents = paymentIntent.amount;
        const amountInGBP = Number((amountInCents / 100).toFixed(2));

        // Use calculateTotalPrice to get accurate price with coupon if exists
        const itemsForCalculation = task.items.map(item => ({
          standardItemId: item.standardItemId?._id || item.standardItemId,
          quantity: item.quantity || 1,
          Objectsposition: item.Objectsposition || 'Outside',
          price: item.price,
          positionFeeInside: item.positionFeeInside,
          positionFeeDismantling: item.positionFeeDismantling,
          positionFee: item.positionFee,
          customPrice: item.customPrice
        }));

        const objectsForCalculation = task.items
          .filter(item => !item.standardItemId)
          .map(item => ({
            object: item.object,
            quantity: item.quantity || 1,
            price: item.price
          }));

        const { totalPrice: calculatedTotalPrice } = await calculateTotalPrice({
          items: itemsForCalculation,
          objects: objectsForCalculation,
          customDiscountPercent: task.customDiscountPercent,
          discountType: task.discountType,
          hasDiscount: task.hasDiscount,
          createdByType: task.createdByType,
          adminEditingEnabled: task.adminEditingEnabled === true,
          available: task.available,
          applyMinFee: task.applyMinFee,
          couponCode: task.couponCode,
          customerEmail: task.email || null,
          skipCouponValidation: true,
        });

        // Recalculer le prix final pour le remainingAmount - ONLY standard items with position fees
        let basePrice = 0;
        task.items
          .filter((item) => item.standardItemId) // Only process standard items
          .forEach((item) => {
            const quantity = item.quantity || 1;
            let itemPrice = 0;

            itemPrice = unitPriceForLine(item, item.standardItemId);
            const positionFee = positionFeeForLine(item, item.standardItemId);
            basePrice += (itemPrice * quantity) + (positionFee * quantity);
          });

        // Use calculated price which includes coupon discount
        let finalPrice = calculatedTotalPrice;

        // ✅ Mettre à jour le statut de paiement SEULEMENT après confirmation
        // ❌ NE PAS modifier taskStatus - il reste inchangé
        if (amountInGBP === 45 && finalPrice > 45) {
          // Dépôt partiel (seulement si le total final est > £36)
          task.paymentStatus = 'partial_Paid';
          task.paidAmount = {
            amount: 45,
            method: 'online',
            status: 'Paid',
          };
          task.remainingAmount = {
            amount: finalPrice - 45, // Utiliser finalPrice calculé
            method: 'online',
            status: 'Not_Paid', // ✅ Reste à payer
          };
        } else {
          // Paiement complet (y compris quand amountInGBP === 36 et finalPrice === 36)
          task.paymentStatus = 'Paid';
          task.paidAmount = {
            amount: amountInGBP,
            method: 'online',
            status: 'Paid',
          };
          task.remainingAmount = {
            amount: 0,
            method: 'online',
            status: 'Paid',
          };
        }

        // Increment coupon usage ONCE after successful Stripe payment confirmation
        // Use stored coupon values (before validation might have cleared them)
        if (storedCouponId && storedCouponCode && task.couponUsageIncremented !== true) {
          try {
            const coupon = await Coupon.findById(storedCouponId);
            if (coupon) {
              const usageBefore = coupon.usageCount;
              await coupon.incrementUsage(task.email || null);
              // Refetch coupon to get updated usageCount
              const updatedCoupon = await Coupon.findById(storedCouponId);
              task.couponUsageIncremented = true;
              console.log(`✅ Coupon "${storedCouponCode}" usage incremented after Stripe payment: ${usageBefore} → ${updatedCoupon.usageCount}`);
            }
          } catch (error) {
            console.error('Error incrementing coupon usage after Stripe payment:', error);
            // Don't fail payment confirmation if increment fails
          }
        }

        await task.save(); // ✅ Sauvegarder SEULEMENT après confirmation
        await syncCancelledVanAssignment(task);
        if (task.email) {
          await syncRepeatCustomerForEmail(task.email);
        }
        try {
          await syncTaskQuotationLink(task);
        } catch (err) {
          console.error(
            '[Quotation Link] Error syncing quotation link after Stripe payment confirm:',
            err,
          );
        }

        // Récupérer les informations du paiement
        const charges = await stripe.charges.list({
          payment_intent: paymentIntentId,
          limit: 1,
        });
        const charge = charges.data[0];
        if (!charge) throw new Error('Charge not found for this payment');

        // Extract last 4 digits of card number
        let cardLast4Digits = null;
        if (charge.payment_method_details?.card?.last4) {
          cardLast4Digits = charge.payment_method_details.card.last4;
        }

        const payerAccount =
          charge.billing_details?.email ||
          (cardLast4Digits ? `Card ending in ${cardLast4Digits}` : 'Card payment');

        // Construire le breakdown complet - ONLY standard items
        const breakdown = task.items
          .filter((item) => item.standardItemId) // Only process standard items
          .map((item) => {
            let itemPrice = 0;
            // Use the price from the item if available, otherwise use position-specific prices
            if (storedLineTotal(item)) {
              itemPrice = storedLineTotal(item);
            } else {
              // Fallback to position-specific prices from StandardItem
              if (item.Objectsposition === 'InsideWithDismantling') {
                itemPrice = item.standardItemId.insideWithDismantlingPrice;
              } else if (item.Objectsposition === 'Inside') {
                itemPrice = item.standardItemId.insidePrice;
              } else {
                itemPrice = item.standardItemId.price;
              }
            }

            return {
              itemDescription: item.standardItemId.itemName,
              quantity: item.quantity || 1,
              price: itemPrice,
            };
          });

        // Ajouter le total et les détails de la méthode de paiement
        breakdown.push(
          { description: 'Total Amount (includes VAT)', amount: amountInGBP },
          { description: 'Payment Method', amount: payerAccount },
        );

        // Sauvegarder l'historique du paiement
        await PaymentHistory.create({
          taskId: task._id,
          firstName: task.firstName,
          lastName: task.lastName,
          phoneNumber: task.phoneNumber,
          amount: amountInGBP,
          paymentType: 'Stripe',
          paymentDate: new Date(),
          transactionId: paymentIntentId,
          payerAccount,
          cardLast4Digits,
          status: 'success',
          statusMessage: `Payment successful via Stripe. Transaction ID: ${paymentIntentId}. Amount: £${amountInGBP.toFixed(2)}.`,
        });

        if (task.paymentStatus === 'Paid') {
          firePurchaseConversionUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
          fireMicrosoftAdsPurchaseUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
        }

        // Envoyer l'email de confirmation
        await sendPaymentConfirmationEmail({
          email: task.email,
          firstName: task.firstName,
          lastName: task.lastName,
          orderId: taskId,
          paymentDate: new Date().toLocaleString(),
          amount: amountInGBP,
          currency: 'GBP',
          paymentType: 'Stripe',
          breakdown,
        });

        // Send notification to admins only
        const notificationMessage = `Payment confirmed for task #${task.orderNumber || taskId}`;
        const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
        for (const admin of adminUsers) {
          if (admin._id) {
            await emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage);
          }
        }

        await task.save();
        return res.status(200).json({
          message: 'Payment confirmed successfully and email sent',
          task,
        });
      } else {
        return res.status(400).json({
          message: 'Payment confirmation failed',
          status: paymentIntent.status,
        });
      }
    } catch (error) {
      console.error('Error confirming payment:', error);

      // If Stripe returns a card_error (e.g. card_declined), send a failed-payment email
      try {
        const task = await Task.findById(taskId);
        if (task) {
          await sendPaymentFailedEmail({
            email: task.email,
            firstName: task.firstName,
            lastName: task.lastName,
            orderId: String(task._id),
            amount: undefined, // we don't have a confirmed charge amount here
            currency: 'GBP',
            paymentType: 'Stripe',
            reason: error?.message || 'Card was declined',
          });
        }
      } catch (emailErr) {
        console.error('Error sending Stripe failed-payment email (confirmStripeTaskPayment):', emailErr);
      }

      return res
        .status(500)
        .json({ message: 'Error confirming payment', error: error.message });
    }
  },
  capturePayPalTaskPayment: async (req, res) => {
    const { orderID, taskId } = req.body;

    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      if (!task) return res.status(404).json({ message: 'Task not found' });

      // Store coupon info BEFORE validation (in case validation clears it)
      const storedCouponId = task.couponId;
      const storedCouponCode = task.couponCode;

      // Calculate preliminary subtotal for coupon validation (before discounts)
      let preliminarySubtotal = 0;
      for (const item of task.items) {
        let itemPrice = 0;
        let positionFee = 0;
        const quantity = Number(item.quantity) || 1;

        if (item.standardItemId) {
          itemPrice = unitPriceForLine(item, item.standardItemId);
          positionFee = positionFeeForLine(item, item.standardItemId);
          preliminarySubtotal += (itemPrice * quantity) + (positionFee * quantity);
        } else if (item.object && item.price) {
          preliminarySubtotal += Number(item.price) * quantity;
        }
      }

      // Retrieve coupon code from task if exists and validate it
      if (task.couponCode) {
        try {
          const couponCodeStr = String(task.couponCode).trim().toUpperCase();
          const coupon = await Coupon.findOne({ code: couponCodeStr });

          if (!coupon) {
            // Coupon not found, remove from task
            task.couponCode = null;
            task.couponId = null;
            await task.save();
          }
          // Coupon already stored on this task — do not re-validate usage/expiry
        } catch (error) {
          console.error('Error validating coupon in PayPal payment capture:', error);
          // Continue without coupon if validation fails
        }
      }

      const request = new paypal.orders.OrdersCaptureRequest(orderID);
      request.requestBody({});

      const capture = await PayPalClient().execute(request);

      if (capture.result.status === 'COMPLETED') {
        const amountInGBP = parseFloat(
          capture.result.purchase_units[0].payments.captures[0].amount.value,
        );

        // Use calculateTotalPrice to get accurate price with coupon if exists
        const itemsForCalculation = task.items.map(item => ({
          standardItemId: item.standardItemId?._id || item.standardItemId,
          quantity: item.quantity || 1,
          Objectsposition: item.Objectsposition || 'Outside',
          price: item.price,
          positionFeeInside: item.positionFeeInside,
          positionFeeDismantling: item.positionFeeDismantling,
          positionFee: item.positionFee,
          customPrice: item.customPrice
        }));

        const objectsForCalculation = task.items
          .filter(item => !item.standardItemId)
          .map(item => ({
            object: item.object,
            quantity: item.quantity || 1,
            price: item.price
          }));

        const { totalPrice: calculatedTotalPrice } = await calculateTotalPrice({
          items: itemsForCalculation,
          objects: objectsForCalculation,
          customDiscountPercent: task.customDiscountPercent,
          discountType: task.discountType,
          hasDiscount: task.hasDiscount,
          createdByType: task.createdByType,
          adminEditingEnabled: task.adminEditingEnabled === true,
          available: task.available,
          applyMinFee: task.applyMinFee,
          couponCode: task.couponCode,
          skipCouponValidation: true,
        });

        // Use calculated price which includes coupon discount
        let finalPrice = calculatedTotalPrice;

        // ✅ Mettre à jour le statut de paiement SEULEMENT après confirmation
        // ❌ NE PAS modifier taskStatus - il reste inchangé
        // Check if it's truly a partial payment (like Stripe does)
        if (amountInGBP === 45 && finalPrice > 45) {
          // True partial payment (deposit) - only if final price is greater than £45
          task.paymentStatus = 'partial_Paid';
          task.paidAmount = {
            amount: 45,
            method: 'online',
            status: 'Paid',
          };
          task.remainingAmount = {
            amount: finalPrice - 45, // Utiliser finalPrice calculé
            method: 'online',
            status: 'Not_Paid', // ✅ Reste à payer
          };
        } else {
          // Full payment (including when amountInGBP === 45 and finalPrice === 45)
          task.paymentStatus = 'Paid';
          task.paidAmount = {
            amount: amountInGBP,
            method: 'online',
            status: 'Paid',
          };
          task.remainingAmount = {
            amount: 0,
            method: 'online',
            status: 'Paid',
          };
        }

        // Increment coupon usage ONCE after successful PayPal payment capture
        // Use stored coupon values (before validation might have cleared them)
        if (storedCouponId && storedCouponCode && task.couponUsageIncremented !== true) {
          try {
            const coupon = await Coupon.findById(storedCouponId);
            if (coupon) {
              const usageBefore = coupon.usageCount;
              await coupon.incrementUsage(task.email || null);
              // Refetch coupon to get updated usageCount
              const updatedCoupon = await Coupon.findById(storedCouponId);
              task.couponUsageIncremented = true;
              console.log(`✅ Coupon "${storedCouponCode}" usage incremented after PayPal payment: ${usageBefore} → ${updatedCoupon.usageCount}`);
            }
          } catch (error) {
            console.error('Error incrementing coupon usage after PayPal payment:', error);
            // Don't fail payment capture if increment fails
          }
        }

        await task.save();
        await syncCancelledVanAssignment(task);
        if (task.email) {
          await syncRepeatCustomerForEmail(task.email);
        }
        try {
          await syncTaskQuotationLink(task);
        } catch (err) {
          console.error(
            '[Quotation Link] Error syncing quotation link after PayPal capture:',
            err,
          );
        }
        const transactionId =
          capture.result.purchase_units[0].payments.captures[0].id;
        const payerAccount = capture.result.payer.email_address;

        // Construire le breakdown complet
        const breakdown = task.items.map((item) => ({
          itemDescription: item.standardItemId
            ? item.standardItemId.itemName
            : 'Custom Item',
          quantity: item.quantity || 1,
          price: item.standardItemId
            ? unitPriceForLine(item, item.standardItemId)
            : item.price || 0,
        }));

        breakdown.push(
          { description: 'Total Amount (includes VAT)', amount: amountInGBP },
          { description: 'PayPal Transaction ID', amount: transactionId },
        );

        await PaymentHistory.create({
          taskId: task._id,
          firstName: task.firstName,
          lastName: task.lastName,
          phoneNumber: task.phoneNumber,
          amount: amountInGBP,
          paymentType: 'PayPal',
          paymentDate: new Date(),
          transactionId,
          payerAccount,
          status: 'success',
          statusMessage: `Payment successful via PayPal. Transaction ID: ${transactionId}. Amount: £${amountInGBP.toFixed(2)}.`,
        });

        if (task.paymentStatus === 'Paid') {
          firePurchaseConversionUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
          fireMicrosoftAdsPurchaseUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
        }

        // Envoyer l'email de confirmation
        await sendPaymentConfirmationEmail({
          email: task.email,
          firstName: task.firstName,
          lastName: task.lastName,
          orderId: taskId,
          paymentDate: new Date().toLocaleString(),
          amount: amountInGBP,
          currency: 'GBP',
          paymentType: 'PayPal',
          breakdown,
        });

        // Send notification to admins only
        const notificationMessage = `Payment confirmed for task #${task.orderNumber || taskId}`;
        const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
        for (const admin of adminUsers) {
          if (admin._id) {
            await emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage);
          }
        }

        return res.status(200).json({
          message: 'PayPal payment captured successfully and email sent',
          task,
        });
      } else {
        // Capture did not complete successfully – send failed-payment email
        try {
          await sendPaymentFailedEmail({
            email: task.email,
            firstName: task.firstName,
            lastName: task.lastName,
            orderId: String(task._id),
            amount: undefined,
            currency: 'GBP',
            paymentType: 'PayPal',
            reason: `PayPal capture status: ${capture.result.status}`,
          });
        } catch (emailErr) {
          console.error('Error sending PayPal failed-payment email (capturePayPalTaskPayment else):', emailErr);
        }

        return res
          .status(400)
          .json({ message: 'Failed to capture payment', capture });
      }
    } catch (error) {
      console.error('Error capturing PayPal payment:', error);
      // If capture throws (e.g. denied), send failed-payment email
      try {
        const task = await Task.findById(taskId);
        if (task) {
          await sendPaymentFailedEmail({
            email: task.email,
            firstName: task.firstName,
            lastName: task.lastName,
            orderId: String(task._id),
            amount: undefined,
            currency: 'GBP',
            paymentType: 'PayPal',
            reason: error.message || 'PayPal capture failed',
          });
        }
      } catch (emailErr) {
        console.error('Error sending PayPal failed-payment email (capturePayPalTaskPayment catch):', emailErr);
      }

      return res.status(500).json({
        message: 'Failed to capture PayPal payment',
        error: error.message,
      });
    }
  },

  generatePaymentLinks: async (req, res) => {
    const { taskId } = req.params;
    const { paymentType, notes } = req.body; // Accept paymentType
    console.log('paymentType', paymentType);
    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Retrieve coupon code from task if exists
      let coupon = null;

      if (task.couponCode) {
        try {
          const couponCodeStr = String(task.couponCode).trim().toUpperCase();
          coupon = await Coupon.findOne({ code: couponCodeStr });

          if (!coupon) {
            // Coupon not found, remove from task
            task.couponCode = null;
            task.couponId = null;
            await task.save();
          } else if (!task.couponId) {
            task.couponId = coupon._id;
            await task.save();
          }
          // Coupon already stored on this task — do not re-validate usage/expiry
        } catch (error) {
          console.error('Error validating coupon:', error);
          // Continue without coupon if validation fails
        }
      }

      // Calculate total price and breakdown first (will include coupon discount)
      // amountToPay will be calculated after we know the final totalPrice
      let subtotal = 0;
      const breakdown = [];

      // Calculate subtotal with discount handling
      for (const item of task.items) {
        let itemPrice = 0;
        let itemDescription = '';
        let positionFee = 0; // Declare positionFee at the proper scope

        if (item.standardItemId) {
          itemPrice = unitPriceForLine(item, item.standardItemId);
          itemDescription = item.standardItemId.itemName;
          positionFee = positionFeeForLine(item, item.standardItemId);
        } else if (item.object) {
          itemPrice = Number(item.price);
          itemDescription = item.object;
        }

        const quantity = Number(item.quantity) || 1;

        // Calculate total: (itemPrice * quantity) + (positionFee * quantity)
        let finalItemTotal;
        let displayPrice = itemPrice;

        if (item.standardItemId) {
          // For standard items: (itemPrice * quantity) + (positionFee * quantity)
          finalItemTotal = (itemPrice * quantity) + (positionFee * quantity);
        } else {
          // For custom items: itemPrice * quantity (no position fee)
          finalItemTotal = itemPrice * quantity;
        }

        // Per-item discount logic: use customPrice if present
        if (
          task.hasDiscount &&
          task.discountType === 'perItem' &&
          item.customPrice
        ) {
          displayPrice = Number(item.customPrice);
          if (item.standardItemId) {
            // For standard items with discount: (customPrice * quantity) + (positionFee * quantity)
            finalItemTotal = (Number(item.customPrice) * quantity) + (positionFee * quantity);
          } else {
            // For custom items with discount: customPrice * quantity
            finalItemTotal = Number(item.customPrice) * quantity;
          }
        }

        breakdown.push({
          itemDescription,
          quantity,
          price: displayPrice,
          total: finalItemTotal,
          Objectsposition: item.Objectsposition,
          standardItemId: item.standardItemId,
          insidePrice: item.standardItemId?.insidePrice,
          insideWithDismantlingPrice: item.standardItemId?.insideWithDismantlingPrice,
          positionFee: positionFee,
        });

        subtotal += finalItemTotal;
      }

      // Handle percentage discount if discountType is "percentage"
      if (
        task.hasDiscount &&
        task.discountType === 'percentage' &&
        task.customDiscountPercent > 0
      ) {
        const percentageDiscount =
          (subtotal * task.customDiscountPercent) / 100;
        subtotal -= percentageDiscount;
        breakdown.push({
          description: task.discountSource === 'booking-hold'
            ? `Basket offer (${task.customDiscountPercent}%)`
            : `Discount (${task.customDiscountPercent}%)`,
          amount: -percentageDiscount,
        });
      }

      // Apply 10% discount if task is created by public, all items are 'Outside', and available === 'AnyTime'
      // Skip when a coupon or booking-hold basket % is present — those do not stack with Outside/AnyTime 10%
      const isAvailableAnyTime = task.available === 'AnyTime';
      const isCreatedByPublic = usesPublicAutomaticPricing(task);
      const hasItems = task.items && task.items.length > 0;
      const allItemsOutside = hasItems && task.items.every((i) => i.Objectsposition === 'Outside');
      const hasCouponOnTask = Boolean(coupon) || Boolean(task.couponCode);
      const hasBasketOffer = isBasketPercentageDiscount(
        task.hasDiscount,
        task.discountType,
        task.customDiscountPercent,
      );

      if (isAvailableAnyTime && isCreatedByPublic && hasItems && allItemsOutside && !hasCouponOnTask && !hasBasketOffer) {
        subtotal *= 0.9;
      }

      // Apply coupon discount if exists
      let couponDiscount = 0;
      if (coupon) {
        // Use calculateTotalPrice to get accurate coupon discount
        const itemsForCalculation = task.items.map(item => ({
          standardItemId: item.standardItemId?._id || item.standardItemId,
          quantity: item.quantity || 1,
          Objectsposition: item.Objectsposition || 'Outside',
          price: item.price,
          positionFeeInside: item.positionFeeInside,
          positionFeeDismantling: item.positionFeeDismantling,
          positionFee: item.positionFee,
          customPrice: item.customPrice
        }));

        const objectsForCalculation = task.items
          .filter(item => !item.standardItemId)
          .map(item => ({
            object: item.object,
            quantity: item.quantity || 1,
            price: item.price
          }));

        const { couponDiscount: calculatedCouponDiscount, couponDiscountType, couponDiscountValue } = await calculateTotalPrice({
          items: itemsForCalculation,
          objects: objectsForCalculation,
          customDiscountPercent: task.customDiscountPercent,
          discountType: task.discountType,
          hasDiscount: task.hasDiscount,
          createdByType: task.createdByType,
          adminEditingEnabled: task.adminEditingEnabled === true,
          available: task.available,
          applyMinFee: task.applyMinFee,
          couponCode: task.couponCode,
          customerEmail: task.email || null,
          skipCouponValidation: true,
        });

        couponDiscount = calculatedCouponDiscount;
        if (couponDiscount > 0) {
          subtotal -= couponDiscount;
          let couponLabel = '';
          if (coupon.type === 'custom' && coupon.discountType === 'amount') {
            couponLabel = `Coupon Discount (${coupon.code} - £${coupon.discountValue.toFixed(2)})`;
          } else {
            const percentage = coupon.type === 'custom' ? coupon.discountValue : coupon.percentage;
            couponLabel = `Coupon Discount (${coupon.code} - ${percentage}%)`;
          }
          breakdown.push({
            description: couponLabel,
            amount: -couponDiscount,
          });
        }
      }

      // Enforce minimum price (before VAT) if needed
      const enforceMinimumPrice = !usesAdminPricing(task) || task.applyMinFee === true;
      if (enforceMinimumPrice && subtotal < 37.5) {
        const adjustment = 37.5 - subtotal;
        subtotal = 37.5;
        breakdown.push({
          description: 'Minimum price adjustment',
          amount: adjustment,
        });
      }

      // Apply Sunday fee (+£50 before VAT) when task date is Sunday
      // - Public orders: always apply
      // - Admin orders: only when applySundayFee is true
      const isSunday =
        task.date instanceof Date &&
        !isNaN(task.date.getTime()) &&
        typeof task.date.getDay === 'function' &&
        task.date.getDay() === 0;
      if (isSunday && (usesPublicAutomaticPricing(task) || task.applySundayFee === true)) {
        subtotal += 50;
        breakdown.push({
          description: 'Sunday fee',
          amount: 50,
        });
      }

      // Add VAT
      const vat = subtotal * 0.2;
      const totalPrice = subtotal + vat;

      breakdown.push({
        description: 'VAT (20%)',
        amount: vat,
      });

      validateBreakdown(breakdown);

      // Now calculate amountToPay based on paymentType and totalPrice (which includes coupon discount)
      let amountToPay;
      if (paymentType === 'deposit') {
        let requestedDeposit = task.paidAmount?.amount || 0;
        amountToPay = requestedDeposit;

        task.paidAmount = {
          amount: amountToPay,
          method: 'payment_link',
          status: 'Not_Paid',
        };
        task.remainingAmount = {
          amount: totalPrice - amountToPay,
          status: 'Not_Paid',
          method: 'cash',
        };
        // Reflect partial payment intent on the task
        task.paymentStatus = 'partial_Paid';
        await task.save();

      } else if (paymentType === 'remaining') {
        amountToPay = task.remainingAmount?.amount || (totalPrice - (task.paidAmount?.amount || 0));

        task.remainingAmount = {
          amount: amountToPay,
          status: 'Not_Paid',
          method: 'payment_link'
        }
        task.paymentMethod = 'payment_link';

        await task.save();
      } else {
        amountToPay = totalPrice;
        await task.save();
      }

      if (!amountToPay || amountToPay <= 0) {
        return res
          .status(400)
          .json({ message: 'No amount to pay for this payment type.' });
      }

      // Debug log to confirm amountToPay and paymentType
      console.log(
        'amountToPay for payment link:',
        amountToPay,
        'paymentType:',
        paymentType,
        'totalPrice (with coupon):',
        totalPrice,
      );
      const orderNumber = task.orderNumber;
      // Generate stable links. Provider URLs are refreshed only when customer clicks.
      const { stableLink: stripeLink } = await createPersistentPaymentLink({
        taskId: task._id,
        provider: 'stripe',
        paymentType,
        amountToPay,
        orderNumber,
      });
      const { stableLink: paypalLink } = await createPersistentPaymentLink({
        taskId: task._id,
        provider: 'paypal',
        paymentType,
        amountToPay,
        orderNumber,
      });

      // Send email with payment links and paymentType
      await sendPayementEmail({
        taskId,
        customerEmail: task.email,
        stripeLink,
        paypalLink,
        totalPrice: amountToPay,
        totall: totalPrice,
        breakdown,
        notes,
        taskDetails: task,
        paymentType,
        amountToPay,
      });

      res.status(200).json({
        message: 'Payment links generated successfully and email sent',
        stripeLink,
        paypalLink,
        totalPrice: amountToPay,
        paymentType,
      });
    } catch (error) {
      console.error('Error generating payment links:', error);
      res.status(500).json({
        message: 'Failed to generate payment links',
        error: error.message,
      });
    }
  },

  resolvePaymentLink: async (req, res) => {
    try {
      const { token, provider } = req.params;
      const normalizedProvider = String(provider || '').toLowerCase();
      if (!['stripe', 'paypal'].includes(normalizedProvider)) {
        return sendPaymentLinkError(res, req, 400, 'Invalid Link', 'Invalid payment provider.');
      }

      const tokenHash = hashPaymentToken(token);
      const paymentLink = await PaymentLink.findOne({
        tokenHash,
        provider: normalizedProvider,
      });

      if (!paymentLink) {
        return sendPaymentLinkError(res, req, 404, 'Link Not Found', 'Payment link not found.');
      }

      if (paymentLink.status !== 'active' || paymentLink.usedAt) {
        return sendPaymentLinkError(
          res,
          req,
          410,
          'Link No Longer Active',
          'This payment link has already been used or deactivated.',
        );
      }

      const now = Date.now();
      const reusableUrl = await resolveReusableProviderCheckoutUrl(
        paymentLink,
        normalizedProvider
      );
      if (
        !reusableUrl &&
        paymentLink.lastRefreshedAt &&
        now - paymentLink.lastRefreshedAt.getTime() < PAYMENT_LINK_REFRESH_COOLDOWN_MS
      ) {
        return sendPaymentLinkError(
          res,
          req,
          429,
          'Please Wait',
          'Please wait a few seconds and try again.',
        );
      }

      const task = await Task.findById(paymentLink.taskId);
      if (!task) {
        return sendPaymentLinkError(
          res,
          req,
          404,
          'Task Not Found',
          'Task not found for this payment link.',
        );
      }

      if (isPaymentTypeAlreadySettled(task, paymentLink.paymentType)) {
        await PaymentLink.findOneAndUpdate(
          { _id: paymentLink._id, status: 'active', usedAt: null },
          {
            $set: {
              status: 'cancelled',
              'metadata.cancelReason': 'already_paid',
              'metadata.cancelledAt': new Date(),
            },
          },
        );
        return sendPaymentLinkError(
          res,
          req,
          410,
          'Payment Already Completed',
          'This payment has already been completed. This link is no longer active.',
        );
      }

      const providerUrl = await resolveProviderCheckoutUrl(
        paymentLink,
        task,
        normalizedProvider
      );

      if (!providerUrl) {
        return sendPaymentLinkError(
          res,
          req,
          429,
          'Please Wait',
          'Please wait a few seconds and try again.',
        );
      }

      return res.redirect(providerUrl);
    } catch (error) {
      console.error('Error resolving payment link:', error);
      return sendPaymentLinkError(
        res,
        req,
        500,
        'Payment Page Unavailable',
        'We could not open this payment link right now. Please try again shortly.',
      );
    }
  },

  // Update payment status logic in the Stripe webhook handler
  handleStripeWebhook: async (req, res) => {
    const sig = req.headers['stripe-signature'];
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        endpointSecret,
      );
      console.log('Webhook verified:', event.type);
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        const taskId = session.metadata.taskId;
        const paymentLinkId = session.metadata?.paymentLinkId || null;
        const paymentAmountType = session.metadata.paymentAmountType || 'full payment'; // Get payment type from metadata
        if (!taskId) {
          console.error('Task ID missing in session metadata');
          return res.status(400).send('Task ID is required');
        }
        console.log(
          'Stripe webhook received for event:',
          event.type,
          'taskId:',
          taskId,
          'paymentAmountType:',
          paymentAmountType,
        );
        const task = await Task.findById(taskId).populate(
          'items.standardItemId',
        );
        if (!task) {
          console.error(`Task not found for ID: ${taskId}`);
          return res.status(404).send('Task not found');
        }

        if (isPaymentTypeAlreadySettled(task, paymentAmountType)) {
          // Never auto-refund. Block further checkouts and alert if this looks like
          // a different payment than the one already recorded.
          await invalidateSiblingPaymentLinks({
            taskId: task._id,
            paymentType: paymentAmountType,
            excludePaymentLinkId: paymentLinkId,
          });

          let paymentIds = { paymentIntentId: null, ids: [] };
          try {
            paymentIds = await getStripeCheckoutPaymentIdentifiers(session);
          } catch (idError) {
            console.error(
              'Stripe checkout.session.completed: already settled; failed to resolve payment IDs',
              { taskId, sessionId: session.id, error: idError.message },
            );
            return res.status(200).send('Already settled');
          }

          const matchingPayment = paymentIds.ids.length
            ? await PaymentHistory.findOne({
              taskId: task._id,
              paymentType: 'Stripe',
              status: 'success',
              transactionId: { $in: paymentIds.ids },
            }).select('_id transactionId')
            : null;

          if (matchingPayment) {
            console.log(
              'Stripe checkout.session.completed: payment type already settled; same payment already recorded (webhook retry)',
              {
                taskId,
                paymentAmountType,
                sessionId: session.id,
                paymentIntentId: paymentIds.paymentIntentId,
                transactionId: matchingPayment.transactionId,
              },
            );
            return res.status(200).send('Already settled');
          }

          const otherStripePayment = await PaymentHistory.findOne({
            taskId: task._id,
            paymentType: 'Stripe',
            status: 'success',
            ...(paymentIds.ids.length
              ? { transactionId: { $nin: paymentIds.ids } }
              : {}),
          }).select('_id transactionId');

          if (otherStripePayment && paymentIds.paymentIntentId) {
            await notifyAdminsExtraStripePayment(task, {
              sessionId: session.id,
              paymentIntentId: paymentIds.paymentIntentId,
              existingTransactionId: otherStripePayment.transactionId,
            });
            return res.status(200).send('Already settled – extra payment flagged');
          }

          console.warn(
            'Stripe checkout.session.completed: payment type already settled; acknowledging without refund',
            {
              taskId,
              paymentAmountType,
              sessionId: session.id,
              paymentIntentId: paymentIds.paymentIntentId,
            },
          );
          return res.status(200).send('Already settled');
        }

        // Update payment status based on payment type
        if (paymentAmountType === 'deposit') {
          // Deposit paid: mark deposit as Paid, remaining stays Not_Paid, keep overall task as partial
          task.paidAmount.status = 'Paid';
          task.paidAmount.method = task.paidAmount.method || 'online';
          task.remainingAmount.status = task.remainingAmount.status || 'Not_Paid';
          task.paymentStatus = 'partial_Paid';
          // Do NOT auto-complete task on deposit
        } else {
          // Full payment
          task.paidAmount.status = 'Paid';
          task.remainingAmount.status = 'Paid';
          task.paymentStatus = 'Paid';
          if (paymentAmountType === 'remaining') task.paymentMethod = 'payment_link';
          // ❌ NE PAS modifier taskStatus - il reste inchangé
        }

        // Increment coupon usage ONCE after successful Stripe webhook payment
        if (task.couponCode && task.couponUsageIncremented !== true) {
          try {
            // Try to find coupon by ID first, then by code if ID is missing
            let coupon = null;
            if (task.couponId) {
              coupon = await Coupon.findById(task.couponId);
            }

            // If coupon not found by ID, try to find by code
            if (!coupon && task.couponCode) {
              const couponCodeStr = String(task.couponCode).trim().toUpperCase();
              coupon = await Coupon.findOne({ code: couponCodeStr });
              // Update task with couponId if found
              if (coupon) {
                task.couponId = coupon._id;
              }
            }

            if (coupon) {
              const usageBefore = coupon.usageCount;
              await coupon.incrementUsage(task.email || null);
              // Refetch coupon to get updated usageCount
              const updatedCoupon = await Coupon.findById(coupon._id);
              task.couponUsageIncremented = true;
              console.log(`✅ Coupon "${task.couponCode}" usage incremented after Stripe webhook payment: ${usageBefore} → ${updatedCoupon.usageCount}`);
            } else {
              console.warn(`⚠️ Coupon not found for code "${task.couponCode}" in Stripe webhook`);
            }
          } catch (error) {
            console.error('Error incrementing coupon usage after Stripe webhook payment:', error);
            // Don't fail webhook if increment fails
          }
        }

        const amountInCents = session.amount_total;
        const amountInGBP = amountInCents / 100;

        // Get the actual Payment Intent ID or Charge ID (not Checkout Session ID)
        let transactionId = session.payment_intent; // Payment Intent ID (pi_xxx)
        let payerAccount = task.email;
        let cardLast4Digits = null;

        // If payment_intent exists, try to get the Charge ID (ch_xxx) which is the actual transaction ID
        if (transactionId && transactionId.startsWith('pi_')) {
          try {
            const paymentIntent = await stripe.paymentIntents.retrieve(transactionId, {
              expand: ['payment_method']
            });

            // Try to get card details from payment method first (most reliable)
            if (paymentIntent.payment_method) {
              const paymentMethodId = typeof paymentIntent.payment_method === 'string'
                ? paymentIntent.payment_method
                : paymentIntent.payment_method.id;

              try {
                const paymentMethod = await stripe.paymentMethods.retrieve(paymentMethodId);
                if (paymentMethod.card?.last4) {
                  cardLast4Digits = paymentMethod.card.last4;
                }
                if (paymentMethod.billing_details?.email) {
                  payerAccount = paymentMethod.billing_details.email;
                }
              } catch (pmError) {
                console.error('Error retrieving Payment Method:', pmError);
              }
            }

            // Get the charge ID from the latest charge
            if (paymentIntent.latest_charge) {
              // latest_charge can be a string ID or a Charge object
              const chargeId = typeof paymentIntent.latest_charge === 'string'
                ? paymentIntent.latest_charge
                : paymentIntent.latest_charge.id;
              transactionId = chargeId; // Use Charge ID (ch_xxx) as the actual transaction ID

              // Retrieve the charge separately to get full card details (if not already got from payment method)
              if (!cardLast4Digits) {
                try {
                  const charge = await stripe.charges.retrieve(chargeId);
                  if (charge.billing_details?.email && !payerAccount) {
                    payerAccount = charge.billing_details.email;
                  }
                  // Extract last 4 digits of card number
                  if (charge.payment_method_details?.card?.last4) {
                    cardLast4Digits = charge.payment_method_details.card.last4;
                  }
                } catch (chargeError) {
                  console.error('Error retrieving Charge details:', chargeError);
                  // Fall back to payment intent charges if available
                  if (paymentIntent.charges?.data?.[0]) {
                    const charge = paymentIntent.charges.data[0];
                    if (charge.billing_details?.email && !payerAccount) {
                      payerAccount = charge.billing_details.email;
                    }
                    if (charge.payment_method_details?.card?.last4 && !cardLast4Digits) {
                      cardLast4Digits = charge.payment_method_details.card.last4;
                    }
                  }
                }
              } else {
                // Still update transactionId to charge ID even if we already have card details
                transactionId = chargeId;
              }
            }
          } catch (error) {
            console.error('Error retrieving Payment Intent:', error);
            // Fall back to Payment Intent ID if we can't get the Charge ID
            // transactionId already set to session.payment_intent
          }
        } else if (!transactionId) {
          // Fallback: if no payment_intent, use session ID but log a warning
          console.warn('No payment_intent found in checkout session, using session ID as fallback');
          transactionId = session.id; // This would be cs_xxx, not ideal but better than nothing
        }

        await task.save();
        await syncCancelledVanAssignment(task);
        try {
          await syncTaskQuotationLink(task);
        } catch (err) {
          console.error(
            '[Quotation Link] Error syncing quotation link after Stripe webhook:',
            err,
          );
        }
        if (paymentLinkId && mongoose.Types.ObjectId.isValid(paymentLinkId)) {
          await PaymentLink.findOneAndUpdate(
            {
              _id: paymentLinkId,
              provider: 'stripe',
              status: 'active',
              usedAt: null,
            },
            {
              $set: {
                status: 'used',
                usedAt: new Date(),
                activeProviderSessionId: null,
                activeProviderSessionUrl: null,
              },
            },
          );
        }
        await invalidateSiblingPaymentLinks({
          taskId: task._id,
          paymentType: paymentAmountType,
          excludePaymentLinkId: paymentLinkId,
        });
        if (task.email) {
          await syncRepeatCustomerForEmail(task.email);
        }
        console.log('Task payment status updated:', {
          taskId,
          paymentAmountType,
          paymentStatus: task.paymentStatus,
          paidAmountStatus: task.paidAmount.status,
          remainingAmountStatus: task.remainingAmount.status,
        });

        const existingStripePayment = await PaymentHistory.findOne({
          taskId: task._id,
          paymentType: 'Stripe',
          transactionId: String(transactionId),
          status: 'success',
        }).select('_id');

        if (existingStripePayment) {
          console.log(
            'Stripe webhook: PaymentHistory already exists for transaction:',
            transactionId,
          );
          return res.status(200).send('Webhook received');
        }

        await PaymentHistory.create({
          taskId: task._id,
          firstName: task.firstName,
          lastName: task.lastName,
          phoneNumber: task.phoneNumber,
          amount: amountInGBP,
          paymentType: 'Stripe',
          paymentDate: new Date(),
          transactionId: transactionId, // Now uses Charge ID (ch_xxx) when available
          payerAccount,
          cardLast4Digits,
          status: 'success',
          statusMessage: `Payment successful via Stripe. Transaction ID: ${transactionId}. Amount: £${amountInGBP.toFixed(2)}. Payment type: ${paymentAmountType === 'deposit' ? 'Deposit' : paymentAmountType === 'remaining' ? 'Remaining' : 'Full payment'}.`,
        });

        if (task.paymentStatus === 'Paid') {
          firePurchaseConversionUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
          fireMicrosoftAdsPurchaseUpload(task, {
            amount: task.totalPrice,
            conversionDateTime: new Date(),
          });
        }

        // Construire le breakdown complet pour l'email
        const breakdown = task.items.map((item) => ({
          itemDescription: item.standardItemId
            ? item.standardItemId.itemName
            : 'Custom Item',
          quantity: item.quantity || 1,
          price: item.standardItemId
            ? unitPriceForLine(item, item.standardItemId)
            : item.price || 0,
        }));

        breakdown.push(
          { description: 'Total Amount (includes VAT)', amount: amountInGBP },
          { description: 'Payment Method', amount: payerAccount },
        );

        // Envoyer l'email de confirmation
        await sendPaymentConfirmationEmail({
          email: task.email,
          firstName: task.firstName,
          lastName: task.lastName,
          orderId: taskId,
          paymentDate: new Date().toLocaleString(),
          amount: amountInGBP,
          currency: 'GBP',
          paymentType: 'Stripe',
          breakdown,
        });

        // Send notification to admins only
        const notificationMessage = `Payment confirmed for task #${task.orderNumber || taskId}`;
        const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
        for (const admin of adminUsers) {
          if (admin._id) {
            await emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage);
          }
        }

        res.status(200).send('Webhook received');
      } else if (
        event.type === 'checkout.session.async_payment_failed' ||
        event.type === 'checkout.session.expired' ||
        event.type === 'payment_intent.payment_failed'
      ) {
        // Handle payment failures
        try {
          let taskId = null;
          let amountInCents = null;
          let failureReason = null;
          let customerEmail = null;
          let paymentIntentId = null;

          if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
            const session = event.data.object;
            taskId = session.metadata && session.metadata.taskId;
            amountInCents = session.amount_total || null;
            customerEmail = session.customer_details && session.customer_details.email;
            paymentIntentId = session.payment_intent; // Don't fallback to session.id for failed payments
            // If payment_intent is missing, log a warning but still process the failure
            if (!paymentIntentId) {
              console.warn('No payment_intent in failed checkout session, using session ID');
              paymentIntentId = session.id;
            }
            if (event.type === 'checkout.session.async_payment_failed') {
              failureReason = session.last_payment_error
                ? session.last_payment_error.message
                : 'Payment failed during checkout';
            } else {
              failureReason = 'Checkout session expired';
            }
          } else if (event.type === 'payment_intent.payment_failed') {
            const intent = event.data.object;
            paymentIntentId = intent.id;
            amountInCents = intent.amount || null;
            failureReason = intent.last_payment_error && intent.last_payment_error.message;
            // taskId is usually in metadata if you set it when creating the intent
            taskId = intent.metadata && intent.metadata.taskId;
            customerEmail = intent.receipt_email || undefined;
          }

          if (!taskId) {
            console.warn('Stripe failed payment webhook without taskId metadata, skipping email.');
            return res.status(200).send('Ignored – no taskId');
          }

          const task = await Task.findById(taskId);
          if (!task) {
            console.warn(`Stripe failed payment webhook: task not found for ID ${taskId}`);
            return res.status(200).send('Ignored – task not found');
          }

          const amountInGBP = amountInCents != null ? amountInCents / 100 : null;

          // Create PaymentHistory entry for failed payment
          await PaymentHistory.create({
            taskId: task._id,
            firstName: task.firstName,
            lastName: task.lastName,
            phoneNumber: task.phoneNumber,
            amount: amountInGBP != null ? amountInGBP : 0,
            paymentType: 'Stripe',
            paymentDate: new Date(),
            transactionId: paymentIntentId || 'failed',
            payerAccount: task.email || customerEmail,
            status: 'failed',
            errorMessage: failureReason || `Stripe payment failed. Event type: ${event.type}`,
          });

          // Send payment failed email
          await sendPaymentFailedEmail({
            email: task.email || customerEmail,
            firstName: task.firstName,
            lastName: task.lastName,
            orderId: String(task._id),
            amount: amountInGBP != null ? amountInGBP : undefined,
            currency: 'GBP',
            paymentType: 'Stripe',
            reason: failureReason || `Stripe event type: ${event.type}`,
          });

          console.log(`Payment failed email sent for task ${taskId}, event: ${event.type}`);
          return res.status(200).send('Failed payment handled');
        } catch (innerErr) {
          console.error('Error handling Stripe failed payment webhook:', innerErr);
          // Do not fail webhook – just acknowledge
          return res.status(200).send('Failed payment handling error (logged)');
        }
      } else {
        // Log other events but don't process them
        console.log(`Unhandled Stripe webhook event type: ${event.type}`);
        return res.status(200).send('Event ignored');
      }
    } catch (err) {
      console.error(`Webhook error: ${err.message}`);
      res.status(400).send(`Webhook Error: ${err.message}`);
    }
  },

  handlePayPalWebhook: async (req, res) => {
    // Persist webhook events so prod-only issues are debuggable without PayPal console access
    const evt = req.body;
    const paypalEventId =
      evt?.id ||
      evt?.event_id ||
      `${evt?.event_type || 'unknown'}:${evt?.resource?.id || evt?.resource?.supplementary_data?.related_ids?.order_id || Date.now()}`;

    let webhookLog = null;
    try {
      webhookLog = await WebhookEventLog.findOneAndUpdate(
        { provider: 'paypal', eventId: String(paypalEventId) },
        {
          $setOnInsert: {
            provider: 'paypal',
            eventId: String(paypalEventId),
            receivedAt: new Date(),
          },
          $set: {
            eventType: evt?.event_type,
            resourceId: evt?.resource?.id || evt?.resource?.supplementary_data?.related_ids?.order_id || null,
            payload: evt,
            status: 'received',
          },
        },
        { upsert: true, new: true },
      );
    } catch (logErr) {
      console.error('PayPal webhook: failed to persist event log:', logErr?.message || logErr);
      // continue processing even if log fails
    }

    const markWebhook = async (status, extra = {}) => {
      if (!webhookLog?._id) return;
      try {
        await WebhookEventLog.updateOne(
          { _id: webhookLog._id },
          {
            $set: {
              status,
              processedAt: new Date(),
              ...extra,
            },
          },
        );
      } catch (e) {
        console.error('PayPal webhook: failed to update event log:', e?.message || e);
      }
    };

    const safeAck = async (status, message) => {
      await markWebhook(status, message ? { errorMessage: String(message) } : {});
      return res.status(200).send(message || status);
    };

    // Best-effort: resolve orderId for CAPTURE.* events (payloads can vary in production)
    const resolveOrderIdFromCapture = async (capture) => {
      if (!capture) return null;
      let orderId =
        capture?.supplementary_data?.related_ids?.order_id ||
        capture?.supplementary_data?.related_ids?.orderId ||
        capture?.supplementary_data?.related_ids?.orderID ||
        null;

      if (!orderId && capture?.id) {
        try {
          // Fetch capture details to retrieve related order id
          if (paypal?.payments?.CapturesGetRequest) {
            const capGetReq = new paypal.payments.CapturesGetRequest(capture.id);
            const capGetRes = await PayPalClient().execute(capGetReq);
            orderId =
              capGetRes?.result?.supplementary_data?.related_ids?.order_id ||
              capGetRes?.result?.supplementary_data?.related_ids?.orderId ||
              capGetRes?.result?.supplementary_data?.related_ids?.orderID ||
              orderId;
          } else {
            console.warn('PayPal webhook: CapturesGetRequest not available in SDK; cannot resolve orderId from capture id.');
          }
        } catch (e) {
          console.error('PayPal webhook: error resolving orderId from capture id:', e?.message || e);
        }
      }

      return orderId || null;
    };

    try {
      console.log('PayPal webhook:', evt?.event_type, evt?.resource?.id);

      switch (evt.event_type) {
        case 'CHECKOUT.ORDER.APPROVED': {
          const orderId = evt.resource.id;
          const client = PayPalClient();

          const getReq = new paypal.orders.OrdersGetRequest(orderId);
          const getRes = await client.execute(getReq);
          const pu = getRes.result.purchase_units?.[0];
          const customIdRaw = pu?.custom_id; // "<taskId>|<paymentType>|<paymentLinkId>"
          const { taskId: customId, paymentType: paymentTypeMeta, paymentLinkId } = parsePayPalCustomId(customIdRaw);
          const payerEmail = getRes.result.payer?.email_address;
          console.log('PayPal CHECKOUT.ORDER.APPROVED webhook - customIdRaw:', customIdRaw, 'paymentTypeMeta:', paymentTypeMeta);

          if (!customId) {
            console.error('PayPal webhook: Missing custom_id for order:', orderId);
            return await safeAck('ignored', 'Ignored – missing custom_id');
          }

          const task = await Task.findById(customId).populate('items.standardItemId');
          if (!task) {
            console.error('PayPal webhook: Task not found for custom_id:', customId);
            return await safeAck('ignored', 'Ignored – task not found');
          }

          if (isPaymentTypeAlreadySettled(task, paymentTypeMeta)) {
            console.warn(
              'PayPal ORDER.APPROVED: payment type already settled, skipping capture',
              { orderId, taskId: customId, paymentTypeMeta },
            );
            return await safeAck('processed', 'Already settled – capture skipped');
          }

          const capReq = new paypal.orders.OrdersCaptureRequest(orderId);
          capReq.requestBody({});
          const capRes = await client.execute(capReq);

          if (!(capRes.statusCode === 201 || capRes.result.status === 'COMPLETED')) {
            console.error('Capture failed', capRes.statusCode, capRes.result?.status);
            return res.status(500).send('Capture failed');
          }

          // Calculate final price to verify if it's truly a partial payment
          const itemsForCalculation = task.items.map(item => ({
            standardItemId: item.standardItemId?._id || item.standardItemId,
            quantity: item.quantity || 1,
            Objectsposition: item.Objectsposition || 'Outside',
            price: item.price,
            positionFeeInside: item.positionFeeInside,
            positionFeeDismantling: item.positionFeeDismantling,
            positionFee: item.positionFee,
            customPrice: item.customPrice
          }));

          const objectsForCalculation = task.items
            .filter(item => !item.standardItemId)
            .map(item => ({
              object: item.object,
              quantity: item.quantity || 1,
              price: item.price
            }));

          const { totalPrice: calculatedTotalPrice } = await calculateTotalPrice({
            items: itemsForCalculation,
            objects: objectsForCalculation,
            customDiscountPercent: task.customDiscountPercent,
            discountType: task.discountType,
            hasDiscount: task.hasDiscount,
            createdByType: task.createdByType,
            adminEditingEnabled: task.adminEditingEnabled === true,
            available: task.available,
            applyMinFee: task.applyMinFee,
            couponCode: task.couponCode,
            customerEmail: task.email || null,
            skipCouponValidation: true,
          });

          const cap = capRes.result.purchase_units[0].payments.captures[0];
          const amountInGBP = Number(cap.amount.value);
          const finalPrice = calculatedTotalPrice;

          // Update based on payment type - verify it's truly a partial payment (like Stripe)
          if (paymentTypeMeta === 'deposit') {
            // Deposit paid: mark deposit as Paid, remaining stays Not_Paid, keep overall task as partial
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.paidAmount.status = 'Paid';
            task.paidAmount.method = task.paidAmount.method || 'online';
            task.remainingAmount.status = task.remainingAmount.status || 'Not_Paid';
            task.paymentStatus = 'partial_Paid';
            // Do NOT auto-complete task on deposit
          } else if (paymentTypeMeta === 'remaining' && amountInGBP < finalPrice) {
            // Remaining balance payment
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.remainingAmount.amount = amountInGBP;
            task.remainingAmount.status = 'Paid';
            task.remainingAmount.method = task.remainingAmount.method || 'online';
            task.paymentStatus = 'Paid';
            task.paymentMethod = 'payment_link';
            // If paidAmount wasn't set before, set it to 0
            if (!task.paidAmount.amount) {
              task.paidAmount.amount = 0;
            }
          } else {
            // Full payment (including when amountInGBP === finalPrice or paymentTypeMeta is 'total')
            task.paymentStatus = 'Paid';
            // ❌ NE PAS modifier taskStatus - il reste inchangé
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.paidAmount.amount = amountInGBP;
            task.paidAmount.status = 'Paid';
            task.paidAmount.method = task.paidAmount.method || 'online';
            task.remainingAmount.amount = 0;
            task.remainingAmount.status = 'Paid';
          }

          // Increment coupon usage ONCE after successful PayPal webhook payment
          if (task.couponId && task.couponCode && task.couponUsageIncremented !== true) {
            try {
              const coupon = await Coupon.findById(task.couponId);
              if (coupon) {
                const usageBefore = coupon.usageCount;
                await coupon.incrementUsage(task.email || null);
                // Refetch coupon to get updated usageCount
                const updatedCoupon = await Coupon.findById(task.couponId);
                task.couponUsageIncremented = true;
                console.log(`✅ Coupon "${task.couponCode}" usage incremented after PayPal webhook payment: ${usageBefore} → ${updatedCoupon.usageCount}`);
              }
            } catch (error) {
              console.error('Error incrementing coupon usage after PayPal webhook payment:', error);
              // Don't fail webhook if increment fails
            }
          }

          await task.save();
          await syncCancelledVanAssignment(task);
          try {
            await syncTaskQuotationLink(task);
          } catch (err) {
            console.error(
              '[Quotation Link] Error syncing quotation link after PayPal webhook:',
              err,
            );
          }
          if (paymentLinkId && mongoose.Types.ObjectId.isValid(paymentLinkId)) {
            await PaymentLink.findOneAndUpdate(
              {
                _id: paymentLinkId,
                provider: 'paypal',
                status: 'active',
                usedAt: null,
              },
              {
                $set: {
                  status: 'used',
                  usedAt: new Date(),
                  activeProviderSessionId: null,
                  activeProviderSessionUrl: null,
                },
              },
            );
            await invalidateSiblingPaymentLinks({
              taskId: task._id,
              paymentType: paymentTypeMeta,
              excludePaymentLinkId: paymentLinkId,
            });
          }
          if (task.email) {
            await syncRepeatCustomerForEmail(task.email);
          }

          // Idempotency: do not duplicate PaymentHistory if PayPal retries webhooks
          const existingSuccess = await PaymentHistory.findOne({
            paymentType: 'PayPal',
            transactionId: String(cap.id),
            status: 'success',
          }).select('_id');

          if (!existingSuccess) {
            await PaymentHistory.create({
              taskId: task._id,
              firstName: task.firstName,
              lastName: task.lastName,
              phoneNumber: task.phoneNumber,
              amount: Number(cap.amount.value), // store in GBP consistently
              currency: cap.amount.currency_code,
              paymentType: 'PayPal',
              paymentDate: new Date(cap.create_time),
              transactionId: cap.id,
              payerAccount: payerEmail || `PayPal ${cap.id}`,
              status: 'success',
              statusMessage: `Payment successful via PayPal. Transaction ID: ${cap.id}. Amount: ${cap.amount.currency_code} ${cap.amount.value}. Payment type: ${paymentTypeMeta === 'deposit' ? 'Deposit' : paymentTypeMeta === 'remaining' ? 'Remaining' : 'Full payment'}.`,
            });
          } else {
            console.log('PayPal webhook: PaymentHistory already exists for transaction:', cap.id);
          }

          if (task.paymentStatus === 'Paid') {
            firePurchaseConversionUpload(task, {
              amount: task.totalPrice,
              conversionDateTime: new Date(cap.create_time),
            });
            fireMicrosoftAdsPurchaseUpload(task, {
              amount: task.totalPrice,
              conversionDateTime: new Date(cap.create_time),
            });
          }

          // fire-and-forget the email (don't block webhook)
          if (!existingSuccess) {
            sendPaymentConfirmationEmail({
              email: task.email, firstName: task.firstName, lastName: task.lastName,
              orderId: String(task._id), paymentDate: new Date().toLocaleString(),
              amount: Number(cap.amount.value), currency: cap.amount.currency_code,
              paymentType: 'PayPal',
              breakdown: task.items.map(i => ({
                itemDescription: i.standardItemId ? i.standardItemId.itemName : i.object,
                quantity: i.quantity || 1,
                price: i.standardItemId ? unitPriceForLine(i, i.standardItemId) : i.price || 0,
              })),
            }).catch(console.error);
          }

          await markWebhook('processed', { meta: { orderId, taskId: String(task._id), transactionId: String(cap.id) } });
          return res.status(200).send('Captured');
        }

        case 'PAYMENT.CAPTURE.COMPLETED': {
          const capture = evt.resource;
          const orderId = await resolveOrderIdFromCapture(capture);
          if (!orderId) {
            console.error('PayPal webhook: Missing order id on capture payload. capture.id:', capture?.id);
            return await safeAck('ignored', 'Ignored – missing order id on capture');
          }

          const client = PayPalClient();
          const getReq = new paypal.orders.OrdersGetRequest(orderId);
          const getRes = await client.execute(getReq);
          const pu = getRes.result.purchase_units?.[0];
          const customIdRaw = pu?.custom_id;
          const { taskId: customId, paymentType: paymentTypeMeta, paymentLinkId } = parsePayPalCustomId(customIdRaw);
          const payerEmail = getRes.result.payer?.email_address;
          console.log('PayPal PAYMENT.CAPTURE.COMPLETED webhook - customIdRaw:', customIdRaw, 'paymentTypeMeta:', paymentTypeMeta, 'amountInGBP:', Number(capture.amount.value));
          if (!customId) {
            console.error('PayPal webhook: Missing custom_id for order:', orderId);
            return await safeAck('ignored', 'Ignored – missing custom_id');
          }

          const task = await Task.findById(customId).populate('items.standardItemId');
          if (!task) {
            console.error('PayPal webhook: Task not found for custom_id:', customId);
            return await safeAck('ignored', 'Ignored – task not found');
          }

          if (isPaymentTypeAlreadySettled(task, paymentTypeMeta)) {
            console.log(
              'PayPal CAPTURE.COMPLETED: payment type already settled, skipping',
              { orderId, taskId: customId, paymentTypeMeta },
            );
            return await safeAck('processed', 'Already settled');
          }

          // Calculate final price to verify if it's truly a partial payment
          const itemsForCalculation = task.items.map(item => ({
            standardItemId: item.standardItemId?._id || item.standardItemId,
            quantity: item.quantity || 1,
            Objectsposition: item.Objectsposition || 'Outside',
            price: item.price,
            positionFeeInside: item.positionFeeInside,
            positionFeeDismantling: item.positionFeeDismantling,
            positionFee: item.positionFee,
            customPrice: item.customPrice
          }));

          const objectsForCalculation = task.items
            .filter(item => !item.standardItemId)
            .map(item => ({
              object: item.object,
              quantity: item.quantity || 1,
              price: item.price
            }));

          const { totalPrice: calculatedTotalPrice } = await calculateTotalPrice({
            items: itemsForCalculation,
            objects: objectsForCalculation,
            customDiscountPercent: task.customDiscountPercent,
            discountType: task.discountType,
            hasDiscount: task.hasDiscount,
            createdByType: task.createdByType,
            adminEditingEnabled: task.adminEditingEnabled === true,
            available: task.available,
            applyMinFee: task.applyMinFee,
            couponCode: task.couponCode,
            customerEmail: task.email || null,
            skipCouponValidation: true,
          });

          const amountInGBP = Number(capture.amount.value);
          const finalPrice = calculatedTotalPrice;

          // Update based on payment type - verify it's truly a partial payment (like Stripe)
          if (paymentTypeMeta === 'deposit') {
            // Deposit paid: mark deposit as Paid, remaining stays Not_Paid, keep overall task as partial
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.paidAmount.status = 'Paid';
            task.paidAmount.method = task.paidAmount.method || 'online';
            task.remainingAmount.status = task.remainingAmount.status || 'Not_Paid';
            task.paymentStatus = 'partial_Paid';
            // Do NOT auto-complete task on deposit
          } else if (paymentTypeMeta === 'remaining' && amountInGBP < finalPrice) {
            // Remaining balance payment
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.remainingAmount.amount = amountInGBP;
            task.remainingAmount.status = 'Paid';
            task.remainingAmount.method = task.remainingAmount.method || 'online';
            task.paymentStatus = 'Paid';
            task.paymentMethod = 'payment_link';
            // If paidAmount wasn't set before, set it to 0
            if (!task.paidAmount.amount) {
              task.paidAmount.amount = 0;
            }
          } else {
            // Full payment (including when amountInGBP === finalPrice or paymentTypeMeta is 'total')
            task.paymentStatus = 'Paid';
            // ❌ NE PAS modifier taskStatus - il reste inchangé
            task.paidAmount = task.paidAmount || {};
            task.remainingAmount = task.remainingAmount || {};
            task.paidAmount.amount = amountInGBP;
            task.paidAmount.status = 'Paid';
            task.paidAmount.method = task.paidAmount.method || 'online';
            task.remainingAmount.amount = 0;
            task.remainingAmount.status = 'Paid';
          }

          // Increment coupon usage ONCE after successful PayPal webhook payment (PAYMENT.CAPTURE.COMPLETED)
          if (task.couponCode && task.couponUsageIncremented !== true) {
            try {
              // Try to find coupon by ID first, then by code if ID is missing
              let coupon = null;
              if (task.couponId) {
                coupon = await Coupon.findById(task.couponId);
              }

              // If coupon not found by ID, try to find by code
              if (!coupon && task.couponCode) {
                const couponCodeStr = String(task.couponCode).trim().toUpperCase();
                coupon = await Coupon.findOne({ code: couponCodeStr });
                // Update task with couponId if found
                if (coupon) {
                  task.couponId = coupon._id;
                }
              }

              if (coupon) {
                const usageBefore = coupon.usageCount;
                await coupon.incrementUsage(task.email || null);
                // Refetch coupon to get updated usageCount
                const updatedCoupon = await Coupon.findById(coupon._id);
                task.couponUsageIncremented = true;
                console.log(`✅ Coupon "${task.couponCode}" usage incremented after PayPal webhook payment (CAPTURE.COMPLETED): ${usageBefore} → ${updatedCoupon.usageCount}`);
              } else {
                console.warn(`⚠️ Coupon not found for code "${task.couponCode}" in PayPal webhook`);
              }
            } catch (error) {
              console.error('Error incrementing coupon usage after PayPal webhook payment:', error);
              // Don't fail webhook if increment fails
            }
          }

          await task.save();
          await syncCancelledVanAssignment(task);
          try {
            await syncTaskQuotationLink(task);
          } catch (err) {
            console.error(
              '[Quotation Link] Error syncing quotation link after PayPal CAPTURE webhook:',
              err,
            );
          }
          if (paymentLinkId && mongoose.Types.ObjectId.isValid(paymentLinkId)) {
            await PaymentLink.findOneAndUpdate(
              {
                _id: paymentLinkId,
                provider: 'paypal',
                status: 'active',
                usedAt: null,
              },
              {
                $set: {
                  status: 'used',
                  usedAt: new Date(),
                },
              },
            );
            await invalidateSiblingPaymentLinks({
              taskId: task._id,
              paymentType: paymentTypeMeta,
              excludePaymentLinkId: paymentLinkId,
            });
          }
          if (task.email) {
            await syncRepeatCustomerForEmail(task.email);
          }

          const payerAccount =
            capture.payer?.email_address ||
            `PayPal ID: ${capture.payer?.payer_id}`;
          const paymentDate = new Date(capture.create_time);

          // Créer une entrée dans PaymentHistory
          const existingSuccess = await PaymentHistory.findOne({
            paymentType: 'PayPal',
            transactionId: String(capture.id),
            status: 'success',
          }).select('_id');

          if (!existingSuccess) {
            await PaymentHistory.create({
              taskId: task._id,
              firstName: task.firstName,
              lastName: task.lastName,
              phoneNumber: task.phoneNumber,
              amount: Number(capture.amount.value), // GBP
              currency: capture.amount.currency_code,
              paymentType: 'PayPal',
              paymentDate: new Date(capture.create_time),
              transactionId: capture.id,
              payerAccount: payerEmail || `PayPal ${capture.id}`,
              status: 'success',
              statusMessage: `Payment captured successfully via PayPal. Transaction ID: ${capture.id}. Amount: ${capture.amount.currency_code} ${capture.amount.value}. Payment type: ${paymentTypeMeta === 'deposit' ? 'Deposit' : paymentTypeMeta === 'remaining' ? 'Remaining' : 'Full payment'}.`,
            });
          } else {
            console.log('PayPal webhook: PaymentHistory already exists for transaction:', capture.id);
          }

          if (task.paymentStatus === 'Paid') {
            firePurchaseConversionUpload(task, {
              amount: task.totalPrice,
              conversionDateTime: paymentDate,
            });
            fireMicrosoftAdsPurchaseUpload(task, {
              amount: task.totalPrice,
              conversionDateTime: paymentDate,
            });
          }

          // fire-and-forget customer email (same behavior as CHECKOUT.ORDER.APPROVED)
          if (!existingSuccess) {
            sendPaymentConfirmationEmail({
              email: task.email, firstName: task.firstName, lastName: task.lastName,
              orderId: String(task._id), paymentDate: new Date().toLocaleString(),
              amount: Number(capture.amount.value), currency: capture.amount.currency_code,
              paymentType: 'PayPal',
              breakdown: task.items.map(i => ({
                itemDescription: i.standardItemId ? i.standardItemId.itemName : i.object,
                quantity: i.quantity || 1,
                price: i.standardItemId ? unitPriceForLine(i, i.standardItemId) : i.price || 0,
              })),
            }).catch(console.error);
          }

          // Send notification to admins only
          const notificationMessage = `Payment confirmed for task #${task.orderNumber || task._id}`;
          const adminUsers = await User.find({ roleType: 'Admin' }).select('_id');
          for (const admin of adminUsers) {
            if (admin._id) {
              await emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage);
            }
          }

          await markWebhook('processed', { meta: { orderId, taskId: String(task._id), transactionId: String(capture.id) } });
          return res.status(200).send('Processed');
        }

        // Handle failed/denied PayPal captures – send failed-payment email only
        case 'PAYMENT.CAPTURE.DENIED':
        case 'PAYMENT.CAPTURE.REVERSED': {
          try {
            const capture = evt.resource;
            const orderId = await resolveOrderIdFromCapture(capture);
            if (!orderId) return await safeAck('ignored', 'Ignored – no order id');

            const client = PayPalClient();
            const getReq = new paypal.orders.OrdersGetRequest(orderId);
            const getRes = await client.execute(getReq);
            const pu = getRes.result.purchase_units?.[0];
            const customIdRaw = pu?.custom_id;
            const { taskId: customId } = parsePayPalCustomId(customIdRaw);
            const payerEmail = getRes.result.payer?.email_address;

            if (!customId) return await safeAck('ignored', 'Ignored – no custom_id');

            const task = await Task.findById(customId);
            if (!task) return await safeAck('ignored', 'Ignored – task not found');

            const amountValue = capture?.amount?.value;
            const currencyCode = capture?.amount?.currency_code || 'GBP';
            const failureReason =
              capture?.status_details?.reason ||
              capture?.reason ||
              `PayPal event type: ${evt.event_type}`;

            // Create PaymentHistory entry for failed payment
            await PaymentHistory.create({
              taskId: task._id,
              firstName: task.firstName,
              lastName: task.lastName,
              phoneNumber: task.phoneNumber,
              amount: amountValue != null ? Number(amountValue) : 0,
              currency: currencyCode,
              paymentType: 'PayPal',
              paymentDate: new Date(),
              transactionId: capture?.id || 'failed',
              payerAccount: payerEmail || task.email,
              status: 'failed',
              errorMessage: failureReason || `PayPal payment ${evt.event_type}`,
            });

            await sendPaymentFailedEmail({
              email: task.email || payerEmail,
              firstName: task.firstName,
              lastName: task.lastName,
              orderId: String(task._id),
              amount: amountValue != null ? Number(amountValue) : undefined,
              currency: currencyCode,
              paymentType: 'PayPal',
              reason: failureReason,
            });

            await markWebhook('processed', { meta: { orderId, taskId: String(task._id), transactionId: String(capture?.id || '') } });
            return res.status(200).send('PayPal failed payment handled');
          } catch (err) {
            console.error('Error handling PayPal failed payment webhook:', err);
            await markWebhook('error', { errorMessage: String(err?.message || err) });
            return res.status(200).send('PayPal failed payment handling error (logged)');
          }
        }

        default:
          return await safeAck('ignored', 'Ignored');
      }
    } catch (err) {
      console.error('PayPal webhook error:', err);
      await markWebhook('error', { errorMessage: String(err?.message || err) });
      return res.status(200).send('Webhook processing failed (logged)');
    }
  },

  sendBookingConfirmation: async (req, res) => {
    const { taskId } = req.params;

    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      await sendBookingConfirmationEmail(taskId);

      res.status(200).json({
        message: 'Booking confirmation email sent successfully',
        task,
      });
    } catch (error) {
      console.error('Error sending booking confirmation:', error);
      res.status(500).json({
        message: 'Failed to send booking confirmation',
        error: error.message,
      });
    }
  },

  sendInvoice: async (req, res) => {
    const { taskId } = req.params;
    let subtotal = 0;
    let percentageDiscount = 0;
    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      // console.log('task', task.items);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Check if task is refunded or partially refunded
      const isRefunded = task.paymentStatus === 'refunded' || task.paymentStatus === 'partial_Refunded';

      // Calculate total refunded amount from PaymentHistory
      const PaymentHistory = require('../models/PaymentHistory');
      let totalRefundedAmount = 0;
      let refundInfo = null;

      if (isRefunded) {
        const paymentHistories = await PaymentHistory.find({ taskId: task._id });
        totalRefundedAmount = paymentHistories.reduce((sum, ph) => {
          return sum + (ph.refundedTotalGBP || 0);
        }, 0);

        const isFullRefund = task.paymentStatus === 'refunded';
        refundInfo = {
          isRefund: true,
          refundAmount: totalRefundedAmount,
          isFullRefund: isFullRefund
        };
      }

      // Ensure directory exists
      const dirPath = path.join(__dirname, '../generated');
      if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath);

      const fileName = `invoice-${task.orderNumber}.pdf`;
      const filePath = path.join(dirPath, fileName);

      // Generate the official invoice PDF with refund info if applicable
      await generateOfficialInvoicePDF(task, filePath, refundInfo);

      // Email content in branded design
      const depositAmount = task.paidAmount?.amount || 0;
      const remainingAmount = task.remainingAmount?.amount || (task.totalPrice - depositAmount);
      const isPartialPaid = task.paymentStatus === 'partial_Paid';

      // Get payment method from PaymentHistory or task
      const latestPayment = await PaymentHistory.findOne({ taskId: task._id })
        .sort({ paymentDate: -1 });
      const paymentMethod = latestPayment?.paymentType || task.paidAmount?.method || task.paymentMethod || 'Online Payment';
      const subtotalBeforeDiscount = task.totalPrice;

      // Calculate item discount total for perItem discounts
      let itemDiscountTotal = 0;
      let originalSubtotalBeforePerItemDiscounts = 0; // Track original subtotal before per-item discounts

      // Calculate subtotal and handle discounts based on discountType
      task.items.forEach((item) => {
        let itemPrice = 0;
        let positionFee = 0; // Declare positionFee at the proper scope

        if (item.standardItemId) {
          itemPrice = unitPriceForLine(item, item.standardItemId);
          positionFee = positionFeeForLine(item, item.standardItemId);
        } else {
          // Custom items use their own price
          itemPrice = Number(item.price);
        }

        const quantity = Number(item.quantity) || 1;

        // Calculate total: (itemPrice * quantity) + (positionFee * quantity)
        let finalItemTotal;
        let originalItemTotal;

        if (item.standardItemId) {
          // For standard items: (itemPrice * quantity) + (positionFee * quantity)
          originalItemTotal = (itemPrice * quantity) + (positionFee * quantity);
          finalItemTotal = originalItemTotal;
        } else {
          // For custom items: itemPrice * quantity (no position fee)
          originalItemTotal = itemPrice * quantity;
          finalItemTotal = originalItemTotal;
        }

        // Track original subtotal BEFORE per-item discounts
        originalSubtotalBeforePerItemDiscounts += originalItemTotal;

        // Handle item-specific discount only if hasDiscount is true and discountType is "perItem"
        if (
          task.hasDiscount &&
          task.discountType === 'perItem' &&
          item.customPrice
        ) {
          let customPrice = Number(item.customPrice);

          if (item.standardItemId) {
            // For standard items with discount: (customPrice * quantity) + (positionFee * quantity)
            finalItemTotal = (customPrice * quantity) + (positionFee * quantity);
            // Calculate discount: (originalPrice - customPrice) * quantity
            itemDiscountTotal += (itemPrice - customPrice) * quantity;
          } else {
            // For custom items with discount: customPrice * quantity
            finalItemTotal = customPrice * quantity;
            // Calculate discount: (originalPrice - customPrice) * quantity
            itemDiscountTotal += (itemPrice - customPrice) * quantity;
          }
        }

        subtotal += finalItemTotal;
        console.log(
          'Invoice Item:',
          item.standardItemId?.itemName || item.object,
          'Base Price:',
          itemPrice,
          'Position Fee:',
          positionFee,
          'Quantity:',
          quantity,
          'FinalItemTotal:',
          finalItemTotal,
          'Formula:',
          item.standardItemId ? `(${itemPrice} × ${quantity}) + (${positionFee} × ${quantity}) = ${finalItemTotal}` : `${itemPrice} × ${quantity} = ${finalItemTotal}`
        );
      });

      // Capture subtotal before any percentage discount, 10% discount, or minimum price adjustments
      // For per-item discounts, use the original subtotal before per-item discounts were applied
      // For other cases, use the current subtotal
      const subtotalBeforeDiscounts = (task.hasDiscount && task.discountType === 'perItem')
        ? originalSubtotalBeforePerItemDiscounts
        : subtotal;

      // Calculate 10% discount if task is created by public, all items are 'Outside', and available === 'AnyTime'
      // Skip when a coupon is present — coupon and Outside/AnyTime 10% do not stack
      const isAvailableAnyTime = task.available === 'AnyTime';
      const isCreatedByPublic = usesPublicAutomaticPricing(task);
      const hasItems = task.items && task.items.length > 0;
      const allItemsOutside = hasItems && task.items.every((i) => i.Objectsposition === 'Outside');
      const hasCouponOnTask = Boolean(task.couponCode);
      const hasBasketOffer = isBasketPercentageDiscount(
        task.hasDiscount,
        task.discountType,
        task.customDiscountPercent,
      );

      let automaticDiscount10Percent = 0;
      if (isAvailableAnyTime && isCreatedByPublic && hasItems && allItemsOutside && !hasCouponOnTask && !hasBasketOffer) {
        console.log('✅ Applying 10% discount for Outside items with AnyTime and public type in invoice email');
        automaticDiscount10Percent = subtotal * 0.1;
        subtotal *= 0.9;
      }

      // Handle percentage discount on total only if hasDiscount is true and discountType is "percentage"
      // Note: Percentage discount is calculated AFTER the 10% automatic discount is applied
      if (
        task.hasDiscount &&
        task.discountType === 'percentage' &&
        task.customDiscountPercent > 0
      ) {
        percentageDiscount = (subtotal * task.customDiscountPercent) / 100;
      }

      // Handle coupon discount if exists
      let couponDiscount = 0;
      let couponCode = null;
      let couponPercentage = 0;
      let couponDiscountType = 'percentage';
      let couponDiscountValue = 0;
      if (task.couponCode) {
        try {
          // Do not re‑validate in the send-invoice flow; we just reflect the coupon
          // that was used when the task total was originally calculated.
          const normalizedCouponCode = String(task.couponCode).trim().toUpperCase();
          const coupon = await Coupon.findOne({ code: normalizedCouponCode });
          if (coupon) {
            couponCode = coupon.code;

            if (coupon.type === 'custom') {
              couponDiscountType = coupon.discountType;
              couponDiscountValue = coupon.discountValue;
              if (coupon.discountType === 'percentage') {
                couponPercentage = coupon.discountValue;
                couponDiscount = (subtotal * couponPercentage) / 100;
              } else if (coupon.discountType === 'amount') {
                couponPercentage = 0;
                couponDiscount = coupon.discountValue;
              }
            } else {
              // Random coupon – treat as percentage on current subtotal
              couponDiscountType = 'percentage';
              couponDiscountValue = coupon.percentage;
              couponPercentage = coupon.percentage;
              couponDiscount = (subtotal * couponPercentage) / 100;
            }

            subtotal -= couponDiscount;
          } else {
            console.warn(`Coupon code "${normalizedCouponCode}" not found in database for task ${task.orderNumber}`);
          }
        } catch (error) {
          console.error('Error fetching coupon for invoice:', error);
        }
      }

      // Apply minimum price (before VAT) - if under £37.5, make it £37.5
      // When total is under £37.5, the full payment becomes £45 (this is a complete payment, not partial)
      // Skip minimum price enforcement if created by Admin, UNLESS applyMinFee is true
      const MIN_BASE_AMOUNT = 37.5;
      const enforceMinimumPrice = !usesAdminPricing(task) || task.applyMinFee === true;
      let callOutFee = 0;
      let showCallOutFeeRow = false;

      // Calculate subtotal after all discounts (including percentage discount) for minimum price check
      const subtotalAfterAllDiscounts = subtotal - percentageDiscount;

      if (enforceMinimumPrice && subtotalAfterAllDiscounts < MIN_BASE_AMOUNT) {
        // Calculate callout fee: difference between minimum and subtotal after all discounts
        callOutFee = MIN_BASE_AMOUNT - subtotalAfterAllDiscounts;
        showCallOutFeeRow = true;
        // Set subtotal to minimum, then percentage discount will be subtracted later
        subtotal = MIN_BASE_AMOUNT;
      }

      // Sunday fee (+£50 before VAT)
      let showSundayFeeRow = false;
      const isSundayInvoice =
        task.date instanceof Date &&
        !isNaN(task.date.getTime()) &&
        typeof task.date.getDay === 'function' &&
        task.date.getDay() === 0;
      if (isSundayInvoice && (usesPublicAutomaticPricing(task) || task.applySundayFee === true)) {
        showSundayFeeRow = true;
        subtotal += 50;
      }

      const discountedSubtotal = subtotal - percentageDiscount;
      const vat = discountedSubtotal * 0.2;
      const total = discountedSubtotal + vat;
      console.log(
        'total',
        total,
        'vat',
        vat,
        'subtotal:',
        subtotal,
        'percentageDiscount',
        percentageDiscount,
      );
      // // Read the template file
      // const templatePath = path.join(
      //   __dirname,
      //   '../public/templates/invoiceConfirmation.html',
      // );
      // let template = fs.readFileSync(templatePath, 'utf8');

      // // Replace template variables
      // template = template.replace('{{firstName}}', task.firstName);
      // template = template.replace('{{lastName}}', task.lastName);
      // template = template.replace('{{orderNumber}}', task.orderNumber);
      // template = template.replace('{{totalPrice}}', task.totalPrice.toFixed(2));

      // // Handle conditional content for partial payment
      // if (isPartialPaid) {
      //   const paymentDetails = `
      //     <p>Payment Details:</p>
      //     <ul>
      //       ${
      //         discountAmount > 0
      //           ? `<li>Discount (${
      //               task.customDiscountPercent
      //             }%): -£${discountAmount.toFixed(2)}</li>`
      //           : ''
      //       }
      //       <li>VAT (20%): £${vat.toFixed(2)}</li>
      //       <li>Total Amount (Including VAT): £${total.toFixed(2)}</li>
      //     </ul>
      //     <p>Please settle the remaining balance at your earliest convenience.</p>`;

      //   template = template.replace('{{#if isPartialPaid}}', '');
      //   template = template.replace('{{/if}}', '');
      //   template = template.replace('{{#if hasDiscount}}', '');
      //   template = template.replace('{{/if}}', '');
      //   template = template.replace(
      //     '{{customDiscountPercent}}',
      //     task.customDiscountPercent,
      //   );
      //   template = template.replace(
      //     '{{discountAmount}}',
      //     discountAmount.toFixed(2),
      //   );
      //   template = template.replace('{{vat}}', vat.toFixed(2));
      //   template = template.replace('{{total}}', total.toFixed(2));

      //   // Replace the conditional blocks with actual content
      //   template = template.replace(
      //     /{{#if isPartialPaid}}[\s\S]*?{{else}}[\s\S]*?{{\/if}}/g,
      //     paymentDetails,
      //   );
      // } else {
      //   // Remove conditional blocks for non-partial payment
      //   template = template.replace(
      //     /{{#if isPartialPaid}}[\s\S]*?{{else}}([\s\S]*?){{\/if}}/g,
      //     '$1',
      //   );
      //   template = template.replace(/{{#if hasDiscount}}[\s\S]*?{{\/if}}/g, '');
      // }
      const templatePath = path.join(
        __dirname,
        '../public/templates/invoiceConfirmation.html',
      );
      const templateSource = fs.readFileSync(templatePath, 'utf8');
      const template = Handlebars.compile(templateSource);

      // Create coupon label for display
      let couponLabel = '';
      if (couponCode && couponDiscount > 0) {
        if (couponDiscountType === 'amount') {
          couponLabel = `Coupon Discount: (${couponCode} - £${couponDiscountValue.toFixed(2)})`;
        } else {
          couponLabel = `Coupon Discount: (${couponCode} - ${couponPercentage}%)`;
        }
      }

      const emailContent = template({
        firstName: task.firstName,
        lastName: task.lastName,
        orderNumber: task.orderNumber,
        totalPrice: total.toFixed(2),
        hasDiscount: task.hasDiscount && (task.customDiscountPercent > 0 || task.discountType === 'perItem'),
        hasAutomaticDiscount: automaticDiscount10Percent > 0,
        automaticDiscountAmount: automaticDiscount10Percent.toFixed(2),
        isPerItemDiscount: task.hasDiscount && task.discountType === 'perItem',
        discountType: task.discountType || 'percentage',
        customDiscountPercent: task.customDiscountPercent,
        discountAmount: percentageDiscount.toFixed(2),
        itemDiscountAmount: itemDiscountTotal.toFixed(2),
        hasCoupon: couponCode && couponDiscount > 0,
        couponCode: couponCode || '',
        couponPercentage: couponPercentage || 0,
        couponDiscount: couponDiscount.toFixed(2),
        couponLabel: couponLabel,
        subtotal: subtotalBeforeDiscounts.toFixed(2),
        vat: vat.toFixed(2),
        total: total.toFixed(2),
        isPartialPaid: isPartialPaid,
        depositAmount: depositAmount.toFixed(2),
        remainingAmount: remainingAmount.toFixed(2),
        paymentMethod: paymentMethod,
        showCallOutFeeRow: showCallOutFeeRow,
        callOutFee: callOutFee.toFixed(2),
        showSundayFeeRow: showSundayFeeRow,
        sundayFee: '50.00',
      });
      // Send the email with the generated PDF as attachment
      await transporter.sendMail({
        from: `"London Waste Management" <${process.env.EMAIL_USER}>`,
        to: task.email,
        subject: addStagingToSubject(`Invoice for Order #${task.orderNumber}`),
        html: addStagingBanner(emailContent),
        attachments: [{ filename: fileName, path: filePath }],
      });

      // Clean up
      fs.unlinkSync(filePath);

      res.status(200).json({
        message: 'Invoice sent successfully',
        task,
      });
    } catch (error) {
      console.error('Error sending invoice:', error);
      res.status(500).json({
        message: 'Failed to send invoice',
        error: error.message,
      });
    }
  },

  downloadInvoice: async (req, res) => {
    const { taskId } = req.params;
    try {
      const task = await Task.findById(taskId).populate('items.standardItemId');
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Ensure directory exists
      const dirPath = path.join(__dirname, '../generated');
      if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath);

      const fileName = `invoice-${task.orderNumber}.pdf`;
      const filePath = path.join(dirPath, fileName);

      // Check if task is refunded or partially refunded
      const isRefunded = task.paymentStatus === 'refunded' || task.paymentStatus === 'partial_Refunded';
      const PaymentHistory = require('../models/PaymentHistory');
      let totalRefundedAmount = 0;
      let refundInfo = null;

      if (isRefunded) {
        const paymentHistories = await PaymentHistory.find({ taskId: task._id });
        totalRefundedAmount = paymentHistories.reduce((sum, ph) => {
          return sum + (ph.refundedTotalGBP || 0);
        }, 0);

        const isFullRefund = task.paymentStatus === 'refunded';
        refundInfo = {
          isRefund: true,
          refundAmount: totalRefundedAmount,
          isFullRefund: isFullRefund
        };
      }

      // Always generate the official invoice PDF with refund info if applicable
      // This ensures the PDF reflects the latest task data
      await generateOfficialInvoicePDF(task, filePath, refundInfo);

      // Send the PDF file for download
      res.download(filePath, fileName, (err) => {
        if (err) {
          console.error('Error downloading invoice:', err);
          if (!res.headersSent) {
            res.status(500).json({
              message: 'Failed to download invoice',
              error: err.message,
            });
          }
        }
      });
    } catch (error) {
      console.error('Error downloading invoice:', error);
      res.status(500).json({
        message: 'Failed to download invoice',
        error: error.message,
      });
    }
  },

  // Lock a task
  lockTask: async (req, res) => {
    const { taskId } = req.params;
    const userId = req.user?.id;

    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
    }

    try {
      // Check if task exists
      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      // Check if task is already locked
      const existingLock = await OrderLock.findOne({ taskId });
      if (existingLock) {
        if (existingLock.lockedBy === userId) {
          // If locked by same user, extend the lock
          existingLock.expiresAt = new Date(Date.now() + LOCK_DURATION);
          await existingLock.save();
          return res.json({
            message: 'Lock extended',
            isLocked: true,
            lockedBy: existingLock.lockedBy,
          });
        } else {
          // If locked by different user, return lock info
          return res.status(409).json({
            message: 'Task is already locked by another user',
            isLocked: true,
            lockedBy: existingLock.lockedBy,
          });
        }
      }

      // Create new lock
      const lock = await OrderLock.create({
        taskId,
        lockedBy: userId,
        expiresAt: new Date(Date.now() + LOCK_DURATION),
      });

      res.json({
        message: 'Task locked successfully',
        isLocked: true,
        lockedBy: lock.lockedBy,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to lock task',
        error: error.message,
      });
    }
  },

  // Unlock a task
  unlockTask: async (req, res) => {
    const { taskId } = req.params;
    const userId = req.user?._id;
    console.log('unlock by ', userId);
    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
      console.log('user not authenticated');
    }

    try {
      const lock = await OrderLock.findOne({ taskId }).populate('lockedBy');

      if (!lock) {
        console.log('task is not locked');
        return res.json({
          message: 'Task is not locked',
          isLocked: false,
          lockedBy: null,
        });
      }

      // Only allow the user who locked it to unlock it
      if (!lock.lockedBy._id.equals(userId)) {
        console.log('lock.lockedBy', lock.lockedBy._id);
        console.log('userId', userId);
        console.log('user does not have permission to unlock the task');
        return res.status(403).json({
          message: 'You do not have permission to unlock this task',
          isLocked: true,
          lockedBy: lock.lockedBy,
        });
      }

      await lock.deleteOne();
      console.log('task unlocked successfully');
      res.json({
        message: 'Task unlocked successfully',
        isLocked: false,
        lockedBy: null,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to unlock task',
        error: error.message,
      });
    }
  },

  // Get lock status
  getTaskLockStatus: async (req, res) => {
    const { taskId } = req.params;

    try {
      const lock = await OrderLock.findOne({ taskId }).populate('lockedBy');

      if (!lock) {
        return res.json({
          isLocked: false,
          lockedBy: null,
        });
      }

      // Check if lock has expired
      if (lock.expiresAt < new Date()) {
        await lock.deleteOne();
        return res.json({
          isLocked: false,
          lockedBy: null,
        });
      }

      res.json({
        isLocked: true,
        lockedBy: lock.lockedBy,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to get lock status',
        error: error.message,
      });
    }
  },

  sendWasteTransferNote: async (req, res) => {
    const { taskId } = req.params;
    try {
      await sendWasteTransferNoteEmail(taskId);
      res
        .status(200)
        .json({ message: 'Waste Transfer Note sent successfully' });
    } catch (error) {
      console.error('Error sending waste transfer note:', error);
      res.status(500).json({
        message: 'Failed to send waste transfer note',
        error: error.message,
      });
    }
  },

  sendRetargetingEmailWithCoupon: async (req, res) => {
    try {
      const { taskId } = req.body;

      if (!taskId) {
        return res.status(400).json({
          message: 'Task ID is required in request body'
        });
      }

      const { task, coupon20, coupon10 } = await sendRetargetingEmailForTask(taskId, {
        enforceAutomationEligibility: false,
      });

      // Log the action
      if (req.user) {
        await loggingService.createLog({
          userId: req.user._id,
          username: req.user.username,
          action: 'SEND_RETARGETING_EMAIL',
          entityType: 'TASK',
          entityId: task._id,
          changes: {
            retargetingEmailSent: true,
            coupon20Code: coupon20.code,
            coupon10Code: coupon10.code
          },
          ipAddress: req.ip,
          userAgent: req.headers['user-agent']
        });
      }

      res.status(200).json({
        message: 'Retargeting email sent successfully',
        coupon20: {
          code: coupon20.code,
          percentage: 20,
          expirationHours: 24
        },
        coupon10: {
          code: coupon10.code,
          percentage: 10,
          expirationHours: 72
        }
      });

    } catch (error) {
      console.error('Error sending retargeting email:', error);
      console.error('Error stack:', error.stack);
      const knownBadRequestMessages = new Set([
        'Task not found',
        'Retargeting email is not available for migrated orders',
        'This feature is only available for public orders',
        'This feature is only available for orders with failed payment status',
        'Customer email is required to send retargeting email',
        'Retargeting email has already been sent for this order',
      ]);
      if (knownBadRequestMessages.has(error.message)) {
        return res.status(400).json({
          message: error.message,
        });
      }
      res.status(500).json({
        message: 'Failed to send retargeting email',
        error: error.message,
        stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
      });
    }
  },

  togglePreventReviewEmail: async (req, res) => {
    const { taskId } = req.params;
    const { preventReviewEmail } = req.body;

    try {
      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      task.preventReviewEmail = preventReviewEmail !== undefined ? preventReviewEmail : !task.preventReviewEmail;
      await task.save();

      res.status(200).json({
        message: `Review email ${task.preventReviewEmail ? 'prevented' : 'enabled'} for task ${task.orderNumber}`,
        task: {
          _id: task._id,
          orderNumber: task.orderNumber,
          preventReviewEmail: task.preventReviewEmail
        }
      });
    } catch (error) {
      console.error('Error toggling prevent review email:', error);
      res.status(500).json({
        message: 'Failed to update prevent review email setting',
        error: error.message,
      });
    }
  },
  updateMultipleTasksStatus: async (req, res) => {
    const { taskIds, taskStatus, reasonForCancellation, cancellationFee } = req.body;

    try {
      // Validate required fields
      if (!taskIds || !Array.isArray(taskIds) || taskIds.length === 0) {
        return res.status(400).json({ message: 'taskIds array is required and must not be empty' });
      }

      if (!taskStatus) {
        return res.status(400).json({ message: 'taskStatus is required' });
      }

      // Validate task status
      const validStatuses = ['Not_Completed', 'Completed', 'Cancelled', 'Cancelled_Attended', 'On_Hold', 'Processing', 'New'];
      if (!validStatuses.includes(taskStatus)) {
        return res.status(400).json({ message: 'Invalid task status' });
      }

      // A cancelled job needs a reason, whether or not the crew attended
      const isCancellation = ['Cancelled', 'Cancelled_Attended'].includes(taskStatus);
      if (isCancellation && !String(reasonForCancellation || '').trim()) {
        return res.status(400).json({ message: `reasonForCancellation is required when status is ${taskStatus}` });
      }

      // Validate all task IDs are valid MongoDB ObjectIds
      const invalidIds = taskIds.filter(id => !mongoose.Types.ObjectId.isValid(id));
      if (invalidIds.length > 0) {
        return res.status(400).json({
          message: 'Invalid task IDs provided',
          invalidIds
        });
      }

      // Build update object
      const updateData = { taskStatus };
      if (isCancellation) {
        updateData.reasonForCancellation = reasonForCancellation;
        // The same fee is set on each of the jobs
        const fee = parseCancellationFee(cancellationFee);
        if (fee !== undefined) updateData.cancellationFee = fee;
      }

      await prepareStatusChange(taskIds, taskStatus);

      // Update all tasks in bulk
      const updateResult = await Task.updateMany(
        { _id: { $in: taskIds } },
        { $set: updateData }
      );

      // Check if any tasks were found
      if (updateResult.matchedCount === 0) {
        return res.status(404).json({ message: 'No tasks found with the provided IDs' });
      }

      // Fetch updated tasks
      const updatedTasks = await Task.find({ _id: { $in: taskIds } });
      for (const updatedTask of updatedTasks) {
        await syncCancelledVanAssignment(updatedTask);
      }

      // Update daily sheets for all affected dates
      try {
        // Extract unique dates from updated tasks
        const uniqueDates = [...new Set(
          updatedTasks
            .filter(task => task.date)
            .map(task => task.date.toISOString().split('T')[0])
        )];

        // Update daily sheets for each unique date
        for (const date of uniqueDates) {
          try {
            console.log('Updating daily sheets after multiple task status update for date:', date);
            const mockReq = {
              body: { date }
            };
            const mockRes = {
              status: () => ({ json: () => { } }),
              json: () => { }
            };

            await dailySheetController.updateExistingDailySheets(mockReq, mockRes);
            console.log('Daily sheets updated for date:', date);
          } catch (dateError) {
            console.error(`Error updating daily sheets for date ${date}:`, dateError);
            // Continue with other dates even if one fails
          }
        }
      } catch (dailySheetError) {
        console.error('Error updating daily sheets after multiple task status update:', dailySheetError);
        // Don't fail the main operation if daily sheet update fails
      }

      const uniqueDates = [
        ...new Set(
          updatedTasks
            .filter((task) => task.date)
            .map((task) => task.date.toISOString().split('T')[0])
        ),
      ];
      const uniqueTruckIds = [
        ...new Set(
          updatedTasks
            .filter((task) => task.truckId)
            .map((task) => task.truckId.toString())
        ),
      ];

      emitRefresh({
        resource: 'tasks',
        action: 'updated',
        meta: {
          taskStatus,
          taskIds,
          updatedCount: updateResult.modifiedCount,
          dates: uniqueDates,
          truckIds: uniqueTruckIds,
        },
      });

      res.status(200).json({
        message: `${updateResult.modifiedCount} task(s) updated successfully`,
        updatedCount: updateResult.modifiedCount,
        matchedCount: updateResult.matchedCount,
        tasks: updatedTasks,
      });
    } catch (error) {
      console.error('Error updating tasks:', error);
      res.status(error.status || 500).json({
        message: error.status ? error.message : 'Failed to update tasks',
        error: error.message,
      });
    }
  },

  takeOverOrder: async (req, res) => {
    const { taskId } = req.params;
    const userId = req.user?._id;

    if (!userId) {
      return res.status(401).json({ message: 'User not authenticated' });
    }

    try {
      // Check if task exists
      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      const lock = await OrderLock.findOne({ taskId });

      if (!lock) {
        // If not locked, just lock it for the current user
        const newLock = await OrderLock.create({
          taskId,
          lockedBy: userId,
          expiresAt: new Date(Date.now() + LOCK_DURATION),
        });

        return res.json({
          message: 'Order locked successfully',
          isLocked: true,
          lockedBy: newLock.lockedBy,
        });
      }

      // Force unlock and lock for current user
      await lock.deleteOne();

      const newLock = await OrderLock.create({
        taskId,
        lockedBy: userId,
        expiresAt: new Date(Date.now() + LOCK_DURATION),
      });

      res.json({
        message: 'Order taken over successfully',
        isLocked: true,
        lockedBy: newLock.lockedBy,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to take over order',
        error: error.message,
      });
    }
  },

  createDirectAdditionalLinkedTask: async (req, res) => {
    try {
      const { taskId } = req.params;
      const {
        media,
        available,
        customDiscountPercent,
        discountType,
        hasDiscount,
        couponCode,
        customerEmail,
      } = req.body;
      const items = toArray(req.body.items);
      const applyMinFee = req.body.applyMinFee === true || req.body.applyMinFee === 'true';
      const applySundayFee = req.body.applySundayFee === true || req.body.applySundayFee === 'true';

      const parentTask = await Task.findById(taskId);
      if (!parentTask) {
        return res.status(404).json({ message: 'Parent task not found' });
      }
      if (!parentTask.truckId) {
        return res.status(400).json({ message: 'Parent task must be assigned before creating linked task' });
      }

      if (!items.length) {
        return res.status(400).json({ message: 'items array is required' });
      }

      const { childTask } = await createDirectLinkedAdditionalTaskFromItems({
        parentTask,
        media: Array.isArray(media) ? media.filter(Boolean) : [],
        items,
        createdByUser: req.user,
        pricingOptions: {
          available,
          customDiscountPercent,
          discountType,
          hasDiscount,
          couponCode,
          customerEmail: customerEmail || parentTask.email || null,
          applyMinFee,
          applySundayFee,
        },
      });

      res.status(201).json({
        message: 'Linked additional task created successfully',
        childTask,
      });
    } catch (error) {
      res.status(500).json({
        message: 'Failed to create linked additional task',
        error: error.message,
      });
    }
  },

  getAdditionalItemRequestsForAdmin: async (req, res) => {
    try {
      const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 200);
      const skip = (page - 1) * limit;

      const query = {};
      const statusFilter = String(req.query.status || '').trim();
      if (statusFilter) {
        const statuses = statusFilter
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (statuses.length === 1) {
          query.status = statuses[0];
        } else if (statuses.length > 1) {
          query.status = { $in: statuses };
        }
      }

      const createdFromRaw = req.query.createdFrom || req.query.startDate || null;
      const createdToRaw = req.query.createdTo || req.query.endDate || null;
      if (createdFromRaw || createdToRaw) {
        query.createdAt = {};
        if (createdFromRaw) {
          const fromDate = new Date(createdFromRaw);
          if (isNaN(fromDate.getTime())) {
            return res.status(400).json({ message: 'Invalid createdFrom/startDate format' });
          }
          query.createdAt.$gte = fromDate;
        }
        if (createdToRaw) {
          const toDate = new Date(createdToRaw);
          if (isNaN(toDate.getTime())) {
            return res.status(400).json({ message: 'Invalid createdTo/endDate format' });
          }
          toDate.setHours(23, 59, 59, 999);
          query.createdAt.$lte = toDate;
        }
      }

      const driverName = String(req.query.driverName || '').trim();
      if (driverName) {
        const nameTokens = driverName.split(/\s+/).filter(Boolean);
        const tokenClauses = nameTokens.map((token) => {
          const regex = new RegExp(token, 'i');
          return {
            $or: [
              { username: regex },
              { firstName: regex },
              { lastName: regex },
              { name: regex },
            ],
          };
        });
        const matchedUsers = await User.find({
          $and: tokenClauses,
        }).select('_id');
        const matchedIds = matchedUsers.map((u) => u._id);
        if (!matchedIds.length) {
          return res.status(200).json({
            message: 'Additional item requests retrieved successfully',
            requests: [],
            meta: {
              total: 0,
              page,
              limit,
              totalPages: 0,
              hasNextPage: false,
              hasPrevPage: page > 1,
            },
          });
        }
        query.requestedBy = { $in: matchedIds };
      }

      const [total, requests] = await Promise.all([
        AdditionalItemRequest.countDocuments(query),
        AdditionalItemRequest.find(query)
          .populate('requestedBy', 'username firstName lastName name role roleType')
          .populate('quotedBy', 'username firstName lastName name role roleType')
          .populate('driverDecisionBy', 'username firstName lastName name role roleType')
          .populate('parentTaskId', 'orderNumber firstName lastName phoneNumber date taskStatus')
          .populate('childTaskId', 'orderNumber totalPrice taskStatus')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
      ]);

      const requestsWithDriverName = requests.map((request) => {
        const requestedBy = request?.requestedBy || null;
        const fullName = [requestedBy?.firstName, requestedBy?.lastName]
          .filter(Boolean)
          .join(' ')
          .trim();
        const driverName =
          fullName ||
          requestedBy?.name ||
          requestedBy?.username ||
          null;
        const parentOrderNumber = request?.parentTaskId?.orderNumber || null;
        return {
          ...request,
          driverName,
          parentOrderNumber,
        };
      });

      const totalPages = Math.ceil(total / limit);
      return res.status(200).json({
        message: 'Additional item requests retrieved successfully',
        requests: requestsWithDriverName,
        meta: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPrevPage: page > 1,
        },
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to retrieve additional item requests',
        error: error.message,
      });
    }
  },

  quoteAdditionalItemRequest: async (req, res) => {
    try {
      const { taskId, requestId, itemName } = req.params;
      const quotedPrice = Number(req.body.quotedPrice);
      if (!Number.isFinite(quotedPrice) || quotedPrice < 0) {
        return res.status(400).json({ message: 'quotedPrice must be a valid number >= 0' });
      }

      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      const request = await AdditionalItemRequest.findById(requestId);
      if (!request) {
        return res.status(404).json({ message: 'Additional item request not found' });
      }
      if (String(request.parentTaskId) !== String(task._id)) {
        return res.status(400).json({ message: 'Request does not belong to this task' });
      }
      if (request.status !== 'pending_admin_quote') {
        return res.status(400).json({
          message: `Only pending requests can be quoted. Current status: ${request.status}`,
        });
      }

      request.quotedPrice = quotedPrice;
      request.status = 'quoted';
      request.itemName = itemName;
      request.quotedBy = req.user?._id || null;
      request.quotedAt = new Date();
      await request.save();

      if (request.requestedBy) {
        const notificationMessage = `Quote submitted for order ${task.orderNumber}: "${request.itemName}" at £${quotedPrice}. Please accept or decline.`;
        await emitNotificationToUser(
          request.requestedBy.toString(),
          'Orders',
          notificationMessage,
          null,
          {
            type: 'additional_item_quote_submitted',
            taskId: task._id.toString(),
            requestId: request._id.toString(),
            quotedPrice: quotedPrice,
            itemName: request.itemName,
            orderNumber: task.orderNumber,
            quoteDecision: null,
          },
        );
      }

      return res.status(200).json({
        message: 'Additional item request quoted successfully',
        request,
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to quote additional item request',
        error: error.message,
      });
    }
  },

  respondToAdditionalItemRequest: async (req, res) => {
    try {
      const { taskId, requestId } = req.params;
      const decision = String(req.body.decision || '').toLowerCase();
      if (!['accept', 'decline'].includes(decision)) {
        return res.status(400).json({ message: 'decision must be either "accept" or "decline"' });
      }

      const actor = await User.findById(req.user?._id).select('role roleType').lean();
      const roles = Array.isArray(actor?.role) ? actor.role : [actor?.role, actor?.roleType].filter(Boolean);
      const isDriverOrHelper = roles.some((entry) => ['Driver', 'Helper'].includes(entry));
      if (!isDriverOrHelper) {
        return res.status(403).json({ message: 'Only Driver/Helper can accept or decline additional item quotes' });
      }

      const task = await Task.findById(taskId);
      if (!task) {
        return res.status(404).json({ message: 'Task not found' });
      }

      const request = await AdditionalItemRequest.findById(requestId);
      if (!request) {
        return res.status(404).json({ message: 'Additional item request not found' });
      }
      if (String(request.parentTaskId) !== String(task._id)) {
        return res.status(400).json({ message: 'Request does not belong to this task' });
      }
      if (request.requestedBy && request.requestedBy.toString() !== req.user._id.toString()) {
        return res.status(403).json({ message: 'Only the requester can respond to this quote' });
      }
      if (request.status !== 'quoted') {
        return res.status(400).json({
          message: `Only quoted requests can be answered. Current status: ${request.status}`,
        });
      }

      if (decision === 'decline') {
        request.status = 'declined';
        request.driverDecisionBy = req.user?._id || null;
        request.driverDecisionAt = new Date();
        request.declineReason = String(req.body.reason || '').trim();
        await request.save();

        const adminUsers = await User.find({
          $or: [{ roleType: 'Admin' }, { role: 'Admin' }],
        }).select('_id');
        const notificationMessage = `Driver declined additional item quote for order ${task.orderNumber}: "${request.itemName}"`;
        await Promise.all(
          adminUsers.map((admin) =>
            emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage),
          ),
        );

        return res.status(200).json({
          message: 'Additional item quote declined',
          request,
        });
      }

      const itemPrice = Number(request.quotedPrice);
      if (!Number.isFinite(itemPrice)) {
        return res.status(400).json({ message: 'Request does not have a valid quoted price yet' });
      }
      const requestQuantity = Number(request.quantity) > 0 ? Number(request.quantity) : 1;
      // quotedPrice is treated as the total price before VAT for the whole request,
      // so convert to a per-unit price for existing pricing helpers.
      const derivedUnitPrice = Number((itemPrice / requestQuantity).toFixed(2));

      const { childTask } = await createDirectLinkedAdditionalTaskFromItems({
        parentTask: task,
        media: Array.isArray(request.media) ? request.media : [],
        items: [
          {
            object: request.itemName,
            quantity: requestQuantity,
            Objectsposition: request.Objectsposition || 'Outside',
            price: derivedUnitPrice,
          },
        ],
        createdByUser: req.user,
        pricingOptions: {
          available: task.available || 'AnyTime',
          customerEmail: task.email || null,
          applyMinFee: false,
          applySundayFee: false,
          paymentMethod: request.paymentMethod,
        },
      });

      request.status = 'accepted';
      request.driverDecisionBy = req.user?._id || null;
      request.driverDecisionAt = new Date();
      request.childTaskId = childTask._id;
      await request.save();

      const clientBilling = await autoSendClientBillingAfterAdditionalAccept(
        childTask,
        request.paymentMethod,
      );

      const adminUsers = await User.find({
        $or: [{ roleType: 'Admin' }, { role: 'Admin' }],
      }).select('_id');
      let notificationMessage = `Driver accepted quote for order ${task.orderNumber}. Child task ${childTask.orderNumber} created for "${request.itemName}".`;
      if (clientBilling.sent) {
        notificationMessage +=
          clientBilling.type === 'payment_link'
            ? ' Payment link emailed to the client.'
            : ' Invoice emailed to the client.';
      } else if (clientBilling.reason === 'no_email') {
        notificationMessage += ' Client billing email was not sent (no email on file).';
      } else if (clientBilling.error) {
        notificationMessage += ` Client billing email failed: ${clientBilling.error}`;
      }
      await Promise.all(
        adminUsers.map((admin) =>
          emitNotificationToUser(admin._id.toString(), 'Orders', notificationMessage),
        ),
      );

      return res.status(200).json({
        message: 'Additional item quote accepted and child task created',
        request,
        childTask,
        clientBilling,
      });
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to respond to additional item quote',
        error: error.message,
      });
    }
  },

  getTop10ItemsOrdered: async (req, res) => {
    try {
      const result = await Task.aggregate([
        { $match: { 'items.0': { $exists: true } } },
        { $unwind: '$items' },
        { $match: { 'items.standardItemId': { $exists: true, $ne: null } } },
        {
          $group: {
            _id: '$items.standardItemId',
            orderCount: { $sum: 1 },
            totalQuantity: { $sum: { $ifNull: ['$items.quantity', 1] } },
          },
        },
        { $sort: { orderCount: -1 } },
        { $limit: 10 },
        {
          $lookup: {
            from: 'standarditems',
            localField: '_id',
            foreignField: '_id',
            as: 'item',
          },
        },
        { $unwind: { path: '$item', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            itemId: '$_id',
            itemName: '$item.itemName',
            orderCount: 1,
            totalQuantity: 1,
            _id: 0,
          },
        },
      ]);
      res.json({ topItems: result });
    } catch (err) {
      res.status(500).json({ message: 'Failed to get top items', error: err.message });
    }
  },

  getTop10PostcodesInOrders: async (req, res) => {
    try {
      const result = await Task.aggregate([
        { $match: { postcode: { $exists: true, $ne: '', $ne: null } } },
        {
          $project: {
            postcodePrefix: {
              $toUpper: {
                $arrayElemAt: [
                  {
                    $split: [
                      {
                        $trim: { input: '$postcode' }
                      },
                      ' '
                    ]
                  },
                  0
                ]
              }
            }
          }
        },
        { $match: { postcodePrefix: { $ne: '' } } },
        { $group: { _id: '$postcodePrefix', orderCount: { $sum: 1 } } },
        { $sort: { orderCount: -1 } },
        { $limit: 10 },
        { $project: { postcode: '$_id', orderCount: 1, _id: 0 } },
      ]);
      res.json({ topPostcodes: result });
    } catch (err) {
      res.status(500).json({ message: 'Failed to get top postcodes', error: err.message });
    }
  },

  /**
   * GET /api/tasks/export/completed-paid?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD&format=csv|pdf
   * Postcode, Price (totalPrice), Order Number — main orders only, by collection date.
   */
  exportCompletedPaidCsv: async (req, res) => {
    try {
      const startDate = String(req.query.startDate || '').trim();
      const endDate = String(req.query.endDate || '').trim();
      const format = String(req.query.format || 'csv').trim().toLowerCase();

      if (!startDate || !endDate) {
        return res.status(400).json({
          message: 'startDate and endDate are required (YYYY-MM-DD)',
        });
      }

      if (format !== 'csv' && format !== 'pdf') {
        return res.status(400).json({
          message: 'format must be csv or pdf',
        });
      }

      const parsed = parseExportDateRange(startDate, endDate);
      if (!parsed) {
        return res.status(400).json({
          message: 'Invalid startDate or endDate format. Use YYYY-MM-DD',
        });
      }
      if (parsed.invalidOrder) {
        return res.status(400).json({
          message: 'startDate must be on or before endDate',
        });
      }

      const { rangeStart, rangeEndExclusive } = parsed;

      const tasks = await Task.find(
        buildCompletedPaidQuery(rangeStart, rangeEndExclusive),
      )
        .select('postcode totalPrice orderNumber date')
        .sort({ date: 1, orderNumber: 1 })
        .lean();

      const baseName = `completed-paid-${startDate}-to-${endDate}`;

      if (format === 'pdf') {
        const pdfBuffer = await buildCompletedPaidPdfBuffer(tasks, {
          startDate,
          endDate,
        });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${baseName}.pdf"`,
        );
        return res.send(pdfBuffer);
      }

      const csv = buildCompletedPaidCsv(tasks);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${baseName}.csv"`,
      );
      res.send(csv);
    } catch (error) {
      res.status(500).json({
        message: 'Failed to export completed paid orders',
        error: error.message,
      });
    }
  },

  /**
   * GET /api/tasks/export/recent-emails?limit=1000
   * Export latest task emails as CSV.
   */
  exportRecentOrderEmailsCsv: async (req, res) => {
    try {
      const parsedLimit = Number.parseInt(String(req.query.limit || '1000'), 10);
      const limit = Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 5000)
        : 1000;

      const rows = await Task.aggregate([
        {
          $match: {
            email: { $exists: true, $ne: null, $ne: '' },
            paymentStatus: { $ne: 'Failed' },
            taskStatus: { $ne: 'Cancelled' },
          },
        },
        {
          $addFields: {
            normalizedEmail: { $toLower: { $trim: { input: '$email' } } },
          },
        },
        {
          $match: {
            normalizedEmail: { $ne: '' },
          },
        },
        {
          $sort: { createdAt: -1 },
        },
        {
          $group: {
            _id: '$normalizedEmail',
            email: { $first: '$normalizedEmail' },
            createdAt: { $first: '$createdAt' },
            orderNumber: { $first: '$orderNumber' },
          },
        },
        {
          $sort: { createdAt: -1 },
        },
        {
          $limit: limit,
        },
      ]);

      const escapeCsv = (value) => {
        const stringValue = String(value ?? '');
        const escaped = stringValue.replace(/"/g, '""');
        return `"${escaped}"`;
      };

      const csvLines = ['email,orderNumber'];
      for (const row of rows) {
        csvLines.push(
          [escapeCsv(row.email), escapeCsv(row.orderNumber || '')].join(','),
        );
      }

      const csvContent = `${csvLines.join('\n')}\n`;
      const fileName = `recent-order-emails-${rows.length}.csv`;

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      return res.send(csvContent);
    } catch (error) {
      return res.status(500).json({
        message: 'Failed to export recent order emails',
        error: error.message,
      });
    }
  },
};

module.exports = taskCtrl;
module.exports.deliverPaymentLinksForTask = deliverPaymentLinksForTask;