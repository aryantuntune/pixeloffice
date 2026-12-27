// Attendance HUD widget: shows live greytHR status and records explicit
// check-in / check-out. Presentation only — it POSTs the user's click and
// renders the server's response. Self-hides when the HR integration is absent.

import type { AttendanceStatus } from "@pixeloffice/shared";
import { AttendanceSession, type AttendanceOptions, type Mark } from "../hr/attendance-session";
import { attendanceTimes } from "../hr/attendance-times";
import { revealFocusedControl } from "./control-visibility";

export interface MountAttendanceOptions extends AttendanceOptions {
  pollMs?: number;
  onOpenChange(open: boolean): void;
}

const STATUS_LABEL: Record<AttendanceStatus, string> = {
  NOT_CHECKED_IN: "Not checked in",
  CHECKED_IN: "Checked in",
  CHECKED_OUT: "Checked out",
};

const STATUS_COLOR: Record<AttendanceStatus, string> = {
  NOT_CHECKED_IN: "#9aa3ad",
  CHECKED_IN: "#3ecf6e",
  CHECKED_OUT: "#e8a13c",
};

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

/** Format an epoch ms as a local clock time, e.g. "9:45 AM". */
function formatTime(epochMs: number): string {
  try {
    return TIME_FORMAT.format(new Date(epochMs));
  } catch {
    return new Date(epochMs).toLocaleTimeString();
  }
}

/** Format a duration, e.g. "1h 23m 45s". */
function formatDuration(ms: number, withSeconds: boolean): string {
  if (!withSeconds && ms > 0 && ms < 60_000) return "<1m";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(`${h}h`);
  parts.push(`${m}m`);
  if (withSeconds) parts.push(`${s}s`);
  return parts.join(" ");
}

/** Visible terms keep the clocks distinct even when their colors coincide. */
function timeRow(className: string) {
  const row = document.createElement("div");
  row.className = className;
  row.hidden = true;
  const term = document.createElement("dt");
  const value = document.createElement("dd");
  row.append(term, value);
  return {
    row,
    show(label: string, text?: string) {
      row.hidden = text === undefined;
      const name = text === undefined ? "" : label + " ";
      if (term.textContent !== name) term.textContent = name;
      value.textContent = text ?? "";
    },
  };
}

export interface AttendanceWidgetHandle {
  /** Re-query the server status. */
  refresh(): Promise<void>;
  /** Reset the checkout click-confirmation locally, never an attendance action. */
  clearConfirmation(): void;
  /** Remove the widget from the DOM. */
  destroy(): void;
}

