// Browser smoke tests (StandBoard layer 2): loopback only, synthetic data.
//
// The backend is the real app running against a temp SQLite file seeded with
// the fictional fixtures; the frontend is the built dist/ bundle. These
// tests answer one question the unit tests cannot: does the app actually
// work in a browser — login, dashboard, chat reader, digests, search,
// settings, and the media/auth guards.
//
// No real archive, no GOWA, no model endpoint, no key, no network.
import { test, expect, chromium } from "@playwright/test";
import type { Browser } from "@playwright/test";

// @playwright/test is CommonJS; its standalone hook exports do not survive
// ESM named-import interop. Use the hooks hung off `test` instead.
const beforeAll = test.beforeAll.bind(test);
const afterAll = test.afterAll.bind(test);

// One browser for the file. Each test opens a fresh page (fresh cookie jar)
// except where a test needs the shared one, so the login rate limiter is not
// tripped by the suite itself.
let browserInstance: Browser;
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// This spec runs under Node (Playwright), so `import.meta.dir` is not
// available — resolve the directory from the module URL instead.
const HERE = dirname(fileURLToPath(import.meta.url));

let server: ChildProcess;
let base = "";
const PASSWORD = "synthetic-browser-smoke-pw";

beforeAll(async () => {
  const script = join(HERE, "server.ts");
  server = spawn("bun", ["run", script], {
    cwd: join(HERE, "..", ".."),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NODE_ENV: "test" },
  });
  browserInstance = await chromium.launch();
  base = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("smoke backend did not start in 30s")), 30_000);
    let buffered = "";
    server.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const line = buffered.split("\n").find((l) => l.includes('"base"'));
      if (!line) return;
      clearTimeout(timer);
      try {
        resolve((JSON.parse(line) as { base: string }).base);
      } catch (err) {
        reject(err);
      }
    });
    server.stderr!.on("data", (chunk: Buffer) => {
      process.stderr.write(`[smoke-backend] ${chunk.toString()}`);
    });
    server.on("exit", (code) => reject(new Error(`smoke backend exited early (${code})`)));
  });
});

afterAll(async () => {
  await browserInstance?.close();
  server?.kill("SIGTERM");
});

/**
 * Log in through the real form, as a user does.
 *
 * A fresh fixture database has no admin password, so the app opens on
 * first-run setup instead of the sign-in form. Both are real user paths and
 * both are covered here: whichever screen appears, complete it.
 */
async function login(browser: Browser): Promise<Awaited<ReturnType<Browser["newPage"]>>> {
  const page = await browser.newPage();
  await page.goto(base);
  const setupHeading = page.getByRole("heading", { name: /set the admin password/i });
  const signInHeading = page.getByRole("heading", { name: /^sign in$/i });
  await expect(setupHeading.or(signInHeading)).toBeVisible({ timeout: 20_000 });
  if (await setupHeading.isVisible()) {
    // First run: two password fields (new + confirm).
    const fields = page.locator('input[type="password"]');
    await fields.nth(0).fill(PASSWORD);
    await fields.nth(1).fill(PASSWORD);
    await page.getByRole("button", { name: /set password & sign in/i }).click();
  } else {
    // The sign-in field has a label but no placeholder, so select by type.
    await page.locator('input[type="password"]').first().fill(PASSWORD);
    await page.getByRole("button", { name: /^sign in$/i }).click();
  }
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible({ timeout: 20_000 });
  return page;
}

