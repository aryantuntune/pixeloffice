import assert from "node:assert/strict";

export async function checkObjectLabels(page) {
  const select = page.getByRole("combobox", { name: "Find an object" });
  const layers = page.locator(".ms-layers");
  const button = name => layers.getByRole("button", { name, exact: true });
  await page.getByText("Live v1", { exact: true }).waitFor();
  if (!await select.isVisible()) await page.locator('[data-id="drawer"]').click();
  await select.waitFor();
  const choices = await select.locator("option").evaluateAll(options => options.map(option => option.text));
  assert.equal(new Set(choices).size, choices.length);
  assert.ok(choices.includes("North room · 9, 7"));
  assert.ok(choices.includes("Furniture · Rug · 7, 2"));
  assert.ok(choices.includes("Area · Rug · 7, 2"));

  const entrance = "Floor entrance · Arrival point";
  const area = "Area · Arrival point";
  await select.selectOption({ label: entrance + " · 2, 2" });
  const first = await select.inputValue();
  assert.equal(await button(entrance).getAttribute("aria-pressed"), "true");
  await button(area).click();
  assert.notEqual(await select.inputValue(), first);
  assert.equal(await select.locator("option:checked").textContent(), area + " · 2, 2");
  assert.equal(await button(area).getAttribute("aria-pressed"), "true");

  // The area name matches a rug's label only after the inspector adds its origin.
  await select.selectOption({ label: "Rug · 13, 2 · 14, 2" });
  assert.deepEqual(await layers.locator("button").allTextContents(), [
    "Rug · 14, 2", "Furniture · Rug · 13, 2", "Area · Rug · 13, 2",
  ]);
  await button("Area · Rug · 13, 2").focus();
  await page.keyboard.press("Shift+Tab");
  assert.ok(await button("Furniture · Rug · 13, 2").evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.matches(":focus-visible") && el.contains(document.elementFromPoint(
      rect.left + rect.width / 2, rect.top + rect.height / 2,
    ));
  }));
  await page.keyboard.press("Enter");
  assert.equal(await select.locator("option:checked").textContent(), "Rug · 13, 2");
  await select.selectOption({ label: "Design consultation and open discussion · 2, 7" });
  assert.ok(await select.evaluate(el => el.closest(".ms-shell").scrollWidth <= el.closest(".ms-shell").clientWidth));
  assert.deepEqual(await page.evaluate(() => window.result()), { reads: 1, unexpected: 0, dirty: false });
  return "Distinct native choices and layer buttons, selected identities and keyboard focus, no changes";
}
