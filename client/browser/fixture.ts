import {
  buildDefaultBuilding, parseBuilding, parseBuildingDraft, PRESENCE_META, PresenceState, serializeBuilding, type ActiveGame, type BuildingJSON, type JoinedEvent, type PoolBall,
} from "@pixeloffice/shared";
import "../src/styles.css";
import "../src/atelier.css";
import "../src/ui/map-studio.css";
import "../src/ui/call-offers.css";
import "../src/ui/call-layout.css";
import { mountCallLayout } from "../src/ui/call-layout";
import { mountCallPanel } from "../src/ui/call-panel";
import { mountVideoTile } from "../src/ui/call-video";
import { mountDockTool } from "../src/ui/call-tools";
import { compactOffice } from "../src/office-viewport";
import { FloorSyncController } from "../src/floor-sync";
import type { FloorSyncCodePayload, SetLocationSyncPayload } from "@pixeloffice/shared";
import { createHud } from "../src/ui/hud";
import { hudRows } from "../src/ui/hud-rows";
import { mountCompactViewport } from "../src/ui/compact-viewport";
import { mapReadinessFixture } from "./map-readiness.fixture";
import { mountOfficeChat } from "../src/ui/office-chat";
import { mountEmoteBar } from "../src/ui/emote-bar";
import { mountSettings } from "../src/ui/settings";
import { mountMinimap } from "../src/ui/minimap";
import { openFloors } from "../src/studio/floor-dialog";
import { blankOffice } from "../src/studio/floor-edits";
import { withCollision } from "../src/studio/document";
import { openFurniture } from "../src/studio/furniture-dialog";
import { inspectionFixture, studioFixture } from "./studio.fixture";
import { directoryFixture } from "./directory.fixture";
import { playbackFixture } from "./playback.fixture";
import { mountGameOverlay } from "../src/ui/games";
import { ProfileEditor } from "../src/ui/profile";
import { showEmoteFeedback } from "../src/emote-feedback";
import { Store } from "../src/ui/state";
import { Toasts } from "../src/ui/toasts";

// Keep production controls in a disposable browser context. No office session.
function popups() {
  let attempts = 0, requests = 0;
  Object.defineProperty(window, "Notification", {
    value: class {
      static permission = "granted";
      static async requestPermission() { requests++; return "granted"; }
      constructor() { attempts++; }
    },
  });
  const unexpected = () => { throw Error("Unexpected Settings action"); };
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const settings = mountSettings(hud, {
    onZoom: unexpected, onReducedMotion: unexpected, onHideNpcs: unexpected,
    onShowTour: unexpected, onLocationSync: unexpected, onLocationRequest: unexpected,
  });
  settings.desktopPopups.connect(() => true);
  return () => {
    let bubbles = 0, messages = 0;
    showEmoteFeedback(
      { sessionId: "peer", emote: "WAVE" }, "Test", "self",
      { showEmote: () => { bubbles++; } },
      { showReaction: (message, emote) => {
        if (message !== "Test waved" || emote !== "WAVE") throw Error("Unexpected reaction notice");
        messages++;
        return () => {};
      } },
      settings.desktopPopups,
    );
    return { attempts, requests, bubbles, messages };
  };
}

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

function furnitureLayers() {
  const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 12, height: 8 });
  const rug = (x: number) => ({ kind: "rug" as const, x, y: 2, w: 1, h: 1, solid: false });
  plan.floors[0].furniture.push(rug(2), rug(2), rug(7));
  return studioFixture(plan);
}

function objectLabels() {
  const plan = blankOffice("layers", "Workshop", { name: "Ground", width: 24, height: 12 });
  const floor = plan.floors[0];
  floor.spawn = { x: 2, y: 2 };
  const area = (name: string, x: number, y = 2) => ({
    name, x, y, w: 3, h: 3, type: "DEPARTMENT" as const, department: "Design" as const,
  });
  floor.areas = [
    area("Arrival point", 2), area("Rug", 7), area("Rug · 13, 2", 14),
    area("Design consultation and open discussion", 2, 7), area("North room", 9, 7),
  ];
  const rug = (x: number, w: number) => ({ kind: "rug" as const, x, y: 2, w, h: 1, solid: false });
  floor.furniture.push(rug(7, 1), rug(13, 2), rug(14, 1));
  return studioFixture(serializeBuilding(parseBuilding(plan)));
}

