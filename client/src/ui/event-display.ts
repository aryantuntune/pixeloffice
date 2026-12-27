import type { SocialEventType } from "@pixeloffice/shared";

/** One vocabulary for the event picker, invitation cards and start notices. */
export const EVENT_DISPLAY: Record<SocialEventType, { icon: string; label: string }> = {
  COFFEE_BREAK: { icon: "☕", label: "Coffee Break" },
  TEA_BREAK: { icon: "🫖", label: "Tea Break" },
  TEAM_GATHERING: { icon: "🎉", label: "Team Gathering" },
  TOWN_HALL: { icon: "📣", label: "Town Hall" },
};

export function eventDisplay(type?: SocialEventType) {
  return typeof type === "string" && Object.hasOwn(EVENT_DISPLAY, type) ? EVENT_DISPLAY[type] : undefined;
}
