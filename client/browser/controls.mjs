import assert from "node:assert/strict";
import { observeDock } from "./dock-placement.mjs";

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
  const quiet = { attempts: 0, requests: 0, bubbles: 1, messages: 1 };
  const delivered = { ...quiet, attempts: 1 };
  await a.uncheck();
  await waitForOff();
  assert.deepEqual(await result(first), quiet);
  assert.deepEqual(await result(second), quiet);
  await a.check();
  await second.getByText(/off in this tab/).waitFor();
  assert.equal(await b.isChecked(), false);
  assert.deepEqual(await result(second), quiet);
  await b.check();
  assert.deepEqual(await result(second), delivered);
  await first.evaluate(() => localStorage.clear());
  await waitForOff();
  assert.deepEqual(await result(second), delivered);
  await second.reload();
  const restored = await open(second);
  assert.equal(await restored.isChecked(), false, "reloading keeps cleared preferences off");
  assert.deepEqual(await result(second), quiet);
  assert.deepEqual(errors, []);
  return "two tabs, saved Off, explicit On and storage clear, fake notifications, one bubble and message per wave";
}

export async function checkPausedChat(page) {
  const chat = page.getByRole("textbox", { name: "Office chat" });
  await chat.fill("unsent draft");
  const original = await chat.elementHandle();
  const [ink, heading] = await page.evaluate(() => {
    const color = getComputedStyle(document.querySelector(".hud-chat")).color;
    window.pauseChat();
    return [color, getComputedStyle(document.querySelector(".conn-banner h2")).color];
  });
  assert.equal(heading, ink, "paused heading should be legible on the first frame");
  const draft = page.getByRole("textbox", { name: "Chat draft" });
  assert(await draft.isVisible(), "the shared row host hid the paused draft");
  assert.equal(await page.getByRole("button", { name: "Office action" }).count(), 0);
  const reload = page.getByRole("button", { name: "Reload page" });
  const copy = page.getByRole("button", { name: "Download map copy" });
  assert.equal(await reload.count(), 0);
  await page.evaluate(() => window.delayChat(true));
  assert(await original.evaluate(el => el === document.activeElement));
  await draft.press("Enter");
  assert.equal(await draft.inputValue(), "unsent draft");
  assert.deepEqual(await result(page), { sends: 0, reloads: 0, copies: 0 });
  await copy.click();
  assert(await page.getByText("JSON download requested.").isVisible());
  let warning;
  page.once("dialog", dialog => { warning = dialog.message(); return dialog.dismiss(); });
  await reload.click();
  assert.match(warning, /unsent chat and unsaved map edits/);
  await page.evaluate(() => window.resumeChat());
  assert.equal(await reload.count(), 0);
  assert.equal(await chat.inputValue(), "unsent draft");
  assert(await original.evaluate(el => el.isConnected));
  assert.deepEqual(await result(page), { sends: 0, reloads: 0, copies: 1 });
  await chat.press("Enter");
  assert.equal(await chat.inputValue(), "");
  assert.equal((await result(page)).sends, 1);

  await chat.fill("private draft");
  await page.evaluate(() => {
    document.querySelector("#hud-root").classList.add("hud-hidden");
    window.pauseChat();
    window.delayChat(false);
  });
  assert.equal(await draft.count(), 0);
  assert.equal(await copy.count(), 0);
  assert(await reload.isVisible());
  await page.getByRole("button", { name: "Show chat draft" }).click();
  assert.equal(await draft.inputValue(), "private draft");
  assert(await original.evaluate(el => el === document.activeElement));
  return "draft visibility, explicit copy, cancelled reload, same field restored, explicit send, private reveal";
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

// Exercise an invitation change on an ordinary phone, then rotate the same
// HUD with a draft. Each destination is inert. No server, Meet or editor.
export async function checkInvitationChange(page) {
  const frame = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await frame();
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  const input = page.locator(".hud-chat-input");
  await input.fill("unsent draft");
  await checkInvitationRow(page, frame, true);
  const join = page.locator(".hud-meeting-btn");
  const old = await join.elementHandle();
  await join.hover();
  assert(await join.evaluate(el => el.matches(":hover")), "Join must receive the initial press");
  await page.mouse.down();
  try {
    await page.evaluate(() => window.showInvitation("both"));
    await frame();
    assert.equal(await old.evaluate(el => el.isConnected), false);
    assert.match(await join.textContent(), /Planning the next workshop/);
  } finally {
    await page.mouse.up();
    await old.dispose();
  }
  await frame();
  assert.equal((await result(page)).actions, 0, "released press acted on a replacement");
  assert.equal(await input.inputValue(), "unsent draft");
  await input.focus();
  await input.evaluate(el => el.setSelectionRange(1, 4));
  for (const [width, height] of [[740, 360], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await frame();
    assert.deepEqual(await input.evaluate(el =>
      [el === document.activeElement, el.value, el.selectionStart, el.selectionEnd]),
      [true, "unsent draft", 1, 4]);
    assert.equal(await page.locator("[data-scroll-rows]").count(), 0);
  }
  await page.evaluate(() => window.showInvitation("short"));
  await frame();
  await tabThroughOffice(page, frame, "phone");
  await checkMapFocus(page, frame);
  // Each context starts with reduced motion. The two system changes are
  // independent of the zero office actions checked by checkMapPicture.
  assert.deepEqual(await page.evaluate(() => window.motionChanges), [false, true]);
  await checkMapPicture(page, frame, false);
  return "held Chat, replaced Join, portrait to landscape and back, draft and focus retained, both Tab directions, Map focus at three motion settings, no actions";
}

// Keyboard modality comes from the complete Tab traversal above. A deferred
// locator read can miss the first frame of a clipped reduced-motion outline.
async function checkMapFocus(page, frame) {
  const map = page.locator(".minimap-toggle");
  const input = page.locator(".hud-chat-input");
  for (const mode of ["normal", "office", "system"]) {
    await page.emulateMedia({ reducedMotion: mode === "system" ? "reduce" : "no-preference" });
    await page.evaluate(office => document.body.classList.toggle("reduced-motion", office), mode === "office");
    await input.focus();
    await frame();
    const samples = await map.evaluate(async el => {
      const next = () => new Promise(resolve => requestAnimationFrame(resolve));
      const measure = () => {
        const style = getComputedStyle(el);
        const parent = el.parentElement;
        const box = el.getBoundingClientRect();
        const clip = parent.getBoundingClientRect();
        const left = clip.left + parent.clientLeft, top = clip.top + parent.clientTop;
        return {
          focused: el === document.activeElement && el.matches(":focus-visible"),
          ring: [style.outlineStyle, style.outlineWidth, style.outlineOffset],
          button: [box.left, box.top, box.right, box.bottom],
          panel: [left, top, left + parent.clientWidth, top + parent.clientHeight],
        };
      };
      el.focus();
      const immediate = measure();
      await next();
      const first = measure();
      await next();
      return [immediate, first, measure()];
    });
    for (const [index, sample] of samples.entries()) {
      const detail = `Map focus ${mode} sample ${index} ${JSON.stringify(sample)}`;
      const [l, t, r, b] = sample.button;
      const [left, top, right, bottom] = sample.panel;
      assert(sample.focused, detail);
      assert.deepEqual(sample.ring, ["solid", "2px", "-3px"], detail);
      assert(l >= left && r <= right && t >= top && b <= bottom && r > l && b > t, detail);
      assert.deepEqual(sample.button, samples[0].button, detail);
    }
  }
}

export async function checkCompactOffice(page) {
  const frame = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await frame();
  const notice = page.locator(".compact-play-warning");
  const dismiss = page.getByRole("button", { name: "Dismiss warning" });
  const { width, height } = page.viewportSize();
  const controls = async () => {
    const layout = await checkInvitationRow(page, frame);
    await tabThroughOffice(page, frame);
    await checkMapPicture(page, frame);
    return layout;
  };
  const fallback = async () => {
    assert(await notice.isVisible() && await dismiss.isVisible(), "preserve the no-fit escape");
    await dismiss.click();
    assert(await notice.isHidden(), "the warning can still be dismissed");
    assert.deepEqual(await result(page), { actions: 0, locked: true });
    return "dismissible, " + await controls();
  };
  if (height <= 186) return fallback();

  // A wider system font can push the launchers into separate scrolling
  // rows. Prove the real fallback first, then isolate the brief notice
  // with less button padding. Keep the same label, font and viewport.
  const studio = page.getByRole("button", { name: "Map Studio", exact: true });
  const rows = page.locator("[data-scroll-rows] .hud-rows");
  const brief = height !== 266;
  let report = "";
  if (brief && await rows.isVisible()) {
    const [content, available] = await rows.evaluate(el => [el.scrollHeight, el.clientHeight]);
    assert(content > available, "a scrolling fallback needs actual overflow");
    const natural = await studio.evaluate(el => el.getBoundingClientRect().width);
    report = `natural ${content}/${available}px ${await fallback()}; `;
    await page.reload();
    await page.waitForFunction(() => window.result && document.fonts.status === "loaded");
    await page.addStyleTag({
      content: "#hud-root.compact-office[data-tight-rows] .ms-trigger { padding-inline: 4px }",
    });
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await frame();
    await frame();
    const fit = await studio.evaluate(el => {
      const r = el.getBoundingClientRect();
      const input = document.querySelector(".hud-chat-input").getBoundingClientRect();
      return { width: r.width, space: r.right - input.right - 4 };
    });
    assert(fit.width <= fit.space && natural > fit.space, JSON.stringify({ natural, ...fit }));
    report += `Studio ${natural}→${fit.width}px in ${fit.space}px, `;
  }
  assert(await rows.isHidden(), "the fitting layout must have room for fixed controls");
  assert(await studio.evaluate(el => el.textContent === "Map Studio" &&
    el.clientWidth > 0 && el.clientHeight > 0 && el.scrollWidth <= el.clientWidth &&
    el.scrollHeight <= el.clientHeight), "readable Studio launcher");
  await checkFittedWarning(page, frame, notice, dismiss, brief);
  assert.deepEqual(await result(page), { actions: 0, locked: true }, `${width}x${height} status`);
  if (height === 240) await checkToolsRefit(page, frame, width, height);
  return report + (brief ? "brief, " : "full, ") + await controls();
}

async function checkFittedWarning(page, frame, notice, dismiss, brief) {
  assert(await notice.isVisible() && await dismiss.isHidden(), "use a clear status when it fits");
  const bounds = await notice.evaluate(el => {
    const box = el.getBoundingClientRect();
    const gap = target => {
      const r = target.getBoundingClientRect();
      return Math.max(r.left - box.right, box.left - r.right, r.top - box.bottom, box.top - r.bottom);
    };
    const neighbors = [...document.querySelectorAll(".hud-invitation,.minimap,.hud-chat,.ms-trigger,.admin-trigger")];
    const panel = document.querySelector(".hud-chat");
    const dock = panel.getBoundingClientRect();
    const input = document.querySelector(".hud-chat-input").getBoundingClientRect();
    return {
      clear: Math.min(...neighbors.map(gap)),
      inputClear: getComputedStyle(panel).overflowY === "visible" ||
        Math.min(input.top - dock.top, dock.bottom - input.bottom) >= 2,
      fits: el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight,
    };
  });
  assert(bounds.clear >= 4 && bounds.inputClear && bounds.fits, JSON.stringify(bounds));
  const short = notice.locator('[aria-hidden="true"]');
  assert.equal(await short.isVisible(), brief, "prefer the full explanation");
  assert((await notice.textContent()).includes("Use the eye button to hide the HUD."));
  if (brief) assert.equal(await short.innerText(), "Walking paused. Hide HUD.");
  // Reserving the invitation must not reset a scrolled draft when the
  // viewport reports a position-only change, even at a tight height.
  const dock = page.locator(".hud-chat");
  const saved = await dock.evaluate(panel => {
    const field = panel.querySelector("input");
    field.value = "unsent local draft";
    field.setSelectionRange(1, 6);
    panel.scrollTop = panel.scrollHeight;
    return panel.scrollTop;
  });
  await page.evaluate(() => visualViewport.dispatchEvent(new Event("scroll")));
  await frame();
  assert.deepEqual(await dock.evaluate(panel => {
    const field = panel.querySelector("input");
    return [panel.scrollTop, field.value, field.selectionStart, field.selectionEnd];
  }), [saved, "unsent local draft", 1, 6]);
  await dock.evaluate(panel => { panel.scrollTop = 0; });
}

async function checkToolsRefit(page, frame, width, height) {
  // No new focus event occurs when a previously roomy dock shrinks.
  const tools = page.locator(".office-tools-trigger");
  await tools.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await frame();
  await page.setViewportSize({ width, height: 216 });
  // WebKit may deliver the first two frames before ResizeObserver has
  // applied the short warning. Only scroll away after Tools was revealed.
  await page.waitForFunction(() => {
    const dock = document.querySelector(".hud-chat");
    return dock.scrollHeight > dock.clientHeight && dock.scrollTop > 0;
  });
  assert(await tools.evaluate(el => {
    const port = el.closest(".hud-chat").getBoundingClientRect();
    const r = el.getBoundingClientRect();
    return el === document.activeElement && el.matches(":focus-visible") &&
      r.top - 2 >= port.top && r.bottom + 2 <= port.bottom;
  }), "Tools and its backing stay in view");
  const dock = page.locator(".hud-chat");
  await dock.evaluate(el => { el.scrollTop = 0; });
  assert(await tools.evaluate(el => {
    const port = el.closest(".hud-chat").getBoundingClientRect();
    return el.getBoundingClientRect().bottom > port.bottom;
  }), "manual scroll actually clipped Tools");
  await page.setViewportSize({ width, height: 210 });
  await page.waitForFunction(() => {
    const dock = document.querySelector(".hud-chat");
    return dock.getBoundingClientRect().bottom <= innerHeight && dock.scrollHeight > dock.clientHeight;
  });
  await frame();
  assert.equal(await dock.evaluate(el => el.scrollTop), 0, "leave a manually clipped Tools alone");
  await page.setViewportSize({ width, height });
  await frame();
}

// The same invitation can occupy a reserved slot or add a scrolling row.
// A held press must never move. Only after release can a new row reflow.
async function checkInvitationRow(page, frame, requireFixed = false) {
  const invitation = async value => {
    await page.evaluate(value => window.showInvitation(value), value);
    await frame();
  };
  const positions = () => page.evaluate(() => {
    const rect = el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [x, y, width, height];
    };
    return {
      fixed: [...document.querySelectorAll(".settings-trigger")].map(rect),
      input: rect(document.querySelector(".hud-chat-input")),
      map: rect(document.querySelector(".minimap-toggle")),
    };
  });
  const port = page.locator("[data-scroll-rows] .hud-rows");
  const row = page.locator(".hud-invitation");
  const input = page.locator(".hud-chat-input");
  await invitation("none");
  assert.equal(await row.isVisible(), false, "the reserved area stays unpainted");
  const scrolling = await port.isVisible();
  if (requireFixed) assert(!scrolling, "a roomy office must use the reserved slot");
  if (scrolling) {
    await input.focus();
    await frame();
  }
  const empty = await positions();
  assert.equal(empty.fixed.length, 2, "eye and Settings");
  const [x, y, width, height] = empty.input;
  const onTarget = () => input.evaluate(el => {
    const r = el.getBoundingClientRect();
    return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
  });
  assert(await onTarget(), "Chat receives the original press");
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  try {
    await invitation("both");
    assert.deepEqual(await positions(), empty, "all controls stay still through the press");
    assert(await onTarget(), "Chat stays uncovered during the press");
  } finally {
    await page.mouse.up();
  }
  await frame();
  const settled = async label => {
    const current = await positions();
    assert.equal(await port.isVisible(), scrolling, label + " changed the layout mode");
    if (!scrolling) return assert.deepEqual(current, empty, label);
    assert.deepEqual(current.fixed, empty.fixed, label + " moved eye or Settings");
    assert(await input.evaluate(el => {
      const field = el.getBoundingClientRect(), bounds = el.closest(".hud-rows").getBoundingClientRect();
      return document.activeElement === el && field.top >= bounds.top + 3 && field.bottom <= bounds.bottom - 3;
    }) && await onTarget(), label + " clipped focused Chat");
  };
  assert(await row.getByRole("link", { name: "Open Meet" }).isVisible());
  if (scrolling) {
    const [content, available] = await port.evaluate(el => [el.scrollHeight, el.clientHeight]);
    assert(content > available, "expected real overflow, got " + content + " in " + available);
  }
  await settled("long title and external link");
  await invitation("none");
  assert.equal(await row.isVisible(), false, "retired invitation is gone");
  await settled("after retirement");
  await invitation("short");
  assert(await row.isVisible(), "the short invitation appears");
  await settled("short invitation");
  return scrolling ? "scrolling" : "fixed";
}

async function tabThroughOffice(page, frame, layout = "short") {
  const expectTools = layout === "short";
  assert.equal(await page.locator(".office-tools-trigger").isVisible(), expectTools);
  const eye = page.getByRole("button", { name: "Hide HUD" });
  const targets = ".hud-chat-input,.emote-btn,.office-tools-trigger,.hud-floor-btn,.hud-status-pill," +
    ".hud-sidebar-toggle,.hud-meeting-btn,.hud-meeting-dismiss-btn,.admin-trigger,.ms-trigger,.minimap-toggle,.settings-trigger";
  for (const key of ["Tab", "Shift+Tab"]) {
    const buttons = page.locator(targets).filter({ visible: true });
    const count = await buttons.count();
    assert.equal(count, expectTools ? 16 : 15,
      "Chat, four emotes, navigation, meeting, launchers, Map, eye, Settings and Tools when needed");
    await eye.focus();
    const reached = new Set();
    for (let i = 0; i < count + 3 && reached.size < count; i++) {
      await page.keyboard.press(key);
      await frame();
      const hit = await buttons.evaluateAll((elements, layout) => {
        const el = document.activeElement, index = elements.indexOf(el);
        if (index < 0) return; // Tab may traverse the browser chrome.
        const box = el.getBoundingClientRect(), style = getComputedStyle(el);
        const outline = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        const gap = Math.max(layout === "phone" ? 0 : 2, outline);
        const fits = (top, bottom) => box.top - gap >= top && box.bottom + gap <= bottom;
        const notice = document.querySelector(".compact-play-warning").getBoundingClientRect();
        let clear = fits(0, innerHeight) &&
          (!notice.height || box.top - gap >= notice.bottom || box.bottom + gap <= notice.top ||
            box.left - gap >= notice.right || box.right + gap <= notice.left);
        if (layout === "phone") {
          // Preserve the phone check against each clipping ancestor using
          // the painted outline. Map draws its outline inside the button.
          for (let parent = el.parentElement; parent && clear; parent = parent.parentElement) {
            if (getComputedStyle(parent).overflowY === "visible") continue;
            const top = parent.getBoundingClientRect().top + parent.clientTop;
            clear = fits(top, top + parent.clientHeight);
          }
        } else {
          const rows = el.closest("[data-scroll-rows] .hud-rows");
          const dock = el.closest(".hud-chat");
          // The ordinary dock allows its outline to paint outside the box.
          // Only a real scrollport clips the ring. The toolbar is fixed.
          const scroll = rows ?? (dock && getComputedStyle(dock).overflowY !== "visible" ? dock : null);
          const port = el.closest(".hud-toolbar") ? null : scroll?.getBoundingClientRect();
          if (port) clear &&= fits(port.top, port.bottom);
        }
        const points = [box.left + 7, box.x + box.width / 2, box.right - 7].flatMap(x =>
          [box.top + 6, box.y + box.height / 2, box.bottom - 6].map(y => document.elementFromPoint(x, y)));
        return {
          index, name: el.className, clear, hits: points.filter(point => el.contains(point)).length,
          clip: clear ? "" : ` at y=${box.top}…${box.bottom}, ${style.outlineWidth} ${style.outlineStyle} offset ${style.outlineOffset}`,
        };
      }, layout);
      if (!hit) continue;
      assert.equal(hit.hits, 9, key + " on " + hit.name);
      assert(hit.clear, key + " clipped " + hit.name + hit.clip);
      reached.add(hit.index);
    }
    const missing = await buttons.evaluateAll((items, visited) =>
      items.filter((_, i) => !visited.includes(i)).map(el => el.className), [...reached]);
    assert.deepEqual(missing, [], key + " missed a control");
  }
}

async function checkMapPicture(page, frame, locked = true) {
  const input = page.locator(".hud-chat-input");
  const positions = () => page.evaluate(() => [".hud-chat", ".minimap", ".ms-trigger"].map(selector => {
    const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
    return [x, y + (document.querySelector("[data-scroll-rows] .hud-rows")?.scrollTop ?? 0), width, height];
  }));
  // The header alone can be usable while Studio covers the picture.
  const map = page.locator(".minimap-toggle");
  await input.fill("unsent draft");
  await map.focus();
  await frame();
  await input.evaluate(el => el.setSelectionRange(1, 4));
  const folded = await positions();
  const checkMap = async open => {
    const state = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect();
      const map = rect(".minimap"), dock = rect(".hud-chat");
      const gaps = [rect(".ms-trigger"), rect(".admin-trigger")].map(button =>
        Math.max(button.left - map.right, button.top - map.bottom));
      const canvas = document.querySelector(".minimap-canvas");
      const { left, right, top, bottom } = canvas.getBoundingClientRect();
      // Sample the interior of every full CSS pixel, excluding the
      // rounded bottom corners and counting only other HUD controls.
      let blocked = 0;
      for (let y = Math.ceil(top); y < Math.floor(bottom); y++) {
        for (let x = Math.ceil(left); x < Math.floor(right); x++) {
          const node = document.elementFromPoint(x + 0.5, y + 0.5);
          if (node?.closest("button, input, a, .hud-chat")) blocked++;
        }
      }
      const port = document.querySelector("[data-scroll-rows] .hud-rows")?.getBoundingClientRect();
      const clear = !port || map.top >= port.top + 2 && map.bottom <= port.bottom - 2;
      return { clear, gap: Math.min(...gaps), chat: dock.top - map.bottom, blocked,
        edge: Math.min(map.left, innerWidth - map.right), height: dock.height, visible: !canvas.hidden };
    });
    assert.equal(state.visible, open);
    assert(state.clear, "Map or collapse target clipped by the scrollport");
    assert(state.gap >= 4, "Map overlaps the launcher focus space " + JSON.stringify(state));
    assert(state.edge >= 4, "Map outside the safe area");
    assert.equal(state.blocked, 0, "another control covered the picture");
    if (open) {
      assert(state.chat >= 4, "Chat touches the open Map");
      assert(state.height >= 48, "not enough space for one Chat control");
    }
  };
  await checkMap(false);
  await map.press("Enter");
  await frame();
  await checkMap(true);
  await map.click();
  await frame();
  await checkMap(false);
  assert.deepEqual(await positions(), folded, "collapse restores the original rows");
  assert.deepEqual(await input.evaluate(el => [el.value, el.selectionStart, el.selectionEnd]), ["unsent draft", 1, 4]);
  assert.deepEqual(await result(page), { actions: 0, locked });
}

