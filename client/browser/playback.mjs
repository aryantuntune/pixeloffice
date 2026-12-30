import assert from "node:assert/strict";
import { expect } from "playwright/test";

export async function checkPlayback(page) {
  const read = () => page.evaluate(() => window.result());
  const retry = name => page.getByRole("button", { name: "Retry playback for " + name });
  const started = name => page.getByRole("button", { name: "Playback started for " + name });
  const mic = page.getByRole("button", { name: "Mute" });
  await expect(retry("Nia")).toBeVisible();
  await expect(retry("Sam")).toBeVisible();
  const first = await read();
  const native = page.context().browser().browserType().name() === "chromium";
  assert.equal(first.native, native);
  for (const player of [first.voice, first.video]) {
    assert.deepEqual(player.attempts, ["NotAllowedError"]);
    assert(!player.moving && player.same);
  }

  // A user style that enlarges the control must not reveal a clipped
  // second label beside the confirmation mark in the normal dock.
  await retry("Nia").evaluate(button => button.style.setProperty("font-size", "18px", "important"));
  await retry("Nia").press("Enter");
  await expect(started("Nia")).toBeDisabled();
  await expect(started("Nia")).toBeFocused();
  assert(await started("Nia").evaluate(button => button.scrollWidth <= button.clientWidth + 1),
    "the enlarged confirmation must fit its button");
  await expect(started("Nia")).toHaveCount(0);
  await expect(page.locator(".call-root")).toBeFocused();
  const afterVoice = await read();
  assert.deepEqual(afterVoice.video.attempts, ["NotAllowedError"]);
  assert.deepEqual(afterVoice.voice.attempts, ["NotAllowedError", "playing"]);
  assert(afterVoice.voice.same);
  if (native) assert(afterVoice.voice.moving);

  await retry("Sam").dblclick();
  await expect(started("Sam")).toBeDisabled();
  await mic.focus();
  await expect(started("Sam")).toHaveCount(0);
  await expect(mic).toBeFocused();
  const last = await read();
  assert.deepEqual(last.voice.attempts, afterVoice.voice.attempts);
  assert.deepEqual(last.video.attempts, ["NotAllowedError", "playing"]);
  assert(last.video.same && last.actions === 0);
  if (native) assert(last.video.moving && last.video.width === 160);
  await page.evaluate(() => window.result(true));
  return (native ? "native NotAllowedError and playback time" : "controlled refusal and success") +
    ", independent voice and video retries, 150% confirmation fits, focus restored or retained";
}
