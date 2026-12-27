import assert from "node:assert/strict";

const result = page => page.evaluate(() => window.result());

export async function checkFloor(page, action) {
  const create = action === "New office";
  const dialog = page.locator(".ms-floors[open]");
  const button = name => dialog.getByRole("button", { name, exact: true });
  if (create) await button("Office").click();
  const field = dialog.getByLabel(create ? "Office name" : "Floor name", { exact: true });
  await button(action).focus();
  await page.keyboard.down("Enter");
  try {
    await field.waitFor();
    const start = await field.elementHandle(); // Require the same input, even if the form re-renders.
    assert(await start.evaluate(el => el === document.activeElement), "creation field did not receive focus");
    // Keep the key down across the transition. Playwright sends native repeats.
    await page.keyboard.down("Enter");
    await page.keyboard.down("Enter");
    assert.deepEqual(await result(page), { added: 0, declined: 0, unexpected: 0, unchanged: true });
    assert(await start.evaluate(el => el === document.activeElement), "repeat moved focus");
  } finally {
    await page.keyboard.up("Enter");
  }
  assert.deepEqual(await result(page), { added: 0, declined: 0, unexpected: 0, unchanged: true });
  await page.keyboard.press("Enter");
  const fresh = await result(page);
  assert.deepEqual(fresh, { added: Number(!create), declined: Number(create), unexpected: 0, unchanged: true });
  assert.equal(await dialog.count(), Number(create), "a declined replacement must keep the dialog open");
  return `held 0, fresh ${fresh.added + fresh.declined}, unchanged plan`;
}

function measurePool(dialog) {
  const rect = element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  const leftEdge = rect(dialog).left + dialog.clientLeft;
  const rightEdge = leftEdge + dialog.clientWidth;
  const problems = [];
  const boxes = {};
  const add = (name, node) => {
    const r = boxes[name] = rect(node);
    if (r.left < leftEdge - 0.5 || r.right > rightEdge + 0.5 ||
        r.right <= r.left || r.bottom <= r.top || node.scrollWidth > node.clientWidth + 1 ||
        getComputedStyle(node).visibility !== "visible") problems.push(name + " clipped or hidden");
  };
  const badges = [...dialog.querySelectorAll(".game-player-badge")];
  badges.forEach((badge, i) => {
    add("badge" + i, badge);
    add("name" + i, badge.querySelector(".pool-pname"));
    add("group" + i, badge.querySelector(".pool-group-chip"));
    const b = boxes["badge" + i];
    for (const key of ["name" + i, "group" + i]) {
      const child = boxes[key];
      if (child.left < b.left - 0.5 || child.right > b.right + 0.5 ||
          child.top < b.top - 0.5 || child.bottom > b.bottom + 0.5) problems.push(key + " outside badge");
    }
  });
  const button = dialog.querySelector(".pool-reposition");
  add("button", button);
  for (const name of ["scoreboard", "turn", "tray", "canvas", "banner"]) {
    add(name, dialog.querySelector(".pool-" + name));
  }
  add("versus", dialog.querySelector(".game-vs"));
  // Test independent siblings and their painted contents. A fixed-height parent
  // can look fine while a descendant extends into another button.
  function separate(...names) {
    for (const [i, key] of names.entries()) for (const other of names.slice(i + 1)) {
      const a = boxes[key], b = boxes[other];
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5) {
        problems.push(key + " overlaps " + other);
      }
    }
  }
  separate("badge0", "badge1", "versus");
  separate("scoreboard", "turn", "tray", "canvas");
  separate("name0", "group0", "versus", "name1", "group1", "button", "banner", "tray", "canvas");
  if (dialog.scrollWidth > dialog.clientWidth + 1) problems.push("horizontal scroll");
  const { left, right, top, bottom } = boxes.button;
  for (const x of [left + 7, (left + right) / 2, right - 7]) {
    for (const y of [top + 2, (top + bottom) / 2, bottom - 2]) {
      const hit = document.elementFromPoint(x, y);
      if (!button.contains(hit)) problems.push(`(${x}, ${y}) hits ${hit?.className ?? "nothing"}`);
    }
  }
  return { problems, boxes };
}

export async function checkPool(page) {
  const dialog = page.locator(".game-dialog[open]");
  await dialog.getByRole("button", { name: "Leave game" }).focus();
  await page.keyboard.press("Tab");
  const report = [];
  for (const label of ["Reposition", "Keep position"]) {
    const button = dialog.getByRole("button", { name: label, exact: true });
    await button.waitFor();
    assert(await button.evaluate(el => el === document.activeElement), label + " missing keyboard focus");
    await button.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === "running" &&
      a.effect.getTiming().iterations !== Infinity));
    assert.equal(await dialog.locator(".game-player-badge").count(), 2);
    assert.equal(await dialog.locator(".pool-tray-ball").count(), 12);
    assert.deepEqual(await dialog.locator(".pool-group-chip").allTextContents(), ["● Solids", "◍ Stripes"]);
    const { problems, boxes } = await dialog.evaluate(measurePool);
    assert(!problems.length, label + " " + problems.join(", ") + " " + JSON.stringify(boxes));
    report.push(label + " bottom " + boxes.button.bottom.toFixed(1) + ", 9 hits");
    if (label === "Reposition") await page.keyboard.press("Enter");
  }
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  return report.join(" / ");
}