export async function checkShortOffice(page) {
  const frame = () => page.evaluate(() => new Promise(done =>
    requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await frame();
  await page.getByRole("button", { name: "Dismiss warning" }).click();
  await frame();
  const port = page.locator("[data-scroll-rows] .hud-rows");
  assert.equal(await port.count(), 1, "a single scrolling area protects the controls");
  await tabThroughOffice(page, frame);
  const input = page.locator(".hud-chat-input");
  await input.fill("keep this draft");
  // A passive invitation update must not move the original pointer
  // target, even when it inserts or removes an entire scrollable row.
  for (const meeting of ["none", "both", "short"]) {
    await frame();
    const { x, y, width, height } = await input.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    try {
      await page.evaluate(kind => window.showInvitation(kind), meeting);
      await frame();
      assert.deepEqual(await input.boundingBox(), { x, y, width, height });
      assert(await input.evaluate(el => {
        const r = el.getBoundingClientRect();
        return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === el;
      }), "Chat stays under the press on " + meeting);
    } finally {
      await page.mouse.up();
    }
  }
  await frame();
  const map = page.locator(".minimap-toggle");
  await map.focus();
  await frame();
  await input.evaluate(el => el.setSelectionRange(1, 4));
  await map.press("Enter");
  await frame();
  assert.equal(await map.getAttribute("aria-expanded"), "true");
  assert(await map.evaluate(el => {
    const box = el.closest(".minimap").getBoundingClientRect();
    // Near the boundary an open Map can sit beside Studio even when
    // the narrower folded button has no space directly above Studio.
    const port = (el.closest("[data-scroll-rows] .hud-rows") ?? el.closest("#hud-root")).getBoundingClientRect();
    return port.top + 2 <= box.top && box.bottom + 2 <= port.bottom &&
      el.contains(document.elementFromPoint(box.left + 12, box.top + 11));
  }), "picture and collapse control fully visible");
  await map.click();
  await port.waitFor({ state: "visible" });
  await frame();
  assert.equal(await map.getAttribute("aria-expanded"), "false");
  assert.deepEqual(await input.evaluate(el => [el.value, el.selectionStart, el.selectionEnd]), ["keep this draft", 1, 4]);
  const settings = page.locator(".settings-trigger:not(.hud-toggle-btn)");
  await settings.click();
  await page.locator(".settings-pop").waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.locator(".settings-pop").waitFor({ state: "hidden" });
  const tools = page.locator(".office-tools-trigger");
  await tools.press("Enter");
  const dialog = page.locator("dialog.office-tools[open]");
  await dialog.waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await frame();
  assert(await tools.evaluate(el => document.activeElement === el), "Tools restores its trigger");
  const endpoints = [];
  for (const end of [false, true]) {
    await port.evaluate((el, end) => el.scrollTop = end ? el.scrollHeight : 0, end);
    await frame();
    const before = await port.evaluate(el => el.scrollTop);
    await page.evaluate(() => window.dispatchEvent(new Event("resize")));
    await frame();
    assert.equal(await port.evaluate(el => el.scrollTop), before, "steady refit moved the controls");
    assert.equal(before > 0, end);
    endpoints.push(await page.locator(".settings-trigger").evaluateAll(buttons => buttons.map(el => {
      const b = el.getBoundingClientRect();
      return [b.left, b.top, el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))];
    })));
  }
  assert.deepEqual(endpoints[0], endpoints[1]);
  assert.equal(endpoints[0].length, 2);
  assert(endpoints[0].every(([, , hit]) => hit), "eye and Settings reachable");
  assert(await port.evaluate(el => el.scrollWidth === el.clientWidth &&
    el.querySelector(".hud-chat").clientHeight === el.querySelector(".hud-chat").scrollHeight));
  if (page.viewportSize().width === 260) {
    const studio = page.locator(".ms-trigger");
    await studio.evaluate(el => { el.style.width = "112px"; });
    await page.waitForFunction(() => {
      const admin = document.querySelector(".admin-trigger").getBoundingClientRect();
      return document.querySelector(".ms-trigger").getBoundingClientRect().top >= admin.bottom + 8;
    });
    for (const button of [page.locator(".admin-trigger"), studio]) {
      await button.focus();
      await frame();
      assert(await button.evaluate(el => {
        const port = el.closest(".hud-rows"), box = el.getBoundingClientRect();
        const bounds = port.getBoundingClientRect();
        return box.left >= bounds.left + 16 && box.right <= bounds.left + port.clientWidth - 24 &&
          box.top >= bounds.top + 2 && box.bottom <= bounds.bottom - 2 &&
          el.contains(document.elementFromPoint(box.right - 4, box.top + 4));
      }), "full-width row keeps the launcher and its outline inside the scroll gutters");
    }
    assert.equal((await studio.boundingBox()).width, 112);
    await studio.evaluate(el => { el.style.removeProperty("width"); });
    await page.waitForFunction(() => !document.querySelector("[data-stack-launchers]"));
  }
  assert.deepEqual(await result(page), { actions: 0, locked: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await port.waitFor({ state: "detached" });
  await frame();
  assert.equal(await port.count(), 0, "restore the ordinary dock at a size that fits");
  await checkInvitationRow(page, frame, true);
  await checkMapPicture(page, frame, false);
  return "both Tab directions, held Chat, Map, draft, menus, steady scroll, fixed recovery and normal layout restored";
}

// The baseline and pressure assertions still measure the ordinary tile.
// Observations can also find the label while it is in the header.
function previewSpace(page, observe = false) {
  return page.evaluate(observe => {
    const title = document.querySelector(".call-panel-title > span");
    const picture = document.querySelector(".call-tile-self .call-tile-name");
    const captions = document.querySelectorAll(".call-tile-self .call-tile-name, .call-panel-header > .call-tile-name");
    const caption = observe ? captions[0] : picture;
    if (!observe && !picture) throw Error("Expected the self caption in the picture");
    const tools = document.querySelector(".call-panel-header-actions");
    const box = el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    const range = document.createRange();
    range.selectNodeContents(title);
    const row = range.getBoundingClientRect();
    const lines = range.getClientRects().length;
    if (caption) range.selectNodeContents(caption);
    const label = caption && range.getBoundingClientRect();
    const controls = box(tools);
    const style = getComputedStyle(title);
    return {
      family: style.fontFamily, letters: title.textContent.length, lines,
      gap: controls.x - row.right, titleRight: row.right, toolLeft: controls.x,
      // 2px padding and 2px separation per side, plus 4px for the tools.
      needed: label ? label.width + 12 : null, row: row.height, line: label?.height ?? null,
      fonts: document.fonts.status, applied: title.style.letterSpacing, computed: style.letterSpacing,
      transition: style.transitionProperty, duration: style.transitionDuration,
      strip: document.querySelector(".call-tiles").getBoundingClientRect().height,
      titleBox: box(title), controls, dock: box(document.querySelector(".call-root")),
      count: captions.length, parent: captions.length !== 1 ? null : picture ? "picture" : "header",
    };
  }, observe);
}

function assertTitlePressure(initial, measured) {
  assert.equal(measured.lines, 1, "single-line title under pressure");
  assert.equal(measured.count, 1, "one self caption under pressure");
  const spacing = Number.parseFloat(measured.computed);
  assert(Number.isFinite(spacing) && spacing > 0 &&
    measured.titleBox.width > initial.titleBox.width && measured.gap < initial.gap &&
    measured.gap > 0 && measured.gap < measured.needed, "expected insufficient room " + JSON.stringify(measured));
  assert.deepEqual(measured.controls, initial.controls);
  assert.deepEqual(measured.dock, initial.dock);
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

export async function checkMixedVideo(page) {
  const grid = page.locator(".call-tiles.is-group");
  await page.getByRole("button", { name: "Mute" }).focus();
  for (const phase of ["waiting", "disconnected", "larger"]) {
    if (phase !== "waiting") await page.evaluate(larger => window.result(larger), phase === "larger");
    await waitForLayout(page);
    const report = await grid.evaluate(el => {
      el.scrollTop = 0;
      const [first, second, self] = el.children;
      const tile = first.getBoundingClientRect(), next = second.getBoundingClientRect();
      const frame = el.getBoundingClientRect();
      const name = node => node.querySelector(".call-tile-name").getBoundingClientRect();
      const label = first.querySelector(".call-video-fallback span");
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect(), caption = name(first);
      const separate = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
      const inside = (box, bounds) => box.top >= bounds.top && box.bottom <= bounds.bottom &&
        box.left >= bounds.left && box.right <= bounds.right;
      const visible = (box, owner) => inside(box, frame) && inside(box, owner) && separate(box, self.getBoundingClientRect());
      const clear = visible(text, tile) && visible(caption, tile) && text.bottom <= caption.top;
      const preview = self.querySelector(".call-video-fallback span");
      range.selectNodeContents(preview);
      const message = range.getBoundingClientRect(), selfCaption = name(self);
      const inPreview = box => inside(box, frame) && inside(box, self.getBoundingClientRect());
      const portrait = parseFloat(getComputedStyle(preview, "::before").width);
      const selfClear = inPreview(message) && inPreview(selfCaption) && message.bottom <= selfCaption.top &&
        (portrait === 0 || portrait >= 10);
      el.scrollTop = el.scrollHeight;
      const other = name(second);
      return {
        status: label.textContent, separate: separate(tile, next), clear, selfClear, self: preview.textContent,
        last: visible(other, second.getBoundingClientRect()),
        focused: document.activeElement.classList.contains("call-btn-mic"),
      };
    });
    assert.deepEqual(report, {
      status: phase === "waiting" ? "Waiting for media" : "Disconnected",
      self: phase === "larger" ? "Starting camera" : "Camera off",
      separate: true, clear: true, selfClear: true, last: true, focused: true,
    }, phase);
  }
  return "distinct group pictures, separate names and statuses at 100% and 150%, stable Mute focus";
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
      // Set the spacing on the observed text itself. A parent style alone
      // does not establish that the measured span actually grew in WebKit.
      const title = page.locator(".call-panel-title > span");
      const headerName = page.locator(".call-panel-header > .call-tile-name");
      const pictureName = page.locator(".call-tile-self .call-tile-name");
      const dock = await page.locator(".call-root").boundingBox();
      const controls = page.locator(".call-panel-header-actions");
      const before = await controls.boundingBox();
      // Leave about 20px, well short of a complete label without wrapping.
      const spacing = (space.gap - 20) / space.letters;
      let phase = "pressure", initial = null, tight = null;
      try {
        initial = await previewSpace(page, true);
        const priorTransition = await title.evaluate((el, px) => {
          // The global reduced-motion rule still gives every property a
          // 0.001ms transition. Keep this synthetic input instantaneous.
          const prior = el.style.transitionProperty;
          el.style.transitionProperty = "none";
          el.style.letterSpacing = px + "px";
          return prior;
        }, spacing);
        tight = await previewSpace(page, true);
        assertTitlePressure(initial, tight);
        phase = "transfer";
        await pictureName.waitFor({ state: "attached" });
        assertTitlePressure(initial, await previewSpace(page));
        await checkClippedPreview(page);
        assert.equal(await headerName.count(), 0);
        assert.deepEqual(await page.locator(".call-root").boundingBox(), dock);
        assert.deepEqual(await controls.boundingBox(), before);
        phase = "release";
        await title.evaluate(el => { el.style.letterSpacing = ""; });
        await headerName.waitFor({ state: "attached" });
        const released = await previewSpace(page, true);
        assert.equal(released.computed, initial.computed);
        assert.equal(released.gap, initial.gap);
        assert.deepEqual(released.titleBox, initial.titleBox);
        assert.deepEqual(await measure(height), expected, "return after the title shrinks");
        assert.deepEqual(await controls.boundingBox(), before);
        await title.evaluate((el, prior) => { el.style.transitionProperty = prior; }, priorTransition);
        evidence += ` pressure=${tight.gap}px, label returned after release`;
        const widths = [initial, tight, released].map(m => m.titleBox.width);
        evidence += ` title widths=${widths.join("/")}px released gap=${released.gap}px`;
      } catch (error) {
        // A stalled renderer must not hold up reporting the original failure.
        // Only this optional read gets a short deadline.
        const diagnostic = { phase, height, spacing, initial, tight, engine: null, viewport: null, current: "unavailable" };
        let deadline;
        try {
          diagnostic.engine = page.context().browser()?.browserType().name() ?? null;
          diagnostic.viewport = page.viewportSize();
          diagnostic.current = await Promise.race([
            previewSpace(page, true),
            new Promise(resolve => { deadline = setTimeout(() => resolve("unavailable"), 250); }),
          ]);
        } catch { /* Keep the fields we already have. */ }
        finally { clearTimeout(deadline); }
        console.error("Preview caption transition", JSON.stringify(diagnostic));
        throw error;
      }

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

export async function checkFloorFocus(page) {
  const dialog = page.locator(".ms-floors[open]");
  const entry = page.getByRole("button", { name: "Manage floors" });
  const field = name => dialog.getByLabel(name, { exact: true });
  const button = name => dialog.getByRole("button", { name, exact: true });
  const key = name => page.keyboard.press(name);
  const check = async (control, step) => {
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
    const state = await control.evaluate(el => {
      const panel = el.closest("dialog");
      const top = panel.getBoundingClientRect().top + panel.clientTop;
      const bottom = top + panel.clientHeight;
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return {
        top, bottom, field: [box.top, box.bottom], ring,
        focus: el === document.activeElement && el.matches(":focus-visible"),
        visible: style.outlineStyle !== "none" && ring > 0 && box.top - ring >= top &&
          box.bottom + ring <= bottom && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)),
      };
    });
    assert(state.focus && state.visible, step + " " + JSON.stringify(state));
  };
  await entry.focus();
  await key("Enter");
  await dialog.waitFor();
  await check(button("Cancel"), "Open");
  for (let i = 0; i < 6; i++) await key("Tab");
  await check(field("Floor name"), "Name");
  await key("Tab");
  await key("Tab");
  await check(field("Width in tiles"), "Width");
  await key("Tab");
  const height = field("Height in tiles");
  await check(height, "Height");
  await key("ArrowDown");
  assert.equal(await height.inputValue(), "4");
  await check(height, "Height edit");
  await key("ArrowUp");
  assert.equal(await height.inputValue(), "5");
  await key("Tab");
  await check(button("Apply floor changes"), "Apply");
  await key("Tab");
  await check(button("Duplicate floor"), "Duplicate");
  for (let i = 0; i < 5; i++) await key("Shift+Tab");
  await check(field("Floor name"), "Reverse");
  assert.deepEqual(await result(page), { reads: 1, unexpected: 0, dirty: false });
  return "Tab in both directions, height edit and recovery, full focus outlines and no applied changes";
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
  const leave = panel.getByRole("button", { name: "Leave", exact: true });
  const grip = panel.locator(".call-resize-handle");
  await waitForLayout(page);
  const background = () => leave.evaluate(el => getComputedStyle(el).backgroundImage);
  const normal = await background();
  assert.match(normal, /gradient/);
  await leave.hover();
  await waitForLayout(page);
  assert.equal(await background(), normal, "Leave must retain its distinct background on hover");
  await page.mouse.move(0, 0);
  await waitForLayout(page);
  await leave.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const probe = await panel.evaluateHandle(observeDock);
  try {
    await page.waitForFunction(p => p.ready(), probe, { polling: "raf" });
    await clickLeaveCorner(page, panel);
  } catch (error) {
    const info = await probe.evaluate(p => p.diagnostic()).catch(() => "fixture unavailable");
    throw new Error("Call dock placement and click " + JSON.stringify(info), { cause: error });
  } finally {
    await probe.dispose();
  }

  // The narrowest case is already at both width limits.
  if (page.viewportSize().width === 320) return "27 hits, full Leave outline, one callback at minimum width";
  const start = await grip.boundingBox(), width = (await panel.boundingBox()).width;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + 31, start.y + 7);
  await page.mouse.up();
  await page.waitForFunction(w => document.querySelector(".call-panel").getBoundingClientRect().width > w, width);
  assert.deepEqual(await result(page), ["Leave"]);
  return "27 hits, full Leave outline, one callback, independent resize";
}

async function clickLeaveCorner(page, panel) {
  assert.deepEqual(await result(page), []);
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
  assert.deepEqual(await result(page), ["Leave"]);
}

// An offer changes the game track and call rail after the animation list
// can already be empty. Check the painted controls before the trial clicks.
async function waitForGameCallLayout(modal) {
  await modal.evaluate(dialog => new Promise((resolve, reject) => {
    const buttons = [".call-btn-mic", ".call-btn-cam", ".call-btn-hangup", ".call-btn-reject", ".call-btn-switch"];
    const selectors = [".game-dialog", ".call-panel", ".call-invitations", ...buttons];
    const nodes = new Map(selectors.map(selector => [selector, dialog.querySelector(selector)]));
    const state = () => ({
      visibility: document.visibilityState, focused: document.hasFocus(), viewport: [innerWidth, innerHeight],
      active: document.activeElement?.className || document.activeElement?.tagName,
      missing: selectors.filter(selector => !nodes.get(selector)?.isConnected),
      replaced: selectors.filter(selector => dialog.querySelector(selector) !== nodes.get(selector)),
    });
    const bounds = el => {
      const { left, top, right, bottom } = el.getBoundingClientRect();
      return { left, top, right, bottom };
    };
    const initial = state();
    const start = performance.now();
    const deadline = start + 5000;
    const intervals = [];
    let frame, previous, current, stable = 0, delivered = 0, last = start;
    function fail(reason) {
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      reject(new Error(reason + ". Expected three stable frames with focused Mute and five reachable actions. " +
        JSON.stringify({ initial, latest: state(), delivered, intervals, stable, previous, current })));
    }
    const timeout = setTimeout(() => fail(delivered < 3 ? "Insufficient animation frames" : "Unsettled controls"),
      deadline - performance.now());
    if (initial.missing.length) return fail("Missing game or call controls");
    function sample() {
      const now = performance.now();
      if (now >= deadline) return fail("Late animation frame");
      intervals.push(Math.round(now - last));
      if (intervals.length > 8) intervals.shift();
      last = now;
      delivered++;
      const status = state();
      if (status.missing.length || status.replaced.length) return fail("Game or call controls changed identity");
      previous = current;
      current = {
        game: bounds(nodes.get(".game-dialog")), dock: bounds(nodes.get(".call-panel")),
        inbox: bounds(nodes.get(".call-invitations")), actions: [],
      };
      for (const selector of buttons) {
        const button = nodes.get(selector);
        const pane = selector === ".call-btn-reject" || selector === ".call-btn-switch" ? current.inbox : current.dock;
        const box = bounds(button);
        const style = getComputedStyle(button);
        const focused = button === document.activeElement && button.matches(":focus-visible");
        const outlineWidth = parseFloat(style.outlineWidth);
        const pad = focused ? Math.max(0, outlineWidth + parseFloat(style.outlineOffset)) : 0;
        const hit = document.elementFromPoint((box.left + box.right) / 2, (box.top + box.bottom) / 2);
        const reachable = button.contains(hit) && !button.disabled && style.visibility === "visible" &&
          box.left - pad >= Math.max(0, pane.left) && box.top - pad >= Math.max(0, pane.top) &&
          box.right + pad <= Math.min(innerWidth, pane.right) && box.bottom + pad <= Math.min(innerHeight, pane.bottom) &&
          (box.left - pad >= current.game.right || box.top - pad >= current.game.bottom);
        current.actions.push({ selector, box, reachable, focused, outline: style.outlineStyle, outlineWidth,
          hit: hit?.className || hit?.tagName });
      }
      const mute = current.actions[0];
      const usable = status.visibility === "visible" && mute.focused && mute.outline !== "none" &&
        mute.outlineWidth > 0 && current.actions.every(action => action.reachable);
      stable = usable ? (JSON.stringify(previous) === JSON.stringify(current) ? stable + 1 : 1) : 0;
      if (stable < 3) frame = requestAnimationFrame(sample);
      else if (performance.now() >= deadline) fail("Late layout measurement");
      else {
        clearTimeout(timeout);
        resolve();
      }
    }
    frame = requestAnimationFrame(sample);
  }));
}

export async function checkGameCalls(page) {
  const modal = page.locator("dialog:modal");
  const game = modal.locator(".game-dialog");
  const leave = game.getByRole("button", { name: "Leave game" });
  const mic = modal.locator(".call-btn-mic");
  const camera = modal.locator(".call-btn-cam");
  const stay = modal.locator(".call-btn-reject");
  const change = modal.locator(".call-btn-switch");
  const focused = async target => assert(await target.evaluate(el => el === document.activeElement));
  const actions = () => page.evaluate(() => {
    const { pressed, moves, retained } = window.result();
    return { pressed, moves, retained };
  });
  await waitForLayout(page);
  await focused(leave);
  await page.keyboard.press("Tab");
  await focused(mic);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.result().playing());
  await focused(mic);
  await page.evaluate(() => window.result().incoming());
  await waitForLayout(page);
  await waitForGameCallLayout(modal);
  await focused(mic);
  assert.deepEqual(await actions(), { pressed: [], moves: [], retained: true });
  for (const target of [mic, camera, modal.locator(".call-btn-hangup"), stay, change]) {
    await target.click({ trial: true });
    assert(await target.evaluate(el => {
      const r = el.getBoundingClientRect(), stage = document.querySelector(".game-dialog").getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
        (r.left >= stage.right || r.top >= stage.bottom);
    }), "call action obscured by the table");
  }
  await leave.focus();
  await page.keyboard.press("Shift+Tab");
  await focused(change);
  await page.keyboard.press("Tab");
  await focused(leave);
  await page.keyboard.press("Escape");
  assert.equal(await leave.getAttribute("aria-disabled"), "true");
  await stay.click();
  await page.keyboard.press("Escape");
  await camera.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.evaluate(() => window.result().retire());
  await waitForLayout(page);
  assert.equal(await page.locator("dialog:modal").count(), 0);
  await focused(page.locator(".call-btn-cam"));
  await page.locator(".call-btn-hangup").click();
  await page.evaluate(() => window.result().pong());
  await waitForLayout(page);
  await focused(leave);
  await page.keyboard.down("ArrowUp");
  await mic.focus();
  await page.keyboard.down("ArrowUp");
  await leave.focus();
  await page.keyboard.down("ArrowUp");
  await page.keyboard.up("ArrowUp");
  await page.keyboard.press("ArrowDown");
  await page.evaluate(() => window.result().retire());
  assert.deepEqual(await actions(), {
    pressed: ["Stay in current call", "Camera on", "Leave"],
    moves: ["leave", "up", "stop", "down", "stop"], retained: true,
  });
  return "Board and pending leave with the same dock and reachable decisions, Pong stops at the call boundary";
}

