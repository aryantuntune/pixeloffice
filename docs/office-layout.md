# Office layout format

Coordinates are integer tiles with a top-left origin. Use the shared
`BuildingJSON` and `FloorJSON` types from `@pixeloffice/shared`. This small
example is a complete playable floor without desks or integrations.

```json
{
  "schemaVersion": 1,
  "id": "hq",
  "name": "HQ",
  "entryFloorId": "lobby",
  "arrivalPolicy": "reception-first",
  "floors": [{
    "id": "lobby", "name": "Lobby", "index": 0, "width": 3, "height": 2,
    "walls": [], "furniture": [], "areas": [], "anchors": {}, "desks": [], "portals": [],
    "solid": [[false, false, false], [false, false, false]],
    "spawn": { "x": 1, "y": 1 }
  }]
}
```

## A furnished example

[Compact Office](examples/compact-office.json) is a fictional single-floor
plan for a small team. Its **Workshop** floor is 32 × 22 tiles. The
`reception-first` entrance puts the spawn at (14, 19), just above the mat.
The two desk groups provide **eight planned usable desk seats**. This is a
geometry count. Staffing, occupancy and concurrent capacity depend on how an
office is run.

Read the plan from the top left, using the same zero-based coordinates as in
the JSON.

| Area | Position | What to look for |
| --- | --- | --- |
| Glass meeting room | Upper left | Four chairs face the table. The gap at (5, 9) opens onto the main aisle. |
| Engineering | Upper middle | Four dark desks with red chairs. |
| Design | Upper right | Four light desks with tan chairs. |
| Reading nook | Lower left | A sofa, rug and shelves beside the entrance. |
| Reception | Lower middle | The mat and counter mark the arrival path. |
| Coffee corner | Lower right | Two coffee machines share a counter. A table gives the group a place to meet. |

The aisle at rows 10 and 11 connects the meeting room and both desk groups
with the entrance. Each desk has a solid two-tile body and a walkable chair
one row below it. The `desks` array pairs those coordinates. The meeting and
coffee chairs serve the shared areas, so only the eight workstations appear
in the desk count.

## Editing and runtime use

1. Decode an import with `parseBuildingDraft(input)`. It copies the declared
   properties, checks shapes, bounds and schema versions, and keeps the
   submitted order. Keep the original file for unsupported fields and formats.
   A draft may have unfinished routes or missing seats.
2. Run `validateLayout(draft)` on the structurally checked document.
   Diagnostics include a path, floor ID and tile where applicable.
   Structural decoding stops at the first unsafe field. Physical validation
   reports up to 64 problems per pass.
3. Use `parseBuilding(input)` for runtime maps. It runs both checks, rejects
   invalid plans with `BuildingParseError.errors` and sorts floors by unique
   index. `serializeBuilding(building)` makes an independent copy.

Treat IDs as opaque strings. The reader preserves spaces, Unicode and links
to those exact IDs without trimming or re-keying. IDs and display names are
limited to 120 UTF-16 code units and exclude control characters and blank values. Area names on one floor must remain distinct after trimming,
Unicode compatibility normalization and conversion to lowercase.

The entrance is a required floor ID for publishing version 1. If omitted,
versionless offices prefer `floor-2`, then
the lowest index. Missing explicit references fail validation. The arrival
preference is `desk-first` by default or `reception-first` for a lobby entrance.
These fields apply when joining the office. The [draft API](layout-storage.md)
keeps an edited plan separate from the live office. An older client can
create a draft with an unused ID. Legacy activation requests are refused.

## Working in Map Studio

In a sign-in-required office, admins and superadmins have **Map Studio**.
The no-configuration development office gives everyone access. The server
checks every draft request separately. Opening a newer client against an
older server without the management flag leaves Studio hidden.

Studio closes during a dropped connection. Reopening it after reconnect
restores your local edits if the same login still has access. A new login,
loss of access or sign-out clears the local copy. Export before switching
accounts.

Open **Map Studio** from the office. It loads a local copy of the active
building the first time. Switch floors with the menu at the top. Closing
and reopening the editor retains the document during the same session.

### Save and recover drafts

Choose **Drafts** (the folder icon) or press **Ctrl+S** or **Cmd+S**. Opening
this dialog does not write anything. The live version and the draft number
are separate. An office can stay on version 1 while you work on draft 5.

- The first working copy uses the **live** plan and its source draft
  number. If another draft is newer, Studio offers a copy or an explicit
  reload. It never overwrites that newer work with the live plan.
- **Open draft** loads the latest saved document for the selected plan ID.
  Check the ID when multiple plans have the same name. Opening a plan
  starts a new undo history. Studio asks before replacing unsaved edits.
