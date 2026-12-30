// Sign-in presentation. Only the current server-approved controls enter the DOM.
import { createAvatarChoice } from "./avatar-choice";
import { AVATAR_IDS, DEPARTMENTS, type AvatarId, type Department } from "@pixeloffice/shared";
import { HrSignIn } from "../hr/credentials";
import { serverHttpBase } from "../net/http-base";
import { SignIn, type ExitReason, type JoinSubmission, type SignInScreen } from "../auth/sign-in";
import { signInSource } from "../auth/sign-in-source";
import { loginReturn, tabSession, type TabSession } from "../auth/tab-session";
import { studioLoginReturn, studioSignInUrl } from "../auth/studio-return";
import { loadPreferences, persistLoginProfile } from "../auth/guest-preferences";

export type { JoinSubmission };

export const GREYTHR_STUDIO_GUIDANCE =
  "With greytHR, sign in to the office first. Office managers can open Map Studio there.";

export interface LoginHandle {
  hide(): void;
  setJoinDelay(reload?: () => void): void;
  recover(reason: ExitReason, token?: string, linkedHr?: boolean): void;
}

export interface LoginOptions {
  parent: HTMLElement;
  destination?: "studio";
  session?: TabSession;
  onSubmit(opts: JoinSubmission, verifiedHrSession?: true): void;
}

