// Deployment env var vs. the Settings screen (browser smoke).
//
// The merged regression: the store saved the WHOLE settings object on any
// change, so saving the workspace name also stored the four digest fields at
// whatever the form displayed — silently pinning the built-in default over a
// DIGEST_* environment variable. This spec spawns its backend with
// DIGEST_ORCHESTRATOR_MODEL set and proves a UI save of an unrelated field
// leaves the env value in charge, from the screen all the way through to
// what generation would call.
import { expect, test, type Page } from "@playwright/test";
import { PASSWORD, setupAdmin, startServer, stopServer, type SmokeServer } from "./harness";

// @playwright/test is CommonJS; its standalone hook exports do not survive
// ESM named-import interop. Use the hooks hung off `test` instead.
const beforeAll = test.beforeAll.bind(test);
const afterAll = test.afterAll.bind(test);

const ENV_MODEL = "env/browser-orchestrator";
let server: SmokeServer;
let base = "";

beforeAll(async () => {
  server = await startServer({ DIGEST_ORCHESTRATOR_MODEL: ENV_MODEL });
  base = server.base;
  await setupAdmin(base, PASSWORD);
});

afterAll(() => {
  stopServer(server);
});

async function login(page: Page): Promise<void> {
  await page.goto(base);
  await expect(page.getByRole("heading", { name: /^sign in$/i })).toBeVisible({ timeout: 20_000 });
  await page.locator('input[type="password"]').first().fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible({ timeout: 20_000 });
}

test("an env-set model survives saving an unrelated setting in the UI", async ({ page }) => {
  await login(page);
  await page.getByRole("navigation", { name: /primary/i }).getByRole("button", { name: /settings/i }).click();
  await page.getByRole("button", { name: /digest policy/i }).click();
  // The field shows the effective value (the env model), not the built-in
  // default — otherwise the screen would lie and a save would pin it.
  const orchestrator = page.locator('input[list="digest-models"]').first();
  await expect(orchestrator).toHaveValue(ENV_MODEL);
  // Change only the workspace name and save.
  await page.getByRole("button", { name: /general/i }).click();
  await page.getByRole("textbox").first().fill("Synthetic env-safe workspace");
  await page.getByRole("button", { name: /^save/i }).first().click();
  await expect
    .poll(async () => {
      const res = await page.request.get(`${base}/api/settings`);
      const body = (await res.json()) as { settings: Record<string, unknown> };
      return body.settings.workspaceName;
    })
    .toBe("Synthetic env-safe workspace");
  // And generation still uses the env value: the save did not pin the field.
  const digests = await page.request.get(`${base}/api/digests`);
  const body = (await digests.json()) as {
    generation: { primary: string; sources: Record<string, string> };
  };
  expect(body.generation.primary).toBe(ENV_MODEL);
  expect(body.generation.sources.orchestrator).toBe("env");
});
