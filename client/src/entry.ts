import "./styles.css";
import "./atelier.css";
import { forgetLegacyHrLogin } from "./hr/credentials";
import { appRedirectForPublicHash, routeForPath } from "./public-routes";

forgetLegacyHrLogin();
const redirect = appRedirectForPublicHash(location.pathname, location.hash);
const route = routeForPath(location.pathname);
function unavailable() {
  // A deploy during a lazy chunk load can leave its URL gone. Offer a fresh
  // load without triggering sign-in, changing routes or exposing diagnostics.
  document.body.classList.remove("office-route", "studio-route");
  document.body.classList.add("public-route");
  const root = document.getElementById("public-root")!;
  root.hidden = false;
  root.replaceChildren();
  const panel = document.createElement("main");
  panel.className = "login-card";
  const message = document.createElement("p");
  message.textContent = "Pixel Office could not load. Reload to try again.";
  const retry = document.createElement("button");
  retry.className = "login-submit";
  retry.type = "button";
  retry.textContent = "Reload";
  retry.onclick = () => location.reload();
  panel.append(message, retry);
  root.append(panel);
}
if (redirect) location.replace(redirect);
else if (route === "app") void import("./main").then(module => module.bootOffice()).catch(unavailable);
else if (route === "studio") void import("./studio/entry").then(module => module.bootStudio()).catch(unavailable);
else void import("./public-pages").then(module =>
  module.renderPublicPage(route, document.getElementById("public-root")!)).catch(unavailable);