function arrangements() {
  const plan = blankOffice("library", "Library", { name: "Ground", width: 20, height: 12 });
  const floor = plan.floors[0];
  floor.areas = [{ name: "Reading room", type: "DEPARTMENT", department: "Design", x: 1, y: 1, w: 18, h: 10 }];
  floor.furniture = [
    { kind: "rug", x: 2, y: 1, w: 6, h: 4, solid: false },
    { kind: "rug", x: 11, y: 1, w: 7, h: 4, solid: false },
    { kind: "table", x: 8, y: 8, w: 4, h: 2, solid: true },
    { kind: "chair-design", x: 8, y: 10, w: 1, h: 1, solid: false },
    { kind: "chair-design", x: 11, y: 10, w: 1, h: 1, solid: false },
    { kind: "plant", x: 2, y: 9, w: 1, h: 1, solid: true },
    { kind: "plant", x: 17, y: 9, w: 1, h: 1, solid: true },
  ];
  plan.floors[0] = withCollision(floor);
  return studioFixture(plan);
}

function furniture() {
  const shell = document.createElement("dialog");
  shell.className = "ms-shell";
  document.body.append(shell);
  shell.showModal();
  const plan = blankOffice("library", "Workshop", { name: "Ground", width: 7, height: 5 });
  let actions = 0;
  const unexpected = () => { actions++; };
  openFurniture(shell, plan, plan.floors[0], { x: 1, y: 1 }, {
    checkEdit: unexpected, accept: unexpected, aim: unexpected,
  });
  return () => actions;
}

// Use real placement styles and inert, fixed-size panel contents.
function callBounds() {
  const surface = document.createElement("div");
  surface.className = "call-surfaces";
  document.body.append(surface);
  return () => {
    const inbox = document.createElement("div");
    inbox.className = "call-invitations";
    const card = document.createElement("div");
    card.style.height = "139px";
    inbox.append(card);
    const dock = document.createElement("div");
    dock.className = "call-root";
    const panel = document.createElement("div");
    panel.style.cssText = "width: 300px; height: 120px";
    dock.append(panel);
    surface.replaceChildren(dock, inbox);

    // Each style write and geometry read must happen in the same frame.
    function size(width: number, height: number) {
      inbox.style.setProperty("--offer-width", width + "px");
      inbox.style.setProperty("--inbox-height", height + "px");
      const rect = inbox.getBoundingClientRect();
      return [rect.width, rect.height, inbox.scrollHeight];
    }
    function place(x: number, y: number) {
      dock.style.setProperty("--panel-x", x + "px");
      dock.style.setProperty("--panel-y", y + "px");
      const rect = dock.getBoundingClientRect();
      return [rect.left, rect.top];
    }
    const origin = dock.getBoundingClientRect();
    const start = inbox.getBoundingClientRect();
    const moved = place(100, 40);
    const restored = place(0, 0);
    const limited = size(304, 59);
    const short = size(480, 420);
    inbox.append(card.cloneNode(), card.cloneNode());
    const multiple = size(480, 420);
    inbox.replaceChildren();
    return {
      origin: [origin.left, origin.top], moved, restored,
      natural: [start.width, start.height], limited, short, multiple, empty: size(304, 59),
    };
  };
}

// Exercise the placement controller and CSS with inert controls. There is no
// call session, device, media element or signaling in this fixture.
function callDock(ringing = false) {
  const { pressed } = dockFixture(ringing);
  return () => pressed;
}

function dockFixture(ringing = false) {
  const hud = document.createElement("div");
  hud.id = "hud-root";
  hud.classList.toggle("compact-office", compactOffice(innerWidth, innerHeight));
  document.body.append(hud);
  const dock = document.createElement("div");
  dock.className = "call-root";
  dock.innerHTML = `
    <div class="call-panel">
      <div class="call-panel-header">Video call · 2 people</div>
      <div class="call-tiles is-1on1"></div>
      <div class="call-controls">
        <button class="call-btn call-btn-mic">Mute</button>
        <button class="call-btn call-btn-cam">Camera on</button>
        <button class="call-btn call-btn-hangup">Leave</button>
      </div>
      <div class="call-resize-handle"></div>
    </div>`;
  const pressed: string[] = [];
  dock.querySelectorAll("button").forEach(button => {
    button.onclick = () => pressed.push(button.textContent ?? "");
  });
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  const layout = mountCallLayout(hud, dock, inbox);
  if (ringing) {
    const panel = dock.querySelector<HTMLElement>(".call-panel")!;
    panel.querySelector(".call-tiles")!.innerHTML = `
      <div class="call-tile"><span class="call-tile-name">Bailey</span></div>
      <div class="call-tile call-tile-self"><span class="call-tile-name">You</span></div>`;
    panel.querySelector(".call-panel-header")!.innerHTML = `
      <div class="call-panel-header-left">
        <div class="call-panel-title"><span>Video call · 2 people</span></div>
        <div class="call-pending" id="call-ringing-names">Ringing Alexandra Montgomery, Priyanka Venkataraman…</div>
        <div class="call-ringing-count">Ringing 2 people…</div>
        <div class="call-ringing-count is-short">2 ringing</div>
      </div>
      <div class="call-ringing-cue" aria-hidden="true">↕</div>
      <div class="call-panel-header-actions">
        <button class="call-panel-tool-btn"></button>
        <button class="call-panel-tool-btn"></button>
      </div>`;
    panel.querySelector(".call-btn-mic")!.textContent = "Unmute";
    panel.querySelector(".call-btn-cam")!.textContent = "Camera off";
    const [preview, theater] = Array.from(panel.querySelectorAll<HTMLButtonElement>(".call-panel-tool-btn"));
    mountDockTool(preview, "preview")(false);
    const drawTheater = mountDockTool(theater, "theater");
    drawTheater(false);
    theater.onclick = () => {
      drawTheater(panel.classList.toggle("is-theater"));
      layout.schedule();
    };
  }
  layout.schedule();
  return { hud, dock, inbox, layout, pressed };
}

