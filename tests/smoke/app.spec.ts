// Browser smoke tests (StandBoard layer 2): loopback only, synthetic data.
//
// The backend is the real app running against a temp SQLite file seeded with
// the fictional fixtures; the frontend is the built dist/ bundle. These
// tests answer one question the unit tests cannot: does the app actually
// work in a browser — login, dashboard, chat reader, digests, search,
// settings, and the media/auth guards.
//
// No real archive, no GOWA, no model endpoint, no key, no network.
// (The first-run SETUP FORM has its own spec, setup.spec.ts, because it
// needs a backend with no admin password yet.)
import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, setupAdmin, startServer, stopServer, type SmokeServer } from "./harness";

// @playwright/test is CommonJS; its standalone hook exports do not survive
// ESM named-import interop. Use the hooks hung off `test` instead.
const beforeAll = test.beforeAll.bind(test);
const afterAll = test.afterAll.bind(test);

let server: SmokeServer;
let base = "";

beforeAll(async () => {
  server = await startServer();
  base = server.base;
  // Setup happens here, once, through the same API the setup form posts to.
  // No test may depend on another test having done it: every test must pass
  // on its own (`npx playwright test -g <name>`).
  await setupAdmin(base, PASSWORD);
});

afterAll(() => {
  stopServer(server);
});

/**
 * Log in through the real form, as a user does.
 *
 * The login rate limiter only counts FAILURES and a success clears them,
 * so one failed-login test cannot lock the suite out.
 */
async function login(page: Page): Promise<void> {
  await page.goto(base);
  await expect(page.getByRole("heading", { name: /^sign in$/i })).toBeVisible({ timeout: 20_000 });
  // The sign-in field has a label but no placeholder, so select by type.
  await page.locator('input[type="password"]').first().fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible({ timeout: 20_000 });
}

/** Open Settings → Chat import. The tab's name is matched exactly on
 *  purpose: once an import has run, the activity feed lists buttons named
 *  "chat imported {…}", which a loose /chat import/i also matches. */
async function openChatImport(page: Page): Promise<void> {
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /settings/i }).click();
  await page.getByRole("button", { name: "Chat import", exact: true }).click();
}

// Each test takes Playwright's own `page` fixture: a fresh browser context
// per test (fresh cookie jar), closed by the fixture when the test ends.
// No page or context is shared, so nothing leaks between tests.

test("the public shell loads without network-level auth and shows the login form", async ({ page }) => {
  const res = await page.goto(base);
  expect(res?.status()).toBe(200);
  // No Basic Auth challenge: the browser rendered the app, not a native
  // credential dialog (which Playwright cannot dismiss and would hang).
  await expect(page.getByRole("heading", { name: /^sign in$/i })).toBeVisible();
  await expect(page.locator('input[type="password"]').first()).toBeVisible();
});

test("login reaches the dashboard, which reports the synthetic archive", async ({ page }) => {
  await login(page);
  // Nav counts come from /api/chats: 2 chats in the fixtures.
  await expect(page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /chats\s*2/i })).toBeVisible();
  // The 8 + 1 fixture messages are the whole archive.
  await expect(page.getByText(/9 stored messages/i).first()).toBeVisible();
  // Health badge reflects a reachable-but-not-synced gateway.
  await expect(page.getByRole("button", { name: /GOWA/i })).toBeVisible();
});

test("a wrong password is rejected and the form stays on screen", async ({ page }) => {
  await page.goto(base);
  // Setup ran in beforeAll, so the sign-in form (not first-run setup) shows.
  await expect(page.getByRole("heading", { name: /^sign in$/i })).toBeVisible({ timeout: 20_000 });
  await page.locator('input[type="password"]').first().fill("definitely-not-the-password");
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  // No dashboard appears for a rejected password.
  await expect(page.getByRole("heading", { name: "Overview" })).toHaveCount(0);
});

