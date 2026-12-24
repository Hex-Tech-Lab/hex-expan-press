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
import type { Finding, Severity } from "../domain/Finding";
import type { Rule, RuleContext } from "../domain/Rule";
import { matchOf } from "../domain/match";
import { normalizePosixPath } from "../infra/PosixPath";

type Text = { severity: Severity; title: string; why: string; fix: string };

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
const EQUALITY = new Set<SyntaxKind>([SyntaxKind.EqualsEqualsEqualsToken, SyntaxKind.ExclamationEqualsEqualsToken]);

/**
 * PR #220: two refund notices were ordered by the number alone, although they can name two currencies.
 * Flags the same amount property of two objects, ordered or subtracted, when nothing earlier in that function compares currencies.
 * A currency compared later, or used only as a tie-break, does not count: that is how the mistake looked.
 * Gap: a caller that checks the currencies first is not seen, so such code needs a reviewed entry in the baseline.
 */
export const AmountOrderedWithoutCurrencyRule: Rule = {
  name: "lessons-20261224-amount-ordered-without-currency",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    for (const node of (ctx.ast as SourceFile).getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (!ORDERS.has(node.getOperatorToken().getKind())) continue;
      const [left, right] = [node.getLeft(), node.getRight()];
      if (!Node.isPropertyAccessExpression(left) || !Node.isPropertyAccessExpression(right)) continue;
      const field = left.getName();
      if (field !== right.getName() || !/(^|_)amount(_|$)|Amount/.test(field) || /usd|eur/i.test(field)) continue;
      if (left.getExpression().getText() === right.getExpression().getText()) continue;
      const currencyComparedFirst = functionAround(node).getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) =>
        b.getEnd() <= node.getStart() && EQUALITY.has(b.getOperatorToken().getKind()) && /currency/i.test(b.getText()));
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
const WRITE = /\b(save|persist|insert|upsert|store|record)\w*\s*\(/i;

/**
 * PR #219: the buyer's contact was saved inside a catch. When that save failed too, the failure was only logged and the final
 * refusal was rethrown, so the provider never retried and the contact was lost.
 * Flags a catch that ends with a throw and, before it, awaits a write whose own failure neither throws nor returns: as
 * `await save().catch(log)` or as a nested try.
 * Gap: only the names in WRITE count, and a helper that hides the failure itself is not followed.
 */
export const WriteFailureHiddenBeforeRethrowRule: Rule = {
  name: "lessons-20261224-write-failure-hidden-before-rethrow",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const findings: Finding[] = [];
    /** Whether this handler passes the failure on. Code inside a callback of its own does not count. */
    const passesOn = (body: Node): boolean => {
      if (!Node.isBlock(body)) return false;
      const owner = functionAround(body);
      return body.getDescendants().some((d) => (Node.isThrowStatement(d) || Node.isReturnStatement(d)) && functionAround(d) === owner);
    };
    const hiddenByCall = (node: Node): boolean => {
      if (!Node.isCallExpression(node) || !Node.isAwaitExpression(node.getParent())) return false;
      const target = node.getExpression();
      const handler = node.getArguments()[0];
      return Node.isPropertyAccessExpression(target) && target.getName() === "catch" && WRITE.test(target.getExpression().getText()) &&
        (Node.isArrowFunction(handler) || Node.isFunctionExpression(handler)) && !passesOn(handler.getBody());
    };
    const hiddenByTry = (node: Node): boolean => {
      if (!Node.isTryStatement(node)) return false;
      const inner = node.getCatchClause();
      return inner !== undefined && !passesOn(inner.getBlock()) &&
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
 * Flags `Date.now()` in a file that keeps a module-level Map and subtracts a stored time (`now - entry.at`).
 * Gap: only the field names at, ts, storedAt, cachedAt, fetchedAt and createdAt count, and only a Map declared in the same file.
 */
export const WallClockCacheAgeRule: Rule = {
  name: "lessons-20261224-wall-clock-cache-age",
  scope: "file",
  check: (ctx) => {
    if (isTestFile(ctx.filePath)) return [];
    const source = ctx.ast as SourceFile;
    if (!source.getVariableDeclarations().some((d) => /^new Map\b/.test(d.getInitializer()?.getText() ?? ""))) return [];
    const subtractsStoredTime = source.getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) =>
      b.getOperatorToken().getKind() === SyntaxKind.MinusToken &&
      /^(now|Date\.now\(\))$/.test(b.getLeft().getText()) &&
      /\.(at|ts|storedAt|cachedAt|fetchedAt|createdAt)$/.test(b.getRight().getText()));
    if (!subtractsStoredTime) return [];
    return source.getDescendantsOfKind(SyntaxKind.CallExpression)
      .filter((call) => call.getExpression().getText() === "Date.now")
      .map((call) => finding(ctx, call, {
        severity: "medium",
        title: "Age of an in-memory entry read from the system clock",
        why: "The system clock can be set back. The entry then looks new for longer than its limit (PR #218).",
        fix: "Use performance.now() for ages inside one process. Keep Date.now() for times that are stored or shown.",
      }));
  },
};

/**
 * PR #219: the text "false" in a setting was unreadable, so the code fell back to the default, which was on, and kept saving
 * buyer emails. Flags `fallbacks.push("..._enabled")` for a setting about personal data when that branch does not set `= false`.
 * Gap: it knows the settings registry's own `fallbacks.push` form and the words in PERSONAL only.
 */
const PERSONAL = /(contact|email|tracking|analytics|marketing|consent)\w*_enabled$/;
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
      const turnsOff = branch?.getDescendantsOfKind(SyntaxKind.BinaryExpression).some((b) =>
        b.getOperatorToken().getKind() === SyntaxKind.EqualsToken && b.getRight().getKind() === SyntaxKind.FalseKeyword);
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