// Exercise the real game modal and placement with inert call decisions.
// The call-panel tests cover the same controls with a synthetic admission.
function gameCalls() {
  const { hud, dock, inbox, layout, pressed } = dockFixture();
  const controls = Array.from(dock.querySelectorAll("button"));
  const moves: string[] = [];
  const mount = () => mountGameOverlay(hud, new Store("p1"), {
    gameForeground: layout.foreground,
    onGameInput: (_id, input) => moves.push(input.dir ?? String(input.colIndex ?? input.cellIndex)),
    onLeaveGame: () => moves.push("leave"),
    onSetStatus() {}, onJoinEvent() {}, onLeaveEvent() {}, onJoinMeeting() {}, onLeaveMeeting() {},
  });
  let overlay = mount();
  const board = ticTacToe();
  overlay.render({ ...board, player2: null, state: null, status: "waiting", turnId: 1 });
  function incoming(long = false) {
    const names = long
      ? "Morgan, Parker, Riley, Alexandra Patel Johnson, Christopher Lee Martin, Isabella Maria Navarro, " +
        "Alex Joseph Gonzales, Sofia Martinez Rivera, Mia Francesca Alvarez, Theodore Hunter Meyer, Robin Kumar Shah"
      : "Morgan";
    inbox.innerHTML = `
      <div class="call-ring">
        <div class="call-ring-title">Morgan is calling</div>
        <div class="call-ring-audience">Voice · ${long ? 11 : 1} in call</div>
        <div class="call-ring-sub">${names}</div>
        <div class="call-ring-note">Switching leaves your current call.</div>
        <div class="call-ring-btns">
          <button class="call-btn call-btn-reject">Stay in current call</button>
          <button class="call-btn call-btn-switch">Switch to voice</button>
        </div>
      </div>`;
    inbox.querySelectorAll("button").forEach(button => {
      button.onclick = () => pressed.push(button.textContent ?? "");
    });
    layout.schedule();
  }
  return () => ({
    pressed, moves, incoming,
    playing: () => overlay.render(board),
    connect() {
      overlay.destroy();
      overlay = mount();
      overlay.render(connectFour());
    },
    finished() {
      const game = connectFour();
      const board = Array.from({ length: 6 }, () => Array<string>(7).fill(""));
      board[5] = ["", "R", "R", "R", "R", "Y", "Y"];
      board[4][3] = "Y";
      overlay.render({
        ...game, status: "gameover", winnerSessionId: "p1", turnId: 8, score1: 1,
        state: { turn: "p1", board, lastCell: 39 },
      });
    },
    pong() {
      overlay = mount();
      overlay.render(pong());
    },
    retire: () => overlay.destroy(),
    retained: controls.every(node => dock.contains(node)),
  });
}

