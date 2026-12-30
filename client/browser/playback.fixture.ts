import { mountCallLayout } from "../src/ui/call-layout";
import { mountPeerPlayback } from "../src/ui/call-playback";

// Two independent players and the real retry controls. No permission, input
// device, room, signaling or audio output is needed to produce either source.
export function playbackFixture(native: boolean) {
  const hud = document.body.appendChild(document.createElement("div"));
  hud.id = "hud-root";
  const dock = document.createElement("div");
  dock.className = "call-root";
  dock.innerHTML = `
    <div class="call-panel">
      <div class="call-panel-header">Playback check</div>
      <div class="call-tiles is-1on1"><div class="call-tile"><video playsinline></video></div></div>
      <video hidden></video>
      <div class="call-playbacks"></div>
      <div class="call-controls"><button class="call-btn call-btn-mic">Mute</button></div>
    </div>`;
  const inbox = document.createElement("section");
  inbox.className = "call-invitations";
  const layout = mountCallLayout(hud, dock, inbox);
  const list = dock.querySelector<HTMLElement>(".call-playbacks")!;
  let actions = 0;
  dock.querySelector("button")!.onclick = () => { actions++; };
  const audio = native ? new AudioContext() : undefined;

  function player(video: HTMLVideoElement, name: string, picture: boolean) {
    const attempts: string[] = [];
    let paint: (() => void) | undefined;
    if (audio) {
      const destination = audio.createMediaStreamDestination();
      const silence = audio.createConstantSource();
      silence.offset.value = 0;
      silence.connect(destination);
      silence.start();
      if (picture) {
        const canvas = document.createElement("canvas");
        canvas.width = 160;
        canvas.height = 90;
        const context = canvas.getContext("2d")!;
        paint = () => context.fillRect(0, 0, canvas.width, canvas.height);
        destination.stream.addTrack(canvas.captureStream().getVideoTracks()[0]);
      }
      video.srcObject = destination.stream;
    } else {
      // Windows WebKit has no MediaStream. Exercise the same DOM and
      // attempt ownership against a controlled rejection and resolution.
      Object.defineProperty(video, "srcObject", { value: {} });
    }
    const source = video.srcObject as MediaStream;
    const play = video.play.bind(video);
    video.play = () => {
      const index = attempts.push("pending") - 1;
      paint?.();
      const result = native ? play() : index === 0
        ? Promise.reject(new DOMException("Blocked", "NotAllowedError"))
        : Promise.resolve();
      result.then(() => { attempts[index] = "playing"; }, error => { attempts[index] = error.name; });
      return result;
    };
    const playback = mountPeerPlayback(video, source, name, { list, dock, schedule: layout.schedule });
    return {
      read: () => ({ attempts, same: video.srcObject === source, moving: !video.paused && video.currentTime > 0,
        width: video.videoWidth }),
      destroy() {
        playback.destroy();
        if (native) for (const track of source.getTracks()) track.stop();
      },
    };
  }

  const voice = player(dock.querySelector("video[hidden]")!, "Nia", false);
  const video = player(dock.querySelector(".call-tile video")!, "Sam", true);
  layout.schedule();
  return (finish = false) => {
    if (finish) {
      voice.destroy();
      video.destroy();
      layout.destroy();
      void audio?.close();
    }
    return { native, actions, voice: voice.read(), video: video.read() };
  };
}
