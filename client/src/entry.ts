import "./styles.css";
import "./atelier.css";
import { loadEntry, prepareReload } from "./entry-load";
import { currentEntryReturn } from "./auth/route-return";
import { forgetLegacyHrLogin } from "./hr/credentials";
import { appRedirectForPublicHash, routeForPath } from "./public-routes";

async function dispatch() {
  forgetLegacyHrLogin();
  const redirect = appRedirectForPublicHash(location.pathname, location.hash);
  if (redirect) return location.replace(redirect);
  const route = routeForPath(location.pathname);
  if (route === "app" || route === "studio") {
    const entry = currentEntryReturn(route);
    if (route === "app") {
      const { bootSignIn } = await loadEntry(import("./office-entry"));
      bootSignIn(entry, unavailable);
    } else {
      const { bootStudio } = await loadEntry(import("./studio/entry"));
      bootStudio(entry);
    }
    return;
  }
  const { renderPublicPage } = await loadEntry(import("./public-pages"));
  renderPublicPage(route, document.getElementById("public-root")!);
}

function unavailable() {
  // Refresh stale asset URLs only on request. Never render provider data,
  // exception details or the failed URL.
  document.title = "Page unavailable | Pixel Office";
  document.body.classList.remove("office-route", "studio-route");
  document.body.classList.add("public-route");
  const root = document.getElementById("public-root")!;
  root.hidden = false;
  root.classList.add("po-landing-root", "po-entry", "po-load-error");
  root.innerHTML = `<main>
    <span class="po-brand"><i class="po-mark" aria-hidden="true"></i>Pixel Office</span>
    <h1 id="load-title">This page couldn’t load</h1>
    <p id="load-help" role="alert">Check your connection, then reload.</p>
    <button class="po-button" type="button" aria-describedby="load-title load-help">Reload</button>
  </main>`;
  const retry = root.querySelector("button")!;
  retry.onclick = async () => {
    retry.disabled = true;
    retry.textContent = "Reloading…";
    await prepareReload();
    location.reload();
  };
  retry.focus();
}

void dispatch().catch(unavailable);
