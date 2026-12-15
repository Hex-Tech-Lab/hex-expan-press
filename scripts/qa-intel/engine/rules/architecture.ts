import { Node, SyntaxKind, VariableDeclarationKind } from "ts-morph";
import type { CallExpression, SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";

function normalizePosixPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/");
}

export const HexagonalBoundaryRule: Rule = {
  name: "hexagonal-boundary-enforcer",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    const isAdapter = filePath.includes("/adapters/");

    if (!isAdapter) {
      source.forEachDescendant((node) => {
        if (Node.isCallExpression(node)) {
          const expression = node.getExpression();
          const text = expression.getText();
          if (text === "getSupabaseClient" || text.endsWith(".getSupabaseClient")) {
            findings.push({
              file: filePath,
              severity: "critical",
              title: "Boundary Violation: Direct Supabase Access",
              why: "Direct DB access outside of /adapters/ violates Hexagonal Lite architecture.",
              fix: "Move this logic into a dedicated Adapter port."
            });
          }
        }
      });
    }
    return findings;
  }
};

export const ComplexityRule: Rule = {
    name: "complexity-monitor",
    check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
      const findings: Finding[] = [];
      const filePath = normalizePosixPath(source.getFilePath());
      if (/\.(test|spec)\.[jt]sx?$/.test(filePath) || filePath.includes("__tests__/")) {
        return findings;
      }
      const lines = source.getText().split(/\r?\n/).length;
      if (lines > 500) {
        findings.push({
            file: filePath,
            severity: "medium",
            title: "Complexity: Monolithic File",
            why: `File exceeds 500 lines (${lines} lines).`,
            fix: "Decompose into smaller, domain-specific modules."
        });
      }
      return findings;
    }
};

export const ErrorTaxonomyRule: Rule = {
  name: "error-taxonomy-audit",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());

    source.forEachDescendant((node) => {
      if (Node.isIfStatement(node)) {
        const condition = node.getExpression().getText();
        if (condition.includes('error') && (condition.includes('!data') || condition.includes('!result'))) {
          const block = node.getThenStatement()?.getText() || '';
          if (block.includes('NotFound')) {
            findings.push({
              file: filePath,
              severity: "high",
              title: "Error Taxonomy: DB errors collapsed into NotFound",
              why: "Database/query errors are returned as NotFound, hiding real failures as missing resources.",
              fix: "Separate error cases: return 'InternalError' (-> 500) for query failures, 'NotFound' (-> 404) only when no rows match."
            });
          }
        }
      }
    });
    return findings;
  }
};

/** `x.split("\n")` with a single or double quoted LF separator. */
function isLfSplit(call: CallExpression): boolean {
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "split") return false;
  const [separator] = call.getArguments();
  return separator !== undefined && Node.isStringLiteral(separator) && separator.getLiteralText() === "\n";
}

/** The split result is trimmed right away: `x.split("\n")[0].trim()` or `x.split("\n").map((l) => l.trim())`. */
function isTrimmedSplit(call: CallExpression): boolean {
  const parent = call.getParent();
  if (Node.isElementAccessExpression(parent)) {
    const access = parent.getParent();
    return Node.isPropertyAccessExpression(access) && access.getName() === "trim";
  }
  if (!Node.isPropertyAccessExpression(parent) || parent.getName() !== "map") return false;
  const mapCall = parent.getParent();
  return Node.isCallExpression(mapCall) && /\.trim\(\)/.test(mapCall.getArguments()[0]?.getText() ?? "");
}

/**
 * The text being split was built by this file (a literal, or a `.join(...)` result), so its line endings are known.
 * An interpolated template or a `let`/`var` can be reassigned to file text, so only a literal, a
 * substitution-free template, or a `const` initialised from one of those counts.
 */
function isSelfProducedText(call: CallExpression): boolean {
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return false;
  let receiver: Node | undefined = callee.getExpression();
  if (Node.isIdentifier(receiver)) {
    const declaration = receiver.getSymbol()?.getValueDeclaration();
    const list = Node.isVariableDeclaration(declaration) ? declaration.getParent() : undefined;
    const isConst = Node.isVariableDeclarationList(list) && list.getDeclarationKind() === VariableDeclarationKind.Const;
    receiver = isConst && Node.isVariableDeclaration(declaration) ? declaration.getInitializer() : undefined;
  }
  if (!receiver) return false;
  if (Node.isStringLiteral(receiver) || Node.isNoSubstitutionTemplateLiteral(receiver)) return true;
  if (!Node.isCallExpression(receiver)) return false;
  const producer = receiver.getExpression();
  return Node.isPropertyAccessExpression(producer) && producer.getName() === "join";
}

