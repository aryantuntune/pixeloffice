// Opt-in browser checks. Build only the fixture, never start the office.
import { createServer } from "node:http";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runBrowsers } from "./execute.mjs";
import { checkOfficeSymbols } from "./office-symbols.mjs";
import { checkFloorPicture } from "./picture.mjs";
import { checkDraftInspection } from "./draft-inspection.mjs";
import { checkObjectLabels } from "./object-picker.mjs";
import { checkMinimap } from "./minimap.mjs";
import { checkPlaces } from "./places.mjs";
import { checkKeyboardReference } from "./keyboard-reference.mjs";
import { checkMapReadiness } from "./map-readiness.mjs";
import { chromium, webkit } from "playwright";
import { checkRinging } from "./ringing.mjs";
import { checkWhiteboardMenu } from "./whiteboard.mjs";
import { checkPlayback } from "./playback.mjs";
import { checkProfileFocus } from "./profile-focus.mjs";
import { checkFloorRecovery } from "./floor-sync.mjs";
import { checkAvatarProfile } from "./avatar-profile.mjs";
import { build } from "vite";
import { checkCompactWords } from "./compact-words.mjs";
import { checkOfficeUpdates, checkPeerChat } from "./office-updates.mjs";
import { checkActiveMeeting, checkCallOverflow, checkCallMenus, checkDismissPress, checkMeetingRefresh, checkRoomCall } from "./meeting-refresh.mjs";
import { checkJoinedEvents } from "./joined-events.mjs";
import { checkArrangements, checkCatalogScroll, checkFurniture, checkFurnitureLayers, checkFurnitureReflow } from "./furniture.mjs";
import { checkAdminFields, checkAdminResize, checkDirectory } from "./directory.mjs";
import { checkRoomSample } from "./room-sample.mjs";
import {
  checkCallBounds, checkCallDock, checkCompactOffice, checkFloor, checkFloorFocus, checkGameCalls, checkGamePress, checkInvitationChange,
  checkMixedVideo, checkPausedChat, checkPong, checkPool, checkPopups, checkPreview, checkShortOffice, checkTicTacToe,
  checkWindowWeave, checkConnectFour, checkBoardCalls,
} from "./controls.mjs";

const engines = new Map([["chromium", chromium], ["webkit", webkit]]);
const requested = process.argv.slice(2);
if (!requested.length) requested.push("chromium");
if (requested.some(name => !engines.has(name))) throw Error("Use chromium or webkit");

async function fixture(entry, path) {
  const { output } = await build({
    root: fileURLToPath(new URL(".", import.meta.url)),
    configFile: false, envFile: false, publicDir: false, logLevel: "warn",
    esbuild: { jsx: "automatic" },
    define: { "process.env.IS_PREACT": "false" },
    build: {
      write: false, target: "es2022", cssCodeSplit: false, assetsInlineLimit: 65536,
      rollupOptions: {
        input: fileURLToPath(new URL(entry, import.meta.url)),
        // Keep lazy HUD imports inside the fixture's single allowed script.
        output: { entryFileNames: "fixture.js", assetFileNames: "fixture.[ext]", inlineDynamicImports: true },
      },
    },
  });
  const js = output.find(file => file.fileName === "fixture.js")?.code;
  const css = output.find(file => file.fileName === "fixture.css")?.source;
  if (!js || !css || output.length !== 2) throw Error("Expected exactly one fixture script and stylesheet");
  const html = `<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">
    <link rel="stylesheet" href="fixture.css"><script type="module" src="fixture.js"></script><body>`;
  return new Map([[path, ["text/html", html]], [path + "fixture.css", ["text/css", css]],
    [path + "fixture.js", ["text/javascript", js]]]);
}

