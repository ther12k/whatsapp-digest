// First-run setup form (browser smoke, own backend, no setup yet).
//
// app.spec.ts covers the signed-in app and does its first-run setup through
// the API; this spec is the one place the SETUP FORM itself is driven, so a
// regression in the two-field password screen cannot slip through. Its own
// backend means the form is on screen on first load — no test order.
import { expect, test } from "@playwright/test";
import { PASSWORD, setupAdmin, startServer, stopServer, type SmokeServer } from "./harness";

// @playwright/test is CommonJS; its standalone hook exports do not survive
// ESM named-import interop. Use the hooks hung off `test` instead.
const beforeAll = test.beforeAll.bind(test);
const afterAll = test.afterAll.bind(test);

let server: SmokeServer;

beforeAll(async () => {
  server = await startServer();
});

afterAll(() => {
  stopServer(server);
});

test("first-run setup: the form asks for the password twice and signs in", async ({ page }) => {
  await page.goto(server.base);
  await expect(page.getByRole("heading", { name: /set the admin password/i })).toBeVisible();
  const fields = page.locator('input[type="password"]');
  await expect(fields).toHaveCount(2);
  await fields.nth(0).fill(PASSWORD);
  await fields.nth(1).fill(PASSWORD);
  await page.getByRole("button", { name: /set password & sign in/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible({ timeout: 20_000 });
});

test("the setup form is gone once a password exists, and the API refuses a second setup", async ({ page, request }) => {
  // Self-sufficient: create the password through the API if this test runs
  // alone (the first test does not have to have run), so no test depends on
  // another having done the setup.
  await setupAdmin(server.base, PASSWORD).catch(() => {
    // A second setup is refused once a password exists — that is the point.
  });
  await page.goto(server.base);
  await expect(page.getByRole("heading", { name: /^sign in$/i })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: /set the admin password/i })).toHaveCount(0);
  // And the API refuses a second setup without disclosing a default.
  const again = await request.post(`${server.base}/api/auth/setup`, { data: { password: PASSWORD } });
  expect([400, 409]).toContain(again.status());
});