/**
 * Splitting an Error.message or stderr/stdout string on LF is safe only when the receiver is CR-normalized first
 * (`err.message.replace(/\r/g, "").split("\n")`). Raw message and subprocess output from CRLF platforms keep a trailing
 * `\r` on the first line, so an unnormalized split is still reported.
 */
function isCrNormalizedSplit(call: CallExpression): boolean {
  const callee = call.getExpression();
  if (!Node.isPropertyAccessExpression(callee)) return false;
  return /\.replace\(\s*\/\\r/.test(callee.getExpression().getText());
}

/** Splitting NDJSON lines that are passed directly to JSON.parse (where trailing CR is valid JSON whitespace). */
function isJsonLinesSplit(call: CallExpression): boolean {
  const enclosingFn = call.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a)) ?? call.getSourceFile();
  const varDecl = call.getFirstAncestorByKind(SyntaxKind.VariableDeclaration);
  if (varDecl) {
    const varName = varDecl.getName();
    const esc = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\b${esc}\\.map\\([\\s\\S]*?JSON\\.parse\\(`).test(enclosingFn.getText())) return true;
  }
  let cur: Node | undefined = call.getParent();
  while (cur && !Node.isStatement(cur)) {
    if (Node.isCallExpression(cur) && /\.map\([\s\S]*?JSON\.parse\(/.test(cur.getText())) return true;
    cur = cur.getParent();
  }
  return false;
}

export const CrossPlatformRule: Rule = {
  name: "cross-platform-compatibility",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    if (/\.(test|spec)\.[jt]sx?$/.test(filePath) || filePath.includes("__tests__/")) {
      return findings;
    }

    const lfSplitMatches = source
      .getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((call) => isLfSplit(call) && !isTrimmedSplit(call) && !isSelfProducedText(call) && !isCrNormalizedSplit(call) && !isJsonLinesSplit(call));
    if (lfSplitMatches.length > 0) {
      findings.push({
        file: filePath,
        severity: "medium",
        title: "Cross-Platform: LF-only string splitting",
        why: `${lfSplitMatches.length} instance(s) of .split('\\n') detected. CRLF line endings (Windows) will not be handled.`,
        fix: "Replace .split('\\n') with .split(/\\r?\\n/) for cross-platform compatibility."
      });
    }
    return findings;
  }
};

export const SchemaContractRule: Rule = {
  name: "schema-contract-audit",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    const text = source.getText();

    if (!text.includes('.refine(') || !text.includes('z.object({')) {
      return findings;
    }

    // Collect the wrapping calls that surround a .refine() call, e.g. .optional() or .default() in
    // z.number().refine(fn).optional(). Zod short-circuits these, so the refine never sees an absent value.
    // Calls BEFORE .refine() are not collected here: they decide what the refine receives (see preRefineMethods).
    function collectWrapperMethods(callExpr: import("ts-morph").CallExpression): string[] {
      const methods: string[] = [];
      const MAX_DEPTH = 15;

      // Walk UP through ancestor PropertyAccessExpression → CallExpression chains
      let current: import("ts-morph").Node = callExpr;
      let depth = 0;
      while (current.getParent() && depth < MAX_DEPTH) {
        const parent = current.getParent();
        if (Node.isPropertyAccessExpression(parent)) {
          methods.push(parent.getName());
          const grandParent = parent.getParent();
          if (Node.isCallExpression(grandParent)) {
            current = grandParent;
            depth++;
            continue;
          }
        }
        break;
      }

      return methods;
    }

    // Strict required bases (z.number(), z.string(), z.tuple(), z.record(), ...) reject a missing value before any
    // .refine() runs, so a refinement on them adds no new rejection path for absent input. Verified against zod 4.6.6.
    // z.literal(undefined) is the exception: its refine does run on absent input (see literalAcceptsUndefined).
    const STRICT_REQUIRED_BASES = new Set([
      'number', 'string', 'boolean', 'bigint', 'date', 'literal', 'enum', 'nativeEnum', 'array', 'object',
      'tuple', 'record', 'map', 'set', 'strictObject', 'null', 'never',
    ]);
    // The z.<base>(...) call at the root of a chain, so its arguments can be read (e.g. the undefined in z.literal(undefined)).
    const rootZCall = (callExpr: import("ts-morph").CallExpression): import("ts-morph").CallExpression | null => {
      let current: import("ts-morph").CallExpression = callExpr;
      for (let depth = 0; depth < 15; depth++) {
        const expr = current.getExpression();
        if (!Node.isPropertyAccessExpression(expr)) return null;
        const obj = expr.getExpression();
        if (Node.isCallExpression(obj)) {
          current = obj;
          continue;
        }
        return Node.isIdentifier(obj) && obj.getText() === 'z' ? current : null;
      }
      return null;
    };
    // The schema constructor at the root of a chain, e.g. 'number' for z.number().finite().refine(...).
    // Every call in a method chain, outermost first: z.string().optional().refine(fn) gives [refine, optional, string].
    const chainCalls = (callExpr: import("ts-morph").CallExpression): import("ts-morph").CallExpression[] => {
      const calls: import("ts-morph").CallExpression[] = [];
      let current: import("ts-morph").CallExpression | undefined = callExpr;
      for (let depth = 0; current && depth < 15; depth++) {
        calls.push(current);
        const expr = current.getExpression();
        if (!Node.isPropertyAccessExpression(expr)) break;
        const obj = expr.getExpression();
        current = Node.isCallExpression(obj) ? obj : undefined;
      }
      return calls;
    };
    const methodName = (call: import("ts-morph").CallExpression): string => {
      const expr = call.getExpression();
      return Node.isPropertyAccessExpression(expr) ? expr.getName() : '';
    };
    // Modifiers that let the refine receive an absent value (undefined, or a fallback/default the refine then judges).
    const ABSENT_MODIFIERS = new Set(['optional', 'nullish', 'default', 'catch']);
    // Constructors whose accepted values include undefined.
    const ABSENT_CONSTRUCTORS = new Set(['undefined', 'void', 'any', 'unknown']);
    // The initializer of a const binding. let and var may be reassigned after their initializer, so they do not describe the value.
    const constInitializer = (ident: import("ts-morph").Identifier): import("ts-morph").Node | undefined => {
      const declaration = ident.getSymbol()?.getValueDeclaration();
      if (!declaration || !Node.isVariableDeclaration(declaration)) return undefined;
      if (declaration.getVariableStatement()?.getDeclarationKind() !== VariableDeclarationKind.Const) return undefined;
      return declaration.getInitializer();
    };
    // Whether a z.literal() argument may be undefined. `undefined`, any `void <expr>` and a const bound to one of them are undefined
    // (verified: z.literal(void 0) and z.literal(undefined) both reach their refine with undefined on zod 4.6.6). Literal values are
    // not. Anything else (an import, a parameter, a member access) may be undefined, so the rule keeps the finding.
    const literalMayBeUndefined = (node: import("ts-morph").Node, depth = 0): boolean => {
      if (depth > 4) return true;
      const inner = Node.isParenthesizedExpression(node) ? node.getExpression() : node;
      if (Node.isVoidExpression(inner)) return true;
      if (Node.isIdentifier(inner)) {
        if (inner.getText() === 'undefined') return true;
        const initializer = constInitializer(inner);
        return initializer === undefined || literalMayBeUndefined(initializer, depth + 1);
      }
      return !(
        Node.isStringLiteral(inner) ||
        Node.isNoSubstitutionTemplateLiteral(inner) ||
        Node.isNumericLiteral(inner) ||
        inner.getKind() === SyntaxKind.BigIntLiteral ||
        (Node.isPrefixUnaryExpression(inner) &&
          (Node.isNumericLiteral(inner.getOperand()) || inner.getOperand().getKind() === SyntaxKind.BigIntLiteral)) ||
        inner.getKind() === SyntaxKind.TrueKeyword ||
        inner.getKind() === SyntaxKind.FalseKeyword ||
        inner.getKind() === SyntaxKind.NullKeyword
      );
    };
    // Resolves a schema expression to its z.<base>(...) call: an inline call directly, a const alias through its initializer.
    // Returns null for anything unresolvable (imports, parameters, let and var), which callers treat conservatively.
    const resolveSchemaCall = (
      expr: import("ts-morph").Node,
      seen: Set<import("ts-morph").Node> = new Set(),
    ): import("ts-morph").CallExpression | null => {
      if (Node.isCallExpression(expr)) return expr;
      if (!Node.isIdentifier(expr)) return null;
      const initializer = constInitializer(expr);
      if (!initializer || seen.has(initializer)) return null;
      seen.add(initializer);
      return resolveSchemaCall(initializer, seen);
    };
    // The base name of a z.<base>(...) constructor call, or null for any other call. z.coerce.string() (its object is z.coerce,
    // not z), maybe.string() and custom methods are not the constructors the classifier's tables describe.
    const zConstructorName = (call: import("ts-morph").CallExpression): string | null => {
      const expr = call.getExpression();
      if (!Node.isPropertyAccessExpression(expr)) return null;
      const obj = expr.getExpression();
      return Node.isIdentifier(obj) && obj.getText() === 'z' ? expr.getName() : null;
    };
    // Whether a schema expression (an .or() branch, or a member of z.union([...])) can accept an absent value.
    // Unresolvable branches are assumed to accept it: the rule must not clear a field it cannot prove strict.
    const acceptsAbsentSchema = (expr: import("ts-morph").Node, depth = 0): boolean => {
      if (depth > 4) return true;
      const resolved = resolveSchemaCall(expr);
      if (!resolved) return true;
      const calls = chainCalls(resolved);
      const root = calls[calls.length - 1];
      const rootName = zConstructorName(root);
      if (rootName === null) return true;
      if (calls.some((c) => ABSENT_MODIFIERS.has(methodName(c)))) return true;
      // A prefault whose fallback parses is substituted for the absent value, so the branch accepts it (the fallback rule is shared
      // with the refine path below).
      if (calls.some((c) => methodName(c) === 'prefault' && prefaultFallbackParses(c))) return true;
      // A chained .or() accepts absent input when one of its branches does: z.string().or(z.undefined()) accepts it.
      if (calls.some((c) => methodName(c) === 'or' && c.getArguments().some((arg) => acceptsAbsentSchema(arg, depth + 1)))) return true;
      if (ABSENT_CONSTRUCTORS.has(rootName)) return true;
      if (rootName === 'literal') return root.getArguments().some((arg) => literalMayBeUndefined(arg));
      if (rootName === 'union') {
        const members = root.getArguments()[0];
        if (!Node.isArrayLiteralExpression(members)) return true;
        return members.getElements().some((el) => acceptsAbsentSchema(el, depth + 1));
      }
      // Only a base the classifier knows rejects an omitted value is strict. Any other constructor (z.custom(), z.lazy(), z.email())
      // may accept it, so it keeps the finding (verified: z.null().or(z.custom()) reaches its refine with undefined).
      return !STRICT_REQUIRED_BASES.has(rootName);
    };
    // True only when the schema provably rejects an absent value before any refine: a strict base, a literal without
    // undefined, a union whose every member rejects, or an .or() whose every branch rejects. Any absent-admitting
    // modifier or prefault makes the refine reachable, so those return false.
    const rejectsAbsentSchema = (expr: import("ts-morph").Node, depth = 0): boolean => {
      if (depth > 4) return false;
      const resolved = resolveSchemaCall(expr);
      if (!resolved) return false;
      const calls = chainCalls(resolved);
      if (calls.some((c) => ABSENT_MODIFIERS.has(methodName(c)))) return false;
      const root = calls[calls.length - 1];
      const rootName = zConstructorName(root);
      if (rootName === null) return false;
      // A prefault whose fallback parses is substituted for the absent value, so the branch admits it. One whose fallback fails the
      // base parse rejects it before the refine (verified: z.number().prefault(Number.NaN) never reaches the refine).
      if (calls.some((c) => methodName(c) === 'prefault' && prefaultFallbackParses(c))) return false;
      for (const orCall of calls.filter((c) => methodName(c) === 'or')) {
        if (!orCall.getArguments().every((arg) => rejectsAbsentSchema(arg, depth + 1))) return false;
      }
      if (ABSENT_CONSTRUCTORS.has(rootName)) return false;
      if (rootName === 'literal') return !root.getArguments().some((arg) => literalMayBeUndefined(arg));
      if (rootName === 'union') {
        const members = root.getArguments()[0];
        return Node.isArrayLiteralExpression(members) &&
          members.getElements().length > 0 &&
          members.getElements().every((el) => rejectsAbsentSchema(el, depth + 1));
      }
      return STRICT_REQUIRED_BASES.has(rootName);
    };
    // The kind of a literal prefault fallback, read from its AST and never its text: 'x'.length is a number and 1 + 'x' is not a
    // string. 'nan' is separate from 'number' because z.number() rejects NaN. Parentheses and type assertions are unwrapped.
    // Any other expression is unclassified (null), and the caller keeps the finding.
    type FallbackKind = 'string' | 'number' | 'nan' | 'boolean';
    const fallbackKind = (node: import("ts-morph").Node): FallbackKind | null => {
      let inner = node;
      for (let i = 0; i < 8; i++) {
        if (!(Node.isParenthesizedExpression(inner) || Node.isAsExpression(inner) ||
          Node.isSatisfiesExpression(inner) || Node.isNonNullExpression(inner))) break;
        inner = inner.getExpression();
      }
      if (Node.isStringLiteral(inner) || Node.isNoSubstitutionTemplateLiteral(inner)) return 'string';
      if (Node.isNumericLiteral(inner)) return 'number';
      if (Node.isPrefixUnaryExpression(inner)) {
        const operator = inner.getOperatorToken();
        if ((operator === SyntaxKind.MinusToken || operator === SyntaxKind.PlusToken) && Node.isNumericLiteral(inner.getOperand())) {
          return 'number';
        }
      }
      if (inner.getKind() === SyntaxKind.TrueKeyword || inner.getKind() === SyntaxKind.FalseKeyword) return 'boolean';
      // NaN and Number.NaN count only when they resolve to the globals. A local binding of either name (for example
      // `const Number = { NaN: 1 }`) is a number, so it is left unclassified and the finding stands.
      const boundLocally = (ident: import("ts-morph").Node): boolean =>
        (ident.getSymbol()?.getDeclarations() ?? []).some((decl) => !decl.getSourceFile().isDeclarationFile());
      if (Node.isIdentifier(inner) && inner.getText() === 'NaN' && !boundLocally(inner)) return 'nan';
      if (Node.isPropertyAccessExpression(inner) && inner.getName() === 'NaN') {
        const receiver = inner.getExpression();
        if (Node.isIdentifier(receiver) && receiver.getText() === 'Number' && !boundLocally(receiver)) return 'nan';
      }
      return null;
    };
    // The one fallback kind each base accepts. A base rejects every other kind before any refine runs.
    const BASE_ACCEPTED_KIND = new Map<string, FallbackKind>([['number', 'number'], ['string', 'string'], ['boolean', 'boolean']]);
    // Whether a schema definitely rejects a fallback of this kind: its root base (or every member of its root union) rejects the kind,
    // and every .or() branch rejects it too. A .catch() turns a rejection into a fallback, so it leaves the schema undecided.
    const definitelyRejectsKind = (expr: import("ts-morph").Node, kind: FallbackKind, depth = 0): boolean => {
      if (depth > 4) return false;
      const resolved = resolveSchemaCall(expr);
      if (!resolved) return false;
      const calls = chainCalls(resolved);
      if (calls.some((c) => methodName(c) === 'catch')) return false;
      const root = calls[calls.length - 1];
      const rootName = zConstructorName(root);
      if (rootName === null) return false;
      let rootRejects: boolean;
      if (rootName === 'union') {
        const members = root.getArguments()[0];
        rootRejects = Node.isArrayLiteralExpression(members) &&
          members.getElements().length > 0 &&
          members.getElements().every((el) => definitelyRejectsKind(el, kind, depth + 1));
      } else {
        const accepted = BASE_ACCEPTED_KIND.get(rootName);
        rootRejects = accepted !== undefined && accepted !== kind;
      }
      if (!rootRejects) return false;
      return calls
        .filter((c) => methodName(c) === 'or')
        .every((orCall) => orCall.getArguments().every((arg) => definitelyRejectsKind(arg, kind, depth + 1)));
    };
    // Whether a prefault's fallback is parsed, given the schema it wraps (the expression before .prefault(), .or() branches included).
    // A prefault fallback that the wrapped schema definitely rejects fails before the refine runs, so the refine never sees it
    // (verified on zod 4.6.6: z.number().prefault(Number.NaN).refine(fn) and z.union([z.number().or(z.string()).prefault('x'), ...])
    // behave as this rule states). Anything the rule cannot prove rejected is assumed to parse, which keeps the finding.
    const prefaultFallbackParses = (prefault: import("ts-morph").CallExpression): boolean => {
      const fallback = prefault.getArguments()[0];
      if (!fallback) return true;
      const kind = fallbackKind(fallback);
      if (kind === null) return true;
      const target = prefault.getExpression();
      if (!Node.isPropertyAccessExpression(target)) return true;
      return !definitelyRejectsKind(target.getExpression(), kind);
    };

    const chainBaseName = (callExpr: import("ts-morph").CallExpression): string | null => {
      const MAX_CHAIN_DEPTH = 15;
      let expr: import("ts-morph").Node = callExpr.getExpression();
      let depth = 0;
      while (Node.isPropertyAccessExpression(expr) && depth < MAX_CHAIN_DEPTH) {
        const obj = expr.getExpression();
        if (Node.isCallExpression(obj)) {
          expr = obj.getExpression();
          depth++;
          continue;
        }
        return Node.isIdentifier(obj) && obj.getText() === 'z' ? expr.getName() : null;
      }
      return null;
    };

    source.forEachDescendant((node) => {
      if (Node.isCallExpression(node)) {
        const expr = node.getExpression();
        if (Node.isPropertyAccessExpression(expr) && expr.getName() === 'refine') {
          // Only flag field-level refinements inside z.object({}) properties,
          // not schema-level .refine() on the entire z.object({}) return value
          const inObjectProperty = node.getFirstAncestorByKind(
            SyntaxKind.PropertyAssignment as unknown as import("ts-morph").SyntaxKind
          );
          if (!inObjectProperty) return;

          // .optional() or .default() AFTER .refine() guarantees the refine never runs on a missing value (zod short-circuits),
          // so the request is not rejected for a missing field. The same methods BEFORE .refine() do not: the refine receives
          // undefined (optional) or the default and may reject or throw on it (see acceptsAbsent below).
          const hasGuarantee = collectWrapperMethods(node).some((m) => m === 'optional' || m === 'default');
          const base = chainBaseName(node);
          // Calls BEFORE .refine() decide what the refine receives. Verified against zod 4.6.6 on an omitted field:
          // - optional / nullish: the refine runs with undefined. A boolean false does not reject, but a refine that
          //   dereferences its input throws, so the path is kept.
          // - default / catch: the refine runs with the default or fallback and judges it.
          // - prefault: the refine runs with the parsed fallback, unless the base rejects the fallback first (see prefaultFallbackParses).
          // - or: the refine runs when a branch accepts undefined (see acceptsAbsentSchema). z.or(z.null()) does not.
          // Wrappers after .refine() (zod short-circuits) and transform or pipe keep the exemption.
          const acceptsAbsent = chainCalls(node).slice(1).some((call) => {
            const name = methodName(call);
            if (name === 'prefault') return prefaultFallbackParses(call);
            if (name === 'or') return call.getArguments().some((arg) => acceptsAbsentSchema(arg));
            return ABSENT_MODIFIERS.has(name);
          });
          const root = rootZCall(node);
          const literalAcceptsUndefined = base === 'literal' && (root?.getArguments() ?? []).some((arg) => literalMayBeUndefined(arg));
          // A root union is strict when every member rejects absent input (verified: z.union([z.string(), z.number()]).refine
          // never runs for an omitted field). Its base name is 'union', which is not in STRICT_REQUIRED_BASES, so it is checked here.
          const rootUnionIsStrict = base === 'union' && root !== null && rejectsAbsentSchema(root);
          const strictRequired =
            ((base !== null && STRICT_REQUIRED_BASES.has(base)) || rootUnionIsStrict) &&
            !acceptsAbsent &&
            !literalAcceptsUndefined;
          if (!hasGuarantee && !strictRequired) {
            findings.push({
              file: filePath,
              severity: "critical",
              title: "Schema: Refinement on required field may reject valid requests",
              why: "z.refine() used without .optional() or .default() on the chained field. If a caller doesn't send this field, the entire request is rejected with 400.",
              fix: "Add .optional() or .default() before .refine() if the field isn't guaranteed from all call paths: .refine(...).optional()"
            });
          }
        }
      }
    });

    return findings;
  }
};

export const RedundantValidationRule: Rule = {
  name: "redundant-validation-detector",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    const text = source.getText();

    if (text.includes('.min(') && text.includes('.max(') && text.includes('z.object({')) {
      const hasManualRange = text.match(/if\s*\([^)]*(?:<|>)\s*\d+[^)]*\)/g);
      const zodMin = text.match(/\.min\(\d+\)/g);
      if (hasManualRange && zodMin) {
        findings.push({
          file: filePath,
          severity: "medium",
          title: "Validation: Manual range check duplicates Zod schema",
          why: "Zod already enforces .min()/.max() bounds. Manual if-check after schema parse is redundant and can drift.",
          fix: "Remove manual range validation after schema.safeParse() — Zod handles it. Keep only post-parse semantic checks."
        });
      }
    }
    return findings;
  }
};

export const WorkflowRule: Rule = {
  name: "workflow-safety-check",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());

    // `exec` is a process call only when it comes from child_process; RegExp.prototype.exec is not.
    const execNames = new Set<string>();
    const childProcessNamespaces = new Set<string>();
    for (const decl of source.getImportDeclarations()) {
      if (!/^(node:)?child_process$/.test(decl.getModuleSpecifierValue())) continue;
      for (const named of decl.getNamedImports()) {
        if (named.getName() === "exec") execNames.add(named.getAliasNode()?.getText() ?? "exec");
      }
      const namespace = decl.getNamespaceImport() ?? decl.getDefaultImport();
      if (namespace) childProcessNamespaces.add(namespace.getText());
    }
    // require("child_process") binds the same module: a namespace (`const cp = require(...)`) or a destructured exec.
    for (const call of source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() !== "require") continue;
      const [spec] = call.getArguments();
      if (!spec || !Node.isStringLiteral(spec) || !/^(node:)?child_process$/.test(spec.getLiteralValue())) continue;
      const binding = call.getParent();
      if (!Node.isVariableDeclaration(binding)) continue;
      const name = binding.getNameNode();
      if (Node.isIdentifier(name)) {
        childProcessNamespaces.add(name.getText());
      } else if (Node.isObjectBindingPattern(name)) {
        for (const element of name.getElements()) {
          if ((element.getPropertyNameNode()?.getText() ?? element.getName()) === "exec") execNames.add(element.getName());
        }
      }
    }
    const isChildProcessExec = (text: string): boolean =>
      execNames.has(text) || [...childProcessNamespaces].some((ns) => text === `${ns}.exec`);

    source.forEachDescendant((node) => {
      if (Node.isCallExpression(node)) {
        const expr = node.getExpression();
        const text = expr.getText();

        const isNamed = (names: string[]): boolean => names.some(name => text === name || text.endsWith(`.${name}`));
        // An aliased or destructured exec (`exec as run`) is matched by its binding name too.
        const isIOCall = isNamed(["fetch", "writeFile", "exec", "execSync"]) || isChildProcessExec(text);
        // fetch holds no resource a finally block would release, and synchronous execSync blocks until exit with no open handle.
        const needsFinally = isChildProcessExec(text) || isNamed(["writeFile"]);

        if (isIOCall) {
          const tryStatement = node.getFirstAncestorByKind(SyntaxKind.TryStatement);
          const hasFinally = tryStatement?.getFinallyBlock();

          if (needsFinally && !hasFinally) {
            findings.push({
              file: filePath,
              severity: "medium",
              title: "Workflow: Missing finally block for I/O",
              why: `Risky I/O call '${text}' detected without an explicit finally block.`,
              fix: "Ensure all I/O operations are wrapped in a try/finally block to guarantee resource cleanup."
            });
          }

          const type = node.getType();
          if (type.getText().includes("Promise") || type.getSymbol()?.getName() === "Promise") {
             const parent = node.getParent();
             if (parent && !Node.isAwaitExpression(parent) && !Node.isReturnStatement(parent) && !Node.isYieldExpression(parent)) {
                if (Node.isExpressionStatement(parent)) {
                   findings.push({
                     file: filePath,
                     severity: "high",
                     title: "Workflow: Unawaited Promise",
                     why: `Loose unawaited promise detected for I/O call '${text}'.`,
                     fix: "Await the promise or explicitly handle it to avoid race conditions or floating promises."
                   });
                }
             }
          }
        }
      }
    });
    return findings;
  }
};

export const TranscriptUnsafeAccessRule: Rule = {
  name: "transcript-unsafe-access",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    if (!filePath.includes('Transcript') && !filePath.includes('transcript')) return findings;

    const text = source.getText();
    const deepChains = text.match(/results\[0\]\.\w+\.\w+\.\w+/g) || [];
    if (deepChains.length > 0) {
      findings.push({
        file: filePath,
        severity: "high",
        title: "Transcript: Unsafe deep property chain access",
        why: "results[0].content.auto_generated.en.events — any intermediate can be undefined. Causes TypeError on unexpected API shapes.",
        fix: "Use optional chaining: results?.[0]?.content?.auto_generated?.[lang]?.events ?? fallback"
      });
    }
    return findings;
  }
};

export const HardcodedDomainLogicRule: Rule = {
  name: "hardcoded-domain-logic",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    const text = source.getText();

    const hardcodedPersonas = text.match(/['"]?(?:detailed|balanced|brief|academic|casual)['"]?\s*[,:]\s*['"]?(?:detailed|balanced|brief|academic|casual)['"]?/g);
    if (hardcodedPersonas && filePath.includes('persona')) {
      findings.push({
        file: filePath,
        severity: "medium",
        title: "Domain: Hardcoded persona list may drift from actual personas",
        why: "isValidPersona() uses a hardcoded array. When new personas are added to UCI PersonaConfig, this must be manually updated.",
        fix: "Import persona list from UCI PersonaConfig or derive from a shared constant."
      });
    }
    return findings;
  }
};

export const StateSyncRule: Rule = {
  name: "state-sync-audit",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    const text = source.getText();

    if (text.includes('setUrl') && (filePath.includes('store') || filePath.includes('Store'))) {
      const hasSetIsValid = text.includes('setIsValid') || text.includes('isValid:');
      if (!hasSetIsValid) {
        findings.push({
          file: filePath,
          severity: "medium",
          title: "State: setUrl doesn't sync isValid state",
          why: "setUrl() updates URL string but doesn't update isValid. Derived state drifts from source state.",
          fix: "Derive isValid from url inside the store, or call setIsValid in the same setter."
        });
      }
    }
    return findings;
  }
};

export const GraphAwareBoundaryRule: Rule = {
  name: "graph-aware-boundary",
  scope: "file",
  check: (ctx: RuleContext) => {
    const source = ctx.ast as SourceFile;
    const findings: Finding[] = [];
    const filePath = normalizePosixPath(source.getFilePath());
    
    // Graph boundary checks: only run on domain/usecases files to ensure they don't depend on raw infrastructure
    if (!filePath.includes('/domain/') && !filePath.includes('/usecases/')) {
      return findings;
    }

    const imports = source.getImportDeclarations()
      .map((d) => d.getModuleSpecifierSourceFile()?.getFilePath() || d.getModuleSpecifierValue())
      .filter((p): p is string => Boolean(p))
      .map(normalizePosixPath);

    for (const imp of imports) {
      if (imp.includes("/adapters/") && (imp.includes("supabase") || imp.includes("db") || imp.includes("postgres"))) {
        findings.push({
          file: filePath,
          severity: "critical",
          title: "Boundary Violation: Domain relies on DB infrastructure in dependency graph",
          why: `Domain layer file ${filePath} has a direct dependency on adapter file ${imp}.`,
          fix: "Decouple domain from concrete adapters. Put adapter behind a port interface."
        });
      }
    }

    return findings;
  }
};

