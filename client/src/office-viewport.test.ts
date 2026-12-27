import { describe, expect, it } from "vitest";
import { compactMenu, compactOffice, intersectRect, rectHeight, rectWidth, safePlayRect, type PlayRect } from "./office-viewport";

const box = (left:number,top:number,right:number,bottom:number): PlayRect => ({left,top,right,bottom});
describe("measured compact play rectangle", () => {
  it.each([
    [320,568], [390,844], [740,360], [844,390], [820,900], [1440,490],
  ])("keeps a walk rectangle outside synthetic chrome at %i × %i", (w,h) => {
    expect(compactOffice(w,h)).toBe(true);
    const phone = w <= 620;
    // Representative measured control geometry: no live browser assertion.
    const top = phone ? 120 : 44, prompt = phone ? 174 : 88;
    const view = box(0,0,w,h);
    const controls = [
      box(8,8,w-96,top), box(w-88,8,w-8,42),
      box(w-48,top+8,w-8,top+48), box(8,top+8,w-56,prompt),
      box(8,h-88,Math.min(348,w-124),h-8),
      box(w-112,h-48,w-8,h-8), box(w-112,h-94,w-8,h-50),
      box(w-122,h-128,w-8,h-94),
    ];
    const safe = safePlayRect(view,controls)!;
    expect(rectWidth(safe)).toBeGreaterThanOrEqual(128);
    expect(rectHeight(safe)).toBeGreaterThanOrEqual(128);
    expect(intersectRect(view,safe)).toEqual(safe);
    for (const r of controls) expect(intersectRect(safe,r)).toBeNull();
  });

  it("fits safe-area offsets and optional overlapping cards without negative dimensions", () => {
    const region = box(27,19,391,811);
    const controls = [box(27,19,391,131),box(27,620,240,811),box(185,550,391,731)];
    const safe = safePlayRect(region,controls)!;
    expect(intersectRect(region,safe)).toEqual(safe);
    expect(safe.left).toBeGreaterThanOrEqual(27);
    expect(safe.top).toBeGreaterThanOrEqual(19);
    for (const r of controls) expect(intersectRect(safe,r)).toBeNull();
    expect(safePlayRect(region,[region])).toBeNull();
    expect(safePlayRect(box(0,0,0,10),[])).toBeNull();
    const tight = safePlayRect(box(0,0,50,50),[box(0,0,50,35)],128,0)!;
    expect(tight).toEqual(box(0,35,50,50));
  });

  it("prefers a usable short warning slot to a larger strip too shallow to scroll", () => {
    const view = box(0,0,320,140);
    const chat = box(4,46,208,94), recovery = box(218,8,312,52);
    const obstacles = [chat, recovery];
    expect(safePlayRect(view, obstacles, 96, 0)).toEqual(box(0,94,320,140));
    expect(safePlayRect(view, obstacles, {width:96, height:72}, 0)).toEqual(box(208,52,320,140));
  });

  it("selects a viable rectangle first, and the best area second (brute force small-grid oracle)", () => {
    let seed=12345;
    const next = () => { seed=(seed*1664525+1013904223)>>>0; return seed; };
    const view=box(0,0,8,7);
    const score = (r:PlayRect | null) => {
      if (!r) return [-1,-1];
      const w=rectWidth(r), h=rectHeight(r);
      return [Number(w>=3 && h>=3),w*h];
    };
    for(let trial=0; trial<180; trial++) {
      const controls=Array.from({length:trial%5},()=>{
        const x=next()%8,y=next()%7;
        return box(x,y,x+1+next()%(8-x),y+1+next()%(7-y));
      });
      let best:PlayRect|null=null;
      for(let x=0;x<8;x++)for(let xx=x+1;xx<=8;xx++)for(let y=0;y<7;y++)for(let yy=y+1;yy<=7;yy++){
        const r=box(x,y,xx,yy);
        if(controls.some(c=>intersectRect(r,c)))continue;
        const [fit,area]=score(r),[bestFit,bestArea]=score(best);
        if(fit>bestFit || (fit===bestFit&&area>bestArea)) best=r;
      }
      expect(score(safePlayRect(view,controls,3,0))).toEqual(score(best));
    }
  });

  it("clamps long menus to the safe visual viewport and chooses above when needed", () => {
    const view=box(20,10,340,290);
    const first=box(260,35,333,70);
    const fit=compactMenu(view,first,304)!;
    expect(first.left+fit.left).toBe(view.left+8);
    expect(fit.width).toBe(304);
    expect(fit.above).toBe(false);
    expect(first.bottom + fit.gap + fit.maxHeight).toBeLessThanOrEqual(view.bottom-8);
    const last=box(30,238,270,280);
    const upper=compactMenu(view,last,304)!;
    expect(upper.above).toBe(true);
    expect(last.top - upper.gap - upper.maxHeight).toBeGreaterThanOrEqual(view.top+8);
    expect(compactMenu(box(0,0,1,1),box(0,0,1,1),304)?.width).toBe(1);
  });
});
