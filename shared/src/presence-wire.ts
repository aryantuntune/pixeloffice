import { PresenceState, type PlayerSnapshot } from "./types";
import type { FloorChangedPayload, PresencePayload, WelcomePayload } from "./protocol";

type Status = Pick<PlayerSnapshot, "presence" | "source" | "presenceUnavailable">;

// Older clients index the six original states directly. Keep UNKNOWN in
// the presence engine and the new UI, and downgrade only at serialization.
// AWAY/SYSTEM is not a manual or inactivity signal and never feeds the engine.
export function presenceForWire({ presence, source }: Status): Status {
  return presence === PresenceState.UNKNOWN
    ? { presence: PresenceState.AWAY, source: "SYSTEM", presenceUnavailable: true }
    : { presence, source };
}

export function playerForWire(player: PlayerSnapshot): PlayerSnapshot {
  return { ...player, ...presenceForWire(player) };
}

export function changeForWire({ sessionId, state, source }: PresencePayload): PresencePayload {
  const { presence, ...fields } = presenceForWire({ presence: state, source });
  return { sessionId, state: presence, ...fields };
}

export function presenceFromWire({ presence, source, presenceUnavailable }: Status): PresenceState {
  return presenceUnavailable === true && source === "SYSTEM" && presence === PresenceState.AWAY
    ? PresenceState.UNKNOWN : presence;
}

export function playerFromWire(player: PlayerSnapshot): PlayerSnapshot {
  if (player.presenceUnavailable === undefined) return player;
  const { presenceUnavailable, ...snapshot } = player;
  return { ...snapshot, presence: presenceFromWire(player) };
}

export function welcomeFromWire(welcome: WelcomePayload): WelcomePayload {
  return { ...welcome, self: playerFromWire(welcome.self), players: welcome.players.map(playerFromWire) };
}

export function floorFromWire(floor: FloorChangedPayload): FloorChangedPayload {
  return { ...floor, players: floor.players.map(playerFromWire) };
}
