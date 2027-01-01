export function selectionIn(text: HTMLElement): Range | undefined {
  const selection = text.ownerDocument.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (range.intersectsNode(text)) return range;
}

/** A drag can end with a click on the same card. Only a new selection
 * made by that press should survive the otherwise ordinary dismissal. */
function bindPeerDismissal(card: HTMLElement, text: HTMLElement, dismiss: () => void, options: AddEventListenerOptions) {
  let press: { pointerId: number; previous?: Range; released: boolean } | undefined;
  card.addEventListener("pointerdown", event => {
    press = undefined;
    if (event.button !== 0 || !event.isPrimary || !text.contains(event.target as Node)) return;
    press = { pointerId: event.pointerId, previous: selectionIn(text)?.cloneRange(), released: false };
  }, options);
  card.addEventListener("pointerup", event => {
    if (press && press.pointerId === event.pointerId) press.released = true;
  }, options);
  card.addEventListener("pointercancel", () => { press = undefined; }, options);
  card.addEventListener("click", event => {
    const completed = press;
    press = undefined;
    if (completed?.released && event.detail) {
      const next = selectionIn(text);
      const previous = completed.previous;
      if (next && (!previous || previous.compareBoundaryPoints(Range.START_TO_START, next) !== 0 ||
          previous.compareBoundaryPoints(Range.END_TO_END, next) !== 0)) return;
    }
    dismiss();
  }, options);
}

interface PeerActions {
  current(): boolean;
  dismiss(): void;
  focus(active: boolean): void;
  result(message: string): void;
}

/** The raw text belongs to this card alone. Its sender label, selection and
 * other notices never become clipboard contents. */
export function mountPeerNotice(card: HTMLElement, text: HTMLElement, name: string, message: string, actions: PeerActions) {
  const events = new AbortController();
  const options = { signal: events.signal };
  card.classList.add("toast-peer");
  bindPeerDismissal(card, text, actions.dismiss, options);
  const row = document.createElement("div");
  row.className = "toast-peer-actions";
  const copy = document.createElement("button");
  copy.className = "toast-copy";
  copy.type = "button";
  copy.textContent = "Copy message";
  copy.setAttribute("aria-label", "Copy message from " + name);
  const feedback = document.createElement("span");
  feedback.className = "toast-copy-feedback";
  row.append(copy, feedback);
  card.append(row);

  let busy = false;
  copy.addEventListener("focus", () => actions.focus(true), options);
  copy.addEventListener("blur", () => actions.focus(false), options);
  copy.addEventListener("keydown", event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  }, options);
  copy.addEventListener("click", async event => {
    event.stopPropagation();
    if (busy || !actions.current() || copy.closest("[hidden], [inert]") ||
        copy.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return;
    busy = true;
    copy.setAttribute("aria-disabled", "true");
    feedback.textContent = "Copying…";
    let result: string;
    try {
      await navigator.clipboard.writeText(message);
      result = "Message copied.";
    } catch {
      result = "Copy unavailable. Select the text.";
    }
    if (!actions.current()) return;
    busy = false;
    copy.removeAttribute("aria-disabled");
    feedback.textContent = result;
    actions.result(result);
  }, options);
  return {
    engaged: () => copy === document.activeElement || !!selectionIn(text),
    destroy() {
      if (copy === document.activeElement) actions.focus(false);
      events.abort();
    },
  };
}
