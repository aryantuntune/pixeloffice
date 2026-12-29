import assert from "node:assert/strict";
import { expect } from "playwright/test";

// The inert surface has no HUD obstacles. 152px leaves 136px for the dock.
export async function checkRinging(page) {
  const header = page.locator(".call-panel-header");
  const list = header.locator(".call-panel-header-left");
  const expand = header.getByRole("button", { name: "Expand theater mode" });
  const mode = value => page.waitForFunction(expected => {
    const header = document.querySelector(".call-panel-header");
    return (header.dataset.ringing ?? "full") === expected;
  }, value);
  const fits = async selector => {
    const gap = await page.locator(selector).evaluate(el => {
      const buttons = document.querySelector(".call-controls").getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      return buttons.top - range.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 4, selector + " should clear the painted outline, got " + gap);
  };
  await mode("summary");
  const visible = header.locator(".call-ringing-count:visible");
  await expect(visible).toHaveText("Ringing 2 people…");
  await expect(header.locator(".call-pending")).toBeHidden();
  assert.equal(await expand.getAttribute("aria-describedby"), "call-ringing-title call-ringing-names");
  const description = "Video call · 2 people Ringing Alexandra Montgomery, Priyanka Venkataraman…";
  await expect(expand).toHaveAccessibleDescription(description);
  assert.ok(await page.locator(".call-tiles").evaluate(e => e.getBoundingClientRect().height > 0));
  await fits(".call-ringing-count:visible");
  await page.locator(".call-btn-mic").focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await expand.evaluate(el => el.matches(":focus-visible")));
  // A title can change without changing the count, the dock or the viewport.
  const titleOnly = await page.addStyleTag({ content: ".call-panel-title { font-size: 20px !important }" });
  await mode("count");
  await expect(expand).toHaveAccessibleDescription(description);
  await titleOnly.evaluate(el => el.remove());
  await mode("summary");
  const large = await page.addStyleTag({ content: `
    .call-panel-title { font-size: 17px !important; line-height: 1.25 }
    .call-pending, .call-ringing-count { font-size: 16px !important; line-height: 1.25 }` });
  await mode("count");
  await expect(header.locator(".call-panel-title")).toBeHidden();
  await fits(".call-ringing-count:visible");
  const caption = header.locator(":scope > .call-tile-name");
  await expect(caption).toBeVisible();
  const clear = await caption.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(document.querySelector(".call-ringing-count"));
    const buttons = document.querySelector(".call-panel-header-actions").getBoundingClientRect();
    return text.getBoundingClientRect().right + 2 <= rect.left && rect.right + 2 <= buttons.left - 4;
  });
  assert.ok(clear, "the caption clears both the visible count and the tool outline");
  // Force the ordinary count, then even its shortest wording, past the
  // available width. A partial word under a control is not a fallback.
  const type = size => page.addStyleTag({ content:
    ".call-pending, .call-ringing-count { font-size: " + size + "px !important; line-height: 1.25 }" });
  const bigger = await type(24);
  await mode("short");
  await expect(visible).toHaveText("2 ringing");
  await fits(".call-ringing-count:visible");
  await expect(expand).toHaveAccessibleDescription(description);
  await expect(caption).toBeVisible();
  const largest = await type(52);
  await mode("cue");
  await expect(visible).toHaveCount(0);
  await expect(expand).toHaveAccessibleDescription(description);
  assert.ok(await expand.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.matches(":focus-visible") && /Names|List/.test(getComputedStyle(el, "::after").content) &&
      el.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 5));
  }));
  await page.keyboard.press("Enter");
  await mode("list");
  await expect(list).toHaveAttribute("tabindex", "0");
  await page.keyboard.press("Space");
  await mode("cue");
  await largest.evaluate(el => el.remove());
  await mode("short");
  await bigger.evaluate(el => el.remove());
  await mode("count");
  await page.keyboard.press("Enter");
  await mode("list");
  assert.ok(await header.locator(".call-ringing-cue").isVisible());
  assert.equal(await list.getAttribute("tabindex"), "0");
  await list.focus();
  await page.keyboard.press("Home");
  assert.ok(await list.evaluate(e => e.scrollTop === 0 && e.scrollHeight > e.clientHeight &&
    e.clientWidth >= e.scrollWidth && e.querySelector(".call-panel-title").getBoundingClientRect().top >=
    e.getBoundingClientRect().top));
  // A refit on the very next frame must not cancel a native keyboard scroll.
  // Also check the settled position when resizing without any user input.
  const readTo = async key => {
    await page.keyboard.press(key);
    await page.evaluate(() => visualViewport.dispatchEvent(new Event("scroll")));
    await page.waitForFunction(key => {
      const e = document.querySelector(".call-panel-header-left");
      return document.activeElement === e && e.scrollHeight > e.clientHeight &&
        (key === "Home" ? e.scrollTop === 0 : e.scrollTop + e.clientHeight >= e.scrollHeight);
    }, key);
  };
  await readTo("End");
  await fits(".call-pending");
  const bottom = await list.evaluate(e => e.scrollTop);
  await page.evaluate(() => visualViewport.dispatchEvent(new Event("scroll")));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await list.evaluate(e => e.scrollTop), bottom);
  await readTo("Home");
  await expand.focus();
  await page.keyboard.press("Space");
  await mode("count");
  assert.equal(await list.getAttribute("tabindex"), null);
  await large.evaluate(el => el.remove());
  await mode("summary");
  await page.setViewportSize({ width: 304, height: 173 });
  await mode("full");
  const namesOnly = await page.addStyleTag({ content: ".call-pending { font-size: 16px !important }" });
  await mode("summary");
  await namesOnly.evaluate(el => el.remove());
  await mode("full");
  await page.setViewportSize({ width: 304, height: 151 });
  await page.locator(".controls-only").waitFor({ state: "attached" });
  assert.ok(await page.locator(".call-root").evaluate(el => el === document.activeElement));
  await page.setViewportSize({ width: 390, height: 844 });
  await header.locator(".call-pending").waitFor({ state: "visible" });
  await mode("full");
  await fits(".call-pending");
  assert.equal(await list.getAttribute("tabindex"), null);
  assert.equal(await expand.getAttribute("aria-describedby"), null);
  assert.deepEqual(await page.evaluate(() => window.result()), []);
  return "summary, live type change, expanded scroll endpoints, controls only and full names";
}
