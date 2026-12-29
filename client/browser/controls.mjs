import assert from "node:assert/strict";

const result = page => page.evaluate(() => window.result());

export async function checkPopups(first) {
  const open = async page => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    return page.getByRole("checkbox", { name: "Desktop popups for greetings and reactions" });
  };
  const a = await open(first);
  assert.equal(await a.isChecked(), false);
  await a.check();
  const second = await first.context().newPage();
  const errors = [];
  second.on("pageerror", error => errors.push(error.message));
  await second.goto(first.url());
  const b = await open(second);
  const waitForOff = () => second.waitForFunction(() => !document.querySelector(".settings-popups input").checked);
  assert.equal(await b.isChecked(), true, "fresh tab honors saved On");
  const quiet = { attempts: 0, requests: 0 };
  await a.uncheck();
  await waitForOff();
  assert.deepEqual(await result(first), quiet);
  assert.deepEqual(await result(second), quiet);
  await a.check();
  await second.getByText(/off in this tab/).waitFor();
  assert.equal(await b.isChecked(), false);
  assert.deepEqual(await result(second), quiet);
  await b.check();
  assert.deepEqual(await result(second), { attempts: 1, requests: 0 });
  await first.evaluate(() => localStorage.clear());
  await waitForOff();
  assert.deepEqual(await result(second), { attempts: 1, requests: 0 });
  await second.reload();
  const restored = await open(second);
  assert.equal(await restored.isChecked(), false, "reloading keeps cleared preferences off");
  assert.deepEqual(await result(second), quiet);
  assert.deepEqual(errors, []);
  return "two tabs, saved Off, explicit On and storage clear, fake notifications";
}

export async function checkCallBounds(page) {
  for (const mode of ["normal", "system", "office"]) {
    await page.emulateMedia({ reducedMotion: mode === "system" ? "reduce" : "no-preference" });
    await page.evaluate(reduce => document.body.classList.toggle("reduced-motion", reduce), mode === "office");
    const r = await result(page);
    assert.deepEqual(r.natural, [390, 139], mode + " natural size");
    assert.deepEqual(r.limited, [304, 59, 139], mode + " same-frame scrollport");
    assert.deepEqual(r.short, [390, 139, 139], mode + " short content should not stretch");
    assert.deepEqual(r.multiple.slice(0, 2), [390, 380], mode + " absolute caps");
    assert(r.multiple[2] > r.multiple[1], mode + " additional cards remain scrollable");
    assert.deepEqual(r.empty, [0, 0, 0], mode + " empty inbox must not reserve space");
    assert.deepEqual(r.moved, [r.origin[0] + 100, r.origin[1] + 40], mode + " same-frame dock position");
    assert.deepEqual(r.restored, r.origin, mode + " dock returns to its original position");
  }
  return "immediate invitation sizes and dock positions with normal, system and office motion preferences";
}

// Measure before squeezing the picture, while its name is still in the
// ordinary tile. System fonts can put the same title on either side of fit.
function previewSpace(page) {
  return page.evaluate(() => {
    const title = document.querySelector(".call-panel-title > span");
    const caption = document.querySelector(".call-tile-self .call-tile-name");
    const tools = document.querySelector(".call-panel-header-actions");
    const range = document.createRange();
    range.selectNodeContents(title);
    const row = range.getBoundingClientRect();
    const lines = range.getClientRects().length;
    range.selectNodeContents(caption);
    const label = range.getBoundingClientRect();
    return {
      family: getComputedStyle(title).fontFamily, letters: title.textContent.length, lines,
      gap: tools.getBoundingClientRect().left - row.right,
      // 2px padding and 2px separation per side, plus 4px for the tools.
      needed: label.width + 12, row: row.height, line: label.height,
    };
  });
}

// There is no readable location when neither the strip nor the header
// fits. Check the specific physical limit, not just a false clearance flag.
async function checkClippedPreview(page) {
  const limit = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect();
    const grid = rect(".call-tiles"), tile = rect(".call-tile-self");
    const label = rect(".call-tile-self .call-tile-name");
    const other = rect(".call-tile:not(.call-tile-self) .call-tile-name");
    return label.height > grid.height && label.top < grid.top && label.bottom > grid.bottom &&
      label.left >= tile.left && label.right <= tile.right && other.right < tile.left &&
      !document.querySelector(".call-panel-header > .call-tile-name");
  });
  assert(limit, "only the sub-line picture may crop the name when the header has no room");
}