- **Save draft** creates a draft for a new ID, or saves changes to a draft
  you opened. A file with an existing ID never replaces the server copy.
  Use **Save a copy** to create and open a separate plan with a new ID.
  A draft can contain unfinished links. For a legacy grid, first review any
  collision differences. Saving records the effective entrance in version 1
  format. You can still export the original file separately.
- **Restore as draft** copies a retained publication of the open plan into
  a new draft revision after confirmation. It replaces the last saved draft
  and any local edits. Export any work you want to keep first.
- If someone saves first, Studio keeps your edits. Export them or save a
  separate copy. **Refresh list** only refreshes the available plans.
  **Open draft** deliberately reloads the selected plan. An interrupted
  save may already have reached the server. Check before saving again.
  A server change also blocks replacing an earlier draft, even if its
  revision number happens to match.

If the in-office editor reconnects to a different office instance with
the same account and permissions, the header says **Previous office copy**
or **Previous office · Unsaved**. You can keep editing locally. Open
**Drafts** and choose **Export JSON** to keep the plan. Saving, restoring,
comparing and publishing from that copy are unavailable.

Choose **Open current office** to replace the copy with the live plan from
the new connection. Studio asks before discarding unsaved edits or retiring
an unconfirmed publication retry. Canceling or failing to load leaves the
copy intact. Check any uncertain publication in its original office.
After reopening, you can import your export as a separate plan.

The dialog warns when the server uses temporary storage. Export a copy
before restarting it. Temporary plans cannot migrate to a recovered
database automatically. No draft operation moves occupants or changes
the active office.

### Review a saved draft for publication

This control is available only on servers that explicitly support the
[publication contract](layout-storage.md). The current standard server
keeps publication off. Opening, comparing, saving or restoring a draft
never publishes it.

1. Finish the layout checks. Open a saved draft or save your edits, then
   reopen **Drafts**. A selected item in **Saved plans** must be opened
   before it can replace the office.
2. Choose **Review publication**. Studio reads the saved draft and live
   version again. Check both plan IDs, the versions, affected floors,
   desk and meeting-space counts, entrance and arrival policy. **Back to
   drafts** and **Escape** leave the decision unsubmitted.
3. Select **Publish draft** with the displayed number only when ready.
   Everyone keeps their position. If an occupied space blocks the change,
   revise the layout or wait until it is free. A competing save or
   publication requires reviewing the updated versions. You can export
   your original edits at any point.

**Publication unconfirmed** means the reply was lost or could not be
verified. Opening **Drafts** checks the live version. **Review retry**
shows the original decision. **Retry publication** submits that same
request. It can still publish the reviewed draft if the first attempt
failed. A receipt can confirm an earlier version even after someone else
has published a newer one.

If a retry is refused, the original result stays unconfirmed. For
example, the server may have accepted the first request before your
session expired. Check the live version and history before continuing.
Studio never retries automatically.

**Stop retrying** forgets the pending request in this editor. It cannot
cancel an operation already sent. Closing the editor during a submission
does not roll it back. Reloading the page or changing accounts clears
local retry information. Check the live version and history before making
another decision.

### Set up a building

1. Select **Manage floors** (the building icon), then **Office**. **New
   office** starts with a blank floor and a centered arrival point. **Make a
   copy** gives the current plan a new office ID, keeping floor IDs and all
   routes. Both start a fresh undo history. Export your current plan first.
   If the active map cannot load, **New office** also works from the error view.
2. Use **Floors** to add, duplicate, rename or resize a level. A duplicate
   keeps the original layers and outgoing links. Links from other levels
   still lead to the original. A new floor may have route warnings while
   you connect it. You can export an unfinished plan.
3. **Stack position** changes the order without renaming IDs or moving the
   entrance. The editor keeps existing level numbers, including basement
   levels and gaps. Check any handwritten labels after renaming a floor.
4. In **Office**, choose the **Entrance floor** for new arrivals. **Department
   desk first** uses the green marker as a fallback. **Reception first**
   favors the marker or a nearby free tile. Move the marker like other items.
   Existing participants stay in place.

A floor can be 1 to 128 tiles on each axis, with at most 24 floors and 150,000
tiles per building. Resizing keeps the top left fixed. Move anything that
would be clipped, including incoming landings, before shrinking. Even an
empty strip can be the only path to a seat. Check warnings after resizing and
undo if a route was lost. To remove a floor, pick a different entrance if
needed, remove incoming links and keep at least one floor.

### Add rooms and areas

