import { blankPage, editPage, PUZZLES, SIDE, solved, type Cell, type Move } from "../pocket-puzzles";
import "./puzzle-book.css";

export interface PuzzleBook {
  open(): void;
  destroy(): void;
}

export function createPuzzleBook(
  parent: HTMLElement, trigger: HTMLButtonElement, onOpenChange: (open: boolean) => void,
): PuzzleBook {
  const pages = PUZZLES.map(blankPage);
  let page = 0;
  let cursor = 0;
  let tool: Cell = "filled";
  let showing = false;
  let retired = false;

  const dialog = document.createElement("dialog");
  dialog.className = "puzzle-book";
  dialog.setAttribute("aria-label", "Pocket Puzzle Book");

  function element<T extends keyof HTMLElementTagNameMap>(
    tag: T, container: HTMLElement, className: string, text?: string,
  ): HTMLElementTagNameMap[T] {
    const el = document.createElement(tag);
    el.className = className;
    if (text) el.textContent = text;
    container.append(el);
    return el;
  }
  function button(container: HTMLElement, text: string, run: () => void, cls = "") {
    const b = element("button", container, cls, text);
    b.type = "button";
    b.addEventListener("click", run);
    return b;
  }

  const header = element("header", dialog, "puzzle-header");
  element("h2", header, "", "Pocket Puzzle Book");
  const close = button(header, "×", () => dismiss(true), "puzzle-close");
  close.setAttribute("aria-label", "Close puzzle book");

  const sheet = element("div", dialog, "puzzle-sheet");
  const desk = element("div", sheet, "puzzle-tools");
  const navigation = element("div", desk, "puzzle-page");
  const picker = element("select", navigation, "");
  picker.setAttribute("aria-label", "Puzzle");
  PUZZLES.forEach((p, n) => picker.add(new Option(p.name, String(n))));
  picker.addEventListener("change", () => showPage(picker.selectedIndex));
  const next = button(navigation, "Next →", () => showPage((page + 1) % PUZZLES.length));
  next.setAttribute("aria-label", "Next puzzle");
  element("p", desk, "puzzle-tip",
    "Numbers show runs of filled squares. Leave a gap between runs. A zero means the line stays empty.");
  const tools = element("div", desk, "puzzle-pens");
  tools.setAttribute("role", "group");
  tools.setAttribute("aria-label", "Pencil");
  const pens: [Cell, string][] = [["filled", "Fill"], ["empty", "Mark empty"], ["unknown", "Erase"]];
  const penButtons = pens.map(([value, label]) => {
    const b = button(tools, label, () => { tool = value; render(); });
    b.dataset.tool = value;
    return b;
  });
  const actions = element("div", desk, "puzzle-edit");
  const undo = button(actions, "Undo", () => apply("undo"));
  const reset = button(actions, "Reset", () => apply("reset"));
  const result = element("div", desk, "puzzle-status");
  result.setAttribute("role", "status");

  const board = element("table", sheet, "puzzle-grid");
  board.setAttribute("aria-label", "Puzzle squares. Move with the arrow keys. Press Space or Enter to use the pencil.");
  const heading = board.createTHead().insertRow();
  const corner = element("td", heading, "puzzle-corner");
  corner.setAttribute("aria-hidden", "true");
  const columns = Array.from({ length: SIDE }, () => element("th", heading, ""));
  const rows: HTMLTableCellElement[] = [];
  const cells: HTMLButtonElement[] = [];
  const body = board.createTBody();
  for (let y = 0; y < SIDE; y++) {
    const row = body.insertRow();
    const hint = element("th", row, "");
    hint.scope = "row";
    rows.push(hint);
    for (let x = 0; x < SIDE; x++) {
      const i = cells.length;
      const cell = button(row.insertCell(), "", () => apply({ cell: i, tool }), "puzzle-cell");
      cell.addEventListener("focus", () => {
        cells[cursor].tabIndex = -1;
        cursor = i;
        cell.tabIndex = 0;
      });
      cells.push(cell);
    }
  }

  board.addEventListener("keydown", event => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
    const column = cursor % SIDE;
    let to = cursor;
    switch (event.key) {
      case "ArrowRight": if (column < SIDE - 1) to++; break;
      case "ArrowLeft": if (column > 0) to--; break;
      case "ArrowUp": if (cursor >= SIDE) to -= SIDE; break;
      case "ArrowDown": if (cursor < cells.length - SIDE) to += SIDE; break;
      default: return;
    }
    event.preventDefault();
    cells[to].focus();
  });

  function showPage(index: number) {
    if (!PUZZLES[index]) return;
    page = index;
    cursor = 0;
    picker.selectedIndex = page;
    const puzzle = PUZZLES[page];
    rows.forEach((r, i) => { r.textContent = puzzle.rows[i].join(" "); });
    columns.forEach((c, i) => {
      c.scope = "col";
      c.textContent = puzzle.columns[i].join("\n");
    });
    render();
  }

  function apply(move: Move) {
    if (!showing) return;
    pages[page] = editPage(pages[page], move);
    render();
  }

  function render() {
    const puzzle = PUZZLES[page], entry = pages[page];
    penButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(pens[i][0] === tool)));
    undo.setAttribute("aria-disabled", String(!entry.history.length));
    reset.setAttribute("aria-disabled", String(entry.cells.every(c => c === "unknown")));
    cells.forEach((c, i) => {
      const y = Math.floor(i / SIDE), x = i % SIDE;
      const mark = entry.cells[i];
      c.dataset.state = mark;
      c.tabIndex = cursor === i ? 0 : -1;
      c.textContent = mark === "empty" ? "×" : "";
      c.setAttribute("aria-label", "Row " + (y + 1) + " clues " + puzzle.rows[y].join(", ") +
        ", column " + (x + 1) + " clues " + puzzle.columns[x].join(", ") + ", " + mark);
    });
    const complete = solved(puzzle, entry);
    board.classList.toggle("is-solved", complete);
    const message = complete ? puzzle.name + " solved!" : "Page " + (page + 1) + " of " + PUZZLES.length;
    if (result.textContent !== message) result.textContent = message;
  }

  function dismiss(restore: boolean) {
    if (!showing) return;
    showing = false;
    if (dialog.open) dialog.close();
    onOpenChange(false);
    if (restore && trigger.isConnected) trigger.focus({ preventScroll: true });
  }
  dialog.addEventListener("keydown", event => {
    if (!event.isComposing && event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
  });
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(true); });
  dialog.addEventListener("close", () => { if (!dialog.open) dismiss(true); });
  parent.append(dialog);
  showPage(0);
  return {
    open() {
      if (retired || showing || !dialog.isConnected) return;
      dialog.showModal();
      showing = true;
      onOpenChange(true);
      if (showing) cells[cursor].focus();
    },
    destroy() {
      retired = true;
      dismiss(false);
      dialog.remove();
    },
  };
}
