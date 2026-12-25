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
  revision number happens to match. Save a separate copy to keep both.

The dialog warns when the server uses temporary storage. Export a copy
before restarting it. Temporary plans cannot migrate to a recovered
database automatically. No draft operation moves occupants or changes
the active office.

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

Use **Add room** and choose a preset. Meeting rooms, cabins and focus rooms
can all be scheduled once the layout is active. A cabin or focus room gives
people a smaller space. Anyone in the office can walk in. A team area labels
a department and leaves desk assignments alone. For events, keep the exact
destination name **Coffee Area**, **Lounge** or **Reception** on the event floor.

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

### Inspect and test the plan

- Select an object or choose it in the inspector. **Layers here** selects items
  sharing a tile. The inspector folds into the bottom of a narrow screen.
- Drag an object, use **Move on map** then tap a tile, or enter exact zero-based
  coordinates and use **Apply**. The position refers to the top left. A desk
  moves with its recorded seat and matching chair. Moving a room boundary
  moves its named spots. Its walls and contents stay in place.
- **View** shows blocked or reachable tiles, room labels, a grid and spots.
  Yellow marks seats, white marks standing spots, blue marks floor links and
  green marks the arrival point. Explicit collision-only cells have a red marker.
- Focus the canvas and use arrow keys to move the cursor. Enter selects,
  M begins a move, Enter places, and Escape cancels. Delete removes a selection.
  Use Ctrl or Command with Z to undo, adding Shift to redo. Plus and minus
  zoom. Zero fits the floor. Use Pan or drag the background to move the view.
- **Preview** checks the whole plan and lets you walk with a private marker
  using the arrows, directional controls or a tap on the neighboring tile.
  Stepping onto stairs or an elevator follows its configured destination. This checks
  static access only. Live occupants and meeting reservations are excluded.
- **Export JSON** downloads the whole draft, including unfinished links and
  unsaved changes. **Import JSON** accepts files up to 4 MiB and checks them
  before replacement. Unrecognized fields are reported so an import cannot
  silently remove them. Keep your source file until you have reviewed any edits.

The editor keeps local changes in memory. Preview, import and export make
no server writes. Save or export before leaving the tab or changing accounts.
Undo history
is local, capped at 80 edits and an estimated 12 MiB of changes. A successful
new edit after undo replaces the redo history.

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
