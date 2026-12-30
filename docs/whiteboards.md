# Department whiteboards

Press **E** beside a whiteboard to open the department drawing. A department
shares its board across floors and office rooms on this server process. A
department label identifies the drawing. It does not restrict access to team
members. Keep sensitive material out of the whiteboard.

Share **shapes and text only**. Paste text or copied Excalidraw shapes, or
open an Excalidraw drawing, or insert a drawing from the library. If a file
or selection includes an image, the board skips the whole insertion. Copy
just the shapes and text and paste again. Opening a drawing replaces the
current editor view. It does not clear the shared board.

Use **Ctrl+V** or **⌘V** to paste. The editor's own right-click Paste
command can separate a caption from its image before the board can check
the selection, so that one menu command is unavailable.

On an older board, a placeholder may remain where an image belongs. The
image data is unavailable. You can still edit the surrounding drawing or
select and delete the placeholder. Recovery downloads keep visible shapes
and text only. They cannot restore images.

The drawing lives in server memory and disappears on restart. Each shape has
an ID, a version and a tie breaker. If two changes touch the same shape, the
larger version wins. For matching versions the larger version nonce wins.
Clearing the board removes the drawing and all deletion markers for everyone.
Treat Clear as irreversible. There is no author history or server-side undo.

## Download an editable copy

While editing, choose **Download editable copy** to request a local
`.excalidraw` file of the current drawing. Check your browser’s downloads
for the file. It can include edits still awaiting confirmation. Downloading
doesn’t save changes to the shared board. If a sync problem appears later,
use **Download copy** again to keep your latest changes.

The file is for shapes and text. It does not include image attachments.

## If a drawing does not sync

- The editor and **Clear board** wait for a complete drawing and a positive
  response from the server. If the layout
  is changing, wait and use **Retry**. Closing while the board is still loading
  releases the keyboard and cancels the attempt.
- If the server refuses a change, editing stops. Choose **Download copy**
  before **Reload shared board** to keep a local Excalidraw drawing. The
  button reads **Download shapes and text** when image data is missing.
  Reloading reads the shared copy and discards local changes.
  The office never resubmits these edits automatically.
- If the board is full, deleting a large shape can free byte capacity.
  Deleted shapes still need an ID and version to keep late updates from
  restoring them. At the record limit, save a copy and agree with the team
  before clearing the whole board.
- **Close** sends pending edits and waits for their receipts. A missing
  response does not tell you whether a change reached the server. Download
  your copy, then reload the shared board to check before drawing again.
  A copy contains visible elements and cannot recover a deleted shape.
  Server acceptance is in memory only.

## Concurrent drawings and recovery

Layers follow the editor’s order, including changes still awaiting confirmation
in your local copy. Shapes with the same order key use their IDs to break the
tie consistently. Older shapes without usable keys keep their original insertion
slots as a fallback. Opening a board does not save these local repairs as edits.

If an explicit layer move splits a tie, the editor first tries to place the
moved shapes by ID alone. It can include the necessary adjacent order keys
in the same update. If that would be unsafe or too large, the board keeps
the previous order. A status beside the board title leaves editing controls
clear and suggests fewer shapes only for a group. It clears on the next
editor action or when the board leaves editing mode.

Each opening has a new number on the same connection. Only that opening can
confirm, edit or close its subscription. During loading, the server sends
changes in revision order but the viewer cannot edit or block a layout
publication. The server checks the layout again before enabling the editor.
A confirmed editor can keep drawing and leave during a layout change.

Each department drawing has a generation and an increasing revision.
Concurrent edits in the same generation use shape versions and nonces.
The server returns the winning shapes even when an edit changes nothing.
It accepts Clear only for the revision the editor has seen, advances the
generation and resets the drawing. A delayed edit cannot restore the old
generation. A browser with an unconfirmed edit stops and offers a local copy.

Only one batch per editor is in flight. An identical submission number
cannot apply again. Each subscription can repeat its latest receipt while
that revision is current. A newer drawing drops the previous receipt.
Gaps and unexpected responses require a fresh baseline. This bookkeeping
expires with the subscription and is never written to storage or logs.

Use matching browser and server builds. Older clients can open boards with
the original messages, without receipts, attempt isolation or a timed
lease. After Clear, older clients must close and reopen before further edits.
They may miss refusals or delayed edits across a reopen. A current browser
keeps the editor locked if the server cannot confirm a subscription.

## Limits for operators

| Scope | Limit |
| --- | --- |
| One department | 8,000 retained records including deletions and 16 MiB of charged data |
| One element | 128 KiB, 20 levels of nesting, 160 keys per object, 20,000 values |
| One update | 2,000 elements and 64,000 values |
| One snapshot chunk | 400 elements and 64,000 values |
| One drawing frame | 256 KiB including 4 KiB reserved for protocol fields |
| One client | 30 update batches per second and three opens per five seconds, with token bucket refill |
| Opening, receipt or renewal response | 15 seconds before manual retry |
| Unconfirmed server subscription | 20 seconds |
| Confirmed server subscription | Renew every 20 seconds, expire after 75 seconds without renewal |

The byte charge covers the larger of UTF-8 JSON, a conservative MessagePack
bound and three bytes per value. Each ID also reserves enough space to replace
its shape with a compact deletion marker. This bounds drawing data. JavaScript
object overhead, frame buffers and local rendering use additional memory.

The server validates all records before merging an update, including repeated
IDs. It calculates capacity using only the final winners and their size changes.
An invalid or over-budget batch changes nothing. A large browser action can
produce several independent batches. A slow or disconnected reader can lose
the subscription without blocking other viewers. Reopening fetches a new
snapshot. A new snapshot requires a socket backlog of at most 256 KiB. The
server stops sending drawing data once the backlog exceeds 16 MiB.
If the winning shapes would not fit in a receipt, the server refuses the
entire batch before applying any of it. Space reserved for future deletions
counts against storage capacity only.

Subscription renewals are private protocol messages. They never change
presence. Long pauses, including a suspended browser tab, can expire a
subscription. Reopen the board to read a fresh copy.
