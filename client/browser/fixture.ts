import {
  buildDefaultBuilding, parseBuildingDraft, PresenceState, serializeBuilding, type ActiveGame, type BuildingJSON, type PoolBall,
} from "@pixeloffice/shared";
import "../src/styles.css";
import "../src/atelier.css";
import "../src/ui/map-studio.css";
import { createHud } from "../src/ui/hud";
import { mountCompactViewport } from "../src/ui/compact-viewport";
import { mountOfficeChat } from "../src/ui/office-chat";
import { mountEmoteBar } from "../src/ui/emote-bar";
import { mountSettings } from "../src/ui/settings";
import { mountMinimap } from "../src/ui/minimap";
import { openFloors } from "../src/studio/floor-dialog";
import { mountGameOverlay } from "../src/ui/games";
import { Store } from "../src/ui/state";

// Keep the production controls, native dialogs and browser defaults. No room or persistence.
function floors() {
  const shell = document.createElement("dialog");
  shell.className = "ms-shell";
  document.body.append(shell);
  shell.showModal();
  const plan = serializeBuilding(buildDefaultBuilding());
  const original = JSON.stringify(plan);
  let added = 0, declined = 0, unexpected = 0;
  // A new floor has no links yet, so validate the draft schema.
  function inspect(next: BuildingJSON, id: string | undefined) {
    const draft = parseBuildingDraft(next);
    const last = draft.floors.at(-1)!;
    return {
      office: draft.name, count: draft.floors.length, selected: last.id === id,
      floor: last.name, index: last.index, width: last.width, height: last.height,
      spawn: last.spawn,
      empty: last.solid.every(row => row.every(tile => !tile)) && !Object.keys(last.anchors).length &&
        !last.desks.length && !last.areas.length && !last.walls.length && !last.portals.length && !last.furniture.length,
    };
  }
  let proposal: ReturnType<typeof inspect> | undefined;
  openFloors(shell, plan, plan.floors[0], {
    apply(next, id) { added++; proposal = inspect(next, id); },
    replace(next) { declined++; proposal = inspect(next, next.entryFloorId); return false; },
    connect() { unexpected++; },
    inspect() { unexpected++; },
  });
  return () => ({
    added, declined, unexpected, ...(proposal && { proposal }), unchanged: JSON.stringify(plan) === original,
  });
}

function showGame(game: ActiveGame) {
  const root = document.createElement("div");
  root.id = "hud-root";
  document.body.append(root);
  let commands = 0;
  const count = () => { commands++; };
  const overlay = mountGameOverlay(root, new Store("p1"), {
    onGameInput: count, onJoinGame: count, onLeaveGame: count,
    onSetStatus: count, onJoinEvent: count, onLeaveEvent: count, onJoinMeeting: count, onLeaveMeeting: count,
  });
  const original = JSON.stringify(game);
  overlay.render(game);
  return () => ({ commands, unchanged: JSON.stringify(game) === original });
}

function pool(): ActiveGame {
  // A non-scratch foul late in a rack. One ball of each group and the eight remain.
  const balls = Array.from({ length: 16 }, (_, id): PoolBall => ({
    id, kind: id === 0 ? "cue" : id === 8 ? "eight" : id < 8 ? "solid" : "stripe",
    x: id === 0 ? 42 : 103 + (id % 5) * 12, y: id === 0 ? 50 : 29 + Math.floor(id / 5) * 13,
    vx: 0, vy: 0, pocketed: ![0, 7, 8, 15].includes(id),
  }));
  return {
    id: "lounge:pool", type: "pool", status: "playing", turnId: 12,
    player1: { sessionId: "p1", avatarId: "ruby", name: "AlexandriaMontgomeryWest" },
    player2: { sessionId: "p2", avatarId: "sapphire", name: "東京本社商品開発設計研究関係者高橋美咲テスト人" },
    score1: 0, score2: 0, winnerSessionId: null,
    state: {
      balls, assignedGroups: { p1: "solid", p2: "stripe" }, currentTurn: "p1",
      animating: false, ballInHand: true,
      lastEvent: { potted: [], scratch: false, foul: true, firstContactId: null, reason: "foul" },
    },
  };
}

