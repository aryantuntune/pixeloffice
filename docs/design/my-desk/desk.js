// Standalone design study. The illustration and undo stack live only here.
(() => {
  const get = id => document.getElementById(id);
  const form = get("tools");
  const field = name => form.elements.namedItem(name);
  const canvas = document.querySelector("figure canvas");
  const nav = document.querySelector("nav");
  const main = document.querySelector("main");
  const layouts = {
    Morning: { light: "Morning", screens: ["Landscape"], left: "Fern", right: "Lamp", frame: "hills", notes: true, mug: true },
    Rain: { light: "Rain", screens: ["Laptop", "Landscape", "Portrait"], left: "Lamp", right: "Pens", frame: "beacon", notes: true, mug: true },
    Dusk: { light: "Dusk", screens: ["Portrait", "Landscape", "Portrait"], left: "Clock", right: "Fern", frame: "moon", notes: true, mug: false },
  };
  const views = { Morning: "Sunlit hills", Rain: "Rain over the bay", Dusk: "Evening skyline" };
  const objects = ["Fern", "Lamp", "Clock", "Pens", "Books", "Empty"];
  const changes = [];
  let desk = layouts.Morning;

  function thumbnail(name) {
    const icon = document.createElement("canvas");
    icon.width = 72;
    icon.height = 32;
    icon.setAttribute("aria-hidden", "true");
    try { deskArt.thumbnail(icon, name); }
    catch { icon.hidden = true; }
    return icon;
  }

  for (const [name, preset] of Object.entries(layouts)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "choice";
    button.append(thumbnail(name), name);
    button.onclick = () => choose(preset, name + " setup.");
    get("setups").querySelector(".choices").append(button);
  }
  const { types, limit, canSet, set, move } = deskDisplays;
  const displayNames = { Landscape: "Landscape monitor", Portrait: "Portrait monitor", Laptop: "Laptop" };
  const rows = Array.from({ length: limit }, (_, index) => {
    const position = index + 1;
    const row = document.createElement("div");
    row.className = "display-row";
    const number = document.createElement("label");
    number.htmlFor = "display-" + position;
    number.textContent = String(position);
    const select = document.createElement("select");
    select.id = number.htmlFor;
    select.setAttribute("aria-label", "Display " + position);
    for (const type of types) select.add(new Option(type, type));
    select.onchange = () => {
      const screens = set(desk.screens, index, select.value);
      choose({ ...desk, screens });
      select.value = desk.screens[index];
    };
    function button(label, symbol, action) {
      const control = document.createElement("button");
      control.type = "button";
      control.textContent = symbol;
      control.title = label;
      control.setAttribute("aria-label", label);
      control.onclick = action;
      return control;
    }
    function shift(offset) {
      const screens = move(desk.screens, index, offset);
      if (screens === desk.screens) return;
      choose({ ...desk, screens }, "Display moved.");
      rows[index + offset].select.focus();
    }
    const left = button("Move display " + position + " left", "←", () => shift(-1));
    const right = button("Move display " + position + " right", "→", () => shift(1));
    const remove = button("Remove display " + position, "×", () => {
      const screens = desk.screens.filter((_, i) => i !== index);
      choose({ ...desk, screens }, "Display removed.");
      const next = rows[Math.min(index, screens.length - 1)];
      (next?.select ?? get("add-monitor")).focus();
    });
    row.append(number, select, left, right, remove);
    get("screens").append(row);
    return { row, select, left, right };
  });

  function add(type) {
    const index = desk.screens.length;
    const screens = set(desk.screens, index, type);
    if (screens === desk.screens) return;
    choose({ ...desk, screens }, "Display added.");
    rows[index].select.focus();
  }
  get("add-monitor").onclick = () => add("Landscape");
  get("add-laptop").onclick = () => add("Laptop");

  function showDisplays() {
    const screens = desk.screens;
    const count = screens.length;
    get("display-count").textContent = count + " of " + limit;
    get("add-monitor").disabled = !canSet(screens, count, "Landscape");
    get("add-laptop").disabled = !canSet(screens, count, "Laptop");
    for (const [index, { row, select, left, right }] of rows.entries()) {
      row.hidden = index >= count;
      if (row.hidden) continue;
      select.value = screens[index];
      for (const option of select.options) option.disabled = !canSet(screens, index, option.value);
      left.disabled = index === 0;
      right.disabled = index === count - 1;
    }
  }

  for (const side of ["left", "right"]) {
    for (const name of objects) field(side).add(new Option(name, name));
  }

  const matches = layout => desk.screens.length === layout.screens.length &&
    desk.screens.every((type, index) => type === layout.screens[index]) &&
    Object.keys(layout).every(key => key === "screens" || desk[key] === layout[key]);

  function show(message = "") {
    showDisplays();
    for (const name of ["left", "right", "frame"]) field(name).value = desk[name];
    for (const name of ["mug", "notes"]) field(name).checked = desk[name];
    for (const side of ["left", "right"]) {
      const opposite = side === "left" ? desk.right : desk.left;
      for (const option of field(side).options) {
        option.disabled = option.value !== "Empty" && option.value === opposite;
      }
    }
    for (const button of get("setups").querySelectorAll("button")) {
      button.setAttribute("aria-pressed", String(matches(layouts[button.textContent])));
    }
    get("swap").disabled = desk.left === desk.right;
    get("undo").disabled = changes.length === 0;
    get("reset").disabled = matches(layouts.Morning);

    const screens = desk.screens.map((type, index) => "Display " + (index + 1) + ", " + displayNames[type]);
    const details = [
      screens.join(". ") || "No displays", desk.notes && "notebook and pencil", desk.mug && "mug",
    ].filter(Boolean).join(", ");
    const text = [
      views[desk.light], details, "Left side, " + desk.left, "Right side, " + desk.right,
      field("frame").selectedOptions[0].textContent,
    ].join(". ") + ".";
    get("name").textContent = desk.light;
    get("details").textContent = views[desk.light];
    canvas.setAttribute("aria-label", text);
    try {
      deskArt.draw(canvas, desk);
      canvas.hidden = false;
      get("fallback").hidden = true;
    } catch {
      canvas.hidden = true;
      get("description").textContent = text;
      get("fallback").hidden = false;
    }
    get("announcement").textContent = message ? message + " " + text : "";
  }

  function choose(next, message = "Desk updated.") {
    if (matches(next)) return;
    changes.push(desk);
    if (changes.length > 24) changes.shift();
    desk = next;
    show(message);
  }

  form.onchange = event => {
    const item = event.target;
    if (!item.name) return;
    const value = item.type === "checkbox" ? item.checked : item.value;
    choose({ ...desk, [item.name]: value });
  };
  form.onsubmit = event => event.preventDefault();
  get("swap").onclick = () => choose({ ...desk, left: desk.right, right: desk.left }, "Sides swapped.");
  get("clear").onclick = () => choose({
    ...desk, screens: [], left: "Empty", right: "Empty", frame: "empty", notes: false, mug: false,
  }, "Desk cleared.");
  get("undo").onclick = () => {
    if (!changes.length) return;
    desk = changes.pop();
    show("Last change undone.");
    if (!changes.length) get("clear").focus();
  };
  get("reset").onclick = () => {
    choose(layouts.Morning, "Morning setup restored.");
    get("setups").querySelector("button").focus();
  };

  function tools(open) {
    form.hidden = !open;
    main.classList.toggle("solo", !open);
    get("view").setAttribute("aria-expanded", String(open));
    get("view").textContent = open ? "Hide tools" : "Show tools";
  }
  function enter() {
    get("welcome").hidden = get("closed").hidden = true;
    nav.hidden = document.querySelector("figure").hidden = false;
    tools(true);
    show();
    form.querySelector("h1").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  get("view").onclick = () => {
    tools(form.hidden);
    window.scrollTo(0, 0);
  };
  get("exit").onclick = () => {
    changes.length = 0;
    desk = layouts.Morning;
    tools(false);
    nav.hidden = document.querySelector("figure").hidden = true;
    get("closed").hidden = false;
    show();
    get("again").focus();
  };
  get("enter").onclick = get("again").onclick = enter;
  get("enter").disabled = false;
  show();
})();
