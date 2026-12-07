import { formatPrice } from "./price.js";

// The page shows a price only after the button is clicked, so tests that never click it do not run formatPrice.
document.querySelector("#show-price").addEventListener("click", () => {
  document.querySelector("#price").textContent = formatPrice(1999);
});