const start = performance.now();
// Only the whiteboard check needs to load the full editor, React and fonts.
const office = await fixture("fixture.ts", "/");
const board = await fixture("whiteboard.fixture.ts", "/whiteboard/");
const avatars = await fixture("avatar.fixture.ts", "/avatars/");
const server = createServer((req, res) => {
  const asset = req.method === "GET" && (office.get(req.url) ?? board.get(req.url) ?? avatars.get(req.url));
  if (!asset) return res.writeHead(404).end();
  res.writeHead(200, {
    "Content-Type": asset[0] + "; charset=utf-8",
    "Content-Security-Policy": "connect-src 'none'",
  }).end(asset[1]);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;

async function run(browser, viewport, check, action) {
  const avatar = check === checkAvatarProfile;
  const context = await browser.newContext({
    viewport, serviceWorkers: "block", reducedMotion: "reduce", hasTouch: avatar && viewport.width < 800,
  });
  try {
    context.setDefaultTimeout(5000);
    const errors = [];
    const resources = check === checkWhiteboardMenu ? board : avatar ? avatars : office;
    const pending = new Set(resources.keys());
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === origin && !url.search && resources.has(url.pathname)) return route.continue();
      errors.push("Unexpected resource " + url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    if (avatar || check === checkGamePress || check === checkRoomCall || check === checkCallOverflow ||
        check === checkActiveMeeting || check === checkCallMenus) {
      // This isolated scene exercises rendering and input without an audio device.
      await page.addInitScript(() => {
        for (const name of ["AudioContext", "webkitAudioContext"]) {
          Object.defineProperty(window, name, { value: undefined, configurable: true });
        }
      });
    }
    page.on("pageerror", e => errors.push(e.message));
    page.on("requestfailed", r => errors.push("Failed to load " + new URL(r.url()).pathname));
    page.on("response", r => {
      const path = new URL(r.url()).pathname;
      if (r.ok()) pending.delete(path);
      else errors.push(path + " HTTP " + r.status());
    });
    const fixtureId = check === checkCallBounds ? "call-bounds"
      : check === checkRoomCall || check === checkCallOverflow || check === checkActiveMeeting || check === checkCallMenus ? "room-call"
      : check === checkCallDock ? "call-dock"
      : check === checkGameCalls || check === checkBoardCalls ? "game-calls"
      : check === checkGamePress ? "game-press"
      : check === checkFloorPicture ? "picture"
      : check === checkFloorFocus ? "floor-focus"
      : check === checkDraftInspection ? "inspect"
      : check === checkMinimap ? "minimap"
      : check === checkPlaces ? "places"
      : check === checkKeyboardReference ? "keyboard"
      : check === checkMapReadiness ? "map-readiness"
      : check === checkFloorRecovery ? "floor-sync"
      : check === checkOfficeUpdates ? "updates"
      : check === checkPeerChat ? "peer-chat"
      : [checkCompactOffice, checkShortOffice, checkInvitationChange, checkCompactWords, checkMeetingRefresh, checkDismissPress].includes(check) ? "compact"
      : check === checkPausedChat ? "paused-chat"
      : check === checkRinging ? "ringing"
      : check === checkPlayback ? (browser.browserType() === chromium ? "playback-native" : "playback-controlled")
      : check === checkProfileFocus ? "profile"
      : check === checkRoomSample ? "picture"
      : check === checkPong ? "pong"
      : check === checkWindowWeave ? "window-weave"
      : check === checkDirectory || check === checkAdminFields ? "directory"
      : check === checkAdminResize ? "admin-resize"
      : check === checkPopups ? "popups"
      : check === checkJoinedEvents ? "joined-events"
      : [checkFurniture, checkFurnitureReflow, checkCatalogScroll].includes(check) ? "furniture"
      : check === checkFurnitureLayers ? "furniture-layers"
      : check === checkObjectLabels ? "object-labels"
      : check === checkArrangements ? "arrangements"
      : check === checkOfficeSymbols ? "compact"
      : check === checkPreview ? "preview"
      : check === checkMixedVideo ? "mixed-video"
      : check === checkConnectFour ? "connect-four"
      : check === checkPool ? "pool" : check === checkTicTacToe ? "tic-tac-toe" : "floors";
    await page.goto(origin + (check === checkWhiteboardMenu ? "/whiteboard/" : avatar ? "/avatars/" : "/#" + fixtureId));
    if (pending.size) errors.push("Missing " + [...pending].join(", "));
    if (errors.length) throw Error(errors.join("; "));
    await page.waitForFunction(() => window.result && document.fonts.status === "loaded");
    const report = await check(page, action);
    if (errors.length) throw Error(errors.join("; "));
    return report;
  } finally {
    await context.close();
  }
}

try {
  const results = [];
  const passed = await runBrowsers(
    engines, requested, {
      run,
      record: result => results.push(result),
      groups: [
        [checkCallDock, "Call dock", [[320, 568], [390, 844], [740, 360], [1280, 720]]],
        [checkGameCalls, "Game and call controls", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkBoardCalls, "Board layout with an active call", [
          [568, 320], [680, 360], [740, 360], [844, 390], [390, 844], [1280, 720], [1440, 900], [1920, 1080],
        ]],
        [checkGamePress, "Game press after call rejection", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkRinging, "Pending video invitations", [[304, 152]]],
        [checkWhiteboardMenu, "Whiteboard menu", [[1440, 900]]],
        [checkPlayback, "Playback retry", [[390, 844], [740, 360]]],
        [checkProfileFocus, "Edit profile focus", [[390, 844]]],
        [checkAvatarProfile, "Avatar profile", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkInvitationChange, "Invitation rotation", [[390, 844]]],
        [checkPausedChat, "Paused chat recovery", [[390, 844], [740, 360], [1280, 720]]],
        [checkMeetingRefresh, "Meeting refresh", [[1280, 720], [390, 844]]],
        [checkDismissPress, "Held meeting dismissal", [[1440, 900], [390, 844], [740, 360]]],
        [checkRoomCall, "Room link during incoming calls", [[740, 360], [844, 390], [390, 844], [1920, 1080]]],
        [checkCallOverflow, "Scrollable call invitations", [[568, 320], [740, 360], [844, 390], [390, 844], [1440, 900], [1920, 1080]]],
        [checkActiveMeeting, "Meeting controls during an active call", [[568, 320], [740, 360], [844, 390], [390, 844], [1440, 900], [1920, 1080]]],
        [checkCallMenus, "Call placement beside office menus", [[568, 320], [740, 360], [844, 390], [390, 844], [1280, 720], [1440, 900], [1920, 1080]]],
        [checkCompactOffice, "Meeting invitation", [[300, 240], [360, 200], [280, 210], [320, 186], [280, 180], [320, 216], [320, 266]]],
        [checkShortOffice, "Scroll office controls", [[320, 160], [320, 144], [320, 113], [260, 144], [280, 160]]],
        [checkCompactWords, "Status words", [[259, 180]]],
        [checkJoinedEvents, "Leave after changing floors", [[390, 844], [740, 360], [1280, 720]]],
        [checkFloor, "Add floor", [[1440, 900], [390, 844]]],
        [checkFloor, "New office", [[1440, 900], [390, 844]]],
        [checkFloorFocus, "Floor Manager keyboard focus", [[740, 360], [844, 390], [390, 844], [1440, 900]]],
        [checkRoomSample, "Add room sample", [[1440, 900], [390, 844], [740, 360]]],
        [checkFurnitureReflow, "Furniture focus on resize", [[1280, 720]]],
        [checkCatalogScroll, "Furniture scroll on resize", [[1280, 720]]],
        [checkFurnitureLayers, "Furniture layers", [[1440, 900], [390, 844]]],
        [checkObjectLabels, "Studio object labels", [[1440, 900], [390, 844], [740, 360]]],
        [checkArrangements, "Decor arrangements", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkFurniture, "Furniture library", [[320, 640], [390, 844], [568, 320], [640, 360],
          [840, 540], [841, 540], [1280, 720], [1440, 900]]],
        [checkDirectory, "Directory Refresh", [[1280, 720], [390, 844]]],
        [checkAdminFields, "Admin form focus", [[320, 240], [360, 300], [740, 360]]],
        [checkAdminResize, "Admin focus on resize", [[360, 300], [740, 360]]],
        [checkCallBounds, "Call bounds", [[520, 480]]],
        [checkTicTacToe, "Tic-Tac-Toe", [[560, 320], [740, 360]]],
        [checkConnectFour, "Connect Four", [[390, 844], [740, 360]]],
        [checkWindowWeave, "Window Weave", [[390, 844], [740, 360]]],
        [checkPong, "Pong rotation", [[1280, 720]]],
        [checkPopups, "Reaction popups", [[320, 360]]],
        [checkPreview, "Preview caption", [[304, 480], [390, 480]]],
        [checkMinimap, "Minimap recovery", [[1440, 900], [390, 844]]],
        [checkPlaces, "Map places", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkKeyboardReference, "Keyboard controls", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkFloorRecovery, "Floor landing retry", [[1440, 900], [390, 844], [740, 360]]],
        [checkMapReadiness, "Map readiness", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkOfficeUpdates, "Office announcement scroll", [[1440, 900]]],
        [checkPeerChat, "Peer chat selection", [[1440, 900], [390, 844], [740, 360]]],
        [checkMixedVideo, "Mixed video group", [[390, 844], [740, 360], [1280, 720]]],
        [checkFloorPicture, "Floor picture", [[1440, 900], [390, 844]]],
        [checkDraftInspection, "Inspect draft", [[1440, 900], [1280, 720], [390, 844], [740, 360]]],
        [checkPool, "Pool", [[1440, 900], [390, 844], [740, 360], [640, 360]]],
        [checkOfficeSymbols, "Office symbols", [[1920, 1080], [390, 844]]],
      ],
    },
  );
  if (process.env.PIXELOFFICE_BROWSER_REPORT) {
    writeFileSync(process.env.PIXELOFFICE_BROWSER_REPORT, JSON.stringify(results));
  }
  if (!passed) process.exitCode = 1;
} finally {
  server.close();
  server.closeAllConnections();
  console.log("Browser checks took", Math.round(performance.now() - start), "ms");
}
