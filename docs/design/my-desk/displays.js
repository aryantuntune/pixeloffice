// The same ordered layout drives the controls, the artwork and the offline tests.
const deskDisplays = (() => {
  const models = {
    Landscape: { width: 182, height: 110, overhang: 0 },
    Portrait: { width: 98, height: 142, overhang: 0 },
    Laptop: { width: 148, height: 91, overhang: 16 },
  };
  const types = Object.keys(models);
  const limit = 3;

  function canSet(screens, index, type) {
    return types.includes(type) && Number.isInteger(index) && index >= 0 && index <= screens.length && index < limit &&
      (type !== "Laptop" || !screens.includes(type) || screens[index] === type);
  }

  function set(screens, index, type) {
    if (!canSet(screens, index, type)) return screens;
    const next = screens.slice();
    next[index] = type;
    return next;
  }

  function move(screens, index, offset) {
    const other = index + offset;
    if (!Number.isInteger(index) || index < 0 || index >= screens.length ||
        Math.abs(offset) !== 1 || other < 0 || other >= screens.length) return screens;
    const next = screens.slice();
    [next[index], next[other]] = [next[other], next[index]];
    return next;
  }

  function layout(screens) {
    const gap = 8;
    // Reserve the full laptop base before scaling. Keep the entire row
    // between the two side decorations, including the outermost stands.
    const natural = screens.reduce((sum, type) => {
      const model = models[type];
      return sum + model.width + model.overhang * 2;
    }, 0);
    const space = 230 - (screens.length - 1) * gap;
    const scale = natural > space ? space / natural : 1;
    const panels = screens.map(type => {
      const model = models[type];
      const width = Math.floor(model.width * scale);
      const height = Math.round(model.height * scale);
      const pad = Math.round(model.overhang * scale);
      const baseHeight = type === "Laptop" ? Math.round(69 * scale) : 0;
      const bottom = type === "Laptop" ? (screens.length === 1 ? 199 : 188)
        : Math.min(179, Math.round(129 + height / 2));
      return { type, width, height, pad, span: width + pad * 2, bottom, baseHeight };
    });
    const total = panels.reduce((sum, panel) => sum + panel.span, 0) + (panels.length - 1) * gap;
    let left = Math.round((480 - total) / 2);
    return panels.map(panel => {
      const x = left + panel.pad;
      left += panel.span + gap;
      return { ...panel, x, y: panel.bottom - panel.height };
    });
  }

  return { types, limit, canSet, set, move, layout };
})();

globalThis.pixelOfficeDesk = { displays: deskDisplays };
if (typeof module !== "undefined") module.exports = deskDisplays;
