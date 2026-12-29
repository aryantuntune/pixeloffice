// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { observeDock } from "./dock-placement.mjs";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const root = document.createElement("div");
  root.className = "call-root";
  root.innerHTML = `<div class="call-panel"><button class="call-btn-mic"></button>
    <button class="call-btn-cam"></button><button class="call-btn-hangup"></button>
    <div class="call-resize-handle"></div></div>`;
  const panel = root.firstElementChild;
  const leave = panel.querySelector(".call-btn-hangup");
  const camera = panel.querySelector(".call-btn-cam");
  const motion = [];
  panel.getAnimations = () => motion;
  const fonts = { status: "loaded" };
  vi.stubGlobal("document", { fonts, elementFromPoint: () => leave });
  const probe = observeDock(panel);
  const place = () => {
    root.style.setProperty("--panel-x", "0px");
    root.style.setProperty("--panel-y", "100px");
  };
  return { ...probe, place, camera, leave, fonts, motion };
}

it("ignores quiet frames until the layout controller places the dock", () => {
  const { ready, place, fonts, motion } = fixture();
  expect([ready(), ready(), ready()]).toEqual([false, false, false]);
  place();
  fonts.status = "loading";
  expect([ready(), ready()]).toEqual([false, false]);
  fonts.status = "loaded";
  motion.push({ playState: "running", effect: { getTiming: () => ({ iterations: 1 }) } });
  expect([ready(), ready()]).toEqual([false, false]);
  motion.length = 0;
  expect([ready(), ready()]).toEqual([false, true]);
});

it("requires consecutive stable control boxes and reports the first delivered targets", () => {
  const { ready, place, camera, leave, diagnostic } = fixture();
  place();
  let x = 10;
  camera.getBoundingClientRect = () => ({ x, y: 0, width: 40, height: 40 });
  expect(ready()).toBe(false);
  x++;
  expect(ready()).toBe(false);
  expect(ready()).toBe(true);
  camera.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  camera.click();
  leave.click();
  expect(diagnostic()).toMatchObject({
    measured: { hit: "leave" }, delivered: { pointerdown: "camera", click: "camera" },
  });
});