export async function checkBoardCalls(page) {
  const game = page.locator("dialog:modal .game-dialog");
  const leave = game.getByRole("button", { name: "Leave game" });
  const call = page.locator("dialog:modal .call-surfaces");
  const checkFit = async () => {
    // Let the incoming offer change the grid track before sampling its
    // geometry. WebKit can still report the previous frame's dimensions.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await waitForLayout(page);
    const problems = await game.evaluate(el => {
      const panel = el.getBoundingClientRect();
      const rail = el.parentElement.querySelector(".call-surfaces").getBoundingClientRect();
      const errors = [];
      if (panel.left < 0 || panel.top < 0 || panel.right > innerWidth || panel.bottom > innerHeight ||
          (panel.bottom > rail.top && panel.right > rail.left)) errors.push("game outside its track");
      if (el.scrollWidth > el.clientWidth + 1) errors.push("horizontal scroll");
      const turn = el.querySelector(".game-turn-info").getBoundingClientRect();
      const scores = el.querySelector(".board-scoreboard").getBoundingClientRect();
      if (turn.top < scores.bottom && turn.bottom > scores.top) errors.push("scores cover the turn");
      for (const target of el.querySelectorAll(".game-leave-btn, .ttt-cell, .c4-col-btn, .game-turn-info")) {
        const box = target.getBoundingClientRect();
        const style = getComputedStyle(target);
        const pad = target.matches(":focus-visible") ? parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset) : 0;
        if (box.left - pad < panel.left || box.right + pad > panel.right ||
            box.top - pad < panel.top || box.bottom + pad > panel.bottom) errors.push(target.className + " clipped");
        for (const x of [0.2, 0.5, 0.8]) for (const y of [0.2, 0.5, 0.8]) {
          const hit = document.elementFromPoint(box.left + x * box.width, box.top + y * box.height);
          if (!target.contains(hit)) errors.push(target.className + " obscured");
        }
      }
      const focus = el.querySelector(":focus-visible");
      if (focus) {
        const ring = focus.getBoundingClientRect();
        const style = getComputedStyle(focus);
        const pad = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        if (ring.left - pad < panel.left || ring.right + pad > panel.right ||
            ring.top - pad < panel.top || ring.bottom + pad > panel.bottom) errors.push("focus ring clipped");
      }
      return [...new Set(errors)];
    });
    assert.deepEqual(problems, []);
  };
  await page.evaluate(() => window.result().playing());
  await leave.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await page.evaluate(() => window.result().incoming(true));
  await checkFit();
  const cell = game.locator(".ttt-cell").last();
  assert(await cell.evaluate(el => el.matches(":focus-visible")));
  await checkLastPiece(game, ".ttt-cell", 5);
  await page.keyboard.press("ArrowLeft");
  assert(await game.locator(".ttt-cell").nth(7).evaluate(el => el.matches(":focus-visible")));
  await page.keyboard.press("Home");
  await page.keyboard.press("End");
  assert(await cell.evaluate(el => el.matches(":focus-visible")));
  assert.deepEqual((await result(page)).moves, []);
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  assert.deepEqual((await result(page)).moves, ["8"]);
  await page.evaluate(() => window.result().connect());
  // The game switched from a different board. Wait for the new grid and
  // its scroll regions to agree before traversing their native Tab order.
  await checkFit();
  await page.waitForFunction(() => {
    const scores = document.querySelector(".board-scoreboard");
    const board = document.querySelector(".c4-scroll");
    return [scores, board].every(el => {
      const scrolls = el.clientHeight > 0 && el.scrollHeight > el.clientHeight &&
        getComputedStyle(el).overflowY === "auto";
      return el.hasAttribute("data-scroll") === scrolls && (el.tabIndex === 0) === scrolls;
    });
  });
  await leave.focus();
  await page.keyboard.press("Tab");
  // Platform fonts can wrap the names before the first board control.
  // A scrollable scoreboard has its own keyboard stop in that case.
  const scores = game.locator(".board-scoreboard");
  if (await scores.evaluate(el => el === document.activeElement)) {
    assert(await scores.evaluate(el => el.hasAttribute("data-scroll") && el.matches(":focus-visible")));
    await page.keyboard.press("Tab");
  }
  await page.keyboard.press("End");
  await checkFit();
  await checkLastPiece(game, ".c4-slot", 31);
  const centers = await game.evaluate(el => {
    const center = node => {
      const rect = node.getBoundingClientRect();
      return rect.left + rect.width / 2;
    };
    const slots = [...el.querySelectorAll(".c4-slot")].slice(-7);
    return [...el.querySelectorAll(".c4-col-btn")].map((button, index) => center(button) - center(slots[index]));
  });
  assert(centers.every(offset => Math.abs(offset) < 0.5), JSON.stringify(centers));
  const column = game.locator(".c4-col-btn").last();
  assert(await column.evaluate(el => el.matches(":focus-visible")));
  const viewport = game.locator(".c4-scroll");
  if (page.viewportSize().width <= 680 && page.viewportSize().width >= 568) {
    // The stacked layout must leave enough room for full words alongside
    // the board, even where other games already use a side rail.
    assert(await game.locator(".game-title").evaluate(el => el.getBoundingClientRect().height < 30));
    assert(await scores.evaluate(el => el.getBoundingClientRect().width >= 220));
    await page.keyboard.press("Tab");
    assert(await viewport.evaluate(el => el.matches(":focus-visible") && el.hasAttribute("data-scroll")));
    await page.keyboard.press("End");
    await page.waitForFunction(() => {
      const el = document.querySelector(".c4-scroll");
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    });
    assert(await viewport.evaluate(el => {
      const pane = el.getBoundingClientRect();
      return [...el.querySelectorAll(".c4-slot")].slice(-7).every(disc => {
        const box = disc.getBoundingClientRect();
        return box.top >= pane.top && box.bottom <= pane.bottom;
      });
    }));
    await page.keyboard.press("Shift+Tab");
    assert(await column.evaluate(el => el.matches(":focus-visible")));
    // Each column is an independent native Tab stop.
    for (let index = 0; index < 7; index++) await page.keyboard.press("Shift+Tab");
    if (await scores.evaluate(el => el === document.activeElement)) await page.keyboard.press("Shift+Tab");
    assert(await leave.evaluate(el => el.matches(":focus-visible")));
    await checkFit();

    // At 150% the names wrap. They must scroll independently of the
    // turn, the seven column controls and the current board position.
    await page.addStyleTag({content: `
      .game-title { font-size: 27px !important; }
      .game-avatar-icon, .game-turn-info { font-size: 19.5px !important; }
      .game-turn-info::after { font-size: 18px !important; }
      .game-score { font-size: 33px !important; }
    `});
    await game.getByRole("region", { name: "Scroll scores and player names" }).waitFor();
    assert(await scores.evaluate(el => el.clientHeight >= 44), "The enlarged scores need a usable viewport");
    await page.keyboard.press("Tab");
    assert(await scores.evaluate(el => el.matches(":focus-visible")));
    // A prior Tab stop can already have scrolled the names. Begin from
    // the top of the newly measured score area before testing End.
    await page.keyboard.press("Home");
    await page.waitForFunction(() => document.querySelector(".board-scoreboard").scrollTop === 0);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.keyboard.press("End");
    await page.waitForFunction(() => {
      const el = document.querySelector(".board-scoreboard");
      return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    });
    await checkFit();
    await page.keyboard.press("Tab");
    assert(await game.locator(".c4-col-btn").first().evaluate(el => el.matches(":focus-visible")));
    assert(await viewport.evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
    await checkFit();
    if (page.viewportSize().width === 568) {
      // The named panes cease to be keyboard stops on a desktop. Focus
      // must land on a playable control rather than escaping to the body.
      await page.keyboard.press("Shift+Tab");
      assert(await scores.evaluate(el => el.matches(":focus-visible")));
      const turn = game.locator(".game-turn-info");
      assert.match(await turn.evaluate(el => getComputedStyle(el, "::after").content), /Scores.*Board/);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForFunction(() => !document.querySelector(".board-scoreboard[data-scroll]"));
      assert(await game.locator(".c4-col-btn").first().evaluate(el => el.matches(":focus-visible")));
      await page.setViewportSize({ width: 568, height: 320 });
      await page.waitForFunction(() => !!document.querySelector(".c4-scroll[data-scroll]"));
      await page.keyboard.press("End");
      await page.keyboard.press("Tab");
      assert(await viewport.evaluate(el => el.matches(":focus-visible")));
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForFunction(() => !document.querySelector(".c4-scroll[data-scroll]"));
      assert(await column.evaluate(el => el.matches(":focus-visible")));
      await page.setViewportSize({ width: 568, height: 320 });
      await page.waitForFunction(() => !!document.querySelector(".c4-scroll[data-scroll]"));
      await checkFit();
    }
  } else {
    assert.equal(await viewport.getAttribute("tabindex"), null);
  }
  for (const button of await call.locator("button").all()) await button.click({ trial: true });
  const { moves, pressed, retained } = await result(page);
  assert.deepEqual({ moves, pressed, retained }, { moves: ["8"], pressed: [], retained: true });
  if (page.viewportSize().width <= 740 && page.viewportSize().width >= 568) {
    await page.evaluate(() => window.result().finished());
    const back = game.getByRole("button", {name: "Return to Office"});
    await leave.focus();
    for (let step = 0; step < 4; step++) {
      await page.keyboard.press("Tab");
      if (await back.evaluate(el => el.matches(":focus-visible"))) break;
    }
    assert(await back.evaluate(el => el.matches(":focus-visible")));
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert(await back.evaluate(el => {
      const dialog = el.closest(".game-dialog");
      const area = dialog.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const pad = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      return dialog.scrollWidth <= dialog.clientWidth + 1 && box.left - pad >= area.left &&
        box.right + pad <= area.right && box.top - pad >= area.top && box.bottom + pad <= area.bottom &&
        dialog.querySelector(".board-scoreboard").clientHeight >= 44;
    }));
    await back.click({trial: true});
    await page.keyboard.press("Enter");
    assert.equal(await leave.getAttribute("aria-disabled"), "true");
    await page.evaluate(() => window.result().retire());
    assert.equal(await page.locator("dialog:modal").count(), 0);
    assert.deepEqual((await result(page)).moves, ["8", "leave"]);
  }
  return "Both boards fit beside or above the call, last piece and turn visible, independent board scroll and focus return";
}

