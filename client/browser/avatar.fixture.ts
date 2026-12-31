// Two distinct teammates, one NPC and the local player on the production floor.
// This offline fixture owns the entire game, roster and profile lifetime.
import { buildDefaultBuilding, PresenceState, type ActiveGame, type PlayerSnapshot } from "@pixeloffice/shared";
import "../src/styles.css";
import "../src/atelier.css";
import "../src/ui/call-layout.css";
import "../src/ui/call-offers.css";
import { createOfficeGame } from "../src/game";
import { OfficeInputLocks } from "../src/input-locks";
import { preparePeerProfile } from "../src/peer-profile";
import { mountCallLayout } from "../src/ui/call-layout";
import { mountCompactViewport } from "../src/ui/compact-viewport";
import { createHud } from "../src/ui/hud";
import { mountProfileCard } from "../src/ui/profile-card";
import { ProfileEditor } from "../src/ui/profile";
import { Store } from "../src/ui/state";

async function office() {
  document.body.className = "office-route";
  const world = document.createElement("div"), root = document.createElement("div");
  world.id = "game-root";
  root.id = "hud-root";
  document.body.append(world, root);
  const building = buildDefaultBuilding();
  const floor = building.floors.find(f => f.index === 2)!;
  const self: PlayerSnapshot = {
    sessionId: "self", userId: "local", name: "Riley", department: "Engineering", avatarId: "ruby",
    x: 23, y: 17, dir: "down", floorId: floor.id, presence: PresenceState.AVAILABLE, source: "SYSTEM",
  };
  const a: PlayerSnapshot = { ...self, sessionId: "a", userId: "alice", name: "Ari", x: 21, y: 16,
    department: "Design", avatarId: "sapphire" };
  const b: PlayerSnapshot = { ...self, sessionId: "b", userId: "bea", name: "Bea", x: 25, y: 16,
    department: "Product", avatarId: "emerald" };
  const bot: PlayerSnapshot = { ...self, sessionId: "bot", userId: "bot", name: "Pip", x: 23, y: 19,
    isNpc: true, avatarId: "amber" };
  const store = new Store(self.sessionId);
  store.welcome({ self, building, players: [a, b, bot], events: [], meeting: null });
  store.acceptFloor(floor);
  const locks = new OfficeInputLocks();
  let npcHidden = false, actions = 0, edits = 0;
  const count = () => { actions++; };
  let active = true;
  const openProfile = (id: string) => profile.open(id);
  const editor = new ProfileEditor(open => locks.set("profile", open), count);
  const game = await createOfficeGame({
    parent: world, self, floor,
    initialReducedMotion: () => true,
    onLocalMove: count,
    onProfileOpen: () => {
      edits++;
      editor.open({ parent: root, current: self, onSave: count });
    },
    preparePeerProfile: peer => preparePeerProfile(store, peer, () => active && !locks.locked, openProfile),
  });
  locks.attach(game);
  for (const player of store.otherPlayers()) game.addPlayer(player);

  const dock = document.createElement("div"), inbox = document.createElement("div");
  dock.className = "call-root";
  inbox.className = "call-invitations";
  const calls = mountCallLayout(root, dock, inbox);
  const shown = { current: null, waiting: false, available: true };
  const profile = mountProfileCard(calls.surface, store, {
    onOpenChange(open) { locks.set("profileCard", open); calls.schedule(); },
    onWave: count, onCall: () => { count(); return false; }, callSnapshot: () => shown,
    isNpcHidden: () => npcHidden,
  });
  const hud = createHud(root, store, {
    gameForeground: calls.foreground,
    onGameOpenChange: open => locks.set("game", open),
    onSetStatus: count, onJoinEvent: count, onLeaveEvent: count, onJoinMeeting: count,
    onLeaveMeeting: count, onLeaveGame: count, onGameInput: count, onLocate: count,
    isNpcHidden: () => npcHidden,
    onOpenProfile: openProfile,
  });
  const viewport = mountCompactViewport(root, world, {
    resizeGame: () => game.refreshViewport(),
    onInputLock: active => locks.set("compactHud", active),
    onLabelObstacles: rects => game.setLabelObstacles(rects),
    onSettled: () => { hud.fitMenus(); calls.schedule(); },
  });
  const render = () => { hud.render(); profile.render(); };
  store.subscribe(render);
  render();

  function show(player: PlayerSnapshot) {
    store.upsertPlayer(player);
    game.addPlayer(player);
  }

  const seat: ActiveGame = {
    id: "lounge:tic-tac-toe", type: "tic-tac-toe", status: "waiting", turnId: 1,
    player1: { sessionId: self.sessionId, avatarId: self.avatarId, name: self.name },
    player2: null, score1: 0, score2: 0, winnerSessionId: null, state: null,
  };
  function change(action: string) {
    switch (action) {
      case "game": store.setGame(seat); break;
      case "endGame": store.setGame({ ...seat, status: "idle", player1: null }); break;
      case "longName": show({ ...a, name: "AlexandriaMontgomeryWest" }); break;
      case "replace": show({ ...a, name: "New Ari", userId: "new" }); break;
      case "remove": game.removePlayer(a.sessionId); store.removePlayer(a.sessionId); break;
      case "move": game.movePlayer(a.sessionId, a.x + 1, a.y, "right", true);
        store.movePlayer(a.sessionId, a.x + 1, a.y, "right", true); break;
      case "stack": show({ ...b, x: a.x, y: a.y }); break;
      case "stackBot": show({ ...bot, x: a.x, y: a.y }); break;
      case "stackSelf": show({ ...a, x: self.x, y: self.y }); break;
      case "behindShelf": show({ ...a, x: bot.x, y: bot.y }); break;
      case "zoom": game.setZoom(2); break;
      case "hideBot": npcHidden = true; game.setNpcVisibility(false); render(); break;
      case "lock": locks.set("studio", true); break;
      case "unlock": locks.set("studio", false); break;
      case "pending": game.setFloorPending(true); store.invalidateFloor(); break;
      case "resume": store.acceptFloor(floor); game.setFloorPending(false); break;
      case "retire": active = false; break;
      case "destroy":
        active = false;
        viewport.destroy();
        editor.endSession();
        profile.destroy();
        hud.destroy();
        calls.destroy();
        game.destroy();
        break;
    }
  }
  return {
    change, read: () => ({ actions, edits, editing: !!root.querySelector(".profile-overlay[open]"),
      locked: locks.locked, name: root.querySelector(".profile-name")?.textContent,
      open: !root.querySelector<HTMLElement>(".profile-card")?.hidden, focus: document.activeElement?.className }),
  };
}

void office().then(result => Object.assign(window, { result }));
