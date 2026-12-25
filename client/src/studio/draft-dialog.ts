import type { LayoutOverview, LayoutPublication } from "@pixeloffice/shared";
import { freshId, type StudioDocument } from "./document";
import type { DraftSession, DraftStore } from "./drafts";
import { DraftRequestError } from "./draft-http";
import { button, element } from "./inspector";

interface DraftActions {
  exportCopy(): void;
  accept(doc: StudioDocument, message: string): void;
  closed(interrupted: boolean): void;
}

const storageNotes = {
  postgres: "Drafts are stored in PostgreSQL.",
  memory: "Temporary storage. Drafts disappear when this server restarts. Export a copy to keep your work.",
  degraded: "Database unavailable. These drafts are temporary and will not sync when it returns. Export a copy.",
};

function group(...controls: HTMLElement[]) {
  const row = element("div");
  row.className = "ms-draft-row";
  row.append(...controls);
  return row;
}

function field(label: string, control: HTMLInputElement | HTMLSelectElement) {
  const box = element("label", label);
  box.append(control);
  return box;
}

/** A short-lived view of the server catalogue. Only explicit actions can
 * replace the plan, advance a revision or send any writes. */
export function openDrafts(parent: HTMLElement, store: DraftStore, session: DraftSession, actions: DraftActions) {
  const dialog = element("dialog");
  dialog.className = "ms-drafts";
  dialog.setAttribute("aria-labelledby", "ms-draft-title");
  const title = element("h2", "Office drafts");
  title.id = "ms-draft-title";
  const close = button("Close", dismiss);
  const note = element("p");
  note.setAttribute("role", "status");
  const summary = element("div");
  const content = element("div");
  const versionsPanel = element("div");
  const problem = element("p");
  problem.setAttribute("role", "alert");
  const source = session.source;
  const doc = source?.doc;
  const refresh = button("Refresh list", () => void load());
  const download = button("Export JSON", actions.exportCopy);
  download.hidden = !doc;

  let reading: AbortController | undefined;
  let writing = false;
  let uncertain = false;

  function dismiss() {
    if (!dialog.open) return;
    reading?.abort();
    session.cancel();
    dialog.close();
    dialog.remove();
    actions.closed(writing || uncertain);
  }

  function error(e: unknown) {
    problem.textContent = e instanceof Error ? e.message : "Cannot read drafts. Export a copy.";
    problem.scrollIntoView({ block: "nearest" });
  }

  async function run(work: () => Promise<string | null>, write = false) {
    if (session.busy || !dialog.open) return;
    reading?.abort();
    writing = write;
    content.inert = true;
    refresh.disabled = true;
    problem.textContent = "";
    note.textContent = write ? "Saving draft…" : "Opening draft…";
    try {
      const message = await work();
      if (!message || !dialog.open) return;
      const opened = session.source!;
      writing = uncertain = false;
      dismiss();
      actions.accept(opened.doc, message);
    } catch (e) {
      if (!dialog.open) return;
      if (e instanceof DraftRequestError && e.recovery === "conflict") {
        // Re-read the catalogue only. The editor keeps its original base.
        await load();
        if (!dialog.open) return;
      } else if (write && (!(e instanceof DraftRequestError) || e.recovery === "uncertain")) {
        uncertain = true;
        content.querySelectorAll<HTMLButtonElement>("[data-replace], [type=submit]").forEach(b => { b.disabled = true; });
      }
      error(e);
    } finally {
      writing = false;
      note.textContent = "";
      content.inert = false;
      refresh.disabled = false;
    }
  }

  function editCopy() {
    if (!doc) return;
    reading?.abort();
    note.textContent = "";
    refresh.disabled = false;
    const name = element("input");
    name.value = doc.plan.name.length < 115 ? doc.plan.name + " copy" : doc.plan.name;
    name.required = true;
    name.maxLength = 120;
    const form = element("form");
    const submit = element("button", "Save new plan");
    submit.className = "ms-primary";
    submit.type = "submit";
    const copyId = freshId("office");
    form.append(element("h3", "Save a copy"), field("New plan name", name),
      element("p", "A separate plan will open with its own ID and a fresh undo history. Any existing saved draft stays unchanged."),
      group(submit, button("Back", () => void load())));
    form.onsubmit = e => {
      e.preventDefault();
      if (submit.disabled) return;
      void run(() => session.save({ id: copyId, name: name.value }), true);
    };
    content.replaceChildren(form);
    problem.textContent = "";
    name.select();
    name.focus();
  }

  function current(overview: LayoutOverview) {
    if (!doc || !source) return;
    const own = overview.maps.find(plan => plan.id === doc.plan.id);
    const local = source.draftRevision;
    const exists = !!own && own.draftRevision !== local;
    const save = button("Save draft", () => void run(() => session.save(), true));
    save.dataset.replace = "";
    save.className = "ms-primary";
    save.disabled = exists || !!doc.collision || (!!local && !doc.dirty);
    const copy = button("Save a copy", editCopy);
    copy.disabled = !!doc.collision;
    if (exists) copy.className = "ms-primary";
    const status = local ? "Draft " + local : source.origin === "live" ? "Live copy" :
      source.origin === "file" ? "Imported file" : "New plan";
    content.append(element("h3", doc.plan.name), element("p", status + (doc.dirty ? " · Unsaved edits" : "")));
    if (exists) {
      content.append(element("p", local ? "The server now has draft " + own.draftRevision +
        ". Save a copy or open that draft below." : "This plan ID already exists. Open the saved draft below or save a copy."));
    }
    if (doc.collision) content.append(element("p", "Review the collision grid in Layout checks before saving."));
    content.append(group(save, copy), versionsPanel);
  }

  function plans(overview: LayoutOverview) {
    const select = element("select");
    for (const plan of overview.maps) {
      const option = new Option(plan.name + " · Draft " + plan.draftRevision +
        (overview.activeId === plan.id ? " · Live plan" : ""), plan.id);
      option.selected = plan.id === doc?.plan.id;
      select.add(option);
    }
    const identity = element("p");
    identity.className = "ms-plan-id";
    function identify() { identity.textContent = "ID " + select.value; }
    select.onchange = identify;
    identify();
    const open = button("Open draft", () => {
      if (doc?.dirty && !confirm("Replace your unsaved edits with this saved draft?")) return;
      void run(() => session.open(select.value));
    });
    open.disabled = !select.options.length;
    content.append(group(field("Saved plans", select), open), identity);
  }

  function history(versions: LayoutPublication[]) {
    if (!versions.length || !source?.draftRevision) return;
    const select = element("select");
    versions.forEach((v, i) => select.add(new Option("Version " + v.revision + " · " + v.name, String(i))));
    const restore = button("Restore as draft", () => {
      const version = versions[select.selectedIndex];
      if (!version || !confirm("Replace saved draft " + source.draftRevision +
        (doc?.dirty ? " and discard your unsaved edits" : "") + " with published version " + version.revision +
        "? This creates a new draft. The live office stays the same.")) return;
      void run(() => session.restore(version), true);
    });
    restore.dataset.replace = "";
    versionsPanel.append(group(field("Published versions for this plan", select), restore));
  }

  async function load() {
    if (session.busy || !dialog.open) return;
    reading?.abort();
    const { signal } = reading = new AbortController();
    refresh.disabled = true;
    content.replaceChildren();
    versionsPanel.replaceChildren();
    summary.replaceChildren();
    problem.textContent = "";
    note.textContent = "Checking storage…";
    try {
      const overview = await store.overview(signal);
      if (signal.aborted) return;
      const storage = element("p", storageNotes[overview.storageMode]);
      storage.className = overview.storageMode === "postgres" ? "" : "ms-temporary";
      summary.append(storage, element("p", "Live plan ID · " + overview.activeId +
        " · Version " + overview.activeRevision));
      current(overview);
      plans(overview);
      if (doc && source?.draftRevision && overview.maps.some(p =>
        p.id === doc.plan.id && p.draftRevision === source.draftRevision && p.publishedRevision)) {
        note.textContent = "Loading published versions…";
        const versions = await store.history(doc.plan.id, signal);
        if (!signal.aborted) history(versions);
      }
    } catch (e) {
      if (!signal.aborted) error(e);
    } finally {
      if (!signal.aborted) {
        refresh.disabled = false;
        note.textContent = "";
      }
    }
  }

  dialog.append(group(title, close), element("p", "Save and review changes here. The live office stays unchanged."),
    summary, content, note, problem, group(download, refresh));
  parent.append(dialog);
  dialog.onkeydown = e => {
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") e.preventDefault();
  };
  dialog.oncancel = e => { e.preventDefault(); e.stopPropagation(); dismiss(); };
  dialog.showModal();
  void load();
  return { close: dismiss };
}
