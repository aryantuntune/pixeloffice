import type { Emote } from "@pixeloffice/shared";

export type BadgeSymbol = "CALENDAR" | "HEADPHONES" | "COFFEE" | "AWAY";
export type OfficeSymbol = Emote | BadgeSymbol;
export const SYMBOL_SIZE = 16;
export const SYMBOL_SHEET = "office:symbols";

// Two-tone fallback keeps the outline and identifying marks in forced colors.
interface Paint { color: string; ink?: boolean }
const palette: Record<string, Paint> = {
  k: { color: "#192923", ink: true },
  y: { color: "#ffca55" },
  o: { color: "#d88632", ink: true },
  h: { color: "#fff0a8" },
  w: { color: "#fff9e9" },
  e: { color: "#94afa7", ink: true },
  b: { color: "#78d9f2" },
  t: { color: "#2f8787", ink: true },
  r: { color: "#b82a45", ink: true },
  p: { color: "#ff6671" },
  c: { color: "#8a4e39", ink: true },
};

// Original art at display size. A dot is transparent. The same cup serves
// both the Break badge and the Coffee reaction.
const artwork: Record<OfficeSymbol, readonly string[]> = {
  WAVE: [
    ".....kk.........",
    "..kkkhyk.kk.....",
    ".khykhykkhyk....",
    ".kyykkykkyyk....",
    ".kkyykkykkyk.kk.",
    "khkyykkykkykkhyk",
    "kyykyyyyyyykhyok",
    ".kykyyyyyyykyyok",
    ".kyyyyyyyooyyok.",
    "..kyyyyyooyyyok.",
    "..khyyyyyyyyok..",
    "...khyyyyyyook..",
    "....khyyyyook...",
    ".....kyooook....",
    "......kkkkk.....",
    "................",
  ],
  THUMBS_UP: [
    ".......kk.......",
    "......khyk......",
    "......khyok.....",
    "......khyok.....",
    ".....khyyk......",
    "....khyyykkkkk..",
    "kkkkkhhhhhyyyok.",
    "kbbbkoyyyyyyyok.",
    "kbwbkyyyyyookk..",
    "kbbbkoyyyyyyyok.",
    "ktttkyyyyyookk..",
    "ktttkyyyyyyook..",
    "ktttkoyyooook...",
    "kkkkkkoooook....",
    "......kkkkk.....",
    "................",
  ],
  COFFEE: [
    ".....c....c.....",
    "....c....c......",
    ".....o....o.....",
    "....o....o......",
    "................",
    ".kkkkkkkkkkk....",
    "kwwwwwwwwwwwkkk.",
    "kwhccccccchwkwwk",
    "kwwwwwwwwwwwkkwk",
    "kwwtttttttwwkkwk",
    ".kwtttttttwkwwk.",
    ".kewwwwwwwekkk..",
    "..keewwweek.....",
    "...kkkkkkk......",
    ".kkkkkkkkkkk....",
    "..eeeeeeeee.....",
  ],
  HEART: [
    "................",
    "...kkkk..kkkk...",
    "..kppprkkrpppk..",
    ".kpwwpprrpppppk.",
    ".kpwppppppppprk.",
    ".kppppppppppprk.",
    ".kpppppppppprrk.",
    "..kppppppppprk..",
    "..krppppppprrk..",
    "...krppppprrk...",
    "....krppprrk....",
    ".....krprrk.....",
    "......krrk......",
    ".......kk.......",
    "................",
    "................",
  ],
  CALENDAR: [
    "...kk......kk...",
    "..kwk.....kwk...",
    ".kkwkkkkkkkwkkk.",
    "kppwpppppppwpppk",
    "kprrrppppprrrppk",
    "krrrrrrrrrrrrrrk",
    "kkkkkkkkkkkkkkkk",
    "kwwwwwwwwwwwwwwk",
    "kwweeweeweerrwwk",
    "kwwwwwwwwwwrrwwk",
    "kwweeweeweeweewk",
    "kwwwwwwwwwwwwwwk",
    "kwweeweeweeweewk",
    "kwwwwwwwwwwwwwwk",
    "keeeeeeeeeeeeeek",
    ".kkkkkkkkkkkkkk.",
  ],
  HEADPHONES: [
    ".....kkkkkk.....",
    "...kkbbbbbbkk...",
    "..kbbwwwwwwbbk..",
    ".kbwkkkkkkkkwbk.",
    ".kwk........kwk.",
    "kbk..........kbk",
    "kbk..........kbk",
    "kbkkk......kkkbk",
    "kkwwwk....kwwwkk",
    "kbwwbk....kbwwbk",
    "kbwbbk....kbbwbk",
    "kbbbbk....kbbbbk",
    ".kbbbk....kbbbk.",
    ".ktttk....ktttk.",
    "..kkk......kkk..",
    "................",
  ],
  AWAY: [
    ".....kk.........",
    "...kkhyk........",
    "..khyyk....b....",
    ".khyyk....bwb...",
    ".khyyk.....b....",
    "khyyyk..........",
    "khyyyok.......w.",
    "khyyyok.........",
    "khyyyyokk.......",
    ".khyyyyookkkkkk.",
    ".khhyyyyyyykkhk.",
    "..khhyyyyyyyok..",
    "...kkyyyyyook...",
    ".....kkoookk....",
    ".......kkk......",
    "................",
  ],
};

export const OFFICE_SYMBOLS = Object.keys(artwork) as readonly OfficeSymbol[];

/** Emit horizontal runs once at texture creation or button mount. */
export function paintSymbol(
  symbol: OfficeSymbol,
  draw: (x: number, y: number, width: number, paint: Paint) => void,
): void {
  artwork[symbol].forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const key = row[x];
      const start = x++;
      while (row[x] === key) x++;
      if (key !== ".") draw(start, y, x - start, palette[key]);
    }
  });
}
