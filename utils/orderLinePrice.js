function round2(value) {
  return Math.round(Number(value) * 100) / 100;
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function catalogDocument(item, standardItem) {
  if (standardItem && typeof standardItem === 'object') return standardItem;
  const ref = item?.standardItemId;
  if (ref && typeof ref === 'object') return ref;
  return null;
}

/** Inside / dismantling fee saved on the line, otherwise the fee on the catalog item. */
function positionFeeForOrderLine(item, standardItem) {
  const stored = finiteNumber(item?.positionFee);
  if (item && item.positionFee !== undefined && item.positionFee !== null && stored != null) {
    return stored;
  }

  const doc = catalogDocument(item, standardItem);
  if (!doc) return 0;
  if (item?.Objectsposition === 'InsideWithDismantling') {
    return finiteNumber(doc.insideWithDismantlingPrice) ?? 0;
  }
  if (item?.Objectsposition === 'Inside') {
    return finiteNumber(doc.insidePrice) ?? 0;
  }
  return 0;
}

/**
 * Unit price for a standard line on an existing order.
 * Uses the price saved on the line. A single-line order with no saved unit
 * price is taken from the order total, so a later catalog change cannot move it.
 * The catalog price is used only when the line has no saved price and the order
 * total cannot identify it.
 */
function baseUnitPriceForOrderLine(item, standardItem, task) {
  const saved = finiteNumber(item?.price);
  if (saved != null) return saved;

  const items = task?.items;
  const orderTotal = finiteNumber(task?.totalPrice);
  const orderDate = task?.date ? new Date(task.date) : null;
  const sundayPublic =
    orderDate &&
    !isNaN(orderDate.getTime()) &&
    orderDate.getDay() === 0 &&
    task?.createdByType === 'public';
  const plainOrderTotal =
    task &&
    !task.hasDiscount &&
    !task.couponCode &&
    task.applyMinFee !== true &&
    task.applySundayFee !== true &&
    !sundayPublic &&
    !(task.available === 'AnyTime' && task.createdByType === 'public') &&
    orderTotal !== 45;
  if (
    plainOrderTotal &&
    Array.isArray(items) &&
    items.length === 1 &&
    items[0] === item &&
    orderTotal != null &&
    orderTotal > 0 &&
    !finiteNumber(item?.customPrice)
  ) {
    const quantity = Number(item.quantity) || 1;
    const fee = positionFeeForOrderLine(item, standardItem);
    return round2((orderTotal / 1.2 - fee * quantity) / quantity);
  }

  const doc = catalogDocument(item, standardItem);
  return finiteNumber(doc?.price) ?? 0;
}

module.exports = {
  baseUnitPriceForOrderLine,
  positionFeeForOrderLine,
};
