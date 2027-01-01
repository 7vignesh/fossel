import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { expect, test as base, type Page } from "@playwright/test";

const LEGACY = "http://127.0.0.1:4310";
const NEXT = "http://127.0.0.1:4311";
const PAGES = ["/docs/cli/", "/docs/gemini-cli/"];
/** Provisional hard ceiling for initial JavaScript, compressed (issue #353). */
const JS_CEILING = 140_000;

/** Every test runs offline from third parties and fails on any page error. */
const test = base.extend<{ errors: string[] }>({
  errors: [
    async ({ context, page }, use) => {
      const errors: string[] = [];
      await context.route(/fonts\.googleapis\.com/, (route) => route.fulfill({ contentType: "text/css", body: "" }));
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error") errors.push(message.text());
      });
      await use(errors);
      expect(errors).toEqual([]);
    },
    { auto: true },
  ],
});

/** What a reader, a search engine or a link checker sees. */
function describePage(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector("[data-docs-body]");
    // The React version wraps the generated article body in one element.
    if (body) body.replaceWith(...body.childNodes);
    const tidy = (html = "") => html.replace(/>\s+</g, "><").trim();
    const meta = (name: string) => document.querySelector(`meta[name="${name}"]`)?.getAttribute("content");
    return {
      lang: document.documentElement.lang,
      title: document.title,
      description: meta("description"),
      viewport: meta("viewport")?.replace("1.0", "1"),
      article: tidy(document.querySelector("article")?.innerHTML),
      sidebar: tidy(document.querySelector("aside")?.innerHTML),
      text: document.body.innerText,
      links: [...document.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href"), a.target, a.rel]),
      buttons: [...document.querySelectorAll("button")].map((b) => b.getAttribute("aria-label")),
    };
  });
}

for (const path of PAGES) {
  test(`${path} has the same content, metadata and links`, async ({ page }) => {
    await page.goto(LEGACY + path);
    const legacy = await describePage(page);
    await page.goto(NEXT + path, { waitUntil: "networkidle" });
    expect(await describePage(page)).toEqual(legacy);
    expect(legacy.article.length).toBeGreaterThan(1000);
  });

  for (const theme of ["light", "dark"] as const) {
    for (const width of [320, 390, 768, 1280]) {
      test(`${path} looks the same at ${width}px in ${theme}`, async ({ page }, testInfo) => {
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.setViewportSize({ width, height: 900 });
        await page.goto(LEGACY + path, { waitUntil: "networkidle" });
        // The current site is the expected image, so none needs committing.
        const name = `${path.split("/")[2]}-${theme}-${width}.png`;
        const expected = testInfo.snapshotPath(name);
        mkdirSync(dirname(expected), { recursive: true });
        writeFileSync(expected, await page.screenshot({ animations: "disabled", caret: "hide", scale: "css" }));
        const pageSize = () =>
          page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight]);
        const legacySize = await pageSize();

        await page.goto(NEXT + path, { waitUntil: "networkidle" });
        await expect(page).toHaveScreenshot(name, { maxDiffPixelRatio: 0.001 });
        expect(await pageSize()).toEqual(legacySize);
      });
    }
  }
}

test("the first paint uses the saved theme, then the system theme", async ({ browser }) => {
  for (const saved of [null, "invalid", "light", "dark"]) {
    for (const system of ["light", "dark"] as const) {
      const context = await browser.newContext({ colorScheme: system });
      await context.route(/fonts\.googleapis\.com/, (route) => route.fulfill({ contentType: "text/css", body: "" }));
      // Without the app's scripts, only the inline head script can set it.
      await context.route("**/_next/static/**/*.js", (route) => route.abort());
      if (saved) await context.addInitScript((value) => localStorage.setItem("fossel-theme", value), saved);
      const page = await context.newPage();
      await page.goto(`${NEXT}/docs/gemini-cli/`);
      const expected = saved === "light" || saved === "dark" ? saved : system;
      await expect(page.locator("html"), `${saved}/${system}`).toHaveAttribute("data-theme", expected);
      await context.close();
    }
  }
});

