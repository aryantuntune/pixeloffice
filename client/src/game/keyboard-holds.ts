import Phaser from "phaser";

/**
 * After a lock, blur or floor change Phaser sees a released key. The browser
 * may still be repeating the original press. Reset only that new transition
 * before the scene reads a direction or accepts an interaction. An uninterrupted hold stays down.
 */
function requireFreshPress(key: Phaser.Input.Keyboard.Key, event: KeyboardEvent): void {
  if (event.repeat && key.repeats === 1) key.reset();
}

export function bindOfficeKeys(
  scene: Phaser.Scene, keys: Phaser.Input.Keyboard.Key[], onClear: () => void,
): void {
  const { BLUR, HIDDEN, VISIBLE } = Phaser.Core.Events;
  const { SHUTDOWN, DESTROY } = Phaser.Scenes.Events;
  const game = scene.game.events;
  const lifecycle = scene.events;
  const clear = () => {
    for (const key of keys) key.reset();
    // Key.reset() emits no up event. End the held direction now, even if
    // another deliberate press arrives before the next render.
    onClear();
  };

  // KeyboardPlugin already resets on window blur. A tab can also become
  // hidden without blurring, or receive input while the game loop is paused.
  for (const key of keys) key.on("down", requireFreshPress);
  game.on(BLUR, clear);
  game.on(HIDDEN, clear);
  game.on(VISIBLE, clear);
  lifecycle.once(SHUTDOWN, dispose);
  lifecycle.once(DESTROY, dispose);

  function dispose() {
    lifecycle.off(SHUTDOWN, dispose);
    lifecycle.off(DESTROY, dispose);
    game.off(BLUR, clear);
    game.off(HIDDEN, clear);
    game.off(VISIBLE, clear);
    for (const key of keys) key.off("down", requireFreshPress);
  }
}