// Use the real offer, focus recovery and game controls. Only the two
// acknowledgements are synthetic. No call is accepted in this fixture.
function gamePress() {
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const actions: string[] = [];
  let sequence = 0;
  const panel = mountCallPanel(hud, {
    getSelfId: () => "p1", explicitCalls: true,
    sendAnswer: message => actions.push(message.answer),
    sendInvite() {}, sendLeave() {}, sendJoin() {}, sendStart() {}, requestOffers() {}, sendSignal() {},
  });
  const game = mountGameOverlay(hud, new Store("p1"), {
    gameForeground: panel.gameForeground,
    onLeaveGame: () => actions.push("leave"),
    onGameInput() {}, onSetStatus() {}, onJoinEvent() {}, onLeaveEvent() {}, onJoinMeeting() {}, onLeaveMeeting() {},
  });
  game.render({ ...ticTacToe(), player2: null, state: null, status: "waiting", turnId: 1 });
  function offer(fromName: string) {
    panel.handleRing({
      callId: fromName, offerId: fromName, sequence: ++sequence, kind: "audio", rosterRevision: 1,
      remainingMs: 60_000, from: fromName, fromName, participants: [{ sessionId: fromName, name: fromName }],
    });
  }
  offer("Morgan");
  return () => ({
    actions,
    reject() {
      panel.handleEnded({ callId: "Morgan", offerId: "Morgan", sequence: ++sequence, reason: "rejected" });
      panel.handleDecision({ pageGeneration: 1, operationId: 1, outcome: "unchanged" });
    },
    next: () => offer("Riley"),
  });
}

