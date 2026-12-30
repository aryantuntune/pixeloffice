import "../src/styles.css";
import "../src/atelier.css";
import { mountWhiteboard } from "../src/ui/whiteboard";

// Exercise the installed editor and our custom menu in their native modal.
// An empty board needs no room, storage or external resources.
let writes = 0;
const board = mountWhiteboard(document.body, {
  open: request => board.handleStateChunk({
    ...request, epoch: 1, revision: 0, chunkIndex: 0, totalChunks: 1, elements: [],
  }),
  confirm: request => board.handleReady(request),
  clear: () => { writes++; },
  update: () => { writes++; },
  close() {},
  onOpenChange() {},
});
board.open("Engineering");
Object.assign(window, { result: () => writes });
