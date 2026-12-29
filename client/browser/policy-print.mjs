// Local opt-in print regression. Requires the existing Playwright Chromium
// browser and Poppler's pdftotext (test environment only, not an app dependency).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const { output } = await build({
  root: here, configFile: false, envFile: false, publicDir: false, logLevel: "warn",
  build: { write: false, target: "es2022", cssCodeSplit: false,
    rollupOptions: { input: fileURLToPath(new URL("policy-print.fixture.ts", import.meta.url)),
      // This offline fixture injects one self-contained script, not a deployed bundle.
      output: { inlineDynamicImports: true, entryFileNames: "policy-print.js", assetFileNames: "policy-print.[ext]" } } },
});
const js = output.find(file => file.fileName === "policy-print.js")?.code;
const css = output.find(file => file.fileName === "policy-print.css")?.source;
assert.ok(js && css && output.length === 2);
const normalize = s => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const executablePath = process.env.PIXELOFFICE_CHROMIUM_EXECUTABLE || undefined;
const browser = await chromium.launch({ executablePath });
try {
  let copies = 0;
  for (const route of ["privacy", "terms"]) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, offline: true,
      deviceScaleFactor: 1, reducedMotion: "reduce", colorScheme: "light", locale: "en-US" });
    try {
      await page.route("**/*", r => r.abort());
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      // No network: render the actual bundled page into an inert local DOM.
      await page.goto("about:blank#" + route);
      await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><body><div id="public-root"></div><div id="game-root"></div><div id="hud-root"></div><div id="login-root"></div></body></html>');
      await page.addStyleTag({ content: css });
      await page.addScriptTag({ content: js });
      const expected = await page.locator("article > .po-kicker, article h1, article section > h2, article section > p, footer > span, footer > a").allTextContents();
      assert.equal(await page.locator("article h1").textContent(), route === "privacy" ? "Privacy Policy" : "Terms and Conditions");
      assert.ok(expected.some(s => s.includes("support@pixeloffice.app")));
      const overflow = () => page.evaluate(() => [document.documentElement, document.body, document.querySelector("#public-root")].map(e => {
        const style = getComputedStyle(e); return [style.overflowX, style.overflowY];
      }));
      const screen = await overflow();
      assert.deepEqual(screen, [["hidden","hidden"],["hidden","auto"],["hidden","hidden"]]);
      await page.emulateMedia({ media: "print" });
      assert.deepEqual(await overflow(), [["visible","visible"],["visible","visible"],["visible","visible"]]);
      // A non-policy public shell remains unchanged even when printed.
      await page.locator(".po-policy").evaluate(el => el.classList.remove("po-policy"));
      assert.deepEqual(await overflow(), screen);
      await page.locator("#public-root > .po-entry").evaluate(el => el.classList.add("po-policy"));
      for (const format of ["A4", "Letter"]) {
        for (const [scale, margin] of [[1, ".5in"], [1, "1in"], [1.25, ".5in"]]) {
          for (const printBackground of [false,true]) {
            const pdf = await page.pdf({ format, scale, printBackground, displayHeaderFooter: false,
              margin: { top: margin, bottom: margin, left: margin, right: margin } });
            let remaining = normalize(execFileSync("pdftotext", ["-", "-"], { input: pdf, encoding: "utf8" }));
            for (const value of expected) {
              const part = normalize(value), start = remaining.indexOf(part);
              assert.ok(part && start >= 0, `${route} ${format} ${scale} ${margin}, background ${printBackground}: missing or out-of-order ${value}`);
              remaining = remaining.slice(start + part.length);
            }
            copies++;
          }
        }
      }
      await page.emulateMedia({ media: "screen" });
      assert.deepEqual(await overflow(), screen);
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
  console.log(`Policy print regression: ${copies} complete PDFs in Chromium ${browser.version()}; policy-only print flow and unchanged screen overflow verified.`);
} finally { await browser.close(); }