export async function checkGamePress(page) {
  const leave = page.locator(".game-leave-btn");
  const reject = page.getByRole("button", { name: "Reject", exact: true });
  const neutral = page.locator(".call-choice-status");
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const actions = () => page.evaluate(() => window.result().actions);
  for (const replacement of [false, true]) {
    if (replacement) {
      await page.reload();
      await page.waitForFunction(() => !!window.result);
    }
    await reject.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    assert(await reject.evaluate(el => el.matches(":focus-visible")));
    await page.keyboard.press("Enter");
    assert.deepEqual(await actions(), ["reject"]);
    await page.evaluate(() => window.result().reject());
    await waitForLayout(page);
    await settle();
    assert(await neutral.evaluate(el => el === document.activeElement && el.matches(":focus-visible")));
    const start = await leave.boundingBox();
    assert(start);
    const x = start.x + start.width / 2, y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    if (replacement) await page.evaluate(() => window.result().next());
    await settle();
    assert.deepEqual(await leave.boundingBox(), start);
    assert(await neutral.evaluate(el => el.scrollHeight <= el.clientHeight + 1));
    assert(await leave.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]));
    assert.deepEqual(await actions(), ["reject"]);
    if (replacement) await page.mouse.move(1, 1);
    await page.mouse.up();
    await settle();
    assert.equal(await neutral.count(), 0);
    assert.deepEqual(await actions(), replacement ? ["reject"] : ["reject", "leave"]);
    if (replacement) {
      await reject.click({ trial: true });
      assert.equal(await page.locator(".call-ring").count(), 1);
      assert.deepEqual(await actions(), ["reject"]);
    }
  }
  return "First native Leave at its original position, canceled press and fresh offer";
}

