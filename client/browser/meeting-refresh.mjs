import assert from "node:assert/strict";
import { expect } from "playwright/test";

const settleCall = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));

async function visibleCallControl(control, focused = true) {
  if (focused) await expect(control).toBeFocused();
  else await expect(control).toBeVisible();
  await settleCall(control.page());
  const state = await control.evaluate(el => {
    const b = el.getBoundingClientRect();
    const pane = el.closest(".call-invitations")?.getBoundingClientRect();
    const hits = [0.2, 0.5, 0.8].flatMap(x => [0.2, 0.5, 0.8].map(y => {
      const target = document.elementFromPoint(b.x + b.width * x, b.y + b.height * y);
      return el.contains(target) ? "self" : target?.className ?? "outside";
    }));
    return {
      control: el.className, bounds: [b.top, b.bottom], pane: pane && [pane.top, pane.bottom],
      outlined: el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none",
      inside: !pane || (b.top - 4 >= pane.top && b.bottom + 4 <= pane.bottom), hits,
    };
  });
  assert((!focused || state.outlined) && state.inside && state.hits.every(hit => hit === "self"), JSON.stringify(state));
}

export async function checkRoomCall(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  const link = page.locator(".hud-room-meet-link");
  const inbox = page.locator(".call-invitations");
  const ring = page.locator(".call-ring");
  const offer = async name => {
    await page.evaluate(value => window.roomOffer(value), name);
    await expect(ring).toHaveCount(name === "Morgan" ? 1 : 2);
    await settleCall(page);
  };
  await page.locator(".hud-meeting-dismiss-btn").click();
  await link.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await visibleCallControl(link);
  const original = await link.elementHandle();
  const position = await link.boundingBox();
  await offer("Morgan");
  await visibleCallControl(link);
  await offer("Bailey");
  await visibleCallControl(link);
  assert.deepEqual(await link.boundingBox(), position);
  assert(await original.evaluate(el => el === document.activeElement));

  // The meeting can also arrive after both callers. Its own controls
  // replace the in-room link and must remain usable above the same inbox.
  const banner = page.locator(".hud-invitation");
  const dismiss = banner.locator(".hud-meeting-dismiss-btn");
  for (const kind of ["both", "short"]) {
    await page.evaluate(value => window.showInvitation(value), kind);
    await expect(link).toBeHidden();
    await expect(banner.locator(".hud-meet-link")).toBeVisible({ visible: kind === "both" });
    await dismiss.focus();
    await visibleCallControl(dismiss);
    if (kind === "both") {
      await page.keyboard.press("Shift+Tab");
      await visibleCallControl(banner.locator(".hud-meet-link"));
    }
    await page.keyboard.press("Shift+Tab");
    await visibleCallControl(banner.locator(".hud-meeting-btn"));
  }
  await page.evaluate(() => window.reviewMeeting("Meeting Room A", "restored"));
  await dismiss.focus();
  await visibleCallControl(dismiss);
  // Dismiss reveals the room prompt before the compact HUD has moved it
  // back up. Wait for the HUD's fit, which schedules the call layout.
  const fits = await page.evaluate(() => window.toolbarFits());
  await page.keyboard.press("Enter");
  await expect(banner).toBeHidden();
  await expect(link).toBeVisible();
  await page.waitForFunction(previous => window.toolbarFits() > previous, fits);
  await link.focus();
  await visibleCallControl(link);
  assert.deepEqual(await link.boundingBox(), position);

  const actions = inbox.locator("button");
  await expect(actions).toHaveCount(4);
  await actions.first().focus();
  for (let i = 0; i < 4; i++) {
    if (i) await page.keyboard.press("Tab");
    await visibleCallControl(actions.nth(i));
  }
  await page.keyboard.press("Shift+Tab");
  await visibleCallControl(actions.nth(2));
  await link.focus();
  await visibleCallControl(link);
  await page.evaluate(() => { window.endRoomOffer("Bailey"); window.endRoomOffer("Morgan"); });
  await expect(inbox).toBeHidden();
  await visibleCallControl(link);
  assert.deepEqual(await link.boundingBox(), position);
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "Kept the room link and meeting banner clear, with all four choices reachable by keyboard";
}