test("the theme button switches, saves only on click, and survives a reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(`${NEXT}/docs/gemini-cli/`, { waitUntil: "networkidle" });
  const saved = () => page.evaluate(() => localStorage.getItem("fossel-theme"));
  expect(await saved()).toBeNull();
  await expect(page.locator("[data-theme-toggle] circle")).toHaveCount(1);
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(await saved()).toBe("dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("the theme button still works when storage is blocked", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", {
      get() {
        throw new Error("blocked");
      },
    });
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(`${NEXT}/docs/gemini-cli/`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("the mobile drawer opens, and closes every way the current one does", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${NEXT}/docs/gemini-cli/`, { waitUntil: "networkidle" });
  const button = page.getByRole("button", { name: "Toggle navigation" });
  const sidebar = page.locator("#docs-sidebar");
  const open = async () => {
    await button.click();
    await expect(sidebar).toBeVisible();
    await expect(button).toHaveAttribute("aria-expanded", "true");
  };
  const closed = async () => {
    await expect(sidebar).toBeHidden();
    await expect(button).toHaveAttribute("aria-expanded", "false");
  };

  await closed();
  await open();
  await button.click();
  await closed();
  await open();
  await page.keyboard.press("Escape");
  await closed();
  await expect(button).toBeFocused();
  await open();
  await page.locator(".docs-scrim").click({ position: { x: 380, y: 400 } });
  await closed();
  await open();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.setViewportSize({ width: 390, height: 800 });
  await closed();
  await open();
  await sidebar.getByRole("link", { name: "CLI & Configuration" }).click();
  await expect(page).toHaveURL(`${NEXT}/docs/cli/`);
});

test("copy buttons copy the code, or select it when the clipboard is refused", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: NEXT });
  await page.goto(`${NEXT}/docs/gemini-cli/`, { waitUntil: "networkidle" });
  const block = page.locator(".code").first();
  const code = await block.locator("pre code").textContent();
  await block.locator(".code-copy").click();
  await expect(block.locator(".code-copy-label")).toHaveText("copied");
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  expect(clipboard.replace(/\r\n/g, "\n")).toBe(code);
  await expect(block.locator(".code-copy-label")).toHaveText("copy");

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  await block.locator(".code-copy").click();
  await expect(block.locator(".code-copy-label")).toHaveText("selected");
  expect(await page.evaluate(() => getSelection()?.toString().trim())).toBe(code?.trim());
});

test("the page is complete without JavaScript", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  await context.route(/fonts\.googleapis\.com/, (route) => route.fulfill({ contentType: "text/css", body: "" }));
  const page = await context.newPage();
  await page.goto(`${LEGACY}/docs/cli/`);
  const legacy = await page.locator("article").innerText();
  await page.goto(`${NEXT}/docs/cli/`);
  expect(await page.locator("article").innerText()).toBe(legacy);
  await context.close();
});

for (const path of ["/framework-floor/", ...PAGES]) {
  test(`${path} stays under the JavaScript ceiling and loads no third-party script`, async ({ page }) => {
    const scripts: { url: string; body: Promise<Buffer> }[] = [];
    page.on("response", (response) => {
      if (response.request().resourceType() === "script") scripts.push({ url: response.url(), body: response.body() });
    });
    await page.goto(NEXT + path, { waitUntil: "networkidle" });
    expect(scripts.length).toBeGreaterThan(0);
    let total = 0;
    for (const { url, body } of scripts) {
      expect(url.startsWith(NEXT)).toBe(true);
      total += brotliCompressSync(await body, { params: { [constants.BROTLI_PARAM_QUALITY]: 3 } }).length;
    }
    expect(total).toBeLessThanOrEqual(JS_CEILING);
  });
}
