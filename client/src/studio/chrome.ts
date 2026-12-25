// Only constant markup lives here. All plan-supplied text is set via textContent.
const paths = {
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
  preview: "M2 12Q12-3 22 12 12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  fit: "M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5",
  up: "m5 15 7-7 7 7",
  down: "m5 9 7 7 7-7",
  left: "m15 5-7 7 7 7",
  right: "m9 5 7 7-7 7",
};

function icon(key: keyof typeof paths) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key]}"/></svg>`;
}

function tool(id: keyof typeof paths, name: string, caption = false) {
  return `<button data-tool="${id}" title="${name}" aria-label="${name}">${icon(id)}${caption ? "<span>" + name + "</span>" : ""}</button>`;
}

export const shell = `
  <header>
    <div class="ms-brand">
      <svg viewBox="0 0 28 28" aria-hidden="true">
        <path fill="#72dfbe" d="M0 4h8V0h12v4h8v20h-8v4H8v-4H0z"/>
        <path fill="#17252b" d="M4 8h8V4h4v4h8v12h-8v4h-4v-4H4z"/>
        <path fill="#72dfbe" d="M8 12h4v4H8zm8 0h4v4h-4z"/>
      </svg>
      <h1>Map Studio</h1>
    </div>
    <div class="ms-document"><strong data-id="name">Office layout</strong><span data-id="state">Local copy</span></div>
    <div class="ms-actions">
      <input hidden type="file" data-id="file" accept=".json,application/json">
      ${tool("drafts", "Drafts", true)}
      ${tool("import", "Import JSON", true)}
      ${tool("export", "Export JSON", true)}
      ${tool("preview", "Preview", true)}
      ${tool("close", "Close studio")}
    </div>
  </header>
  <div class="ms-tools">
    <select data-id="floor" aria-label="Current floor"></select>
    <button data-tool="floors" title="Manage floors" aria-label="Manage floors">${icon("floors")}<span>Floors</span></button>
    ${tool("add", "Add", true)}
    ${tool("walls", "Walls", true)}
    <div data-id="wallbar" hidden></div>
    <div data-id="trip" hidden>
      <strong data-id="trip-step" role="status"></strong>
      <button data-id="trip-back">Back</button>
      <button data-id="trip-cancel">Cancel</button>
    </div>
    <span data-id="size" class="ms-mono"></span>
    <div class="ms-edit">
      ${tool("select", "Select")} ${tool("pan", "Pan")}
      <i></i>
      ${tool("undo", "Undo")} ${tool("redo", "Redo")}
    </div>
    <details data-id="guides">
      <summary>${icon("layers")}<span>View</span></summary>
      <div>
        <label><input type="checkbox" value="rooms" checked>Room names</label>
        <label><input type="checkbox" value="grid">Tile grid</label>
        <label><input type="checkbox" value="collision">Blocked tiles</label>
        <label><input type="checkbox" value="seats">Seats and spots</label>
        <label><input type="checkbox" value="access">Reachable tiles</label>
        <label><input type="checkbox" value="trapped">Unreachable tiles</label>
        <button data-id="compare" aria-haspopup="dialog" disabled>Compare with live</button>
      </div>
    </details>
  </div>
  <main>
    <div class="ms-stage">
      <canvas tabindex="0" role="application" aria-label="Office plan" aria-describedby="ms-hint"></canvas>
      <div class="ms-zoom">
        ${tool("minus", "Zoom out")}<output data-id="zoom">100%</output>${tool("plus", "Zoom in")}
        <i></i>${tool("fit", "Fit floor")}
      </div>
      <div class="ms-pad" aria-label="Walk in preview" hidden>
        ${tool("up", "Walk up")} ${tool("left", "Walk left")} ${tool("down", "Walk down")} ${tool("right", "Walk right")}
      </div>
      <div class="ms-empty" data-id="empty">
        <strong data-id="loading" role="status">Loading office…</strong>
        <button data-id="retry" hidden>Retry</button>
        <button data-id="new" hidden>New office</button>
      </div>
    </div>
    <aside>
      <button class="ms-drawer" data-id="drawer" aria-expanded="false" aria-controls="ms-panel">
        <span data-id="drawer-title">Inspector</span>${icon("up")}
      </button>
      <div id="ms-panel">
        <section data-id="inventory">
          <label for="ms-items">Inspector</label>
          <select id="ms-items" data-id="items" aria-label="Find an object"></select>
        </section>
        <section data-id="inspector"></section>
        <section data-id="problems" hidden></section>
      </div>
    </aside>
  </main>
  <footer>
    <button data-id="checks"></button>
    <span id="ms-hint" role="status"></span>
    <output data-id="position" class="ms-mono"></output>
  </footer>`;
