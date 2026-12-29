import "../src/styles.css";
import "../src/atelier.css";
import "../src/ui/map-studio.css";
import { TILE, LAYOUT_LIMITS, type Floor } from "@pixeloffice/shared";
import { renderComparison } from "../src/studio/comparison-dialog";
import { changedTiles, drawComparison } from "../src/studio/comparison-picture";
import type { FloorChange } from "../src/studio/comparison";
import { LocalStudioArtwork } from "../src/studio/local-artwork";
import { renderFloor, type Sprite } from "../src/studio/surface";

function assert(ok: unknown, context: string): asserts ok {
  if (!ok) throw Error(context);
}
type Dimensions = readonly [number, number];
const matrix = [
  ["same-scale", [47,34], [48,34]],
  ["width-boundary", [48,34], [49,34]],
  ["width-second-boundary", [64,32], [65,32]],
  ["height-boundary", [30,48], [30,49]],
  ["both-dimensions", [40,40], [48,48]],
  ["equal", [48,34], [48,34]],
  ["minimum", [1,1], [2,1]],
  ["large", [109,20], [128,20]],
  ["max-side", [128,20], [128,21]],
] as const satisfies readonly (readonly [string, Dimensions, Dimensions])[];

function floor([width,height]: Dimensions, decorated = width >= 14 && height >= 14): Floor {
  const result: Floor = {
    id: "synthetic", name: "Synthetic floor", index: 0, width,height, spawn: { x: 0, y: 0 },
    areas: [], walls: [], furniture: [], desks: [], anchors: {}, portals: [],
    solid: Array.from({length:height}, () => Array<boolean>(width).fill(false)),
  };
  if (decorated) {
    result.areas = [
      { name:"Desk carpet",type:"DEPARTMENT",department:"Engineering",x:1,y:1,w:8,h:8 },
      { name:"Social tile",type:"COFFEE",x:10,y:1,w:3,h:8 },
    ];
    result.furniture = [
      { kind:"rug",x:2,y:2,w:3,h:2,solid:false },
      { kind:"sofa",x:2,y:5,w:3,h:1,solid:true },
      { kind:"bookshelf",x:5,y:2,w:2,h:1,solid:true },
      { kind:"plant",x:10,y:2,w:1,h:1,solid:true },
    ];
    result.walls = [{x:3,y:10},{x:4,y:10},{x:5,y:10}];
    for (const w of result.walls) result.solid[w.y][w.x]=true;
    for (const f of result.furniture.filter(f=>f.solid))
      for (let y=f.y;y<f.y+f.h;y++) for(let x=f.x;x<f.x+f.w;x++) result.solid[y][x]=true;
  }
  return result;
}
function change(live: Floor | undefined, draft: Floor | undefined): FloorChange {
  return {
    id:"synthetic",live,draft,state:live && draft ? "Changed" : draft ? "Added" : "Removed",
    fields:live && draft ? [{label:"Size",live:live.width+" × "+live.height,draft:draft.width+" × "+draft.height}] : [],
    layers: [],
  };
}
function canvas() { return document.createElement("canvas"); }
function pixels(c: HTMLCanvasElement, x=0, y=0, w=c.width, h=c.height) {
  return c.getContext("2d")!.getImageData(x,y,w,h).data;
}
function difference(a: Uint8ClampedArray, b: Uint8ClampedArray) {
  assert(a.length===b.length,"different common rectangle byte lengths");
  let count=0;
  for(let p=0;p<a.length;p+=4) if(a[p]!==b[p]||a[p+1]!==b[p+1]||a[p+2]!==b[p+2]||a[p+3]!==b[p+3]) count++;
  return count;
}
const art = new LocalStudioArtwork();
const tests = {
  run(strict = true) {
    const observations = [];
    for (const [name,l,d] of matrix) {
      const live=floor(l), draft=floor(d), c=change(live,draft), a=canvas(), b=canvas();
      const t=Math.min(TILE,Math.floor(768/Math.max(...l,...d)));
      drawComparison(a,c,"live",art.texture);drawComparison(b,c,"draft",art.texture);
      const w=Math.min(l[0],d[0])*t, h=Math.min(l[1],d[1])*t;
      assert(a.width===b.width && a.height===b.height && a.width===Math.max(l[0],d[0])*t &&
        a.height===Math.max(l[1],d[1])*t && Math.max(a.width,a.height)<=768,name+" shared size/cap");
      assert(changedTiles(c,"live").count===0 && changedTiles(c,"draft").count===0,name+" unexpected mark");
      const diff=difference(pixels(a,0,0,w,h),pixels(b,0,0,w,h));
      if (strict) assert(diff===0,name+" changed unchanged common pixels");
      const direct=canvas();renderFloor(direct,live,art.texture,t*Math.max(...l));
      assert(direct.width===l[0]*t && direct.height===l[1]*t,name+" source dimensions");
      if(strict) assert(difference(pixels(a,0,0,l[0]*t,l[1]*t),pixels(direct))===0,name+" direct scale mismatch");
      if(l[0]<d[0]) assert(pixels(a,l[0]*t,0,1,1)[3]===0,name+" extra width must remain outside shorter image");
      if(l[1]<d[1]) assert(pixels(a,0,l[1]*t,1,1)[3]===0,name+" extra height must remain outside shorter image");
      observations.push({name,t,width:a.width,height:a.height,commonPixels:w*h,differentPixels:diff});
      a.width=b.width=direct.width=0;
    }
    const single=floor([LAYOUT_LIMITS.side,20]), blank=canvas(), standalone=canvas();
    renderFloor(standalone,single,art.texture);
    assert(standalone.width===2048 && standalone.height===20*16,"standalone default changed");
    for(const side of ["live","draft"] as const){
      const only=change(side==="live"?single:undefined,side==="draft"?single:undefined);
      drawComparison(blank,only,side,art.texture);
      assert(blank.width===768 && blank.height===20*6,"one-sided cap");
      const expected=canvas(); renderFloor(expected,single,art.texture,768);
      assert(difference(pixels(blank),pixels(expected))===0,"one-sided art changed");
      expected.width=0;
    }
    const l=floor([48,34]), d=floor([49,34]), c=change(l,d);
    // Intentional material and furniture changes must remain visible and marked.
    d.areas[0]={...d.areas[0],type:"LOUNGE",department:undefined};
    d.furniture[3]={...d.furniture[3],kind:"chair",solid:false};
    d.solid[2][10]=false;
    const changedBox={x:10,y:2,w:1,h:1}, areaBox={x:1,y:1,w:8,h:8};
    const mark=(key:string,box:typeof changedBox)=>({key,text:key,boxes:[box]});
    const original=canvas(), edited=canvas();
    drawComparison(original,c,"live",art.texture);drawComparison(edited,c,"draft",art.texture);
    const t=15;
    assert(difference(pixels(original,changedBox.x*t,changedBox.y*t,t,t),pixels(edited,changedBox.x*t,changedBox.y*t,t,t))>0,"genuine furniture edits lost");
    assert(difference(pixels(original,7*t,7*t,t,t),pixels(edited,7*t,7*t,t,t))>0,"genuine material edits lost");
    c.layers=[{ label:"Furniture",removed:[mark("plant",changedBox)],added:[mark("chair",changedBox)],reordered:false },
      { label:"Rooms and areas",removed:[mark("carpet",areaBox)],added:[mark("lounge",areaBox)],reordered:false }];
    for(const side of ["live","draft"] as const){
      const c2=side==="live"?original:edited;
      drawComparison(c2,c,side,art.texture);
      assert(changedTiles(c,side).count===65,"mask count changed");
      assert(Array.from(pixels(c2,10*t,2*t,1,1)).join(",")===(side==="live"?"255,119,81,255":"35,224,175,255"),"changed outline color/position");
    }
    const missing:Sprite=()=>null;
    const partial:Sprite=key=>key==="furn:plant"?null:art.texture(key);
    for(const sprite of [missing,partial]){
      const a=canvas(), b=canvas(), q=change(l,floor([49,34]));drawComparison(a,q,"live",sprite);drawComparison(b,q,"draft",sprite);
      const direct=canvas(); const complete=renderFloor(direct,l,sprite,t*l.width);
      assert(!complete,"missing picture should remain incomplete");
      if(strict) assert(difference(pixels(a,0,0,l.width*t,l.height*t),pixels(direct))===0,"partial/unavailable image behavior changed");
      if(sprite===missing) assert(!pixels(a).some(v=>v!==0),"unavailable image gained fabricated pixels");
      if(strict) assert(difference(pixels(a,0,0,l.width*t,l.height*t),pixels(b,0,0,l.width*t,l.height*t))===0,"unequal partial common images");
      a.width=b.width=direct.width=0;
    }
    return { observations, unchangedPlanDefault:[standalone.width,standalone.height], DPR:devicePixelRatio };
  },
  // Mount the existing static comparison UI; never call openComparison or read live storage.
  mount(name:string) {
    const [scenario,l,d]=matrix.find(([id])=>id===name) ?? matrix[1];
    let c=change(floor(l),floor(d)),sprite=art.texture;
    if(name==="genuine-edit"){
      const f=c.draft!;
      const item=f.furniture[3];f.furniture[3]={...item,kind:"chair",solid:false};f.solid[2][10]=false;
      f.areas[0]={...f.areas[0],type:"LOUNGE",department:undefined};
      const box={x:10,y:2,w:1,h:1}, area={x:1,y:1,w:8,h:8};
      c.layers=[{label:"Furniture",removed:[{key:"plant",text:"Plant",boxes:[box]}],added:[{key:"chair",text:"Chair",boxes:[box]}],reordered:false},
        {label:"Areas",removed:[{key:"carpet",text:"Desk carpet",boxes:[area]}],added:[{key:"lounge",text:"Lounge",boxes:[area]}],reordered:false}];
    }
    if(name==="one-sided") c=change(undefined,c.draft);
    if(name==="unavailable") sprite=()=>null;
    if(name==="partial") sprite=key=>key==="furn:plant"?null:art.texture(key);
    const shell=document.createElement("dialog");shell.className="ms-shell";document.body.append(shell);shell.showModal();
    const dialog=document.createElement("dialog");dialog.className="ms-review";dialog.setAttribute("aria-label","Compare with live (synthetic fixture)");
    const header=document.createElement("div");header.className="ms-review-header";
    const heading=document.createElement("h2");heading.textContent="Compare with live";header.append(heading);
    const body=document.createElement("div");body.className="ms-review-body";dialog.append(header,body);shell.append(dialog);dialog.showModal();
    renderComparison(body,{fields:[],floors:[c]},"synthetic",sprite,()=>{throw Error("No real inspect action in fixture");});
    const cards=Array.from(body.querySelectorAll(".ms-review-picture canvas")) as HTMLCanvasElement[];
    const boxes=cards.map(el=>{const r=el.getBoundingClientRect();return [r.width,r.height,el.width,el.height]});
    if(boxes.length===2)assert(boxes[0].every((n,i)=>Math.abs(n-boxes[1][i])<.02),"presentation bounds diverged "+scenario);
    return {boxes,state:c.state,scenario:name, DPR:devicePixelRatio};
  },
};
Object.assign(window,{comparisonRasterTest:tests});
