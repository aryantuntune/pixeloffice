import { AVATAR_IDS, type AvatarId } from "@pixeloffice/shared";

/** Deterministic initial choice for accounts without a stored avatar. */
export function avatarForSubject(subject: string): AvatarId {
  let hash = 0;
  for (let i = 0; i < subject.length; i++) {
    hash = (hash * 31 + subject.charCodeAt(i)) >>> 0;
  }
  return AVATAR_IDS[hash % AVATAR_IDS.length];
}
