// Only constant markup lives here. All plan-supplied text is set via textContent.
const paths = {
  compare: "M9 4H3v16h6M15 4h6v16h-6M12 2v20M6 12h3m6 0h3",
  keyboard: "M2 5h20v14H2zM6 9h.2M10 9h.2M14 9h.2M18 9h.2M6 12h.2M10 12h.2M14 12h.2M18 12h.2M8 15h8",
  room: "M9 20H3V4h18v16h-6M9 20v-6a6 6 0 0 1 6 6M3 10h5m7 0h6",
  desk: "M3 12h18v3H3zM5 15v6m14-6v6M7 3h10v6H7zM12 9v3",
  chair: "M6 11V5q0-2 2-2h8q2 0 2 2v6M4 11h16v4H4zM6 15v6m12-6v6M3 8v4m18-4v4",
  floor: "M2 7 12 2l10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  check: "M4 12l5 5L20 6",
  close: "M6 6l12 12M18 6 6 18",
  undo: "M9 5 3 11l6 6M3 11h11a6 6 0 0 1 6 6v2",
  redo: "m15 5 6 6-6 6m6-6H10a6 6 0 0 0-6 6v2",
  add: "M12 4v16M4 12h16",
  select: "M4 3l16 8-7 2 4 7-3 1-4-7-5 5z",
  pan: "M5 12V7a1.5 1.5 0 0 1 3 0v4-7a1.5 1.5 0 0 1 3 0v7-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7l2-2a1.8 1.8 0 0 1 3 2l-5 8q-1 2-5 2-6 0-7-6z",
  floors: "M3 21h18M5 21V5h14v16M9 5V2h6v3M9 9h2m2 0h2M9 13h2m2 0h2M10 21v-4h4v4",
  walls: "M3 5h18v14H3zM3 12h18M9 5v7m7-7v7m-4 0v7",
  layers: "m3 8 9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5",
  drafts: "M3 6V4h7l3 3h8v3M3 6v14h16l3-10H6L3 20",
  import: "M4 14v6h16v-6M12 3v13M6 9l6-6 6 6",
  export: "M4 14v6h16v-6M12 3v13M6 10l6 6 6-6",
  picture: "M3 4h18v16H3zM3 16l6-6 6 6 3-3 3 3M17 8h.1",
  preview: "M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  fit: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  up: "m5 15 7-7 7 7",
  down: "m5 9 7 7 7-7",
  left: "m15 5-7 7 7 7",
  right: "m9 5 7 7-7 7",
};

export function icon(key: keyof typeof paths) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
}

function tool(id: keyof typeof paths, name: string, caption = false, shortcuts = "") {
  const keys = shortcuts ? ` aria-keyshortcuts="${shortcuts}"` : "";
  const title = shortcuts ? name + " (" + shortcuts.replaceAll("Control", "Ctrl").replaceAll("Meta", "Cmd").replaceAll(" ", " / ") + ")" : name;
  return `<button data-tool="${id}" title="${title}" aria-label="${name}"${keys}>${icon(id)}${caption ? "<span>" + name + "</span>" : ""}</button>`;
}

