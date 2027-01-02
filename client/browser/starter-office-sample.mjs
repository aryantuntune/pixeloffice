// Opt-in built public landing checks. Only loopback static assets; no office
// server, real session, integrations or game. Optional exact base for comparison.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { chromium } from "playwright";

const root=fileURLToPath(new URL("../",import.meta.url));
const baselineRoot=process.env.PIXELOFFICE_STARTER_BASELINE_ROOT;
const expectedCrop=process.env.PIXELOFFICE_STARTER_BASELINE_CROP;
const outputDir=process.env.PIXELOFFICE_STARTER_SCREENSHOTS;
if(outputDir) await mkdir(outputDir,{recursive:true});
const sizes=[[1440,900],[1280,720],[390,844]];
const imagePaths=["/logo.png","/image.png","/pixel-office-golden-hour-og.png","/pixel-office-workplace-map-og.png","/pixel-office-og.png"];

// Rollup uses absolute ids. Only a repository-relative match can identify the
// shared painter. A dependency can contain an identical trailing file name.
const sampleModules = new Set([
  "shared/src/building.ts", "shared/src/map.ts", "shared/src/layout-model.ts",
  "shared/src/floor-navigation.ts", "shared/src/interactions.ts",
  "client/src/game/board-tables.ts", "client/src/window-weave-panes.ts",
  "client/src/starter-office-sample.ts", "client/src/game/avatar-art.ts",
  "client/src/game/constants.ts", "client/src/game/pixels.ts",
  "client/src/game/furniture-art.ts", "client/src/game/furniture-plan.ts",
  "client/src/game/textures.ts", "client/src/game/floor-tiles.ts", "client/src/game/wall-faces.ts",
  "client/src/studio/redraw.ts", "client/src/studio/floor-raster.ts", "client/src/studio/local-artwork.ts",
]);
function checkSampleModules(project, ids) {
  const repository = resolve(project, "..");
  const names = ids.map(id => {
    if (typeof id !== "string" || !isAbsolute(id) || /[\0?#]/.test(id)) return "<unknown module>";
    const name = relative(repository, id).split(sep).join("/");
    if (name === ".." || name.startsWith("../") || isAbsolute(name)) return "<outside repository>";
    return /^[\w@./-]+$/.test(name) ? name : "<unknown module>";
  });
  const unexpected = names.filter(name => !sampleModules.has(name));
  if (unexpected.length) assert.fail("unexpected runtime in sample-only lazy closure — " + unexpected.join(", "));
  return names;
}

function expectRequests(requests, expected) {
  // Compare the raw visits as a multiset. A Set would hide repeated downloads.
  assert.deepEqual([...requests].sort(), [...expected].sort(), "unexpected public asset requests");
}

// Keep the negative controls on the exact predicates used for the built app.
const painter = "client/src/game/avatar-art.ts";
const local = name => resolve(root, "..", name);
assert.deepEqual(checkSampleModules(root, [local(painter)]), [painter]);
for (const [id, diagnostic] of [
  [local("client/src/game/scene.ts"), "client/src/game/scene.ts"],
  [local("client/src/game/office-symbols.ts"), "client/src/game/office-symbols.ts"],
  [local("client/src/window-weave.ts"), "client/src/window-weave.ts"],
  [local("client/src/ui/profile.ts"), "client/src/ui/profile.ts"],
  [local("node_modules/mock/" + painter), "node_modules/mock/" + painter],
  [local("../other/" + painter), "<outside repository>"],
  ["\0virtual:" + painter, "<unknown module>"],
  [local(painter) + "?worker", "<unknown module>"],
  [painter, "<unknown module>"],
]) {
  assert.throws(() => checkSampleModules(root, [id]), {
    message: "unexpected runtime in sample-only lazy closure — " + diagnostic,
  });
}
assert.throws(() => expectRequests(["a", "a", "b"], ["a", "b"]), assert.AssertionError);
assert.throws(() => expectRequests(["a", "c"], ["a", "b"]), assert.AssertionError);

async function production(project, candidate) {
  const result=await build({ root:project,configFile:resolve(project,"vite.config.ts"),logLevel:"warn",
    build:{write:false,manifest:true,reportCompressedSize:false} });
  const output=(Array.isArray(result)?result:[result]).flatMap(r=>r.output);
  const chunks=new Map(output.filter(o=>o.type==="chunk").map(o=>[o.fileName,o]));
  const find=s=>[...chunks.values()].find(c=>Object.keys(c.modules).some(id=>id.endsWith(s)));
  const entry=find("/src/entry.ts"),landing=find("/src/public-pages.ts"),sample=find("/src/starter-office-sample.ts");
  assert.ok(entry&&landing);assert.equal(Boolean(sample),candidate);
  const closure=(file,found=new Set())=>{
    if(found.has(file))return found;
    found.add(file);
    for(const dependency of chunks.get(file).imports)closure(dependency,found);
    return found;
  };
  const eager=new Set([...closure(entry.fileName),...closure(landing.fileName)]);
  const lazy=new Set(sample?[...closure(sample.fileName)].filter(file=>!eager.has(file)):[]);
  const cssFor=files=>new Set([...files].flatMap(file=>[...(chunks.get(file).viteMetadata?.importedCss??[])]));
  const eagerCss=cssFor(eager);
  assert.equal(cssFor(lazy).size,0);
  if(candidate)assert.ok(lazy.has(sample.fileName),"sample must be genuinely lazy");
  const lazyModules=checkSampleModules(project,[...lazy].flatMap(f=>Object.entries(chunks.get(f).modules)
    .filter(([,m])=>m.renderedLength>0).map(([id])=>id)));
  const measure=files=>[...files].map(file=>({file,raw:Buffer.byteLength(chunks.get(file).code),gzip:gzipSync(chunks.get(file).code).length}));
  const graph={eager:measure(eager),lazy:measure(lazy),eagerCss:output.filter(a=>a.type==="asset"&&eagerCss.has(a.fileName)).map(a=>({file:a.fileName,raw:Buffer.byteLength(a.source),gzip:gzipSync(a.source).length})),edges:[...eager,...lazy].map(file=>({file,imports:chunks.get(file).imports,dynamicImports:chunks.get(file).dynamicImports})),lazyModules};
  const total=files=>files.reduce((n,f)=>n+f.gzip,0);
  if(candidate)assert.ok(total(graph.lazy)<25*1024,"unexpectedly heavy optional sample");
  const publicResources=new Map();
  const allowed=new Set([...eager,...eagerCss,...lazy,"index.html"]);
  for(const asset of output){
    if(!allowed.has(asset.fileName))continue;
    const mime=asset.fileName.endsWith(".js")?"text/javascript":asset.fileName.endsWith(".css")?"text/css":"text/html";
    publicResources.set(asset.fileName==="index.html"?"/":"/"+asset.fileName,[mime,asset.type==="chunk"?asset.code:asset.source]);
  }
  for(const path of imagePaths)publicResources.set(path,["image/png",await readFile(resolve(project,"public",path.slice(1)))]);
  for(const path of ["/privacy","/terms"])publicResources.set(path,publicResources.get("/"));
  const server=createServer((req,res)=>{
    const resource=req.method==="GET"&&publicResources.get(req.url);
    if(!resource)return res.writeHead(404).end();
    res.writeHead(200,{"Content-Type":resource[0],"Cache-Control":"no-store"}).end(resource[1]);
  });
  server.listen(0,"127.0.0.1");await once(server,"listening");
  return {server,origin:"http://127.0.0.1:"+server.address().port,publicResources,
    eager:[...eager,...eagerCss].map(f=>"/"+f),
    lazy:new Set([...lazy].map(f=>"/"+f)),graph,totalEager:total(graph.eager),sample:sample?.fileName};
}

const baseline=baselineRoot?await production(baselineRoot,false):null;
const candidate=await production(root,true);
if(baseline){
  assert.equal(candidate.graph.eager.length,baseline.graph.eager.length);
  assert.ok(candidate.totalEager-baseline.totalEager<2048,"public eager JS unexpectedly grew");
}
console.log(JSON.stringify({baseline:baseline?.graph,candidate:candidate.graph}));
const browser=await chromium.launch({executablePath:process.env.PIXELOFFICE_CHROMIUM_EXECUTABLE||undefined});
const observations=[];
let cropVerified=false;
const settle=page=>page.evaluate(async()=>{await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));});
async function screenshot(page,label){
  await settle(page);
  if(outputDir)await page.screenshot({path:resolve(outputDir,label+".png"),animations:"disabled"});
}
async function visit(bundle,viewport,mode,variant="normal") {
  const context=await browser.newContext({viewport,serviceWorkers:"block",reducedMotion:"reduce",
    forcedColors:variant.startsWith("forced")?"active":"none",colorScheme:variant==="forced-dark"?"dark":"light"});
  const errors=[],unexpected=[],requests=[];
  let release=()=>{};
  const gate=new Promise(r=>{release=r;});
  try{
    await context.route("**/*",async route=>{
      const url=new URL(route.request().url());
      if(url.origin!==bundle.origin||url.search||!bundle.publicResources.has(url.pathname)){
        unexpected.push(url.pathname);return route.abort();
      }
      requests.push(url.pathname);
      if(bundle.lazy.has(url.pathname)){
        if(mode==="failure")return route.abort();
        if(mode==="expanded")await gate;
      }
      return route.continue();
    });
    const page=await context.newPage();
    page.on("pageerror",e=>errors.push(e.message));
    const policy=mode==="privacy"||mode==="terms";
    const path=policy?"/"+mode:"/";
    await page.goto(bundle.origin+path,{waitUntil:"domcontentloaded"});
    if(policy){
      const title=page.locator(".po-policy #policy-title");
      assert.equal(await title.textContent(),mode==="privacy"?"Privacy Policy":"Terms and Conditions");
      await settle(page);
      assert.equal(await page.locator(".po-starter").count(),0);
      expectRequests(requests,[path,...bundle.eager]);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      return {viewport,mode,requested:[...requests]};
    }
    await page.locator(".po-hero").waitFor();
    await page.waitForFunction(()=>{const img=document.querySelector(".po-image img");return img?.complete&&img.naturalWidth>0;});
    const prefix=(bundle===baseline?"before":"after")+"-"+viewport.width+"x"+viewport.height+"-"+variant;
    const top=await page.evaluate(()=>{
      const cta=document.querySelector(".po-intro .po-button"),r=cta.getBoundingClientRect();
      return {cta:[r.x,r.y,r.width,r.height],hero:document.querySelector(".po-image img").getAttribute("src")};
    });
    if(variant==="normal"&&mode!=="failure")await screenshot(page,prefix+"-top");
    await page.evaluate(()=>document.querySelector("#studio-note").scrollIntoView({block:"start"}));
    await page.waitForFunction(()=>{const img=document.querySelector(".po-workshop img");return img?.complete&&img.naturalWidth>0;});
    await settle(page);
    const collapsed=[...requests];
    expectRequests(collapsed,[path,...bundle.eager,"/pixel-office-golden-hour-og.png","/pixel-office-workplace-map-og.png"]);
    assert.ok(!collapsed.some(path=>bundle.lazy.has(path)),"collapsed page requested optional art");
    const info=await page.evaluate(()=>({
      scroll:document.body.scrollTop,
      studioTop:document.querySelector("#studio-note").getBoundingClientRect().top,
      concepts:[...document.querySelectorAll(".po-plate figcaption,.po-workshop>figure figcaption")].map(e=>e.textContent),
      office:document.querySelector(".po-intro .po-button").getAttribute("href"),
      studio:document.querySelector(".po-workshop .po-textlink").getAttribute("href"),
      horizontal:document.documentElement.scrollWidth>innerWidth||document.body.scrollWidth>innerWidth,
    }));
    assert.equal(info.horizontal,false);assert.equal(info.office,"/app");assert.equal(info.studio,"/studio");
    assert.ok(info.concepts.every(x=>x.includes("Concept illustration")));
    if(variant==="normal"&&mode!=="failure")await screenshot(page,prefix+"-collapsed");
    if(bundle===baseline){
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      return {viewport,mode,variant,top,info,collapsed};
    }
    const summary=page.locator(".po-starter summary");
    const status=page.locator(".po-starter-status");
    const canvas=page.locator(".po-starter-figure canvas");
    await summary.scrollIntoViewIfNeeded();
    if(variant==="large-text"){
      // Synthetic 2× text enlargement fixture, not a claim about OS/browser zoom.
      await page.addStyleTag({content:".po-starter summary{font-size:30px}.po-starter-status{font-size:28px}.po-starter-figure figcaption{font-size:26px}"});
      await settle(page);
    }
    await summary.focus();
    // Only the inert native public disclosure is activated, not an app/office action.
    await summary.press("Enter");
    if(mode==="expanded"){
      await status.waitFor({state:"visible"});
      assert.equal(await status.textContent(),"Loading starter-office sample…");
      assert.equal(await canvas.count(),0);
      await screenshot(page,prefix+"-loading");
      release();
      await canvas.waitFor({state:"visible"});
      const picture=await canvas.evaluate(el=>{
        const r=el.getBoundingClientRect(),style=getComputedStyle(el);
        return {size:[el.width,el.height],display:[r.width,r.height],label:el.getAttribute("aria-label"),
          rendering:style.imageRendering,role:el.getAttribute("role"),opaque:el.getContext("2d").getImageData(0,0,1,1).data[3],
          cropped:el.toDataURL("image/png")};
      });
      assert.deepEqual(picture.size,[384,288]);assert.ok(Math.abs(picture.display[0]/picture.display[1]-4/3)<.001);
      assert.equal(picture.rendering,"pixelated");assert.equal(picture.role,"img");
      assert.ok(picture.label.includes("two sofas")&&picture.label.includes("bookshelf"));
      assert.equal(picture.opaque,255);
      assert.equal(await status.isVisible(),false);
      assert.match(await page.locator(".po-starter-figure figcaption").textContent(),/Starter-office sample · Ground Floor, Lobby Lounge.*Fixed shipped layout, not a live office/);
      if(expectedCrop&&!cropVerified){
        const reference=(await readFile(expectedCrop)).toString("base64");
        const different=await page.evaluate(async ({reference,actual})=>{
          async function raster(src){
            const img=new Image();img.src=src;await img.decode();
            const canvas=document.createElement("canvas");canvas.width=img.width;canvas.height=img.height;
            const ctx=canvas.getContext("2d");ctx.drawImage(img,0,0);
            return ctx.getImageData(0,0,canvas.width,canvas.height).data;
          }
          const a=await raster("data:image/png;base64,"+reference),b=await raster(actual);
          if(a.length!==b.length)return -1;
          let diff=0;for(let i=0;i<a.length;i++)if(a[i]!==b[i])diff++;
          return diff;
        },{reference,actual:picture.cropped});
        assert.equal(different,0,"extracted raster differs from untouched native crop");
        cropVerified=true;
      }
      if(outputDir&&!observations.some(x=>x.picture))await writeFile(resolve(outputDir,"candidate-raw-crop.png"),Buffer.from(picture.cropped.split(",")[1],"base64"));
      delete picture.cropped;
      await page.evaluate(()=>document.querySelector(".po-starter").scrollIntoView({block:"start"}));
      const display=await page.evaluate(()=>{
        const summary=document.querySelector(".po-starter summary"),figure=document.querySelector(".po-starter-figure"),r=figure.getBoundingClientRect();
        return {focus:document.activeElement===summary,outline:getComputedStyle(summary).outlineStyle,
          overflow:document.documentElement.scrollWidth>innerWidth||document.body.scrollWidth>innerWidth,
          figureFitsHorizontally:r.left>=0&&r.right<=innerWidth+1,caption:figure.textContent};
      });
      assert.ok(display.focus);assert.ok(display.figureFitsHorizontally&&!display.overflow);
      await screenshot(page,prefix+"-complete");
      if(variant==="normal"){
        await page.evaluate(()=>document.querySelector("#studio-note").scrollIntoView({block:"start"}));
        await screenshot(page,prefix+"-complete-workshop");
      }
      const requested=[...requests];
      expectRequests(requested,[...collapsed,...bundle.lazy]);
      await summary.press("Enter");await page.locator(".po-starter:not([open])").waitFor();
      await summary.press("Enter");await canvas.waitFor({state:"visible"});
      await settle(page);
      expectRequests(requests,requested);
      assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
      return {viewport,mode,variant,top,info,collapsed,picture,display,requested,reopened:[...requests]};
    }
    await page.getByText("Starter-office preview unavailable",{exact:true}).waitFor();
    assert.equal(await canvas.count(),0);
    await page.evaluate(()=>document.querySelector(".po-starter").scrollIntoView({block:"start"}));
    await screenshot(page,prefix+"-unavailable");
    assert.deepEqual(unexpected,[]);assert.deepEqual(errors,[]);
    return {viewport,mode,variant,top,info,collapsed,requested:[...requests]};
  }finally{release();await context.close();}
}

