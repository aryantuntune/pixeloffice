// ---------------------------------------------------------------------------
// Call panel — floating conference & 1:1 call dock (video tiles + ring card).
//
// Replaces the old 2-tile proximity prompt with global calling. Operates on
// server-owned CallStateS2C / CallRingS2C / CallEndedS2C payloads — no distance
// tracking, no proximity recompute.
// ---------------------------------------------------------------------------

import type {
  CallInviteC2S,
  CallCommand,
  CallDecisionS2C,
  CallAnswerC2S,
  CallLeaveC2S,
  RtcSignalC2S,
  CallRingS2C,
  CallStateS2C,
  CallEndedS2C,
  RtcSignalS2C,
} from "@pixeloffice/shared";
import { CallSession } from "../rtc/call-session";
import { CallManager } from "../rtc/call-manager";
import { startRingtone, stopRingtone, playJoinTone, playLeaveTone } from "../rtc/call-audio";

export interface CallPanelDeps {
  getSelfId: () => string;
  fetchBase?: string;
  sendInvite(p: CallInviteC2S): void;
  sendAnswer(p: CallAnswerC2S): void;
  sendLeave(p: CallLeaveC2S): void;
  sendSignal(p: RtcSignalC2S): void;
  toast?(message: string): void;
}

export interface CallPanelHandle {
  request(send: (page: CallCommand) => void): void;
  handleDecision(p: CallDecisionS2C): void;
  handleRing(p: CallRingS2C): void;
  handleState(p: CallStateS2C): void;
  handleEnded(p: CallEndedS2C): void;
  handleSignal(p: RtcSignalS2C): void;
  /** True while a call session is live — relabels the profile card's buttons. */
  isInCall(): boolean;
  destroy(): void;
}

interface PeerTile {
  tile: HTMLElement;
  video: HTMLVideoElement;
  caption: HTMLElement;
}