export async function checkActiveMeeting(page) {
  const banner = page.locator(".hud-invitation");
  const dismiss = banner.locator(".hud-meeting-dismiss-btn");
  const link = page.locator(".hud-room-meet-link");
  const inbox = page.locator(".call-invitations");
  const dock = page.locator(".call-panel");
  const team = page.locator(".hud-sidebar-toggle");
  const eye = page.locator(".hud-toggle-btn");
  const checkBanner = async () => {
    await visibleCallControl(banner.locator(".hud-meeting-btn"), false);
    await visibleCallControl(banner.locator(".hud-meet-link"), false);
    await visibleCallControl(dismiss, false);
  };
  const checkScroll = async () => {
    await settleCall(page);
    const state = await inbox.evaluate(el => {
      const cue = el.parentElement.querySelector(".call-inbox-scroll");
      const edge = cue.getBoundingClientRect();
      const card = el.getBoundingClientRect();
      return {
        scrolls: el.scrollHeight > el.clientHeight,
        horizontal: el.scrollWidth > el.clientWidth,
        direction: cue.dataset.scroll,
        separate: edge.left >= card.right && edge.top >= card.top && edge.bottom <= card.bottom,
        inline: el.hasAttribute("data-inline-scroll"),
      };
    });
    assert(!state.horizontal, JSON.stringify(state));
    if (state.scrolls) {
      assert(state.inline || (state.separate && state.direction === "down"), JSON.stringify(state));
      await expect(inbox).toHaveAttribute("aria-description", /Scroll/);
    }
  };
  const guests = ["Parker", "Riley", "Alexandra Patel Johnson", "Christopher Lee Martin", "Isabella Maria Navarro",
    "Alex Joseph Martin", "Gabriela Smith", "Mia Francesca Alvarez", "Theodore Hunter Meyer", "Robin Kumar Shah"];
  for (const kind of ["audio", "video"]) {
    if (kind === "video") await page.reload();
    await page.waitForFunction(() => !!window.activeRoomCall);
    await dismiss.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const original = await dismiss.elementHandle();
    await page.evaluate(value => window.activeRoomCall(value), kind);
    await expect(dock).toBeVisible();
    await checkBanner();
    const caption = dock.locator(".call-tiles.is-audio .call-tile-name");
    if (kind === "audio" && await caption.isVisible()) {
      await expect(caption).toHaveText("Robin");
      assert(await caption.evaluate(el => {
        const grid = el.closest(".call-tiles").getBoundingClientRect();
        const name = el.getBoundingClientRect();
        return name.top >= grid.top && name.bottom <= grid.bottom;
      }), "The remote name must be inside the visible voice tile");
    }
    await page.evaluate(names => window.roomOffer("Morgan", names), guests);
    await expect(inbox.locator(".call-btn-switch")).toBeVisible();
    await checkBanner();
    assert(await original.evaluate(el => el === document.activeElement));
    await checkScroll();
    await team.click();
    await checkBanner();
    await checkScroll();
    await team.click();
    await dismiss.focus();
    await page.keyboard.press("Enter");
    await expect(link).toBeVisible();
    await link.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await visibleCallControl(link);
    const anchor = await link.elementHandle();
    const position = await link.boundingBox();
    await eye.click();
    await visibleCallControl(eye, false);
    await visibleCallControl(link, false);
    await checkScroll();
    await eye.click();
    await link.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await visibleCallControl(link);
    const controls = dock.locator(".call-controls button");
    await controls.first().focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    for (let index = 0; index < await controls.count(); index++) {
      if (index) await page.keyboard.press("Tab");
      await visibleCallControl(controls.nth(index));
    }
    const choices = inbox.locator(".call-ring-btns button");
    for (const choice of [choices.first(), choices.last()]) {
      await page.keyboard.press("Tab");
      await visibleCallControl(choice);
    }
    await page.keyboard.press("Shift+Tab");
    await visibleCallControl(choices.first());
    await link.focus();
    await page.evaluate(() => window.endRoomOffer("Morgan"));
    await expect(inbox).toBeHidden();
    await visibleCallControl(link);
    assert(await anchor.evaluate(el => el === document.activeElement));
    assert.deepEqual(await link.boundingBox(), position);
    // Only the explicit synthetic invitation used to establish the call.
    assert.equal(await page.evaluate(() => window.result().actions), 1);
  }
  return "Active voice and video, Team, hidden HUD, scroll direction and the same room link after retirement";
}

