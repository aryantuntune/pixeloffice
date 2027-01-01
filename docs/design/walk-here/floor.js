// Fixed illustrations for the design study. Each plate is drawn once.
function drawPlate(canvas, example) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const ink = "#24332e", dark = "#39473d", brass = "#f4c571";
  const paper = "#fff8df", pine = "#25634c", timber = "#754a34";
  const fill = (x, y, w, h, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, h);
  };

  function plant(x, y) {
    fill(x - 9, y + 8, 18, 5, "#b38c62");
    fill(x - 7, y, 14, 11, timber);
    fill(x - 5, y, 10, 9, "#c77f46");
    fill(x - 8, y - 2, 16, 4, brass);
    fill(x - 2, y - 17, 4, 17, dark);
    fill(x - 10, y - 13, 8, 8, pine);
    fill(x + 2, y - 10, 8, 7, pine);
    fill(x - 4, y - 21, 8, 10, "#568654");
    fill(x - 11, y - 16, 7, 6, "#8baa5f");
    fill(x + 5, y - 13, 6, 5, "#a3bf6f");
    fill(x - 2, y - 22, 4, 6, "#c2d675");
  }

  function shelf(x, y) {
    fill(x, y, 58, 22, timber);
    fill(x + 2, y + 2, 54, 16, "#453b32");
    const books = ["#d59052", "#8fb1a3", "#edcd80", "#ac5c43", "#ebe2c1"];
    for (let i = 0; i < 10; i++) {
      const h = 10 + i % 4;
      fill(x + 4 + i * 5, y + 18 - h, 4, h, books[i % books.length]);
    }
    fill(x, y, 58, 2, "#d79d62");
  }

  function seat(x, y, w, color, cushion) {
    fill(x, y + 4, w, 28, "#8b7651");
    fill(x, y, w, 29, ink);
    fill(x + 3, y + 3, w - 6, 22, color);
    fill(x + 5, y + 10, w - 10, 12, cushion);
    fill(x + 5, y + 10, w - 10, 2, paper);
    fill(x + 4, y + 27, 5, 4, dark);
    fill(x + w - 9, y + 27, 5, 4, dark);
    if (w > 48) fill(x + w / 2 - 1, y + 10, 2, 12, color);
  }

  function desk(x, y) {
    fill(x, y + 6, 94, 30, "#a87e56");
    fill(x, y, 94, 28, timber);
    fill(x + 2, y + 2, 90, 21, "#cb9460");
    fill(x + 2, y + 2, 90, 2, "#ebc188");
    fill(x + 13, y - 8, 32, 19, ink);
    fill(x + 15, y - 6, 28, 14, "#3b6762");
    fill(x + 19, y - 3, 13, 2, "#d2ddae");
    fill(x + 19, y + 1, 9, 2, "#8fc3a9");
    fill(x + 27, y + 11, 4, 3, ink);
    fill(x + 21, y + 16, 20, 4, dark);
    fill(x + 56, y + 8, 16, 12, paper);
    fill(x + 59, y + 11, 10, 1, "#b28d68");
    fill(x + 59, y + 14, 7, 1, "#b28d68");
    seat(x + 4, y + 38, 24, "#795644", "#b47955");
  }

  function wall(x, y, w, h) {
    fill(x, y + 3, w, h, "#8c765c");
    fill(x, y, w, h, dark);
    fill(x + 2, y + 2, w - 4, h - 5, "#9fafa0");
    fill(x + 2, y + 2, w - 4, 3, "#c5d1bd");
    fill(x + 2, y + h - 6, w - 4, 3, "#6f8979");
  }

  // The warm boards continue through the opening in the partition.
  for (let y = 0; y < 240; y += 12) {
    fill(0, y, 384, 12, y % 24 ? "#e1b77f" : "#e7be89");
    fill(0, y, 384, 1, "#bb956a");
    for (let x = y % 24; x < 384; x += 48) {
      fill(x, y, 1, 12, "#c49b6f");
      fill(x + 7, y + 5, 12, 1, "#d2a672");
      fill(x + 26, y + 9, 8, 1, "#edc894");
    }
  }
  wall(0, 0, 384, 24);
  for (let x = 14; x < 364; x += 36) {
    fill(x, 4, 33, 13, "#74a7a0");
    fill(x + 1, 4, 31, 3, "#b3dec5");
    fill(x + 6, 8, 7, 8, "#d6e1b5");
    fill(x + 21, 7, 4, 7, "#abcfb6");
    fill(x + 32, 4, 2, 14, dark);
  }
  wall(0, 24, 11, 216);
  wall(373, 24, 11, 216);
  wall(0, 228, 384, 12);
  wall(164, 24, 14, 82);
  wall(164, 162, 14, 66);
  fill(164, 105, 14, 4, timber);
  fill(164, 161, 14, 4, timber);
  fill(163, 109, 16, 1, paper);
  fill(163, 159, 16, 1, paper);

  const reading = example === "floor";
  const revised = example === "retired";
  if (reading) {
    shelf(37, 43);
    shelf(98, 43);
    plant(43, 99);
  } else {
    desk(32, 48);
    plant(142, 72);
  }
  // A separate counter leaves a clear aisle between the two fixtures.
  fill(31, 197, 99, 24, timber);
  fill(34, 200, 93, 15, "#b57d4c");
  fill(34, 200, 93, 2, brass);
  fill(41, 182, 25, 24, dark);
  fill(44, 185, 19, 5, "#99b6a0");
  fill(46, 192, 13, 11, ink);
  fill(49, 197, 7, 6, paper);
  fill(81, 202, 8, 9, paper);
  fill(90, 204, 3, 4, paper);
  fill(83, 203, 4, 3, timber);
  plant(143, 209);

  const rugX = revised ? 211 : 241;
  const rugY = revised ? 83 : 72;
  fill(rugX, rugY, 102, 94, "#417367");
  fill(rugX + 3, rugY + 3, 96, 88, "#b5c49b");
  fill(rugX + 6, rugY + 6, 90, 82, "#699684");
  for (let i = 0; i < 11; i++) {
    fill(rugX + 9 + i * 8, rugY + 9, 3, 3, paper);
    fill(rugX + 9 + i * 8, rugY + 82, 3, 3, paper);
  }
  if (reading) {
    shelf(207, 38);
    shelf(268, 38);
    seat(243, 81, 26, "#764c3b", "#c58d63");
    seat(318, 81, 26, "#764c3b", "#c58d63");
  } else {
    seat(rugX + 7, 43, 88, "#28544c", "#5e9471");
    seat(rugX + 15, rugY + 67, 30, "#28544c", "#7aaa83");
    seat(rugX + 57, rugY + 67, 30, "#28544c", "#7aaa83");
  }
  fill(rugX + 30, rugY + 32, 42, 24, timber);
  fill(rugX + 32, rugY + 34, 38, 17, "#d69a5a");
  fill(rugX + 32, rugY + 34, 38, 2, brass);
  fill(rugX + 38, rugY + 37, 8, 8, paper);
  fill(rugX + 53, rugY + 37, 12, 8, "#426464");
  plant(352, 54);
  shelf(288, 196);
  plant(207, 207);

  if (example === "places") {
    ctx.lineWidth = 3;
    ctx.strokeStyle = paper;
    ctx.strokeRect(185, 32, 178, 191);
    ctx.setLineDash([9, 4]);
    ctx.strokeStyle = pine;
    ctx.strokeRect(185, 32, 178, 191);
    ctx.setLineDash([]);
  }

  // These authored marks are part of the plate, never computed from the room.
  function path(points) {
    ctx.beginPath();
    for (const [x, y] of points) ctx.lineTo(x, y);
    ctx.strokeStyle = ink;
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.strokeStyle = paper;
    ctx.lineWidth = 3;
    ctx.setLineDash([6, 5]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function pin(x, y, chosen) {
    fill(x - 3, y - 4, 6, 5, ink);
    fill(x - 6, y - 9, 12, 6, ink);
    fill(x - 10, y - 22, 20, 15, ink);
    fill(x - 7, y - 25, 14, 3, ink);
    fill(x - 8, y - 20, 16, 11, chosen ? pine : brass);
    fill(x - 5, y - 23, 10, 3, chosen ? pine : brass);
    fill(x - 4, y - 9, 8, 3, chosen ? pine : brass);
    if (chosen) {
      fill(x - 5, y - 16, 3, 3, paper);
      fill(x - 2, y - 13, 3, 3, paper);
      fill(x + 1, y - 16, 3, 3, paper);
      fill(x + 4, y - 19, 3, 3, paper);
    } else {
      fill(x - 3, y - 18, 6, 6, ink);
    }
  }

  if (example === "route" || example === "confirm") {
    path([[75, 136], [194, 136], [194, 111], [221, 111]]);
    pin(221, 111, example === "confirm");
  } else if (example === "door") {
    path([[75, 136], [148, 136]]);
    pin(148, 136, false);
  } else if (example === "change") {
    path([[75, 136], [99, 136], [99, 173]]);
    pin(99, 173, false);
  } else if (example === "blocked") {
    fill(92, 42, 24, 24, paper);
    fill(94, 44, 20, 20, "#9a3527");
    for (let i = 0; i < 5; i++) {
      fill(97 + 3 * i, 47 + 3 * i, 3, 3, paper);
      fill(109 - 3 * i, 47 + 3 * i, 3, 3, paper);
    }
  }

  // A single stationary avatar, with a dark outline and a pale base.
  fill(60, 139, 30, 4, "#ac8556");
  fill(63, 136, 24, 4, paper);
  fill(65, 107, 20, 17, ink);
  fill(63, 110, 24, 10, ink);
  fill(67, 114, 16, 9, "#f0be83");
  fill(68, 106, 15, 7, "#613e36");
  fill(66, 110, 6, 5, "#613e36");
  fill(70, 116, 2, 3, ink);
  fill(78, 116, 2, 3, ink);
  fill(67, 123, 16, 12, ink);
  fill(69, 124, 12, 7, "#b24532");
  fill(70, 124, 3, 2, brass);
  fill(66, 134, 7, 4, dark);
  fill(77, 134, 7, 4, dark);
}

for (const canvas of document.querySelectorAll("article canvas")) {
  drawPlate(canvas, canvas.closest("article").id);
}
