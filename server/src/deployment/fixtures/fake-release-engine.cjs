/* Disposable process-level fake. Records transitions; never invokes Docker,
 * a real network socket, or any external service. */
const fs = require("node:fs");
const crypto = require("node:crypto");
const [tool, ...args] = process.argv.slice(2);
const file = process.env.FAKE_RELEASE_STATE;
const s = JSON.parse(fs.readFileSync(file,"utf8"));
const fail = () => { save(); process.exit(1); };
const save = () => {
  s.maxRunning = Math.max(s.maxRunning || 0, Object.values(s.containers).filter(c => c.running).length);
  fs.writeFileSync(file, JSON.stringify(s));
};
const say = v => { if (v !== undefined) console.log(v); save(); };
const get = key => Object.values(s.containers).find(c => c.id === key || c.name === key);
const rm = c => { delete s.containers[c.name]; };
const flag = name => s.flags[name];
const dataFor = key => args[args.indexOf(key)+1];
const hashEnv = () => crypto.createHash("sha256").update(fs.readFileSync(dataFor("--env-file"))).digest("hex");
const old = "1".repeat(64), fresh = "2".repeat(64), image = "sha256:"+"b".repeat(64);

if (tool === "curl") {
  const current = get("pixeloffice-app");
  if (args.at(-1).endsWith("/api/auth/config")) {
    const marker=fs.existsSync(s.gateDir+"/open");
    const closed=current?.running && current.gate && (!marker || flag("stuckClosedAfterPermit")) && !flag("gateIgnored");
    const normal=!!current?.running && !closed && !flag("badOpenResponse");
    fs.writeFileSync(dataFor("--output"),closed?'{"error":"Office temporarily unavailable.","code":"office_maintenance"}':
      normal?'{"authRequired":true,"company":{"enabled":true}}':'{"unexpected":true}');
    s.trace.push(marker?"probe-open":"probe-gate");
    say(closed?"503":current?.running?"200":"000");
  } else {
    s.trace.push("probe:"+(current?.id === old ? "old" : "candidate"));
    const stoppedAfterOpen=flag("unreadyAfterPermit") && fs.existsSync(s.gateDir+"/open") &&
      s.trace.includes("probe-open");
    say(current?.running && current.ready && !stoppedAfterOpen ? "200" : "503");
  }
} else if (tool === "sleep") {
  save();
} else if (tool === "docker") {
  const [verb, sub] = args;
  if (verb === "context") say(flag("remoteContext")?"ssh://fixture":"unix:///var/run/docker.sock");
  else if (verb === "info") say("fixture");
  else if (verb === "ps") {
    const pattern = dataFor("--filter");
    const name = pattern.slice("name=^/".length,-1);
    say(get(name) ? name : "");
  } else if (verb === "pull") {
    s.trace.push("pull"); if (flag("pullFail")) fail(); say();
  } else if (verb === "image" && sub === "inspect") {
    const ref = args.at(-1);
    if (!s.images[ref]) fail();
    say(s.images[ref]);
  } else if (verb === "container" && sub === "inspect") {
    const c = get(args.at(-1));
    if (!c) fail();
    const format = dataFor("--format");
    if (format === "{{.Id}}") say(c.id);
    else if (format === "{{.Image}}") say(c.image);
    else if (format === "{{.State.Running}}") say(String(c.running));
    else if (format === "{{.Config.Image}}") say(c.ref);
    else if (format.includes(".Config.Env") && format.includes("OFFICE_ADMISSION_GATE_FILE")) {
      say(c.gate ? "OFFICE_ADMISSION_GATE_FILE=/run/pixeloffice-admission/open" : "");
    } else if (format.includes(".Config.Env")) say("OFFICE_DEPLOYMENT_PROFILE="+c.profile);
    else if (format.includes(".Mounts")) say(c.gate ? "bind "+s.gateDir+" false" : "");
    else fail();
  } else if (verb === "port") {
    if (!get(sub)) fail(); say("127.0.0.1:2567");
  } else if (verb === "update") {
    const c = get(args.at(-1));
    if (!c || (flag("restartEnableFail") && args[1]==="--restart=unless-stopped")) fail();
    c.restart = args[1].split("=")[1];
    if (c.restart==="unless-stopped" && flag("stopAfterRestartUpdate")) c.running=false;
    s.trace.push("restart:"+c.id[0]+":"+c.restart); say();
  } else if (verb === "stop") {
    const c = get(args.at(-1));
    if (!c || (flag("stopOldFail") && c.id===old)) fail();
    c.running=false; s.trace.push("stop:"+c.id[0]); say();
  } else if (verb === "rename") {
    const c = get(sub), name=args[2];
    if (!c || get(name)) fail();
    rm(c); c.name=name; s.containers[name]=c; s.trace.push("rename:"+c.id[0]+":"+name); say();
  } else if (verb === "run" && args.includes("--rm")) {
    s.trace.push("preflight"); s.preflightHash=hashEnv();
    s.preflightImage=args[args.indexOf("--entrypoint")+2];
    if (!Object.values(s.images).includes(s.preflightImage)) fail();
    if (!args.includes("--network") || dataFor("--network") !== "none") fail();
    if (flag("editSource")) fs.writeFileSync(s.sourceEnv,"changed after preflight");
    if (flag("preflightFail")) fail();
    say(flag("oldPreflight")?"old-preflight":"PIXEL_OFFICE_ADMISSION_GATE_V1");
  } else if (verb === "run" && args.includes("-d")) {
    s.trace.push("launch");
    s.launchHash=hashEnv();
    if (fs.existsSync(s.gateDir+"/open") ||
        dataFor("--mount") !== "type=bind,source="+s.gateDir+",target=/run/pixeloffice-admission,readonly" ||
        !args.includes("OFFICE_ADMISSION_GATE_FILE=/run/pixeloffice-admission/open")) fail();
    if (flag("launchFailBeforeCreate")) fail();
    const name=dataFor("--name"), ref=args.at(-1);
    if (get(name)) fail();
    s.containers[name]={id:fresh,name,ref,image:flag("wrongImage")?"sha256:"+"c".repeat(64):image,running:true,ready:!flag("notReady"),restart:"no",profile:"enterprise",gate:!flag("wrongGate")};
    fs.writeFileSync(dataFor("--cidfile"),fresh);
    save();
    if (flag("interruptLaunch")) { process.kill(process.ppid,"SIGTERM"); process.exit(0); }
    if (flag("launchFailAfterCreate")) fail();
    say(fresh);
  } else if (verb === "start") {
    const c=get(sub); if (!c || !c.gate || fs.existsSync(s.gateDir+"/open") || flag("rollbackStartFail")) fail();
    s.trace.push("start:"+c.id[0]); c.running=true; c.ready=!flag("rollbackNotReady"); say();
  } else fail();
} else fail();
