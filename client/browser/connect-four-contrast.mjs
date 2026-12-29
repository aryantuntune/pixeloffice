// Opt-in native static rendering check. Only passive board markup and production
// styles: no game session, inputs, callbacks, timers or remote services.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { chromium } from "playwright";

const styles = await readFile(new URL("../src/styles.css", import.meta.url), "utf8");
const atelier = await readFile(new URL("../src/atelier.css", import.meta.url), "utf8");
const baseline = process.env.PIXELOFFICE_C4_BASELINE_STYLES;
const before = baseline ? await readFile(baseline, "utf8") : null;
const out = process.env.PIXELOFFICE_C4_SCREENSHOTS;
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.PIXELOFFICE_CHROMIUM_EXECUTABLE || undefined });

async function render(css, viewport, scale, mode, state, name) {
  const page = await browser.newPage({
    viewport, deviceScaleFactor: scale, colorScheme: mode === "forced-dark" ? "dark" : "light",
    forcedColors: mode.startsWith("forced") ? "active" : "none",
    offline: true, reducedMotion: "reduce",
  });
  await page.route("**/*", route => route.abort());
  try {
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body class="office-route"></body></html>');
    await page.addStyleTag({ content: css });
    await page.addStyleTag({ content: atelier });
    await page.evaluate(mixed => {
      // Mirror the passive creation/painting in board-games.ts, with no event handlers.
      const node = (tag, cls, parent, text) => {
        const el = document.createElement(tag); el.className = cls;
        if (text !== undefined) el.textContent = text;
        parent.append(el); return el;
      };
      const root = node("div", "", document.body); root.id = "hud-root";
      const dialog = node("dialog", "game-dialog", root);
      const header = node("div", "game-header", dialog);
      node("h2", "game-title", header, "Connect Four").id = "game-dialog-title";
      node("button", "game-leave-btn", header, "✕").setAttribute("aria-label", "Leave game");
      const scores = node("div", "game-scoreboard board-scoreboard", dialog);
      const first = node("div", "game-player-badge p1 self", scores);
      node("span", "game-avatar-icon dept-chip", first, "Sample Red (Red) ·\u00a0You").dataset.dept = "Engineering";
      node("span", "game-score", first, "0"); node("span", "game-vs", scores, "VS");
      const second = node("div", "game-player-badge p2", scores);
      node("span", "game-score", second, "0");
      node("span", "game-avatar-icon dept-chip", second, "Sample Yellow (Yellow)").dataset.dept = "Design";
      const content = node("div", "game-content board-content", dialog);
      node("div", "game-turn-info active", content, "Your turn!");
      const container = node("div", "c4-container", content);
      container.setAttribute("role", "group"); container.setAttribute("aria-label", "Connect Four controls");
      const controls = node("div", "c4-header-row", container);
      const marks = mixed ? { 30: "R", 31: "Y", 36: "Y", 37: "R", 38: "Y", 39: "R" } : {};
      for (let i = 0; i < 7; i++) {
        const control = node("button", "c4-col-btn", controls, "▼");
        control.type = "button"; control.id = "sample-column-" + i;
        control.setAttribute("aria-label", "Column " + (i+1) + ": " +
          Object.keys(marks).filter(k => Number(k) % 7 === i).length + " of 6 filled");
      }
      const grid = node("div", "c4-grid", container); grid.setAttribute("aria-hidden", "true");
      for (let i = 0; i < 42; i++) {
        const mark = marks[i] ?? "";
        const el = node("div", "c4-slot" + (mark === "R" ? " red" : mark === "Y" ? " yellow" : ""), grid, mark);
        Object.assign(el.style, { display: "grid", placeItems: "center", color: "#0a0d12", fontWeight: "700" });
      }
      dialog.showModal();
      document.activeElement?.blur();
    }, state === "mixed");
    if (state === "mixed") {
      // Paint existing native focus-visible style without invoking any game inputs.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("DOM.enable"); await cdp.send("CSS.enable");
      const { root } = await cdp.send("DOM.getDocument");
      const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "#sample-column-3" });
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["focus", "focus-visible"] });
    }
    await page.evaluate(() => document.fonts.ready);
    const geometry = await page.evaluate(() => {
      function rect(el) { const r = el.getBoundingClientRect(); return [r.x,r.y,r.width,r.height]; }
      const slots = [...document.querySelectorAll(".c4-slot")];
      const controls = [...document.querySelectorAll(".c4-col-btn")];
      const style = el => { const s = getComputedStyle(el); return {
        border: s.borderTopColor, width: s.borderTopWidth, background: s.backgroundColor,
        image: s.backgroundImage, text: s.color, shadow: s.boxShadow,
      }; };
      const focus = getComputedStyle(controls[3]);
      return { slots:slots.map(rect), controls:controls.map(rect), marks:slots.map(el=>el.textContent),
        vacancy:style(slots[8]), occupied:slots.filter(el=>el.textContent).map(style),
        outline:[focus.outlineColor,focus.outlineStyle,focus.outlineWidth,focus.outlineOffset],
        viewport:[innerWidth,innerHeight],dpr:devicePixelRatio,forced:matchMedia("(forced-colors: active)").matches };
    });
    const png = await page.screenshot({ animations:"disabled" });
    const raster = await page.evaluate(async ({ b64, g }) => {
      const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
      const canvas = document.createElement("canvas"); canvas.width=img.width; canvas.height=img.height;
      const ctx=canvas.getContext("2d"); ctx.drawImage(img,0,0);
      const srgb = v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4;
      const lum = p => .2126*srgb(p[0]) + .7152*srgb(p[1]) + .0722*srgb(p[2]);
      const pixel = (x,y) => Array.from(ctx.getImageData(x,y,1,1).data);
      const ratio = (a,b) => (Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);
      const edges = [8,9,10,11,12,15,16,17,18,19].map(i=>{
        const [x,y,w,h]=g.slots[i]; const s=g.dpr, py=Math.floor((y+h/2)*s);
        const bg=pixel(Math.floor((x-2)*s),py);
        const edgePixels=[];
        for(let px=Math.floor(x*s);px<Math.ceil((x+1)*s);px++) edgePixels.push(pixel(px,py));
        return { index:i,bg,edgePixels,contrast:Math.max(...edgePixels.map(p=>ratio(p,bg))) };
      });
      function crop([x,y,w,h],pad=0) {
        const s=g.dpr, l=Math.floor((x-pad)*s), t=Math.floor((y-pad)*s);
        const r=Math.ceil((x+w+pad)*s), b=Math.ceil((y+h+pad)*s);
        return btoa(String.fromCharCode(...ctx.getImageData(l,t,r-l,b-t).data));
      }
      return { dimensions:[img.width,img.height],edges,
        occupied:g.slots.flatMap((r,i)=>g.marks[i]?[crop(r)]:[]), focus:crop(g.controls[3],4) };
    }, { b64:png.toString("base64"),g:geometry });
    assert.deepEqual(errors,[]);
    assert.equal(geometry.slots.length,42); assert.equal(geometry.controls.length,7);
    assert.equal(geometry.forced,mode.startsWith("forced"));
    assert.deepEqual(raster.dimensions,[viewport.width*scale,viewport.height*scale]);
    assert.ok(geometry.slots.every(([x,y,w,h])=>x>=0&&y>=0&&x+w<=viewport.width&&y+h<=viewport.height));
    assert.ok(geometry.controls.every(([x,y,w,h])=>x>=0&&y>=0&&x+w<=viewport.width&&y+h<=viewport.height));
    assert.equal(geometry.vacancy.width,"1px");
    if(state==="mixed") assert.deepEqual(geometry.outline.slice(1),["solid","2px","2px"]);
    if(name==="after" && mode==="normal") {
      assert.equal(geometry.vacancy.border,"rgb(117, 133, 154)");
      for(const e of raster.edges) assert.ok(e.contrast>=3, "Vacant boundary " + e.index + " contrast " + e.contrast);
    }
    const hash = b64=>createHash("sha256").update(Buffer.from(b64,"base64")).digest("hex");
    if(out) await writeFile(out + "/" + name + "-" + viewport.width + "x" + viewport.height + "-dpr" + scale + "-" + mode + "-" + state + ".png",png);
    return {geometry,edges:raster.edges,occupied:raster.occupied.map(hash),focus:hash(raster.focus)};
  } finally { await page.close(); }
}

try {
  for(const [width,height] of [[1440,900],[390,844],[640,360],[568,320]]) for(const scale of [1,2])
    for(const mode of ["normal","forced-light","forced-dark"]) for(const state of ["empty","mixed"]) {
      const viewport={width,height};
      const a=await render(styles,viewport,scale,mode,state,"after");
      const b=before ? await render(before,viewport,scale,mode,state,"before") : null;
      if(b){
        assert.deepEqual(a.geometry.slots,b.geometry.slots); assert.deepEqual(a.geometry.controls,b.geometry.controls);
        assert.deepEqual(a.geometry.marks,b.geometry.marks); assert.deepEqual(a.geometry.occupied,b.geometry.occupied);
        assert.deepEqual(a.geometry.outline,b.geometry.outline);
        if(mode==="normal"){
          assert.deepEqual(a.occupied,b.occupied);assert.equal(a.focus,b.focus);
        }else{
          assert.deepEqual(a.geometry.vacancy,b.geometry.vacancy);
          assert.deepEqual(a.edges,b.edges);
        }
      }
      console.log(JSON.stringify({viewport,scale,mode,state,before:b,after:a}));
    }
}finally{await browser.close();}
