import { closePanel, ownPanel } from "./panel-lifetime";
import type { LayoutPublication } from "@pixeloffice/shared";
import { revealFocusedControl, watchControlVisibility } from "../ui/control-visibility";
import { exportFeedback, type MapDownloadResult } from "./map-download";
import { freshId, type StudioDocument } from "./document";
import type { DraftSession, DraftStore, StudioOverview } from "./drafts";
import type { StudioPublisher } from "./publication";
import { publicationControls, showPublication } from "./publication-view";
import { DraftRequestError } from "./draft-http";
import { inspectDraft } from "./draft-inspection";
import type { Sprite } from "./floor-raster";
import { button, element } from "./inspector";

interface DraftActions {
  texture: Sprite;
  exportCopy(): MapDownloadResult;
  published(note: string): void;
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

function preventRepeatedEnter(event: KeyboardEvent) {
  if (event.key === "Enter" && event.repeat && !event.isComposing) event.preventDefault();
}

/** Keep different names with the same prefix distinguishable when
 * the closed picker clips its label. The heading already shows the
 * current name in full. Keep the native option as its accessible value. */
function selectedChoice(select: HTMLSelectElement, withPlanId = false) {
  const caption = element("p");
  caption.className = "ms-choice";
  const show = () => {
    const option = select.options[select.selectedIndex];
    const summary = option?.dataset.summary ?? option?.textContent;
    caption.replaceChildren();
    if (!option || !summary) return;
    const label = element("span", summary);
    label.setAttribute("aria-hidden", "true");
    caption.append(label);
    if (withPlanId) {
      const identity = element("span", "ID " + option.value);
      identity.className = "ms-plan-id";
      caption.append(" · ", identity);
    }
  };
  select.addEventListener("change", show);
  show();
  return caption;
}

/** A short-lived view of the server catalogue. Only explicit actions can
 * replace the plan, advance a revision or send any writes. */
export function openDrafts(
  parent: HTMLElement, store: DraftStore, session: DraftSession, publisher: StudioPublisher, actions: DraftActions,
) {
  const dialog = element("dialog");
  dialog.className = "ms-drafts";
  dialog.setAttribute("aria-labelledby", "ms-draft-title");
  const title = element("h2", "Office drafts");
  title.id = "ms-draft-title";
  title.tabIndex = -1;
  const intro = element("p");
  const close = button("Close", dismiss);
  const note = element("p");
  note.setAttribute("role", "status");
  const summary = element("div");
  const content = element("div");
  const list = element("div");
  const inspection = element("div");
  inspection.className = "ms-draft-inspection";
  inspection.hidden = true;
  const versionsPanel = element("div");
  const problem = element("p");
  problem.setAttribute("role", "alert");
  const source = session.source;
  const doc = source?.doc;
  const refresh = element("button", "Refresh list");
  refresh.type = "button";
  // Space and pointer clicks can complete after the read that disabled them.
  // A new press always gets a fresh decision. Keyboard and AT clicks have no
  // pointer press and must not inherit a cancelled gesture.
  let busyPress = false;
  refresh.addEventListener("pointerdown", e => {
    busyPress = !!catalogue;
    // WebKit otherwise blurs a keyboard-focused button on a redundant press.
    if (busyPress && document.activeElement === refresh) e.preventDefault();
  });
  refresh.onclick = e => {
    if (e.detail > 0 && busyPress) return;
    if (!catalogue && !refresh.disabled && !refresh.hidden) void load();
  };
  refresh.onkeydown = e => {
    if ((catalogue || e.repeat) && (e.key === "Enter" || e.key === " ")) e.preventDefault();
  };
  // This result belongs to the explicit download. Catalogue reads, saves and
  // publication review own the other two notices and may update them later.
  const result = element("div");
  result.className = "ms-export-result";
  result.setAttribute("role", "status");
  let exportScroll: number | undefined;
  const download = button("Export JSON", () => {
    if (!dialog.open || !dialog.isConnected || !doc || download.hidden) return;
    const footer = document.activeElement === dialog ? dialog : visibleFooterAction();
    const outcome = actions.exportCopy();
    if (!dialog.open || !dialog.isConnected) return;
    result.textContent = exportFeedback[outcome];
    result.classList.toggle("ms-alert", outcome !== "requested");
    keepInView(footer);
  });
  download.onkeydown = preventRepeatedEnter;
  download.hidden = !doc;

  let reading: AbortController | undefined;
  // Only the catalogue owns Refresh. Publication review may also use reading.
  let catalogue: AbortSignal | undefined;
  let writing = false;
  let uncertain = false;
  let temporary = false;
  let disposeInspection: (() => void) | undefined;

  function retireInspection() {
    if (!disposeInspection) return;
    disposeInspection();
    disposeInspection = undefined;
    inspection.hidden = true;
    list.hidden = false;
    download.hidden = !doc;
    title.textContent = "Office drafts";
  }

  function retireRead() {
    retireInspection();
    reading?.abort();
    catalogue = undefined;
    exportScroll = undefined;
    refresh.removeAttribute("aria-disabled");
  }

  function dismiss() {
    closePanel(dialog);
  }

  function error(e: unknown) {
    problem.textContent = e instanceof Error ? e.message : "Cannot read drafts. Export a copy.";
    problem.scrollIntoView({ block: "nearest" });
  }

  async function run(work: () => Promise<string | null>, write = false) {
    if (session.busy || !dialog.open) return;
    retireRead();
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
      actions.accept(opened.doc, message + (temporary ? " Temporary storage. Export before restart." : ""));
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
      if (dialog.open) {
        note.textContent = "";
        content.inert = false;
        refresh.disabled = false;
      }
    }
  }