export async function checkWindowWeave(page) {
  const dialog = page.getByRole("dialog", { name: "Window Weave" });
  const buttons = dialog.getByRole("button");
  await waitForLayout(page);
  assert.deepEqual(await dialog.locator("caption").allTextContents(), ["Target", "Our window"]);
  assert.deepEqual(await dialog.locator("td[data-pane] b").allTextContents(), [..."123456789312456789"]);
  assert.deepEqual(await buttons.allTextContents(), [
    "Leave game", "Row 1 left", "Row 1 right", "Row 2 left", "Row 2 right", "Row 3 left", "Row 3 right", "Pass turn",
  ]);
  await buttons.first().focus();
  for (let i = 1; i < 8; i++) {
    await page.keyboard.press("Tab");
    const visible = await buttons.nth(i).evaluate(el => {
      const { left, top, width, height, bottom } = el.getBoundingClientRect();
      const panel = el.closest(".game-dialog");
      const port = panel.getBoundingClientRect();
      const style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      if (document.activeElement !== el || !el.matches(":focus-visible") || style.outlineStyle === "none" ||
          width < 44 || height < 44 || panel.scrollWidth > panel.clientWidth ||
          top - ring < port.top || bottom + ring > port.bottom) return false;
      return [0.15, 0.5, 0.85].every(x => [0.15, 0.5, 0.85].every(y =>
        el.contains(document.elementFromPoint(left + width * x, top + height * y))));
    });
    assert(visible, "Clipped or obscured control " + i);
  }
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  assert.deepEqual(await result(page), { commands: 1, unchanged: true });
  assert.equal(await dialog.getByRole("status").textContent(), "Waiting for the table…");
  assert.equal(await dialog.getByRole("button", { name: "Pass turn" }).isEnabled(), false);
  return "Both numbered windows, full keyboard targets and exactly one explicit action";
}

