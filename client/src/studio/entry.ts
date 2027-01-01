import { createLogin, GREYTHR_STUDIO_GUIDANCE, type JoinSubmission } from "../ui/login";
import { createMapStudio, type StudioLauncher } from "../ui/map-studio";
import { currentEntryReturn } from "../auth/route-return";
import { serverHttpBase } from "../net/http-base";
import { ManagementAccess, verifyManagement, type AccessState } from "./access";
import { exportFeedback } from "./map-download";
import "../ui/map-studio-entry.css";

const messages = {
  checking: "Checking management access…",
  unavailable: "Management access could not be verified. You can export your local work and retry.",
  denied: "Map Studio needs management access. Contact your office administrator or use a different account.",
  expired: "Your session expired. Please sign in again.",
  unsupported: GREYTHR_STUDIO_GUIDANCE,
  changed: "The account in this tab changed. Sign in to continue.",
  allowed: "Design your office without taking a seat. Saved drafts do not change the live office.",
};

/** This route intentionally has no game, roster, media, matchmaking or presence
 * controller. A manager uses the same protected editor as the live office. */
export function bootStudio(entry = currentEntryReturn("studio")): void {
  document.body.classList.add("studio-route");
  document.title = "Map Studio | Pixel Office";
  const parent = document.getElementById("public-root")!;
  const loginRoot = document.getElementById("login-root")!;
  const base = serverHttpBase();
  const session = entry.session;
  parent.hidden = true;

  const card = document.createElement("section");
  card.className = "login-card studio-entry-card";
  const brand = document.createElement("div");
  brand.className = "po-brand";
  brand.innerHTML = '<span class="po-mark" aria-hidden="true"></span>Pixel Office';
  const title = document.createElement("h1");
  title.className = "login-title";
  title.textContent = "Map Studio";
  const status = document.createElement("p");
  status.className = "login-subtitle";
  status.setAttribute("role", "status");
  status.tabIndex = -1;
  const actions = document.createElement("div");
  actions.className = "login-form";
  const feedback = document.createElement("div");
  feedback.className = "studio-copy-result";
  feedback.setAttribute("role", "status");
  card.append(brand, title, status, feedback, actions);
  parent.append(card);

  let editor: StudioLauncher | undefined;
  let gate: ManagementAccess | undefined;
  let token: string | null = null;
  let reopen = true;
  let pendingFocus: string | undefined;
  let copyAction: HTMLButtonElement | undefined;

  const button = (label: string, action: () => void, secondary = false) => {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "login-submit" + (secondary ? " login-secondary" : "");
    el.textContent = label;
    el.onclick = action;
    return el;
  };

  function retireCopy() {
    copyAction = undefined;
    feedback.textContent = "";
    feedback.removeAttribute("data-problem");
  }

  function localCopy(owner: StudioLauncher) {
    const control = button("Export local copy", () => {
      if (copyAction !== control || control.parentElement !== actions ||
          editor !== owner || !owner.dirty || !gate?.sameAccount()) return;
      const result = owner.exportCopy();
      if (copyAction !== control || editor !== owner || !owner.dirty) return;
      feedback.toggleAttribute("data-problem", result !== "requested");
      feedback.textContent = result === "preparation-failed"
        ? "Couldn’t prepare a copy. Try Export local copy again."
        : exportFeedback[result];
    });
    control.onkeydown = e => {
      if (e.key === "Enter" && e.repeat && !e.isComposing) e.preventDefault();
    };
    return control;
  }

  function clear() {
    retireCopy();
    pendingFocus = undefined;
    gate?.dispose();
    gate = undefined;
    editor?.destroy();
    editor = undefined;
    parent.hidden = true;
  }
  function leave(confirmDirty: boolean): boolean {
    if (confirmDirty && editor?.dirty && !confirm("Leave Map Studio and discard unsaved edits?")) return false;
    clear();
    return true;
  }
  function openEditor() {
    try { gate?.check(); } catch { return; }
    editor?.open();
  }

  function show(state: AccessState) {
    const active = document.activeElement;
    const focused = active === status ? pendingFocus :
      active?.parentElement === actions ? active.textContent : undefined;
    pendingFocus = undefined;
    render(state);
    // Only follow a replaced action. Leave the editor or a new focus choice
    // alone, including when a background check finishes.
    if (!focused || (document.activeElement !== document.body && document.activeElement !== status)) return;
    const same = Array.from(actions.querySelectorAll("button")).find(button => button.textContent === focused);
    if (same) return same.focus();
    // A repeated Enter must never activate a different action. Remember the
    // original choice only while the current verification is in progress.
    if (state.kind === "checking") pendingFocus = focused;
    status.focus();
  }

  function render(state: AccessState) {
    card.dataset.access = state.kind;
    status.textContent = messages[state.kind];
    actions.replaceChildren();
    // A check temporarily removes the action, but the closed editor keeps
    // the same local work. Returning to editing ends that recovery episode.
    if (state.kind === "allowed" || state.kind === "changed" || !editor?.dirty) retireCopy();
    parent.hidden = false;
    if (state.kind === "allowed") {
      if (!editor) {
        editor = createMapStudio(parent, {
          mountTrigger: false, storage: { base, token, guard: gate },
          onOpenChange: () => {},
        });
      }
      actions.append(button("Open map editor", openEditor));
      if (reopen) {
        reopen = false;
        openEditor();
      }
    } else if (state.kind === "changed") {
      // Never leave the previous account's cached draft/export available.
      editor?.destroy();
      editor = undefined;
      actions.append(button("Return to sign-in", () => location.replace("/studio")));
      return;
    } else if (state.kind !== "checking") {
      editor?.close();
      if (editor?.dirty) {
        copyAction ??= localCopy(editor);
        actions.append(copyAction);
      }
      if (state.kind === "unavailable") actions.append(button("Retry verification", () => {
        reopen = true;
        void gate?.refresh();
      }));
    }
    // Closing an editor has no other effect. Joining needs an explicit action.
    actions.append(button("Enter office", () => {
      if (leave(true)) location.assign("/app");
    }, true));
    actions.append(button(token ? "Sign out / return to sign-in" : "Return to sign-in", () => {
      const ownedToken = token;
      const linkedHr = gate?.linkedHrForLogout() ?? false;
      if (!leave(true)) return;
      // Explicit sign-out of a verified HR owner retires only that owner's
      // local grant. This never enables Studio or logs out another device.
      login.recover("logout", ownedToken ?? undefined, linkedHr);
      token = null;
    }, true));
  }

  function start(profile: JoinSubmission, verifiedHrSession?: true) {
    clear();
    login.hide();
    token = profile.token ?? null;
    reopen = true;
    const ownedToken = token;
    gate = new ManagementAccess(ownedToken, session,
      signal => verifyManagement(base, ownedToken, signal), show, verifiedHrSession);
    void gate.refresh();
  }

  const login = createLogin({ parent: loginRoot, destination: "studio", session, onSubmit: start }, entry.takeLogin());
  window.addEventListener("pagehide", () => {
    retireCopy();
    if (editor?.isOpen) reopen = true;
    editor?.close();
    gate?.suspend();
  });
  window.addEventListener("pageshow", e => {
    if (e.persisted) void gate?.refresh();
  });
  window.addEventListener("storage", () => { gate?.sameAccount(); });
  window.addEventListener("focus", () => { void gate?.refresh(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void gate?.refresh();
  });
  setInterval(() => {
    if (document.visibilityState === "visible") void gate?.refresh();
  }, 60000);
}
