import assert from "node:assert/strict";

export async function checkPeerChat(page) {
  const text = "Trace 🧵: PO-71 · https://example.invalid/a/office-review?t=staircase%20blue&team=Studio · Réviser demain";
  const notice = page.locator(".toast-peer");
  const message = notice.locator(".toast-text");
  const copy = notice.getByRole("button", { name: "Copy message from Mira: QA" });
  const actions = () => page.evaluate(() => window.result());
  const tools = page.locator(".office-tools-trigger");
  if (page.viewportSize().height === 360) await page.locator(".minimap-toggle").click();
  await page.evaluate(text => window.result(text), text);
  await page.waitForFunction(() => document.querySelector(".toast-peer.toast-in"));
  if (await tools.isVisible()) await tools.click();
  await copy.waitFor();
  const points = await message.evaluate(el => {
    const node = el.firstChild;
    const point = offset => {
      const range = document.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    };
    return [point(node.textContent.indexOf("https://") + 2), point(node.textContent.indexOf("Réviser") - 4)];
  });
  const [start, end] = points;
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 14 });
  const selection = () => page.evaluate(() => getSelection().toString());
  const selected = await selection();
  assert(selected.includes("example.invalid"));
  await page.mouse.up();
  assert.equal(await selection(), selected);
  assert.equal(await notice.count(), 1);
  assert.deepEqual(await actions(), { copied: [], actions: 0 });
  await copy.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.waitForFunction(() => document.querySelector(".toast-status").textContent === "Message copied.");
  assert.deepEqual(await actions(), { copied: [text], actions: 0 });
  assert.equal(await notice.count(), 1);
  assert(await copy.evaluate(el => {
    const box = el.getBoundingClientRect(), style = getComputedStyle(el);
    return document.activeElement === el && style.outlineStyle === "solid" &&
      el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), "the original Copy control remains focused and reachable");
  await message.click();
  await notice.waitFor({ state: "detached" });
  assert.deepEqual(await actions(), { copied: [text], actions: 0 });
  return "wrapped selection survives release, one exact copy, no office action, ordinary dismissal";
}

export async function checkOfficeUpdates(page) {
  const list = page.getByRole("region", { name: "Office updates" });
  const latest = page.getByRole("button", { name: "Show latest office update" });
  const settle = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const announce = message => page.evaluate(text => window.result(text), message);
  const position = () => list.evaluate(el => ({
    top: el.scrollTop,
    expected: el.scrollHeight - Math.max(el.clientHeight, el.lastElementChild.offsetHeight),
  }));

  await announce(("First bulletin. " + "The weekly review will resume at noon. ".repeat(22)).slice(0, 500));
  await announce(("Later bulletin. " + "This is the reserved planning room. ".repeat(24)).slice(0, 500));
  await settle();
  assert.equal(await list.locator(".toast").count(), 2);
  // Native anchor selection varies with paint timing. Check the effective
  // rule too, even if this resize happens to restore the right position.
  assert(await list.evaluate(el => !CSS.supports("overflow-anchor", "none") ||
    getComputedStyle(el).overflowAnchor === "none"), "the notice list owns its scroll position");
  // Shrink, let the browser clamp the offset as the list grows, then shrink
  // further. An old native scroll anchor must not look like reading back.
  for (const height of [804, 900, 768, 872]) {
    await page.setViewportSize({ width: 1440, height });
    await settle();
    const { top, expected } = await position();
    assert(expected > 1, "the two notices must overflow");
    assert(Math.abs(top - expected) <= 1, `at ${height}px, expected ${expected}, got ${top}`);
    assert(!(await latest.isVisible()));
  }

  await list.focus();
  await page.keyboard.press("Home");
  await latest.waitFor({ state: "visible" });
  // Home may animate past several intermediate positions before reaching zero.
  await page.waitForFunction(() => document.querySelector(".toast-list").scrollTop <= 1);
  await announce("Planning starts at noon.");
  await settle();
  assert((await position()).top <= 1, "preserve a deliberate reading position");
  await latest.press("Enter");
  await settle();
  const { top, expected } = await position();
  assert(Math.abs(top - expected) <= 1);
  assert(await list.evaluate(el => document.activeElement === el));
  assert(!(await latest.isVisible()));
  return "latest follows a resize, Home keeps earlier text, Latest returns focus";
}
