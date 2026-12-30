// Profile modal (opened by double-clicking your own avatar): edit display name,
// department, and avatar. Returns the edit via onSave/onLogout; no logic here.

import { createAvatarChoice } from "./avatar-choice";
import { revealFocusedControl, watchControlVisibility } from "./control-visibility";
import { AVATAR_IDS, DEPARTMENTS, type AvatarId, type Department } from "@pixeloffice/shared";

export interface ProfileDraft {
  name: string;
  department: Department;
  avatarId: AvatarId;
}

export interface ProfileModalOptions {
  parent: HTMLElement;
  /** The menu item disappears on activation. Its visible trigger owns the return. */
  opener?: HTMLElement;
  fallbackFocus?(): HTMLElement | null;
  current: ProfileDraft;
  account?: { id: string; eligible: boolean };
  onSave(profile: ProfileDraft): void;
  confirmLogout?(): boolean;
  /** Return to sign-in, ending a linked greytHR session where available. */
  onLogout?(): void;
}

interface ProfileModalHandle {
  readonly dirty: boolean;
  destroy(): void;
}

/** Own one modal until it closes or the session ends. */
export class ProfileEditor {
  private modal?: ProfileModalHandle;

  constructor(private onOpenChange: (open: boolean) => void, private onDiscard: () => void) {}

  open(opts: ProfileModalOptions): void {
    if (this.modal || !opts.parent.isConnected) return;
    this.modal = openProfileModal(opts, () => {
      this.modal = undefined;
      this.onOpenChange(false);
    });
    this.onOpenChange(true);
  }

  endSession(): void {
    const dirty = this.modal?.dirty;
    this.modal?.destroy();
    if (dirty) this.onDiscard();
  }
}

/** The authenticated user can share only this ID with their administrator.
 * The value comes from the private welcome and never enters profile updates. */
function accountDetails(account: NonNullable<ProfileModalOptions["account"]>): HTMLDetailsElement {
  const details = document.createElement("details");
  details.className = "profile-account";
  const label = document.createElement("summary");
  label.textContent = "Account ID";
  const note = document.createElement("p");
  details.append(label, note);
  if (!account.eligible) {
    note.textContent = "This sign-in cannot be used for an ID-based role. Ask your administrator to check your sign-in provider.";
    return details;
  }
  note.textContent = "Share this ID privately with your office administrator to request access.";
  const row = document.createElement("div");
  const id = document.createElement("input");
  id.type = "text";
  id.readOnly = true;
  id.value = account.id;
  id.spellcheck = false;
  id.autocomplete = "off";
  id.setAttribute("aria-label", "Your account ID");
  id.addEventListener("click", () => id.select());
  id.addEventListener("keydown", event => {
    if (event.key === "Enter") event.preventDefault();
  });
  const copy = document.createElement("button");
  copy.type = "button";
  copy.textContent = "Copy ID";
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  copy.addEventListener("click", async () => {
    if (!details.isConnected || !details.open) return;
    const from = document.activeElement;
    try {
      await navigator.clipboard.writeText(account.id);
      status.textContent = "Account ID copied.";
    } catch {
      if (!details.isConnected || !details.open) return;
      if (document.activeElement !== from) {
        status.textContent = "Select the account ID and copy it manually.";
        return;
      }
      id.focus();
      id.select();
      status.textContent = "Copy the selected ID manually.";
    }
  });
  row.append(id, copy);
  details.append(row, status);
  return details;
}

