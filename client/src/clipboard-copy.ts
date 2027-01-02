export type CopyResult = "copied" | "manual";

/** A selection owns one write at a time. Replacing it retires the result,
 * even if the new selection would put the same text on the clipboard. */
export class ClipboardCopy {
  private pending?: { text: string };

  clear() {
    this.pending = undefined;
  }

  async copy(text: string, write: (text: string) => Promise<void>): Promise<CopyResult | undefined> {
    if (this.pending) return;
    const request = this.pending = { text };
    let result: CopyResult = "copied";
    try {
      await write(request.text);
    } catch {
      result = "manual";
    }
    if (this.pending !== request) return;
    this.clear();
    return result;
  }
}
