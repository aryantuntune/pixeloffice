// Sign-in presentation. Only the current server-approved controls enter the DOM.
import { AVATAR_IDS, DEPARTMENTS, type AvatarId, type Department } from "@pixeloffice/shared";
import { HrSignIn } from "../hr/credentials";
import { serverHttpBase } from "../net/connection";
import { SignIn, type ExitReason, type JoinSubmission, type SignInScreen } from "../auth/sign-in";
import { signInSource } from "../auth/sign-in-source";
import { loginReturn, tabSession } from "../auth/tab-session";

export type { JoinSubmission };
const STORAGE_KEY = "pixeloffice.login";

/** Palette colors for each avatar swatch (matches the in-game avatar tints). */
const AVATAR_COLORS: Record<AvatarId, string> = {
  ruby: "#c0392b",
  sapphire: "#2e6fd8",
  emerald: "#27ae60",
  amber: "#e67e22",
  violet: "#8e44ad",
  slate: "#7f8c8d",
};

interface SavedProfile {
  name: string;
  department: Department;
  avatarId: AvatarId;
}

function loadSaved(): Partial<SavedProfile> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const value = raw ? JSON.parse(raw) : null;
    if (!value || typeof value !== "object") return {};
    return {
      name: typeof value.name === "string" ? value.name.slice(0, 24) : "",
      department: DEPARTMENTS.includes(value.department) ? value.department : undefined,
      avatarId: AVATAR_IDS.includes(value.avatarId) ? value.avatarId : undefined,
    };
  } catch {
    return {};
  }
}

function save(profile: SavedProfile): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
  } catch {
    /* storage may be unavailable; profile persistence is best-effort */
  }
}

/** Persist an edited profile (from the profile modal) under the same key the
 *  login screen reads, so the next session prefills the user's chosen values. */
export function persistLoginProfile(profile: {
  name: string;
  department: Department;
  avatarId: AvatarId;
}, signedIn = false): void {
  // Only guest profiles are reusable. Keep the avatar preference when a
  // signed-in member edits a profile, never their name or department.
  save(signedIn ? { name: "", department: DEPARTMENTS[0], avatarId: profile.avatarId } : profile);
}

export interface LoginHandle {
  hide(): void;
  recover(reason: ExitReason, token?: string, linkedHr?: boolean): void;
}

export interface LoginOptions {
  parent: HTMLElement;
  onSubmit(opts: JoinSubmission): void;
}