export function mountCallPanel(parent: HTMLElement, deps: CallPanelDeps): CallPanelHandle {
  const root = document.createElement("div");
  root.className = "call-root";
  parent.appendChild(root);
  let ring: CallRingS2C | null = null;
  let call: CallStateS2C | null = null;
  const tiles = new Map<string, PeerTile>();
  let localStream: MediaStream | null = null;
  let selfVideo: HTMLVideoElement | undefined;
  let endGesture: (() => void) | undefined;
  let destroyed = false;
  let isTheaterMode = false;
  let isSelfHidden = false;
  let panelPos: { x: number; y: number } | null = null;
  let customWidth: number | null = null;
  const manager = new CallManager({
    selfId: deps.getSelfId,
    fetchBase: deps.fetchBase,
    sendSignal: (to, data, stamp) => deps.sendSignal({ to, data, ...stamp }),
    events: {
      onRemoteStream(peerId, stream) {
        let entry = tiles.get(peerId);
        if (!entry) {
          entry = createPeerTile(peerId);
          tiles.set(peerId, entry);
        }
        if (entry.video.srcObject !== stream) {
          entry.video.srcObject = stream;
          void entry.video.play().catch(() => {});
        }
        render();
      },
      onRemoteGone(peerId) {
        const entry = tiles.get(peerId);
        if (entry) {
          entry.video.srcObject = null;
          entry.tile.remove();
          tiles.delete(peerId);
        }
        render();
      },
      onLocalStream(stream, _kind) {
        localStream = stream;
        render();
      },
      onMediaState(_state) {
        render();
      },
      onFailure() { session.leave(); },
      onError(message) {
        deps.toast?.(message);
      },
    },
  });

  const session = new CallSession(manager, {
    selfId: deps.getSelfId,
    sendLeave: deps.sendLeave,
    notice: deps.toast,
    answered(invitation, retry) {
      if (destroyed || ring !== invitation) return;
      if (!retry) ring = null;
      render();
    },
    changed(next, joined) {
      if (!next) {
        releaseTiles();
        if (session.available()) playLeaveTone();
      } else {
        if (ring?.callId === next.callId) {
          ring = null;
          stopRingtone();
        }
        if (joined) playJoinTone();
        for (const [id, entry] of tiles) {
          if (next.participants.some(p => p.sessionId === id)) continue;
          entry.video.srcObject = null;
          entry.tile.remove();
          tiles.delete(id);
        }
      }
      call = next;
      render();
    },
  });

  function releaseTiles(): void {
    endGesture?.();
    if (selfVideo) selfVideo.srcObject = null;
    selfVideo = undefined;
    localStream = null;
    for (const entry of tiles.values()) entry.video.srcObject = null;
    tiles.clear();
  }

  function hide(): void {
    ring = null;
    stopRingtone();
    session.suspend();
    render();
  }
  const show = () => session.restore();
  globalThis.addEventListener?.("pagehide", hide);
  globalThis.addEventListener?.("pageshow", show);

  function createPeerTile(peerId: string): PeerTile {
    const tile = document.createElement("div");
    tile.className = "call-tile";
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    const caption = document.createElement("span");
    caption.className = "call-tile-name";
    caption.textContent = getPeerName(peerId);
    tile.append(video, caption);
    return { tile, video, caption };
  }

  function getPeerName(peerId: string): string {
    if (!call) return "Participant";
    const found = call.participants.find((p) => p.sessionId === peerId);
    return found?.name ?? "Participant";
  }

  function answerInvitation(invitation: CallRingS2C, answer: CallAnswerC2S["answer"]): void {
    if (destroyed || ring !== invitation || session.answering(invitation) || !session.available()) return;
    const send = (command: CallCommand) => {
      if (command.operationId === undefined) ring = null;
      stopRingtone();
      render();
      deps.sendAnswer({ callId: invitation.callId, answer, ...command });
    };
    if (answer === "reject") send({});
    else session.request(send, invitation);
  }

  function render(): void {
    if (destroyed) return;
    endGesture?.();
    if (selfVideo) selfVideo.srcObject = null;
    selfVideo = undefined;
    root.innerHTML = "";

    // 1. Inbound Ring Card
    if (ring) {
      const invitation = ring;
      const ringCard = document.createElement("div");
      ringCard.className = "call-ring";

      const info = document.createElement("div");
      info.className = "call-ring-info";

      const title = document.createElement("div");
      title.className = "call-ring-title";
      const extraCount = ring.participants.length > 1 ? ` · ${ring.participants.length} in call` : "";
      title.textContent = `${ring.fromName} is calling${extraCount}`;

      const subtitle = document.createElement("div");
      subtitle.className = "call-ring-sub";
      subtitle.textContent = ring.kind === "video" ? "📹 Video call" : "🎤 Voice call";

      info.append(title, subtitle);
      ringCard.appendChild(info);

      const btns = document.createElement("div");
      btns.className = "call-ring-btns";

      if (session.answering(invitation)) {
        const waiting = document.createElement("button");
        waiting.type = "button";
        waiting.className = "call-btn call-btn-pending";
        waiting.disabled = true;
        waiting.textContent = "Waiting…";
        ringCard.setAttribute("aria-busy", "true");
        btns.appendChild(waiting);
      } else if (!call) {
        // Idle state: Accept / Reject
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button";
        acceptBtn.className = "call-btn call-btn-accept";
        acceptBtn.textContent = ring.kind === "video" ? "📹 Accept" : "🎤 Accept";
        acceptBtn.addEventListener("click", (e) => {
          e.preventDefault();
          answerInvitation(invitation, "accept");
        });

        const rejectBtn = document.createElement("button");
        rejectBtn.type = "button";
        rejectBtn.className = "call-btn call-btn-reject";
        rejectBtn.textContent = "Reject";
        rejectBtn.addEventListener("click", (e) => {
          e.preventDefault();
          answerInvitation(invitation, "reject");
        });

        btns.append(acceptBtn, rejectBtn);
      } else {
        // Already in call: Switch / Merge / Reject
        const switchBtn = document.createElement("button");
        switchBtn.type = "button";
        switchBtn.className = "call-btn call-btn-switch";
        switchBtn.textContent = "Switch";
        switchBtn.title = "Leave current call and take this one";
        switchBtn.addEventListener("click", (e) => {
          e.preventDefault();
          answerInvitation(invitation, "switch");
        });

        const mergeBtn = document.createElement("button");
        mergeBtn.type = "button";
        mergeBtn.className = "call-btn call-btn-merge";
        mergeBtn.textContent = "Merge";
        mergeBtn.title = "Combine everyone into one call";
        mergeBtn.addEventListener("click", (e) => {
          e.preventDefault();
          answerInvitation(invitation, "merge");
        });

        const rejectBtn = document.createElement("button");
        rejectBtn.type = "button";
        rejectBtn.className = "call-btn call-btn-reject";
        rejectBtn.textContent = "Reject";
        rejectBtn.addEventListener("click", (e) => {
          e.preventDefault();
          answerInvitation(invitation, "reject");
        });

        btns.append(switchBtn, mergeBtn, rejectBtn);
      }

      ringCard.appendChild(btns);
      root.appendChild(ringCard);
    }

    // 2. Active Call Panel
    if (call) {
      const shown = call;
      const panel = document.createElement("div");
      panel.className = `call-panel ${isTheaterMode ? "is-theater" : ""}`;
      if (customWidth && !isTheaterMode) {
        panel.style.width = `${customWidth}px`;
        panel.style.maxWidth = "none";
      }

      const isOutgoing = call.participants.length === 1 && call.pending.length > 0;
      const header = document.createElement("div");
      header.className = "call-panel-header";

      const headerLeft = document.createElement("div");
      headerLeft.className = "call-panel-header-left";

      const title = document.createElement("div");
      title.className = "call-panel-title";
      if (isOutgoing) {
        title.textContent = `Calling ${call.pending[0].name}…`;
      } else {
        const kindLabel = call.kind === "video" ? "Video" : "Voice";
        title.textContent = `${kindLabel} call · ${call.participants.length} people`;
      }
      headerLeft.appendChild(title);

      if (!isOutgoing && call.pending.length > 0) {
        const pendingLine = document.createElement("div");
        pendingLine.className = "call-pending";
        pendingLine.textContent = `Ringing ${call.pending.map((p) => p.name).join(", ")}…`;
        headerLeft.appendChild(pendingLine);
      }

      const headerActions = document.createElement("div");
      headerActions.className = "call-panel-header-actions";

      if (call.kind === "video") {
        const selfToggleBtn = document.createElement("button");
        selfToggleBtn.type = "button";
        selfToggleBtn.className = `call-panel-tool-btn ${isSelfHidden ? "is-active" : ""}`;
        selfToggleBtn.title = isSelfHidden ? "Show my video" : "Hide my video";
        selfToggleBtn.textContent = isSelfHidden ? "👁️‍🗨️" : "👁";
        selfToggleBtn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          isSelfHidden = !isSelfHidden;
          render();
        });
        headerActions.appendChild(selfToggleBtn);
      }

      const theaterBtn = document.createElement("button");
      theaterBtn.type = "button";
      theaterBtn.className = `call-panel-tool-btn ${isTheaterMode ? "is-active" : ""}`;
      theaterBtn.title = isTheaterMode ? "Restore compact dock" : "Expand theater mode";
      theaterBtn.textContent = isTheaterMode ? "🗗" : "⛶";
      theaterBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        isTheaterMode = !isTheaterMode;
        render();
      });
      headerActions.appendChild(theaterBtn);

      header.append(headerLeft, headerActions);

      // Drag-to-move handling on header
      header.addEventListener("pointerdown", (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.closest("button")) return;
        e.preventDefault();
        const startX = e.clientX;
        const startY = e.clientY;
        const rect = root.getBoundingClientRect();
        const startLeft = rect.left;
        const startTop = rect.top;

        const onPointerMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const dy = ev.clientY - startY;
          const maxX = Math.max(10, window.innerWidth - rect.width - 10);
          const maxY = Math.max(10, window.innerHeight - rect.height - 10);
          const newX = Math.min(Math.max(10, startLeft + dx), maxX);
          const newY = Math.min(Math.max(10, startTop + dy), maxY);
          panelPos = { x: newX, y: newY };
          root.style.left = `${newX}px`;
          root.style.top = `${newY}px`;
          root.style.bottom = "auto";
          root.style.transform = "none";
        };

        const onPointerUp = () => {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerUp);
          endGesture = undefined;
        };

        endGesture?.();
        endGesture = onPointerUp;
        window.addEventListener("pointercancel", onPointerUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
      });

      panel.appendChild(header);

      // Video tiles container
      const selfId = deps.getSelfId();
      const remotes = call.participants.filter((p) => p.sessionId !== selfId);
      const isGroup = remotes.length >= 2;
      const is1on1 = remotes.length === 1;
      const isAudio = call.kind === "audio";
      const grid = document.createElement("div");
      grid.className = `call-tiles ${isAudio ? "is-audio" : ""} ${isGroup ? "is-group" : is1on1 ? "is-1on1" : "is-solo"}`;
      for (const p of remotes) {
        let entry = tiles.get(p.sessionId);
        if (!entry) {
          entry = createPeerTile(p.sessionId);
          tiles.set(p.sessionId, entry);
        }
        entry.caption.textContent = manager.failedPeer(p.sessionId) ? p.name + " · Disconnected" : p.name;
        grid.appendChild(entry.tile);
      }

      // Self view: stays as sleek floating PiP in both 1:1 and group video calls
      if (call.kind === "video" && !isSelfHidden) {
        const selfTile = document.createElement("div");
        selfTile.className = "call-tile call-tile-self";
        const selfVid = selfVideo = document.createElement("video");
        selfVid.muted = true;
        selfVid.autoplay = true;
        selfVid.playsInline = true;
        if (localStream && selfVid.srcObject !== localStream) {
          selfVid.srcObject = localStream;
          void selfVid.play().catch(() => {});
        }
        const selfCap = document.createElement("span");
        selfCap.className = "call-tile-name";
        selfCap.textContent = "You";
        selfTile.append(selfVid, selfCap);
        grid.appendChild(selfTile);
      }

      panel.appendChild(grid);

      // Controls dock
      const controls = document.createElement("div");
      controls.className = "call-controls";

      const micBtn = document.createElement("button");
      micBtn.type = "button";
      micBtn.className = `call-btn call-btn-mic ${manager.isMicEnabled() ? "" : "is-muted"}`;
      const startingMic = manager.wantsMic() && !manager.isMicEnabled();
      micBtn.textContent = startingMic ? "Cancel mic" : manager.isMicEnabled() ? "🎤 Mute" : "🔇 Unmute";
      if (startingMic) micBtn.title = "Starting microphone. Click to mute.";
      micBtn.addEventListener("click", (e) => {
        e.preventDefault();
        if (call === shown) manager.setMicEnabled(!manager.wantsMic());
      });
      controls.appendChild(micBtn);

      if (call.kind === "video") {
        const camBtn = document.createElement("button");
        camBtn.type = "button";
        camBtn.className = `call-btn call-btn-cam ${manager.isCamEnabled() ? "" : "is-off"}`;
        const startingCam = manager.wantsCamera() && !manager.isCamEnabled();
        camBtn.textContent = startingCam ? "Cancel video" : manager.isCamEnabled() ? "📹 Camera off" : "📹 Camera on";
        if (startingCam) camBtn.title = "Starting camera. Click to cancel.";
        camBtn.addEventListener("click", (e) => {
          e.preventDefault();
          if (call === shown) manager.setCamEnabled(!manager.wantsCamera());
        });
        controls.appendChild(camBtn);
      }

      const leaveBtn = document.createElement("button");
      leaveBtn.type = "button";
      leaveBtn.className = "call-btn call-btn-hangup";
      leaveBtn.textContent = isOutgoing ? "✖ Cancel" : "✖ Leave";
      leaveBtn.addEventListener("click", (e) => {
        e.preventDefault();
        session.leave(shown);
      });
      controls.appendChild(leaveBtn);

      panel.appendChild(controls);

      // Corner drag-to-resize handle
      const resizeHandle = document.createElement("div");
      resizeHandle.className = "call-resize-handle";
      resizeHandle.title = "Drag to resize";
      resizeHandle.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const startX = e.clientX;
        const startWidth = panel.getBoundingClientRect().width;

        const onPointerMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          const maxWidth = Math.min(window.innerWidth - 40, 920);
          const newWidth = Math.min(Math.max(300, startWidth + dx), maxWidth);
          customWidth = newWidth;
          panel.style.width = `${newWidth}px`;
          panel.style.maxWidth = "none";
        };

        const onPointerUp = () => {
          window.removeEventListener("pointermove", onPointerMove);
          window.removeEventListener("pointerup", onPointerUp);
          window.removeEventListener("pointercancel", onPointerUp);
          endGesture = undefined;
        };

        endGesture?.();
        endGesture = onPointerUp;
        window.addEventListener("pointercancel", onPointerUp);
        window.addEventListener("pointermove", onPointerMove);
        window.addEventListener("pointerup", onPointerUp);
      });
      panel.appendChild(resizeHandle);

      // Restore preserved drag coordinates if moved
      if (panelPos) {
        root.style.left = `${panelPos.x}px`;
        root.style.top = `${panelPos.y}px`;
        root.style.bottom = "auto";
        root.style.transform = "none";
      }

      root.appendChild(panel);
    }
  }

  return {
    request: send => session.request(send),
    handleDecision: message => session.decision(message),
    handleRing(p: CallRingS2C): void {
      if (!session.available()) return;
      if (ring && ring !== p) session.dismiss(ring);
      ring = p;
      startRingtone();
      deps.toast?.(`${p.fromName} is ${p.kind === "video" ? "video " : ""}calling…`);
      if (typeof Notification !== "undefined" && Notification.permission === "granted") {
        new Notification("PixelOffice", {
          body: `${p.fromName} is ${p.kind === "video" ? "video " : ""}calling…`,
        });
      }
      render();
    },

    handleState(p: CallStateS2C): void {
      session.state(p);
    },

    handleEnded(p: CallEndedS2C): void {
      const wasActive = call?.callId === p.callId || ring?.callId === p.callId;
      if (!session.ended(p) || !wasActive) return;
      if (ring?.callId === p.callId) {
        session.dismiss(ring);
        ring = null;
        stopRingtone();
      }
      if (p.reason === "rejected") deps.toast?.("Call declined.");
      else if (p.reason === "cancelled") deps.toast?.("Call cancelled.");
      else if (p.reason === "left" || p.reason === "empty") deps.toast?.("Call ended.");
      render();
    },

    handleSignal(p: RtcSignalS2C): void {
      session.signal(p);
    },

    isInCall(): boolean {
      return call !== null;
    },

    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      globalThis.removeEventListener?.("pagehide", hide);
      globalThis.removeEventListener?.("pageshow", show);
      stopRingtone();
      session.destroy();
      releaseTiles();
      ring = null;
      call = null;
      root.remove();
    },
  };
}
