// Offline tests for the standalone design. No office, real account or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chromium, webkit } from "playwright";
import displays from "./displays.js";

test("all 32 ordered arrangements fit between the decorations and above the keys", () => {
  const cases = [[]];
  for (let count = 1; count <= 3; count++) {
    for (const screens of cases.filter(s => s.length === count - 1)) {
      for (const type of ["Landscape", "Portrait", "Laptop"]) {
        if (type === "Laptop" && screens.includes("Laptop")) continue;
        cases.push([...screens, type]);
      }
    }
  }
  assert.equal(cases.length, 32);
  for (const screens of cases) {
    const panels = displays.layout(screens);
    assert.deepEqual(panels.map(panel => panel.type), screens);
    if (!panels.length) continue;
    const left = panels[0].x - panels[0].pad;
    const last = panels.at(-1);
    const right = last.x + last.width + last.pad;
    assert.ok(left >= 125 && right <= 355 && Math.abs(left + right - 480) <= 1);
    for (const [i, panel] of panels.entries()) {
      const { type, width, height, x, y, bottom, pad, baseHeight } = panel;
      assert.ok(y >= 30 && bottom === y + height && width > 0 && height > 0);
      assert.equal(height > width, type === "Portrait");
      if (i) {
        const before = panels[i - 1];
        assert.ok(x - pad >= before.x + before.width + before.pad + 8);
      }
      if (type === "Laptop") {
        assert.ok(pad > 0 && baseHeight > 0 && bottom + baseHeight <= (screens.length === 1 ? 268 : 245));
      } else assert.ok(bottom <= 179 && pad === 0);
    }
  }
});

test("a fourth display or a second laptop cannot replace another screen", () => {
  const full = Object.freeze(["Landscape", "Portrait", "Landscape"]);
  assert.equal(displays.set(full, 3, "Laptop"), full);
  assert.equal(displays.set(full, 3, "Landscape"), full);
  const mixed = displays.set(full, 1, "Laptop");
  assert.deepEqual(mixed, ["Landscape", "Laptop", "Landscape"]);
  assert.equal(displays.set(mixed, 0, "Laptop"), mixed);
  assert.equal(displays.set(mixed.slice(0, 2), 2, "Laptop").length, 2);
  assert.deepEqual(displays.move(mixed, 1, -1), ["Laptop", "Landscape", "Landscape"]);
  assert.deepEqual(displays.move(mixed, 1, 1), ["Landscape", "Landscape", "Laptop"]);
  assert.equal(displays.move(mixed, 0, -1), mixed);
  assert.equal(displays.move(mixed, 2, 1), mixed);
});

const entry = new URL("index.html", import.meta.url).href;
const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

async function open(browser, viewport, { fallback = false, contrast = false } = {}) {
  const page = await browser.newPage({
    viewport, offline: true, reducedMotion: "reduce", forcedColors: contrast ? "active" : "none",
  });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("request", req => {
    if (!req.url().startsWith("file:")) errors.push(req.url());
  });
  if (fallback) await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await page.goto(entry);
  const preview = page.locator("figure canvas");
  assert.equal(await preview.isVisible(), !fallback);
  const press = name => page.getByRole("button", { name, exact: true }).press("Enter");
  await page.keyboard.press("Tab");
  assert.ok(await page.locator("#enter").evaluate(el => el === document.activeElement));
  await page.keyboard.press("Enter");
  assert.ok(await page.locator("#tools").isVisible());
  return { page, preview, press, finish: async () => {
    assert.deepEqual(errors, []);
    await page.close();
  } };
}