export async function checkPreview(page) {
  const measure = (height, hidden = false) => page.evaluate(
    ([h, hide]) => window.result(h, hide), [height, hidden],
  );
  let evidence;
  for (const height of [86, 42, 37, 36, 35, 28, 18, 14, 7.5, 120, 14, 86]) {
    const space = height === 7.5 ? await previewSpace(page) : null;
    if (space) {
      assert.equal(space.lines, 1, "single-line title before pressure");
      assert(space.line > height && space.row >= space.line && space.needed > 12, JSON.stringify(space));
      if (page.viewportSize().width === 390) assert(space.gap >= space.needed, "expected room " + JSON.stringify(space));
      evidence = `${space.family} gap=${space.gap}px required=${space.needed}px`;
    }
    const clipped = !!space && space.gap < space.needed;
    const expected = {
      moved: !!space && !clipped, visible: true, clear: !clipped, stable: true, one: true, inset: true,
      font: "11px", ink: "rgb(255, 255, 255)", plate: "rgba(0, 0, 0, 0.6)",
    };
    assert.deepEqual(await measure(height), expected, "caption at " + height + "px");
    if (clipped) await checkClippedPreview(page);
    const picture = await page.locator(".call-tile-self").boundingBox();
    await page.mouse.move(picture.x + picture.width / 2, picture.y + picture.height / 2);
    assert(await page.locator(".call-tile-self").evaluate(el => el.matches(":hover")), "hover must reach the picture");
    assert.deepEqual(await measure(height), expected, "hover at " + height + "px");
    if (clipped) {
      await checkClippedPreview(page);
      evidence += " no header space, picture clipped";
    }
    if (expected.moved) {
      // More space between letters can exhaust the header pocket without
      // changing the dock, the flex column or the height of the title.
      const title = page.locator(".call-panel-title");
      const headerName = page.locator(".call-panel-header > .call-tile-name");
      const pictureName = page.locator(".call-tile-self .call-tile-name");
      const dock = await page.locator(".call-root").boundingBox();
      const controls = page.locator(".call-panel-header-actions");
      const before = await controls.boundingBox();
      // Leave about 20px, well short of a complete label without wrapping.
      await title.evaluate((el, px) => { el.style.letterSpacing = px + "px"; }, (space.gap - 20) / space.letters);
      await pictureName.waitFor({ state: "attached" });
      const tight = await previewSpace(page);
      assert.equal(tight.lines, 1, "single-line title under pressure");
      assert(tight.gap > 0 && tight.gap < tight.needed, "expected insufficient room " + JSON.stringify(tight));
      evidence += ` pressure=${tight.gap}px, label returned after release`;
      await checkClippedPreview(page);
      assert.equal(await headerName.count(), 0);
      assert.deepEqual(await page.locator(".call-root").boundingBox(), dock);
      assert.deepEqual(await controls.boundingBox(), before);
      await title.evaluate(el => { el.style.letterSpacing = ""; });
      await headerName.waitFor({ state: "attached" });
      assert.deepEqual(await measure(height), expected, "return after the title shrinks");
      assert.deepEqual(await controls.boundingBox(), before);

      // The placeholder can change while the dock keeps the same size.
      const fallback = page.locator(".call-video-fallback");
      await fallback.evaluate(el => { el.hidden = false; });
      await page.locator(".call-tile-self .call-tile-name").waitFor({ state: "attached" });
      await fallback.evaluate(el => { el.hidden = true; });
      await page.locator(".call-panel-header .call-tile-name").waitFor({ state: "attached" });
    }
    if (space) {
      const hidden = await measure(height, true);
      assert(!hidden.visible && !hidden.moved && hidden.one, "Hide my video must retire the header caption");
      assert.deepEqual(await measure(height), expected, "restore the same caption");
    }
  }
  return "preview caption, hover, hide and restore. " + evidence;
}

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
  assert.deepEqual(fresh, {
    added: Number(!create), declined: Number(create), unexpected: 0, unchanged: true,
    proposal: {
      office: create ? "New office" : "PixelOffice HQ", count: create ? 1 : 4, selected: true,
      floor: create ? "Ground" : "Floor 3", index: create ? 0 : 3,
      width: 32, height: 24, spawn: { x: 16, y: 12 }, empty: true,
    },
  });
  assert.equal(await dialog.count(), Number(create), "a declined replacement must keep the dialog open");
  return `held 0, fresh ${fresh.proposal.floor} 32x24, unchanged plan`;
}

