# Department whiteboards

Press **E** beside a whiteboard to open the department drawing. A department
shares its board across floors and office rooms on this server process. A
department label identifies the drawing. It does not restrict access to team
members. Keep sensitive material out of the whiteboard.

The drawing lives in server memory and disappears on restart. Each shape has
an ID, a version and a tie breaker. If two changes touch the same shape, the
larger version wins. For matching versions the larger version nonce wins.
Clearing the board removes the drawing and all deletion markers for everyone.
Treat Clear as irreversible. There is no author history or server-side undo.

## If a drawing does not sync

- The editor and **Clear board** wait for a complete snapshot. If the layout
  is changing, wait and use **Retry**. Closing while the board is still loading
  releases the keyboard and cancels the attempt.
- If the server refuses a change, editing stops. Choose **Download copy**
  before **Reload shared board** to keep a local Excalidraw drawing. The
  download includes the visible shapes. Binary attachments are outside
  this protocol. Reloading reads the shared copy and discards local changes.
  The office never resubmits these edits automatically.
- If the board is full, deleting a large shape can free byte capacity.
  Deleted shapes still need an ID and version to keep late updates from
  restoring them. At the record limit, save a copy and agree with the team
  before clearing the whole board.
- The original board protocol has no per-edit acknowledgement. Close sends
  pending edits first. A connection loss or a concurrent edit or Clear can
  still lose an unconfirmed change. Reopen to verify important changes.
  Older clients can miss rejection notices. Use matching client and server builds.

## Limits for operators

| Scope | Limit |
| --- | --- |
| One department | 8,000 retained records including deletions and 16 MiB of charged data |
| One element | 128 KiB, 20 levels of nesting, 160 keys per object, 20,000 values |
| One update | 2,000 elements and 64,000 values |
| One snapshot chunk | 400 elements and 64,000 values |
| One drawing frame | 256 KiB including 4 KiB reserved for protocol fields |
| One client | 30 update batches per second and three opens per five seconds, with token bucket refill |
| Opening or waiting for Clear | 15 seconds before manual retry |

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
