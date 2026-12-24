/**
 * Rules mined from the reviews of PRs #199 to #221 (December 2026).
 * Lessons: docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P32-P46. Vectors: scripts/lessons/vectors.ts.
 *
 * Each rule was run on the version that had the mistake, and fires there. Two drafts were dropped because it did not: a Map that never
 * shrinks and a schedule without a fixed id were never in our code. Precision comes first, so every rule lists what it misses.
 * The lessons with no rule here (a guard skipped on an early return, metadata shared by all buyers used as proof of one
 * buyer's consent, a setting no code can honour) depend on meaning, not shape: reviewers still check those. The scanner skips its
 * own files, so a rule about how its baseline is written could never fire: tests cover that instead.
 */
import { Node, SyntaxKind } from "ts-morph";
import type { SourceFile } from "ts-morph";
import type { Finding } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOf } from "../domain/match";
import { normalizePosixPath } from "../infra/PosixPath";

type Text = Pick<Finding, "severity" | "title" | "why" | "fix">;

const isTestFile = (path: string): boolean => /(^|\/)(__tests__|tests?|e2e)\/|\.(test|spec)\.tsx?$/.test(path);

const finding = (ctx: RuleContext, node: Node, text: Text): Finding => ({
  file: normalizePosixPath(ctx.filePath),
  ...text,
  match: matchOf(node.getFirstAncestor((a) => Node.isStatement(a)) ?? node),
});

/** The nearest function around a node, or the whole file. */
const functionAround = (node: Node): Node =>
  node.getFirstAncestor((a) => Node.isFunctionLikeDeclaration(a) || Node.isFunctionExpression(a)) ?? node.getSourceFile();

const ORDERS = new Set<SyntaxKind>([
  SyntaxKind.LessThanToken,
  SyntaxKind.LessThanEqualsToken,
  SyntaxKind.GreaterThanToken,
  SyntaxKind.GreaterThanEqualsToken,
  SyntaxKind.MinusToken,
]);
/** The variables an expression reads, without the functions it calls: `named(left)` reads left. */
const variablesIn = (node: Node): string[] =>
  [node, ...node.getDescendants()]
    .filter((d) => Node.isIdentifier(d))
    .filter((d) => {
      const parent = d.getParent();
      return !(Node.isCallExpression(parent) && parent.getExpression() === d) && !(Node.isPropertyAccessExpression(parent) && parent.getNameNode() === d);
    })
    .map((d) => d.getText());
/** The value inside a plain conversion: `Number(a.amount)` is about a.amount. */
const unconverted = (node: Node): Node =>
  Node.isCallExpression(node) && /^(Number|parseFloat|Number\.parseFloat|BigInt)$/.test(node.getExpression().getText()) && node.getArguments().length > 0
    ? node.getArguments()[0]
    : node;
const EQUALITY = new Set<SyntaxKind>([SyntaxKind.EqualsEqualsEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken]);

/**
 * PR #220: two refund notices were ordered by the number alone, although they can name two currencies.
 * Flags the same amount property of two objects, ordered or subtracted, when nothing earlier on the way there compares the
 * currencies of those two. A currency compared later, or used only as a tie-break, does not count: that is how the mistake looked.
 * Gaps: a caller that checks the currencies first is not seen, so such code needs a reviewed entry in the baseline; and what the code
 * does with an earlier comparison is not read, so one that is only logged counts as a check.
 */
export const AmountOrderedWithoutCurrencyRule: Rule = {
  name: "lessons-20261224-amount-ordered-without-currency",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    for (const node of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (!ORDERS.has(node.getOperatorToken().getKind())) continue;
      const [left, right] = [unconverted(node.getLeft()), unconverted(node.getRight())];
      if (!Node.isPropertyAccessExpression(left) || !Node.isPropertyAccessExpression(right)) continue;
      const field = left.getName();
      if (field !== right.getName() || !/(^|_)amount(_|$)|Amount/.test(field) || /usd|eur/i.test(field)) continue;
      if (left.getExpression().getText() === right.getExpression().getText()) continue;
      const [leftNames, rightNames] = [variablesIn(left.getExpression()), variablesIn(right.getExpression())];
      const currencyComparedFirst = functionAround(node).getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) => {
        if (b.getEnd() > node.getStart() || !EQUALITY.has(b.getOperatorToken().getKind()) || !/currency/i.test(b.getText())) return false;
        const names = variablesIn(b);
        const aboutBoth = leftNames.some((name) => names.includes(name)) && rightNames.some((name) => names.includes(name));
        const block = b.getFirstAncestor((a) => Node.isBlock(a) || Node.isSourceFile(a));
        return aboutBoth && block !== undefined && node.getAncestors().includes(block);
      });
      if (currencyComparedFirst) continue;
      findings.push(finding(ctx, node, {
        severity: "high",
        title: `Money ordered without comparing its currency first: ${field}`,
        why: "Two amounts in different currencies have no order. Ordering the numbers can call a partial refund full, or a full one partial (PR #220).",
        fix: "Compare the currencies first. When they differ, treat the result as unknown and report it.",
      }));
    }
    return findings;
  },
};