async function checkLastPiece(dialog, selector, index) {
  const marked = dialog.locator("[data-last-move]");
  assert.equal(await marked.count(), 1);
  assert(await dialog.locator(selector).nth(index).evaluate(el => {
    const ring = getComputedStyle(el, "::before");
    return el.hasAttribute("data-last-move") && ring.borderWidth === "2px" &&
      ring.pointerEvents === "none" && ring.animationName === "none";
  }));
}

async function checkForcedSquare(page, square) {
  for (const colorScheme of ["light", "dark"]) {
    await page.emulateMedia({ forcedColors: "active", colorScheme });
    await waitForLayout(page);
    const png = await square.screenshot({ animations: "disabled" });
    // A computed system color alone cannot tell us whether the browser
    // also repainted the cell behind the inset.
    const contrast = await page.evaluate(async bytes => {
      const image = new Image();
      image.src = "data:image/png;base64," + bytes;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const linear = v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      const brightness = x => {
        const [r, g, b] = context.getImageData(x, image.height / 2, 1, 1).data;
        return 0.05 + 0.2126 * linear(r / 255) + 0.7152 * linear(g / 255) + 0.0722 * linear(b / 255);
      };
      const cell = brightness(10);
      // Sample both system strokes just inside the cell border.
      return Math.max(...[3, 4, 5, 6, 7].map(brightness).map(v => Math.max(cell, v) / Math.min(cell, v)));
    }, png.toString("base64"));
    assert(contrast >= 3, "Last move contrast in forced " + colorScheme + " colors: " + contrast);
  }
}

