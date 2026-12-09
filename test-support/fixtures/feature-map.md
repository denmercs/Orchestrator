# Feature map

Every behavior the product has, and the proof for it.

| ID | Behavior | Proof | Notes |
| --- | --- | --- | --- |
| login | A user can sign in with a password | server/login.test.ts | extra column is ignored |
| cart-total | The cart total includes tax | shared/cart.test.ts > total includes tax | |
| signup | A visitor can create an account | `server/signup.test.ts` | backticked path |
| checkout-page | The checkout page shows the order summary | runtime: open checkout and read the summary (UI only) | |