export function createLogin(opts: LoginOptions): LoginHandle {
  const saved = loadSaved();
  let selectedAvatar: AvatarId =
    saved.avatarId && AVATAR_IDS.includes(saved.avatarId) ? saved.avatarId : AVATAR_IDS[0];
  const base = serverHttpBase();
  const hr = new HrSignIn(base);
  const session = tabSession();
  let current: SignInScreen | undefined;
  let joiningOffice = false;
  let rediscover = false;
  const root = opts.parent;
  root.innerHTML = "";

  const card = document.createElement("div");
  card.className = "login-card";

  const title = document.createElement("h1");
  title.className = "login-title";
  title.textContent = "PixelOffice";

  const subtitle = document.createElement("p");
  subtitle.className = "login-subtitle";
  subtitle.setAttribute("role", "status");
  subtitle.setAttribute("aria-live", "polite");
  const content = document.createElement("div");
  card.append(title, subtitle, content);
  root.appendChild(card);

  // Name field
  const nameLabel = document.createElement("label");
  nameLabel.className = "login-label";
  nameLabel.textContent = "Display name";
  const nameInput = document.createElement("input");
  nameInput.className = "login-input";
  nameInput.type = "text";
  nameInput.maxLength = 24;
  nameInput.placeholder = "e.g. Aryan";
  nameInput.value = saved.name ?? "";
  nameLabel.appendChild(nameInput);

  // Department select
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
  if (saved.department && DEPARTMENTS.includes(saved.department)) {
    deptSelect.value = saved.department;
  }
  deptLabel.appendChild(deptSelect);

  // Avatar swatch picker
  const avatarLabel = document.createElement("span");
  avatarLabel.className = "login-label";
  avatarLabel.textContent = "Avatar";
  const swatches = document.createElement("div");
  swatches.className = "login-swatches";

  const swatchEls = new Map<AvatarId, HTMLButtonElement>();
  const syncSwatches = () => {
    for (const [id, el] of swatchEls) {
      el.classList.toggle("selected", id === selectedAvatar);
      el.setAttribute("aria-pressed", id === selectedAvatar ? "true" : "false");
    }
  };
  for (const id of AVATAR_IDS) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "login-swatch";
    sw.style.background = AVATAR_COLORS[id];
    sw.title = id;
    sw.setAttribute("aria-label", id);
    sw.addEventListener("click", () => {
      selectedAvatar = id;
      syncSwatches();
    });
    swatchEls.set(id, sw);
    swatches.appendChild(sw);
  }
  syncSwatches();

  // Submit button
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "login-submit";
  submit.textContent = "Enter Office";

  // Avatar picker; placed in the dev form or above the greytHR button at init.
  const avatarBlock = document.createElement("div");
  avatarBlock.append(avatarLabel, swatches);

  const form = document.createElement("form");
  form.className = "login-form";
  form.append(nameLabel, deptLabel, avatarBlock, submit);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!form.isConnected || root.style.display === "none" || current?.kind !== "methods") return;
    const name = nameInput.value.trim();
    if (!name) {
      subtitle.textContent = "Please enter a display name.";
      nameInput.focus();
      return;
    }
    flow.guest(current, { name, department: deptSelect.value as Department, avatarId: selectedAvatar });
  });

  // greytHR sign-in area (shown only when the server enables greytHR login).
  const greytHrArea = document.createElement("form");
  greytHrArea.method = "post";
  greytHrArea.className = "login-form";
  greytHrArea.style.marginBottom = "8px";

  const gtIdLabel = document.createElement("label");
  gtIdLabel.className = "login-label";
  gtIdLabel.textContent = "Employee No / Login ID";
  const gtIdInput = document.createElement("input");
  gtIdInput.className = "login-input";
  gtIdInput.type = "text";
  gtIdInput.autocomplete = "username";
  gtIdInput.placeholder = "e.g. KCC00000";
  gtIdLabel.appendChild(gtIdInput);

  const gtPwLabel = document.createElement("label");
  gtPwLabel.className = "login-label";
  gtPwLabel.textContent = "Password";
  const gtPwInput = document.createElement("input");
  gtPwInput.className = "login-input";
  gtPwInput.type = "password";
  gtPwInput.autocomplete = "current-password";
  gtPwLabel.appendChild(gtPwInput);

  const gtSubmit = document.createElement("button");
  gtSubmit.type = "submit";
  gtSubmit.className = "login-submit";
  gtSubmit.textContent = "Sign in with greytHR";

  const setGreytHrBusy = (busy: boolean) => {
    gtIdInput.disabled = gtPwInput.disabled = gtSubmit.disabled = busy;
    gtSubmit.textContent = busy ? "Signing in\u2026" : "Sign in with greytHR";
  };
  greytHrArea.append(gtIdLabel, gtPwLabel, gtSubmit);
  const resetHr = () => {
    hr.cancel();
    gtIdInput.value = gtPwInput.value = "";
    setGreytHrBusy(false);
  };

  greytHrArea.addEventListener("submit", event => {
    event.preventDefault();
    const view = current;
    if (view?.kind !== "methods" || view.methods.type !== "hr" || gtSubmit.disabled ||
        !greytHrArea.isConnected || root.style.display === "none") return;
    const request = hr.submit(gtIdInput.value, gtPwInput.value, view.methods.subdomain);
    gtIdInput.value = gtPwInput.value = "";
    setGreytHrBusy(true);
    subtitle.textContent = "Checking your greytHR sign-in…";
    void request.then(result => {
      if (current !== view || !greytHrArea.isConnected || !result) return;
      if (typeof result === "string") {
        resetHr();
        subtitle.textContent = result;
        gtIdInput.focus();
        return;
      }
      flow.hr(view, result);
    });
  });

  function button(label: string, action: () => void, style = "") {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "login-submit " + style;
    el.textContent = label;
    el.addEventListener("click", action);
    return el;
  }

  function show(view: SignInScreen) {
    current = view;
    resetHr();
    root.style.display = "";
    content.replaceChildren();
    card.scrollTop = 0;
    if (view.kind === "checking" || view.kind === "joining") {
      subtitle.textContent = view.kind === "checking" ? "Checking sign-in options…" : "Connecting…";
      return;
    }
    const actions = document.createElement("div");
    actions.className = "login-form";
    if (view.kind === "problem") {
      subtitle.textContent = view.message;
      const retry = button("Try again", () => flow.retry(view));
      actions.append(retry);
      if (view.canSwitch) actions.append(button("Use another account", () => flow.switchAccount(view), "login-secondary"));
      content.append(actions);
      retry.focus({ preventScroll: true });
      return;
    }
    const { methods, note } = view;
    if (methods.type === "hr") {
      subtitle.textContent = note ?? "Sign in with your greytHR account";
      greytHrArea.insertBefore(avatarBlock, gtSubmit);
      content.append(greytHrArea);
      gtIdInput.focus({ preventScroll: true });
      return;
    }

    const { providers, guest } = methods;
    subtitle.textContent = note ?? (providers.length ? "Sign in with your work account" : "Step into the office");
    if (providers.length) {
      for (const provider of providers) {
        actions.append(button("Sign in with " + provider.label, () => flow.authorize(view, provider),
          "login-provider login-" + provider.id));
      }
      content.append(actions);
      if (guest) {
        const divider = document.createElement("p");
        divider.className = "login-divider";
        divider.textContent = "or continue as a guest";
        content.append(divider);
      }
    }
    if (guest) {
      form.insertBefore(avatarBlock, submit);
      content.append(form);
    }
    (actions.querySelector("button") ?? nameInput).focus({ preventScroll: true });
  }

  const flow = new SignIn(signInSource(base), session, {
    show, avatar: () => selectedAvatar,
    authorize: provider => location.assign(base + "/api/auth/" + provider.id + "/login"),
    join(profile) {
      joiningOffice = true;
      if (!profile.token) save(profile);
      else persistLoginProfile(profile, true);
      opts.onSubmit(profile);
    },
  });

  window.addEventListener("pagehide", () => {
    resetHr();
    if (!current || joiningOffice) return;
    rediscover = true;
    flow.hide();
    content.replaceChildren();
    current = undefined;
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted || !rediscover) return;
    rediscover = false;
    flow.discover();
  });

  flow.open(loginReturn(location.hash, () => {
    history.replaceState(null, "", location.pathname + location.search);
  }));
  return {
    hide() {
      resetHr();
      flow.hide();
      joiningOffice = rediscover = false;
      current = undefined;
      root.style.display = "none";
      content.replaceChildren();
    },
    recover(reason, token, linkedHr) {
      joiningOffice = rediscover = false;
      if (token || reason === "logout") {
        nameInput.value = "";
        deptSelect.value = DEPARTMENTS[0];
        selectedAvatar = AVATAR_IDS[0];
        syncSwatches();
      }
      flow.recover(reason, token, linkedHr);
    },
  };
}