function measureGame(dialog, game) {
  const rect = element => {
    const { left, top, right, bottom } = element.getBoundingClientRect();
    return { left, top, right, bottom };
  };
  // These fixtures should fit without a scroll. Intersect the dialog's
  // visible client area with the viewport, including the keyboard focus ring.
  const bounds = rect(dialog);
  const x = bounds.left + dialog.clientLeft, y = bounds.top + dialog.clientTop;
  const fits = (r, margin = 0) =>
    r.left - margin >= Math.max(0, x) - 0.5 && r.top - margin >= Math.max(0, y) - 0.5 &&
    r.right + margin <= Math.min(innerWidth, x + dialog.clientWidth) + 0.5 &&
    r.bottom + margin <= Math.min(innerHeight, y + dialog.clientHeight) + 0.5;
  const problems = [];
  const boxes = {};
  const add = (name, node) => {
    const r = boxes[name] = rect(node);
    if (!fits(r) || r.right <= r.left || r.bottom <= r.top || node.scrollWidth > node.clientWidth + 1 ||
        getComputedStyle(node).visibility !== "visible") problems.push(name + " clipped or hidden");
  };
  if (dialog.scrollWidth > dialog.clientWidth + 1) problems.push("horizontal scroll");
  if (game === "pong") {
    const field = dialog.querySelector(".pong-canvas");
    const leave = dialog.querySelector(".game-leave-btn");
    add("field", field);
    add("leave", leave);
    add("serve", dialog.querySelector(".pong-serve"));
    add("keys", dialog.querySelector(".game-turn-info"));
    const r = boxes.field, w = r.right - r.left, h = r.bottom - r.top;
    if (field.width !== 600 || field.height !== 400 || Math.abs(w - 1.5 * h) > 1) problems.push("court ratio");
    if (innerWidth >= 1280 && w < 599) problems.push("court did not recover its full width");
    if (boxes.serve.left < r.left || boxes.serve.right > r.right || boxes.serve.top < r.top ||
        boxes.serve.bottom > r.bottom) problems.push("countdown outside court");
    if (dialog.scrollHeight > dialog.clientHeight + 1) problems.push("vertical scroll during rally");
    const s = getComputedStyle(leave), line = parseFloat(s.outlineWidth);
    if (!leave.matches(":focus-visible") || !line || s.outlineStyle === "none" ||
        !fits(boxes.leave, Math.max(0, line + parseFloat(s.outlineOffset)))) problems.push("Leave focus");
    const { left, right, top, bottom } = boxes.leave;
    for (const x of [left + 6, (left + right) / 2, right - 6]) {
      for (const y of [top + 6, (top + bottom) / 2, bottom - 6]) {
        if (!leave.contains(document.elementFromPoint(x, y))) problems.push("blocked Leave");
      }
    }
    for (const [i, badge] of dialog.querySelectorAll(".game-player-badge").entries()) {
      add("side" + i, badge.querySelector(".pong-side"));
      add("name" + i, badge.querySelector(".pong-name"));
      add("score" + i, badge.querySelector(".game-score"));
    }
    // The countdown is intentionally drawn over the court.
    separate("field", "keys", "leave", "side0", "name0", "score0", "side1", "name1", "score1");
    return { problems, boxes };
  }
  if (game === "tic-tac-toe") {
    for (const name of ["header", "leave-btn", "scoreboard", "turn-info"]) {
      add(name, dialog.querySelector(".game-" + name));
    }
    dialog.querySelectorAll(".game-avatar-icon, .game-score").forEach((node, i) => add("player" + i, node));
    const cells = [...dialog.querySelectorAll(".ttt-cell")];
    const last = cells[8];
    if (cells.length !== 9 || !last?.matches(":focus-visible")) problems.push("End missed last square");
    cells.forEach((cell, i) => {
      add("cell" + i, cell);
      const r = boxes["cell" + i];
      if (r.right - r.left < 44 || r.bottom - r.top < 44) problems.push("small square " + i);
      if (cell === last) {
        const s = getComputedStyle(cell);
        const ring = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset);
        if (!ring || s.outlineStyle === "none" || !fits(r, ring)) problems.push("missing or clipped ring");
      }
      for (const x of [r.left + 6, (r.left + r.right) / 2, r.right - 6]) {
        for (const y of [r.top + 6, (r.top + r.bottom) / 2, r.bottom - 6]) {
          if (!cell.contains(document.elementFromPoint(x, y))) {
            problems.push("blocked square " + i);
            return;
          }
        }
      }
    });
    return { problems, boxes };
  }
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
  const style = getComputedStyle(button);
  const width = parseFloat(style.outlineWidth);
  if (!button.matches(":focus-visible") || !width || style.outlineStyle === "none" ||
      !fits(boxes.button, Math.max(0, width + parseFloat(style.outlineOffset)))) {
    problems.push("missing or clipped focus outline");
  }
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
  const { left, right, top, bottom } = boxes.button;
  for (const x of [left + 7, (left + right) / 2, right - 7]) {
    for (const y of [top + 2, (top + bottom) / 2, bottom - 2]) {
      const hit = document.elementFromPoint(x, y);
      if (!button.contains(hit)) problems.push(`(${x}, ${y}) hits ${hit?.className ?? "nothing"}`);
    }
  }
  return { problems, boxes };
}

function waitForLayout(page) {
  return page.waitForFunction(() => !document.getAnimations().some(a => a.playState === "running" &&
    a.effect.getTiming().iterations !== Infinity));
}

