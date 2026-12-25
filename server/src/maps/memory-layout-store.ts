import type {
  LayoutDraft, LayoutPlanInfo, LayoutPublication, PublicationReceipt, PublishedLayout,
} from "@pixeloffice/shared";
import { LayoutStorageError, RETAIN_PUBLICATIONS, type LayoutStore, type LayoutTransaction } from "./layout-store";

interface State {
  live: PublishedLayout | null;
  drafts: Map<string, LayoutDraft>;
  versions: Map<string, PublishedLayout[]>;
  receipts: Map<string, PublicationReceipt>;
  processes: Set<string>;
}

function metadata({ id, name, revision, draftRevision }: LayoutPublication): LayoutPublication {
  return { id, name, revision, draftRevision };
}

class Reader {
  constructor(protected state: State) {}

  async plans(): Promise<LayoutPlanInfo[]> {
    return [...this.state.drafts.values()].map(({ building, draftRevision }) => ({
      id: building.id, name: building.name, draftRevision,
      publishedRevision: this.state.versions.get(building.id)?.[0]?.revision ?? null,
    }));
  }

  async draft(id: string) { return this.state.drafts.get(id) ?? null; }
  async active() { return this.state.live; }
  async history(id: string) {
    return this.state.drafts.has(id) ? (this.state.versions.get(id) ?? []).map(metadata) : null;
  }
  async publication(id: string, revision: number) {
    return this.state.versions.get(id)?.find(p => p.revision === revision) ?? null;
  }
}

class Transaction extends Reader implements LayoutTransaction {
  // Avoid copying the whole operation ledger on a save or retry.
  private readonly pending = new Map<string, PublicationReceipt>();

  commitReceipts() {
    for (const [key, receipt] of this.pending) this.state.receipts.set(key, receipt);
  }

  async registerProcess(token: string) {
    if (this.state.processes.has(token)) throw new LayoutStorageError();
    this.state.processes.add(token);
  }

  async processAuthority(token: string) {
    if (!this.state.processes.has(token)) return "missing" as const;
    return this.state.processes.size === 1 ? "sole" as const : "shared" as const;
  }

  async removeProcess(token: string) { return this.state.processes.delete(token); }
  async registeredProcesses() { return [...this.state.processes].sort(); }

  async empty() {
    return !this.state.processes.size && !this.state.live && !this.state.drafts.size && !this.state.versions.size && !this.state.receipts.size;
  }

  async activeRevision() { return this.state.live?.revision ?? 0; }
  async draftRevision(id: string) { return this.state.drafts.get(id)?.draftRevision ?? 0; }
  async receipt(id: string) { return this.pending.get(id) ?? this.state.receipts.get(id) ?? null; }

  async putDraft(draft: LayoutDraft) {
    this.state.drafts.set(draft.building.id, draft);
  }

  async append(publication: PublishedLayout, receipt?: PublicationReceipt) {
    const versions = this.state.versions.get(publication.id) ?? [];
    this.state.versions.set(publication.id, [publication, ...versions.slice(0, RETAIN_PUBLICATIONS - 1)]);
    this.state.live = publication;
    if (receipt) this.pending.set(receipt.operationId, receipt);
  }
}

export class MemoryLayoutStore extends Reader implements LayoutStore {
  readonly kind = "memory";
  private ready = Promise.resolve();

  constructor() {
    super({ live: null, drafts: new Map(), versions: new Map(), receipts: new Map(), processes: new Set() });
  }

  transaction<T>(work: (tx: LayoutTransaction) => Promise<T>): Promise<T> {
    const operation = this.ready.then(async () => {
      // Copy only the indexes. Records are immutable once accepted. Readers see
      // the entire previous state until this transaction completes successfully.
      const next: State = {
        live: this.state.live,
        drafts: new Map(this.state.drafts),
        versions: new Map(this.state.versions),
        receipts: this.state.receipts,
        processes: new Set(this.state.processes),
      };
      const tx = new Transaction(next);
      const value = await work(tx);
      tx.commitReceipts();
      this.state = next;
      return value;
    });
    this.ready = operation.then(() => {}, () => {});
    return operation;
  }
}
