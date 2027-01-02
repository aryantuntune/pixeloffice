import "./public-policy.css";
import type { PublicRoute } from "./public-routes";

const YEAR = new Date().getFullYear();
const SUPPORT_EMAIL = "support@pixeloffice.app";
const LOGO = "/logo.png";
const HERO = "/image.png";
const GOLDEN_HOUR = "/pixel-office-golden-hour-og.png";
const WORKPLACE_MAP = "/pixel-office-workplace-map-og.png";
const OFFICE_OG = "/pixel-office-og.png";
const DEFAULT_SITE_ORIGIN = "https://pixeloffice.app";
const DESCRIPTION =
  "A multiplayer virtual office for presence, meetings, and social interaction without surveillance.";

export function landingAssetPaths(): string[] {
  return [LOGO, HERO, GOLDEN_HOUR, WORKPLACE_MAP, OFFICE_OG];
}

export interface PublicSeo {
  title: string;
  description: string;
  canonical: string;
  ogImage: string;
}

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return DEFAULT_SITE_ORIGIN;
  }
}

function routePath(route: PublicRoute): string {
  if (route === "landing") return "/";
  return `/${route}`;
}

export function publicSeoForRoute(
  route: PublicRoute,
  origin = DEFAULT_SITE_ORIGIN,
): PublicSeo {
  const base = normalizeOrigin(origin);
  const path = routePath(route);
  return {
    title:
      route === "landing"
        ? "Pixel Office"
        : route === "privacy"
          ? "Privacy Policy | Pixel Office"
          : "Terms and Conditions | Pixel Office",
    description: DESCRIPTION,
    canonical: `${base}${path}`,
    ogImage: `${base}${route === "landing" ? GOLDEN_HOUR : OFFICE_OG}`,
  };
}

function header(route: PublicRoute): string {
  const home = route === "landing";
  const links = home
    ? `<a class="po-nav-link" href="#field-guide">Field guide</a>
       <a class="po-nav-link po-nav-studio" href="#studio-note"><span>Map </span>Studio</a>`
    : `<a class="po-nav-link" href="/privacy"${route === "privacy" ? ' aria-current="page"' : ""}>Privacy</a>
       <a class="po-nav-link" href="/terms"${route === "terms" ? ' aria-current="page"' : ""}>Terms</a>`;
  return `
    <a class="po-skip" href="#${home ? "office-intro" : "policy"}">Skip to content</a>
    <header class="po-nav po-wrap">
      <a class="po-brand" href="/" aria-label="Pixel Office home"><i class="po-mark" aria-hidden="true"></i>Pixel Office</a>
      <nav aria-label="Main navigation">
        ${links}
        <a class="po-button po-button-small" href="/app">Enter Office <span class="po-arrow" aria-hidden="true"></span></a>
      </nav>
    </header>
  `;
}

function footer(): string {
  return `
    <footer class="po-foot po-wrap">
      <span>© ${YEAR} Pixel Office</span>
      <a href="/privacy">Privacy</a>
      <a href="/terms">Terms</a>
      <a href="/app">Enter Office</a>
    </footer>
  `;
}