  function editCopy(storeId: string) {
    if (!doc) return;
    retireRead();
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
      void run(() => session.save(storeId, { id: copyId, name: name.value }), true);
    };
    content.replaceChildren(form);
    problem.textContent = "";
    name.select();
    name.focus();
  }

  function current(overview: StudioOverview) {
    if (!doc || !source) return;
    const own = overview.maps.find(plan => plan.id === doc.plan.id);
    const local = source.base?.draftRevision;
    const changed = !!source.base && (source.base.storeId !== overview.storeId || source.base.id !== doc.plan.id);
    const exists = changed || (own?.draftRevision !== local);
    const save = button("Save draft", () => void run(() => session.save(overview.storeId), true));
    save.dataset.replace = "";
    save.className = "ms-primary";
    save.disabled = exists || !!doc.collision || (!!local && !doc.dirty);
    const copy = button("Save a copy", () => editCopy(overview.storeId));
    copy.disabled = !!doc.collision;
    if (exists) copy.className = "ms-primary";
    const status = source.origin === "live" ? "Live copy" :
      source.origin === "file" ? "Imported file" : "New plan";
    content.append(element("h3", doc.plan.name), element("p", (local ? "Editing draft " + local : status) + (doc.dirty ? " · Unsaved edits" : "")));
    if (exists) {
      content.append(element("p", changed || !own ? "Draft storage changed. Save a copy or open a fresh draft." :
        local ? "The server now has draft " + own.draftRevision +
        ". Save a copy or open that draft below." : "This plan ID already exists. Open the saved draft below or save a copy."));
    }
    if (doc.collision) content.append(element("p", "Review the collision grid in Layout checks before saving."));
    content.append(group(save, copy), versionsPanel);
  }

  function plans(overview: StudioOverview) {
    const select = element("select");
    for (const plan of overview.maps) {
      const live = overview.activeId === plan.id && overview.activeDraftRevision === plan.draftRevision;
      const detail = "Draft " + plan.draftRevision + (live ? " · Live" : "");
      const option = new Option(plan.name + " · " + detail, plan.id);
      if (plan.id === doc?.plan.id && plan.name === doc.plan.name) option.dataset.summary = detail;
      option.selected = plan.id === doc?.plan.id;
      select.add(option);
    }
    const open = button("Open draft", () => {
      if (list.hidden || !content.contains(open)) return;
      if (doc?.dirty && !confirm("Replace your unsaved edits with this saved draft?")) return;
      void run(() => session.open(select.value, overview.storeId));
    });
    const inspect = button("Inspect draft", () => {
      const selected = overview.maps.find(plan => plan.id === select.value);
      if (!selected || inspect.disabled || disposeInspection || !dialog.open || !dialog.isConnected || content.inert ||
          !content.contains(inspect) || session.busy || session.retained || session.source !== source) return;
      const scroll = dialog.scrollTop;
      const working = doc?.plan;
      const current = () => dialog.open && dialog.isConnected && !inspection.hidden &&
        session.source === source && doc?.plan === working && !session.retained && !session.busy;
      const back = button("Back to drafts", () => {
        if (!inspection.contains(back) || !dialog.open) return;
        if (!current()) {
          void load();
          title.focus();
          return;
        }
        retireInspection();
        dialog.scrollTop = scroll;
        const target = content.contains(inspect) ? inspect : title;
        target.focus({ preventScroll: true });
        revealFocusedControl(dialog, refresh);
      });
      back.onkeydown = preventRepeatedEnter;
      title.textContent = "Inspect draft";
      list.hidden = download.hidden = true;
      inspection.hidden = false;
      inspection.append(group(back), element("h3", selected.name),
        element("p", "Draft " + selected.draftRevision + " · ID " + selected.id + " · Read only"));
      dialog.scrollTop = 0;
      title.focus({ preventScroll: true });
      disposeInspection = inspectDraft(inspection, store, selected, overview.storeId, actions.texture, current);
    });
    inspect.onkeydown = preventRepeatedEnter;
    open.disabled = inspect.disabled = !select.options.length;
    const choices = group(field("Saved plans", select), inspect, open);
    choices.classList.add("ms-saved-plans");
    content.append(choices, selectedChoice(select, true));
  }

  function history(versions: LayoutPublication[], storeId: string) {
    if (!versions.length || !source?.base?.draftRevision) return;
    const select = element("select");
    versions.forEach((v, i) => {
      const option = new Option("Version " + v.revision + " · " + v.name, String(i));
      if (v.name === doc?.plan.name) option.dataset.summary = "";
      select.add(option);
    });
    const restore = button("Restore as draft", () => {
      const version = versions[select.selectedIndex];
      if (!version || !confirm("Replace saved draft " + source.base?.draftRevision +
        (doc?.dirty ? " and discard your unsaved edits" : "") + " with published version " + version.revision +
        "? This creates a new draft. The live office stays the same.")) return;
      void run(() => session.restore(version, storeId), true);
    });
    restore.dataset.replace = "";
    versionsPanel.append(group(field("Published versions for this plan", select), restore), selectedChoice(select));
  }

  function review(list: StudioOverview) {
    if (!dialog.open || session.busy) return;
    retireRead();
    const { signal } = reading = new AbortController();
    title.textContent = publisher.unconfirmed ? "Review retry" : "Review publication";
    intro.hidden = refresh.hidden = true;
    note.textContent = problem.textContent = "";
    summary.replaceChildren();
    dialog.scrollTop = 0;
    title.focus();
    void showPublication(content, publisher, list, signal, () => void load(), message => {
      dismiss();
      actions.published(message);
    });
  }

  // The results are inserted above these stable buttons. Sample immediately
  // before each render so a deliberate scroll or focus change wins.
  function visibleFooterAction() {
    const target = document.activeElement;
    // WebKit leaves focus on the dialog after a pointer activation. Follow
    // only an export made during this read, until a scroll or focus change.
    if (target === dialog && exportScroll === dialog.scrollTop) return dialog;
    exportScroll = undefined;
    if (target !== refresh && target !== download) return;
    const panel = dialog.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    if (rect.top < panel.bottom && rect.bottom > panel.top) return target;
  }

  function keepInView(target: Element | undefined) {
    if (!target || target !== document.activeElement || !dialog.open || !dialog.isConnected) return;
    if (target === dialog) {
      download.scrollIntoView({ block: "nearest", inline: "nearest" });
      exportScroll = catalogue ? dialog.scrollTop : undefined;
    } else revealFocusedControl(dialog, refresh);
  }

  async function load() {
    if (session.busy || !dialog.open) return;
    retireRead();
    const { signal } = reading = new AbortController();
    publisher.dismissReview();
    if (session.retained && doc) {
      title.textContent = "Previous office";
      intro.textContent = "Export a copy before opening the current office. You can also close this panel and keep editing.";
      refresh.hidden = true;
      summary.replaceChildren(element("h3", doc.plan.name),
        element("p", doc.dirty ? "This copy has unsaved edits." : "The current office is unchanged."));
      if (publisher.unconfirmed) summary.append(element("p", "Publication in the previous office is still unconfirmed."));
      const reopen = button("Open current office", () => {
        if (!dialog.open || session.busy || !session.retained) return;
        if (doc.dirty && !confirm("Replace your unsaved edits with the current office?")) return;
        if (publisher.unconfirmed && !confirm("Stop retrying the previous publication? It may already have succeeded.")) return;
        void run(async () => {
          const message = await session.reopen();
          if (message) publisher.stopRetrying();
          return message;
        });
      });
      reopen.className = "ms-primary";
      content.replaceChildren(group(reopen));
      return;
    }
    if (intro.hidden) {
      title.textContent = "Office drafts";
      dialog.scrollTop = 0;
      title.focus();
    }
    intro.hidden = refresh.hidden = false;
    intro.textContent = "";
    catalogue = signal;
    refresh.setAttribute("aria-disabled", "true");
    content.replaceChildren();
    versionsPanel.replaceChildren();
    summary.replaceChildren();
    problem.textContent = "";
    note.textContent = "Checking storage…";
    let footer: Element | undefined;
    try {
      const overview = await store.overview(signal);
      if (signal.aborted) return;
      footer = visibleFooterAction();
      const storage = element("p", storageNotes[overview.storageMode]);
      temporary = overview.storageMode !== "postgres";
      storage.className = temporary ? "ms-temporary" : "";
      summary.append(storage, element("p", "Live version " + overview.activeRevision + " · " + overview.activeId +
        (overview.activeDraftRevision ? " · From draft " + overview.activeDraftRevision : "")));
      intro.textContent = overview.publicationEnabled === true
        ? "Saving updates the shared draft. Publishing changes the office for everyone."
        : "Save and review changes here. The live office stays unchanged.";
      current(overview);
      const controls = publicationControls(publisher, overview, () => review(overview), () => void load());
      if (controls) content.append(controls);
      plans(overview);
      const base = source?.base;
      if (doc && base?.storeId === overview.storeId && base.id === doc.plan.id && overview.maps.some(p =>
        p.id === doc.plan.id && p.draftRevision === base.draftRevision && p.publishedRevision)) {
        note.textContent = "Loading published versions…";
        keepInView(footer);
        const versions = await store.history(doc.plan.id, overview.storeId, signal);
        if (signal.aborted) return;
        footer = visibleFooterAction();
        history(versions, overview.storeId);
      }
    } catch (e) {
      if (signal.aborted) return;
      footer = visibleFooterAction();
      error(e);
    } finally {
      if (catalogue === signal) {
        catalogue = undefined;
        refresh.removeAttribute("aria-disabled");
        note.textContent = "";
        keepInView(footer);
      }
    }
  }

  list.append(intro, summary, content, note, problem, result);
  dialog.append(group(title, close), list, inspection, group(download, refresh));
  parent.append(dialog);
  dialog.onkeydown = e => {
    e.stopPropagation();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") e.preventDefault();
  };
  dialog.oncancel = e => { e.preventDefault(); e.stopPropagation(); dismiss(); };
  dialog.showModal();
  const stopWatching = watchControlVisibility(dialog, refresh);
  ownPanel(dialog, stopWatching, retireRead, () => publisher.dismissReview(), () => session.cancel(),
    () => actions.closed(writing || uncertain));
  void load();
  return { close: dismiss };
}