export function createLogin(opts: LoginOptions): LoginHandle {
  const saved = loadPreferences();
  let selectedAvatar = saved.avatarId;
  const base = serverHttpBase();
  const hr = new HrSignIn(base);
  const session = opts.session ?? tabSession();
  const standalone = opts.destination === "studio";
  let current: SignInScreen | undefined;
  let joiningOffice = false;
  const root = opts.parent;
  root.innerHTML = "";
  root.classList.add("po-entry-login");
  const frame = document.createElement("div");
  frame.className = "po-entry-frame";
  const illustration = document.createElement("aside");
  illustration.className = "po-entry-art";
  // Static artwork only. No identity, session status, or live activity is implied.
  illustration.innerHTML = `<a class="po-brand" href="/" tabindex="0" aria-label="Pixel Office home"><i class="po-mark" aria-hidden="true"></i>Pixel Office</a>
    <div class="po-entry-picture" aria-hidden="true"></div>
    <div class="po-entry-caption"><span class="po-kicker">Office studies / 01</span><strong>Golden hour</strong><small>Concept illustration</small></div>`;
  const desktopBrand = illustration.querySelector("a")!;
  const mobileBrand = document.createElement("a");
  mobileBrand.className = "po-brand po-mobile-brand";
  mobileBrand.href = "/";
  mobileBrand.tabIndex = 0;
  mobileBrand.setAttribute("aria-label", "Pixel Office home");
  mobileBrand.innerHTML = '<i class="po-mark" aria-hidden="true"></i>Pixel Office';

  const card = document.createElement("div");
  card.className = "login-card";

  const title = document.createElement("h1");
  title.className = "login-title";

  const subtitle = document.createElement("p");
  subtitle.className = "login-subtitle";
  subtitle.setAttribute("role", "status");
  subtitle.setAttribute("aria-live", "polite");
  const content = document.createElement("div");
  const desk = document.createElement("p");
  desk.className = "po-kicker";
  desk.textContent = standalone ? "Workspace design" : "Welcome desk";
  card.append(mobileBrand, desk, title, subtitle, content);
  frame.append(illustration, card);
  root.appendChild(frame);
  const alternate = document.createElement("a");
  alternate.className = "login-destination";
  // WebKit can skip ordinary links when tabbing between form controls.
  alternate.tabIndex = 0;
  alternate.href = standalone ? "/app" : "/studio";
  alternate.textContent = standalone ? "Enter office instead" : "Open Map Studio";

  // Name field
  const nameField = document.createElement("div");
  nameField.className = "login-label";
  const caption = document.createElement("span");
  const nameLabel = document.createElement("label");
  nameLabel.textContent = "Display name";
  const required = document.createElement("span");
  required.setAttribute("aria-hidden", "true"); // conveyed through aria-required
  required.textContent = " (required)";
  caption.append(nameLabel, required);
  const nameInput = document.createElement("input");
  nameLabel.htmlFor = nameInput.id = "office-display-name";
  nameInput.className = "login-input";
  nameInput.type = "text";
  nameInput.maxLength = 24;
  nameInput.setAttribute("aria-required", "true");
  nameInput.setAttribute("autocomplete", "nickname");
  nameInput.placeholder = "Your name";
  nameInput.value = saved.guest?.name ?? "";
  nameField.append(caption, nameInput);

  // Keep the error by its field and preserve the server's sign-in notice above.
  const nameError = document.createElement("span");
  nameError.className = "po-field-error";
  nameError.id = "office-name-error";
  nameError.setAttribute("role", "alert");
  nameError.hidden = true;
  nameField.append(nameError);

  // Reuse the card's native scrolling. A focus that stays on the same input
  // won't scroll again when validation adds a line or the keyboard opens.
  function revealFocus() {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !card.contains(active) || card.scrollHeight <= card.clientHeight) return;
    const target = active === nameInput && nameField.offsetHeight <= card.clientHeight ? nameField : active;
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  card.addEventListener("focusin", revealFocus);

  // The soft keyboard can shrink the visible area without resizing the
  // layout viewport. Leave pinch zoom and panning under browser control.
  function fitEntry() {
    const viewport = window.visualViewport;
    const visible = viewport?.scale === 1 ? viewport : null;
    const height = visible?.height ?? window.innerHeight;
    // Apply both breakpoints here. A width media query can hide the focused
    // Home link and blur it before the browser delivers the resize event.
    const focused = document.activeElement;
    const narrow = window.innerWidth <= 760;
    const short = height <= 480;
    root.classList.toggle("po-narrow-entry", narrow);
    root.classList.toggle("po-short-entry", short);
    // Keep the image URL out of the initial style until the card actually fits.
    illustration.toggleAttribute("data-show-picture", !narrow && !short);
    root.style.setProperty("--po-entry-height", height + "px");
    root.style.top = (visible?.offsetTop ?? 0) + "px";
    if (focused === desktopBrand || focused === mobileBrand) {
      // Width can keep the compact link visible when the keyboard closes.
      const home = short || narrow ? mobileBrand : desktopBrand;
      if (home !== focused) home.focus({ preventScroll: true });
    }
    if (!viewport || visible) revealFocus();
  }
  function startFitting() {
    window.addEventListener("resize", fitEntry);
    window.visualViewport?.addEventListener("resize", fitEntry);
    window.visualViewport?.addEventListener("scroll", fitEntry);
  }
  function stopFitting() {
    illustration.removeAttribute("data-show-picture");
    window.removeEventListener("resize", fitEntry);
    window.visualViewport?.removeEventListener("resize", fitEntry);
    window.visualViewport?.removeEventListener("scroll", fitEntry);
  }

  const clearNameError = () => {
    nameError.hidden = true;
    nameError.textContent = "";
    nameInput.removeAttribute("aria-invalid");
    nameInput.removeAttribute("aria-describedby");
  };
  nameInput.addEventListener("input", () => {
    if (!nameError.hidden && nameInput.value.trim()) clearNameError();
  });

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
  if (saved.guest) deptSelect.value = saved.guest.department;
  deptLabel.appendChild(deptSelect);

  // Appearance picker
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

  // Submit button
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "login-submit";
  submit.textContent = "Enter Office";

  // Avatar picker; placed in the dev form or above the greytHR button at init.
  const avatarBlock = document.createElement("div");
  avatarBlock.append(avatarLabel, swatches);

  const form = document.createElement("form");
  form.className = "login-form po-guest-form";
  form.append(nameField, deptLabel, avatarBlock, submit);
  form.addEventListener("submit", event => {
    event.preventDefault();
    if (!form.isConnected || root.style.display === "none" || current?.kind !== "methods") return;
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.setAttribute("aria-invalid", "true");
      nameInput.setAttribute("aria-describedby", nameError.id);
      nameError.hidden = false;
      nameError.textContent = "Please enter a display name.";
      if (document.activeElement === nameInput) revealFocus();
      else nameInput.focus();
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
    if (!current) startFitting();
    current = view;
    clearNameError();
    card.dataset.view = view.kind;
    title.textContent = view.kind === "incompatible" ? "Office update needed" :
      standalone ? "Enter Map Studio" : "Enter your office";
    if (view.kind === "incompatible") alternate.remove();
    else if (!alternate.parentElement) card.append(alternate);
    subtitle.removeAttribute("tabindex");
    resetHr();
    root.style.display = "";
    content.replaceChildren();
    card.scrollTop = 0;
    fitEntry();
    if (view.kind === "checking" || view.kind === "joining") {
      subtitle.textContent = view.kind === "checking" ? "Checking sign-in options…" : standalone ? "Verifying management access…" : "Connecting…";
      return;
    }
    const actions = document.createElement("div");
    actions.className = "login-form";
    if (view.kind === "incompatible") {
      subtitle.textContent = "Refresh to load a newer version of the app. If this keeps happening, contact your office admin.";
      const refresh = button("Refresh office", () => {
        if (flow.canRefresh(view)) location.reload();
      });
      refresh.addEventListener("keydown", event => {
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      });
      actions.append(refresh);
      content.append(actions);
      subtitle.tabIndex = -1;
      subtitle.focus();
      return;
    }
    if (view.kind === "company") {
      subtitle.textContent = "Finish signing in using the new window. If you closed it, cancel here to try again.";
      const cancel = button("Cancel sign-in", () => flow.cancelCompany(view), "login-secondary");
      content.append(cancel);
      cancel.focus({ preventScroll: true });
      return;
    }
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
      if (standalone) {
        subtitle.textContent = GREYTHR_STUDIO_GUIDANCE;
        alternate.focus({ preventScroll: true });
        return;
      }
      subtitle.textContent = note ?? "Sign in with your greytHR account";
      if (!standalone) greytHrArea.insertBefore(avatarBlock, gtSubmit);
      content.append(greytHrArea);
      gtIdInput.focus({ preventScroll: true });
      return;
    }

    const { providers, guest, company } = methods;
    subtitle.textContent = note ?? (providers.length ? "Sign in with your work account" : standalone ? "Design your office without taking a seat." : "Choose how your teammates will see you.");
    if (company) {
      if (company === "unavailable") {
        subtitle.textContent = note ?? "Company sign-in is unavailable. You can still use another sign-in method.";
      } else {
        subtitle.textContent = note ?? "Your company’s sign-in page will open in a new window.";
        actions.append(button(company === "email" ? "Continue with email" : "Continue with company SSO",
          () => { void flow.company(view); }));
      }
    }
    if (providers.length || company) {
      for (const provider of providers) {
        actions.append(button("Sign in with " + provider.label, () => flow.authorize(view, provider),
          "login-provider login-" + provider.id));
      }
      content.append(actions);
      if (guest) {
        const divider = document.createElement("p");
        divider.className = "login-divider";
        divider.textContent = standalone ? "or use development mode" : "or continue as a guest";
        content.append(divider);
      }
    }
    if (guest) {
      if (standalone) {
        actions.append(button("Open Map Studio in development mode", () =>
          flow.guest(view, { name: "Studio", department: DEPARTMENTS[0], avatarId: AVATAR_IDS[0] })));
        content.append(actions);
      } else {
        form.insertBefore(avatarBlock, submit);
        content.append(form);
      }
    }
    (actions.querySelector("button") ?? nameInput).focus({ preventScroll: true });
  }

  const flow = new SignIn(signInSource(base), session, {
    show, avatar: () => selectedAvatar,
    resetGuest() {
      nameInput.value = "";
      deptSelect.value = DEPARTMENTS[0];
      selectedAvatar = AVATAR_IDS[0];
      syncSwatches();
    },
    authorize: provider => {
      const url = base + "/api/auth/" + provider.id + "/login";
      location.assign(standalone ? studioSignInUrl(url, sessionStorage) : url);
    },
    join(profile, verifiedHrSession) {
      joiningOffice = true;
      if (!standalone && !profile.token) persistLoginProfile(profile, false);
      if (standalone && verifiedHrSession) opts.onSubmit(profile, true);
      else opts.onSubmit(profile);
    },
  });

  window.addEventListener("pagehide", () => {
    resetHr();
    stopFitting();
    if (!current || joiningOffice) return;
    flow.suspend();
    content.replaceChildren();
    current = undefined;
  });
  window.addEventListener("pageshow", event => {
    if (!event.persisted) return;
    // A pending join keeps its card. Other screens are rebuilt by restore().
    if (current) {
      startFitting();
      fitEntry();
    }
    flow.restore();
  });

  const strip = () => history.replaceState(null, "", location.pathname + location.search);
  flow.open(standalone ? studioLoginReturn(location.hash, strip, session) : loginReturn(location.hash, strip));
  return {
    setJoinDelay(reload) {
      const view = current;
      if (standalone || !joiningOffice || view?.kind !== "joining") return;
      content.replaceChildren();
      subtitle.textContent = reload
        ? "Connecting is taking longer than usual. You can wait here or reload the page."
        : "Connecting…";
      if (reload) {
        const refresh = button("Reload page", () => {
          if (current === view && content.contains(refresh)) reload();
        });
        content.append(refresh);
      }
      fitEntry();
    },
    hide() {
      stopFitting();
      resetHr();
      flow.hide();
      joiningOffice = false;
      current = undefined;
      root.style.display = "none";
      content.replaceChildren();
    },
    recover(reason, token, linkedHr) {
      joiningOffice = false;
      flow.recover(reason, token, linkedHr);
    },
  };
}
