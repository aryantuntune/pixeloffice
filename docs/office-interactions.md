# Table location and access

Walk to a free tile immediately outside a game table, including a corner.
Wait for the step to finish. Choose the **Play** or **Open** button, or
press **E** when office shortcuts are enabled. You can reach the button
with **Tab** and use **Enter** or **Space**. Hiding the HUD leaves this
prompt available. If a game request gets no reply, try again after four seconds.

A nearby elevator or staircase takes priority. Walk onto its tile to travel.
A department whiteboard takes priority over games. If you see its prompt
but want the table, try another side.

## Which tables work today?

Each table has its own seats and match. The four starter games keep their
original IDs at their original locations on the main floor. Moving
or copying a table gives the new placement its own identity. Renaming a
floor or reordering furniture keeps the current table identity.

| Furniture | Game | Playable size |
| --- | --- | --- |
| Pool table | Pool | 3 × 2 |
| Ping-pong table | Table Tennis | 3 × 2 |
| Arcade cabinet | Connect Four | 1 × 1 |
| Board-game table | Tic-Tac-Toe | 1 × 1 |

Use the listed solid footprint, in tiles, and leave a walkable approach.
Different sizes, including rotated 2 × 3 tables, are decorative. The
default lobby board-game table offers **Tic-Tac-Toe**.

When a tile serves two tables, choose the button for the game you want.
For copies of the same game the direction is relative to your position on
the map. **E** activates the action marked with that key. When the prompt
shows **Choose a table**, select a table in the list to join it.
Clear **Office letter and number shortcuts** in Settings to use the
buttons without the **E** shortcut.

**Window Weave** works wherever an office has a fixed 2 × 1 Window Weave
table with a clear approach. Add it from Games in the furniture library.
The default office has no Window Weave tables. Each placed table has its
own two seats and puzzle. An older office client sees a plain solid table
with the same footprint. Refresh the client to play.

The first guest moves rows and the second moves columns. Slide one line
one step in either direction. The end pane wraps around to the other side.
Pass when you want to give your partner the next turn. The puzzle ends
when all nine numbers match the target. Both guests choose **New puzzle**
to start again. Leaving resets the puzzle and clears any restart vote.
The remaining guest can wait for someone new or leave.

### Server compatibility

Placed copies of the four original games require a current client and room.
The client declares `placedGames` on join. The room confirms it in that
session's welcome. Without both steps, the four original locations still
work. Window Weave uses its own capability.

Window Weave adds the stored furniture kind `window-weave-table`. The
plain table fallback applies to the office view on older clients. Studio
reads the full layout. A server from before Window Weave cannot load an
active layout that contains the new kind.

Normal startup keeps Studio in draft mode. For a deployment with explicit
publication, upgrade every server that reads the layout store before
publishing a floor with this table. Keep a compatible layout export for
rollback. Before returning to an older server, use the current release to
publish a layout without Window Weave, then verify that the active revision
loads on the intended version in an isolated office. Check saved drafts and
history for the new kind before reopening them on the older release.

The shared `STARTER_TABLES` list defines the four aliases used by older
clients. Each requires the original floor ID, furniture kind, origin and
dimensions. Other locations use a separate ID made from the floor ID, kind
and tile origin. It stays stable across list reordering and display name
changes. Clients treat it as opaque.

## What a layout change protects

Both the scene and the room use the same approach tiles. A valid approach
is walkable from spawn without using a portal, still offers the game after
hint priorities, and borders the actual table footprint. The index keeps
all eligible games in order, edges before corners, then top to bottom and
left to right. The room checks the last confirmed tile and floor on every
seat request. A stale request leaves existing seats and status alone.
Leaving a game is always possible away from the table.

A live layout change must preserve the identity, size and at least one
usable approach of each occupied table. This includes waiting for another
player, playing against the bot and staying for a rematch. Finish and
leave before moving that table. Other unoccupied tables of the same
kind can change if the rest of the layout remains safe. Applying a layout
changes the interaction index without replacing live games or their timers.
