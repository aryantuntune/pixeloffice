import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, webkit } from "playwright";

const url = new URL("./index.html", import.meta.url).href;
const examples = ["places", "route", "door", "change", "blocked", "unavailable", "confirm", "cancel", "floor", "retired"];
const sizes = [[1440, 900], [1280, 720], [390, 844], [740, 360]];

for (const engine of [chromium, webkit]) {
  test(engine.name() + " · offline design plates", async () => {
    const browser = await engine.launch();
    try {
      for (const [width, height] of sizes) {
        const page = await browser.newPage({ viewport: { width, height }, offline: true });
        const errors = [];
        page.on("pageerror", error => errors.push(error.message));
        page.on("request", request => {
          if (!request.url().startsWith("file:")) errors.push(request.url());
        });
        await page.goto(url);
        const links = page.getByRole("navigation").getByRole("link");
        assert.equal(await links.count(), examples.length);
        assert.equal(await page.locator("article:visible").getAttribute("id"), "places");
        for (const [index, id] of examples.entries()) {
          const link = links.nth(index);
          await link.focus();
          await page.keyboard.press("Enter");
          const plate = page.locator("article:visible");
          assert.equal(await plate.getAttribute("id"), id);
          const info = await plate.evaluate(article => {
            const canvas = article.querySelector("canvas");
            const bounds = article.getBoundingClientRect();
            const header = document.querySelector("header");
            const selected = document.querySelector('nav a[href="#' + article.id + '"]');
            const active = selected.getBoundingClientRect();
            const inactive = Array.from(article.querySelectorAll("button")).every(button => button.disabled);
            return {
              width: document.documentElement.scrollWidth,
              bottom: bounds.bottom,
              top: header.getBoundingClientRect().top,
              selected: active.left >= 0 && active.right <= innerWidth && active.top >= 0,
              preview: header.innerText,
              caption: article.querySelector("figcaption").innerText,
              inactive,
              actions: Array.from(article.querySelectorAll("button"), button => button.textContent),
              image: canvas?.getAttribute("aria-label"),
              painted: canvas?.getContext("2d").getImageData(8, 8, 1, 1).data[3],
            };
          });
          assert.equal(info.width, width, id);
          assert.ok(info.top >= 0 && info.selected, id + " clips the heading or example at " + width);
          assert.ok(info.bottom <= height, id + " extends below view at " + width);
          assert.match(info.preview, /Preview only/);
          assert.match(info.caption, /^Floor [23] · /);
          assert.ok(info.inactive, id);
          assert.equal(info.actions.includes("Walk here"), ["route", "door", "change"].includes(id));
          if (info.actions.includes("Walk here")) assert.ok(info.actions.includes("Cancel"));
          if (id === "unavailable") assert.ok(!info.image);
          else {
            assert.ok(info.image);
            assert.equal(info.painted, 255);
          }
        }
        assert.deepEqual(errors, []);
        await page.close();
      }
    } finally {
      await browser.close();
    }
  });
}