function focusTarget(target?: HTMLElement | null): boolean {
  if (!target?.isConnected || target.closest("[hidden], [inert], :disabled") ||
      target.checkVisibility?.({ checkVisibilityCSS: true, checkOpacity: true }) === false) return false;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

function openProfileModal(opts: ProfileModalOptions, onClose: () => void): ProfileModalHandle {
  let closed = false;

  let selectedAvatar: AvatarId = AVATAR_IDS.includes(opts.current.avatarId)
    ? opts.current.avatarId
    : AVATAR_IDS[0];

  // --- overlay + card ---
  const overlay = document.createElement("dialog");
  overlay.className = "profile-overlay";

  const card = document.createElement("div");
  card.className = "login-card";

  const title = document.createElement("h1");
  title.id = "profile-editor-title";
  overlay.setAttribute("aria-labelledby", title.id);
  title.className = "login-title";
  title.style.fontSize = "20px";
  title.textContent = "Edit profile";

  const subtitle = document.createElement("p");
  subtitle.className = "login-subtitle";
  subtitle.textContent = "Update your name, department, and avatar";

  // Name
  const nameLabel = document.createElement("label");
  nameLabel.className = "login-label";
  nameLabel.textContent = "Display name";
  const nameInput = document.createElement("input");
  nameInput.className = "login-input";
  nameInput.type = "text";
  nameInput.autofocus = true;
  nameInput.maxLength = 24;
  nameInput.value = opts.current.name;
  nameLabel.appendChild(nameInput);

  // Department (dropdown — fixes a greytHR mismatch)
  const deptLabel = document.createElement("label");
  deptLabel.className = "login-label";
  deptLabel.textContent = "Department";
  const deptSelect = document.createElement("select");
  deptSelect.className = "login-select";
  for (const d of DEPARTMENTS) {
    const o = document.createElement("option");
    o.value = d;
    o.textContent = d;
    deptSelect.appendChild(o);
  }
  deptSelect.value = DEPARTMENTS.includes(opts.current.department)
    ? opts.current.department
    : DEPARTMENTS[0];
  deptLabel.appendChild(deptSelect);

  // Avatar (color & style)
  const avatarLabel = document.createElement("span");
  avatarLabel.className = "login-label";
  avatarLabel.textContent = "Choose your avatar";
  const swatches = document.createElement("div");
  swatches.className = "login-swatches";
  swatches.setAttribute("role", "group");
  swatches.setAttribute("aria-label", avatarLabel.textContent);
  const swatchEls = new Map<AvatarId, HTMLButtonElement>();
  const syncSwatches = () => {
    for (const [id, el] of swatchEls) {
      el.classList.toggle("selected", id === selectedAvatar);
      el.setAttribute("aria-pressed", id === selectedAvatar ? "true" : "false");
    }
  };
  for (const id of AVATAR_IDS) {
    const sw = createAvatarChoice(id);
    sw.addEventListener("click", () => {
      selectedAvatar = id;
      syncSwatches();
    });
    swatchEls.set(id, sw);
    swatches.appendChild(sw);
  }
  syncSwatches();

  // Actions
  const actions = document.createElement("div");
  Object.assign(actions.style, { display: "flex", gap: "8px", marginTop: "12px" });

  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "login-submit profile-cancel";
  cancel.textContent = "Cancel";

  const save = document.createElement("button");
  save.type = "submit";
  save.className = "login-submit";
  save.style.flex = "1";
  save.textContent = "Save";

  actions.append(cancel, save);

  // Return to the configured sign-in choices.
  const logout = document.createElement("button");
  logout.type = "button";
  logout.className = "login-submit profile-logout";
  logout.style.marginTop = "4px";
  logout.textContent = "Log out";
  logout.addEventListener("click", () => {
    if (closed) return;
    if (opts.confirmLogout?.() === false) {
      logout.focus();
      return;
    }
    close(false);
    opts.onLogout?.();
  });

  const form = document.createElement("form");
  form.className = "login-form";
  form.append(nameLabel, deptLabel, avatarLabel, swatches);
  if (opts.account) form.append(accountDetails(opts.account));
  form.append(actions, logout);

  card.append(title, subtitle, form);
  overlay.appendChild(card);
  opts.parent.appendChild(overlay);

  const stop = watchControlVisibility(overlay, undefined, card);
  const close = (restore = true) => {
    if (closed) return;
    closed = true;
    stop();
    // Removing the dialog directly avoids the browser refocusing a previous
    // session, a hidden menu item or a control active before a scene gesture.
    overlay.remove();
    onClose();
    if (restore && document.activeElement === document.body && !focusTarget(opts.opener)) {
      focusTarget(opts.fallbackFocus?.());
    }
  };
  overlay.addEventListener("cancel", e => {
    if (e.target !== overlay || e.defaultPrevented) return;
    e.preventDefault();
    close();
  });
  overlay.addEventListener("close", () => close());
  overlay.addEventListener("keydown", e => {
    if (closed || !(e.target instanceof Element) || e.target.closest("dialog") !== overlay) return;
    // The office must not capture the editor's native typing and activation keys.
    e.stopPropagation();
    if (e.defaultPrevented || e.isComposing) return;
    if (e.repeat && (e.key === "Escape" || e.key === "Enter" ||
        (e.key === " " && e.target instanceof HTMLButtonElement))) e.preventDefault();
    // Only wrap the two edges. Native Tab order includes the account details
    // as they expand, the select and every avatar choice.
    if (e.key === "Tab" && (e.target === overlay || e.target === (e.shiftKey ? nameInput : logout))) {
      e.preventDefault();
      (e.shiftKey ? logout : nameInput).focus();
    }
  });
  overlay.addEventListener("focusin", () => revealFocusedControl(overlay, undefined, card));
  let backdrop = false;
  overlay.addEventListener("pointerdown", e => { backdrop = e.target === overlay; });
  overlay.addEventListener("click", e => {
    if (backdrop && e.target === overlay) close();
    backdrop = false;
  });
  cancel.addEventListener("click", () => close());

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    if (closed) return;
    const name = nameInput.value.trim().slice(0, 24) || opts.current.name;
    opts.onSave({
      name,
      department: deptSelect.value as Department,
      avatarId: selectedAvatar,
    });
    close();
  });

  overlay.showModal();
  nameInput.focus();
  nameInput.select();
  return {
    get dirty() {
      return nameInput.value !== opts.current.name || deptSelect.value !== opts.current.department ||
        selectedAvatar !== opts.current.avatarId;
    },
    destroy: () => close(false),
  };
}
