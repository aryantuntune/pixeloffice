import type { SocialEventType } from "@pixeloffice/shared";
import type { NoticeSymbol, OfficeSymbol } from "../game/office-symbols";

/** One vocabulary for the event picker, invitation cards and start notices. */
export const EVENT_DISPLAY: Record<SocialEventType, { icon: OfficeSymbol | NoticeSymbol; label: string }> = {
  COFFEE_BREAK: { icon: "COFFEE", label: "Coffee Break" },
  TEA_BREAK: { icon: "TEAPOT", label: "Tea Break" },
  TEAM_GATHERING: { icon: "GATHERING", label: "Team Gathering" },
  TOWN_HALL: { icon: "ANNOUNCEMENT", label: "Town Hall" },
};

export function eventDisplay(type?: SocialEventType) {
  return typeof type === "string" && Object.hasOwn(EVENT_DISPLAY, type) ? EVENT_DISPLAY[type] : undefined;
}
