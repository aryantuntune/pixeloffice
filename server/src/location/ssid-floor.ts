// No organization-specific defaults. Resolve in configuration order and
// validate the selected ID against the issuing room at the time of the report.
/** One parsed SSID rule: a lowercased substring to look for, and its floor id. */
export interface SsidRule {
  /** The substring to match against the SSID, ALREADY lowercased. */
  needle: string;
  /** The floor id this rule resolves to (verbatim from config). */
  floorId: string;
}

/**
 * Parse SSID_FLOOR_MAP into ordered rules. Garbage rules (no
 * "=", empty substring, or empty floor id) are dropped silently so a misconfig
 * never crashes boot. The needle is lowercased once here for case-insensitive
 * substring matching. Order is preserved (first match wins downstream).
 */
export function parseSsidFloorMap(raw: string | undefined): SsidRule[] {
  const src = raw ?? "";
  return src
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair): SsidRule | null => {
      const eq = pair.indexOf("=");
      if (eq === -1) return null;
      const needle = pair.slice(0, eq).trim().toLowerCase();
      const floorId = pair.slice(eq + 1).trim();
      if (needle.length === 0 || floorId.length === 0) return null;
      return { needle, floorId };
    })
    .filter((r): r is SsidRule => r !== null);
}

export interface SsidFloorResolver {
  /** The resolved floor id for `ssid`, or null when no rule matches / it is invalid. */
  ssidToFloorId(ssid: string | undefined): string | null;
  /** True when at least one rule parsed. */
  enabled(): boolean;
  /** Number of parsed rules. */
  ruleCount(): number;
}

export class DefaultSsidFloorResolver implements SsidFloorResolver {
  private readonly rules: SsidRule[];

  constructor(raw: string | undefined) {
    this.rules = parseSsidFloorMap(raw);
  }

  ssidToFloorId(ssid: string | undefined): string | null {
    if (typeof ssid !== "string") return null;
    const hay = ssid.trim().toLowerCase();
    if (hay.length === 0) return null;
    for (const rule of this.rules) {
      if (hay.includes(rule.needle)) return rule.floorId;
    }
    return null;
  }

  enabled(): boolean {
    return this.rules.length > 0;
  }

  ruleCount(): number {
    return this.rules.length;
  }
}

export function createSsidFloorResolver(env: NodeJS.ProcessEnv = process.env): SsidFloorResolver {
  return new DefaultSsidFloorResolver(env.SSID_FLOOR_MAP);
}
