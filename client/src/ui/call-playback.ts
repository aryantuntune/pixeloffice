/** One remote element and one attached source. A retry is a local play()
 * gesture, independent of capture, transport and admission. */
export function mountPeerPlayback(
  video: HTMLVideoElement, stream: MediaStream, name: string,
  { list, dock, schedule }: { list: HTMLElement; dock: HTMLElement; schedule(): void },
) {
  const row = document.createElement("div");
  row.className = "call-playback";
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.setAttribute("aria-atomic", "true");
  const peer = document.createElement("strong");
  const message = document.createElement("span");
  status.append(peer, " ", message);
  row.append(status);
  list.append(row);

  const retry = document.createElement("button");
  retry.className = "call-btn call-playback-retry";
  retry.type = "button";
  const buttonText = document.createElement("span");
  buttonText.textContent = "Retry playback";
  retry.append(buttonText);
  let attempt = 0;
  let confirmation: number | undefined;
  const current = () => video.srcObject === stream && dock.contains(video);

  function rename(next: string) {
    name = next;
    if (!message.textContent) return;
    const label = name || "Participant";
    if (peer.textContent !== label) {
      peer.textContent = label;
      retry.dataset.peer = label;
      retry.setAttribute("aria-label", (confirmation ? "Playback started for " : "Retry playback for ") + label);
    }
  }

  function retireButton() {
    if (document.activeElement === retry) dock.focus({ preventScroll: true });
    retry.remove();
    message.textContent = peer.textContent = "";
    schedule();
  }

  function start() {
    // Keep play() in the original activation. Treat a synchronous exception
    // like a rejection, so a second press cannot start a concurrent attempt.
    try { return video.play(); }
    catch (error) { return Promise.reject(error); }
  }

  async function play(again: boolean) {
    const owner = ++attempt;
    if (again) {
      retry.setAttribute("aria-disabled", "true");
      buttonText.textContent = "Retrying…";
      message.textContent = "Retrying playback…";
    }
    try {
      await start();
    } catch {
      if (owner !== attempt || !current()) return;
      message.textContent = again ? "Playback failed again" : "Playback didn’t start";
      rename(name);
      buttonText.textContent = "Retry playback";
      retry.removeAttribute("aria-disabled");
      if (!again) {
        row.append(retry);
        schedule();
      }
      return;
    }
    if (again && owner === attempt && current()) {
      message.textContent = "Playback started";
      // Keep the same footprint briefly. In the shortest dock, removing
      // a button mid-double-click could expose Mic or Leave underneath.
      buttonText.textContent = "Started";
      retry.setAttribute("aria-label", "Playback started for " + peer.textContent);
      retry.tabIndex = -1;
      confirmation = window.setTimeout(retireButton, 2000);
    }
  }

  retry.onclick = event => {
    if (event.detail > 1 || retry.hasAttribute("aria-disabled") || !retry.isConnected ||
        !current()) return;
    void play(true);
  };
  void play(false);
  return {
    rename,
    destroy() {
      attempt++;
      window.clearTimeout(confirmation);
      retry.onclick = null;
      if (retry.isConnected) retireButton();
      row.remove();
    },
  };
}
