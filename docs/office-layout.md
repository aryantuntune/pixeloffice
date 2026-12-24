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
These fields apply when joining the office. The legacy Save action can still
change a live office. Check layout validates locally. Versioned publication
and the new Studio controls are separate changes.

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
points. Combined area and furniture footprints can cover up to eight times
the floor area. These are validation budgets. Rendering, concurrent users
and HTTP upload limits have separate constraints.
