import "./call-video.css";

type Presentation = "media" | "camera-off" | "starting" | "disconnected";

/** Use only the currently attached tracks and the element's readiness. A
 * live remote track can be carrying black frames even at full resolution. */
function fallback(video: HTMLVideoElement, tracks: MediaStreamTrack[], mode: Presentation) {
  if (mode === "disconnected") return "Disconnected";
  if (mode === "camera-off") return "Camera off";
  if (mode === "starting") return "Starting camera";
  if (!video.srcObject) return "Waiting for media";
  const live = tracks.filter(t => t.readyState === "live");
  if (!live.length) return "No video";
  if (video.error || !live.some(t => t.enabled && !t.muted)) return "Video unavailable";
  if (video.readyState < video.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) return "Waiting for video";
  return null;
}

/** A tile owns listeners, never the stream or playback. The panel reports
 * local choices and same-stream updates, including disabled tracks that
 * have no change event of their own. */
export function mountVideoTile(tile: HTMLElement, video: HTMLVideoElement, caption: HTMLElement) {
  const placeholder = document.createElement("div");
  placeholder.className = "call-video-fallback";
  const label = document.createElement("span");
  placeholder.append(label);
  tile.append(placeholder);
  tile.setAttribute("role", "group");
  caption.setAttribute("aria-hidden", "true"); // The group carries the same full name.

  let mode: Presentation = "media";
  let source: MediaStream | null = null;
  let tracks: MediaStreamTrack[] = [];
  let listeners: AbortController | undefined;

  function refresh() {
    const current = video.srcObject;
    const stream = current && "getVideoTracks" in current ? current : null;
    const next = stream?.getVideoTracks() ?? [];
    if (source !== stream || tracks.length !== next.length || next.some(t => !tracks.includes(t))) {
      listeners?.abort();
      source = stream;
      tracks = next;
      if (stream) {
        listeners = new AbortController();
        const { signal } = listeners;
        const changed = () => {
          if (!signal.aborted && video.srcObject === stream) refresh();
        };
        for (const event of ["addtrack", "removetrack"]) stream.addEventListener(event, changed, { signal });
        for (const track of tracks) {
          for (const event of ["mute", "unmute", "ended"]) track.addEventListener(event, changed, { signal });
        }
        for (const event of ["loadedmetadata", "loadeddata", "resize", "canplay", "playing", "waiting", "emptied", "error"]) {
          video.addEventListener(event, changed, { signal });
        }
      }
    }

    const message = fallback(video, tracks, mode);
    if (label.textContent !== (message ?? "")) label.textContent = message ?? "";
    const hidden = message === null;
    if (placeholder.hidden !== hidden) placeholder.hidden = hidden;
  }

  return {
    update(next: Presentation) {
      // A narrow caption can ellipsize even an ordinary name. Show the
      // diagnostic separately, but keep it in the group name only once.
      if (next === "disconnected") placeholder.setAttribute("aria-hidden", "true");
      else if (mode === "disconnected") placeholder.removeAttribute("aria-hidden");
      mode = next;
      const name = caption.textContent || "Participant";
      const accessible = mode === "disconnected" ? name + " · Disconnected" : name;
      if (tile.getAttribute("aria-label") !== accessible) tile.setAttribute("aria-label", accessible);
      refresh();
    },
    destroy() { listeners?.abort(); },
  };
}