export function mountAttendance(
  container: HTMLElement,
  opts: MountAttendanceOptions,
): AttendanceWidgetHandle {
  if (opts.offered === false) return { refresh: async () => {}, clearConfirmation() {}, destroy() {} };
  const session = new AttendanceSession(opts, render);
  const pollMs = opts.pollMs ?? 20000;

  // Remove any widget/overlay left by a prior mount (HMR / reconnect) so modals
  // and overlays never stack.
  container
    .querySelectorAll(".attendance-widget, .attendance-modal-overlay")
    .forEach((el) => el.remove());

  const root = document.createElement("div");
  root.className = "hud-panel attendance-widget";
  root.hidden = true;

  const title = document.createElement("div");
  title.className = "hud-panel-title";
  title.textContent = "Attendance";

  const portalLink = document.createElement("a");
  portalLink.className = "attendance-portal-link";
  portalLink.textContent = "Open greytHR ↗";
  portalLink.target = "_blank";
  portalLink.rel = "noopener noreferrer";
  portalLink.hidden = true;

  const header = document.createElement("div");
  header.className = "attendance-header";
  header.append(title, portalLink);

  const statusRow = document.createElement("div");
  statusRow.className = "attendance-status";

  const dot = document.createElement("span");
  dot.className = "attendance-dot";

  const statusText = document.createElement("span");
  statusText.className = "attendance-status-text";

  statusRow.append(dot, statusText);

  const times = document.createElement("dl");
  times.className = "attendance-times";
  const checkInTime = timeRow("attendance-time attendance-time-in");
  const checkOutTime = timeRow("attendance-time attendance-time-out");
  const elapsed = timeRow("attendance-elapsed");
  elapsed.row.setAttribute("aria-live", "off");
  times.append(checkInTime.row, checkOutTime.row, elapsed.row);

  const actions = document.createElement("div");
  actions.className = "attendance-actions";

  const checkInBtn = document.createElement("button");
  checkInBtn.type = "button";
  checkInBtn.className = "attendance-btn attendance-check-in";
  checkInBtn.textContent = "Check in";

  const checkOutBtn = document.createElement("button");
  checkOutBtn.type = "button";
  checkOutBtn.className = "attendance-btn attendance-check-out";
  checkOutBtn.textContent = "Check out";

  const checkStatus = document.createElement("button");
  checkStatus.type = "button";
  checkStatus.className = "attendance-btn attendance-refresh";
  checkStatus.textContent = "Check status";
  actions.append(checkInBtn, checkOutBtn, checkStatus);

  const feedback = document.createElement("div");
  feedback.className = "attendance-feedback";
  feedback.setAttribute("aria-live", "polite");

  // Proactive reconnect banner: shown when the status poll detects that the
  // greytHR session has expired, so the user reconnects in one click BEFORE
  // ever clicking a dead check-in/out. Hidden while connected.
  const reconnectBanner = document.createElement("div");
  reconnectBanner.className = "attendance-reconnect-banner";
  reconnectBanner.hidden = true;

  const reconnectBannerText = document.createElement("span");
  reconnectBannerText.className = "attendance-reconnect-banner-text";
  reconnectBannerText.textContent = "greytHR session expired.";

  const reconnectBannerBtn = document.createElement("button");
  reconnectBannerBtn.type = "button";
  reconnectBannerBtn.className = "attendance-reconnect-banner-btn";
  reconnectBannerBtn.textContent = "Reconnect";

  reconnectBanner.append(reconnectBannerText, reconnectBannerBtn);

  root.append(header, statusRow, times, reconnectBanner, actions, feedback);
  container.appendChild(root);

  // Location modal (opened on check-in when greytHR offers a choice).
  const overlay = document.createElement("dialog");
  overlay.className = "attendance-modal-overlay";
  overlay.setAttribute("aria-label", "Select work location");
  overlay.oncancel = event => { event.preventDefault(); closeModal(); };

  const modal = document.createElement("div");
  modal.className = "attendance-modal";

  const modalTitle = document.createElement("div");
  modalTitle.className = "attendance-modal-title";
  modalTitle.textContent = "Where are you working?";

  const modalList = document.createElement("div");
  modalList.className = "attendance-modal-list";

  const modalCancel = document.createElement("button");
  modalCancel.type = "button";
  modalCancel.className = "attendance-modal-cancel";
  modalCancel.textContent = "Cancel";

  modal.append(modalTitle, modalList, modalCancel);
  overlay.appendChild(modal);
  container.appendChild(overlay);

  // Reconnect modal (opened when greytHR's session has expired). Lets the user
  // re-enter ONLY their greytHR password and stay in the office — no logout.
  const reconnectOverlay = document.createElement("dialog");
  reconnectOverlay.className = "attendance-modal-overlay attendance-reconnect-overlay";
  reconnectOverlay.setAttribute("aria-label", "Reconnect greytHR");
  reconnectOverlay.oncancel = event => { event.preventDefault(); closeReconnect(); };

  const reconnectModal = document.createElement("div");
  reconnectModal.className = "attendance-modal attendance-reconnect-modal";

  const reconnectTitle = document.createElement("div");
  reconnectTitle.className = "attendance-modal-title";
  reconnectTitle.textContent = "Reconnect greytHR";

  const reconnectDesc = document.createElement("div");
  reconnectDesc.className = "attendance-reconnect-desc";
  reconnectDesc.textContent =
    "Reconnect to check your current status. Choose Check in or Check out separately when you’re ready.";

  const reconnectForm = document.createElement("form");
  reconnectForm.method = "post";
  reconnectForm.className = "attendance-reconnect-form";

  const reconnectInput = document.createElement("input");
  reconnectInput.type = "password";
  reconnectInput.className = "attendance-reconnect-input";
  reconnectInput.placeholder = "greytHR password";
  reconnectInput.autocomplete = "current-password";
  reconnectInput.setAttribute("aria-label", "greytHR password");

  const reconnectError = document.createElement("div");
  reconnectError.className = "attendance-reconnect-error";
  reconnectError.setAttribute("aria-live", "polite");

  const reconnectButtons = document.createElement("div");
  reconnectButtons.className = "attendance-reconnect-buttons";

  const reconnectSubmit = document.createElement("button");
  reconnectSubmit.type = "submit";
  reconnectSubmit.className = "attendance-btn attendance-reconnect-submit";
  reconnectSubmit.textContent = "Reconnect";

  const reconnectCancel = document.createElement("button");
  reconnectCancel.type = "button";
  reconnectCancel.className = "attendance-modal-cancel attendance-reconnect-cancel";
  reconnectCancel.textContent = "Cancel";

  reconnectButtons.append(reconnectSubmit, reconnectCancel);
  reconnectForm.append(reconnectInput, reconnectError, reconnectButtons);
  reconnectModal.append(reconnectTitle, reconnectDesc, reconnectForm);
  reconnectOverlay.appendChild(reconnectModal);
  container.appendChild(reconnectOverlay);

  let destroyed = false;
  let lockHeld = false;
  const active = () => !destroyed && opts.isCurrent();
  function syncInputLock() {
    if (!active()) return;
    const open = overlay.open || reconnectOverlay.open;
    if (lockHeld === open) return;
    lockHeld = open;
    opts.onOpenChange(open);
  }
  let feedbackTimer: number | undefined;
  // Enter can repeat after focus moves. Space activates on release, which
  // must still belong to the original button and confirmation window.
  let spaceOwner: HTMLButtonElement | undefined;
  function requireFreshPress(button: HTMLButtonElement) {
    button.addEventListener("keydown", e => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (e.repeat) e.preventDefault();
      else if (e.key === " " && !e.defaultPrevented) spaceOwner = button;
    });
    button.addEventListener("keyup", e => {
      if (e.key !== " ") return;
      if (spaceOwner !== button || (button === checkOutBtn && confirmationExpired())) e.preventDefault();
      spaceOwner = undefined;
    });
    button.addEventListener("blur", () => {
      if (spaceOwner === button) spaceOwner = undefined;
    });
  }
  requireFreshPress(checkInBtn);
  requireFreshPress(checkOutBtn);
  requireFreshPress(modalCancel);

  // The timer updates the label. Check the deadline independently in case
  // a busy event loop delays that update beyond the confirmation window.
  const confirmMs = 4000;
  let checkoutUntil = 0;
  let armTimer: number | undefined;
  const confirmationExpired = () => checkoutUntil > 0 && performance.now() >= checkoutUntil;
  let elapsedTimer: number | undefined;
  let pollTimer: number | undefined;

  function stopTicker(): void {
    if (elapsedTimer !== undefined) {
      window.clearInterval(elapsedTimer);
      elapsedTimer = undefined;
    }
  }

  /** A new time row can push an action below the short Tools scrollport.
   * Only protect a control that was already focused and fully in view. */
  function retainVisibleAction() {
    const focused = document.activeElement;
    if (!focused || !actions.contains(focused)) return;
    const body = root.closest<HTMLElement>(".office-tools-body");
    const tools = body?.closest<HTMLDialogElement>("dialog.office-tools[open]");
    if (!body || !tools) return;
    const action = focused.getBoundingClientRect(), visible = body.getBoundingClientRect();
    if (action.top < visible.top || action.bottom > visible.bottom) return;
    const height = times.offsetHeight;
    return () => {
      if (document.activeElement === focused && times.offsetHeight > height) {
        revealFocusedControl(tools, undefined, body);
      }
    };
  }

  function renderTiming({ checkIn, checkOut, ticking, spanMs }: ReturnType<typeof attendanceTimes>, tick = false): void {
    const restore = retainVisibleAction();
    if (!tick) renderTimes(checkIn, checkOut);
    elapsed.show(ticking ? "Since recorded check-in" : "Recorded span",
      spanMs === undefined ? undefined : formatDuration(spanMs, ticking));
    restore?.();
    if (!ticking) return stopTicker();
    elapsedTimer ??= window.setInterval(() => {
      if (active()) renderTiming(attendanceTimes(session.current, Date.now()), true);
    }, 1000);
  }

  function render(): void {
    if (!active()) return;
    if (session.unavailableForSession) { destroy(); return; }
    const data = session.current;
    const current = data?.status;
    root.hidden = session.status === "hidden";
    const label = current ? STATUS_LABEL[current] :
      session.needsReview ? "Attendance unconfirmed" : "Status unavailable";
    statusText.textContent = data?.workLocation ? label + " · " + data.workLocation : label;
    dot.style.background = current ? STATUS_COLOR[current] : STATUS_COLOR.NOT_CHECKED_IN;
    checkInBtn.hidden = checkOutBtn.hidden = session.status !== "ready";
    checkInBtn.disabled = !session.canMark("check-in");
    checkOutBtn.disabled = !session.canMark("check-out");
    checkStatus.hidden = session.status !== "unknown";
    checkStatus.disabled = session.busy;
    checkStatus.textContent = session.busy ? "Checking…" : "Check status";
    reconnectBanner.hidden = session.status !== "expired";
    reconnectBannerBtn.disabled = session.busy;
    reconnectInput.disabled = reconnectSubmit.disabled = session.reconnecting;
    if (data?.portalUrl && /^https?:\/\//i.test(data.portalUrl)) {
      portalLink.href = data.portalUrl;
      portalLink.hidden = false;
    } else {
      portalLink.removeAttribute("href");
      portalLink.hidden = true;
    }
    renderTiming(attendanceTimes(data, Date.now()));
    // Check-out is a two-step confirm to prevent misclicks: the first click arms
    // it ("Confirm check out"), the second commits. Only meaningful while checked
    // in; disarm whenever the button can't act.
    if (checkOutBtn.disabled && checkoutUntil) {
      spaceOwner = undefined;
      checkoutUntil = 0;
      if (armTimer !== undefined) {
        window.clearTimeout(armTimer);
        armTimer = undefined;
      }
    }
    checkOutBtn.textContent = checkoutUntil ? "Confirm check out" : "Check out";
    checkOutBtn.classList.toggle("is-armed", checkoutUntil > 0);
  }

  /** Show the check-in/out time lines (greytHR's clock, formatted locally). */
  function renderTimes(checkInMs?: number, checkOutMs?: number): void {
    const inText = typeof checkInMs === "number" ? formatTime(checkInMs) : undefined;
    const outText = typeof checkOutMs === "number" ? formatTime(checkOutMs) : undefined;
    checkInTime.show("Recorded check-in", inText);
    checkOutTime.show("Recorded check-out", outText);
    times.hidden = inText === undefined && outText === undefined;
  }

  function showFeedback(message: string, kind: "ok" | "error"): void {
    if (!active()) return;
    feedback.textContent = message;
    feedback.dataset.kind = kind;
    if (feedbackTimer) window.clearTimeout(feedbackTimer);
    feedbackTimer = window.setTimeout(() => {
      if (active()) feedback.textContent = "";
    }, 4000);
  }

  function closeModal(): void {
    if (!active() || !overlay.open) return;
    spaceOwner = undefined;
    overlay.close();
    syncInputLock();
    modalList.replaceChildren();
  }

  /** Open the location modal; resolves the chosen work-location id on confirm. */
  function openLocationModal(): void {
    if (!active()) return;
    const source = session.current;
    const locations = source?.locations ?? [];
    if (!source || !session.canMark("check-in") || !locations.length) return;
    session.pausePoll();
    modalList.replaceChildren();
    const preferredId =
      source.workLocationId ?? locations.find((l) => /office/i.test(l.description))?.id ?? locations[0]?.id;
    for (const loc of locations) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "attendance-loc-option";
      requireFreshPress(btn);
      if (loc.id === preferredId) btn.classList.add("is-preferred");
      btn.textContent = loc.description;
      // The keyboard fallback is not a location reported by HR.
      if (loc.id === source.workLocationId) {
        const current = document.createElement("span");
        current.className = "attendance-loc-current";
        current.textContent = "Current";
        btn.append(current);
      }
      btn.addEventListener("click", () => {
        if (!active() || !overlay.open || !btn.isConnected || source !== session.current) return;
        closeModal();
        void act("check-in", loc.id);
      });
      modalList.appendChild(btn);
    }
    overlay.showModal();
    syncInputLock();
    const focusTarget =
      modalList.querySelector<HTMLButtonElement>(".is-preferred") ??
      (modalList.firstElementChild as HTMLButtonElement | null);
    focusTarget?.focus();
  }

  /** Arm/disarm the check-out confirmation. Auto-disarms after a short window. */
  function setCheckoutArmed(armed: boolean): void {
    if (!active()) return;
    spaceOwner = undefined;
    checkoutUntil = armed ? performance.now() + confirmMs : 0;
    if (armTimer !== undefined) {
      window.clearTimeout(armTimer);
      armTimer = undefined;
    }
    if (armed) {
      armTimer = window.setTimeout(() => {
        setCheckoutArmed(false);
      }, confirmMs);
    }
    render();
  }

  function closeReconnect(): void {
    if (!active() || !reconnectOverlay.open) return;
    reconnectOverlay.close();
    reconnectInput.value = "";
    reconnectError.textContent = "";
    session.cancelReconnect();
    syncInputLock();
  }

  function openReconnect(): void {
    if (!active() || session.status !== "expired" || session.busy) return;
    reconnectError.textContent = "";
    reconnectOverlay.showModal();
    syncInputLock();
    reconnectInput.focus();
  }

  function submitReconnect() {
    if (!active() || !reconnectOverlay.open || session.busy) return;
    if (!reconnectInput.value) {
      reconnectError.textContent = "Password is required.";
      reconnectInput.focus();
      return;
    }
    reconnectError.textContent = "";
    const result = session.reconnect(reconnectInput.value);
    reconnectInput.value = "";
    void result.then(error => {
      if (error === undefined || !active() || !reconnectOverlay.open) return;
      reconnectInput.value = "";
      if (error) {
        reconnectError.textContent = error;
        reconnectInput.focus();
      } else {
        closeReconnect();
        showFeedback("Reconnected. Review your status before continuing.", "ok");
      }
    });
  }

  async function act(kind: Mark, location?: number) {
    if (!active()) return;
    const result = await session.mark(kind, location);
    if (!result || !active()) return;
    if (result === "confirmed") {
      showFeedback(kind === "check-in" ? "Checked in." : "Checked out.", "ok");
    } else if (result === "expired") {
      openReconnect();
    } else {
      showFeedback("Check your status before trying again.", "error");
    }
  }

  function refresh() {
    if (!active() || overlay.open || reconnectOverlay.open) return Promise.resolve();
    return session.refresh();
  }

  portalLink.addEventListener("click", event => { if (!active()) event.preventDefault(); });
  checkStatus.addEventListener("click", () => { if (active()) void session.refresh(true); });
  checkInBtn.addEventListener("click", () => {
    if (!active()) return;
    if (checkoutUntil) setCheckoutArmed(false);
    if (!session.canMark("check-in")) return;
    const data = session.current;
    if (data?.allowLocationSelection && data.locations?.length) openLocationModal();
    else void act("check-in");
  });
  checkOutBtn.addEventListener("click", () => {
    if (!active() || !session.canMark("check-out")) return;
    // First click arms; second click within the window commits.
    if (!checkoutUntil || confirmationExpired()) {
      setCheckoutArmed(true);
      return;
    }
    setCheckoutArmed(false);
    void act("check-out");
  });
  modalCancel.addEventListener("click", closeModal);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeModal();
  });
  reconnectForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitReconnect();
  });
  reconnectBannerBtn.addEventListener("click", () => openReconnect());
  reconnectCancel.addEventListener("click", closeReconnect);
  reconnectOverlay.addEventListener("click", event => {
    if (event.target === reconnectOverlay) closeReconnect();
  });
  const onKeydown = (e: KeyboardEvent): void => {
    if (!active() || e.key !== "Escape") return;
    spaceOwner = undefined;
    if (checkoutUntil) setCheckoutArmed(false);
  };
  // A confirmation belongs to this visit. The native close event doesn't
  // bubble. Capture it before the sheet restores its original children.
  const onHostClose = (event: Event) => {
    if (active() && event.target instanceof HTMLDialogElement && event.target.contains(root)) {
      spaceOwner = undefined;
      if (checkoutUntil) setCheckoutArmed(false);
    }
  };
  window.addEventListener("keydown", onKeydown);
  window.addEventListener("close", onHostClose, true);
  const suspend = () => {
    if (!active()) return;
    closeModal();
    closeReconnect();
    setCheckoutArmed(false);
    session.suspend();
  };
  const restore = (event: PageTransitionEvent) => {
    if (active() && event.persisted) {
      suspend();
      void refresh();
    }
  };
  window.addEventListener("pagehide", suspend);
  window.addEventListener("pageshow", restore);

  render();
  void refresh();
  if (pollMs > 0 && !session.unavailableForSession) {
    pollTimer = window.setInterval(() => {
      void refresh();
    }, pollMs);
  }

  function destroy(): void {
    if (destroyed) return;
    spaceOwner = undefined;
    // Direct callers can release only a lock they still own. The WELCOME
    // controller separately releases its exact registration when a connection
    // retires before isCurrent becomes true again.
    const release = lockHeld && opts.isCurrent();
    lockHeld = false;
    destroyed = true;
    session.dispose();
    reconnectInput.value = "";
    if (release) opts.onOpenChange(false);
    window.removeEventListener("pagehide", suspend);
    window.removeEventListener("pageshow", restore);
    if (feedbackTimer) window.clearTimeout(feedbackTimer);
    if (pollTimer !== undefined) window.clearInterval(pollTimer);
    if (armTimer !== undefined) window.clearTimeout(armTimer);
    window.removeEventListener("keydown", onKeydown);
    window.removeEventListener("close", onHostClose, true);
    stopTicker();
    overlay.remove();
    reconnectOverlay.remove();
    root.remove();
  }
  return {
    refresh, destroy,
    clearConfirmation() {
      if (!active()) return;
      spaceOwner = undefined;
      if (checkoutUntil) setCheckoutArmed(false);
    },
  };
}