export async function checkTicTacToe(page) {
  const dialog = page.locator(".game-dialog[open]");
  await dialog.getByRole("button", { name: "Leave game" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await waitForLayout(page);
  const { problems, boxes } = await dialog.evaluate(measureGame, "tic-tac-toe");
  assert(!problems.length, problems.join(", ") + " " + JSON.stringify(boxes));
  await checkLastPiece(dialog, ".ttt-cell", 5);
  assert.equal(await dialog.getByRole("button", { name: "Row 2, column 3: O, Last move" }).count(), 1);
  await checkForcedSquare(page, dialog.locator(".ttt-cell").nth(5));
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  return "End, 9 full squares, 81 hits, last move and forced-color contrast, visible Leave, scores and turn";
}

export async function checkConnectFour(page) {
  const dialog = page.locator(".game-dialog[open]");
  const columns = dialog.locator(".c4-col-btn");
  await dialog.getByRole("button", { name: "Leave game" }).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await waitForLayout(page);
  await checkLastPiece(dialog, ".c4-slot", 31);
  assert.equal(await dialog.locator(".c4-readout td").nth(31).textContent(), "Yellow · Last move");
  assert.equal(await dialog.locator(".c4-readout td").nth(38).textContent(), "Red");
  assert.equal(await columns.nth(3).getAttribute("aria-label"), "Column 4: 2 of 6 filled");
  assert(await columns.last().evaluate(el => el.matches(":focus-visible") && !el.disabled));
  assert.deepEqual(await result(page), { commands: 0, unchanged: true });
  return "Last disc, accessible cell, independent column controls and keyboard focus";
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
