import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_FEATURE_MAP, checkFeatureMap, parseFeatureMap, planFeatureIds, specFileOf } from "./feature-map";

const fixture = readFileSync("test-support/fixtures/feature-map.md", "utf8");

test("parseFeatureMap: reads id, behavior, proof and spec file or runtime per row", () => {
  // Arrange + Act: the fixture has a path row, a `file > name` row and a runtime row
  const rows = parseFeatureMap(fixture);
  // Assert: separator and header are skipped, extra columns ignored
  assert.deepEqual(rows, [
    { id: "login", behavior: "A user can sign in with a password", proof: "server/login.test.ts", specFile: "server/login.test.ts" },
    { id: "cart-total", behavior: "The cart total includes tax", proof: "shared/cart.test.ts > total includes tax", specFile: "shared/cart.test.ts" },
    { id: "signup", behavior: "A visitor can create an account", proof: "`server/signup.test.ts`", specFile: "server/signup.test.ts" },
    {
      id: "checkout-page",
      behavior: "The checkout page shows the order summary",
      proof: "runtime: open checkout and read the summary (UI only)",
      runtime: true,
    },
  ]);
});

test("parseFeatureMap: backticked proofs are read as paths and runtime proofs", () => {
  // Arrange: the style the Implement line itself uses
  const rows = parseFeatureMap(
    "| ID | Behavior | Proof |\n|---|---|---|\n| a | A | `server/a.test.ts` |\n| b | B | `server/b.test.ts > b works` |\n| c | C | `runtime: home (UI only)` |\n",
  );
  // Assert
  assert.equal(rows[0].specFile, "server/a.test.ts");
  assert.equal(rows[1].specFile, "server/b.test.ts");
  assert.equal(rows[2].specFile, undefined);
  assert.equal(rows[2].runtime, true);
});

test("parseFeatureMap: a later table in the file is not read as rows", () => {
  // Arrange: a legend table after the map
  const text =
    "| ID | Behavior | Proof |\n|---|---|---|\n| a | A | server/a.test.ts |\n\n## Legend\n\n| Term | Meaning | Example |\n|---|---|---|\n| x | y | z |\n";
  // Act + Assert
  assert.deepEqual(parseFeatureMap(text).map((r) => r.id), ["a"]);
});

test("planFeatureIds: prose mentioning the field is not a card; both bold styles are", () => {
  // Arrange
  const state = [
    "## Plan",
    "- grill-tdd gives each card a `**Feature:** `<id>`` line in `## Plan`, so the code finds the cards.",
    "- **Feature**: `colon-outside`",
    "**Feature:** `colon-inside`",
    "## Cycles",
  ].join("\n");
  // Act + Assert
  assert.deepEqual(planFeatureIds(state), ["colon-outside", "colon-inside"]);
});

test("parseFeatureMap: text without the header row has no rows", () => {
  assert.deepEqual(parseFeatureMap("| login | Sign in | server/login.test.ts |\n"), []);
  assert.deepEqual(parseFeatureMap(""), []);
});

test("specFileOf: path, test id and runtime proofs", () => {
  assert.equal(specFileOf("server/a.test.ts"), "server/a.test.ts");
  assert.equal(specFileOf("server/a.test.ts > does a thing"), "server/a.test.ts");
  assert.equal(specFileOf("runtime: home page (UI only)"), undefined);
});

test("DEFAULT_FEATURE_MAP is docs/feature-map.md", () => {
  assert.equal(DEFAULT_FEATURE_MAP, "docs/feature-map.md");
});

test("planFeatureIds: reads every Feature line in the Plan section only", () => {
  // Arrange: Feature lines also appear in Status and Open decisions, which must be ignored
  const state = [
    "## Status",
    "**Feature:** `status-id`",
    "## Plan",
    "- **Feature:** `login`",
    "  text",
    "**Feature:** `cart-total`",
    "## Open decisions",
    "**Feature:** `other-id`",
  ].join("\n");
  // Act + Assert
  assert.deepEqual(planFeatureIds(state), ["login", "cart-total"]);
});

test("planFeatureIds: a plan without Feature lines has no ids", () => {
  assert.deepEqual(planFeatureIds("## Plan\nJust prose, no cards.\n## Cycles\n"), []);
  assert.deepEqual(planFeatureIds("no sections at all"), []);
});

test("checkFeatureMap: no card ids gives no verdict, even when the map file is missing", () => {
  assert.equal(checkFeatureMap(null, [], { exists: () => false, ui: false }), undefined);
});

test("checkFeatureMap: a missing map file fails", () => {
  // Act
  const verdict = checkFeatureMap(null, ["login"], { exists: () => true, ui: true });
  // Assert
  assert.equal(verdict?.status, "fail");
  assert.match(verdict?.reasons.join("\n") ?? "", /map file is missing/);
});

test("checkFeatureMap: a card id with no row fails and names the id", () => {
  // Arrange: the map has login and cart-total, the card asks for refund
  const rows = parseFeatureMap(fixture);
  // Act
  const verdict = checkFeatureMap(rows, ["login", "refund"], { exists: () => true, ui: true });
  // Assert: only the missing id is named
  assert.equal(verdict?.status, "fail");
  assert.equal(verdict?.reasons.length, 1);
  assert.match(verdict?.reasons[0] ?? "", /refund/);
});

test("checkFeatureMap: every row's spec file is checked, not just the card's, and the missing path is named", () => {
  // Arrange: the card is login, but another row points at a deleted spec
  const rows = parseFeatureMap(fixture);
  const present = new Set(["server/login.test.ts", "server/signup.test.ts"]);
  // Act
  const verdict = checkFeatureMap(rows, ["login"], { exists: (f) => present.has(f), ui: true });
  // Assert
  assert.equal(verdict?.status, "fail");
  assert.equal(verdict?.reasons.length, 1);
  assert.match(verdict?.reasons[0] ?? "", /shared\/cart\.test\.ts/);
  assert.match(verdict?.reasons[0] ?? "", /cart-total/);
});

test("checkFeatureMap: a runtime-only card row fails on a non-UI story and passes on a UI story", () => {
  // Arrange
  const rows = parseFeatureMap(fixture);
  const exists = () => true;
  // Act
  const nonUi = checkFeatureMap(rows, ["checkout-page"], { exists, ui: false });
  const ui = checkFeatureMap(rows, ["checkout-page"], { exists, ui: true });
  // Assert
  assert.equal(nonUi?.status, "fail");
  assert.match(nonUi?.reasons.join("\n") ?? "", /checkout-page/);
  assert.deepEqual(ui, { status: "pass", reasons: [] });
});

test("checkFeatureMap: all cards have rows and all spec files exist passes", () => {
  const rows = parseFeatureMap(fixture);
  assert.deepEqual(checkFeatureMap(rows, ["login", "cart-total"], { exists: () => true, ui: false }), { status: "pass", reasons: [] });
});

test("planFeatureIds: the card line the grill-tdd skill shows is read as a card", () => {
  // Arrange: take the field line verbatim from the skill and put a real id in it, as a planner following it would
  const skill = readFileSync("skills/plan/grill-tdd/SKILL.md", "utf8");
  const field = /^- \*\*Feature\*\*: `<id>`/m.exec(skill)?.[0];
  assert.ok(field, "the skill shows the Feature field as `- **Feature**: `<id>``");
  // Act + Assert
  assert.deepEqual(planFeatureIds(`## Plan\n${field.replace("<id>", "login")}\n## Cycles\n`), ["login"]);
});
