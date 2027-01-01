import type { MapPlace, MapPlaces } from "../map-places";
import { revealFocusedControl, watchControlVisibility } from "./control-visibility";
import "./places.css";

interface PlacesOptions {
  parent: HTMLElement;
  places: MapPlaces;
  changed(): void;
  closed(): void;
}

/** A fresh dialog owns each search. Only the explicit map highlight can
 * outlive the dialog, and only for the installed floor. */
export function openPlaces({ parent, places, changed, closed }: PlacesOptions) {
  const dialog = document.createElement("dialog");
  dialog.className = "places";
  dialog.setAttribute("aria-labelledby", "places-title");
  dialog.innerHTML = `
    <header>
      <div><h2 id="places-title">Places</h2><p class="places-floor"></p></div>
      <button type="button" class="places-close">Close</button>
    </header>
    <div class="places-marked" hidden>
      <span></span><button type="button">Clear highlight</button>
    </div>
    <label>Find a place
      <input type="search" autocomplete="off" aria-controls="places-list">
    </label>
    <div id="places-list" role="group" aria-label="Places on this floor"></div>
    <p class="places-empty" role="status" hidden></p>
    <div class="places-actions" hidden>
      <p class="places-name"></p>
      <div class="places-buttons">
        <button type="button" class="places-show">Show on map</button>
        <button type="button" class="places-copy">Copy meeting point</button>
      </div>
      <p class="places-feedback" role="status"></p>
      <label class="places-manual" hidden>Meeting point
        <input readonly>
      </label>
    </div>`;
  const close = dialog.querySelector<HTMLButtonElement>(".places-close")!;
  const marked = dialog.querySelector<HTMLElement>(".places-marked")!;
  const clear = marked.querySelector("button")!;
  const search = dialog.querySelector<HTMLInputElement>('[type="search"]')!;
  const list = dialog.querySelector<HTMLElement>("#places-list")!;
  const empty = dialog.querySelector<HTMLElement>(".places-empty")!;
  const actions = dialog.querySelector<HTMLElement>(".places-actions")!;
  const title = actions.querySelector<HTMLElement>(".places-name")!;
  const show = actions.querySelector<HTMLButtonElement>(".places-show")!;
  const copy = actions.querySelector<HTMLButtonElement>(".places-copy")!;
  const feedback = actions.querySelector<HTMLElement>(".places-feedback")!;
  const manual = actions.querySelector<HTMLElement>(".places-manual")!;
  const text = manual.querySelector("input")!;
  dialog.querySelector<HTMLElement>(".places-floor")!.textContent = places.floorName!;
  let retired = false;
  const stopWatching = watchControlVisibility(dialog, copy);

  function dismiss() {
    if (retired) return;
    retired = true;
    places.clearSelection();
    stopWatching();
    dialog.remove();
    closed();
  }

  function updateHighlight() {
    const current = places.highlight;
    marked.hidden = !current;
    marked.querySelector("span")!.textContent = current ? "Highlighted on map · " + current.name : "";
  }

  function showChoice(place?: MapPlace) {
    actions.hidden = !place;
    manual.hidden = true;
    text.value = "";
    copy.removeAttribute("aria-disabled");
    copy.disabled = !place?.meetingPoint;
    title.textContent = place ? place.name + " · " + places.floorName : "";
    feedback.textContent = place && !place.meetingPoint
      ? "This name is shared. Choose a unique meeting point to copy." : "";
  }

  function render() {
    places.clearSelection();
    showChoice();
    const matches = places.search(search.value);
    empty.hidden = matches.length !== 0;
    empty.textContent = matches.length ? "" : search.value.trim()
      ? "No matching places on this floor." : "This floor has no named places.";
    list.replaceChildren();
    for (const place of matches) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = place.areas.length > 1 ? place.name + " (" + place.areas.length + " areas)" : place.name;
      button.setAttribute("aria-pressed", "false");
      button.onclick = () => {
        if (retired || !dialog.open || !button.isConnected || !places.select(place)) return;
        list.querySelector('[aria-pressed="true"]')?.setAttribute("aria-pressed", "false");
        button.setAttribute("aria-pressed", "true");
        showChoice(place);
        revealFocusedControl(dialog);
      };
      list.append(button);
    }
  }

  search.oninput = render;
  close.onclick = dismiss;
  dialog.onclose = dismiss;
  dialog.oncancel = event => {
    event.preventDefault();
    dismiss();
  };
  dialog.onkeydown = event => {
    if (event.repeat && (event.key === "Escape" || event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
    }
  };
  clear.onclick = () => {
    if (retired || !dialog.open) return;
    places.clearHighlight();
    updateHighlight();
    changed();
    search.focus();
  };
  show.onclick = () => {
    if (retired || !dialog.open || !places.selected) return;
    places.showOnMap();
    changed();
    dismiss();
  };
  copy.onclick = async () => {
    const choice = places.selected;
    if (retired || !dialog.open || !choice?.meetingPoint || copy.hasAttribute("aria-disabled")) return;
    manual.hidden = true;
    feedback.textContent = "Copying…";
    copy.setAttribute("aria-disabled", "true");
    const result = await places.copy(value => navigator.clipboard.writeText(value));
    if (retired || !dialog.open || !result) return;
    copy.removeAttribute("aria-disabled");
    if (result === "copied") {
      feedback.textContent = "Meeting point copied.";
    } else {
      feedback.textContent = "Select the meeting point and copy it manually.";
      text.value = choice.meetingPoint;
      manual.hidden = false;
      if (document.activeElement === copy) {
        text.focus();
        text.select();
      }
    }
    revealFocusedControl(dialog);
  };

  updateHighlight();
  render();
  parent.append(dialog);
  dialog.showModal();
  search.focus();
  return dismiss;
}