try{
  for(const route of ["privacy","terms"])observations.push(await visit(candidate,{width:1280,height:720},route));
  for(const [width,height] of sizes){
    const viewport={width,height};
    if(baseline)observations.push(await visit(baseline,viewport,"collapsed"));
    const rendered=await visit(candidate,viewport,"expanded");
    if(baseline){
      const original=observations.at(-1);
      assert.deepEqual(rendered.top,original.top,"primary CTA and hero moved");
      assert.equal(rendered.collapsed.length,original.collapsed.length,"collapsed requests increased");
      assert.deepEqual(rendered.collapsed.filter(p=>imagePaths.includes(p)).sort(),
        original.collapsed.filter(p=>imagePaths.includes(p)).sort(),"collapsed image requests changed");
    }
    observations.push(rendered);
    observations.push(await visit(candidate,viewport,"failure"));
  }
  for(const variant of ["forced-light","forced-dark","large-text"])observations.push(await visit(candidate,{width:390,height:844},"expanded",variant));
  const result={baseline:baseline?.graph,candidate:candidate.graph,cropVerified,observations};
  console.log(JSON.stringify(result));
  if(outputDir)await writeFile(resolve(outputDir,"starter-office-observations.json"),JSON.stringify(result,null,2));
}finally{
  await browser.close();
  for(const bundle of [baseline,candidate])if(bundle){bundle.server.closeAllConnections();bundle.server.close();}
}
