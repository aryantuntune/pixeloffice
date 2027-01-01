// Session-owned scheduling and management controls. The server enforces role policy.
import {
  SOCIAL_EVENT_TYPES,
  type MeetingRoomOption,
  type MeetingScheduleResult,
  type SocialEventType,
} from "@pixeloffice/shared";
import { AdminPanel, type AdminSession } from "../admin-session";
import { DEFAULT_EVENT_MINUTES, DEFAULT_MEETING_MINUTES } from "../scheduling-receipt";
import { meetingConfirmation } from "../meeting-audience";
import { directoryRefresh } from "./directory-refresh";
import { createMeetingPicker } from "./meeting-picker";
import { createMeetingZoneComparison } from "./meeting-zone";
import { focusedControl, measureControlReveal, revealFocusedControl } from "./control-visibility";
import { EVENT_DISPLAY } from "./event-display";
import type { Store } from "./state";
import { hudRows } from "./hud-rows";
import { localDate, MEETING_STEP_MINUTES, MeetingStartField } from "../meeting-time";

type TabId = "events" | "meetings" | "broadcast" | "users";

interface UserRow {
  userId?: string;
  name?: string;
  department?: string;
  presence?: string;
  presenceUnavailable?: true;
  area?: string;
  isNpc?: boolean;
}

interface AdminOptions extends AdminSession {
  manage: boolean;
  store: Store;
  isNpcHidden?(): boolean;
  onOpenChange(open: boolean): void;
  onInterrupted(): void;
}

