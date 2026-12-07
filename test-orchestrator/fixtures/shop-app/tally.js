// A second module the unit tests cover without touching price.js.
export const addItem = (count, qty = 1) => count + qty;
export const removeItem = (count, qty = 1) => Math.max(0, count - qty);
export const isEmpty = (count) => count === 0;