// Real tile presentation in a mixed group. No session, source or playback.
function mixedVideoGroup() {
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const dock = document.createElement("div");
  dock.className = "call-root";
  dock.innerHTML = `
    <div class="call-panel">
      <div class="call-panel-header">Video call · 3 people</div>
      <div class="call-tiles is-group">
        <div class="call-tile"><video></video><span class="call-tile-name">Robin Morgan</span></div>
        <div class="call-tile"><video></video><span class="call-tile-name">Riley</span></div>
        <div class="call-tile call-tile-self"><video></video><span class="call-tile-name">You</span></div>
      </div>
      <div class="call-controls"><button class="call-btn call-btn-mic">Mute</button></div>
    </div>`;
  const grid = dock.querySelector<HTMLElement>(".call-tiles")!;
  // The short office leaves 97px after the header, controls and HUD.
  grid.style.height = innerHeight <= 360 ? "97px" : "280px";
  const picture = (tile: HTMLElement) =>
    mountVideoTile(tile, tile.querySelector("video")!, tile.querySelector<HTMLElement>(".call-tile-name")!);
  const remote = picture(grid.querySelector<HTMLElement>(".call-tile")!);
  const self = picture(grid.querySelector<HTMLElement>(".call-tile-self")!);
  remote.update("media");
  self.update("camera-off");
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  mountCallLayout(hud, dock, inbox).schedule();
  return (larger = false) => {
    remote.update("disconnected");
    if (!larger) return;
    self.update("starting");
    // Two pending names leave 76px for the picture in the short office.
    if (innerHeight <= 360) {
      grid.style.height = "76px";
      dock.style.setProperty("--dock-width", "442px");
    }
    const labels = grid.querySelectorAll<HTMLElement>(".call-tile-name, .call-video-fallback span");
    const sizes = Array.from(labels, label => parseFloat(getComputedStyle(label).fontSize));
    labels.forEach((label, i) => { label.style.fontSize = sizes[i] * 1.5 + "px"; });
    // Let the new line heights reach the portrait's container query.
    return new Promise<number>(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  };
}

// Inert one-to-one dock. Never request a video source or a session.
function previewCaption() {
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const dock = document.createElement("div");
  dock.className = "call-root";
  dock.innerHTML = `
    <div class="call-panel">
      <div class="call-panel-header">
        <div class="call-panel-header-left">
          <div class="call-panel-title"><span>Video call · 2 people</span></div>
          <div class="call-pending">Ringing Ashleigh Morgan…</div>
        </div>
        <div class="call-panel-header-actions">
          <button class="call-panel-tool-btn">A</button>
          <button class="call-panel-tool-btn">B</button>
        </div>
      </div>
      <div class="call-tiles is-1on1">
        <div class="call-tile">
          <span class="call-tile-name">Ashleigh Morgan with a very long name</span>
        </div>
        <div class="call-tile call-tile-self">
          <div class="call-video-fallback" hidden></div>
          <span class="call-tile-name">You</span>
        </div>
      </div>
    </div>`;
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  const layout = mountCallLayout(hud, dock, inbox);
  layout.schedule();
  const get = (selector: string) => dock.querySelector<HTMLElement>(selector)!;
  const grid = get(".call-tiles"), tile = get(".call-tile-self");
  const header = get(".call-panel-header"), caption = get(".call-tile-self .call-tile-name");
  const remote = get(".call-tile:not(.call-tile-self) .call-tile-name");
  const text = (element: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  const inside = (r: DOMRect, outer: DOMRect) =>
    r.left >= outer.left && r.right <= outer.right && r.top >= outer.top && r.bottom <= outer.bottom;
  return async (height: number, hidden: boolean) => {
    grid.style.height = height + "px";
    tile.hidden = hidden;
    const initial = dock.getBoundingClientRect();
    layout.schedule();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const box = caption.getBoundingClientRect();
    const picture = tile.getBoundingClientRect();
    const strip = grid.getBoundingClientRect();
    const style = getComputedStyle(caption);
    const moved = header.contains(caption);
    const bounds = (moved ? header : grid).getBoundingClientRect();
    const toggle = get("button").getBoundingClientRect();
    return {
      moved, visible: box.width > 0,
      clear: inside(box, bounds) && inside(text(caption), box) && remote.getBoundingClientRect().right < picture.left &&
        (!moved || (box.left > text(get(".call-panel-title")).right && box.right < toggle.left - 4)),
      stable: dock.getBoundingClientRect().height === initial.height && strip.height === height,
      inset: height < 35 || height >= 94 || strip.bottom - picture.bottom === 12,
      one: dock.querySelectorAll(".call-tile-name").length === 2 && caption.textContent === "You" &&
        (moved ? !!caption.id && tile.getAttribute("aria-owns") === caption.id :
          tile.contains(caption) && !tile.hasAttribute("aria-owns")),
      font: style.fontSize, ink: style.color, plate: style.backgroundColor,
    };
  };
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

function floorPicture() {
  const plan = blankOffice("picture", "Workshop", { name: "Ground", width: 20, height: 12 });
  plan.floors[0].furniture.push({ kind: "rug", x: 2, y: 2, w: 1, h: 1, solid: false });
  if (location.hash === "#inspect") {
    const saved = serializeBuilding(buildDefaultBuilding());
    return inspectionFixture(plan, { ...saved, id: "riverside", name: "Riverside" });
  }
  return studioFixture(plan);
}

function pong(): ActiveGame {
  // Same names on purpose. The local seat is on the right.
  const name = "W".repeat(24);
  return {
    id: "lounge:ping-pong", type: "ping-pong", status: "playing", turnId: 4,
    player1: { sessionId: "p2", avatarId: "ruby", name },
    player2: { sessionId: "p1", avatarId: "sapphire", name },
    score1: 2, score2: 1, winnerSessionId: null,
    state: { ballX: 300, ballY: 200, paddle1Y: 100, paddle2Y: 260, serveIn: 700 },
  };
}

function windowWeave(): ActiveGame {
  return {
    id: "workshop:window-weave", type: "window-weave", status: "playing", turnId: 1,
    player1: { sessionId: "p1", avatarId: "ruby", name: "Sam" },
    player2: { sessionId: "p2", avatarId: "sapphire", name: "Alex" },
    score1: 0, score2: 0, winnerSessionId: null,
    state: { target: [1, 2, 3, 4, 5, 6, 7, 8, 9], panes: [3, 1, 2, 4, 5, 6, 7, 8, 9], turn: "rows" },
  };
}

function ticTacToe(): ActiveGame {
  return {
    id: "lounge:tic-tac-toe", type: "tic-tac-toe", status: "playing", turnId: 5,
    player1: { sessionId: "p1", avatarId: "ruby", name: "AlexandriaMontgomeryWest" },
    player2: { sessionId: "p2", avatarId: "sapphire", name: "東京本社商品開発設計研究関係者高橋美咲テスト人" },
    score1: 0, score2: 0, winnerSessionId: null,
    state: { turn: "p1", board: ["X", "", "O", "", "X", "O", "", "", ""], lastCell: 5 },
  };
}

function connectFour(): ActiveGame {
  const board = Array.from({ length: 6 }, () => Array<string>(7).fill(""));
  board[5][3] = "R";
  board[4][3] = "Y";
  return {
    ...ticTacToe(), id: "lounge:connect-four", type: "connect-four", turnId: 3,
    state: { turn: "p1", board, lastCell: 31 },
  };
}

function editProfile() {
  document.body.className = "office-route";
  const parent = document.createElement("div");
  parent.id = "hud-root";
  const opener = document.createElement("button"), background = document.createElement("button");
  opener.textContent = "Edit profile";
  background.textContent = "Background";
  parent.append(opener, background);
  document.body.append(parent);
  let locked = false, actions = 0;
  const count = () => { actions++; };
  const editor = new ProfileEditor(open => { locked = open; }, count);
  background.onclick = count;
  opener.onclick = () => editor.open({
    parent, opener,
    current: { name: "Riley", department: "Engineering", avatarId: "ruby" },
    account: { id: "synthetic", eligible: true },
    onSave: count, onLogout: count, confirmLogout: () => false,
  });
  return () => ({ locked, actions });
}

// Use the real shared row host. A paused Chat must stay visible without
// exposing controls in that row or elsewhere in the disconnected office.
function pausedChat() {
  document.body.className = "office-route";
  const root = document.createElement("div");
  root.id = "hud-root";
  document.body.append(root);
  for (const parent of [root, hudRows(root)]) {
    const button = document.createElement("button");
    button.textContent = "Office action";
    parent.append(button);
  }
  const owner = {}, chat = mountOfficeChat(root, () => {});
  let sends = 0, reloads = 0, copies = 0;
  function resume() {
    chat.welcome(owner, null);
    chat.ready(() => { sends++; return true; });
  }
  Object.assign(window, {
    pauseChat: chat.pause, resumeChat: resume,
    delayChat: (dirty: boolean) => chat.setJoinDelay(() => { reloads++; },
      dirty ? () => { copies++; return "JSON download requested."; } : undefined),
  });
  resume();
  return () => ({ sends, reloads, copies });
}

function compactOfficeFixture(mode: "invitation" | "joined-events" | "keyboard" | "map-readiness" | "places" | "floor-sync" = "invitation") {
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
  if (mode !== "map-readiness") store.acceptFloor(floor);
  let actions = 0, locked = false, reading = false;
  const leaves: string[] = [];
  const count = () => { actions++; };
  const updates = ["#updates", "#peer-chat"].includes(location.hash) ? new Toasts(root) : null;
  if (!updates && mode === "invitation") {
    // Keep Tools available throughout both passes. The ordinary toast
    // expires after six seconds, which would change the tab order mid-test.
    const notices = document.createElement("div");
    notices.className = "toast-stack";
    const tip = document.createElement("div");
    tip.className = "toast toast-invitation";
    tip.textContent = "Studio review is starting in Studio. Choose Join to attend.";
    notices.append(tip);
    root.append(notices);
  }
  const chat = mountOfficeChat(root, () => {});
  chat.welcome({}, null);
  chat.ready(() => { count(); return false; });
  const hud = createHud(root, store, {
    onJoinMeeting: count, onLeaveMeeting: count, onJoinEvent: count,
    onLeaveEvent(id) { count(); leaves.push(id); },
    onSetStatus: count, onGameInput: count, onLeaveGame: count,
    onLocateElevator: location.hash === "#room-call" ? count : undefined,
  });
  mountEmoteBar(chat.bar, {
    onEmote: () => { count(); return true; },
    keysBlocked: () => locked || reading,
  });
  // System preference changes update the scene without dispatching an office action.
  const motionChanges: boolean[] = [];
  Object.assign(window, { motionChanges });
  let sync: FloorSyncController | undefined;
  const settings = mountSettings(root, {
    onZoom: count, onReducedMotion: value => { motionChanges.push(value); },
    onHideNpcs: count, onShowTour: count,
    onGuideLock: open => { reading = open; },
    onLocationSync: enabled => sync ? sync.enable(enabled) : count(),
    onLocationRequest: request => sync ? sync.request(request) : count(),
  });
  // Same launcher labels and production styles, without loading either editor.
  for (const [kind, title] of [["admin", "Admin"], ["ms", "Map Studio"]]) {
    const trigger = document.createElement("button");
    trigger.className = kind + "-trigger";
    trigger.textContent = title;
    trigger.onclick = count;
    hudRows(root).append(trigger);
  }
  const located: string[] = [];
  let placesOpen = false;
  const map = mountMinimap(root, store, {
    onLocate: id => { located.push(id); count(); }, isNpcHidden: () => false,
    onPlacesOpenChange: open => { placesOpen = open; },
  });
  store.subscribe(() => { hud.render(); map.render(); });
  const arrival = mode === "map-readiness" ? mapReadinessFixture(game, root, store, building) : undefined;
  const roomCalls = location.hash === "#room-call" ? mountCallPanel(root, {
    getSelfId: () => "self", explicitCalls: true,
    sendAnswer: count, sendInvite: count, sendLeave: count, sendJoin: count,
    sendStart: count, requestOffers: count, sendSignal: count,
  }) : undefined;
  let fits = 0;
  mountCompactViewport(root, game, {
    mapReadiness: arrival?.root,
    resizeGame() {}, onInputLock: active => { locked = active; },
    onInvitationPriority: defer => map.deferForInvitation(defer),
    onSettled: () => { fits++; hud.fitMenus(); settings.fitPopup(); arrival?.fit(); roomCalls?.fit(); },
  });
  if (mode === "keyboard") return () => ({ actions, reading, endSession: settings.endSession });
  if (mode === "places") {
    const copied: string[] = [];
    let deny = false, hold = false, complete: (() => void) | undefined;
    // Local sink only. The test never touches the host clipboard.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(value: string) {
        copied.push(value);
        if (deny) throw Error("Unavailable");
        if (hold) await new Promise<void>(resolve => { complete = resolve; });
      },
    } });
    const lounge = floor.areas.find(area => area.name === "Lounge")!;
    return () => ({
      actions, copied, placesOpen, located, locked,
      policy(mode: "allow" | "deny" | "hold") { deny = mode === "deny"; hold = mode === "hold"; },
      complete() { complete?.(); complete = undefined; },
      replace(kind: "empty" | "duplicate" | "same" | "missing" | "renamed") {
        if (kind === "missing") return store.invalidateFloor();
        const areas = kind === "empty" ? [] : kind === "duplicate" ? [lounge, { ...lounge, x: 1, y: 2 }]
          : kind === "renamed" ? [{ ...lounge, name: "Common room" }] : floor.areas;
        store.acceptFloor({ ...floor, areas });
      },
      cross() {
        const next = building.floors.find(entry => entry.index === 1)!;
        store.changeFloor({ selfFloorId: next.id, x: 1, y: 1, dir: "down", players: [], events: [] });
        store.acceptFloor(next);
      },
      leave() { map.destroy(); },
    });
  }
  if (mode === "floor-sync") {
    const sent: SetLocationSyncPayload[] = [];
    let checks = 0;
    sync = new FloorSyncController({
      send: payload => sent.push(payload),
      render: settings.renderFloorSync,
    });
    sync.connected("fixture", undefined, async () => { checks++; return true; });
    return (notice?: FloorSyncCodePayload) => {
      if (notice) sync?.receive(notice);
      return { sent, checks, actions };
    };
  }
  if (arrival) return arrival.controls;
  if (mode === "joined-events") {
    const away = building.floors.find(f => f.index === 1)!;
    const players = ["Sam", "Alex"].map(name => ({
      ...store.self()!, name, sessionId: name, userId: name, floorId: away.id,
    }));
    store.setPresence("self", PresenceState.BREAK, "EVENT");
    store.changeFloor({
      selfFloorId: away.id, x: 1, y: 1, dir: "down", players, events: [],
      joinedEvents: [{ id: "coffee", title: "Fresh coffee" }, { id: "tea", title: "Tea with design" }],
    });
    Object.assign(window, {
      showDestination: (ready: boolean) => ready ? store.acceptFloor(away) : store.invalidateFloor(),
      replaceMembership: (joinedEvents: JoinedEvent[]) => store.setJoinedEvents({ sessionId: "self", joinedEvents }),
    });
    return () => ({ actions, leaves });
  }
  const showInvitation = (kind: "none" | "short" | "both") => store.setMeeting(kind === "none" ? null : {
    id: kind, startTime: 1, endTime: 2, participantIds: [], roomName: "Studio",
    title: kind === "short" ? "Studio review" : "Planning the next workshop with all engineering teams",
    meetLink: kind === "both" ? "https://example.invalid/meeting" : undefined,
  });
  function showStatus(state: PresenceState, place?: "OFFICE" | "REMOTE") {
    store.setPlace("self", place);
    store.setPresence("self", state, state === PresenceState.IN_MEETING ? "CALENDAR" : "SYSTEM");
  }
  // Drive the real store with private messages from a single current offer.
  function reviewMeeting(roomName = "Studio", displayId = "current") {
    store.setMeeting({
      id: "series", roomName, title: "Design review", startTime: 1, endTime: 600_001,
      participantIds: ["p1"], audience: { kind: "personal-calendar" }, meetLink: "https://example.invalid/first",
    }, displayId);
  }
  function editMeeting(revision: number, meetLink?: string) {
    store.refreshMeeting({
      meetingId: "series", meetingDisplayId: "current", revision,
      title: "Review " + revision, startTime: 1, endTime: 900_001, audience: { kind: "personal-calendar" }, meetLink,
    });
  }
  Object.assign(window, { showInvitation, showStatus, reviewMeeting, editMeeting, toolbarFits: () => fits });
  if (roomCalls) {
    const room = floor.areas.find(area => area.type === "MEETING_ROOM")!;
    store.upsertPlayer({ ...store.self()!, x: room.x + 1, y: room.y + 1 });
    reviewMeeting(room.name);
    let sequence = 0;
    Object.assign(window, {
      activeRoomCall(kind: "audio" | "video") {
        // Hold the configuration request at the fixture boundary. The real
        // session can render its admitted roster without reaching a device.
        window.fetch = async url => {
          if (url !== "/api/livekit/config") throw new Error("Unexpected media request");
          return new Promise<Response>(() => {});
        };
        roomCalls.invite("peer", kind, roomCalls.snapshot());
        roomCalls.handleState({
          callId: "live", sequence: ++sequence, kind, operationId: 1, pageGeneration: 1, pending: [],
          participants: [
            { sessionId: "self", membership: "active", name: "Riley" },
            { sessionId: "peer", membership: "them", name: "Robin" },
          ],
        });
      },
      roomOffer(name: string, guests: string[] = [], revision = 1) {
        roomCalls.handleRing({
          callId: name, offerId: name, sequence: ++sequence, kind: guests.length ? "video" : "audio",
          rosterRevision: revision, remainingMs: 60_000, from: name, fromName: name,
          participants: [{ sessionId: name, name }, ...guests.map((guest, index) => ({
            sessionId: name + index, name: guest,
          }))],
        });
      },
      endRoomOffer(name: string) {
        roomCalls.handleEnded({ callId: name, offerId: name, sequence: ++sequence, reason: "rejected" });
      },
    });
    return () => ({ actions, locked, fits });
  }
  if (updates && location.hash === "#peer-chat") {
    // A completely local sink. No permission, system clipboard or network.
    const copied: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text: string) { copied.push(text); },
    } });
    return (text?: string) => {
      if (text) updates.showPeerChat("Mira: QA", text);
      return { copied, actions };
    };
  }
  if (updates) return (message: string) => updates.receive({ kind: "broadcast", purpose: "announcement", message });
  if (location.hash === "#minimap") {
    const peer = { ...store.self()!, sessionId: "peer", userId: "p2", name: "Kai", x: 3, y: 6 };
    store.upsertPlayer(peer);
    return () => ({
      located, color: PRESENCE_META[PresenceState.FOCUS].color,
      move(side: "left" | "right") {
        const x = Math.floor(floor.width * (side === "left" ? 0.25 : 0.75));
        for (let step = 3; step >= 0; step--) store.teleportPlayer(peer.sessionId, x - step, 6);
        store.setPresence(peer.sessionId, PresenceState.FOCUS, "MANUAL");
      },
    });
  }
  showInvitation("short");
  return () => ({ actions, locked });
}