export async function checkCallMenus(page) {
  const dock = page.locator(".call-panel");
  const inbox = page.locator(".call-invitations");
  const preview = dock.locator(".call-tiles");
  const { width } = page.viewportSize();
  const guests = ["Parker", "Riley", "Alexandra Patel Johnson", "Christopher Lee Martin", "Isabella Maria Navarro",
    "Alex Joseph Martin", "Gabriela Smith", "Mia Francesca Alvarez", "Theodore Hunter Meyer", "Robin Kumar Shah"];
  await page.waitForFunction(() => !!window.activeRoomCall);
  const open = async trigger => {
    await trigger.focus();
    await page.keyboard.press("Enter");
    await settleCall(page);
    await page.keyboard.press("Tab");
    await settleCall(page);
  };
  const check = async menu => {
    await settleCall(page);
    // Chromium can put a scrollable floor list in the native tab order.
    // Its height depends on the font and on the recovery note below it.
    const listFocused = await menu.evaluate(el => {
      const list = el.firstElementChild;
      return el.classList.contains("hud-floor-menu") && list === document.activeElement &&
        list.scrollHeight > list.clientHeight && list.matches(":focus-visible") &&
        getComputedStyle(list).outlineStyle !== "none";
    });
    if (listFocused) await page.keyboard.press("Tab");
    const actions = menu.locator("button");
    for (let index = 0; index < await actions.count(); index++) {
      if (index) await page.keyboard.press("Tab");
      await visibleCallControl(actions.nth(index));
    }
    const state = await menu.evaluate(el => {
      const rect = el.getBoundingClientRect();
      const panels = [...document.querySelectorAll(".call-panel, .call-invitations, .call-inbox-scroll[data-scroll]")]
        .filter(node => getComputedStyle(node).visibility === "visible");
      const overlap = panels.some(node => {
        const box = node.getBoundingClientRect();
        return box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top;
      });
      return { overlap, hidden: panels.length < 2, note: el.querySelector(".call-menu-note")?.innerText };
    });
    assert(!state.overlap, JSON.stringify(state));
    if (state.hidden) assert.match(state.note, /Close menu/);
    if (await dock.isVisible()) {
      for (const button of await dock.locator(".call-controls button").all()) await visibleCallControl(button, false);
    }
    if (width === 390 && await menu.evaluate(el => el.classList.contains("hud-floor-menu"))) {
      await expect(preview).toBeHidden();
      assert.match(await dock.evaluate(el => getComputedStyle(el, "::before").content), /Call controls/);
    }
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await settleCall(page);
    await expect(dock).toBeVisible();
    await expect(inbox).toBeVisible();
  };
  await open(page.locator(".hud-status-pill"));
  await page.evaluate(() => window.activeRoomCall("video"));
  await page.evaluate(names => window.roomOffer("Morgan", names), guests);
  await check(page.locator(".hud-status-menu"));
  const before = await dock.boundingBox();
  const anchor = await dock.elementHandle();
  const picture = await preview.boundingBox();
  const offer = await inbox.boundingBox();
  if (width === 568) {
    // Keep the caller's heading and both decisions readable at opposite
    // ends of a short pane, including when the menu uses larger text.
    const status = page.locator(".hud-status-menu");
    const larger = await page.addStyleTag({ content: `
      .hud-status-menu .hud-status-item { font-size: 21px !important; line-height: 1.4 !important; }
    ` });
    await open(page.locator(".hud-status-pill"));
    const title = await inbox.locator(".call-ring-title").boundingBox();
    const pane = await inbox.boundingBox();
    assert(title.y >= pane.y && title.y + title.height <= pane.y + pane.height);
    await inbox.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const choices = inbox.locator(".call-ring-btns button");
    await visibleCallControl(choices.first(), false);
    await visibleCallControl(choices.last(), false);
    // The first focus outside the menu dismisses it. The original choices
    // must remain reachable with their focus indicator after the reflow.
    await choices.first().focus();
    await expect(status).toBeHidden();
    await visibleCallControl(choices.first());
    await page.keyboard.press("Tab");
    await visibleCallControl(choices.last());
    await larger.evaluate(el => el.remove());
    await inbox.evaluate(el => { el.scrollTop = 0; });
    await settleCall(page);
  }
  if (width === 1280) {
    // The invitation already fits to the left of the original panel.
    await open(page.locator(".hud-status-pill"));
    assert.deepEqual(await preview.boundingBox(), picture);
    assert.deepEqual(await inbox.boundingBox(), offer);
    await page.keyboard.press("Escape");
    await expect(page.locator(".hud-status-menu")).toBeHidden();
  }
  const enlarged = width === 390 && await page.addStyleTag({ content: `
    .hud-floor-menu :is(.hud-floor-item, .hud-floor-locate, .hud-floor-note) {
      font-size: 21px !important;
      line-height: 1.4 !important;
    }
  ` });
  await open(page.locator(".hud-floor-btn"));
  if (width === 1440) {
    assert.deepEqual(await preview.boundingBox(), picture);
    assert.deepEqual(await inbox.boundingBox(), offer);
  }
  await check(page.locator(".hud-floor-menu"));
  if (enlarged) await enlarged.evaluate(el => el.remove());
  assert(await anchor.evaluate(node => node.isConnected));
  assert.deepEqual(await dock.boundingBox(), before);
  assert.deepEqual(await preview.boundingBox(), picture);
  assert.equal(await page.evaluate(() => window.result().actions), 1);
  // Focusing a call control dismisses the menu before pointerup. The
  // original button must still receive the click at that same position.
  await open(page.locator(".hud-status-pill"));
  const mic = dock.locator(".call-btn-mic");
  const press = await mic.boundingBox();
  const x = press.x + press.width / 2, y = press.y + press.height / 2;
  await mic.evaluate(el => {
    // Observe the native target without changing the media layout.
    el.addEventListener("click", event => {
      event.stopImmediatePropagation();
      el.dataset.pressed = "true";
    }, { capture: true, once: true });
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await settleCall(page);
  assert(await mic.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]));
  await page.mouse.up();
  await expect(mic).toHaveAttribute("data-pressed", "true");
  await expect(page.locator(".hud-status-menu")).toBeHidden();
  await settleCall(page);
  assert.deepEqual(await dock.boundingBox(), before);
  return "Status and Floor focus, separate call controls, close and restore";
}