Choose **Add → Room or area** and select a preset. Meeting rooms, cabins and focus rooms
can all be scheduled once the layout is active. A cabin or focus room gives
people a smaller space. Anyone in the office can walk in. A team area labels
a department and leaves desk assignments alone. For events, keep the exact
destination name **Coffee Area**, **Lounge** or **Reception** on the event floor.

- **Canteen** adds a dining area. The furnished layout has two shared tables,
  eight chairs and three standing spots at the coffee counter. Allow at least
  9 × 7 tiles with **No walls** or 11 × 9 with a doorway. **Empty** starts
  with one spot. Studio saves the name, furniture and spots as an ordinary
  `COFFEE` area. Coffee and tea breaks still look for **Coffee Area** by
  its exact name. Anyone can walk in. There are no orders or seat reservations.
- **Furnished** places walls (if selected), furniture and spots together.
  **Empty** starts without furniture and picks one reachable spot where
  needed. **No walls** lets you mark out an area around existing objects.
  Only areas on different floors can share a name.
- Dimensions include perimeter walls. Choose a door side and leave the
  position blank to center it, or count tiles from the left or top corner.
  Position 1 is the first tile after that corner. Keep a clear tile on both
  sides of the opening.
- With **Choose on plan**, tap the top left or use the arrows and Enter.
  To draw a rectangle, drag from one corner to the other. Review the size
  and coordinates before choosing **Place here**. **Use coordinates** also
  accepts exact positions directly. **Back** reopens the settings. Escape
  cancels placement. Undo removes a new room and its contents in one step.
- Pick a boundary in the inspector to **Edit area** or **Add spot**. Renaming
  keeps the order of spots. Resizing leaves their positions fixed. Meeting
  capacity comes from the spots, so adding a loose chair alone does not
  increase it. Turn on the seat guide in **View** to check all the spots.
  Deleting a boundary removes its named spots and keeps physical objects.

### Connect floors

Select **Manage floors → Links**. Pick the source, destination and link type,
then choose **Place on plan**. For a return trip, select four tiles in order.

1. Place an entrance on the first floor.
2. Choose a landing on the destination floor.
3. Place a separate return entrance on that floor.
4. Choose the return landing on the first floor.

Click or tap, or focus the plan and use the arrow keys and Enter. An amber
marker shows an earlier choice on this floor. Use **Back** to revise a
choice and **Cancel** or Escape to discard the unfinished route. Keep
entrances away from arrival markers, landings, seats and named spots.
Stepping on an entrance ends a walk on that floor, so leave a way around it.

Both directions form one undo step. For a one-way link, clear **Include a
return trip**. A complete office needs a path back to its entrance from
each floor. **Links** lists both incoming and outgoing routes. Select the
specific entrance to move or delete. To change a landing, replace that
direction. The editor never assumes which other route is its reverse.

### Add desks and seats

Choose **Add → Desks**. Select a team, one of the six seat
positions and the desk count. For a row, choose **Across** or **Down** and
the number of clear tiles between workstations. The preview shows the whole
footprint including the chairs.

Use **Choose on plan** to place the left tile of the first desk. Point,
tap, or move with the arrow keys and press Enter. Drag to pan. **Back**
reopens the same settings and Escape cancels. Alternatively choose
**Use coordinates** and enter the zero-based X and Y of the first desk.
Red outlines flag a conflict. The editor checks the path to each seat,
standing spot, room and floor link after the entire row is in place.

Select a desk or its chair. **Edit desk** changes the team or seat position.
**Copy desks** starts a new row with that desk's settings and keeps the
original. One undo removes the new row. The inspector counts usable seats
on this floor without consulting live occupancy.

### Furnish a floor

Choose **Add → Furniture**. Search for a name, pick a category or use the arrow keys
in the catalog. On narrow screens, **Change item** returns to the list.
The sample shows the footprint and whether people can walk on the item.
A loose chair leaves the tile walkable. It creates no desk assignment or
meeting spot. Use the floor link tool for an elevator so it has a destination.

- Set the size on supported pieces. **Rotate** swaps width and height where
  the art supports the other direction. Choose **Quantity** to lay out a
  row across or down with a gap measured in clear tiles between copies.
  The displayed total includes those gaps. The editor leaves existing
  objects in the gaps alone.
- **Choose on plan** shows the row before placement. Pick the top left of the
  first piece by tapping, clicking or using arrows and Enter. **Back** keeps
  your settings. Escape cancels. **Use coordinates** accepts exact positions.
  Undo removes the whole row. After placement, each copy is independent.
- A rug or mat can fit under furniture. A coffee machine can stand on a
  counter. A board can sit on a wall. To connect a whiteboard to a department,
  put its upper left tile inside that department's area. A new game table
  places the object only. Play depends on runtime station support.
