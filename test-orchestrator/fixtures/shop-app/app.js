import { formatPrice } from "./price.js";

// The page shows a price only after the button is clicked, so tests that never click it do not run formatPrice.
// The click also asks the server whether the item is in stock (server-only code), without changing the displayed price.
document.querySelector("#show-price").addEventListener("click", async () => {
  await fetch("/api/stock");
  document.querySelector("#price").textContent = formatPrice(1999);
});
