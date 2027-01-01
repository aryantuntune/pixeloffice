import type { StudioOverview } from "./drafts";
import { button, element } from "./inspector";
import type { PublicationReview, StudioPublisher } from "./publication";
import "../ui/publication.css";

export function publicationControls(
  publisher: StudioPublisher, list: StudioOverview, review: () => void, refresh: () => void,
) {
  const reason = publisher.availability(list);
  if (reason === null) return;
  const block = element("section");
  block.className = "ms-publish";
  const retry = publisher.unconfirmed;
  if (retry) {
    block.append(element("h3", "Publication unconfirmed"),
      element("p", publisher.retryNotice(list)));
  } else block.append(element("h3", "Live publication"));
  if (reason) block.append(element("p", reason));
  else block.append(button(retry ? "Review retry" : "Review publication", review));
  if (retry) {
    block.append(button("Stop retrying", () => {
      if (!confirm("Forget the pending request? This cannot cancel a publication on the server.")) return;
      publisher.stopRetrying();
      refresh();
    }));
  }
  return block;
}

function figures(view: PublicationReview) {
  const table = element("table");
  table.className = "ms-figures";
  const heading = table.createTHead().insertRow();
  for (const name of ["Office", (view.retry ? "Reviewed v" : "Live v") + view.version, "Draft " + view.draft]) {
    const th = element("th", name);
    th.scope = "col";
    heading.append(th);
  }
  const body = table.createTBody();
  for (const [title, key] of [
    ["Name", "name"], ["Plan ID", "id"], ["Floors", "floors"],
    ["Desks", "desks"], ["Meeting spaces", "rooms"], ["Entrance", "entrance"], ["Arrivals", "arrival"],
  ] as const) {
    const row = body.insertRow();
    const label = element("th", title);
    label.scope = "row";
    row.append(label);
    for (const side of [view.live, view.saved]) {
      const value = element("td", String(side[key]));
      if (key === "entrance") value.append(element("small", side.entranceId));
      row.append(value);
    }
  }
  return table;
}

/** A review uses its own panel, focus target and explicit button. Never
 * route Enter on a form, a save shortcut or the initial click to confirm. */
export async function showPublication(
  content: HTMLElement, publisher: StudioPublisher, list: StudioOverview, signal: AbortSignal,
  back: () => void, complete: (message: string) => void,
) {
  const status = element("p", "Checking both versions…");
  status.setAttribute("role", "status");
  const problem = element("p");
  problem.setAttribute("role", "alert");
  const cancel = button("Back to drafts", back);
  const buttons = element("div");
  buttons.className = "ms-draft-row";
  buttons.append(cancel);
  content.replaceChildren(status, problem, buttons);

  try {
    const view = await publisher.review(list, signal);
    if (signal.aborted) return;
    const text = view.retry
      ? "The earlier request may have succeeded. Retrying can publish this exact draft if it did not."
      : "This will change the office for everyone. People keep their positions. New arrivals use the entrance below.";
    const info = element("p", text);
    const submit = element("button", view.retry ? "Retry publication" : "Publish draft " + view.draft);
    submit.type = "button";
    submit.className = "ms-primary";
    submit.onclick = event => { if (event.detail < 2) void send(); };
    status.textContent = "";
    content.insertBefore(info, status);
    content.insertBefore(figures(view), status);
    const changes = view.changes;
    if (changes.length < 2) {
      content.insertBefore(element("p", changes[0] ?? "Office settings only. Floor plans stay the same."), status);
    } else {
      const details = element("details");
      details.append(element("summary", changes.length + " affected floors"));
      for (const change of changes) details.append(element("p", change));
      content.insertBefore(details, status);
    }
    if (view.temporary) {
      const warning = element("p", "Temporary office. A server restart will discard this publication.");
      warning.className = "ms-temporary";
      content.insertBefore(warning, status);
    }
    buttons.append(submit);

    async function send() {
      if (submit.disabled || signal.aborted) return;
      submit.disabled = cancel.disabled = true;
      status.textContent = "Publishing draft " + view.draft + "…";
      try {
        const message = await publisher.confirm(view, signal);
        if (!signal.aborted) complete(message);
      } catch (error) {
        if (!signal.aborted) fail(error);
      }
    }
  } catch (error) {
    if (!signal.aborted) fail(error);
  }

  function fail(error: unknown) {
    status.textContent = "";
    problem.textContent = error instanceof Error ? error.message : "Check the latest office version in Drafts.";
    buttons.replaceChildren(cancel);
    cancel.disabled = false;
    cancel.focus();
    problem.scrollIntoView({ block: "nearest" });
  }
}
