const MAX_CHOICES = 8;

/** Some engines accept valid aliases they do not list. Enumeration is
 * optional, so even an empty list can support UTC and a typed identifier. */
export function supportedZones(): string[] {
  try {
    return Intl.supportedValuesOf?.("timeZone") ?? [];
  } catch {
    return [];
  }
}

function exactZone(value: string): boolean {
  // DateTimeFormat can also accept numeric offsets. Only offer named zones.
  if (!/^[a-z][a-z0-9_+-]*(?:\/[a-z][a-z0-9_+-]*)*$/i.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function zoneMatches(input: string, zones: readonly string[]) {
  const query = input.trim();
  if (!query) return { choices: ["UTC"], total: 1 };
  const normalize = (text: string) => text.toLowerCase().replace(/[_/\s]+/g, " ").trim();
  const words = normalize(query).split(" ").filter(Boolean);
  if (!words.length) return { choices: [], total: 0 };
  const matches = [...new Set(["UTC", ...zones])].filter(id => {
    const label = normalize(id);
    return words.every(word => label.includes(word));
  });
  const exact = matches.find(id => id.toLowerCase() === query.toLowerCase());
  const chosen = exact ?? (exactZone(query) ? query : undefined);
  if (chosen) {
    const index = matches.indexOf(chosen);
    if (index >= 0) matches.splice(index, 1);
    matches.unshift(chosen);
  }
  return { choices: matches.slice(0, MAX_CHOICES), total: matches.length };
}

function offsetAt(instant: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
      .formatToParts(instant);
    const name = parts.find(part => part.type === "timeZoneName")?.value;
    if (name === "GMT" || name === "UTC") return "UTC+00:00";
    if (name && /^(GMT|UTC)[+-]\d{2}:\d{2}$/.test(name)) return name.replace("GMT", "UTC");
  } catch {
    // An engine can format the local date while lacking longOffset.
  }
  return new Date(instant).toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

export function compareMeetingStart(instant: number, timeZone: string): string | undefined {
  try {
    const when = new Intl.DateTimeFormat("en-GB", {
      timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(instant);
    return `${when} · ${timeZone} (${offsetAt(instant, timeZone)})`;
  } catch {
    return undefined;
  }
}
