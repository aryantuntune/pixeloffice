/** Keep the text selectable, without taking focus back from another control
 * after a slow clipboard refusal. */
export function showManualCopy(button: HTMLButtonElement, field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.closest("label")!.hidden = false;
  if (document.activeElement === button) {
    field.focus();
    field.select();
  }
}
