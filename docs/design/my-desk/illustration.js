// Original artwork on a 480 × 320 pixel grid. Each placement is anchored to
// the same drawing plane, with room for an object on each side of the display.
const deskArt = (() => {
  const displays = globalThis.pixelOfficeDesk.displays;
  const palettes = {
    Morning: {
      sky: ["#68b4c8", "#cce4c8", "#ffe29a"], sun: "#fff6c5", cloud: "#fff3ce",
      ranges: ["#abbb9a", "#799f8e", "#4a8075"], water: "#7cb6ae",
      wall: "#efd19e", shade: "#d5a379", wood: ["#b77447", "#d59859", "#eaae66", "#ffd38a"],
      trim: ["#643c33", "#9a5c39", "#cf8a4d", "#ffd88d"], leaf: ["#22483f", "#396747", "#78a043", "#bed361"],
    },
    Rain: {
      sky: ["#445f80", "#7196af", "#c7d3ce"], sun: "#e6dfc0", cloud: "#b9cbd2",
      ranges: ["#8595a5", "#586f87", "#365269"], water: "#608a9d",
      wall: "#acb7ad", shade: "#82988f", wood: ["#845848", "#b07654", "#c78b5f", "#ebaf77"],
      trim: ["#3a3638", "#6b5047", "#9b6c4d", "#d0a26c"], leaf: ["#172f36", "#2c544d", "#517b64", "#93ad70"],
    },
    Dusk: {
      sky: ["#413863", "#ae587d", "#ffae65"], sun: "#ffdd8b", cloud: "#f99c83",
      ranges: ["#ad6976", "#714e69", "#453955"], water: "#925574",
      wall: "#b67058", shade: "#884854", wood: ["#72403a", "#9d5541", "#be6c43", "#f69754"],
      trim: ["#33253a", "#673845", "#a3553b", "#ffac66"], leaf: ["#1a2336", "#263949", "#465856", "#938453"],
    },
  };

  // Rasterize at native resolution. No antialiasing or subpixel drift.
  function inks(canvas) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Canvas unavailable");
    const round = Math.round;
    function rect(x, y, w, h, c) {
      ctx.fillStyle = c;
      ctx.fillRect(round(x), round(y), round(w), round(h));
    }
    function oval(x, y, w, h, c) {
      for (let i = -h; i <= h; i++) {
        // Measure at pixel centers. A single-pixel tip looks like a stray
        // spike along the rim of a shallow saucer or the foot of a lamp.
        const a = round(w * Math.sqrt(1 - (i / (h + .5)) ** 2));
        rect(x - a, y + i, 2 * a + 1, 1, c);
      }
    }
    function line(x, y, u, v, c, weight = 1) {
      const n = Math.ceil(Math.max(1, Math.abs(u - x), Math.abs(v - y)));
      for (let i = 0; i <= n; i++) rect(x + i * (u - x) / n, y + i * (v - y) / n, weight, weight, c);
    }
    // Horizontal edges of surfaces recede toward the far edge of the desk.
    function plane(x, y, w, h, slope, c) {
      for (let i = 0; i < h; i++) {
        const a = round(i * slope / h);
        rect(x - a, y + i, w + a * 2, 1, c);
      }
    }
    function bevel(x, y, w, h, c, size = 2) {
      rect(x + size, y, w - 2 * size, h, c);
      rect(x, y + size, w, h - 2 * size, c);
    }
    function wash(x, y, w, h, colors) {
      const g = ctx.createLinearGradient(0, y, 0, y + h);
      colors.forEach((color, i) => g.addColorStop(i / (colors.length - 1), color));
      rect(x, y, w, h, g);
    }
    // Start every illustration with the same wood grain and foliage.
    let sample = 137;
    function vary(n) {
      sample = (sample * 16807) % 2147483647;
      return Math.floor(sample / 2147483647 * n);
    }
    return { ctx, rect, oval, line, plane, bevel, wash, vary };
  }

  function view(p, light) {
    const { rect, oval, line, plane, vary, wash } = p;
    const t = palettes[light], wet = light === "Rain", late = light === "Dusk";
    const sun = late ? 118 : 83;
    wash(0, 0, 318, 114, t.sky);
    if (late) {
      for (let i = 0; i < 54; i++) rect(vary(310), vary(52), 1, 1, "#ffe7c491");
    }
    if (!wet) {
      oval(sun, late ? 73 : 45, 29, 29, "#ffdc791c");
      oval(sun, late ? 73 : 45, 21, 21, "#ffcd8338");
      oval(sun, late ? 73 : 45, 16, 16, t.sun);
    }
    for (const [x, y] of [[34, 39], [132, 29], [250, 9], [82, 57], [242, 58]]) {
      for (let i = 0; i < 7; i++) {
        const dx = 9 * i;
        oval(x + dx, y, 12 + vary(7), 3 + vary(5), t.cloud);
      }
      rect(x - 22, y + 2, 97, 7, wet ? "#6b84a5ac" : "#ffffff41");
      rect(x - 32, y + 12, 46, 1, t.cloud);
    }
    for (const [x, y] of [[102, 18], [111, 14], [117, 20]]) {
      line(x, y, x + 3, y + 2, t.ranges[2]);
      line(x + 3, y + 2, x + 6, y, t.ranges[2]);
    }
    for (const [k, color] of t.ranges.entries()) {
      for (let x = 0; x < 318; x += 2) {
        const height = Math.abs(Math.cos(x / 43 + k * .8)) * (23 - k * 2) + 4 * Math.sin(x / 9);
        const top = Math.round(91 + k * 13 - height - vary(3));
        rect(x, top, 2, 127 - top, color);
        if (k === 2) rect(x, top - vary(6), 1, 7, color);
      }
    }
    rect(0, 125, 318, 42, t.water);
    for (let i = 0; i < 105; i++) {
      const x = vary(309);
      rect(x, 125 + vary(37), 2 + vary(10), 1, Math.abs(sun - x) < 27 ? t.sun : "#fffae258");
    }
    // A hillside village with terracotta roofs and chimney pots.
    for (let i = 0; i < 20; i++) {
      const x = 4 + i * 16, y = 109 + vary(15), w = 9 + vary(10), h = 6 + vary(8);
      if (x > 61 && x < 112) continue;
      rect(x, y - h, w, h, late ? "#57425c" : wet ? "#9fa7a8" : "#f7d498");
      rect(x + w - 4, y - h, 4, h, "#51344966");
      rect(x + 2, y - h - 6, 2, 5, t.trim[1]);
      plane(x + 1, y - h - 4, w - 2, 5, 3, late ? "#432e50" : "#a6513c");
      rect(x, y - h + 1, w, 1, "#643c3966");
      for (let j = 2; j < w - 3; j += 5) rect(x + j, y - h + 3, 2, 3, late ? "#ffda8a" : t.trim[0]);
    }
    if (wet) {
      for (let i = 0; i < 250; i++) {
        const x = vary(313), y = vary(160);
        line(x, y, x - 1, y + vary(6), "#ccdfff79");
      }
    }
    for (const [x, y] of [[0, 85], [311, 98], [6, 129], [146, 164], [272, 156], [48, 165]]) {
      for (let i = 0; i < 87; i++) {
        const u = x + vary(76) - 38, v = y + vary(58) - 24;
        oval(u, v, 3 + vary(9), 3 + vary(7), t.leaf[vary(2)]);
        rect(u - 4, v - 5, 7, 3, t.leaf[2]);
        rect(u - 3, v - 6, 4, 1, t.leaf[3]);
      }
    }
  }

  function room(p, desk) {
    const { rect, line, wash, vary } = p;
    const t = palettes[desk.light], [dark, mid, rim, light] = t.trim;
    rect(0, 0, 480, 320, t.wall);
    wash(291, 0, 189, 183, [t.wall, t.shade]);
    for (let x = 327; x < 480; x += 30) {
      rect(x, 0, 1, 149, "#602d3028");
      rect(x + 1, 0, 1, 149, "#ffddaa32");
    }
    p.ctx.save();
    p.ctx.beginPath();
    p.ctx.rect(0, 0, 318, 163);
    p.ctx.clip();
    view(p, desk.light);
    p.ctx.restore();
    for (const [x, w] of [[0, 11], [26, 5], [150, 9], [287, 6], [309, 13]]) {
      rect(x, 0, w, 169, dark);
      rect(x + 1, 0, w - 2, 169, mid);
      rect(x + 1, 0, 2, 169, rim);
      rect(x + w - 1, 0, 1, 169, light);
    }
    rect(9, 154, 300, 3, dark);
    rect(0, 157, 322, 5, rim);
    rect(0, 162, 330, 12, dark);
    rect(0, 162, 328, 5, light);
    rect(0, 167, 329, 4, mid);
    rect(0, 174, 327, 4, "#4a25345a");
    rect(0, 178, 480, 10, mid);
    rect(0, 181, 480, 3, dark);
    // Oblique light falls across the panelling.
    if (desk.light !== "Rain") {
      for (let y = 0; y < 179; y++) {
        rect(322, y, Math.min(158, 12 + y * .77), 1, "#ffd68029");
        rect(340 + y * .73, y, 7, 1, "#70402c23");
      }
    }
    for (let i = 0; i < 360; i++) rect(326 + vary(154), vary(176), 1, 1, "#7241341a");
    // A trailing vine around the top corner of the window.
    for (let x = -5; x < 51; x += 12) {
      const n = vary(6) + 3;
      for (let j = 0; j < n; j++) {
        const y = j * 7, u = x + Math.round(3 * Math.sin(j + x)), d = j % 2 ? 1 : -1;
        line(u, y, u + d * 2, y + 8, t.leaf[0], 2);
        p.oval(u + d * 3, y + 4, 5, 3, t.leaf[1]);
        rect(u + d * 4 - 2, y + 1, 5, 2, t.leaf[2]);
        rect(u + d * 5 - 1, y + 1, 3, 1, t.leaf[3]);
      }
    }
  }

  function picture(p, frame, t) {
    if (frame === "empty") return;
    const { rect, line, plane, bevel, oval, wash } = p;
    const [dark, mid, rim, light] = t.trim;
    line(368, 29, 393, 11, dark);
    line(393, 11, 418, 29, dark);
    bevel(391, 9, 5, 5, dark, 1);
    rect(392, 10, 2, 1, light);
    bevel(355, 29, 86, 75, "#39193140");
    bevel(350, 24, 86, 75, dark);
    rect(352, 25, 82, 71, mid);
    rect(352, 25, 82, 2, light);
    rect(352, 27, 2, 68, rim);
    rect(356, 30, 74, 63, dark);
    rect(357, 32, 72, 60, "#fce8c2");
    rect(363, 37, 60, 50, dark);
    if (frame === "hills") {
      wash(364, 38, 58, 48, ["#80bbc4", "#fff4be"]);
      oval(401, 54, 8, 8, "#fff4b7");
      rect(364, 52, 19, 2, "#ffffd7");
      rect(379, 50, 11, 2, "#ffffd7");
      for (let x = 0; x < 58; x++) {
        const top = 64 - Math.round(10 * Math.cos((x - 12) / 12));
        rect(364 + x, top, 1, 86 - top, "#739580");
        const hill = 61 + Math.round(14 * Math.sin((x + 7) / 18));
        rect(364 + x, hill, 1, 86 - hill, "#b0bc54");
      }
      for (let x = 364; x < 422; x++) {
        rect(x, 86, 1, -Math.round((422 - x) * .27), "#2f6253");
      }
      for (const x of [371, 378, 382]) {
        plane(x, x === 371 ? 57 : 66, 2, 14, 3, "#214e47");
        rect(x, 69, 2, 9, "#214e47");
      }
    } else if (frame === "beacon") {
      wash(364, 38, 58, 48, ["#4a8193", "#ffd78e"]);
      oval(377, 60, 9, 9, "#f9bd68");
      rect(364, 68, 58, 18, "#347886");
      for (let y = 68; y < 85; y += 4) rect(370 + y % 7, y, 11, 1, "#ffce78");
      plane(399, 66, 5, 20, 17, "#233f4b");
      plane(399, 52, 5, 19, 2, "#fff1bd");
      rect(398, 58, 7, 4, "#ae4c31");
      rect(397, 51, 9, 2, "#323542");
      rect(399, 48, 5, 3, "#ffe787");
      plane(400, 44, 3, 4, 3, "#a64635");
    } else {
      wash(364, 38, 58, 48, ["#2b3059", "#cf7491"]);
      oval(384, 55, 10, 10, "#ffdc92");
      oval(388, 52, 9, 9, "#564372");
      for (const x of [369, 377, 394, 399, 408, 414]) rect(x, 43 + (x * 7 % 19), 1, 1, "#ffeeb1");
      for (let x = 364; x < 422; x += 6) {
        const top = 66 + (x % 13);
        rect(x, top, Math.min(7, 422 - x), 86 - top, "#2c2944");
        rect(x + 2, top + 3, 1, 2, "#ffb160");
      }
    }
    rect(364, 38, 58, 2, "#35193738");
  }

  function table(p, desk) {
    const { rect, oval, plane, vary, wash } = p;
    const t = palettes[desk.light], [low, mid, high, shine] = t.wood;
    wash(0, 184, 480, 117, [high, mid, high]);
    for (let i = 0; i < 340; i++) {
      const x = vary(479), y = 185 + vary(114);
      rect(x, y, 3 + vary(46), 1, i % 2 ? "#81382224" : "#fff4b126");
    }
    for (const x of [34, 153, 282, 376]) {
      const y = 189 + vary(92);
      oval(x, y, 26, 3, "#6a312317");
      oval(x - 2, y, 21, 2, high);
      oval(x, y, 13, 1, low);
    }
    for (const y of [203, 227, 256, 290]) {
      rect(0, y, 480, 1, low);
      rect(0, y + 1, 480, 1, "#fff1b04a");
    }
    rect(0, 184, 480, 2, shine);
    if (desk.light !== "Rain") {
      for (let i = 0; i < 116; i++) {
        for (const x of [-53, 88, 229]) rect(x + i * .71, 184 + i, 122, 1, "#ffdd762a");
      }
    }
    rect(0, 300, 480, 3, shine);
    rect(0, 303, 480, 17, t.trim[0]);
    rect(0, 304, 480, 9, low);
    rect(0, 307, 480, 2, mid);
    rect(0, 314, 480, 1, t.trim[2]);
    if (!desk.screens.length) return;
    // Felt with a stitched border.
    p.ctx.save();
    if (desk.screens.length > 1 && desk.screens.includes("Laptop")) p.ctx.translate(0, 10);
    plane(138, 212, 204, 71, 15, "#59363151");
    plane(138, 208, 204, 72, 15, "#293339");
    plane(138, 207, 204, 70, 15, "#536e5f");
    plane(140, 208, 200, 68, 14, "#355851");
    for (let i = 0; i < 220; i++) rect(140 + vary(199), 212 + vary(61), 2, 1, "#cdfcbb18");
    for (let x = 130; x < 349; x += 5) rect(x, 273, 3, 1, "#acc4a256");
    p.ctx.restore();
  }

  function keyboard(p, x, y, compact) {
    const { plane, rect, line } = p;
    const w = 126, rows = compact ? 4 : 5, h = rows * 6;
    plane(x, y + 3, w, h + 2, 7, "#263438");
    plane(x, y, w, h + 2, 7, "#ba9d7a");
    plane(x + 1, y, w - 2, h, 7, "#f6dfac");
    for (let row = 0; row < rows; row++) {
      const u = x + 3 - row, v = y + 2 + row * 6;
      const gap = 8 + row * .16;
      const keys = row === rows - 1 ? [1, 1, 1, 8, 1, 1, 1, 1] : Array(15).fill(1);
      let col = 0;
      for (const span of keys) {
        const start = Math.round(u + col * gap), end = Math.round(u + (col + span) * gap);
        const color = row === 0 && col === 0 ? "#da7044" :
          span > 1 || col === 14 || col === 0 ? "#74a195" : "#fff0ce";
        rect(start, v, end - start - 1, 5, "#856952");
        rect(start, v, end - start - 1, 3, color);
        line(start, v, end - 2, v, "#ffffff50");
        col += span;
      }
    }
  }

  function laptopBase(p, panel) {
    // Rasterize the keys once at full size, then fit the complete base
    // into its reserved span. Scaling the finished pixels keeps the edges sharp.
    const base = document.createElement("canvas");
    base.width = 180;
    base.height = 69;
    const keys = inks(base);
    const { plane, rect, ctx } = keys;
    ctx.translate(-150, -198);
    plane(165, 199, 150, 68, 15, "#112737a1");
    plane(165, 198, 150, 65, 15, "#252632");
    plane(165, 198, 150, 63, 12, "#b39877");
    plane(166, 198, 148, 60, 12, "#e2caa0");
    rect(172, 200, 136, 2, "#fff0d4");
    keyboard(keys, 177, 204, true);
    plane(216, 238, 48, 16, 1, "#ad8e70");
    plane(217, 239, 46, 14, 1, "#ecd5b4");
    rect(226, 258, 28, 2, "#76584b");
    p.ctx.imageSmoothingEnabled = false;
    p.ctx.drawImage(base, panel.x - panel.pad, panel.bottom - 1, panel.span, panel.baseHeight);
  }

  function stand(p, panel) {
    const { rect, oval, bevel, wash, plane } = p;
    const ink = "#252632", metal = "#e2caa0";
    const center = panel.x + Math.floor(panel.width / 2);
    const half = Math.min(31, Math.round(panel.width * .29));
    const foot = center - half;
    const stem = Math.min(16, Math.round(panel.width * .1));
    const edge = center - stem;
    const top = panel.bottom - 9;
    oval(center, 210, Math.min(56, Math.floor(panel.width / 2) - 2), 9, "#3923286b");
    plane(foot, 193, half * 2, 20, 6, ink);
    plane(foot, 192, half * 2, 17, 6, "#977c62");
    plane(foot + 1, 192, half * 2 - 2, 15, 6, metal);
    rect(foot - 4, 206, half * 2 + 8, 1, "#fff0ce");
    oval(center, 198, stem + 4, 4, "#725d59");
    bevel(edge, top, stem * 2, 200 - top, ink);
    rect(edge + 2, top + 2, stem * 2 - 4, 196 - top, "#92795e");
    wash(edge + 3, top + 3, stem * 2 - 8, 195 - top, ["#806757", metal]);
    rect(edge + 3, 188, 2, 10, "#f9e7b8");
    rect(edge, panel.bottom, stem * 2, 5, "#251b2757");
  }

  function display(p, panel) {
    const { rect, bevel, wash } = p;
    const { x, y, width, height, type, bottom } = panel;
    const ink = "#252632", metal = "#e2caa0";
    const laptop = type === "Laptop";
    if (laptop) laptopBase(p, panel);
    else stand(p, panel);

    // Blank glass, with a pale reflection of the window.
    const border = width >= 98 ? 5 : 3;
    const lip = laptop ? 1 : width >= 98 ? 7 : 5;
    const glass = height - border * 2 - lip;
    bevel(x, y, width, height, ink, border - 1);
    bevel(x + 2, y + 2, width - 4, height - 5, "#635a55", border - 2);
    rect(x + border, y + 1, width - border * 2, 1, "#9d9472");
    rect(x + border - 1, y + border - 1, width - border * 2 + 2, glass + 2, "#121928");
    wash(x + border, y + border, width - border * 2, glass, ["#26323d", "#40555b", "#253943"]);
    for (let i = 0; i < glass; i++) {
      const edge = width * .54 - i * .49;
      if (edge > 0) rect(x + border, y + border + i, edge, 1, "#a6e8cd0f");
      if (edge > -5) rect(x + border * 2 + edge, y + border + i, 4, 1, "#c3f2dc10");
    }
    if (!laptop) {
      const strip = bottom - lip - 3;
      rect(x + 2, strip, width - 4, lip, metal);
      rect(x + 2, strip, width - 4, 1, "#fff1c9");
      rect(x + 3, bottom - 4, width - 6, 2, "#997458");
      rect(x + width - 18, bottom - 7, 7, 2, ink);
      rect(x + width - 17, bottom - 7, 5, 1, "#cf9761");
    }
  }

  function peripherals(p, lower) {
    const { rect, oval, bevel, ctx } = p;
    ctx.save();
    if (lower) ctx.translate(0, 19);
    keyboard(p, 160, 230, false);
    oval(318, 249, 15, 17, "#18293691");
    bevel(305, 229, 23, 33, "#252632", 5);
    bevel(306, 228, 20, 30, "#bc9673", 5);
    bevel(306, 228, 19, 26, "#ffe6b7", 5);
    rect(315, 228, 1, 12, "#a78c6d");
    rect(308, 239, 15, 1, "#bf9b74");
    bevel(314, 231, 4, 6, "#4a4541", 1);
    ctx.restore();
  }

  function fern(p, x, t) {
    const { rect, plane, oval, line } = p;
    const [dark, mid, bright, tip] = t.leaf;
    // A terracotta pot with a glazed band, soil and rim.
    plane(x - 25, 178, 51, 38, -6, "#542f2a");
    plane(x - 23, 180, 47, 34, -6, "#ae5238");
    plane(x - 21, 180, 34, 33, -5, "#da7643");
    plane(x - 17, 181, 8, 29, -3, "#f79f55");
    oval(x, 214, 19, 4, "#632e26");
    oval(x, 212, 18, 4, "#bf5b38");
    rect(x - 21, 197, 43, 2, "#ffbb60");
    rect(x - 20, 200, 41, 1, "#fba458");
    rect(x - 25, 179, 51, 10, "#703930");
    rect(x - 27, 175, 55, 11, "#733934");
    rect(x - 25, 176, 51, 8, "#db7040");
    oval(x, 175, 27, 5, "#ffb364");
    oval(x, 175, 23, 4, "#58342a");
    // Individual arching fronds with alternating leaflets and a central vein.
    const fronds = [[-48, -35], [36, -49], [-11, -63], [7, -50], [51, -20], [-28, -45],
      [-53, -10], [25, -29], [-34, 11], [14, -46], [39, 6], [-12, -31]];
    for (const [i, [dx, dy]] of fronds.entries()) {
      let u = x, v = 175;
      const color = [mid, dark, bright, mid][i % 4];
      for (let j = 1; j <= 14; j++) {
        const k = j / 14, a = x + dx * k, b = 175 + dy * k - 16 * k * (1 - k) * 4;
        line(u, v, a, b, dark, 2);
        line(u, v, a, b, i % 3 ? bright : mid);
        if (j > 3) {
          const side = j % 2 ? 1 : -1, reach = j < 11 ? 8 : 15 - j;
          const ex = a - side * reach * (b - v) / 4 + (a - u), ey = b + side * reach * (a - u) / 4 + (b - v);
          line(a, b, ex, ey, color, 4);
          line(a, b, ex, ey - 1, i % 3 === 2 ? tip : bright, 2);
        }
        u = a;
        v = b;
      }
    }
  }

  function lamp(p, x, dir) {
    const { rect, bevel, plane, oval, line } = p;
    const dark = "#263434", brass = "#bb753f", gold = "#ffc575";
    const joint = x - dir * 24, head = x + dir * 19;
    oval(x + dir * 12, 215, 48, 10, "#fff4af46");
    for (let i = 0; i < 68; i++) {
      const spread = Math.round(i * .23);
      rect(head - 17 - spread, 152 + i, 34 + spread * 2, 1, "#ffe9942c");
    }
    oval(x, 214, 25, 6, dark);
    oval(x, 211, 25, 5, brass);
    oval(x, 210, 24, 4, "#3d655a");
    oval(x - 4, 209, 15, 2, "#548370");
    for (const [a, b, c, d] of [[x, 207, joint, 158], [joint, 158, head, 119]]) {
      line(a - 4, b - 3, c - 4, d - 3, dark, 8);
      line(a - 2, b - 2, c - 2, d - 2, brass, 4);
      line(a - 2, b - 2, c - 2, d - 2, gold, 2);
    }
    for (const [a, b] of [[x, 207], [joint, 158], [head, 119]]) {
      oval(a, b, 7, 7, dark);
      oval(a, b, 5, 5, brass);
      rect(a - 2, b - 2, 4, 4, gold);
      rect(a - 2, b, 4, 1, "#753c27");
    }
    bevel(head - 9, 122, 18, 11, dark);
    rect(head - 7, 124, 14, 6, brass);
    plane(head - 10, 129, 21, 22, 16, dark);
    plane(head - 9, 130, 19, 20, 14, "#23554b");
    plane(head - 9, 130, 10, 20, 8, "#35745a");
    line(head - 7, 132, head - 17, 146, "#95ab71", 2);
    oval(head, 151, 26, 5, dark);
    oval(head, 151, 24, 4, gold);
    oval(head, 153, 10, 7, "#ffec9a");
    oval(head, 153, 6, 6, "#fff8c5");
  }

  function clock(p, x) {
    const { rect, bevel, line, oval } = p;
    const face = 170, c = "#443031";
    for (const d of [-1, 1]) {
      line(x + 16 * d, 190, x + 21 * d, 214, c, 5);
      line(x, face, x + d * 20, 140, c, 4);
      oval(x + d * 21, 141, 15, 10, c);
      oval(x + d * 21, 140, 13, 8, "#ce6443");
    }
    bevel(x - 4, 126, 9, 13, c);
    bevel(x - 8, 125, 17, 6, "#bd783a");
    rect(x - 5, 125, 12, 2, "#ffca72");
    oval(x + 2, face + 1, 39, 39, c);
    oval(x, face, 38, 38, "#994339");
    oval(x, face - 1, 37, 36, "#dc6a3b");
    oval(x, face, 33, 33, "#ffb755");
    oval(x, face, 32, 32, c);
    oval(x, face, 30, 30, "#ffedb8");
    for (let i = 0; i < 12; i++) {
      const a = i * Math.PI / 6;
      const u = Math.cos(a), v = Math.sin(a);
      line(x + u * 26 - 1, face + v * 26 - 1, x + u * 23 - 1, face + v * 23 - 1, c, 2);
    }
    line(x - 1, face - 1, x - 14, face - 11, c, 3);
    line(x, face, x + 16, face - 13, c, 2);
    line(x, face, x + 8, face + 17, "#c25b3b");
    oval(x, face, 3, 3, "#ad4c31");
  }

  function pens(p, x) {
    const { rect, oval, line, plane } = p;
    for (const [a, b, color] of [[-28, 126, "#dc6436"], [-11, 118, "#367279"], [19, 132, "#415150"],
      [5, 124, "#ce8f32"], [32, 122, "#647857"], [-23, 141, "#684869"]]) {
      line(x - 3 + a / 4, 177, x - 3 + a, b, "#432c32", 7);
      line(x - 2 + a / 4, 177, x - 2 + a, b + 2, color, 5);
      line(x - 2 + a / 4, 177, x - 2 + a, b + 2, "#ffe5ac99", 1);
      rect(x - 2 + a, b + 6, 5, 3, "#ffce89");
    }
    plane(x - 21, 164, 43, 52, -4, "#3b2c32");
    plane(x - 19, 166, 39, 48, -4, "#824731");
    plane(x - 17, 166, 27, 48, -4, "#ba6840");
    oval(x, 214, 16, 4, "#844832");
    rect(x - 21, 164, 43, 6, "#583139");
    rect(x - 20, 165, 41, 3, "#fec374");
    for (let i = -12; i < 12; i += 6) {
      line(x + i, 172, x + i * .8, 211, "#6c3a31", 2);
      line(x + i + 2, 172, x + i * .8 + 2, 211, "#eb9860", 1);
    }
  }

  function books(p, x) {
    const { rect, plane, bevel } = p;
    for (const [i, color] of ["#276157", "#a84537", "#d99836"].entries()) {
      const u = x - 44 + 6 * i, v = 197 - 19 * i, w = 90 - 7 * i;
      plane(u + 6, v - 15, w - 12, 16, 5, "#4c2e32");
      plane(u + 7, v - 14, w - 14, 14, 5, color);
      bevel(u, v, w, 21, "#473139");
      bevel(u + 1, v + 1, w - 2, 18, color);
      rect(u + 8, v + 4, w - 11, 12, "#c0905f");
      rect(u + 10, v + 5, w - 14, 10, "#ffe6ac");
      rect(u + 9, v + 9, w - 16, 1, "#e1bc8a");
      rect(u + 4, v + 2, 2, 14, "#ffd57c");
    }
    rect(x - 22, 151, 46, 5, "#facc6b");
    rect(x + 18, 191, 7, 13, "#ab3931");
  }

  function side(p, item, x, t) {
    if (item === "Empty") return;
    p.oval(x + 9, 218, item === "Books" ? 48 : 34, 7, "#532c3252");
    p.oval(x + 3, 216, 25, 4, "#4a24277a");
    if (item === "Lamp") lamp(p, x, x < 240 ? 1 : -1);
    if (item === "Fern") fern(p, x, t);
    if (item === "Clock") clock(p, x);
    if (item === "Pens") pens(p, x);
    if (item === "Books") books(p, x);
  }

  function notes(p) {
    const { bevel, rect, line } = p;
    bevel(22, 244, 87, 51, "#46242e50");
    bevel(16, 238, 87, 54, "#563337");
    bevel(17, 239, 85, 51, "#ba7445");
    bevel(19, 240, 82, 48, "#cb9b68");
    bevel(18, 237, 83, 48, "#ffedbd");
    rect(27, 237, 1, 48, "#d99773");
    for (let i = 0; i < 7; i++) {
      rect(20, 240 + 6 * i, 3, 3, "#683739");
      rect(14, 241 + 6 * i, 8, 2, "#635251");
      rect(15, 241 + 6 * i, 6, 1, "#c29871");
      rect(28, 244 + 6 * i, 67, 1, "#8da29968");
    }
    line(50, 280, 107, 242, "#40232d75", 6);
    line(52, 276, 106, 240, "#6d3732", 5);
    line(52, 275, 106, 239, "#e59021", 4);
    line(52, 275, 106, 239, "#ffe579", 2);
    line(100, 242, 103, 246, "#493e3b", 2);
    line(44, 283, 52, 277, "#6e4935", 3);
    line(47, 280, 52, 277, "#e8b580", 3);
  }

  function cup(p) {
    const { oval, rect, plane } = p;
    oval(412, 281, 49, 11, "#612c2957");
    oval(402, 277, 41, 13, "#543333");
    oval(402, 275, 40, 12, "#a4654a");
    oval(402, 273, 40, 12, "#ffe1a5");
    oval(402, 274, 32, 8, "#a97855");
    oval(429, 257, 17, 14, "#552f2d");
    oval(429, 257, 15, 12, "#ffe3ae");
    oval(430, 257, 9, 7, "#78413a");
    oval(431, 258, 8, 6, "#eba968");
    oval(400, 272, 21, 8, "#58312e");
    plane(375, 243, 51, 30, -4, "#58312e");
    oval(400, 271, 20, 7, "#cc9974");
    plane(377, 243, 47, 29, -4, "#d3a079");
    plane(377, 243, 36, 29, -4, "#ffdf9f");
    oval(400, 242, 25, 9, "#59322f");
    oval(400, 242, 24, 8, "#fff2c6");
    oval(400, 242, 20, 6, "#b37a56");
    oval(400, 243, 19, 5, "#602e24");
    rect(390, 241, 10, 1, "#d98244");
    rect(386, 242, 4, 1, "#f4b668");
    rect(381, 251, 3, 9, "#fff3d4");
    rect(392, 257, 12, 8, "#3f8062");
    rect(394, 255, 8, 12, "#3f8062");
    rect(396, 257, 2, 8, "#f7dc92");
    rect(394, 260, 6, 2, "#f7dc92");
  }

  function draw(canvas, desk) {
    const p = inks(canvas);
    const t = palettes[desk.light];
    const multi = desk.screens.length > 1;
    room(p, desk);
    p.ctx.save();
    if (multi) p.ctx.translate(20, 0);
    picture(p, desk.frame, t);
    p.ctx.restore();
    table(p, desk);
    for (const panel of displays.layout(desk.screens)) display(p, panel);
    if (desk.screens.some(type => type !== "Laptop")) peripherals(p, desk.screens.includes("Laptop"));
    side(p, desk.left, multi ? 60 : 66, t);
    side(p, desk.right, multi ? 420 : 412, t);
    if (desk.notes) notes(p);
    if (desk.mug) cup(p);
    if (desk.light === "Dusk") p.rect(0, 0, 480, 320, "#67303d1f");
    if (desk.light === "Rain") p.rect(0, 0, 480, 320, "#24356517");
  }

  function thumbnail(canvas, name) {
    const { rect, line, oval, wash } = inks(canvas);
    const t = palettes[name];
    wash(0, 0, 72, 32, t.sky);
    if (name !== "Rain") oval(22, name === "Dusk" ? 16 : 10, 6, 6, t.sun);
    for (const [i, c] of t.ranges.entries()) {
      for (let x = 0; x < 72; x++) {
        const y = 15 + i * 5 + Math.round(5 * Math.sin(i + x / 10));
        rect(x, y, 1, 32 - y, c);
      }
    }
    if (name === "Rain") {
      for (let i = 0; i < 24; i++) {
        const x = i * 11 % 72, y = i * 19 % 20;
        line(x, y, x - 1, y + 3, "#d5eeff9d");
      }
    }
  }

  return { draw, thumbnail };
})();
globalThis.pixelOfficeDesk.artwork = deskArt;