function ticTacToe(): ActiveGame {
  return {
    id: "lounge:tic-tac-toe", type: "tic-tac-toe", status: "playing", turnId: 5,
    player1: { sessionId: "p1", avatarId: "ruby", name: "AlexandriaMontgomeryWest" },
    player2: { sessionId: "p2", avatarId: "sapphire", name: "東京本社商品開発設計研究関係者高橋美咲テスト人" },
    score1: 0, score2: 0, winnerSessionId: null,
    state: { turn: "p1", board: ["X", "", "O", "", "X", "O", "", "", ""] },
  };
}

function compactOffice() {
  document.body.className = "office-route";
  const game = document.createElement("div"), root = document.createElement("div");
  game.id = "game-root";
  root.id = "hud-root";
  document.body.append(game, root);
  const building = buildDefaultBuilding(), floor = building.floors.find(f => f.index === 2)!;
  const store = new Store("self");
  store.welcome({
    self: {
      sessionId: "self", userId: "p1", name: "Riley", department: "Engineering", avatarId: "ruby",
      x: 1, y: 1, dir: "down", floorId: floor.id, presence: PresenceState.AVAILABLE, source: "SYSTEM",
    },
    building, players: [], events: [], meeting: null,
  });
  store.acceptFloor(floor);
  let actions = 0, locked = false;
  const count = () => { actions++; };
  // Keep Tools available throughout both passes. The ordinary toast
  // expires after six seconds, which would change the tab order mid-test.
  const notices = document.createElement("div");
  notices.className = "toast-stack";
  const tip = document.createElement("div");
  tip.className = "toast toast-invitation";
  tip.textContent = "Studio review is starting in Studio. Choose Join to attend.";
  notices.append(tip);
  root.append(notices);
  const chat = mountOfficeChat(root, () => {});
  chat.welcome({}, null);
  chat.ready(() => { count(); return false; });
  const hud = createHud(root, store, {
    onJoinMeeting: count, onLeaveMeeting: count, onJoinEvent: count, onLeaveEvent: count,
    onSetStatus: count, onGameInput: count, onLeaveGame: count,
  });
  mountEmoteBar(chat.bar, { onEmote: count });
  const settings = mountSettings(root, {
    onZoom: count, onReducedMotion: count, onHideNpcs: count, onShowTour: count,
    onLocationSync: count, onLocationRequest: count,
  });
  // Same launcher labels and production styles, without loading either editor.
  for (const [kind, title] of [["admin", "\u{1F6E0} Admin"], ["ms", "Map Studio"]]) {
    const trigger = document.createElement("button");
    trigger.className = kind + "-trigger";
    trigger.textContent = title;
    trigger.onclick = count;
    root.append(trigger);
  }
  const map = mountMinimap(root, store, { onLocate: count, isNpcHidden: () => false });
  store.subscribe(() => { hud.render(); map.render(); });
  mountCompactViewport(root, game, {
    resizeGame() {}, onInputLock: active => { locked = active; },
    onSettled: () => { hud.fitMenus(); settings.fitPopup(); },
  });
  const showInvitation = (kind: "none" | "short" | "both") => store.setMeeting(kind === "none" ? null : {
    id: kind, startTime: 1, endTime: 2, participantIds: [], roomName: "Studio",
    title: kind === "short" ? "Studio review" : "Planning the next workshop with all engineering teams",
    meetLink: kind === "both" ? "https://example.invalid/meeting" : undefined,
  });
  Object.assign(window, { showInvitation });
  showInvitation("short");
  return () => ({ actions, locked });
}

const result = location.hash === "#compact" ? compactOffice()
  : location.hash === "#pool" ? showGame(pool())
  : location.hash === "#tic-tac-toe" ? showGame(ticTacToe()) : floors();
Object.assign(window, { result });