export const shell = `
  <header>
    <div class="ms-brand"><i class="po-mark" aria-hidden="true"></i><h1>Map Studio</h1></div>
    <div class="ms-document"><strong data-id="name">Office layout</strong><span data-id="state">Local copy</span></div>
    <div class="ms-floor-switch" role="group" aria-label="Floor navigation">
      <label>${icon("floor")}<select data-id="floor" aria-label="Current floor"></select></label>
      <button data-tool="floors" aria-haspopup="dialog" title="Manage floors" aria-label="Manage floors">${icon("floors")}<span>Floors</span></button>
    </div>
    <div data-id="wallbar" hidden></div>
    <div data-id="trip" hidden>
      <strong data-id="trip-step" role="status"></strong>
      <button data-id="trip-back">Back</button>
      <button data-id="trip-cancel">Cancel</button>
    </div>
    <div class="ms-actions">
      <input hidden type="file" data-id="file" accept=".json,application/json">
      <details data-id="files">
        <summary>File${icon("down")}</summary>
        <div>
          ${tool("import", "Import JSON", true)}
          ${tool("export", "Export JSON", true)}
          <button data-tool="picture" aria-label="Download floor picture (PNG)" aria-describedby="ms-picture-note">
            ${icon("picture")}<span>Download floor picture (PNG)<small id="ms-picture-note">May include room names.</small></span>
          </button>
        </div>
      </details>
      <details data-id="guides">
        <summary>View${icon("down")}</summary>
        <div>
          <label><input type="checkbox" value="rooms" checked>Room names</label>
          <label><input type="checkbox" value="grid">Tile grid</label>
          <label><input type="checkbox" value="collision">Blocked tiles</label>
          <label><input type="checkbox" value="seats" aria-describedby="ms-seats-legend">Seats and spots</label>
          <p class="ms-seats-legend" id="ms-seats-legend">
            <span>Square: desk seat</span>
            <span>Plus: standing spot</span>
          </p>
          <label><input type="checkbox" value="access">Reachable tiles</label>
          <label><input type="checkbox" value="trapped">Unreachable tiles</label>
        </div>
      </details>
      ${tool("drafts", "Drafts", true, "Control+s Meta+s")}
      <button data-id="compare" title="Compare with live" aria-label="Compare with live" aria-haspopup="dialog" disabled>
        ${icon("compare")}<span>Compare</span>
      </button>
      ${tool("preview", "Preview", true)}
    </div>
    ${tool("close", "Close studio")}
    <span data-id="file-result" aria-hidden="true"></span>
  </header>
  <div class="ms-tools" role="group" aria-label="Plan tools">
    <div role="group" aria-label="Navigate">
      ${tool("select", "Select", true)} ${tool("pan", "Pan", true)}
    </div>
    <div role="group" aria-label="Build">
      ${tool("add", "Add", true)} ${tool("walls", "Walls", true)}
    </div>
    <div role="group" aria-label="History">
      ${tool("undo", "Undo", true, "Control+z Meta+z")} ${tool("redo", "Redo", true, "Control+Shift+z Meta+Shift+z")}
    </div>
  </div>
  <main>
    <div class="ms-stage">
      <canvas tabindex="0" role="application" aria-label="Office plan" aria-describedby="ms-hint"></canvas>
      <div class="ms-pad" role="group" aria-label="Walk in preview" hidden>
        ${tool("up", "Walk up")} ${tool("left", "Walk left")} ${tool("down", "Walk down")} ${tool("right", "Walk right")}
      </div>
      <div class="ms-empty" data-id="empty">
        ${icon("floor")}
        <strong data-id="loading" role="status">Loading office…</strong>
        <div class="ms-row"><button data-id="retry" hidden>Retry</button>
          <button data-id="new" hidden>New office</button></div>
      </div>
    </div>
    <aside aria-label="Inspector">
      <button class="ms-drawer" data-id="drawer" title="Toggle inspector" aria-expanded="false" aria-controls="ms-inventory ms-panel">
        ${icon("layers")}<span data-id="drawer-title">Inspector</span>${icon("up")}
      </button>
      <section id="ms-inventory" data-id="inventory">
        <label for="ms-items">Inspector</label>
        <select id="ms-items" data-id="items" aria-label="Find an object"></select>
      </section>
      <div id="ms-panel">
        <section data-id="inspector"></section>
        <section data-id="problems" hidden></section>
      </div>
    </aside>
  </main>
  <footer>
    <div class="ms-zoom" role="group" aria-label="Plan zoom">
      ${tool("minus", "Zoom out")}<output data-id="zoom">100%</output>${tool("plus", "Zoom in")}
      ${tool("fit", "Fit floor", false, "0")}
    </div>
    <button data-id="checks"></button>
    <span id="ms-hint" role="status"></span>
    <output data-id="position" class="ms-mono"></output>
    <span data-id="size" class="ms-mono" title="Floor size in tiles"></span>
    <button data-id="shortcuts" aria-label="Keyboard shortcuts" title="Keyboard shortcuts" aria-haspopup="dialog">${icon("keyboard")}</button>
  </footer>`;
