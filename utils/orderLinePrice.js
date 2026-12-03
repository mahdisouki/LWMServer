function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function catalogPositionFee(standardItem, position) {
  if (position === 'InsideWithDismantling') {
    return Number(standardItem.insideWithDismantlingPrice) || 0;
  }
  if (position === 'Inside') {
    return Number(standardItem.insidePrice) || 0;
  }
  return 0;
}

/**
 * Unit price and both position fees to store on a standard line when it is created.
 * Fees are frozen at booking so a later position change still uses those values.
 */
function catalogLinePrices(standardItem) {
  return {
    price: Number(standardItem.price) || 0,
    positionFeeInside: Number(standardItem.insidePrice) || 0,
    positionFeeDismantling: Number(standardItem.insideWithDismantlingPrice) || 0,
  };
}

/** True when both frozen fees were saved on the line (new format). */
function hasStoredFrozenFees(item) {
  return finiteNumber(item?.positionFeeInside) != null
    && finiteNumber(item?.positionFeeDismantling) != null;
}

/**
 * Legacy marker from the short-lived single `positionFee` field.
 * Still recognised so those lines keep a frozen unit price.
 */
function hasLegacyPositionFee(item) {
  return !hasStoredFrozenFees(item)
    && item?.positionFee !== undefined
    && item?.positionFee !== null
    && finiteNumber(item.positionFee) != null;
}

function hasStoredPositionFee(item) {
  return hasStoredFrozenFees(item) || hasLegacyPositionFee(item);
}

function activePositionFeeFromStored(item, position) {
  if (hasStoredFrozenFees(item)) {
    if (position === 'InsideWithDismantling') return Number(item.positionFeeDismantling) || 0;
    if (position === 'Inside') return Number(item.positionFeeInside) || 0;
    return 0;
  }
  if (hasLegacyPositionFee(item)) return Number(item.positionFee) || 0;
  return null;
}

/**
 * Line total (all units, active position fee included) as stored on the order.
 * Lines saved before frozen fees existed hold the website's line total in `price`.
 * Returns null when the line has no stored price.
 */
function storedLineTotal(item) {
  const price = finiteNumber(item?.price);
  if (price == null) return null;
  if (!hasStoredPositionFee(item)) return price;
  const quantity = Number(item.quantity) || 1;
  const fee = activePositionFeeFromStored(item, item?.Objectsposition) || 0;
  return (price + fee) * quantity;
}

function catalogDocument(item, standardItem) {
  if (standardItem && typeof standardItem === 'object') return standardItem;
  const ref = item?.standardItemId;
  if (ref && typeof ref === 'object') return ref;
  return null;
}

/**
 * Unit price (position fee excluded) of a standard line on an existing order.
 * Frozen lines keep their own price; older lines follow the catalog.
 */
function unitPriceForLine(item, standardItem) {
  if (hasStoredPositionFee(item)) return Number(item.price) || 0;
  const doc = catalogDocument(item, standardItem);
  return doc ? Number(doc.price) || 0 : 0;
}

/** Active position fee per unit for the line's current Objectsposition. */
function positionFeeForLine(item, standardItem) {
  const stored = activePositionFeeFromStored(item, item?.Objectsposition);
  if (stored != null) return stored;
  const doc = catalogDocument(item, standardItem);
  return doc ? catalogPositionFee(doc, item?.Objectsposition) : 0;
}

function idString(value) {
  if (value == null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function copyFrozenFees(target, source, standardItem) {
  if (hasStoredFrozenFees(source)) {
    target.positionFeeInside = Number(source.positionFeeInside) || 0;
    target.positionFeeDismantling = Number(source.positionFeeDismantling) || 0;
  } else if (hasLegacyPositionFee(source)) {
    // Promote legacy single fee: keep the known fee for its position, fill the other from catalog.
    const oldPos = String(source.Objectsposition || 'Outside');
    const legacyFee = Number(source.positionFee) || 0;
    const catalog = catalogLinePrices(standardItem);
    target.positionFeeInside = oldPos === 'Inside' ? legacyFee : catalog.positionFeeInside;
    target.positionFeeDismantling =
      oldPos === 'InsideWithDismantling' ? legacyFee : catalog.positionFeeDismantling;
  } else {
    const catalog = catalogLinePrices(standardItem);
    target.positionFeeInside = catalog.positionFeeInside;
    target.positionFeeDismantling = catalog.positionFeeDismantling;
  }
  delete target.positionFee;
}

/**
 * Pick the best matching previous standard line, then remove it from the pool.
 * Prefer same item + same position with frozen fees; otherwise same item with frozen fees.
 */
function takeMatchingOldStandardLine(pool, line) {
  if (!Array.isArray(pool) || !pool.length) return null;
  const idStr = idString(line?.standardItemId);
  if (!idStr) return null;
  const position = String(line?.Objectsposition || 'Outside');

  let index = pool.findIndex(
    (old) =>
      hasStoredPositionFee(old) &&
      idString(old.standardItemId) === idStr &&
      String(old.Objectsposition || 'Outside') === position,
  );
  if (index < 0) {
    index = pool.findIndex(
      (old) => hasStoredPositionFee(old) && idString(old.standardItemId) === idStr,
    );
  }
  if (index < 0) return null;
  return pool.splice(index, 1)[0];
}

/**
 * Set `price`, `positionFeeInside` and `positionFeeDismantling` on update lines.
 * Same catalog item keeps the frozen unit price and both fees (position may change).
 * A new / swapped item takes today's catalog values.
 */
function applyLinePricesForUpdate(lines, oldLines, loadStandardItem) {
  const pool = (oldLines || [])
    .filter((line) => line && line.standardItemId)
    .map((line) => (typeof line.toObject === 'function' ? line.toObject() : { ...line }));

  return Promise.all(
    (lines || []).map(async (line) => {
      if (!line || !line.standardItemId) return line;
      const standardItem = await loadStandardItem(line.standardItemId);
      if (!standardItem) {
        throw new Error(`Standard item not found: ${line.standardItemId}`);
      }

      const old = takeMatchingOldStandardLine(pool, line);
      if (old) {
        line.price = Number(old.price) || 0;
        copyFrozenFees(line, old, standardItem);
        return line;
      }

      const prices = catalogLinePrices(standardItem);
      line.price = prices.price;
      line.positionFeeInside = prices.positionFeeInside;
      line.positionFeeDismantling = prices.positionFeeDismantling;
      delete line.positionFee;
      return line;
    }),
  );
}

module.exports = {
  catalogLinePrices,
  catalogPositionFee,
  hasStoredFrozenFees,
  hasStoredPositionFee,
  storedLineTotal,
  unitPriceForLine,
  positionFeeForLine,
  applyLinePricesForUpdate,
};
