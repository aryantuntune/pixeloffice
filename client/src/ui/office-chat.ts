import { setPausedViewport } from "./compact-viewport";
import { hudRows } from "./hud-rows";

// Keep one input for the continuing login, independent of the room and game.
// There is no persistent storage, queue or automatic retry.
const CHAT_MAX = 140;

export interface OfficeChat {
  readonly bar: HTMLElement;
  welcome(connection: object, account: string | null): void;
  pause(): void;
  setJoinDelay(reload?: () => void, copyMap?: () => string): void;
  ready(send: (text: string) => boolean): void;
  clear(): void;
}

export function mountOfficeChat(root: HTMLElement, focus: (active: boolean) => void): OfficeChat {
  const bar = document.createElement("div");
  bar.className = "hud-chat";
  bar.hidden = true;
  const notice = document.createElement("div");
  notice.className = "conn-banner";
  notice.innerHTML = `
    <span class="po-brand"><i class="po-mark" aria-hidden="true"></i>Pixel Office</span>
    <h2>Reconnecting…</h2>
    <p id="chat-paused">You can keep writing. Press Enter to send once you’re back in the office.</p>
    <label for="office-chat">Chat draft</label>`;
  const label = notice.querySelector("label")!;
  const title = notice.querySelector("h2")!;
  const instructions = notice.querySelector("p")!;
  const normalInstructions = instructions.textContent;
  const recovery = document.createElement("div");
  recovery.className = "chat-recovery";
  label.before(recovery);
  const reveal = document.createElement("button");
  reveal.type = "button";
  reveal.textContent = "Show chat draft";
  reveal.hidden = true;
  reveal.addEventListener("click", () => {
    if (!input || !root.classList.contains("chat-paused")) return;
    reveal.hidden = true;
    label.hidden = input.hidden = false;
    input.focus();
    fitDraft();
  });
  notice.append(reveal);
  const status = document.createElement("span");
  status.className = "chat-status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-atomic", "true");
  bar.append(notice, status);
  hudRows(root).append(bar);

  let owner: { connection: object; account: string | null } | undefined;
  let input: HTMLInputElement | undefined;
  let submit: ((text: string) => boolean) | undefined;

  // The session HUD has already detached. Follow keyboard and pinch
  // changes just until the replacement office takes over or we sign out.
  const viewport = window.visualViewport;
  function fitDraft() {
    setPausedViewport(root, viewport);
    // On very short screens the editor or reveal button is the last
    // control. Keep it reachable and let the rest of the notice scroll.
    root.scrollTop = root.scrollHeight;
  }

  function leavePause() {
    if (!root.classList.contains("chat-paused")) return;
    resetDelay();
    viewport?.removeEventListener("resize", fitDraft);
    viewport?.removeEventListener("scroll", fitDraft);
    window.removeEventListener("resize", fitDraft);
    root.classList.remove("chat-paused");
    setPausedViewport(root, null);
    root.scrollTop = 0;
  }

  function resetDelay() {
    recovery.replaceChildren();
    title.textContent = "Reconnecting…";
    instructions.textContent = normalInstructions;
  }

  function setJoinDelay(reload?: () => void, copyMap?: () => string) {
    if (!input || !root.classList.contains("chat-paused")) return;
    if (!reload) {
      if (!recovery.childElementCount) return;
      resetDelay();
      report("Reconnecting. Sending is paused.");
      return;
    }
    title.textContent = "Still reconnecting";
    instructions.textContent = "You can keep writing while you wait. Reloading clears unsent chat and unsaved map edits.";
    report("Still reconnecting. Sending is paused. You can wait or reload the page.");
    const action = (text: string, run: () => void) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = text;
      button.addEventListener("click", () => {
        if (recovery.contains(button)) run();
      });
      return button;
    };
    const refresh = action("Reload page", () => {
      if (confirm("Reload and discard any unsent chat and unsaved map edits? Cancel to keep waiting.") &&
          recovery.contains(refresh)) reload();
    });
    recovery.replaceChildren(refresh);
    if (copyMap) {
      const feedback = document.createElement("span");
      feedback.setAttribute("role", "status");
      recovery.prepend(action("Download map copy", () => { feedback.textContent = copyMap(); }));
      recovery.append(feedback);
    }
    fitDraft();
  }

  function report(message: string, error = false): void {
    status.classList.toggle("chat-status--error", error);
    status.textContent = message;
  }

  function createInput(): HTMLInputElement {
    const field = document.createElement("input");
    field.id = "office-chat";
    field.className = "hud-chat-input";
    field.type = "text";
    field.autocomplete = "off";
    field.maxLength = CHAT_MAX;
    field.addEventListener("focus", () => { if (field === input) focus(true); });
    field.addEventListener("blur", () => { if (field === input) focus(false); });
    field.addEventListener("keydown", event => {
      event.stopPropagation();
      if (field !== input || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        field.blur();
        return;
      }
      if (event.key !== "Enter") return;
      event.preventDefault();
      if (event.repeat || !submit || root.classList.contains("hud-hidden")) return;
      const text = field.value.trim();
      if (text && !submit(text.slice(0, CHAT_MAX))) {
        if (field === input && !root.classList.contains("chat-paused")) report("Message not sent. Try again.", true);
        return;
      }
      field.value = "";
      report("");
      field.blur();
    });
    bar.append(field);
    return field;
  }

  function clear(): void {
    submit = undefined;
    owner = undefined;
    if (input) {
      input.value = "";
      input.remove();
      input = undefined;
    }
    focus(false);
    report("");
    bar.hidden = true;
    bar.className = "hud-chat";
    leavePause();
  }

  return {
    bar,
    clear,
    setJoinDelay,
    welcome(connection, account) {
      submit = undefined;
      // Dev guests get a new synthetic ID on each room join. A signed-in
      // account must also match, even on the same connection.
      if (owner?.connection !== connection || owner.account !== account) {
        clear();
        owner = { connection, account };
        input = createInput();
      }
    },
    pause() {
      submit = undefined;
      if (!input) return;
      resetDelay();
      // A network drop must not reveal a draft hidden with the HUD.
      if (!root.classList.contains("chat-paused")) {
        label.hidden = input.hidden = root.classList.contains("hud-hidden");
        reveal.hidden = !input.hidden;
        viewport?.addEventListener("resize", fitDraft);
        viewport?.addEventListener("scroll", fitDraft);
        window.addEventListener("resize", fitDraft);
      }
      bar.className = "chat-offline";
      bar.hidden = false;
      root.classList.add("chat-paused");
      input.removeAttribute("aria-label");
      input.setAttribute("aria-describedby", "chat-paused");
      input.placeholder = "Write a message…";
      input.enterKeyHint = "done";
      report("Reconnecting. Sending is paused.");
      fitDraft();
    },
    ready(send) {
      if (!input) return;
      const resumed = root.classList.contains("chat-paused");
      submit = send;
      leavePause();
      bar.className = "hud-chat";
      bar.hidden = false;
      reveal.hidden = true;
      label.hidden = input.hidden = false;
      input.removeAttribute("aria-describedby");
      input.setAttribute("aria-label", "Office chat");
      input.placeholder = "Say something… (Enter to send)";
      input.enterKeyHint = "send";
      report(resumed ? "Back online. Press Enter to send your message." : "");
      // A field that retained focus will not emit another focus event when
      // the replacement game takes ownership of the input locks.
      if (root.classList.contains("hud-hidden")) input.blur();
      focus(document.activeElement === input);
    },
  };
}