- Choose an independent object and use **Copy item** or **Edit item** where
  available. Resizing keeps the upper left tile fixed. Check the preview
  before replacing unusual imported dimensions with a supported size.
  Select a layer to move or remove it without removing what is underneath.

### Draw a partition or open a doorway

Choose **Walls** (the brick icon). Drag a line or tap both ends. For an
L-shaped wall, choose **Across first** or **Down first**. On the plan, use
the arrow keys and Enter for each end. **Coordinates** accepts exact tile
positions. **Pan** lets you reposition a zoomed plan without losing the
selection. Dragging previews the change until you choose **Apply**.

- **Build** uses existing wall tiles at intersections. A conflict blocks
  the whole stroke. Move the obstacle or change the route.
- **Erase** removes only wall records. Whiteboards, furniture and hidden
  obstacles stay in place and may still block passage.
- **Doorway** opens one wall tile. Both sides of the opening must be
  reachable once that tile is removed. Use **Erase** to make wider gaps.

Amber marks open tiles that cannot be reached from the green point.
A partition can enclose an empty space while drafting. It cannot block
the last route to a usable seat, named spot, floor link or room. Check
**View → Unreachable tiles** after closing a space, then cut a doorway.
**Reset** clears the selection. **Cancel** or Escape leaves without
applying the stroke. Undo reverses one entire stroke.

### Inspect and test the plan

- Select an object or choose it in the inspector. **Layers here** selects items
  sharing a tile. The inspector folds into the bottom of a narrow screen.
  If pieces with the same name start at the same tile, both lists show
  their size first. For example, `2×3 (1/2) · Rug · 2, 2` is the front
  one of two matching rugs at X 2, Y 2. The number counts pieces with
  the same name, starting coordinates and size, from front to back. It stays
  the same on every tile that rug covers and can change if you reorder the
  layers. Check **Layers here** for the full origin if a narrow selector
  cuts off the end. In browsers that match the start
  of an option as you type, type the width for these entries. Other
  choices in **Find an object** still start with the name.
- Drag an object, use **Move on map** then tap a tile, or enter exact zero-based
  coordinates and use **Apply**. The position refers to the top left. A desk
  moves with its recorded seat and matching chair. Moving a room boundary
  moves its named spots. Its walls and contents stay in place.
- **View** shows blocked or reachable tiles, room labels, a grid and spots.
  Yellow squares mark seats, white plus signs mark standing spots, blue marks floor links and
  green marks the arrival point. Explicit collision-only cells have a red marker.
- Focus the canvas and use arrow keys to move the cursor. Enter selects,
  M begins a move, Enter places, and Escape cancels. Delete removes a selection.
  Use Ctrl or Command with Z to undo, adding Shift to redo. Plus and minus
  zoom. Zero fits the floor. Use Pan or drag the background to move the view.
- **Preview** checks the whole plan and lets you walk with a private marker
  using the arrows, directional controls or a tap on the neighboring tile.
  Blue stairs and gold elevators lead to other floors. Stand next to an
  entrance to see its direction and destination. Take one more step onto it to
  cross. With the plan focused, use plus or minus to zoom and zero to fit.
  The marker stays clear of the controls as you walk. Preview checks static
  access only. Live occupants and meeting reservations are excluded.
- **Export JSON** downloads the whole draft, including unfinished links and
  unsaved changes. **Import JSON** accepts files up to 4 MiB and checks them
  before replacement. Unrecognized fields are reported so an import cannot
  silently remove them. Keep your source file until you have reviewed any edits.
- **File → Download floor picture (PNG)** saves a picture of the current working
  floor, including unsaved edits. It shows the entire floor at any zoom, with
  the floor name, tile dimensions and room names where they fit. The picture
  excludes people and editor controls. Use **Export JSON** for an editable copy.

The editor keeps local changes in memory. Preview, import and export make
no server writes. Save or export before leaving the tab or changing accounts.
Undo history
is local, capped at 80 edits and an estimated 12 MiB of changes. A successful
new edit after undo replaces the redo history.

### Compare a draft with the live office

Use **View → Compare with live** to review an imported file, an unfinished
plan or unsaved edits. **Refresh** fetches the latest office and revision
together. Closing or refreshing this view leaves your edits and Undo intact.
It cannot save, publish or move anyone.

Check the entrance and new-arrival policy first. Choose an affected floor
to see the two plans at the same scale. Orange highlights the live side
and mint highlights the draft. Floor IDs distinguish floors with identical
names. **Show in plan** takes you to that floor in the draft if it still exists.