async function arrange(browser, viewport) {
  const { page, preview, press, finish } = await open(browser, viewport);
  const label = () => preview.getAttribute("aria-label");
  const pixels = () => preview.evaluate(el => el.toDataURL());
  const original = await pixels();
  const initial = await label();
  assert.match(initial, /Display 1, Landscape monitor.*Fern.*Lamp.*Pine hills/);
  const chosen = page.locator('#setups [aria-pressed="true"]');
  const left = page.getByRole("combobox", { name: "Left side", exact: true });
  const right = page.getByRole("combobox", { name: "Right side", exact: true });
  for (const [name, expected] of [
    ["Rain", /Laptop.*Landscape monitor.*Portrait monitor.*Lamp.*Pens.*Lighthouse/], ["Dusk", /Portrait monitor.*Landscape monitor.*Portrait monitor.*Clock.*Fern.*Crescent moon/],
  ]) {
    await press(name);
    assert.equal(await chosen.textContent(), name);
    assert.match(await label(), expected);
    assert.ok(await pixels() !== original);
  }
  const screen = i => page.getByRole("combobox", { name: "Display " + i, exact: true });
  const current = () => page.locator(".display-row:visible select").evaluateAll(fields => fields.map(el => el.value));
  const active = () => page.evaluate(() => document.activeElement.id);
  const add = type => page.getByRole("button", { name: "Add " + type, exact: true });
  const expectScreens = async values => {
    assert.deepEqual(await current(), values);
    assert.equal(await page.locator("#display-count").textContent(), values.length + " of 3");
    assert.equal(await add("monitor").isDisabled(), values.length === 3);
    assert.equal(await add("laptop").isDisabled(), values.length === 3 || values.includes("Laptop"));
    for (const [i, type] of values.entries()) {
      assert.equal(await screen(i + 1).locator('option[value="Laptop"]').isDisabled(),
        type !== "Laptop" && values.includes("Laptop"));
      assert.match(await label(), new RegExp("Display " + (i + 1) + ", " + type));
    }
  };
  await expectScreens(["Portrait", "Landscape", "Portrait"]);
  await screen(1).selectOption("Landscape");
  await screen(3).selectOption("Landscape");
  await expectScreens(["Landscape", "Landscape", "Landscape"]);
  assert.equal(await chosen.count(), 0);
  await press("Reset");
  await expectScreens(["Landscape"]);
  await press("Add monitor");
  assert.equal(await active(), "display-2");
  await screen(2).selectOption("Portrait");
  await press("Add laptop");
  await expectScreens(["Landscape", "Portrait", "Laptop"]);
  assert.equal(await active(), "display-3");
  await press("Move display 3 left");
  await expectScreens(["Landscape", "Laptop", "Portrait"]);
  assert.equal(await active(), "display-2");
  await press("Move display 2 left");
  await expectScreens(["Laptop", "Landscape", "Portrait"]);
  assert.ok(await page.getByRole("button", { name: "Move display 1 left" }).isDisabled());
  await press("Remove display 2");
  await expectScreens(["Laptop", "Portrait"]);
  assert.equal(await active(), "display-2");
  await press("Undo");
  await expectScreens(["Laptop", "Landscape", "Portrait"]);
  await press("Dusk");
  await screen(1).selectOption("Laptop");
  await expectScreens(["Laptop", "Landscape", "Portrait"]);
  assert.equal(await chosen.count(), 0);
  assert.ok(await left.locator('option[value="Fern"]').isDisabled());
  await left.selectOption("Books");
  await press("Swap left and right");
  assert.deepEqual(await Promise.all([left.inputValue(), right.inputValue()]), ["Fern", "Books"]);
  await press("Undo");
  assert.deepEqual(await Promise.all([left.inputValue(), right.inputValue()]), ["Books", "Fern"]);
  await page.getByRole("combobox", { name: "Picture frame" }).selectOption("beacon");
  await page.getByLabel("Notebook & pencil").press("Space");
  await page.getByLabel("Mug").press("Space");
  assert.match(await label(), /Laptop.*Landscape monitor.*Portrait monitor, mug.*Books.*Fern.*Lighthouse/);
  const arranged = await pixels();
  await press("Clear desk");
  assert.match(await label(), /No displays.*Empty.*Empty.*No frame/);
  await expectScreens([]);
  assert.ok(await page.locator("#swap").isDisabled());
  await press("Undo");
  assert.ok(await pixels() === arranged);
  await press("Remove display 1");
  await expectScreens(["Landscape", "Portrait"]);
  await press("Undo");
  assert.ok(await pixels() === arranged);
  await press("Hide tools");
  assert.ok(await page.locator("#tools").isHidden());
  await press("Show tools");
  await press("Reset");
  assert.ok(await pixels() === original);
  await press("Undo");
  assert.ok(await pixels() === arranged);
  await press("Exit preview");
  assert.ok(await page.locator("#closed").isVisible());
  assert.ok(await preview.isHidden());
  await press("Start again");
  assert.equal(await label(), initial);
  assert.ok(await page.locator("#undo").isDisabled());
  await finish();
}

