import assert from "node:assert/strict";

export async function checkWhiteboardMenu(page) {
  const dialog = page.getByRole("dialog", { name: "Engineering Whiteboard" });
  // The SDK can mount both responsive toolbars during initialization.
  // The office only exposes the copy action once the board is editable.
  const copy = dialog.getByRole("button", { name: "Download editable copy" });
  await copy.waitFor();
  const trigger = dialog.getByTestId("main-menu-trigger").filter({ visible: true });
  await trigger.click();
  // Excalidraw's custom MainMenu children can override UIOptions. Wait for
  // a retained action so a missing or unopened menu cannot pass the test.
  await dialog.getByText("Open…", { exact: true }).waitFor();
  for (const button of ["json-export-button", "image-export-button"]) {
    assert.equal(await page.getByTestId(button).count(), 0, "Unusable editor action " + button);
  }
  await trigger.click();
  await dialog.locator(".excalidraw").first().focus();
  await page.keyboard.press("Control+Shift+e");
  assert.match(await dialog.locator("#wb-export-status").innerText(), /Image export unavailable/);
  const [file] = await Promise.all([page.waitForEvent("download"), copy.click()]);
  assert.equal(file.suggestedFilename(), "Engineering.excalidraw");
  const parts = [];
  for await (const chunk of await file.createReadStream()) parts.push(chunk);
  const scene = JSON.parse(Buffer.concat(parts).toString("utf8"));
  assert.equal(scene.type, "excalidraw");
  assert.deepEqual(scene.elements, []);
  assert.deepEqual(scene.files, {});
  assert.equal(await page.evaluate(() => window.result()), 0);
  assert.match(await dialog.locator("#wb-export-status").innerText(), /Download requested/);
  return "Open retained, no SDK export dialogs, local editable file, no board writes";
}
