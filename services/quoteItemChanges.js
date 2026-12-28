/**
 * What the customer changed since staff last looked, compared with the AI's own previous
 * reading and never with the staff list: something staff deleted or corrected by hand is
 * only proposed again when the customer writes something new about it.
 *
 * state = {
 *   messageAt  date of the newest email read
 *   text       items read from the emails
 *   photos     items detected on photos, all emails together
 *   overrides  [{ key, quantity }] quantity changed in a later email; wins over the photos
 *   reviewed   [{ key, quantity }] quantities staff already received, accepted or ignored
 *   withdrawn  [key] items the customer said not to take; only these are proposed for removal
 * }
 */

const toMap = (rows) =>
  new Map((rows || []).map((row) => [row.key, Number(row.quantity) || 0]));
const toRows = (map) => [...map].map(([key, quantity]) => ({ key, quantity }));

function createQuoteItemChanges({ itemMatchKey, normalizeQuoteItems, mergeNewQuoteItems }) {
  const quantities = (items) =>
    new Map(
      normalizeQuoteItems(items).map((i) => [itemMatchKey(i), Number(i.quantity) || 1]),
    );

  /** Everything the customer wants, by item key. */
  function wantedItems(state) {
    const overrides = toMap(state.overrides);
    const wanted = new Map();
    for (const item of normalizeQuoteItems([...state.text, ...state.photos])) {
      const key = itemMatchKey(item);
      const quantity = overrides.get(key) ?? (Number(item.quantity) || 1);
      if (quantity > 0) wanted.set(key, { ...item, quantity });
    }
    return wanted;
  }

  /**
   * `withdrawn`: names of known items the customer no longer wants. The model sometimes
   * misses an item, so an item that is only missing from the new reading is kept.
   * `incomplete`: the text could not be read fully.
   */
  function readSuggestion(
    previous,
    { items, messageAt = 0, incomplete = false, withdrawn = [] },
  ) {
    const photos = items.filter((i) => i.source === 'detection_ai');
    const read = normalizeQuoteItems(items.filter((i) => i.source !== 'detection_ai'));
    if (!previous) {
      return {
        messageAt,
        text: read,
        photos: normalizeQuoteItems(photos),
        overrides: [],
        reviewed: [],
        withdrawn: [],
      };
    }

    const state = {
      ...previous,
      photos: mergeNewQuoteItems(previous.photos, photos),
    };
    // An older email comes with a shorter conversation: later items are not in it
    if (incomplete || messageAt < (previous.messageAt || 0)) return state;

    const readKeys = new Set(read.map(itemMatchKey));
    const withdrawnKeys = withdrawn
      .map((name) => itemMatchKey({ item_name: name }))
      .filter((key) => key && !readKeys.has(key));
    const missed = previous.text.filter((item) => {
      const key = itemMatchKey(item);
      return !readKeys.has(key) && !withdrawnKeys.includes(key);
    });
    const text = normalizeQuoteItems([...read, ...missed]);

    const before = quantities(previous.text);
    const now = quantities(text);
    const overrides = toMap(previous.overrides);
    for (const key of new Set([...before.keys(), ...overrides.keys()])) {
      const quantity = now.get(key) ?? 0;
      if (before.has(key) ? before.get(key) !== quantity : quantity > 0) {
        overrides.set(key, quantity);
      }
    }
    return { ...state, messageAt, text, overrides: toRows(overrides), withdrawn: withdrawnKeys };
  }

  /** Changes that are new to staff and not already in their list. */
  function listChanges(state, quoteItems) {
    if (!state) return [];
    const wanted = wantedItems(state);
    const reviewed = toMap(state.reviewed);
    const saved = new Map(quoteItems.map((i) => [itemMatchKey(i), i]));
    const changes = [];
    for (const key of new Set([...reviewed.keys(), ...wanted.keys()])) {
      const to = wanted.get(key)?.quantity ?? 0;
      const from = saved.has(key) ? Number(saved.get(key).quantity) || 1 : 0;
      if (to === (reviewed.get(key) ?? 0) || to === from) continue;
      if (!to && !state.withdrawn?.includes(key)) continue;
      const item = wanted.get(key) || saved.get(key);
      changes.push({
        key,
        kind: !from ? 'added' : !to ? 'removed' : 'quantity',
        itemName: item.item_name,
        from,
        to,
        item,
      });
    }
    return changes;
  }

  function markReviewed(state, keys) {
    const wanted = wantedItems(state);
    const reviewed = toMap(state.reviewed);
    for (const key of keys) reviewed.set(key, wanted.get(key)?.quantity ?? 0);
    return { ...state, reviewed: toRows(reviewed) };
  }

  /** Staff already have these quantities in their list, so there is nothing left to propose. */
  function markMatching(state, quoteItems) {
    if (!state) return state;
    const saved = quantities(quoteItems);
    const keys = [...wantedItems(state)]
      .filter(([key, item]) => saved.get(key) === item.quantity)
      .map(([key]) => key);
    const gone = toMap(state.reviewed);
    const wanted = wantedItems(state);
    for (const key of gone.keys()) {
      if (!wanted.has(key) && !saved.has(key)) keys.push(key);
    }
    return markReviewed(state, keys);
  }

  /** First reading of a list saved before this feature: only items in both are known to us. */
  function reviewExistingList(state, quoteItems) {
    const wanted = wantedItems(state);
    const reviewed = toRows(quantities(quoteItems)).filter(({ key }) => wanted.has(key));
    return { ...state, reviewed };
  }

  function applyChange(quoteItems, change) {
    if (change.kind === 'removed') {
      return quoteItems.filter((i) => itemMatchKey(i) !== change.key);
    }
    if (change.kind === 'added') return [...quoteItems, change.item];
    return quoteItems.map((item) => {
      if (itemMatchKey(item) !== change.key) return item;
      const updated = { ...item, quantity: change.to };
      // Rows saved from the UI hold the row total in final_price
      if (item.base_price != null && item.price != null) {
        updated.final_price = item.price * change.to;
      }
      return updated;
    });
  }

  return {
    wantedItems,
    readSuggestion,
    listChanges,
    markReviewed,
    markMatching,
    reviewExistingList,
    applyChange,
  };
}

module.exports = { createQuoteItemChanges };
