import assert from "node:assert/strict";

// Production emote bar in the isolated HUD. The callback counts requests.
// There is no live room here, so nothing should send from focus or hover.
export async function checkOfficeSymbols(page) {
  const buttons = page.locator(".emote-btn");
  const measure = () => buttons.evaluateAll(elements => elements.map(button => {
    const icon = button.querySelector("svg");
    const r = button.getBoundingClientRect(), s = icon.getBoundingClientRect();
    const center = document.elementFromPoint(s.x + s.width / 2, s.y + s.height / 2);
    const paths = Array.from(icon.querySelectorAll("path"));
    return {
      target: center === button && getComputedStyle(icon).pointerEvents === "none",
      label: button.getAttribute("aria-label"),
      decorative: icon.getAttribute("aria-hidden") === "true" && icon.getAttribute("focusable") === "false",
      inside: s.width === 16 && s.height === 16 && r.left <= s.left && r.right >= s.right &&
        r.top <= s.top && r.bottom >= s.bottom,
      shape: paths.map(path => path.getAttribute("d")).join(""),
      colors: new Set(paths.map(path => getComputedStyle(path).fill)).size,
    };
  }));
  const controls = await measure();
  assert.equal(controls.length, 4);
  assert(controls.every(b => b.inside && b.target && b.label && b.shape && b.colors >= 2));
  assert.equal(new Set(controls.map(b => b.shape)).size, 4);
  assert(controls.every(b => b.decorative));
  const labels = ["Wave", "Thumbs up", "Coffee", "Heart"].map(label => `Send reaction to this floor: ${label}`);
  assert.deepEqual(controls.map(b => b.label), labels);
  for (const name of labels) assert.equal(await page.getByRole("button", { name, exact: true }).count(), 1);
  await buttons.first().focus();
  await buttons.nth(1).hover();
  const requests = () => page.evaluate(() => window.result().actions);
  assert.equal(await requests(), 0);
  await page.keyboard.press("Enter");
  assert.equal(await requests(), 1);
  await buttons.nth(1).click();
  assert.equal(await requests(), 2);
  await buttons.nth(2).focus();
  await page.keyboard.press("Space");
  assert.equal(await requests(), 3);
  await buttons.last().click();
  assert.equal(await requests(), 4);
  await page.emulateMedia({ forcedColors: "active" });
  // The media query can change before WebKit has applied the new SVG fills.
  await page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  assert(await page.evaluate(() => matchMedia("(forced-colors: active)").matches));
  const contrast = await measure();
  assert(contrast.every(b => b.colors === 2 && b.target && b.inside), "two forced colors inside each original target");
  return "four distinct decorative symbols, exact accessible names, native targets, one request per Enter, click or Space, two forced colors";
}