/** The illustrated plates are concept art, never a live roster or an office screenshot. */
function landing(): string {
  return `
    <div class="po-entry">
      ${header("landing")}
      <main id="office-intro">
        <section class="po-hero po-wrap" aria-labelledby="po-welcome">
          <div class="po-intro">
            <p class="po-kicker"><span class="po-key" aria-hidden="true"></span> A virtual workplace</p>
            <h1 id="po-welcome">A little closer,<br/><em>even apart.</em></h1>
            <p class="po-lead">Find your teammates, join a meeting, or catch up over coffee in a shared pixel office. You choose when to connect.</p>
            <a class="po-button" href="/app">Enter Office <span class="po-arrow" aria-hidden="true"></span></a>
          </div>
          <figure class="po-plate">
            <div class="po-image"><img src="${GOLDEN_HOUR}" width="1672" height="941" alt="An illustrated cutaway of a timber office with glass meeting rooms and a lounge at sunset." fetchpriority="high" /></div>
            <figcaption><span><b>01</b> The office at golden hour</span><span>Concept illustration</span></figcaption>
          </figure>
        </section>
        <section class="po-guide po-wrap" id="field-guide" aria-labelledby="po-guide-heading">
          <div class="po-rule"><p class="po-kicker">Field guide / 01</p><span aria-hidden="true"></span></div>
          <h2 id="po-guide-heading">Life around the office</h2>
          <div class="po-guides">
            <article><span class="po-index">01 / Presence</span><h3>Know who's around.</h3><p>See whether a teammate is available, in a meeting, or focusing before you interrupt. Open My desk to arrange a personal desk illustration for this session.</p></article>
            <article><span class="po-index">02 / Meetings</span><h3>Join on your terms.</h3><p>Choose Join when you’re ready. A meeting invitation never moves your avatar or switches on your camera.</p></article>
            <article><span class="po-index">03 / Social spaces</span><h3>Take a break together.</h3><p>Play a game in the lounge or join your teammates for a coffee break. Where there’s a Window Weave table, solve an untimed stained-glass puzzle together. Passing a desk doesn’t start a call.</p></article>
          </div>
        </section>
        <section class="po-workshop po-wrap" id="studio-note" aria-labelledby="po-workshop-heading">
          <figure><img width="1672" height="941" alt="Office concept illustration with a furnished lounge, meeting tables, and greenery."/><figcaption>02 / Workspace study · Concept illustration</figcaption></figure>
          <div><p class="po-kicker">Field guide / 02</p><h2 id="po-workshop-heading">Make room for your team.</h2><p>Map Studio lets office managers arrange floors, rooms, and furniture in a draft, then preview changes before publishing.</p>
            <a class="po-textlink" href="/studio">Open Map Studio <span class="po-arrow" aria-hidden="true"></span></a>
            <small>Management access required. With greytHR, enter the office first.</small>
            <details class="po-starter">
              <summary>See the starter office</summary>
              <div class="po-starter-status" role="status">Loading starter-office sample…</div>
              <figure class="po-starter-figure" hidden>
                <figcaption>Starter-office sample · Ground Floor, Lobby Lounge <span>Fixed shipped layout, not a live office.</span></figcaption>
              </figure>
            </details></div>
        </section>
        <section class="po-privacy po-wrap"><p class="po-kicker">Our ground rule</p><h2>Presence, not surveillance.</h2><p>No screenshots, activity rankings, or movement history. Your workspace is for finding people, not measuring them.</p><a class="po-textlink" href="/privacy">Read our privacy policy <span class="po-arrow" aria-hidden="true"></span></a></section>
      </main>
      ${footer()}
    </div>
  `;
}

function legalPage(route: "privacy" | "terms"): string {
  const isPrivacy = route === "privacy";
  return `
    <div class="po-entry po-policy">
      ${header(route)}
      <main id="policy" class="po-wrap" tabindex="-1">
        <article aria-labelledby="policy-title">
          <p class="po-kicker">Last updated: <time datetime="2026-06-12">June 12, 2026</time></p>
          <h1 id="policy-title">${isPrivacy ? "Privacy Policy" : "Terms and Conditions"}</h1>
          ${isPrivacy ? privacyContent() : termsContent()}
        </article>
      </main>
      ${footer()}
    </div>
  `;
}

function privacyContent(): string {
  return `
    <section>
      <h2>What Pixel Office is</h2>
      <p>Pixel Office is a multiplayer virtual office for team presence, meetings, and social interaction. The map is a visualization layer, not a monitoring tool.</p>
    </section>
    <section>
      <h2>Information we use</h2>
      <p>We may use your account identity, display profile, explicit status selections, calendar meeting metadata you connect, meeting participation actions, and session connection state to run the office.</p>
    </section>
    <section>
      <h2>Google Calendar</h2>
      <p>If you connect Google Calendar, Pixel Office reads calendar event metadata needed to show current or upcoming meetings, presence, participant context, and available Meet links. You can disconnect the grant.</p>
    </section>
    <section>
      <h2>What we do not collect</h2>
      <p>Pixel Office does not collect keystrokes, mouse movement, screenshots, IDE activity, productivity scores, activity rankings, or historical who-was-where-when trails.</p>
    </section>
    <section>
      <h2>Optional integrations</h2>
      <p>Integrations such as Google Calendar, Microsoft, greytHR, Postgres, and Redis are optional and degrade gracefully when unconfigured or unavailable.</p>
    </section>
    <section>
      <h2>Contact</h2>
      <p>For privacy questions, contact <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    </section>
  `;
}

function termsContent(): string {
  return `
    <section>
      <h2>Use of the service</h2>
      <p>Pixel Office is provided for team collaboration, presence, meetings, and social interaction. Use it respectfully and only with accounts you are authorized to use.</p>
    </section>
    <section>
      <h2>Human agency</h2>
      <p>Joining meetings, events, attendance actions, and floor-sync actions are explicit user actions. Do not use Pixel Office to impersonate others or automate actions on their behalf.</p>
    </section>
    <section>
      <h2>Integrations</h2>
      <p>External integrations may be enabled by your organization. Their availability is not guaranteed, and Pixel Office should continue to operate when integrations are unavailable.</p>
    </section>
    <section>
      <h2>Privacy boundaries</h2>
      <p>You may not use Pixel Office to add surveillance behavior such as keystroke logging, mouse tracking, screenshots, productivity ranking, or historical movement tracking.</p>
    </section>
    <section>
      <h2>Contact</h2>
      <p>For terms questions, contact <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
    </section>
  `;
}

