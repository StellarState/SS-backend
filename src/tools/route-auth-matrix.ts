import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

/**
 * Builds the authentication-requirement matrix for every route registered in
 * `src/routes/**`, by statically reading each file's Express router calls —
 * not by booting the app — so it works without any of the ~50 optional
 * service dependencies `createApp()` takes.
 *
 * Classification is derived straight from the actual middleware passed to
 * `router.<verb>(path, ...middleware, handler)`, so it can never drift from
 * what the route really does: there is no separate hand-maintained "declared"
 * list to fall out of sync. See `tests/route-auth-matrix.test.ts`, which
 * fails CI whenever this live extraction disagrees with the committed
 * baseline in `docs/route-auth-matrix.json`.
 */

export type AuthClassification = "anonymous" | "authenticated" | "admin";

export interface RouteAuthEntry {
  file: string;
  method: string;
  path: string;
  classification: AuthClassification;
  matchedMiddleware: string[];
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete"]);

const ADMIN_MARKERS = ["requireAdminRole", "createAdminAuthMiddleware", "adminAuthMiddleware"];

const AUTH_MARKERS = [
  "createAuthMiddleware",
  "authMiddleware",
  "requireSeller",
  "requireInvestor",
  "requireRole",
];

const ROUTES_DIR = path.resolve(__dirname, "..", "routes");

function listRouteFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listRouteFiles(full));
    } else if (
      entry.isFile() &&
      /\.ts$/.test(entry.name) &&
      !/\.(test|spec)\.ts$/.test(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

function markerKindOf(callText: string): AuthClassification | null {
  if (ADMIN_MARKERS.some((m) => callText.includes(m))) return "admin";
  if (AUTH_MARKERS.some((m) => callText.includes(m))) return "authenticated";
  return null;
}

/**
 * Within one route file, maps a local identifier (e.g. `authMiddleware` in
 * `const authMiddleware = createAuthMiddleware(authService);`) back to the
 * auth marker its initializer calls, so `router.get("/x", authMiddleware, …)`
 * is classified correctly even though the marker name itself isn't inline.
 */
function collectLocalAliases(sourceFile: ts.SourceFile): Map<string, AuthClassification> {
  const aliases = new Map<string, AuthClassification>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      ts.isCallExpression(node.initializer)
    ) {
      const kind = markerKindOf(node.initializer.getText(sourceFile));
      if (kind) aliases.set(node.name.text, kind);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return aliases;
}

function classifyArgs(
  argTexts: string[],
  aliases: Map<string, AuthClassification>
): { classification: AuthClassification; matched: string[] } {
  let best: AuthClassification = "anonymous";
  const matched: string[] = [];
  const rank: Record<AuthClassification, number> = { anonymous: 0, authenticated: 1, admin: 2 };

  for (const argText of argTexts) {
    const inline = markerKindOf(argText);
    if (inline) {
      matched.push(argText.trim());
      if (rank[inline] > rank[best]) best = inline;
      continue;
    }
    const aliasKind = aliases.get(argText.trim());
    if (aliasKind) {
      matched.push(argText.trim());
      if (rank[aliasKind] > rank[best]) best = aliasKind;
    }
  }

  return { classification: best, matched };
}

/**
 * A blanket `router.use(someMiddleware)` (no path argument) gates every route
 * registered after it on that router — a standard Express pattern used e.g.
 * by `admin.routes.ts` to apply one admin-role check to a whole router up
 * front instead of repeating it on every call. This walks the file in source
 * order and raises a running "gate" classification whenever such a call's
 * middleware text contains a known marker (including markers nested inside
 * an inline wrapper function's body), then applies that gate, together with
 * any per-route middleware, to every subsequent route in the same file.
 *
 * Simplification: the gate is tracked per file, not per literal router
 * instance, and never lowered once raised. Every file in this repo's
 * `src/routes/**` builds exactly one router per factory function, so this
 * holds in practice; it's called out in docs/route-auth-matrix.md as a
 * known limitation rather than silently assumed.
 */
const RANK: Record<AuthClassification, number> = { anonymous: 0, authenticated: 1, admin: 2 };

interface FileExtraction {
  relFile: string;
  routes: {
    pos: number;
    method: string;
    routePath: string;
    perCallRank: number;
    matched: string[];
  }[];
  selfGates: { pos: number; rank: number }[];
  /** `router.use([path,] createFooRouter(...))` sites mounting another route file's router. */
  mounts: { pos: number; targetRelFile: string }[];
}

function resolveImportToRouteFile(
  sourceFile: ts.SourceFile,
  identifierName: string,
  currentFile: string
): string | null {
  let resolved: string | null = null;
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      const hasIt = node.importClause.namedBindings.elements.some(
        (el) => el.name.text === identifierName
      );
      if (hasIt && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text;
        if (spec.startsWith(".")) {
          const candidate = path.resolve(path.dirname(currentFile), spec) + ".ts";
          if (fs.existsSync(candidate)) resolved = candidate;
        }
      }
    }
    if (!resolved) ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return resolved;
}

function extractFromFile(file: string): FileExtraction {
  const text = fs.readFileSync(file, "utf8");
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const aliases = collectLocalAliases(sourceFile);
  const relFile = path.relative(path.resolve(__dirname, "..", ".."), file).replace(/\\/g, "/");

  const routes: FileExtraction["routes"] = [];
  const selfGates: FileExtraction["selfGates"] = [];
  const mounts: FileExtraction["mounts"] = [];

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const member = node.expression.name.text;
      if (
        HTTP_METHODS.has(member) &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        const middlewareArgs = node.arguments.slice(1, -1).map((a) => a.getText(sourceFile));
        const { classification, matched } = classifyArgs(middlewareArgs, aliases);
        routes.push({
          pos: node.getStart(sourceFile),
          method: member.toUpperCase(),
          routePath: node.arguments[0].text,
          perCallRank: RANK[classification],
          matched,
        });
      } else if (member === "use" && node.arguments.length >= 1) {
        // A mount: somewhere in the arguments is a call to an imported router
        // factory (e.g. `createAdminFeesRouter(...)`), optionally wrapped in
        // a lazy-init helper like `lazyRouter(() => createFooRouter(...))`
        // and optionally preceded by a path. Search the whole arguments
        // subtree rather than just the last argument.
        const findFactoryCalls = (n: ts.Node) => {
          if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
            const target = resolveImportToRouteFile(sourceFile, n.expression.text, file);
            if (target) {
              mounts.push({ pos: node.getStart(sourceFile), targetRelFile: target });
            }
          }
          ts.forEachChild(n, findFactoryCalls);
        };
        node.arguments.forEach(findFactoryCalls);
        if (!ts.isStringLiteralLike(node.arguments[0])) {
          const gateText = node.arguments.map((a) => a.getText(sourceFile)).join(", ");
          const kind = markerKindOf(gateText);
          if (kind) selfGates.push({ pos: node.getStart(sourceFile), rank: RANK[kind] });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  return { relFile, routes, selfGates, mounts };
}

/** Max self-gate rank active at `pos` within one file's extraction. */
function selfGateRankAt(extraction: FileExtraction, pos: number): number {
  let r = 0;
  for (const gate of extraction.selfGates) {
    if (gate.pos < pos) r = Math.max(r, gate.rank);
  }
  return r;
}

export function extractRouteAuthMatrix(): RouteAuthEntry[] {
  const files = listRouteFiles(ROUTES_DIR).sort();
  const byAbsPath = new Map<string, FileExtraction>();
  for (const file of files) {
    byAbsPath.set(path.resolve(file), extractFromFile(file));
  }

  // Inherited gate per target file = max, over every site that mounts it, of
  // the mounting file's self-gate rank active at the mount call's position.
  // One level of propagation: sufficient for this repo's one level of
  // sub-router nesting under src/routes/admin/admin.routes.ts.
  const inheritedGate = new Map<string, number>();
  for (const extraction of byAbsPath.values()) {
    for (const mount of extraction.mounts) {
      const gateAtMount = selfGateRankAt(extraction, mount.pos);
      const key = path.resolve(mount.targetRelFile);
      const prev = inheritedGate.get(key) ?? 0;
      inheritedGate.set(key, Math.max(prev, gateAtMount));
    }
  }

  const entries: RouteAuthEntry[] = [];
  for (const [absPath, extraction] of byAbsPath.entries()) {
    const inherited = inheritedGate.get(absPath) ?? 0;
    for (const route of extraction.routes) {
      const selfGate = selfGateRankAt(extraction, route.pos);
      const finalRank = Math.max(route.perCallRank, selfGate, inherited);
      const classification = (Object.keys(RANK) as AuthClassification[]).find(
        (k) => RANK[k] === finalRank
      ) as AuthClassification;
      entries.push({
        file: extraction.relFile,
        method: route.method,
        path: route.routePath,
        classification,
        matchedMiddleware: route.matched,
      });
    }
  }
  entries.sort((a, b) => (a.file + a.method + a.path).localeCompare(b.file + b.method + b.path));
  return entries;
}

if (require.main === module) {
  const matrix = extractRouteAuthMatrix();
  process.stdout.write(JSON.stringify(matrix, null, 2) + "\n");
}
