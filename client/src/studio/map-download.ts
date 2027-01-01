export type MapDownloadProblem = "preparation-failed" | "activation-uncertain";
export type MapDownloadResult = "requested" | MapDownloadProblem;

/** Feedback for an editor that remains open. A retiring editor has a separate decision. */
export const exportFeedback: Record<MapDownloadResult, string> = {
  "requested": "JSON download requested.",
  "preparation-failed": "Couldn’t prepare JSON. Try Export JSON again.",
  "activation-uncertain": "Download uncertain. Check your downloads.",
};

/** A click requests a copy. The browser alone decides whether a file is saved. */
export function requestMapDownload(serialize: () => string): MapDownloadResult {
  return requestLocalDownload("office-layout.json", () => new Blob([serialize()], { type: "application/json" }));
}

export function requestLocalDownload(
  filename: "office-layout.json" | "floor-plan.png", data: () => Blob, current?: () => boolean,
): MapDownloadResult {
  let url: string | undefined;
  let activating = false;
  try {
    const link = document.createElement("a");
    url = URL.createObjectURL(data());
    link.href = url;
    link.download = filename;
    if (current && !current()) return "preparation-failed";
    activating = true;
    link.click();
    return "requested";
  } catch {
    // An activation can throw after passing the request to the browser.
    return activating ? "activation-uncertain" : "preparation-failed";
  } finally {
    const allocated = url;
    if (allocated !== undefined) window.setTimeout(() => URL.revokeObjectURL(allocated), 1500);
  }
}