/** What a write is called here. */
const WRITE = /\b(save|persist|insert|upsert|update|store|record|mark)\w*\s*\(/i;

/**
 * PR #219: the buyer's contact was saved inside a catch. When that save failed too, the failure was only logged and the final
 * refusal was rethrown, so the provider never retried and the contact was lost.
 * Flags a catch that ends with a throw and, before it, awaits a write whose own failure neither throws nor returns: as
 * `await save().catch(log)` or as a nested try.
 * Gaps: only the names in WRITE count, and a helper that hides the failure itself is not followed. A client that returns its error
 * (`{ error }`) instead of throwing it is not read, nor is a catch that returns a final answer instead of rethrowing. A handler from
 * another file is flagged, because it cannot be read here.
 */
export const WriteFailureHiddenBeforeRethrowRule: Rule = {
  name: "lessons-20261224-write-failure-hidden-before-rethrow",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    /** Whether this code throws, or rejects. With `orReturns`, leaving the function counts too. A callback inside it does not count. */
    const passesOn = (body: Node, orReturns: boolean): boolean => {
      const owner = Node.isBlock(body) ? functionAround(body) : undefined;
      return [body, ...body.getDescendants()].some((d) =>
        (owner === undefined || functionAround(d) === owner) &&
        (Node.isThrowStatement(d) || (orReturns && Node.isReturnStatement(d)) || (Node.isCallExpression(d) && d.getExpression().getText() === "Promise.reject")));
    };
    /** The function a handler is, or names in the same file. */
    const handlerBody = (handler: Node | undefined): Node | undefined => {
      if (Node.isArrowFunction(handler) || Node.isFunctionExpression(handler) || Node.isFunctionDeclaration(handler)) return handler.getBody();
      if (!Node.isIdentifier(handler)) return undefined;
      const declared = handler.getSymbol()?.getDeclarations()[0];
      return handlerBody(Node.isVariableDeclaration(declared) ? declared.getInitializer() : Node.isFunctionDeclaration(declared) ? declared : undefined);
    };
    // A value returned from a .catch() handler settles the promise as a success, so only a throw or a rejection passes the failure on.
    const hiddenByCall = (node: Node): boolean => {
      if (!Node.isCallExpression(node) || !Node.isAwaitExpression(node.getParent())) return false;
      const target = node.getExpression();
      if (!Node.isPropertyAccessExpression(target) || target.getName() !== "catch" || !WRITE.test(target.getExpression().getText())) return false;
      const handler = node.getArguments()[0];
      // Without a handler the failure passes through unchanged.
      if (handler === undefined || /^(undefined|null)$/.test(handler.getText())) return false;
      const body = handlerBody(handler);
      return body === undefined || !passesOn(body, false);
    };
    const hiddenByTry = (node: Node): boolean => {
      if (!Node.isTryStatement(node)) return false;
      const inner = node.getCatchClause();
      return inner !== undefined && !passesOn(inner.getBlock(), true) &&
        node.getTryBlock().getDescendantsOfKind(SyntaxKind.AwaitExpression).some((a) => WRITE.test(a.getExpression().getText()));
    };
    for (const outer of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.CatchClause)) {
      const block = outer.getBlock();
      if (!Node.isThrowStatement(block.getStatements().at(-1))) continue;
      const owner = functionAround(block);
      for (const node of block.getDescendants()) {
        if (functionAround(node) !== owner || !(hiddenByCall(node) || hiddenByTry(node))) continue;
        findings.push(finding(ctx, node, {
          severity: "high",
          title: "A failed write is hidden before the first error is rethrown",
          why: "If the first error means \"do not retry\", nobody tries the failed write again and the data is lost (PR #219).",
          fix: "Let the write's own failure decide the answer, as a retryable fault. If the write is optional, record that decision in the baseline.",
        }));
      }
    }
    return findings;
  },
};

/**
 * PR #218: the age of a remembered entry was read from the system clock, so a corrected clock could keep an old entry alive.
 * Flags the `Date.now()` that is compared with, or reduced by, a time of an entry read from a module-level Map: `now - entry.at` or
 * `entry.expiresAt > now`. A database row's time is not flagged.
 * Gap: only the field names in STORED_TIME count, and only an entry read from a Map in the same file, by get() or a for...of loop.
 */