const result = location.hash === "#pool" ? showGame(pool())
  : location.hash === "#call-bounds" ? callBounds()
  : location.hash.startsWith("#playback-") ? playbackFixture(location.hash === "#playback-native")
  : location.hash === "#joined-events" ? compactOfficeFixture("joined-events")
  : location.hash === "#keyboard" ? compactOfficeFixture("keyboard")
  : location.hash === "#places" ? compactOfficeFixture("places")
  : location.hash === "#floor-sync" ? compactOfficeFixture("floor-sync")
  : location.hash === "#map-readiness" ? compactOfficeFixture("map-readiness")
  : location.hash === "#floor-focus" ? studioFixture(blankOffice("starter", "Starter", { name: "Ground", width: 7, height: 5 }))
  : location.hash === "#furniture" ? furniture()
  : location.hash === "#furniture-layers" ? furnitureLayers()
  : location.hash === "#object-labels" ? objectLabels()
  : location.hash === "#arrangements" ? arrangements()
  : location.hash === "#call-dock" ? callDock()
  : location.hash === "#game-calls" ? gameCalls()
  : location.hash === "#game-press" ? gamePress()
  : location.hash === "#profile" ? editProfile()
  : location.hash === "#paused-chat" ? pausedChat()
  : ["#compact", "#room-call", "#minimap", "#updates", "#peer-chat"].includes(location.hash) ? compactOfficeFixture()
  : location.hash === "#preview" ? previewCaption()
  : location.hash === "#directory" ? directoryFixture()
  : location.hash === "#admin-resize" ? directoryFixture(true)
  : location.hash === "#mixed-video" ? mixedVideoGroup()
  : ["#picture", "#inspect"].includes(location.hash) ? floorPicture()
  : location.hash === "#ringing" ? callDock(true)
  : location.hash === "#pong" ? showGame(pong())
  : location.hash === "#window-weave" ? showGame(windowWeave())
  : location.hash === "#popups" ? popups()
  : location.hash === "#connect-four" ? showGame(connectFour())
  : location.hash === "#tic-tac-toe" ? showGame(ticTacToe()) : floors();
Object.assign(window, { result });