const previews = new WeakMap<HTMLElement, IntersectionObserver>();

function stopWatching(root: HTMLElement): void {
  previews.get(root)?.disconnect();
  previews.delete(root);
}

function landingTarget(root: HTMLElement): HTMLElement | null {
  if (!location.hash) return null;
  let id: string;
  try {
    id = decodeURIComponent(location.hash.slice(1));
  } catch {
    return null;
  }
  const target = document.getElementById(id);
  return target !== root && root.contains(target) ? target : null;
}

/** A native disclosure owns its local, one-shot lazy sample. A switched
 * public page must not receive the completed sample of a retired disclosure. */
function mountStarterSample(root: HTMLElement): void {
  const details = root.querySelector<HTMLDetailsElement>(".po-starter")!;
  const status = details.querySelector<HTMLElement>(".po-starter-status")!;
  const figure = details.querySelector<HTMLElement>(".po-starter-figure")!;
  let requested = false;
  const current = () => details.isConnected && root.contains(details);
  const unavailable = () => {
    if (!current()) return;
    figure.hidden = true;
    status.hidden = false;
    status.textContent = "Starter-office preview unavailable";
  };
  details.addEventListener("toggle", () => {
    if (!details.open || requested || !current()) return;
    requested = true;
    void import("./starter-office-sample").then(module => {
      if (!current()) return;
      const canvas = module.renderStarterOfficeSample();
      if (!canvas) { unavailable(); return; }
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", "Top-down starter lobby lounge with two sofas, a coffee table and rug, beanbags, plants and a bookshelf.");
      canvas.addEventListener("contextlost", () => {
        canvas.width = 0;
        canvas.remove();
        unavailable();
      }, { once: true });
      figure.prepend(canvas);
      figure.hidden = false;
      status.hidden = true;
    }).catch(unavailable);
  });
}

function mountLanding(root: HTMLElement): void {
  mountStarterSample(root);
  // The public module can arrive after the browser tried to resolve a fragment.
  // Keep subsequent navigation native, including the user's history.
  const target = landingTarget(root);
  if (target) {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "start" });
  }

  const preview = root.querySelector<HTMLImageElement>(".po-workshop img")!;
  if (!target?.closest(".po-workshop") && typeof IntersectionObserver === "function") {
    try {
      // The body scrolls inside a fixed html element. A viewport margin alone
      // would still clip the preview at the body's edge.
      const observer = new IntersectionObserver(entries => {
        if (previews.get(root) !== observer || !entries.some(entry => entry.isIntersecting)) return;
        stopWatching(root);
        preview.src = WORKPLACE_MAP;
      }, { root: document.body, rootMargin: "120px 0px" });
      previews.set(root, observer);
      observer.observe(preview);
      return;
    } catch {
      stopWatching(root);
    }
  }
  preview.src = WORKPLACE_MAP;
}

export function renderPublicPage(route: PublicRoute, root: HTMLElement): void {
  stopWatching(root);
  document.body.classList.remove("office-route");
  document.body.classList.add("public-route");
  const seo = publicSeoForRoute(route, location.origin);
  document.title = seo.title;
  root.innerHTML = route === "landing" ? landing() : legalPage(route);
  root.classList.add("po-landing-root");
  setPublicMeta(seo);
  if (route === "landing") mountLanding(root);
}

function setPublicMeta(seo: PublicSeo): void {
  upsertMeta("name", "description", seo.description);
  upsertMeta("property", "og:title", seo.title);
  upsertMeta("property", "og:description", seo.description);
  upsertMeta("property", "og:type", "website");
  upsertMeta("property", "og:url", seo.canonical);
  upsertMeta("property", "og:image", seo.ogImage);
  upsertMeta("name", "twitter:card", "summary_large_image");
  upsertMeta("name", "twitter:title", seo.title);
  upsertMeta("name", "twitter:description", seo.description);
  upsertMeta("name", "twitter:image", seo.ogImage);
  upsertCanonical(seo.canonical);
}

function upsertMeta(attr: "name" | "property", key: string, content: string): void {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.content = content;
}

function upsertCanonical(href: string): void {
  let el = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!el) {
    el = document.createElement("link");
    el.rel = "canonical";
    document.head.appendChild(el);
  }
  el.href = href;
}