async function keyPath(browser, contrast, viewport = phone) {
  const { page, press, finish } = await open(browser, viewport, { contrast });
  await press("Rain");
  await press("Remove display 1");
  for (const size of viewport === phone ? [100, 200] : [100]) {
    await page.evaluate(percent => document.documentElement.style.fontSize = percent + "%", size);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await page.locator("#setups button").evaluateAll(buttons => buttons.every(button => {
      const text = document.createRange();
      text.selectNodeContents(button.lastChild);
      return text.getClientRects().length === 1;
    })), "setup names stay on one line");
    const buttons = await page.locator("button:visible:enabled, select:visible, input:visible").count();
    const seen = new Set();
    await page.locator("#view").focus();
    for (const key of ["Tab", "Shift+Tab"]) {
      seen.clear();
      for (let i = 0; i < buttons + 4; i++) {
        await page.keyboard.press(key);
        await page.evaluate(() => new Promise(done =>
          requestAnimationFrame(() => requestAnimationFrame(() => done()))));
        const state = await page.evaluate(() => {
          const el = document.activeElement;
          if (el === document.body) return;
          const b = el.getBoundingClientRect();
          const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
          const art = document.querySelector("figure").getBoundingClientRect();
          const form = el.closest("form");
          const port = form?.getBoundingClientRect();
          const sticky = getComputedStyle(document.querySelector("figure")).position === "sticky";
          const top = form ? (sticky ? art.bottom : Math.max(0, port.top)) : 0;
          const bottom = form ? Math.min(innerHeight, port.bottom) : innerHeight;
          return {
            id: el.id || el.name || el.getAttribute("aria-label") || el.textContent,
            clear: el.contains(hit) && el.matches(":focus-visible") && b.top >= top + 5 && b.bottom + 5 <= bottom,
            y: [b.top, b.bottom, top],
          };
        });
        if (state) {
          assert.ok(state.clear, [key, size, state.id, state.y].join(" "));
          seen.add(state.id);
        }
      }
      for (const name of ["view", "exit", "Rain", "display-1", "display-2", "Move display 1 right",
          "Move display 2 left", "Remove display 2", "add-monitor", "add-laptop", "left", "right",
          "frame", "swap", "notes", "mug", "clear", "undo"]) {
        assert.ok(seen.has(name), "Missing keyboard target: " + name);
      }
    }
  }
  await finish();
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + " desk preview", async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const viewport of [desktop, phone]) await arrange(browser, viewport);
    await keyPath(browser, false);
    await keyPath(browser, false, { width: 1280, height: 720 });
    await keyPath(browser, false, { width: 740, height: 360 });
    if (engine === chromium) await keyPath(browser, true);
    const { page, press, finish } = await open(browser, phone, { fallback: true });
    assert.ok(await page.locator("#fallback").isVisible());
    await press("Rain");
    assert.match(await page.locator("#description").textContent(),
      /Display 1, Laptop.*Display 2, Landscape monitor.*Display 3, Portrait monitor.*Pens/);
    await press("Reset");
    assert.match(await page.locator("#description").textContent(), /Display 1, Landscape monitor/);
    await press("Exit preview");
    assert.ok(await page.locator("#closed").isVisible());
    await finish();
  });
}
