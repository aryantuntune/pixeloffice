import { boundedCallRect, compactCallSpace, fitCallCard, menuCallSpace } from "../call-placement";
import { intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "../office-viewport";
import { visualRect } from "./compact-viewport";
import { fitSelfPreview, roomyHeight } from "./call-preview";
import { fitRinging } from "./call-ringing";
import { stationHintLayout } from "./station-hint";
import "./call-layout.css";
import "./game-foreground.css";

/** A session owns one placement surface. All children keep their media, focus
 * and event handlers when the usable viewport needs a stacked layout. */
export function mountCallLayout(hud: HTMLElement, dock: HTMLElement, inbox: HTMLElement) {
  const surface = document.createElement("div");
  surface.className = "call-surfaces";
  dock.setAttribute("role", "group");
  dock.setAttribute("aria-label", "Call controls");
  dock.tabIndex = -1;
  const scrollCue = document.createElement("span");
  scrollCue.className = "call-inbox-scroll";
  scrollCue.setAttribute("aria-hidden", "true");
  const label = scrollCue.appendChild(document.createElement("span"));
  label.textContent = "Scroll";
  surface.append(dock, inbox, scrollCue);
  // Mount the real call controls once. Opening the foreground must never
  // detach a playing video, replace a button or move a pending invitation.
  const foreground = document.createElement("dialog");
  foreground.className = "game-foreground";
  foreground.setAttribute("role", "none");
  foreground.style.display = "contents";
  foreground.append(surface);
  hud.append(foreground);
  const hint = stationHintLayout(hud);
  let profile: HTMLElement | null = null;
  let position: { left: number; top: number } | undefined;
  let gesture: { id: number; move(event: PointerEvent): void } | undefined;
  let frame = 0;
  let destroyed = false;
  let measuredParts: Element[] = [];
  let scrollHint: "side" | "inline" | undefined;
  const menuSelector = ".hud-status-menu:not([hidden]), .hud-floor-menu:not([hidden])";
  const menuNotice = document.createElement("div");
  menuNotice.className = "call-menu-note";
  menuNotice.setAttribute("role", "status");

  function place(el: HTMLElement, rect: PlayRect, bounds: PlayRect) {
    el.style.setProperty("--panel-x", rect.left - bounds.left + "px");
    el.style.setProperty("--panel-y", rect.top - bounds.top + "px");
  }

  function visible(selector: string) {
    const el = hud.querySelector<HTMLElement>(selector);
    if (!el || el.hidden || el.closest("dialog") || getComputedStyle(el).visibility === "hidden") return;
    const rect = el.getBoundingClientRect();
    return rect.width && rect.height ? rect : undefined;
  }

  function limitTeam(height?: number) {
    const value = height === undefined ? "" : height + "px";
    if (hud.style.getPropertyValue("--call-team-height") !== value) hud.style.setProperty("--call-team-height", value);
  }

  function measure() {
    frame = 0;
    // A menu closes on focusin, before the user's pointer is released.
    // Its call button must stay under the original press through the click.
    if (heldPress && !heldPress.status && !foreground.open) return;
    // The natural layout temporarily expands the retry strip and can clamp
    // its scroll offset. Restore each pane before revealing keyboard focus.
    const recovery = dock.querySelector<HTMLElement>(".call-playbacks");
    const cardTop = profile?.scrollTop, inboxTop = inbox.scrollTop, recoveryTop = recovery?.scrollTop;
    // Measure the invitation itself. An earlier inline hint adds a line
    // and can otherwise keep an already fitting card in overflow.
    inbox.removeAttribute("data-inline-scroll");
    const menu = !foreground.open && !surface.classList.contains("profile-open") &&
      (dock.firstElementChild || inbox.firstElementChild) ? visible(menuSelector) : undefined;
    // A desktop invitation may already fit beside a full video panel.
    // Check both placed footprints before imposing a smaller height.
    const compactMenu = menu && hud.classList.contains("compact-office");
    if (!compactMenu) arrange(recovery);
    if (menu && (compactMenu || touchesMenu(menu))) arrange(recovery, menu);
    else menuNotice.remove();
    if (scrollHint === "inline") inbox.setAttribute("data-inline-scroll", "");
    if (!scrollHint) inbox.removeAttribute("aria-description");
    else if (!inbox.hasAttribute("aria-description")) inbox.setAttribute("aria-description", "Scroll for more call details");
    if (profile && cardTop) profile.scrollTop = cardTop;
    if (inboxTop) inbox.scrollTop = inboxTop;
    fitRinging(dock);
    if (recoveryTop && recovery && dock.contains(recovery)) recovery.scrollTop = recoveryTop;
    revealFocus();
    updateScrollCue();
    fitSelfPreview(dock);
    // Text and controls can resize without resizing the dock. Keep observing
    // the same caption as it moves and the full names while tucked away.
    const parts = Array.from(dock.querySelectorAll(
      ".call-panel:has(.call-ringing-count:not(:empty)) " +
      ":is(.call-panel-header-left, .call-panel-title, .call-pending, .call-ringing-count, .call-controls), " +
      ".call-panel-title > span, .call-panel-header-actions, .call-panel-header > .call-tile-name, " +
      ".call-tiles.is-1on1, .call-tile-self .call-tile-name",
    ));
    // A font change can resize a card inside a pane already at its height cap.
    if (inbox.classList.contains("meeting-inbox")) parts.push(...Array.from(inbox.querySelectorAll(".call-ring")));
    for (const el of measuredParts) if (!parts.includes(el)) observer?.unobserve(el);
    for (const el of parts) if (!measuredParts.includes(el)) observer?.observe(el);
    measuredParts = parts;
    hint.fit(dock, inbox, surface.classList.contains("profile-open"));
  }

  function revealFocus() {
    const target = document.activeElement;
    if (!(target instanceof HTMLElement) || !hud.contains(target) || !target.matches(":focus-visible")) return;
    const pane = surface.contains(target) ? target.closest<HTMLElement>(".profile-card, .call-invitations, .call-playbacks") :
      hud.style.getPropertyValue("--call-team-height") && target.closest<HTMLElement>(".hud-sidebar");
    if (!pane || target === pane) return;
    const view = pane.getBoundingClientRect();
    // In a narrow column the two choices can wrap onto separate lines.
    // Reveal the pair together when there is room for both outlines.
    const row = pane === inbox ? target.closest<HTMLElement>(".call-ring-btns") : null;
    const item = (row && row.offsetHeight + 10 <= pane.clientHeight ? row : target).getBoundingClientRect();
    const header = pane.querySelector<HTMLElement>(".profile-head");
    const top = header && !header.contains(target) && getComputedStyle(header).position === "sticky"
      ? Math.max(view.top, header.getBoundingClientRect().bottom) : view.top;
    // Only scroll the owning pane. Native focus may leave a sliver visible.
    // A wrapped button can end between pixels. Keep a spare pixel for the
    // inbox's four-pixel focus surround when the browser rounds scrollTop.
    const pad = Math.min(pane === inbox ? 5 : 4, (view.bottom - top - item.height) / 2);
    if (pad < 0 || item.top < top + pad) pane.scrollTop += item.top - top - pad;
    else if (item.bottom > view.bottom - pad) pane.scrollTop += item.bottom - view.bottom + pad;
  }

  function updateScrollCue() {
    if (scrollHint !== "side") {
      scrollCue.removeAttribute("data-scroll");
      return;
    }
    const remaining = inbox.scrollHeight - inbox.clientHeight - inbox.scrollTop;
    const direction = inbox.scrollTop <= 0 ? "down" : remaining <= 1 ? "up" : "both";
    if (scrollCue.dataset.scroll !== direction) scrollCue.dataset.scroll = direction;
  }

  function touchesMenu(menu: DOMRect) {
    const clearance = { left: menu.left - 4, top: menu.top - 4, right: menu.right + 4, bottom: menu.bottom + 4 };
    const panels = scrollHint === "side" ? [dock, inbox, scrollCue] : [dock, inbox];
    return panels.some(panel => intersectRect(clearance, panel.getBoundingClientRect()));
  }

  function arrange(recovery: HTMLElement | null, menu?: DOMRect) {
    const active = !!dock.firstElementChild;
    let incoming = !!inbox.querySelector(":scope > :not(.call-choice-status), .call-choice-status:focus-visible");
    const opened = surface.classList.contains("profile-open");
    scrollHint = undefined;
    surface.classList.remove("menu-deferred", "menu-offer-deferred");
    if (foreground.open || !incoming) inbox.classList.remove("meeting-inbox");
    if (foreground.open) {
      // The game owns the viewport. Its reserved rail replaces free dragging
      // and HUD avoidance until the game retires, including during Leave.
      limitTeam();
      cancelGesture();
      surface.classList.remove("with-team", "narrow-strip", "is-obscured", "split-choices",
        "compact-actions", "compact-caption");
      surface.classList.add("is-stacked");
      const view = visualRect();
      foreground.style.setProperty("--game-x", view.left + "px");
      foreground.style.setProperty("--game-y", view.top + "px");
      foreground.style.setProperty("--game-width", rectWidth(view) + "px");
      foreground.style.setProperty("--game-height", rectHeight(view) + "px");
      const tight = rectWidth(view) < 1060 || rectHeight(view) < 560;
      if (tight && dock.contains(document.activeElement) && document.activeElement?.closest(".call-panel-header")) {
        dock.focus({ preventScroll: true });
      }
      surface.classList.toggle("controls-only", tight);
      surface.classList.toggle("playback-strip", tight && !!recovery?.querySelector("button"));
      return;
    }
    if (!active && !incoming && !opened) {
      limitTeam();
      surface.classList.remove("with-team", "controls-only", "narrow-strip", "is-stacked", "is-obscured",
        "split-choices", "playback-strip", "compact-actions", "compact-caption");
      return;
    }
    if (opened && !profile) {
      profile = surface.querySelector(".profile-card");
      if (profile) observer?.observe(profile);
    }

    // The fixed surface uses CSS safe-area insets once. Child coordinates
    // are local to it, while drag preferences use viewport coordinates.
    const view = visualRect();
    const style = surface.style;
    style.setProperty("--call-x", view.left + "px");
    style.setProperty("--call-y", view.top + "px");
    style.setProperty("--call-width", rectWidth(view) + "px");
    style.setProperty("--call-height", rectHeight(view) + "px");
    const walk = opened ? undefined : visible(".walk-pad");
    const hidden = hud.classList.contains("hud-hidden");
    // Hiding the toolbar can leave the room prompt and the eye visible.
    const meeting = (incoming || active) && !opened
      ? visible(".hud-invitation:has(> :not([hidden]))") ?? visible(".hud-interact-prompt:has(.hud-room-meet-link)")
      : undefined;
    const compact = !opened && hud.classList.contains("compact-office") && (!hidden || !!walk || !!meeting);
    const drawer = compact ? visible(".hud-sidebar:not(.collapsed)") : undefined;
    surface.classList.toggle("with-team", !!drawer);
    surface.classList.remove("is-stacked", "controls-only", "playback-strip");
    const bounds = surface.getBoundingClientRect();
    surface.classList.toggle("is-obscured", !bounds.width || !bounds.height);
    if (!bounds.width || !bounds.height) return limitTeam();
    // A caller's profile has an explanation and two separate-call actions.
    // On short screens, keep those choices beside the original invitation.
    surface.classList.toggle("split-choices", opened && incoming && bounds.width >= 590 &&
      (active || !!profile?.querySelector(".profile-incoming:not([hidden])")));

    // Only the rendered limits change, never the user's saved drag or width.
    const firstOffer = (meeting || menu) && inbox.querySelector<HTMLElement>(".call-ring");
    inbox.classList.toggle("meeting-inbox", !!firstOffer);
    // Team can replace a narrow pocket beside the walking notice. Measure
    // the decisions at the new width before deciding whether the row fits.
    if (active && firstOffer && drawer) {
      inbox.style.setProperty("--offer-width", Math.max(0, drawer.left - bounds.left - 4) + "px");
    }
    // Buttons in the same line share a height. If they wrap onto separate
    // lines, reserve a whole button even when the pair needs to scroll.
    // A pending answer replaces its buttons with a waiting message.
    const choices = firstOffer ? Array.from(inbox.querySelectorAll<HTMLElement>(
      ".call-ring-btns > button, .call-ring-btns:not(:has(button))",
    )) : [];
    const choiceHeight = () => Math.max(...choices.map(choice => choice.offsetHeight));
    // A four-pixel outline on each edge is the hard minimum. Spare pixels
    // for rounding must not move a short inbox over the banner.
    const outline = 4;
    const minHeight = choices.length ? choiceHeight() + 2 * outline :
      firstOffer?.offsetHeight ?? (active ? 48 : undefined);
    const ordinaryRoom = compact ? compactCallSpace(bounds, {
      toggle: visible(hidden ? ".hud-toggle-btn" : ".hud-sidebar-toggle"), drawer, chat: visible(".hud-chat"),
      meetingRow: meeting && minHeight ? { rect: meeting, minHeight, warning: visible(".compact-play-warning") } : undefined,
      map: visible(".minimap"), mapButton: visible(".minimap-toggle"), cards: visible("#hud-bl-stack"), walk,
    }, active, incoming) : {
      area: walk ? safePlayRect(bounds, [walk], { width: 320, height: 144 }) ?? bounds : bounds,
      teamHeight: undefined, offerArea: undefined,
    };
    const reserved = menu && [
      menu, visible(".hud-sidebar-toggle"), meeting, visible(".compact-play-warning"),
      visible(".hud-chat"), visible(".minimap"), visible(".minimap-toggle"),
      visible("#hud-bl-stack"), visible(".ms-trigger"), visible(".admin-trigger"), walk,
    ].filter((rect): rect is DOMRect => !!rect);
    const menuRoom = reserved && menuCallSpace(bounds, reserved, active, incoming ? minHeight ?? 52 : 0);
    const deferred = menu && (!menuRoom || menuRoom.deferOffer);
    if (deferred) {
      const message = !menuRoom && active ? "Call active. Close menu for controls." :
        "Incoming call. Close menu to respond.";
      if (menuNotice.textContent !== message) menuNotice.textContent = message;
      const panel = hud.querySelector(menuSelector);
      if (panel && menuNotice.parentNode !== panel) panel.append(menuNotice);
      surface.classList.add(menuRoom ? "menu-offer-deferred" : "menu-deferred");
      if (!menuRoom) return;
      incoming = false;
    } else menuNotice.remove();
    const room = menuRoom ?? ordinaryRoom;
    limitTeam(ordinaryRoom.teamHeight);
    const area = room.area;
    const offerArea = room.offerArea ?? area;
    const limit = Math.max(0, rectHeight(area));
    // A side column for an incoming call still needs the ordinary choice
    // sizes. The narrow safety strip belongs to a constrained media dock.
    const meetingInbox = !!(firstOffer && (menu || (meeting && (!compact || !intersectRect(offerArea, meeting)))));
    // At the scroll limit the normal 14px padding and 1px border remain
    // below the buttons. Reduce padding when that would clip their top edge.
    const fitsAtEnd = !choices.length || rectHeight(offerArea) >= choiceHeight() + outline + 15;
    inbox.classList.toggle("short-choices", meetingInbox && !fitsAtEnd);
    const compactActions = compact && active && !!(menu || (meeting && !intersectRect(area, meeting))) &&
      rectWidth(area) >= 150 && rectWidth(area) < 220;
    const narrow = compact && !compactActions && !meetingInbox && rectWidth(area) < 220;
    surface.classList.toggle("compact-actions", compactActions);
    surface.classList.toggle("compact-caption", compactActions && limit >= 70);
    surface.classList.toggle("narrow-strip", narrow);
    style.setProperty("--call-room-width", rectWidth(area) + "px");
    inbox.style.setProperty("--offer-width", rectWidth(offerArea) + "px");
    dock.style.setProperty("--dock-height", limit + "px");
    inbox.style.setProperty("--inbox-height", Math.max(0, rectHeight(offerArea)) + "px");
    const retries = recovery?.querySelectorAll("button").length ?? 0;
    if ((compact || menu) && active) {
      // On short screens the same mic/camera/Leave controls can sit below
      // a separately scrollable inbox without hiding the Team button.
      const reserve = incoming && !room.offerArea ? inbox.getBoundingClientRect().height + 4 : 0;
      // A second rejection can arrive while the browser still measures
      // the previous row. Reserve at least one complete 54px row, or the
      // list's 120px scroll cap for multiple peers.
      const height = retries > 1 ? 120 : retries ? Math.max(54, recovery!.offsetHeight) : 0;
      const minimum = height ? 192 + height : 136;
      // Preserve a usable picture when the two panes can share the band.
      // Only the rendered height changes, so the saved dock size survives.
      if (meetingInbox && reserve && !drawer && limit - reserve >= minimum) {
        dock.style.setProperty("--dock-height", limit - reserve + "px");
      }
      const picture = menu && dock.querySelector<HTMLElement>(".call-tiles:not(.is-audio)");
      const tooShort = picture && picture.getBoundingClientRect().height < roomyHeight;
      if (drawer || narrow || compactActions || (menu && rectWidth(area) < 320) || limit < minimum || tooShort ||
          (reserve && dock.getBoundingClientRect().height + reserve > limit)) {
        // Focus the group before hiding a header tool. A held activation
        // must never land on the microphone, camera or Leave.
        if (dock.contains(document.activeElement) && document.activeElement?.closest(".call-panel-header")) {
          dock.focus({ preventScroll: true });
        }
        surface.classList.add("controls-only");
        if (menu && limit >= 70) surface.classList.add("compact-caption");
        // Retain a complete incoming choice and the existing safety controls.
        // The smallest docks have room for only one row of actions.
        if (height && (narrow || limit < 56 + height + (incoming ? 52 : 0))) {
          surface.classList.add("playback-strip");
        }
        if (incoming && !room.offerArea) {
          let available = limit - dock.getBoundingClientRect().height - 4;
          // A caption is useful only if the invitation still has room for
          // a whole decision and its focus outline at the rendered width.
          if (menu && choices.length && available < choiceHeight() + 2 * outline &&
              surface.classList.contains("compact-caption")) {
            surface.classList.remove("compact-caption");
            available = limit - dock.getBoundingClientRect().height - 4;
          }
          inbox.style.setProperty("--inbox-height", Math.max(0, available) + "px");
        }
      }
    }
    function stack() {
      const focused = document.activeElement;
      surface.classList.add("is-stacked");
      if (opened && retries) surface.classList.add("playback-strip");
      // The compact strip hides the header tools. Leave keyboard focus on
      // the profile, never on an invisible toggle or a different action.
      if (opened && focused?.closest(".call-panel-header") && dock.contains(focused)) {
        profile?.querySelector<HTMLElement>(".profile-name")?.focus();
      }
    }
    const occupied: PlayRect[] = [];
    const css = getComputedStyle(surface);
    const rtl = css.direction === "rtl";
    const clearance = Math.max(84, (parseFloat(css.getPropertyValue("--office-chat-height")) || 0) + 24);
    if (active) {
      const size = dock.getBoundingClientRect();
      const preferred = {
        left: ordinaryRoom.area.left + (rectWidth(ordinaryRoom.area) - size.width) / 2,
        top: view.bottom - size.height - clearance,
      };
      const target = boundedCallRect(area, size, position ?? preferred);
      if (!target) return stack();
      place(dock, target, bounds);
      occupied.push(target);
    }
    if (incoming) {
      // Reserve an edge for the cue only when content actually overflows.
      // A separate, noninteractive label never covers a name or a button.
      let gutter = 0;
      // The entrance animation translates the ring by 8px. Its transform
      // temporarily extends scrollHeight even when the entire card fits.
      const last = meetingInbox ? inbox.lastElementChild as HTMLElement : null;
      const overflow = last && last.offsetTop + last.offsetHeight > inbox.clientHeight;
      const cue = overflow && inbox.scrollHeight > inbox.clientHeight
        ? scrollCue.getBoundingClientRect() : undefined;
      // Keep a readable instruction in the card if the separate label
      // would take space needed by a choice or its focus ring.
      if (cue) scrollHint = "inline";
      if (cue && cue.height <= inbox.clientHeight && rectWidth(offerArea) >= 160) {
        gutter = Math.ceil(cue.width) + 2;
        inbox.style.setProperty("--offer-width", rectWidth(offerArea) - gutter + "px");
        // Larger system text can wrap even the decision row. The cue must
        // never turn the vertical inbox into a horizontal scroll area.
        if (inbox.scrollWidth > inbox.clientWidth || (choices.length && choiceHeight() + 2 * (outline + 1) > inbox.clientHeight)) {
          gutter = 0;
          inbox.style.setProperty("--offer-width", rectWidth(offerArea) + "px");
        }
      }
      const size = inbox.getBoundingClientRect();
      const footprint = { width: size.width + gutter, height: size.height };
      const top = active ? view.top + 88 : view.bottom - size.height - clearance;
      const target = boundedCallRect(offerArea, footprint, {
        left: offerArea.left + (rectWidth(offerArea) - size.width) / 2,
        top,
      });
      let fit = target && occupied.every(other => !intersectRect(other, target)) ? target :
        fitCallCard(offerArea, footprint, occupied, rtl);
      if (!fit && (compact || menu) && target && occupied.length) {
        const panel = occupied[0];
        const bottom = boundedCallRect(area, dock.getBoundingClientRect(), { left: panel.left, top: area.bottom });
        if (bottom && bottom.top >= area.top + size.height &&
            (!room.offerArea || !intersectRect(bottom, room.offerArea))) {
          place(dock, bottom, bounds);
          fit = boundedCallRect(offerArea, footprint, { left: target.left, top: offerArea.top });
        }
      }
      if (!fit) return stack();
      place(inbox, fit, bounds);
      if (gutter && cue) {
        scrollHint = "side";
        place(scrollCue, {
          left: fit.right - cue.width, top: fit.top + Math.floor((size.height - cue.height) / 2),
          right: fit.right, bottom: fit.bottom,
        }, bounds);
      }
      occupied.push(fit);
    }
    if (opened && profile) {
      const fit = fitCallCard(bounds, profile.getBoundingClientRect(), occupied, rtl);
      if (!fit) return stack();
      place(profile, fit, bounds);
    }
  }

  function schedule() {
    if (!destroyed && !frame) frame = window.requestAnimationFrame(measure);
  }

  function cancelGesture() {
    const id = gesture?.id;
    gesture = undefined;
    if (id !== undefined && dock.hasPointerCapture?.(id)) dock.releasePointerCapture(id);
  }
  const listeners = new AbortController();
  const { signal } = listeners;

  // The last inbox item reserves space beside the game. A pointer press
  // can blur it before the browser delivers the click. Keep that exact
  // status in place until the press settles so the game cannot recenter
  // under the pointer.
  let heldPress: { status?: HTMLElement; release(): void } | undefined;
  foreground.addEventListener("pointerdown", event => {
    if (heldPress || !event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    const status = foreground.open && event.target.closest(".game-dialog")
      ? inbox.querySelector<HTMLElement>(".call-choice-status:only-child") : null;
    const menuPress = !foreground.open && event.target.closest(".call-surfaces button") && visible(menuSelector);
    if (!menuPress && (!status || document.activeElement !== status)) return;
    if (status) {
      // Preserve the visible status height on portrait screens after blur.
      if (status.matches(":focus-visible")) status.setAttribute("data-game-press", "");
      // A fresh offer can change the entire rail's height even when the
      // retiring status stays in place. Keep the incoming pane scrollable.
      surface.style.setProperty("--game-press-height", surface.getBoundingClientRect().height + "px");
    }
    const target = event.target.closest("button, a, input, textarea, select, canvas") ?? event.target;
    const pointerId = event.pointerId;
    const press = new AbortController();
    const end = { capture: true, signal: press.signal };
    let pending: number | undefined;
    let tapTimeout: number | undefined;
    function release() {
      press.abort();
      if (pending !== undefined) window.cancelAnimationFrame(pending);
      if (tapTimeout !== undefined) window.clearTimeout(tapTimeout);
      heldPress = undefined;
      if (status) {
        surface.style.removeProperty("--game-press-height");
        status.removeAttribute("data-game-press");
        if (status !== document.activeElement) status.remove();
      } else schedule();
    }
    function afterClick() {
      if (pending === undefined) pending = window.requestAnimationFrame(release);
    }
    function finishTap(click: MouseEvent) {
      // WebKit can dispatch the compatibility click as a mouse event.
      if (!click.detail || !(click.target instanceof Node) || !target.contains(click.target)) return;
      if ("pointerType" in click && click.pointerType === "touch" &&
          "pointerId" in click && click.pointerId !== pointerId) return;
      afterClick();
    }
    function settle(up: PointerEvent) {
      if (up.pointerId !== pointerId || pending !== undefined || tapTimeout !== undefined) return;
      if (up.type === "pointerup" && up.pointerType === "touch") {
        // A tap can paint and lose implicit capture before its native mouse
        // events arrive. Release on the click, with a bound for a canceled tap.
        window.addEventListener("click", finishTap, end);
        tapTimeout = window.setTimeout(release, 350);
      } else afterClick();
    }
    heldPress = { status: status ?? undefined, release };
    window.addEventListener("pointerup", settle, end);
    window.addEventListener("pointercancel", settle, end);
    window.addEventListener("lostpointercapture", settle, end);
    // Observe window deactivation, not the status element's own blur.
    window.addEventListener("blur", release, { signal: press.signal });
    foreground.addEventListener("close", release, end);
  }, { capture: true, signal });

  surface.addEventListener("focusin", revealFocus, { signal });
  inbox.addEventListener("scroll", updateScrollCue, { signal, passive: true });
  dock.addEventListener("pointerdown", event => {
    const target = event.target;
    if (!(target instanceof Element) || target.closest("button, .call-panel-header-left[tabindex]") || gesture ||
        surface.classList.contains("is-stacked") || event.button !== 0) return;
    const resize = target.closest(".call-resize-handle");
    if (!resize && !target.closest(".call-panel-header")) return;
    event.preventDefault();
    const start = dock.getBoundingClientRect();
    dock.setPointerCapture(event.pointerId);
    gesture = {
      id: event.pointerId,
      move(next) {
        const dx = next.clientX - event.clientX;
        if (resize) {
          const width = Math.max(300, Math.min(920, start.width + dx));
          dock.style.setProperty("--dock-width", width + "px");
        } else {
          position = { left: start.left + dx, top: start.top + next.clientY - event.clientY };
        }
        schedule();
      },
    };
  }, { signal });
  dock.addEventListener("pointermove", event => {
    if (gesture?.id === event.pointerId) gesture.move(event);
  }, { signal });
  dock.addEventListener("lostpointercapture", event => {
    if (gesture?.id === event.pointerId) cancelGesture();
  }, { signal });

  surface.addEventListener("keydown", event => {
    if (event.repeat && event.target instanceof HTMLButtonElement && (event.key === " " || event.key === "Enter")) {
      event.preventDefault();
    }
  }, { signal });
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
  for (const el of [surface, dock, inbox, scrollCue]) observer?.observe(el);
  // Swapping a picture for its fallback can leave the dock exactly the
  // same size. Refit its caption on visibility changes as well as resize.
  const visibility = new MutationObserver(schedule);
  visibility.observe(dock, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
  visibility.observe(foreground, { attributes: true, attributeFilter: ["open"] });
  const menus = hud.querySelectorAll(".hud-status-menu, .hud-floor-menu");
  for (const menu of Array.from(menus)) {
    observer?.observe(menu);
    visibility.observe(menu, { attributes: true, attributeFilter: ["hidden"] });
  }
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", schedule, { signal });
  viewport?.addEventListener("scroll", schedule, { signal });
  window.addEventListener("resize", schedule, { signal });
  return {
    surface, foreground, schedule, cancelGesture,
    retireChoice(status: HTMLElement) {
      if (heldPress?.status !== status) status.remove();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      listeners.abort();
      heldPress?.release();
      cancelGesture();
      if (frame) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      visibility.disconnect();
      menuNotice.remove();
      hint.reset();
      limitTeam();
      foreground.remove();
    },
  };
}
