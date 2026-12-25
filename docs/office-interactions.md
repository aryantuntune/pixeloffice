# Table location and access

Walk to a free tile immediately outside a game table, including a corner.
Wait for the step to finish, then press **E** when the prompt appears. A
nearby elevator or staircase takes priority. Walk onto its tile to travel.
A department whiteboard takes priority over games. If you see its prompt
but want the table, try another side.

## Which tables work today?

The four starter games work at their original locations on the main
office floor. Rename or reorder that floor freely while retaining its ID.
A moved, resized, copied or deleted table no longer advertises a starter
game. Custom placements are indexed but remain unavailable for play until
the room can run independent matches at each table.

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
