import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { loadJiraBoard } from "./jira";

const ENV_KEYS = [
  "JIRA_PROJECT_KEY",
  "JIRA_BOARD_NAME",
  "JIRA_URL",
  "JIRA_USERNAME",
  "JIRA_API_TOKEN",
] as const;

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let fetchCalls = 0;

function stubFetch(respond: () => Response) {
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return respond();
  }) as typeof fetch;
}

function setCredentials() {
  process.env.JIRA_URL = "https://jira.example.test";
  process.env.JIRA_USERNAME = "user@example.test";
  process.env.JIRA_API_TOKEN = "stub-token";
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  fetchCalls = 0;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  globalThis.fetch = realFetch;
});

test("with no project configured and none asked for, the board says Jira is not configured and nothing is requested", async () => {
  // Arrange: credentials exist, so only the missing project can stop the call
  setCredentials();
  stubFetch(() => Response.json({ values: [], total: 0, issues: [] }));

  // Act
  const board = await loadJiraBoard({});

  // Assert
  assert.match(board.error ?? "", /Jira is not configured/);
  assert.deepEqual(board.issues, []);
  assert.equal(board.projectKey, "");
  assert.equal(fetchCalls, 0);
});

test("a caller that passes a project key needs no setting", async () => {
  // Arrange
  setCredentials();
  stubFetch(() => Response.json({ values: [], total: 0, issues: [] }));

  // Act
  const board = await loadJiraBoard({ projectKey: "xyz" });

  // Assert: the key is used as given, the name falls back to it, and the board was read
  assert.equal(board.error, null);
  assert.equal(board.projectKey, "XYZ");
  assert.equal(board.name, "XYZ");
  assert.ok(fetchCalls > 0);
});

test("the configured project and board name are used when the caller gives none", async () => {
  // Arrange
  setCredentials();
  process.env.JIRA_PROJECT_KEY = "ABC";
  process.env.JIRA_BOARD_NAME = "Alpha Board";
  stubFetch(() => Response.json({ values: [], total: 0, issues: [] }));

  // Act
  const board = await loadJiraBoard({});

  // Assert
  assert.equal(board.error, null);
  assert.equal(board.name, "Alpha Board");
  assert.equal(board.projectKey, "ABC");
});

test("when Jira cannot be reached, the board still carries the configured name and key", async () => {
  // Arrange
  setCredentials();
  process.env.JIRA_PROJECT_KEY = "ABC";
  process.env.JIRA_BOARD_NAME = "Alpha Board";
  globalThis.fetch = (async () => {
    throw new Error("network down");
  }) as typeof fetch;

  // Act
  const board = await loadJiraBoard({});

  // Assert
  assert.match(board.error ?? "", /network down/);
  assert.equal(board.name, "Alpha Board");
  assert.equal(board.projectKey, "ABC");
});

test("a board with no project location and no configured project says Jira is not configured", async () => {
  // Arrange: the board lookup succeeds but names no project, and nothing is configured
  setCredentials();
  stubFetch(() => Response.json({ id: 7, name: "Loose Board", type: "kanban" }));

  // Act
  const board = await loadJiraBoard({ boardId: "7" });

  // Assert: the board was asked for, then the missing project is reported
  assert.match(board.error ?? "", /Jira is not configured/);
  assert.equal(board.projectKey, "");
  assert.equal(fetchCalls, 1);
});