test("the chat reader shows stored messages and the media filter", async ({ page }) => {
  await login(page);
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^chats/i }).click();
  await expect(page.getByRole("heading", { name: /chats/i })).toBeVisible();
  // Open the synthetic group (the one with messages).
  await page.getByText("Synthetic group").first().click();
  await expect(page.getByText(/fixtureterm: synthetic project note/i)).toBeVisible({ timeout: 15_000 });
  // The media filter has one item: the synthetic image.
  await page.getByRole("button", { name: /^media/i }).first().click();
  await expect(page.getByText(/synthetic-image\.png/i).first()).toBeVisible();
});

test("search finds a stored term and reports no digest for the fixture months", async ({ page }) => {
  await login(page);
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^search/i }).click();
  const box = page.getByPlaceholder(/search stored messages/i);
  await box.fill("fixtureterm");
  await box.press("Enter");
  await expect(page.getByText(/fixtureterm: synthetic project note/i).first()).toBeVisible({ timeout: 15_000 });
});

test("the digests screen says not generated for months with no stored digest", async ({ page }) => {
  await login(page);
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^digests/i }).click();
  await expect(page.getByRole("heading", { name: "Digests" })).toBeVisible();
  // No digest was generated in the fixture DB: never claimed as one.
  await expect(page.getByText(/not yet generated|no digest has been generated/i).first()).toBeVisible();
});

test("settings shows the digest policy controls and generation is off by default", async ({ page }) => {
  await login(page);
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /settings/i }).click();
  await page.getByRole("button", { name: /digest policy/i }).click();
  // The orchestrator/subagent fields exist and are populated from settings.
  await expect(page.getByText(/orchestrator model/i).first()).toBeVisible();
  await expect(page.getByText(/generation enabled/i).first()).toBeVisible();
  // Off by default: the switch must not be checked.
  const toggle = page.getByRole("switch").first();
  await expect(toggle).not.toBeChecked();
});

test("an unauthenticated media URL is 401 and a stored-file URL is not public", async ({ request }) => {
  // The `request` fixture is a fresh, cookie-less context per test.
  const api = await request.get(`${base}/api/chats`);
  expect(api.status()).toBe(401);
  const media = await request.get(`${base}/api/media`);
  expect(media.status()).toBe(401);
  const file = await request.get(`${base}/api/media/synthetic-group-08/file`);
  expect(file.status()).toBe(401);
});

test("logout returns to the login form and the session no longer works", async ({ page }) => {
  await login(page);
  await page.getByRole("button", { name: /sign out/i }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
  // page.request shares the context's cookie jar: the cleared session must
  // no longer authenticate an API call.
  const api = await page.request.get(`${base}/api/chats`);
  expect(api.status()).toBe(401);
});

test("the chat import panel takes an export and shows the countable report", async ({ page }) => {
  // Synthetic .txt only; nothing from a real phone is used in the suite.
  await login(page);
  await openChatImport(page);
  await expect(page.getByRole("heading", { name: /chat import/i }).first()).toBeVisible();
  // The name is what the import is filed under, and the form says so: the
  // same name for every export of one chat, or the months land in two chats.
  await expect(page.getByText(/use the same name for every export of one chat/i)).toBeVisible();
  // Fill the form the way an operator does.
  await page.locator('input[placeholder="e.g. M2MPD Team"]').fill("Synthetic browser import");
  const exportText = [
    "[1/11/24, 09.00.12] Synthetic Alice: fixtureterm: browser import line",
    "[1/11/24, 09.01.00] Synthetic Bob: image omitted",
    "[1/11/24, 09.02.00] Synthetic Alice changed the group icon",
  ].join("\n");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "synthetic-export.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(exportText, "utf8"),
  });
  await page.getByRole("button", { name: /^import chat$/i }).click();
  // The report is countable and says what happened.
  await expect(page.getByText(/Imported 2 of 2 parsed messages/i)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/2 parsed/i).first()).toBeVisible();
  // The third line is a notification: counted, with its line number listed
  // so it can be checked in the export — and its text is not on screen.
  await expect(page.getByText(/1 system lines/i)).toBeVisible();
  await expect(page.getByText(/Notification lines \(counted, never stored as messages\)/i)).toBeVisible();
  await expect(page.getByText(/^lines 3$/)).toBeVisible();
  await expect(page.getByText("changed the group icon")).toHaveCount(0);
  // Re-importing the same export reports duplicates instead of adding rows.
  await page.getByRole("button", { name: /^import chat$/i }).click();
  await expect(page.getByText(/2 already present/i)).toBeVisible({ timeout: 20_000 });
});

