import { MAX_CALL_OFFERS, type CallRingS2C } from "@pixeloffice/shared";

export type CallOffer = CallRingS2C & Required<Pick<CallRingS2C, "offerId" | "rosterRevision">>;

interface Entry {
  offer: CallOffer;
  timer: ReturnType<typeof setTimeout>;
  dismiss?: () => void;
}

/** One bounded inbox per live connection. A notice belongs to a single
 * offer, including when the same caller immediately invites again. */
export class CallOffers {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly notify: (offer: CallOffer) => (() => void) | undefined,
    private readonly expired: (offer: CallOffer) => void,
  ) {}

  list(): readonly CallOffer[] {
    return Array.from(this.entries.values(), entry => entry.offer);
  }

  has(offer: CallOffer): boolean {
    return this.entries.get(offer.callId)?.offer === offer;
  }

  put(ring: CallRingS2C): void {
    const { callId, offerId, rosterRevision, remainingMs } = ring;
    if (!offerId || !rosterRevision || !remainingMs || remainingMs <= 0) return;
    const previous = this.entries.get(callId);
    if (!previous && this.entries.size >= MAX_CALL_OFFERS) return;
    const same = previous?.offer.offerId === offerId;
    if (same && previous.offer.rosterRevision >= rosterRevision) return;
    if (previous) {
      clearTimeout(previous.timer);
      if (!same) previous.dismiss?.();
    }
    const offer = Object.freeze({ ...ring, offerId, rosterRevision });
    const timer = setTimeout(() => {
      if (!this.has(offer)) return;
      this.remove(callId, offerId);
      this.expired(offer);
    }, remainingMs);
    // A roster revision replaces the actionable card without announcing
    // another call from the same person or restarting the ringtone.
    this.entries.set(callId, { offer, timer, dismiss: same ? previous.dismiss : this.notify(offer) });
  }

  remove(callId: string, offerId: string): CallOffer | undefined {
    const current = this.entries.get(callId);
    if (!current || current.offer.offerId !== offerId) return;
    this.entries.delete(callId);
    clearTimeout(current.timer);
    current.dismiss?.();
    return current.offer;
  }

  clear(): void {
    for (const { offer } of this.entries.values()) this.remove(offer.callId, offer.offerId);
  }
}