export async function checkCallOverflow(page) {
  const inbox = page.locator(".call-invitations");
  const cards = inbox.locator(".call-ring");
  const buttons = inbox.locator("button");
  const cue = page.locator(".call-inbox-scroll");
  const banner = page.locator(".hud-invitation");
  const dismiss = banner.locator(".hud-meeting-dismiss-btn");
  const link = page.locator(".hud-room-meet-link");
  const warning = page.locator(".compact-play-warning");
  const team = page.locator(".hud-sidebar-toggle");
  const drawer = page.locator(".hud-sidebar");
  const eye = page.locator(".hud-toggle-btn");
  const compact = await page.locator("#hud-root").evaluate(el => el.classList.contains("compact-office"));
  const names = ["Parker", "Riley", "Alexandra Patel Johnson", "Christopher Lee Martin",
    "Isabella Maria Navarro", "Alex Joseph Gonzales", "Sofia Martinez Rivera", "Mia Francesca Alvarez",
    "Theodore Hunter Meyer", "Robin Kumar Shah"];

  async function checkInbox() {
    await settleCall(page);
    const state = await inbox.evaluate(el => ({
      scrolls: el.scrollHeight > el.clientHeight, horizontal: el.scrollWidth > el.clientWidth,
      first: el.querySelector(".call-invite-count")?.textContent,
      width: el.clientWidth,
    }));
    assert(!state.horizontal, JSON.stringify(state));
    if (state.scrolls) {
      await expect(cue).toBeVisible();
      await expect(cue).toHaveAttribute("data-scroll", "down");
      await expect(inbox).toHaveAttribute("aria-description", /Scroll/);
    } else await expect(cue).toBeHidden();
    if (await warning.isVisible()) {
      assert(await warning.evaluate(el => {
        const b = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      }), "The walking notice must stay clear");
    }
    return state;
  }

  await dismiss.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  if (page.viewportSize().width === 740) {
    // Force the inline fallback, then restore a slot that fits the card
    // alone but has no room for the extra instruction.
    const view = page.viewportSize();
    const tallCue = await page.addStyleTag({ content: ".call-inbox-scroll { min-height: 220px }" });
    await page.evaluate(() => window.roomOffer("Morgan", ["Parker", "Riley"]));
    await expect(cards).toHaveCount(1);
    await settleCall(page);
    const spare = await inbox.evaluate(el => parseFloat(el.style.getPropertyValue("--inbox-height")) - el.clientHeight);
    const fitting = { ...view, height: view.height - spare + 2 };
    await page.setViewportSize({ ...view, height: fitting.height - 6 });
    await expect(inbox).toHaveAttribute("data-inline-scroll", "");
    await expect(inbox).toHaveAttribute("aria-description", /Scroll/);
    await expect(cue).toBeHidden();
    await page.setViewportSize(fitting);
    await expect(inbox).not.toHaveAttribute("data-inline-scroll", "");
    await expect(inbox).not.toHaveAttribute("aria-description", /Scroll/);
    await expect(cue).toBeHidden();
    assert(await inbox.evaluate(el => el.scrollHeight === el.clientHeight));
    await visibleCallControl(dismiss);
    await page.evaluate(() => window.endRoomOffer("Morgan"));
    await expect(inbox).toBeHidden();
    await tallCue.evaluate(el => el.remove());
    await page.setViewportSize(view);
    await settleCall(page);

    // With Team open, a one-pixel height miss must not expand the inbox
    // up over the meeting. Use the measured choice and real chat edges.
    await team.click();
    await expect(drawer).toBeFocused();
    await page.evaluate(guests => window.roomOffer("Morgan", guests), names);
    await expect(cards).toHaveCount(1);
    await settleCall(page);
    const { height, needed } = await inbox.evaluate(el => {
      const row = document.querySelector(".hud-invitation").getBoundingClientRect();
      const chat = document.querySelector(".hud-chat").getBoundingClientRect();
      const needed = Math.max(...Array.from(el.querySelectorAll("button"), b => b.offsetHeight)) + 10;
      return { needed, height: innerHeight - (Math.floor(chat.top - 4) - Math.ceil(row.bottom + 4)) + needed };
    });
    for (const h of [height, height - 1, height]) {
      await page.setViewportSize({ ...view, height: h });
      await expect.poll(() => inbox.evaluate(el => el.clientHeight)).toBe(needed + h - height);
      await expect(drawer).toBeFocused();
      await expect(inbox).toHaveAttribute("data-inline-scroll", "");
      for (const control of [banner.locator(".hud-meeting-btn"), banner.locator(".hud-meet-link"), dismiss]) {
        await visibleCallControl(control, false);
      }
      await inbox.evaluate(el => { el.scrollTop = el.scrollHeight; });
      for (const button of await buttons.all()) await visibleCallControl(button, false);
      await inbox.evaluate(el => { el.scrollTop = 0; });
    }
    await page.setViewportSize({ ...view, height: height - 1 });
    await buttons.first().focus();
    await page.keyboard.press("Tab");
    await expect(drawer).toBeHidden();
    await visibleCallControl(buttons.last());
    await visibleCallControl(dismiss, false);
    await dismiss.focus();
    await inbox.evaluate(el => { el.scrollTop = 0; });
    await settleCall(page);
    await page.evaluate(() => window.endRoomOffer("Morgan"));
    await expect(inbox).toBeHidden();
    await page.setViewportSize(view);
    await dismiss.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
  }
  await page.evaluate(guests => window.roomOffer("Morgan", guests), names);
  await expect(cards).toHaveCount(1);
  await visibleCallControl(dismiss);
  const single = await checkInbox();
  assert.equal(single.first, "");
  if (page.viewportSize().height <= 390) assert(single.scrolls);

  if (page.viewportSize().width === 568) {
    // Font changes can leave the pane at its height cap. Check the rendered
    // words as well as scrollWidth, since a label can spill into the gap.
    const enlarged = await page.addStyleTag({ content: `
      .call-invitations .call-btn, .call-invitations .call-ring-sub { font-size: 26px !important }
      .call-inbox-scroll { font-size: 24px !important }
    ` });
    await expect.poll(() => cue.evaluate(el => el.offsetHeight)).toBeGreaterThan(100);
    await checkInbox();
    await buttons.first().focus();
    for (const [key, index] of [["Tab", 1], ["Shift+Tab", 0]]) {
      await page.keyboard.press(key);
      await visibleCallControl(buttons.nth(index));
      const fits = await buttons.evaluateAll(choices => choices.every(button => {
        const pane = button.closest(".call-invitations").getBoundingClientRect();
        const box = button.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(button);
        return box.top >= pane.top + 4 && box.bottom <= pane.bottom - 4 &&
          box.left >= pane.left + 4 && box.right <= pane.right - 4 &&
          [...text.getClientRects()].every(line => line.left >= box.left && line.right <= box.right);
      }));
      assert(fits, "Both enlarged choices and their outlines must fit in the final column");
    }
    await enlarged.evaluate(el => el.remove());
    await dismiss.focus();
    await inbox.evaluate(el => { el.scrollTop = 0; });
    await checkInbox();
  }

  for (const [index, caller] of ["Bailey", "Reese", "Jo"].entries()) {
    await page.evaluate(name => window.roomOffer(name), caller);
    await expect(cards).toHaveCount(index + 2);
    await visibleCallControl(dismiss);
    const state = await checkInbox();
    if (state.scrolls) await expect(cards.first().locator(".call-invite-count")).toBeVisible();
    assert.equal(state.first, "1 of " + (index + 2) + " invitations");
  }
  for (const control of [banner.locator(".hud-meet-link"), banner.locator(".hud-meeting-btn")]) {
    await page.keyboard.press("Shift+Tab");
    await visibleCallControl(control);
  }
  if (compact) {
    // Opening Team keeps its own focus. Inspect the meeting controls without
    // moving focus out of the drawer, which would close it by design.
    await team.click();
    await expect(drawer).toBeFocused();
    await expect(inbox).toHaveClass(/meeting-inbox/);
    await settleCall(page);
    const position = await drawer.evaluate(el => {
      el.scrollTop = 80;
      return [el.scrollTop, el.scrollHeight, el.clientHeight];
    });
    for (const control of [team, banner.locator(".hud-meeting-btn"), banner.locator(".hud-meet-link"), dismiss]) {
      await visibleCallControl(control, false);
    }
    await inbox.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(cue).toHaveAttribute("data-scroll", "up");
    await expect(drawer).toBeFocused();
    assert.deepEqual(await drawer.evaluate(el => [el.scrollTop, el.scrollHeight, el.clientHeight]), position);
    await team.click();
    await expect(drawer).toBeHidden();
    await visibleCallControl(dismiss, false);
  }
  await dismiss.focus();
  const fits = await page.evaluate(() => window.toolbarFits());
  await page.keyboard.press("Enter");
  await expect(link).toBeVisible();
  await page.waitForFunction(previous => window.toolbarFits() > previous, fits);
  await link.focus();
  await visibleCallControl(link);
  const position = await link.boundingBox();

  if (compact) {
    // The room prompt survives hiding the toolbar. The eye and the link
    // must both work while an invitation is still waiting for a decision.
    await eye.click();
    await expect(eye).toHaveAccessibleName("Show HUD");
    await expect(inbox).toHaveClass(/meeting-inbox/);
    await visibleCallControl(eye, false);
    await visibleCallControl(link, false);
    await eye.click();
    await expect(eye).toHaveAccessibleName("Hide HUD");
    await link.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await visibleCallControl(link);
    assert.deepEqual(await link.boundingBox(), position);
  }

  // Four offers exceed the inbox cap even on a large desktop.
  await inbox.evaluate(el => { el.scrollTop = (el.scrollHeight - el.clientHeight) / 2; });
  await expect(cue).toHaveAttribute("data-scroll", "both");
  await inbox.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(cue).toHaveAttribute("data-scroll", "up");
  await inbox.evaluate(el => { el.scrollTop = 0; });
  await expect(cue).toHaveAttribute("data-scroll", "down");
  await expect(buttons).toHaveCount(8);
  await buttons.first().focus();
  for (let i = 1; i < 8; i++) {
    await page.keyboard.press("Tab");
    await visibleCallControl(buttons.nth(i));
  }
  for (let i = 6; i >= 0; i--) {
    await page.keyboard.press("Shift+Tab");
    await visibleCallControl(buttons.nth(i));
  }
  await link.focus();
  await page.evaluate(() => {
    for (const name of ["Jo", "Reese", "Bailey", "Morgan"]) window.endRoomOffer(name);
  });
  await expect(inbox).toBeHidden();
  await expect(cue).toBeHidden();
  await visibleCallControl(link);
  assert.deepEqual(await link.boundingBox(), position);
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "One to four offers, scroll directions, Team and hidden HUD clearance, and all choice outlines";
}