export async function checkCallDock(page) {
  const panel = page.locator(".call-panel");
  const leave = panel.getByRole("button", { name: /Leave/ });
  const grip = panel.locator(".call-resize-handle");
  await waitForLayout(page);
  await leave.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const report = await panel.evaluate(dock => {
    const end = dock.querySelector(".call-btn-hangup");
    const handle = dock.querySelector(".call-resize-handle");
    const b = end.getBoundingClientRect(), g = handle.getBoundingClientRect(), p = dock.getBoundingClientRect();
    const s = getComputedStyle(end);
    const ring = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset);
    const problems = [];
    if (!end.matches(":focus-visible") || s.outlineStyle === "none" || !ring ||
        b.right + ring > p.right || b.bottom + ring > p.bottom ||
        Math.max(g.left - b.right, g.top - b.bottom) < ring) problems.push("Leave outline");
    if (g.width !== 14 || g.height !== 14 ||
        document.elementFromPoint(g.left + g.width / 2, g.top + g.height / 2) !== handle) problems.push("grip");
    // Test the painted hit stack, including the rounded corner of Leave.
    for (let y = g.top; y < g.bottom; y++) for (let x = g.left; x < g.right; x++) {
      const stack = document.elementsFromPoint(x, y);
      if (stack.includes(end) && stack.includes(handle)) problems.push("overlap");
    }
    let hits = 0;
    for (const button of dock.querySelectorAll("button")) {
      const r = button.getBoundingClientRect();
      for (const x of [r.left + 5, r.left + r.width / 2, r.right - 5]) {
        for (const y of [r.top + 5, r.top + r.height / 2, r.bottom - 5]) {
          if (button.contains(document.elementFromPoint(x, y))) hits++;
        }
      }
    }
    return { problems: [...new Set(problems)], hits, x: b.right - 5, y: b.bottom - 5 };
  });
  assert.deepEqual(report.problems, []);
  assert.equal(report.hits, 27);
  assert.deepEqual(await result(page), []);
  await page.mouse.click(report.x, report.y);
  assert.deepEqual(await result(page), ["✖ Leave"]);

  // The narrowest case is already at both width limits.
  if (page.viewportSize().width === 320) return "27 hits, full Leave outline, one callback at minimum width";
  const start = await grip.boundingBox(), width = (await panel.boundingBox()).width;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 31, start.y + 7);
  await page.mouse.up();
  await page.waitForFunction(w => document.querySelector(".call-panel").getBoundingClientRect().width > w, width);
  assert.deepEqual(await result(page), ["✖ Leave"]);
  return "27 hits, full Leave outline, one callback, independent resize";
}

export async function checkTicTacToe(page) {
  const dialog = page.locator(".game-dialog[open]");
  await dialog.getByRole("button", { name: "Leave game" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await waitForLayout(page);
  const { problems, boxes } = await dialog.evaluate(measureGame, "tic-tac-toe");
  assert(!problems.length, problems.join(", ") + " " + JSON.stringify(boxes));
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  return "End, 9 full squares, 81 hits, visible Leave, scores and turn";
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
    await waitForLayout(page);
    assert.equal(await dialog.locator(".game-player-badge").count(), 2);
    assert.equal(await dialog.locator(".pool-tray-ball").count(), 12);
    assert.deepEqual(await dialog.locator(".pool-group-chip").allTextContents(), ["● Solids", "◍ Stripes"]);
    const { problems, boxes } = await dialog.evaluate(measureGame, "pool");
    assert(!problems.length, label + " " + problems.join(", ") + " " + JSON.stringify(boxes));
    report.push(label + " bottom " + boxes.button.bottom.toFixed(1) + ", 9 hits");
    if (label === "Reposition") await page.keyboard.press("Enter");
  }
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  return report.join(" / ");
}

export async function checkPong(page) {
  const dialog = page.locator(".game-dialog[open]");
  await dialog.getByRole("button", { name: "Leave game" }).focus();
  await waitForLayout(page);
  assert.deepEqual(await dialog.locator(".pong-side").allTextContents(), ["Left", "Right · You"]);
  assert.deepEqual(await dialog.locator(".game-score").allTextContents(), ["2", "1"]);
  assert.equal(await dialog.locator(".pong-serve").innerText(), "Serve in 1…");
  // One open dialog throughout, including the return to desktop.
  const sizes = [[1280, 720], [1024, 640], [844, 390], [667, 375], [568, 320],
    [390, 844], [320, 568], [320, 240], [1440, 900]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    // Let WebKit apply the new dynamic viewport units before measuring.
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const { problems, boxes } = await dialog.evaluate(measureGame, "pong");
    assert(!problems.length, width + "x" + height + " " + problems.join(", ") + " " + JSON.stringify(boxes));
    assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  }
  return "9 sizes, full 3:2 court, distinct scores, Leave focus and 81 hits";
}
