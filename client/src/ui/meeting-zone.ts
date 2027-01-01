import type { AdminPanel } from "../admin-session";
import { compareMeetingStart, supportedZones, zoneMatches } from "../meeting-zone";

let nextComparisonId = 0;

/** A comparison reads the last accepted start. Only the meeting form owns
 * validation, suggestions, confirmation and submission. */
export function createMeetingZoneComparison(scope: AdminPanel, checkedInstant: () => number | undefined) {
  const root = document.createElement("details");
  root.className = "admin-zone-comparison";
  const summary = document.createElement("summary");
  summary.textContent = "Compare another time zone";
  root.append(summary);

  const fields = document.createElement("div");
  fields.className = "admin-field";
  const id = ++nextComparisonId;
  const search = document.createElement("input");
  search.type = "search";
  search.id = "meeting-zone-search-" + id;
  search.autocomplete = "off";
  search.placeholder = "Toronto or America/Toronto";
  const searchLabel = document.createElement("label");
  searchLabel.htmlFor = search.id;
  searchLabel.textContent = "City or time zone";
  const hint = document.createElement("div");
  hint.id = "meeting-zone-hint-" + id;
  hint.className = "admin-status";
  hint.setAttribute("role", "status");
  search.setAttribute("aria-describedby", hint.id);

  const select = document.createElement("select");
  select.id = "meeting-zone-" + id;
  select.setAttribute("aria-describedby", hint.id);
  const selectLabel = document.createElement("label");
  selectLabel.htmlFor = select.id;
  selectLabel.textContent = "Comparison time zone";
  const value = document.createElement("div");
  value.className = "admin-zone-value";
  value.setAttribute("role", "status");
  fields.append(searchLabel, search, hint, selectLabel, select, value);

  let zones: string[] | undefined;
  function refresh() {
    if (!scope.current || !root.open) {
      value.textContent = "";
      return;
    }
    const instant = checkedInstant();
    let message = "";
    if (instant === undefined) {
      message = "Check local start again.";
    } else if (select.value) {
      const text = compareMeetingStart(instant, select.value);
      message = text ? "Last checked proposed start · " + text : "This time zone is unavailable.";
    }
    if (value.textContent !== message) value.textContent = message;
  }

  function updateChoices() {
    if (!scope.current || !root.open || !zones) return;
    const { choices, total } = zoneMatches(search.value, zones);
    select.replaceChildren(new Option("Choose a time zone", ""));
    for (const zone of choices) select.add(new Option(zone.replaceAll("_", " "), zone));
    select.disabled = !total;
    const message = !total ? "No matching time zones. Try a city or an exact IANA ID." :
      !search.value.trim() ? "Search by city or enter an exact IANA time zone ID." :
      total > choices.length ? `Showing ${choices.length} of ${total} matches. Refine your search.` :
      total === 1 ? "1 match" : `${total} matches`;
    if (hint.textContent !== message) hint.textContent = message;
    refresh();
  }

  root.addEventListener("toggle", () => {
    if (!scope.current) return;
    if (root.open && !zones) {
      zones = supportedZones();
      root.append(fields);
      updateChoices();
    } else refresh();
  });
  // Search and selection are local reads. The form's edit listener must not
  // clear a scheduling error, and Enter in search must not submit the form.
  root.addEventListener("input", event => event.stopPropagation());
  search.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.isComposing) event.preventDefault();
  });
  search.addEventListener("input", updateChoices);
  select.addEventListener("change", refresh);
  scope.signal.addEventListener("abort", () => {
    search.value = "";
    select.replaceChildren();
    value.textContent = "";
    hint.textContent = "";
    root.open = false;
  }, { once: true });
  return { root, refresh };
}