export function createAdmin(parent: HTMLElement, options: AdminOptions) {
  const { manage } = options;
  let destroyed = false;
  let active: AdminPanel | undefined;
  let eventDraft: { type: string; title: string; duration: string } | undefined;
  let announcement: string | undefined;
  let keepDraft: (() => void) | undefined;
  let showUsers: (() => void) | undefined;
  // A lost receipt leaves an inert, read-only copy in this open console.
  // Checking another tab must never turn those fields into a second POST.
  const unconfirmed = new Map<TabId, { scope: AdminPanel; form: HTMLFormElement; status: HTMLElement }>();

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "admin-trigger";
  trigger.textContent = manage ? "Admin" : "Meetings";
  trigger.setAttribute("aria-haspopup", "dialog");
  const modal = document.createElement("dialog");
  modal.className = "admin-modal";
  modal.setAttribute("aria-labelledby", "admin-title");
  const header = document.createElement("div");
  header.className = "admin-header";
  const heading = document.createElement("h2");
  heading.id = "admin-title";
  heading.textContent = manage ? "Admin console" : "Schedule a meeting";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "admin-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "✕";
  header.append(heading, closeBtn);

  const tabBar = document.createElement("div");
  tabBar.className = "admin-tabs";
  const panel = document.createElement("div");
  panel.className = "admin-panel";
  modal.append(header);
  if (manage) modal.append(tabBar);
  modal.append(panel);
  hudRows(parent).append(trigger);
  parent.append(modal);

  function clearPanel() {
    if (active?.posting) options.onInterrupted();
    active?.dispose();
    active = undefined;
    keepDraft = undefined;
    showUsers = undefined;
    panel.replaceChildren();
  }

  function close() {
    if (!modal.open && !active) return;
    eventDraft = undefined;
    announcement = undefined;
    unconfirmed.clear();
    clearPanel();
    modal.close();
    options.onOpenChange(false);
    if (!destroyed && options.isCurrent()) trigger.focus({ preventScroll: true });
  }

  trigger.addEventListener("click", () => {
    if (destroyed || modal.open || !options.isCurrent()) return;
    if (active) close(); // A native close event may still be queued.
    modal.showModal();
    options.onOpenChange(true);
    showTab(manage ? "events" : "meetings");
  });
  closeBtn.addEventListener("click", close);
  modal.addEventListener("cancel", e => { e.preventDefault(); close(); });
  modal.addEventListener("close", () => { if (!modal.open) close(); });
  modal.addEventListener("click", e => {
    if (e.target !== modal) return;
    const rect = modal.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) close();
  });

  const tabs: { id: TabId; label: string }[] = [
    { id: "events", label: "Events" },
    { id: "meetings", label: "Meetings" },
    { id: "broadcast", label: "Broadcast" },
    { id: "users", label: "Users" },
  ];
  const tabButtons = new Map<TabId, HTMLButtonElement>();
  if (manage) for (const { id, label } of tabs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "admin-tab";
    b.textContent = label;
    b.addEventListener("click", () => { if (!b.classList.contains("active")) showTab(id); });
    tabButtons.set(id, b);
    tabBar.appendChild(b);
  }

  function showTab(id: TabId) {
    if (destroyed || !modal.open || !options.isCurrent() || (!manage && id !== "meetings")) return;
    for (const [tid, b] of tabButtons) {
      b.classList.toggle("active", tid === id);
      b.setAttribute("aria-pressed", String(tid === id));
    }
    // A writable form can still be edited. Pending, confirmed and uncertain
    // submissions must never become fresh drafts when the operator returns.
    if (active?.writable) keepDraft?.();
    clearPanel();
    const previous = unconfirmed.get(id);
    if (previous) {
      // Preserve the retired owner so a queued native close still clears
      // this console. The owner cannot issue another request.
      active = previous.scope;
      panel.append(previous.form);
      revealUnconfirmed(previous.status);
      return;
    }
    active = new AdminPanel(options);
    if (id === "events") panel.append(buildEventsTab(active));
    else if (id === "meetings") panel.append(buildMeetingsTab(active));
    else if (id === "broadcast") panel.append(buildBroadcastTab(active));
    else panel.append(buildUsersTab(active));
    panel.scrollTop = 0;
  }

  return {
    refreshUserVisibility() {
      if (active?.current) showUsers?.();
    },
    destroy() {
      destroyed = true;
      close();
      trigger.disabled = true;
      trigger.remove();
      modal.remove();
    },
  };

  // --- shared form helpers ---

  function field(labelText: string, control: HTMLElement): HTMLElement {
    const wrap = document.createElement("label");
    wrap.className = "admin-field";
    const span = document.createElement("span");
    span.textContent = labelText;
    wrap.append(span, control);
    return wrap;
  }

  function statusLine(): HTMLElement {
    const el = document.createElement("div");
    el.className = "admin-status";
    el.setAttribute("role", "status");
    return el;
  }

  function revealUnconfirmed(status: HTMLElement) {
    // Keep the duplicate warning and the fresh-form action together even
    // when the disabled draft is taller than the landscape panel.
    panel.scrollTop = panel.scrollHeight;
    status.focus();
  }

  function bindForm(
    scope: AdminPanel, form: HTMLFormElement, submit: HTMLButtonElement, status: HTMLElement,
    tab: Exclude<TabId, "users">, prepare: () => object | null | Promise<object | null>,
  ) {
    // Disable the entire editable group while rechecking the audience and
    // awaiting the write. Keep status and the Close button available.
    const fields = document.createElement("fieldset");
    fields.append(...Array.from(form.children));
    form.append(fields, status);
    watchFormResize(scope, form);
    status.id = "admin-outcome";
    status.tabIndex = -1;
    form.addEventListener("input", () => {
      if (!fields.disabled && scope.writable) status.textContent = "";
    });
    form.addEventListener("submit", async e => {
      e.preventDefault();
      if (fields.disabled || submit.disabled || !scope.writable) return;
      fields.disabled = true;
      status.className = "admin-status";
      status.textContent = "";
      const body = await prepare();
      if (!scope.writable) return;
      if (!body) {
        fields.disabled = false;
        if (status.textContent) status.focus();
        else form.reportValidity();
        return;
      }
      status.textContent = "Sending…";
      const result = await scope.write<Partial<MeetingScheduleResult> & { partial?: boolean }>(`/api/${tab}`, body);
      if (!result || active !== scope || !scope.current || !modal.open) return;
      fields.disabled = !scope.writable;
      const partial = result.ok && tab === "broadcast" && result.data.partial === true;
      status.className = result.ok && !partial ? "admin-status ok" : "admin-status error";
      status.textContent = !result.ok ? result.error :
        tab === "meetings" ? meetingConfirmation(result.data) :
        tab === "events" ? "Event created." : partial
          ? "Broadcast partially accepted. Some recipients may not receive it. Delivery is unconfirmed."
          : "Broadcast request accepted. Delivery is unconfirmed.";
      const uncertain = !result.ok && result.uncertain && tab !== "broadcast";
      if (uncertain) {
        submit.hidden = true;
        unconfirmed.set(tab, { scope, form, status });
      }
      if (!scope.writable) {
        keepDraft = undefined;
        scope.dispose();
      }
      if (result.ok || uncertain) {
        const again = document.createElement("button");
        again.type = "button";
        again.className = "admin-refresh";
        again.setAttribute("aria-describedby", status.id);
        again.textContent = uncertain ? (tab === "meetings" ? "Start a new meeting" : "Start a new event") :
          tab === "meetings" ? "Schedule another meeting" :
          tab === "events" ? "Create another event" : "Write another broadcast";
        again.addEventListener("click", () => {
          if (active !== scope || !modal.open || !options.isCurrent()) return;
          unconfirmed.delete(tab);
          showTab(tab);
          panel.querySelector<HTMLElement>("input,select,textarea")?.focus();
        });
        if (uncertain) {
          form.append(again);
          revealUnconfirmed(status);
          return;
        }
        form.replaceChildren(status, again);
      }
      status.focus();
    });
  }

  // --- Events tab ---

  function buildEventsTab(scope: AdminPanel): HTMLElement {
    const form = document.createElement("form");
    form.className = "admin-form";

    const typeSel = document.createElement("select");
    for (const t of SOCIAL_EVENT_TYPES) {
      const o = document.createElement("option");
      o.value = t;
      o.textContent = EVENT_DISPLAY[t].label;
      typeSel.appendChild(o);
    }

    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.placeholder = "Event title";
    titleInput.maxLength = 60;

    const durationInput = document.createElement("input");
    durationInput.type = "number";
    durationInput.min = "1";
    durationInput.value = eventDraft?.duration ?? String(DEFAULT_EVENT_MINUTES);
    if (eventDraft) {
      typeSel.value = eventDraft.type;
      titleInput.value = eventDraft.title;
      eventDraft = undefined;
    }
    keepDraft = () => {
      eventDraft = { type: typeSel.value, title: titleInput.value, duration: durationInput.value };
    };

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "admin-submit";
    submit.textContent = "Create event";

    const status = statusLine();

    form.append(
      field("Type", typeSel),
      field("Title", titleInput),
      field("Duration (minutes)", durationInput),
      submit,
    );

    bindForm(scope, form, submit, status, "events", () => ({
      type: typeSel.value,
      title: titleInput.value.trim() || EVENT_DISPLAY[typeSel.value as SocialEventType]?.label,
      durationMinutes: Number(durationInput.value),
    }));

    return form;
  }

  // --- Meetings tab ---

  function watchFormResize(scope: AdminPanel, form: HTMLFormElement) {
    // Native date/time segments and the retained Retry button have their own
    // focus rules. Only follow ordinary controls in this editable form.
    const controls = [
      'input[type="text"]', 'input[type="number"]', "select", "textarea",
      ".admin-date-quick button", ".admin-zone-comparison summary", ".admin-zone-comparison input",
      ".admin-participants .admin-refresh",
      '.admin-participants-list .admin-check > input[type="checkbox"]', 'button.admin-submit[type="submit"]',
    ].join(", ");
    const viewport = window.visualViewport;
    // A directory read or a wrapping hint can change the panel height. Only
    // a change in the window or visual viewport starts a resize correction.
    const size = () => [window.innerWidth, window.innerHeight, viewport?.width, viewport?.height];
    let previous = size();
    let owner: HTMLElement | undefined;
    let frame: number | undefined;
    const changed = (current = size()) => current.some((value, i) => value !== previous[i]);
    // A newly opened dialog can take focus while its entrance animation
    // is still at zero opacity. Check the control's visibility here and
    // let the measurement check the painted geometry after layout.
    const owns = (target: HTMLElement) => scope.writable && active === scope && modal.open &&
      form.parentElement === panel && target.closest("form") === form &&
      focusedControl(modal, undefined, panel) === target && target.matches(controls) &&
      target.checkVisibility?.({ checkVisibilityCSS: true }) !== false;
    function cancel() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      // A second notification for the same resize must respect a manual scroll.
      previous = size();
    }
    function stop() {
      cancel();
      owner = undefined;
    }
    function onResize() {
      const target = owner;
      if (!target || frame !== undefined || !owns(target) || !changed()) return;
      schedule(target, performance.now() + 500);
    }
    function schedule(target: HTMLElement, deadline: number) {
      const pending = requestAnimationFrame(now => {
        if (frame !== pending) return;
        frame = undefined;
        if (owner !== target || !owns(target)) return;
        const current = size();
        if (!changed(current)) return;
        // WebKit may still have the old dialog position. A size observer
        // misses position-only changes. Allow the entrance animation and
        // deferred layout to settle, with a bound for a panel that cannot fit.
        const rect = panel.getBoundingClientRect();
        if (now < deadline && (rect.top < 0 || rect.left < 0 ||
            rect.right > window.innerWidth || rect.bottom > window.innerHeight)) {
          schedule(target, deadline);
          return;
        }
        previous = current;
        const list = target.closest<HTMLElement>(".admin-participants-list");
        if (list) revealParticipant(list, target, true);
        else revealFocusedControl(modal, undefined, panel);
      });
      frame = pending;
    }
    const input = { capture: true, passive: true, signal: scope.signal };
    form.addEventListener("focus", event => {
      stop();
      if (!(event.target instanceof HTMLElement) || !owns(event.target)) return;
      owner = event.target;
      previous = size();
    }, input);
    form.addEventListener("blur", stop, input);
    window.addEventListener("resize", onResize, input);
    viewport?.addEventListener("resize", onResize, input);
    panel.addEventListener("pointerdown", cancel, input);
    panel.addEventListener("wheel", cancel, input);
    panel.addEventListener("touchmove", cancel, input);
    form.addEventListener("keydown", event => {
      // These controls use navigation keys to edit or select. Page keys
      // on a single-line field can still scroll the surrounding panel.
      const target = event.target;
      if (target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement) return;
      if (event.key === "PageDown" || event.key === "PageUp") cancel();
      else if (target instanceof HTMLElement && !target.matches('input[type="text"], input[type="number"]') &&
          ["ArrowDown", "ArrowUp", "End", "Home"].includes(event.key)) cancel();
    }, input);
    scope.signal.addEventListener("abort", stop, { once: true });
  }

  function watchRoomRetry(scope: AdminPanel, form: HTMLFormElement, retryRooms: HTMLButtonElement) {
    // Only follow real resizes while this form's Retry still owns focus.
    // An initial observer callback must not undo a deliberate scroll.
    const viewport = window.visualViewport;
    const size = () => [panel.clientWidth, panel.clientHeight, window.innerWidth, window.innerHeight,
      viewport?.width, viewport?.height];
    let previous: ReturnType<typeof size>;
    let frame: number | undefined;
    const ownsRetry = () => scope.current && modal.open && form.isConnected &&
      !retryRooms.hidden && document.activeElement === retryRooms;
    const changed = (current = size()) => current.some((value, i) => value !== previous[i]);
    function onResize() {
      if (frame !== undefined || !ownsRetry() || !changed()) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!ownsRetry()) return;
        const current = size();
        if (!changed(current)) return;
        previous = current;
        revealFocusedControl(modal, retryRooms, panel);
      });
    }
    const observer = window.ResizeObserver ? new ResizeObserver(onResize) : undefined;
    function stopWatching() {
      observer?.disconnect();
      window.removeEventListener("resize", onResize);
      viewport?.removeEventListener("resize", onResize);
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    retryRooms.addEventListener("focus", () => {
      if (!ownsRetry()) return;
      previous = size();
      observer?.observe(panel);
      window.addEventListener("resize", onResize);
      viewport?.addEventListener("resize", onResize);
    });
    retryRooms.addEventListener("blur", stopWatching);
    scope.signal.addEventListener("abort", stopWatching, { once: true });
  }

  // Native focus can scroll the panel before paint. Check once, then leave
  // the user's scroll position alone. A newer input always takes priority.
  function afterKeyboardFocus(
    scope: AdminPanel, form: HTMLFormElement, region: HTMLElement, reveal: (target: HTMLElement) => void,
  ) {
    let frame: number | undefined;
    const cancel = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    };
    const input = { capture: true, passive: true, signal: scope.signal };
    region.addEventListener("focus", event => {
      const target = event.target;
      // A textarea can also match :focus-visible during a pointer press.
      if (!(target instanceof HTMLElement) || !target.matches(":focus-visible") || modal.matches(":active")) return;
      cancel();
      const schedule = (waitForScroll: boolean) => {
        const pending = requestAnimationFrame(() => {
          if (frame !== pending) return;
          frame = undefined;
          if (!scope.writable || !modal.open || form.parentElement !== panel ||
              !region.contains(target) || target.closest("form") !== form ||
              focusedControl(modal, undefined, panel) !== target || !target.matches(":focus-visible")) return;
          if (waitForScroll) schedule(false);
          else reveal(target);
        });
        frame = pending;
      };
      // WebKit can finish scrolling the outer panel a frame after the
      // nested list. Measure a participant row once, after both have moved.
      schedule(target.matches('input[type="checkbox"]'));
    }, input);
    region.addEventListener("blur", cancel, input);
    region.addEventListener("keydown", event => {
      // Scroll keys can keep the checkbox focused. Cancel before the browser
      // applies the user's offset, without interfering with its default action.
      if (event.target instanceof HTMLInputElement &&
          ["PageDown", "PageUp", "ArrowDown", "ArrowUp", "End", "Home"].includes(event.key)) cancel();
    }, input);
    panel.addEventListener("pointerdown", cancel, input);
    panel.addEventListener("wheel", cancel, input);
    panel.addEventListener("touchmove", cancel, input);
    scope.signal.addEventListener("abort", cancel, { once: true });
  }

  function revealParticipant(list: HTMLElement, target: HTMLElement, resizing = false) {
    // A checkbox can be visible while the name or its area wraps past
    // the edge. The row contains the focus ring as well as both labels.
    const row = target.parentElement;
    if (!target.matches('input[type="checkbox"]') || !row?.matches(".admin-check") || row.parentElement !== list) return;
    let inside = measureControlReveal(list, row, 0, "scrollport");
    let outside = measureControlReveal(panel, row);
    if (!inside || !outside) return;
    let item: HTMLElement = row;
    if (inside.rect.height > Math.min(inside.bottom - inside.top, outside.bottom - outside.top)) {
      if (!resizing) return;
      // A shorter viewport can fit only the checkbox. Use its stable edge.
      item = target;
      inside = measureControlReveal(list, item, 0, "scrollport");
      outside = measureControlReveal(panel, item);
      if (!inside || !outside) return;
    }
    if (inside.offset) list.scrollTop += inside.offset;
    const remaining = inside.offset ? measureControlReveal(panel, item) : outside;
    if (remaining?.offset) panel.scrollTop += remaining.offset;
  }

  function buildMeetingsTab(scope: AdminPanel): HTMLElement {
    const form = document.createElement("form");
    form.className = "admin-form";

    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.placeholder = "Meeting title";
    titleInput.maxLength = 60;

    const now = Date.now();
    const startField = new MeetingStartField(now);
    const dateInput = document.createElement("input");
    dateInput.type = "date";
    dateInput.value = startField.suggested.date;
    dateInput.min = localDate(new Date(now));
    dateInput.setAttribute("aria-label", "Meeting date");

    const timeInput = document.createElement("input");
    timeInput.type = "time";
    timeInput.step = String(MEETING_STEP_MINUTES * 60);
    timeInput.value = startField.suggested.time;
    timeInput.setAttribute("aria-label", "Meeting time");

    const dateTimeWrap = document.createElement("div");
    dateTimeWrap.className = "admin-field";
    dateTimeWrap.setAttribute("role", "group");
    dateTimeWrap.setAttribute("aria-label", "Date and time");
    const label = document.createElement("span");
    label.textContent = "Date and time";
    const controls = document.createElement("div");
    controls.className = "admin-datetime-picker";
    const quickWrap = document.createElement("div");
    quickWrap.className = "admin-date-quick";
    quickWrap.append(quickDateButton("Today", 0), quickDateButton("Tomorrow", 1));
    controls.append(dateInput, timeInput, quickWrap);
    const feedback = statusLine();
    feedback.id = "meeting-start-feedback";
    const comparison = createMeetingZoneComparison(scope, () =>
      startField.checkedInstant(dateInput.value, timeInput.value, Date.now()));
    dateTimeWrap.append(label, controls, feedback, comparison.root);
    afterKeyboardFocus(scope, form, comparison.root, () => revealFocusedControl(modal, undefined, panel));
    // Date and time edits already refresh in checkStart. Other edits can
    // reveal an expired start or a changed device zone without rechecking it.
    form.addEventListener("input", event => {
      if (event.target !== dateInput && event.target !== timeInput) comparison.refresh();
    }, { signal: scope.signal });

    function checkStart(edited = false): Date | null {
      const current = Date.now();
      dateInput.min = localDate(new Date(current));
      const { date, time, result, changedZone } = startField.check(dateInput.value, timeInput.value, current, edited);
      if (dateInput.value !== date) dateInput.value = date;
      if (timeInput.value !== time) timeInput.value = time;
      comparison.refresh();
      dateInput.setCustomValidity("");
      timeInput.setCustomValidity("");
      dateInput.removeAttribute("aria-invalid");
      timeInput.removeAttribute("aria-invalid");
      if (!result.ok) {
        const input = result.field === "date" ? dateInput : timeInput;
        input.setCustomValidity(result.error);
        input.setAttribute("aria-invalid", "true");
        feedback.className = "admin-status error";
        feedback.textContent = result.error;
        return null;
      }
      if (changedZone) {
        feedback.className = "admin-status error";
        feedback.textContent = `Your time zone changed. Check ${time} (${result.offset}) and press Schedule meeting again to confirm.`;
        return null;
      }
      feedback.className = "admin-status";
      feedback.textContent = `Local time (${result.offset})`;
      return result.start;
    }

    function onEdit(): void {
      // Retyping the same label is a real choice during a repeated hour.
      checkStart(true);
    }

    // Native Tab can move between segments inside one input without
    // focusing its host again. Let the browser finish scrolling first.
    const hasStartFocus = () => scope.current && modal.open && form.isConnected &&
      (document.activeElement === dateInput || document.activeElement === timeInput);
    let revealFrame: number | undefined;
    function scheduleReveal() {
      if (revealFrame !== undefined || !hasStartFocus()) return;
      revealFrame = requestAnimationFrame(() => {
        revealFrame = undefined;
        if (hasStartFocus()) revealFocusedControl(modal, undefined, panel);
      });
    }
    const viewport = window.visualViewport;
    const resize = window.ResizeObserver ? new ResizeObserver(scheduleReveal) : undefined;
    resize?.observe(panel);
    viewport?.addEventListener("resize", scheduleReveal);
    scope.signal.addEventListener("abort", () => {
      resize?.disconnect();
      viewport?.removeEventListener("resize", scheduleReveal);
      if (revealFrame !== undefined) cancelAnimationFrame(revealFrame);
    }, { once: true });

    for (const input of [dateInput, timeInput]) {
      input.addEventListener("focus", scheduleReveal);
      input.addEventListener("keydown", event => {
        if (event.key === "Tab" && !event.defaultPrevented) scheduleReveal();
      });
      input.required = true;
      input.setAttribute("aria-describedby", feedback.id);
      input.addEventListener("input", onEdit);
      input.addEventListener("change", onEdit);
      // Native validation can stop the form before submit fires.
      input.addEventListener("invalid", () => checkStart());
    }
    checkStart();

    function quickDateButton(label: string, addDays: number): HTMLButtonElement {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "admin-date-chip";
      btn.textContent = label;
      btn.addEventListener("click", () => {
        const d = new Date();
        d.setDate(d.getDate() + addDays);
        dateInput.value = localDate(d);
        onEdit();
      });
      return btn;
    }

    const durationInput = document.createElement("input");
    durationInput.type = "number";
    durationInput.min = "1";
    durationInput.value = String(DEFAULT_MEETING_MINUTES);

    const roomControl = document.createElement("span");
    roomControl.className = "admin-room-control";
    const roomSel = document.createElement("select");
    roomControl.append(roomSel);
    let rooms: MeetingRoomOption[] = [];
    roomSel.disabled = true;

    const roomFeedback = document.createElement("div");
    roomFeedback.className = "admin-room-feedback";
    const roomInfo = document.createElement("div");
    // The native option already announces the full destination. Keep its
    // wrapping copy outside the live hint and the implicit label.
    const roomDetail = document.createElement("div");
    roomDetail.className = "admin-room-selection";
    roomDetail.setAttribute("aria-hidden", "true");
    const roomHint = statusLine();
    roomHint.id = "meeting-room-feedback";
    roomHint.tabIndex = -1;
    roomSel.setAttribute("aria-describedby", roomHint.id);
    const retryRooms = document.createElement("button");
    retryRooms.type = "button";
    retryRooms.className = "admin-refresh";
    retryRooms.textContent = "Retry rooms";
    retryRooms.hidden = true;
    retryRooms.setAttribute("aria-describedby", roomHint.id);
    roomInfo.append(roomDetail, roomHint);
    roomFeedback.append(roomInfo, retryRooms);
    watchRoomRetry(scope, form, retryRooms);
    const audience = createMeetingPicker(scope, options.store, manage);
    afterKeyboardFocus(scope, form, audience.list, target => revealParticipant(audience.list, target));

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "admin-submit";
    submit.textContent = "Schedule meeting";
    submit.disabled = true;

    const status = statusLine();
    const sharedUse = "Rooms are shared and may be in use.";
    const automatic = "Automatic selection uses seat count. " + sharedUse;
    function clearRoomDetail() {
      roomDetail.hidden = true;
      roomDetail.textContent = "";
    }
    scope.signal.addEventListener("abort", () => {
      if (!unconfirmed.has("meetings")) clearRoomDetail();
    }, { once: true });
    roomSel.addEventListener("change", () => {
      if (!scope.current || !modal.open || roomSel.disabled) return;
      const selected = roomSel.value !== "";
      if (selected) {
        roomDetail.textContent = roomSel.selectedOptions[0].textContent;
        roomDetail.hidden = false;
      } else clearRoomDetail();
      const hint = selected ? sharedUse : automatic;
      if (roomHint.textContent !== hint) roomHint.textContent = hint;
    });

    function unavailable(message: string) {
      roomSel.replaceChildren(new Option("Rooms unavailable", ""));
      roomHint.className = "admin-status error";
      roomHint.textContent = message;
      retryRooms.hidden = false;
      retryRooms.removeAttribute("aria-disabled");
    }

    async function loadRooms(): Promise<void> {
      if (!scope.current || !modal.open || retryRooms.getAttribute("aria-disabled") === "true") return;
      // Keep the same focusable Retry button during a read. Only a successful
      // response can retire it and enable scheduling on this form.
      retryRooms.setAttribute("aria-disabled", "true");
      clearRoomDetail();
      roomSel.replaceChildren(new Option("Loading rooms…", ""));
      roomHint.className = "admin-status";
      roomHint.textContent = "You can keep editing while rooms load.";
      const failed = "Could not load the current rooms.";
      try {
        const result = await scope.read<{ rooms: MeetingRoomOption[] }>("/api/meetings/rooms");
        if (!result || !scope.current || !modal.open) return;
        if (!result.ok) return unavailable(result.error || failed);
        if (!Array.isArray(result.data.rooms)) return unavailable(failed);
        rooms = result.data.rooms;
        roomHint.textContent = rooms.length
          ? automatic
          : "No room is needed. Colleagues still see the meeting in the office.";
        roomSel.replaceChildren(new Option(rooms.length ? "Choose automatically" : "Calendar only · no office rooms", ""));
        rooms.forEach((room, index) => {
          const label = `${room.roomName} · ${room.floorName} (${room.floorIndex}) · ${room.seats} ${room.seats === 1 ? "seat" : "seats"}`;
          roomSel.add(new Option(label, String(index)));
        });
        roomSel.disabled = rooms.length === 0;
        submit.disabled = false;
        const restoreFocus = document.activeElement === retryRooms;
        retryRooms.hidden = true;
        if (restoreFocus) (rooms.length ? roomSel : roomHint).focus();
      } catch {
        if (scope.current && modal.open) unavailable(failed);
      }
    }
    retryRooms.addEventListener("keydown", e => {
      if (e.key === "Enter" && e.repeat && !e.isComposing) e.preventDefault();
    });
    retryRooms.addEventListener("click", () => { if (!retryRooms.hidden) void loadRooms(); });
    void loadRooms();

    form.append(
      field("Title", titleInput),
      dateTimeWrap,
      field("Duration (minutes)", durationInput),
      field("Meeting room", roomControl),
      roomFeedback,
      audience.root,
      submit,
    );

    bindForm(scope, form, submit, status, "meetings", async () => {
      if (!checkStart()) {
        status.className = "admin-status error";
        status.textContent = feedback.textContent;
        return null;
      }
      status.textContent = "Checking participants…";
      await audience.recheck();
      if (!scope.current) return null;
      const invitation = audience.invitation();
      if (!invitation.ok) {
        status.className = "admin-status error";
        status.textContent = invitation.error;
        return null;
      }
      if (invitation.recipients.recipientMode === "everyone" &&
          !confirm("Invite everyone in the office, including people who join later? Online colleagues may also receive calendar invitations.")) {
        status.textContent = "Meeting not sent.";
        return null;
      }
      const selectedStart = checkStart();
      if (!selectedStart) {
        status.className = "admin-status error";
        status.textContent = feedback.textContent;
        return null;
      }
      const room = roomSel.value === "" ? undefined : rooms[Number(roomSel.value)];
      return {
        title: titleInput.value.trim() || "Team Meeting",
        startTime: selectedStart.toISOString(),
        durationMinutes: Number(durationInput.value),
        roomName: room?.roomName,
        roomFloorId: room?.roomFloorId,
        ...invitation.recipients,
      };
    });

    return form;
  }

  // --- Broadcast tab ---

  function buildBroadcastTab(scope: AdminPanel): HTMLElement {
    const form = document.createElement("form");
    form.className = "admin-form";

    const msgInput = document.createElement("textarea");
    msgInput.placeholder = "Announcement to everyone in the office";
    msgInput.maxLength = 200;
    msgInput.rows = 3;
    msgInput.value = announcement ?? "";
    announcement = undefined;
    keepDraft = () => { announcement = msgInput.value; };

    // Native Tab can reveal the caret while clipping the opposite edge.
    afterKeyboardFocus(scope, form, msgInput, () => {
      const fit = measureControlReveal(panel, msgInput);
      if (fit?.offset && fit.rect.height + 2 * fit.ring <= fit.bottom - fit.top) {
        revealFocusedControl(modal, undefined, panel);
      }
    });

    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "admin-submit";
    submit.textContent = "Send broadcast";

    const status = statusLine();

    form.append(field("Message", msgInput), submit);

    bindForm(scope, form, submit, status, "broadcast", () => {
      const message = msgInput.value.trim();
      if (!message) {
        status.className = "admin-status error";
        status.textContent = "Message cannot be empty.";
        return null;
      }
      return { message };
    });

    return form;
  }

  // --- Users tab ---

  function buildUsersTab(scope: AdminPanel): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "admin-users";

    const bar = document.createElement("div");
    bar.className = "admin-users-bar";
    const status = statusLine();
    const tableWrap = document.createElement("div");
    tableWrap.className = "admin-users-table";
    const refresh = directoryRefresh(tableWrap, () => void load());
    bar.appendChild(refresh.button);

    wrap.append(bar, status, tableWrap);

    async function load(): Promise<void> {
      if (!scope.current) return;
      showUsers = undefined;
      refresh.setPending(true);
      status.className = "admin-status";
      status.textContent = "Loading…";
      tableWrap.innerHTML = "";
      const result = await scope.read<{ users: UserRow[] }>("/api/users");
      if (!result || !scope.current) return;
      refresh.setPending(false);
      if (!result.ok || !Array.isArray(result.data?.users)) {
        status.className = "admin-status error";
        status.textContent = !result.ok ? result.error : "Could not load users.";
        return;
      }
      status.textContent = "";
      const rows = result.data.users;
      // Refilter this open panel's result without another roster request.
      showUsers = () => renderTable(options.isNpcHidden?.() ? rows.filter(r => !r.isNpc) : rows);
      showUsers();
    }

    function renderTable(rows: UserRow[]): void {
      tableWrap.innerHTML = "";
      if (rows.length === 0) {
        const empty = document.createElement("div");
        empty.className = "hud-empty";
        empty.textContent = "No active users.";
        tableWrap.appendChild(empty);
        return;
      }
      const table = document.createElement("table");
      const labels = ["Name", "Department", "Presence", "Area"];
      const thead = document.createElement("thead");
      const headings = thead.insertRow();
      for (const name of labels) {
        const th = document.createElement("th");
        th.scope = "col";
        th.textContent = name;
        headings.append(th);
      }
      const tbody = document.createElement("tbody");
      for (const r of rows) {
        const tr = document.createElement("tr");
        const presence = r.presenceUnavailable === true ? "Status unavailable" : r.presence;
        [r.name, r.department, presence, r.area].forEach((v, index) => {
          const td = tr.insertCell();
          const mobileLabel = document.createElement("span");
          mobileLabel.className = "admin-column";
          mobileLabel.setAttribute("aria-hidden", "true");
          mobileLabel.textContent = labels[index];
          td.append(mobileLabel, v ?? "—");
        });
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      tableWrap.appendChild(table);
    }

    void load();
    return wrap;
  }
}
