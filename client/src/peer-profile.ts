import type { PlayerSnapshot } from "@pixeloffice/shared";
import { onFloor } from "./floor-display";
import type { Store } from "./ui/state";

/** Capture the current roster and accepted geometry on press. Recheck their
 * owners before using the same path as the Team information button. */
export function preparePeerProfile(
  store: Store, avatar: PlayerSnapshot, active: () => boolean, open: (sessionId: string) => void,
) {
  const { floor, building, players, selfId } = store.get();
  const self = players.get(selfId);
  const peer = players.get(avatar.sessionId);
  if (!floor || !self || !peer || self === peer || peer.isNpc || avatar.isNpc) return;
  const { x, y, sessionId } = avatar;
  const current = () => {
    const state = store.get();
    return active() && !store.requiresBaseline && state.floor === floor && state.building === building &&
      state.selfId === selfId && state.players.get(selfId) === self && state.players.get(sessionId) === peer &&
      onFloor(floor, self) && onFloor(floor, peer) && onFloor(floor, avatar) &&
      peer.userId === avatar.userId && peer.avatarId === avatar.avatarId &&
      peer.x === x && peer.y === y && avatar.x === x && avatar.y === y;
  };
  if (!current()) return;
  return () => { if (current()) open(sessionId); };
}
