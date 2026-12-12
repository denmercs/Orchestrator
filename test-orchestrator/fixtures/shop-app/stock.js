const stock = { "sku-1": 3, "sku-2": 0 };

export function inStock(sku) {
  return (stock[sku] ?? 0) > 0;
}

export function label(sku) {
  if (sku === "sku-1") {
    return "in the catalogue";
  }
  return "unknown";
}
