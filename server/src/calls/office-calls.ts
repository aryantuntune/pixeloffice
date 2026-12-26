import { CallService, type CallServiceDeps } from "./call.service";

/** Room-local call authority, with an independent process-wide read model
 * containing only live room destinations for the layout publication preflight.
 * No session/call roster, invite, or provider identity crosses room instances. */
export class OfficeCalls {
  private readonly live = new Map<CallService, symbol>();

  constructor(private readonly deps: Omit<CallServiceDeps, "eligible"> = {}) {}

  createRoom(eligible: (sessionId: string) => boolean): CallService {
    return new CallService({ ...this.deps, eligible });
  }

  register(service: CallService): () => void {
    const registration = Symbol();
    this.live.set(service, registration);
    return () => {
      if (this.live.get(service) === registration) this.live.delete(service);
    };
  }

  roomDestinations() {
    // A failing still-live provider of destinations must abort the layout
    // preflight; do not silently allow deleting its active meeting area.
    return [...this.live.keys()].flatMap(service => service.roomDestinations());
  }
}
