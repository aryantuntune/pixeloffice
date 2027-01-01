import type { AdminPanel } from "../admin-session";
import { MeetingAudience, floorInvitees, type AudienceChoice, type Invitation, type Invitee } from "../meeting-audience";
import { directoryRefresh } from "./directory-refresh";
import type { Store } from "./state";

/** Render the private audience choice without ever putting user IDs into the DOM. */
export function createMeetingPicker(scope: AdminPanel, store: Store, manage: boolean) {
  const audience = new MeetingAudience(store.self());
  const root = document.createElement("div");
  root.className = "admin-participants";
  const label = document.createElement("label");
  label.className = "admin-field";
  const choice = document.createElement("select");
  choice.append(
    new Option("Specific people", "people"), new Option("Just me", "self"),
    new Option("Everyone in the office", "everyone"),
  );
  label.append("Invite", choice);

  const organizer = document.createElement("span");
  organizer.className = "admin-organizer";
  organizer.textContent = audience.organizerName + " · You (organizer)";
  const picker = document.createElement("div");
  const bar = document.createElement("div");
  bar.className = "admin-users-bar";
  const title = document.createElement("span");
  title.textContent = manage ? "Online colleagues" : "People on your floor";

  const status = document.createElement("div");
  status.className = "admin-status";
  status.setAttribute("role", "status");
  const list = document.createElement("div");
  list.className = "admin-participants-list";
  const refresh = directoryRefresh(list, reload);
  bar.append(title, refresh.button);
  picker.append(bar, list, status);
  const warning = document.createElement("div");
  warning.className = "admin-status";
  warning.hidden = true;
  warning.textContent = "Everyone can join, including people who arrive later. Calendar invitations can only reach known online addresses.";
  root.append(label, organizer, picker, warning);

  const rows = new Map<string, HTMLLabelElement>();
  let error = "";
  function render() {
    const people = audience.rows();
    const keep = new Set(people.map(p => p.id));
    for (const [id, row] of rows) {
      if (keep.has(id)) continue;
      if (row.contains(document.activeElement)) choice.focus();
      row.remove();
      rows.delete(id);
    }
    for (const { id, label, kind, context, ambiguous, review, checked, unavailable } of people) {
      let row = rows.get(id);
      if (!row) {
        row = document.createElement("label");
        row.className = "admin-check";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.addEventListener("change", () => {
          audience.toggle(id, input.checked);
          render();
        });
        row.append(input, document.createElement("span"));
        rows.set(id, row);
        list.append(row);
      }
      const input = row.firstChild as HTMLInputElement;
      const blocked = !!ambiguous && !checked;
      if (blocked && input === document.activeElement) choice.focus();
      input.checked = checked;
      input.disabled = blocked;
      row.classList.toggle("unavailable", !!(unavailable || ambiguous || review));
      const name = row.lastChild as HTMLSpanElement;
      name.textContent = label;
      const detail = unavailable ? "Unavailable" : ambiguous ? "Can’t tell these colleagues apart" :
        context ? kind + " · " + context : "";
      if (detail || review) {
        const hint = document.createElement("small");
        hint.textContent = [detail, review ? "Details changed. Clear this choice." : ""].filter(Boolean).join(". ");
        name.append(hint);
      }
    }
    const review = people.some(p => p.review);
    status.className = error || review ? "admin-status error" : "admin-status";
    status.textContent = error || (refresh.pending ? "Checking participants…" :
      !audience.ready ? "Waiting for your floor…" :
      review ? "Clear the marked choice and select again." :
      !people.length ? "No other colleagues here. You can still select Just me." :
      audience.count ? `You and ${audience.count} selected` : "Choose at least one colleague.");
  }

  let request = 0;
  async function loadOnline() {
    const current = ++request;
    refresh.setPending(true);
    error = "";
    render();
    const result = await scope.read<{ users: Invitee[] }>("/api/users");
    if (!result || !scope.current || current !== request) return;
    refresh.setPending(false);
    const users = result.ok && Array.isArray(result.data?.users) ? result.data.users : null;
    audience.refresh(users, store.get().building?.floors);
    if (!users) error = result.ok ? "Could not read the participant list." : result.error;
    render();
  }

  function syncFloor() {
    if (scope.current && audience.refresh(floorInvitees(store.get()))) render();
  }
  function reload() {
    if (!scope.current) return;
    if (manage) void loadOnline();
    else syncFloor();
  }

  if (!manage) {
    // Coalesce movement updates and touch the DOM only when the people change.
    let frame = 0;
    const unsubscribe = store.subscribe(() => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; syncFloor(); });
    });
    scope.signal.addEventListener("abort", () => {
      unsubscribe();
      cancelAnimationFrame(frame);
    }, { once: true });
  }
  choice.addEventListener("change", () => {
    picker.hidden = choice.value !== "people";
    warning.hidden = choice.value !== "everyone";
    if (!picker.hidden) reload();
  });
  render();
  reload();

  return {
    root,
    list,
    async recheck() {
      if (manage && choice.value === "people" && scope.current) await loadOnline();
    },
    invitation(): Invitation {
      if (!manage) {
        syncFloor();
        if (!audience.ready) return { ok: false, error: "Wait for your floor to load before scheduling." };
      }
      if (choice.value === "people" && refresh.pending) return { ok: false, error: "Wait for the participant list." };
      return audience.invitation(choice.value as AudienceChoice);
    },
  };
}