export async function checkDismissPress(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  const join = page.locator(".hud-meeting-btn");
  const dismiss = page.locator(".hud-meeting-dismiss-btn");
  const restore = page.locator(".hud-meeting-reopen");
  const team = page.locator(".hud-sidebar-toggle");
  const show = id => page.evaluate(value => window.reviewMeeting("Studio", value), id);
  for (const change of ["replace", "clear", "keyboard", "edit", "redraw", "expire"]) {
    await show("current");
    await expect(dismiss).toBeVisible();
    const original = await dismiss.elementHandle();
    const keyboard = change === "keyboard";
    if (keyboard) {
      await dismiss.focus();
      await page.keyboard.down("Space");
    } else {
      await dismiss.hover();
      await page.mouse.down();
    }
    const continued = change === "edit" || change === "redraw";
    try {
      if (change === "clear" || change === "expire") await page.evaluate(() => window.showInvitation("none"));
      if (change === "edit") await page.evaluate(() => window.editMeeting(1, "https://example.invalid/next"));
      else if (change === "redraw") await page.evaluate(() => window.showStatus("AVAILABLE", "REMOTE"));
      else if (change !== "expire") await show("another");
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
      assert.equal(await original.evaluate(el => el.isConnected), continued, change);
      if (change !== "expire") {
        await expect(dismiss).toBeVisible();
        await expect(join).toBeVisible();
        const box = await dismiss.boundingBox();
        assert(box && box.width >= 34 && box.height >= 34);
        const x = box.x + box.width / 2, y = box.y + box.height / 2;
        assert(await dismiss.evaluate((el, point) => el.contains(document.elementFromPoint(...point)), [x, y]));
        if (continued) await page.mouse.move(x, y);
      }
    } finally {
      if (keyboard) await page.keyboard.up("Space");
      else await page.mouse.up();
    }
    if (change === "expire") {
      await expect(join).toBeHidden();
      await expect(restore).toBeHidden();
      continue;
    }
    if (!continued) {
      await expect(join).toBeVisible();
      await expect(restore).toBeHidden();
      await original.evaluate(el => el.click());
      await expect(join).toBeVisible();
      await dismiss.click();
    }
    await expect(join).toBeHidden();
    if (await team.getAttribute("aria-expanded") !== "true") await team.click();
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(join).toBeVisible();
    await expect(restore).toBeHidden();
  }
  assert.equal(await page.evaluate(() => window.result().actions), 0);
  return "Held Dismiss across replacement, clear, Space, display edit, office redraw and expiry";
}

