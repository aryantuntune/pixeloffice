import { AVATAR_IDS, DEPARTMENTS, type AvatarId, type Department } from "@pixeloffice/shared";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem">;
const key = "pixeloffice.login";
interface Preferences {
  avatarId: AvatarId;
  guest?: { name: string; department: Department };
}

/** Old records have no provenance. Only their avatar is safe to reuse. */
export function loadPreferences(storage: () => PreferenceStorage = () => localStorage): Preferences {
  try {
    const value = JSON.parse(storage().getItem(key) || "null");
    const avatarId = AVATAR_IDS.includes(value?.avatarId) ? value.avatarId : AVATAR_IDS[0];
    const guest = value?.version === 2 ? value.guest : undefined;
    if (typeof guest?.name === "string" && guest.name.trim() && DEPARTMENTS.includes(guest.department)) {
      return { avatarId, guest: { name: guest.name.slice(0, 24), department: guest.department } };
    }
    return { avatarId };
  } catch {
    return { avatarId: AVATAR_IDS[0] };
  }
}

export function persistLoginProfile(
  profile: { name: string; department: Department; avatarId: AvatarId },
  signedIn: boolean,
  storage: () => PreferenceStorage = () => localStorage,
): void {
  try {
    const guest = signedIn ? loadPreferences(storage).guest :
      { name: profile.name, department: profile.department };
    // Pick fields explicitly. A join submission can also carry a session.
    storage().setItem(key, JSON.stringify({ version: 2, avatarId: profile.avatarId, guest }));
  } catch { /* A preference must never gate entry. */ }
}