Expand a row to read the changes. A changed seat, landing or room can appear
as one removal and one addition because individual objects have no stable
IDs. Blocked tiles are grouped into continuous ranges within a single row.
Check the layout report and walk the preview separately. The comparison
doesn't account for live occupants or reservations, and the office may have
changed since the revision shown.

## How furniture fits a floor

The game and Studio draw each item inside its authored rectangle. A vertical
sofa turns to follow its longer side. Rugs and mats stay underneath people.
A whiteboard stays above its wall and a coffee machine stays above its
counter, even when the supporting surface extends farther into the room.
Use **View → Blocked tiles** to see which cells actually prevent movement.
Shadows, upholstery and other transparent edges can leave part of a cell visible.

The renderer shares identical custom frames on a floor. Extra furniture
textures are limited to 512 pixels per side, 96 frames and 1,048,576
combined pixels per floor, including alternate light frames. That is up to
4 MiB of raw RGBA data before browser or graphics driver copies. For an
unsupported or over-budget size, the renderer draws a base covering the
rectangle and centers the standard artwork within it. The saved dimensions,
floor grid and interaction coordinates stay unchanged.

**Reduced motion** holds the base light frame and stops steam. At most 24
steam emitters run on a single floor. Studio uses still frames throughout.

## What happens when a destination is occupied

- A new arrival uses the current entry floor. Desk-first tries free seats in
  the user's department, then the spawn marker. Reception-first starts at
  the spawn marker. Both use the nearest available tile along a walkable
  path when the marker is taken. If the floor is full, the join fails with
  a retry message and creates no live player.
- Standing players and NPCs on that floor occupy their tile for arrival
  decisions. A person can walk through a corridor that another person is
  using. Walls, lifts and disconnected space cannot be used as shortcuts.
- A lift uses its destination marker. If nobody can land safely, the rider
  stays on the last confirmed tile and receives a private correction.
  A consented floor change uses the target floor's spawn marker and also
  leaves the avatar in place when it cannot land.
- Meeting and event joins use free anchors in the named area. The current
  floor takes priority for a meeting. When resolving a name on other floors
  there must be exactly one match. Social events remain floor-scoped.
  A full area cannot change participation. The meeting button waits for
  a private `meeting-seat` confirmation when the server advertises
  `confirmsMeetingSeats` in the welcome message. Calendar presence is
  independent of that button.
- Explicitly leaving a meeting releases the seat and tries the user's
  original home floor. The server tries the original tile, then a nearby
  free one, or starts from spawn if the tile no longer exists or is unsafe.
  If that floor is full or gone the person stays put. Changing the entrance
  never changes an existing person's home floor.

## Collision and destinations

- Recompute `solid[y][x]` with `deriveCollision(floor)` after editing physical
  objects. Walls, desk bodies, solid furniture and explicit `collisionOnly`
  tiles block walking. The stored grid must agree. A whiteboard may be mounted
  on a wall and a coffee machine may sit on a counter. A rug can extend under
  furniture. Removing a mounted object keeps its support.
- A desk has a 2 × 1 solid body and an adjacent, distinct walkable seat.
  Seat offsets are preserved. Each area needs reachable space. Areas used
  for arrivals need unique, reachable anchors inside their own bounds.
  Department zones may rely on desks without separate anchors.
- Each spawn, seat, anchor and lift landing must be in the same accessible
  region on its own floor. A portal needs a reachable approach. A committed
  step onto one ends the walk on that floor. Multi-hop routes are fine when
  every floor has a path from the entrance and a path back. Empty decorative
  spaces may be enclosed.
- `FloorNavigation` is tied to one immutable floor. Its nearest-tile search
  follows four-direction paths, excludes portals and returns `null` when no
  eligible destination is available. Rebuild it after changing geometry.

## Older offices

Opening or exporting a draft never repairs the plan automatically. For a
versionless document, inspect `legacyObstacles(draft)`. Review the listed
cells by floor and explicitly retain intended obstacles in `collisionOnly`
before regenerating the grid and validating again. Investigate false openings
under visible obstacles separately. The new seed moves the Lounge anchor at
(39, 21) to (39, 20) and the Reception anchor at (34, 31) to (34, 30).
Check those tiles against local edits before applying the same changes.

## Input limits

The decoder allows 24 floors, 128 tiles per side, 150,000 tiles per office
and 4,000 objects per floor including walls, anchor groups and individual
points. Compact UTF-8 JSON must fit in 4 MiB. Combined area and furniture footprints can cover up to eight times
the floor area. These are validation budgets. Rendering, concurrent users
and HTTP upload limits have separate constraints.
