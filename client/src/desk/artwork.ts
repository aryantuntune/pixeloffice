// The offline preview opens directly from disk using classic scripts. Load
// those same pure functions only in the lazy desk chunk. The bridge carries
// no member, session or canvas state.
import "../../../docs/design/my-desk/displays.js";
import "../../../docs/design/my-desk/illustration.js";
import type { DeskArtwork, DisplayLayout } from "./types";

interface DeskLibrary {
  displays: DisplayLayout;
  artwork: DeskArtwork;
}

const library = (globalThis as typeof globalThis & { pixelOfficeDesk: DeskLibrary }).pixelOfficeDesk;
export const { displays, artwork } = library;