const STORED_TIME = /^(at|ts|storedAt|cachedAt|fetchedAt|createdAt|expiresAt|expires|until)$/;
export const WallClockCacheAgeRule: Rule = {
  name: "lessons-20261224-wall-clock-cache-age",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const source = ctx.ast as SourceFile;
    const maps = source.getVariableDeclarations().filter((d) => /^new Map\b/.test(d.getInitializer()?.getText() ?? "")).map((d) => d.getName());
    if (maps.length === 0) return [];
    const declarationOf = (node: Node): Node | undefined => (Node.isIdentifier(node) ? node.getSymbol()?.getDeclarations()[0] : undefined);
    /** Whether this is a time field of an entry of one of the Maps. */
    const isStoredTime = (node: Node): boolean => {
      if (!Node.isPropertyAccessExpression(node) || !STORED_TIME.test(node.getName())) return false;
      const entry = node.getExpression();
      const declared = declarationOf(entry);
      const loop = declared?.getFirstAncestorByKind(SyntaxKind.ForOfStatement);
      const from = loop && declared && loop.getInitializer().containsRange(declared.getPos(), declared.getEnd())
        ? loop.getExpression().getText()
        : (Node.isVariableDeclaration(declared) ? declared.getInitializer() ?? entry : entry).getText();
      return maps.some((map) => from === map || from.startsWith(`${map}.`));
    };
    const isClock = (node: Node | undefined): node is Node => Node.isCallExpression(node) && node.getExpression().getText() === "Date.now";
    const clocks = new Set<Node>();
    for (const b of source.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (!ORDERS.has(b.getOperatorToken().getKind())) continue;
      const [left, right] = [b.getLeft(), b.getRight()];
      const other = isStoredTime(right) ? left : isStoredTime(left) ? right : undefined;
      const declared = other && declarationOf(other);
      const clock = Node.isParameterDeclaration(declared) || Node.isVariableDeclaration(declared) ? declared.getInitializer() : other;
      if (isClock(clock)) clocks.add(clock);
    }
    return [...clocks].map((call) => finding(ctx, call, {
      severity: "medium",
      title: "Age of an in-memory entry read from the system clock",
      why: "The system clock can be set back. The entry then looks new for longer than its limit (PR #218).",
      fix: "Use performance.now() for ages inside one process. Keep Date.now() for times that are stored or shown.",
    }));
  },
};

/** The assignments a branch always runs: its own statements, not those in a nested condition or callback. */
const assignmentsIn = (branch: Node | undefined) =>
  (Node.isBlock(branch) ? branch.getStatements() : branch === undefined ? [] : [branch])
    .map((statement) => (Node.isExpressionStatement(statement) ? statement.getExpression() : undefined))
    .filter((e) => Node.isBinaryExpression(e))
    .filter((e) => e.getOperatorToken().getKind() === SyntaxKind.EqualsToken);
/** Words that make a switch one about personal data. */
const PERSONAL = /(contact|email|tracking|analytics|marketing|consent)\w*_enabled$/;
/**
 * PR #219: the text "false" in a setting was unreadable, so the code fell back to the default, which was on, and kept saving
 * buyer emails. Flags `fallbacks.push("..._enabled")` for a setting about personal data when that branch does not set `= false`.
 * Gap: it knows the settings registry's own `fallbacks.push` form and the words in PERSONAL only.
 */
export const UnreadablePrivacySwitchStaysOnRule: Rule = {
  name: "lessons-20261224-unreadable-privacy-switch",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    for (const call of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (call.getExpression().getText() !== "fallbacks.push") continue;
      const setting = call.getArguments()[0];
      if (!Node.isStringLiteral(setting) || !PERSONAL.test(setting.getLiteralValue())) continue;
      const branch = call.getFirstAncestor((a) => Node.isIfStatement(a.getParent()) && Node.isStatement(a));
      const choice = branch?.getParent();
      const other = Node.isIfStatement(choice) ? (choice.getThenStatement() === branch ? choice.getElseStatement() : choice.getThenStatement()) : undefined;
      // The variable the readable value goes to is the switch. Without one, any variable set to false here counts.
      const switches = assignmentsIn(other).map((a) => a.getLeft().getText());
      const turnsOff = assignmentsIn(branch).some((a) =>
        a.getRight().getKind() === SyntaxKind.FalseKeyword && (switches.length === 0 || switches.includes(a.getLeft().getText())));
      if (turnsOff) continue;
      findings.push(finding(ctx, call, {
        severity: "high",
        title: `Unreadable value keeps the default of a personal-data switch: ${setting.getLiteralValue()}`,
        why: "Someone tried to change the switch and mistyped. If the default is on, personal data is still collected (PR #219).",
        fix: "Set the switch to false in this branch and report the unreadable value.",
      }));
    }
    return findings;
  },
};
