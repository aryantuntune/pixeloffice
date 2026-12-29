import assert from "node:assert/strict";
import { expect } from "playwright/test";

const settle = page => page.evaluate(() => new Promise(done =>
  requestAnimationFrame(() => requestAnimationFrame(() => done()))));

// A word can be split across lines with no scrollWidth overflow. Measure the
// painted ranges, including the network text in the shared button footprint.
function readToolbar() {
  const find = selector => document.querySelector(selector);
  const button = find(".hud-status-pill");
  const badge = find(".hud-self-place .place-pill");
  const label = button.children[1];
  const box = button.getBoundingClientRect();
  const split = [];
  const range = document.createRange();
  for (const el of [label, badge].filter(Boolean)) {
    const node = el.firstChild;
    for (const match of node.data.matchAll(/\S+/gu)) {
      range.setStart(node, match.index);
      range.setEnd(node, match.index + match[0].length);
      const rects = [...range.getClientRects()];
      if (new Set(rects.map(r => r.top)).size > 1) split.push(match[0]);
    }
  }
  range.selectNodeContents(label);
  const text = range.getBoundingClientRect(), tag = badge?.getBoundingClientRect();
  const clear = !tag || (tag.top >= text.bottom && tag.bottom <= box.bottom &&
    tag.left >= box.left && tag.right <= box.right && badge.scrollWidth <= badge.clientWidth);
  const otherTargets = [".hud-floor-btn", ".hud-sidebar-toggle", ".hud-toggle-btn",
    ".settings-trigger:not(.hud-toggle-btn)"].map(selector => find(selector).getBoundingClientRect());
  const separated = otherTargets.every(r => r.right + 4 <= box.left || box.right + 4 <= r.left ||
    r.bottom + 4 <= box.top || box.bottom + 4 <= r.top);
  const points = [box.left + 6, box.x + box.width / 2, box.right - 6].flatMap(x =>
    [box.top + 6, box.y + box.height / 2, box.bottom - 6].map(y => document.elementFromPoint(x, y)));
  return {
    split, clear, separated, place: badge?.dataset.place, word: label.textContent,
    hits: points.filter(p => button.contains(p)).length,
    fits: box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth &&
      text.left >= box.left && text.right <= box.right && document.documentElement.scrollWidth <= innerWidth,
  };
}

// A wrapped Team row must yield before it clips the open Map. Retain the
// exact same button and its position in the native keyboard sequence.
async function checkTeamRow(page, status) {
  const team = page.locator(".hud-sidebar-toggle");
  const map = page.locator(".minimap-toggle");
  const rows = page.locator(".hud-rows");
  const original = await team.elementHandle();
  const resize = async (width, height) => {
    await page.setViewportSize({ width, height });
    await settle(page);
  };
  const fits = el => {
    const r = el.getBoundingClientRect();
    const visible = el.closest(".hud-rows").getBoundingClientRect();
    return r.top >= visible.top + 2 && r.bottom <= visible.bottom - 2 &&
      [r.left + 5, r.right - 5].every(x => [r.top + 4, r.bottom - 4].every(y =>
        el.contains(document.elementFromPoint(x, y))));
  };
  await resize(253, 139);
  // A sub-millisecond reduced-motion transition on a measured gap can
  // trigger transitionend and re-fit the same layout on every frame.
  await settle(page);
  const fitsBefore = await page.evaluate(() => window.toolbarFits());
  await settle(page);
  await settle(page);
  assert.equal(await page.evaluate(() => window.toolbarFits()), fitsBefore, "idle toolbar kept refitting");
  await status.focus();
  await page.keyboard.press("Tab");
  await settle(page);
  assert(await original.evaluate(el => el === document.activeElement));
  assert(await team.evaluate(fits));
  await page.keyboard.press("Enter");
  await page.locator(".hud-sidebar").waitFor({ state: "visible" });
  await resize(200, 180);
  assert(await team.evaluate(fits), "Close Team overlaps the refitted status");
  await page.keyboard.press("Escape");
  await settle(page);
  assert(await original.evaluate(el => el === document.activeElement));
  await resize(253, 139);
  await map.focus();
  await page.keyboard.press("Enter");
  await settle(page);
  assert.equal(await map.getAttribute("aria-expanded"), "true");
  assert(await page.locator(".minimap").evaluate(fits));
  await page.keyboard.press("Enter");
  await settle(page);
  assert.equal(await map.getAttribute("aria-expanded"), "false");
  const end = await rows.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  await settle(page);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await settle(page);
  assert(end > 0 && await rows.evaluate(el => el.scrollTop) === end);
  await status.focus();
  await page.keyboard.press("Tab");
  await settle(page);
  assert(await team.evaluate(fits));
  await page.keyboard.press("Shift+Tab");
  assert(await status.evaluate(el => el === document.activeElement));
  await resize(253, 180);
  assert.equal(await page.locator("[data-scroll-team]").count(), 0);
}

