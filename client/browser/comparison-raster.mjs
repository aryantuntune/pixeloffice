// Local opt-in native Canvas 2D regression using the actual comparison renderer.
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { build } from "vite";
import assert from "node:assert/strict";
const {output}=await build({root:fileURLToPath(new URL(".",import.meta.url)),configFile:false,envFile:false,publicDir:false,logLevel:"warn",
  build:{write:false,target:"es2022",cssCodeSplit:false,rollupOptions:{input:fileURLToPath(new URL("comparison-raster.fixture.ts",import.meta.url)),
  output:{entryFileNames:"comparison-raster.js",assetFileNames:"comparison-raster.[ext]"}}}});
const js=output.find(f=>f.fileName==="comparison-raster.js")?.code,css=output.find(f=>f.fileName==="comparison-raster.css")?.source;
assert.ok(js&&css);
const browser=await chromium.launch({executablePath:process.env.PIXELOFFICE_CHROMIUM_EXECUTABLE||undefined});
try {
  for(const scale of [1,2]) for(const viewport of [{width:1440,height:900},{width:1280,height:720},{width:535,height:821}]){
    const page=await browser.newPage({viewport,deviceScaleFactor:scale,offline:true,reducedMotion:"reduce",colorScheme:"light"});
    const errors=[];page.on("pageerror",e=>errors.push(e.message));await page.route("**/*",r=>r.abort());
    await page.setContent('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body></body></html>');
    await page.addStyleTag({content:css});await page.addScriptTag({content:js});
    const report=await page.evaluate(()=>window.comparisonRasterTest.run());
    const geometry=await page.evaluate(()=>window.comparisonRasterTest.mount("width-boundary"));
    assert.equal(report.DPR,scale);assert.equal(geometry.DPR,scale);assert.deepEqual(errors,[]);
    console.log(JSON.stringify({viewport,scale,geometry,report}));
    await page.close();
  }
}finally{await browser.close();}