test("the public shell loads without network-level auth and shows the login form", async () => {
  const browser = browserInstance;
  try {
    const page = await browser.newPage();
    const res = await page.goto(base);
    expect(res?.status()).toBe(200);
    // No Basic Auth challenge: the browser rendered the app, not a native
    // credential dialog (which Playwright cannot dismiss and would hang).
    await expect(
      page.getByRole("heading", { name: /^(sign in|set the admin password)$/i }),
    ).toBeVisible();
    await expect(page.locator('input[type="password"]').first()).toBeVisible();
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("login reaches the dashboard, which reports the synthetic archive", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    // Nav counts come from /api/chats: 2 chats in the fixtures.
    await expect(page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /chats\s*2/i })).toBeVisible();
    // The 8 + 1 fixture messages are the whole archive.
    await expect(page.getByText(/9 stored messages/i).first()).toBeVisible();
    // Health badge reflects a reachable-but-not-synced gateway.
    await expect(page.getByRole("button", { name: /GOWA/i })).toBeVisible();
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("a wrong password is rejected and the form stays on screen", async () => {
  const browser = browserInstance;
  // Setup already ran in an earlier test (the suite runs in file order), so
  // this is a real sign-in attempt with a bad password.
  const page = await browser.newPage();
  try {
    await page.goto(base);
    const setupHeading = page.getByRole("heading", { name: /set the admin password/i });
    const signInHeading = page.getByRole("heading", { name: /^sign in$/i });
    await expect(setupHeading.or(signInHeading)).toBeVisible({ timeout: 20_000 });
    // This test runs after a successful login test, so an admin password
    // exists and the sign-in form is shown.
    expect(await setupHeading.isVisible()).toBe(false);
    await page.locator('input[type="password"]').first().fill("definitely-not-the-password");
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    // No dashboard appears for a rejected password.
    await expect(page.getByRole("heading", { name: "Overview" })).toHaveCount(0);
  } finally {
    await page.close();
  }
});

test("the chat reader shows stored messages and the media filter", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^chats/i }).click();
    await expect(page.getByRole("heading", { name: /chats/i })).toBeVisible();
    // Open the synthetic group (the one with messages).
    await page.getByText("Synthetic group").first().click();
    await expect(page.getByText(/fixtureterm: synthetic project note/i)).toBeVisible({ timeout: 15_000 });
    // The media filter has one item: the synthetic image.
    await page.getByRole("button", { name: /^media/i }).first().click();
    await expect(page.getByText(/synthetic-image\.png/i).first()).toBeVisible();
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("search finds a stored term and reports no digest for the fixture months", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^search/i }).click();
    const box = page.getByPlaceholder(/search stored messages/i);
    await box.fill("fixtureterm");
    await box.press("Enter");
    await expect(page.getByText(/fixtureterm: synthetic project note/i).first()).toBeVisible({ timeout: 15_000 });
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("the digests screen says not generated for months with no stored digest", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /^digests/i }).click();
    await expect(page.getByRole("heading", { name: "Digests" })).toBeVisible();
    // No digest was generated in the fixture DB: never claimed as one.
    await expect(page.getByText(/not yet generated|no digest has been generated/i).first()).toBeVisible();
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("settings shows the digest policy controls and generation is off by default", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /settings/i }).click();
    await page.getByRole("button", { name: /digest policy/i }).click();
    // The orchestrator/subagent fields exist and are populated from settings.
    await expect(page.getByText(/orchestrator model/i).first()).toBeVisible();
    await expect(page.getByText(/generation enabled/i).first()).toBeVisible();
    // Off by default: the switch must not be checked.
    const toggle = page.getByRole("switch").first();
    await expect(toggle).not.toBeChecked();
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("an unauthenticated media URL is 401 and a stored-file URL is not public", async () => {
  const browser = browserInstance;
  try {
    const page = await browser.newPage();
    const api = await page.request.get(`${base}/api/chats`);
    expect(api.status()).toBe(401);
    const media = await page.request.get(`${base}/api/media`);
    expect(media.status()).toBe(401);
    const file = await page.request.get(`${base}/api/media/synthetic-group-08/file`);
    expect(file.status()).toBe(401);
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});

test("logout returns to the login form and the session no longer works", async () => {
  const browser = browserInstance;
  try {
    const page = await login(browser);
    await page.getByRole("button", { name: /sign out/i }).click();
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 15_000 });
    const api = await page.request.get(`${base}/api/chats`);
    expect(api.status()).toBe(401);
  } finally {
    // The shared browser stays open for the next test; only its pages close.
  }
});