export async function checkCompactWords(page) {
  await settle(page);
  await page.getByRole("button", { name: "Dismiss warning" }).click();
  await page.evaluate(() => window.showInvitation("both"));
  const status = page.locator(".hud-status-pill");
  const floor = page.locator(".hud-floor-btn");
  const floorLabel = await floor.getAttribute("aria-label");
  assert.match(floorLabel, /current (virtual )?floor/i);
  const badge = page.locator(".hud-self-place .place-pill");
  const show = async (state, place) => {
    await page.evaluate(([s, p]) => window.showStatus(s, p), [state, place]);
    await settle(page);
  };
  const check = async (word, place) => {
    const actual = await page.evaluate(readToolbar);
    assert.deepEqual(actual, { split: [], clear: true, separated: true, word, place, hits: 9, fits: true },
      JSON.stringify([page.viewportSize(), actual]));
    await expect(status).toHaveAccessibleName(new RegExp("^" + word + "(?:\\s*▾)?$"));
    assert.equal(await floor.getAttribute("aria-label"), floorLabel);
    if (!place) return expect(badge).toHaveCount(0);
    // #352 replaces the legacy icon with a named network image. Neither
    // presentation may disappear or become part of the status button name.
    if (await badge.getAttribute("role") === "img") {
      await expect(badge).toHaveText(place === "OFFICE" ? "Office network" : "Remote");
      await expect(badge).toHaveAccessibleName(place === "OFFICE"
        ? "Office network at last check" : "Remote at last network check");
    } else {
      assert.match(await badge.innerText(), place === "OFFICE" ? /Office/ : /Remote/);
    }
  };
  await show("IN_MEETING", "OFFICE");
  await checkTeamRow(page, status);
  // Crossing back from two toolbar rows to one can also make the network
  // badge wrap. Check the first refit in both directions.
  for (const width of [253, 254, 253, 254, 259, 260, 262, 263, 278, 279, 280, 320]) {
    await page.setViewportSize({ width, height: 180 });
    await settle(page);
    await check("In Meeting", "OFFICE");
  }
  await page.setViewportSize({ width: 259, height: 180 });
  await show("AVAILABLE", "REMOTE");
  await check("Available", "REMOTE");
  const before = await status.boundingBox();
  await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
  await page.mouse.down();
  try {
    await show("UNKNOWN", "OFFICE");
    assert.deepEqual(await status.boundingBox(), before, "new status moved the pressed button");
  } finally {
    await page.mouse.up();
  }
  await settle(page);
  const menu = page.locator(".hud-status-menu");
  await menu.waitFor({ state: "visible" });
  assert.equal(await status.getAttribute("aria-expanded"), "true");
  // WebKit need not focus a clicked button. Move keyboard focus into the
  // disclosure first so Escape has a focus owner to return to.
  await status.focus();
  await page.keyboard.press("Tab");
  await settle(page);
  assert(await menu.evaluate(el => {
    const item = document.activeElement;
    const r = item.getBoundingClientRect();
    return el.contains(item) && item.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  }), "the first keyboard choice stays visible");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert(await status.evaluate(el => el === document.activeElement));
  await check("Status unavailable", "OFFICE");
  await page.keyboard.press("Tab");
  assert(await page.locator(".hud-sidebar-toggle").evaluate(el => el === document.activeElement));
  await page.keyboard.press("Shift+Tab");
  assert(await status.evaluate(el => el === document.activeElement));
  const large = await page.addStyleTag({ content: `
    .hud-status-pill, .hud-status-pill > span { font-size: 16px !important }
    .hud-self-place .place-pill { font-size: 13px !important }` });
  await show("AWAY", "OFFICE");
  await check("Away", "OFFICE");
  await show("IN_MEETING", "OFFICE");
  await check("In Meeting", "OFFICE");
  await large.evaluate(el => el.remove());
  await show("AVAILABLE");
  await check("Available", undefined);
  await page.evaluate(() => window.showInvitation("none"));
  await page.setViewportSize({ width: 260, height: 180 });
  await settle(page);
  await check("Available", undefined);
  await page.evaluate(() => window.showInvitation("both"));
  await page.setViewportSize({ width: 259, height: 568 });
  await show("IN_MEETING", "OFFICE");
  await check("In Meeting", "OFFICE");
  await page.setViewportSize({ width: 1280, height: 720 });
  await settle(page);
  assert.equal(await page.locator("[data-packed-toolbar]").count(), 0);
  assert.equal(await floor.getAttribute("aria-label"), floorLabel);
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "whole status words, separate network label and stable menu target";
}
