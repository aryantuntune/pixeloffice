import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const source = fileURLToPath(new URL("../", import.meta.url));

/** Catch a future static or indirect import of the live runtime, including
 * the office HTTP-base helper accidentally moving back into Colyseus. */
function edges(file: string) {
  const imports: string[] = [], dynamic: string[] = [];
  const ast = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const add = (node: ts.Expression | undefined, target: string[]) => {
    if (node && ts.isStringLiteral(node)) target.push(node.text);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const binding = node.importClause?.namedBindings;
      if (!binding || !ts.isNamedImports(binding) || node.importClause?.name ||
          binding.elements.some(element => !element.isTypeOnly)) add(node.moduleSpecifier, imports);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) add(node.moduleSpecifier, imports);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      expect(ts.isStringLiteral(node.arguments[0])).toBe(true);
      add(node.arguments[0], dynamic);
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { imports, dynamic };
}

describe("route dependency boundaries", () => {
  it("loads office and Studio only through separate explicit route branches", () => {
    const dispatcher = resolve(source, "entry.ts");
    const signIn = resolve(source, "office-entry.ts");
    const publicPage = resolve(source, "public-pages.ts");
    expect(edges(dispatcher).dynamic.sort()).toEqual(["./office-entry", "./public-pages", "./studio/entry"]);
    expect(edges(signIn).dynamic).toEqual(["./main"]);
    expect(edges(publicPage).dynamic).toEqual(["./starter-office-sample"]);
    const seen = new Set<string>();
    function walk(file: string) {
      if (seen.has(file)) return;
      seen.add(file);
      expect(file.replaceAll("\\", "/")).not.toMatch(/\/src\/(main\.ts|game\/(index|scene)\.ts|net\/connection\.ts|rtc\/|ui\/(attendance|hud|whiteboard|call-panel|calendar-connect)\.)/);
      const { imports, dynamic } = edges(file);
      const deferred = file === dispatcher || file === signIn || file === publicPage;
      for (const specifier of [...imports, ...(deferred ? [] : dynamic)]) {
        if (!specifier.startsWith(".")) {
          expect(specifier).not.toMatch(/^(phaser|colyseus\.js|livekit-client|@excalidraw\/)/);
        } else if (!specifier.endsWith(".css")) {
          const path = resolve(dirname(file), specifier);
          const next = [path + ".ts", path + ".tsx", resolve(path, "index.ts"), path].find(candidate =>
            existsSync(candidate) && /\.tsx?$/.test(candidate));
          expect(next, specifier).toBeDefined();
          walk(next!);
        }
      }
    }
    walk(dispatcher);
    walk(publicPage);
    walk(signIn);
    // Sign-in draws portraits. The starter-office disclosure and Studio can
    // also share floor art, but only after their own explicit entry points.
    for (const file of seen) {
      expect(file.replaceAll("\\", "/")).not.toMatch(/\/src\/(studio\/|game\/(?!avatar-art\.ts$|pixels\.ts$))/);
    }
    walk(resolve(source, "starter-office-sample.ts"));
    walk(resolve(source, "studio/entry.ts"));
    expect(seen.has(resolve(source, "studio/workspace.ts"))).toBe(true);
  });
});
