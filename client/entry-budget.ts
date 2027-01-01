import { gzipSync } from "node:zlib";

interface Chunk {
  isEntry: boolean;
  fileName: string;
  facadeModuleId: string | null;
  modules: Record<string, unknown>;
  imports: string[];
  code: string;
}

// Byte ceilings include the HTML module entry, shared chunks and the code
// for that route. Allow room to grow without paying for a runtime early.
const stages = [
  { name: "public", routes: ["public-pages"], raw: 55_000, gzip: 22_000 },
  { name: "sign-in", routes: ["office-entry"], raw: 90_000, gzip: 34_000 },
  { name: "Studio sign-in", routes: ["studio/entry"], raw: 110_000, gzip: 40_000 },
  // Allow about 5% over the joined bundle measured with the pending desk,
  // floor recovery and draft comparison changes. Cold routes stay separate.
  { name: "joined", routes: ["office-entry", "main"], raw: 2_100_000, gzip: 550_000 },
];

const optional = /\/(?:node_modules\/(?:livekit-client|react|react-dom|@excalidraw)\/|src\/(?:studio\/workspace|rtc\/managed-media|ui\/whiteboard-excalidraw)\.tsx?$)/;
// The sign-in avatar picker uses two standalone painters, without Phaser.
const gameplay = /\/(?:node_modules\/(?:colyseus\.js|phaser)\/|src\/(?:game\/(?!avatar-art\.ts$|pixels\.ts$)|rtc\/|(?:main|net\/connection|ui\/(?:hud|call-panel|whiteboard))\.ts$))/;
const normalize = (id: string) => id.replaceAll("\\", "/");

/** Follow actual emitted *static* imports. A module shared between chunks or
 * reached by a cycle costs once. Dynamic imports belong to their own stage. */
export function measureEntries(chunks: Chunk[]) {
  const byFile = new Map(chunks.map(chunk => [chunk.fileName, chunk]));
  const entries = chunks.filter(chunk => chunk.isEntry);
  if (!entries.length) throw Error("Missing browser entry");
  return stages.map(stage => {
    const included = new Set(entries);
    for (const route of stage.routes) {
      // Rollup may combine a route and its shared exports without a facade.
      const matches = (id: string) => normalize(id).endsWith("/client/src/" + route + ".ts");
      const root = chunks.find(chunk => chunk.facadeModuleId && matches(chunk.facadeModuleId))
        ?? chunks.find(chunk => Object.keys(chunk.modules).some(matches));
      if (!root) throw Error("Missing route chunk for " + route);
      included.add(root);
    }

    let raw = 0, gzip = 0;
    for (const chunk of included) {
      for (const file of chunk.imports) {
        const dependency = byFile.get(file);
        if (!dependency) throw Error("Unmeasured static dependency " + file);
        included.add(dependency);
      }
      for (const id of Object.keys(chunk.modules).map(normalize)) {
        if (optional.test(id) || (stage.name !== "joined" && gameplay.test(id))) {
          throw Error(stage.name + " loads " + id + " via " + chunk.fileName);
        }
      }
      raw += Buffer.byteLength(chunk.code);
      gzip += gzipSync(chunk.code).length;
    }
    if (raw > stage.raw || gzip > stage.gzip) {
      throw Error(stage.name + " over budget: " + raw + "/" + stage.raw + " raw, " + gzip + "/" + stage.gzip + " gzip");
    }
    return { name: stage.name, raw, gzip, files: included.size };
  });
}