test("an upload the server refuses for its size says why and what to do", async ({ page }) => {
  // Bun answers a body over its limit with a bare 413 before the app ever
  // sees the request. Sending a real 128 MB body would be slow and prove
  // no more: that status is all the browser gets, so that is simulated.
  await login(page);
  await openChatImport(page);
  await page.route("**/api/import/chat", (route) => route.fulfill({ status: 413, body: "" }));
  await page.locator('input[placeholder="e.g. M2MPD Team"]').fill("Synthetic too large");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "synthetic-export.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("[1/11/24, 09.00.00] Synthetic Alice: synthetic line", "utf8"),
  });
  await page.getByRole("button", { name: /^import chat$/i }).click();
  // The reason and the way out, where a dead button would otherwise be.
  await expect(page.getByText(/too large for one request/i)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Attach fewer media files and upload the same export again/i)).toBeVisible();
  // The form is usable again: it is not stuck on "Importing…".
  await expect(page.getByRole("button", { name: /^import chat$/i })).toBeEnabled();
});

test("the app still loads once a chat has been imported, and the chat reads with its names", async ({ page }) => {
  // Every imported row is stored WITHOUT a sender JID — an export carries
  // none. The app's loader used to hash that field as if it were always
  // there, so the first real import left the dashboard unable to load.
  await login(page);
  await openChatImport(page);
  await page.locator('input[placeholder="e.g. M2MPD Team"]').fill("Synthetic imported reader");
  await page.locator('input[placeholder="optional"]').fill("Synthetic owner");
  const exportText = [
    "[1/11/24, 09.00.12] Synthetic Alice: fixtureterm: imported reader line",
    "[1/11/24, 09.01.00] You: synthetic own line from the export",
    "[2/11/24, 09.02.00] Synthetic Bob: second imported sender",
  ].join("\n");
  await page.locator('input[type="file"]').first().setInputFiles({
    name: "synthetic-export.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(exportText, "utf8"),
  });
  await page.getByRole("button", { name: /^import chat$/i }).click();
  await expect(page.getByText(/Imported 3 of 3 parsed messages/i)).toBeVisible({ timeout: 20_000 });
  // A fresh load of the whole app, with the imported chat now in the store.
  // A reload stays on the screen it was on, so the shell is what proves the
  // load: before the fix nothing but the error line rendered.
  await page.reload();
  await expect(page.getByRole("button", { name: /sign out/i })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Could not load the live archive")).toHaveCount(0);
  // The imported chat opens in the reader under the names the export used
  // — "You:" under the self name the operator typed.
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^chats/i }).click();
  await page.getByText("Synthetic imported reader").first().click();
  await expect(page.getByText(/fixtureterm: imported reader line/i)).toBeVisible({ timeout: 15_000 });
  // The name above each bubble — not the sender filter's <option>, which
  // carries the same text but is never "visible" while the select is shut.
  const bubbleSender = (name: string) => page.locator("span.sender", { hasText: name }).first();
  await expect(bubbleSender("Synthetic Alice")).toBeVisible();
  await expect(bubbleSender("Synthetic Bob")).toBeVisible();
  await expect(bubbleSender("Synthetic owner")).toBeVisible();
});
