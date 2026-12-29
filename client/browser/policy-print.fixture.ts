import "../src/styles.css";
import "../src/atelier.css";
import { renderPublicPage } from "../src/public-pages";

// Keep the real public renderer and styles, with no office/server/provider.
const root = document.querySelector<HTMLElement>("#public-root")!;
const route = location.hash === "#terms" ? "terms" : "privacy";
renderPublicPage(route, root);