// An edit is not a new invitation. Keep the room control but retire an old
// external destination, including a press that spans the DOM replacement.
export async function checkMeetingRefresh(page) {
  const warning = page.getByRole("button", { name: "Dismiss warning" });
  if (await warning.isVisible()) await warning.click();
  await page.evaluate(() => {
    window.reviewMeeting();
    window.openedLinks = 0;
    document.addEventListener("click", event => {
      if (event.target.closest(".hud-meet-link")) {
        event.preventDefault();
        window.openedLinks++;
      }
    }, true);
  });
  const join = page.locator(".hud-meeting-btn");
  const card = page.locator(".meeting-card");
  const link = page.locator(".hud-meet-link");
  const initial = await join.elementHandle();
  const first = await link.elementHandle();
  await join.focus();
  await page.evaluate(() => window.editMeeting(1, "https://example.invalid/first"));
  await expect(join).toContainText("Review 1");
  await expect(card).toContainText("On your calendar");
  await expect(card).not.toContainText("Invitees");
  assert(await initial.evaluate(node => node.isConnected && document.activeElement === node));
  assert(await first.evaluate(node => node.isConnected));

  await link.focus();
  await link.hover();
  await page.mouse.down();
  try {
    await page.evaluate(() => window.editMeeting(2, "https://example.invalid/next"));
    assert(await first.evaluate(node => !node.isConnected && !node.hasAttribute("href")));
    await expect(page.locator(".hud-status-pill")).toBeFocused();
    await expect(link).toHaveAttribute("href", "https://example.invalid/next");
  } finally {
    await page.mouse.up();
  }
  const replacement = await link.elementHandle();
  await link.focus();
  await page.evaluate(() => {
    window.editMeeting(3);
    window.editMeeting(2, "https://example.invalid/next");
  });
  await expect(link).toBeHidden();
  assert(await replacement.evaluate(node => !node.isConnected && !node.hasAttribute("href")));
  await expect(page.locator(".hud-status-pill")).toBeFocused();
  await expect(join).toContainText("Review 3");
  await page.locator(".hud-meeting-dismiss-btn").click();
  await page.evaluate(() => window.editMeeting(4, "https://example.invalid/final"));
  await expect(join).toBeHidden();
  await expect(link).toBeHidden();
  await expect(card).toContainText("Review 4");
  // A different offer can reuse the calendar ID. Dismissal only follows
  // the original offer, and restoring its actions must never trigger one.
  const team = page.locator(".hud-sidebar-toggle");
  const restore = page.locator(".hud-meeting-reopen");
  const dismiss = page.locator(".hud-meeting-dismiss-btn");
  const open = await team.getAttribute("aria-expanded") === "true";
  await page.evaluate(() => window.reviewMeeting("", "calendar"));
  await expect(link).toBeVisible();
  await link.focus();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(link).toBeHidden();
  await expect(open ? restore : team).toBeFocused();
  await expect(team).toHaveAttribute("aria-expanded", String(open));
  if (!open) await page.keyboard.press("Enter");
  await expect(restore).toBeVisible();
  await restore.focus();
  await page.keyboard.press("Space");
  await expect(link).toBeFocused();
  await expect(team).toHaveAttribute("aria-expanded", String(open));

  await dismiss.focus();
  await page.keyboard.press("Space");
  await expect(link).toBeHidden();
  await page.evaluate(() => window.reviewMeeting("Studio", "assigned"));
  await expect(join).toBeVisible();
  await expect(link).toBeVisible();
  await expect(restore).toBeHidden();
  assert.deepEqual(await page.evaluate(() => [window.result().actions, window.openedLinks]), [0, 0]);
  return "current card, stable Join, held link retired, stale edit ignored, dismissal retained, " +
    "calendar recovery, fresh offer with reused ID, no actions";
}
