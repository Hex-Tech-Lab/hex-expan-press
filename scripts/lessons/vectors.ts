/**
 * Defect-vector classifier for harvested bot findings. V1-V10 map to the vector headings in
 * cubic-lessons.md. V11-V14 were added on 2026-12-01 from the cubic review of PRs #165-#167
 * (docs/lessons/PROJECT_LESSONS_HEX_EXPAN.md P24-P30). V15-V18 were added on 2026-12-24 from the reviews of PRs #199-#221 (P32-P46), V19 on 2026-12-25 (P47), V20 the same day (class credential_mode in review_cases.jsonl). "new" means no keyword hit. Pure: no I/O.
 */

export type Vector = "V1" | "V2" | "V3" | "V4" | "V5" | "V6" | "V7" | "V8" | "V9" | "V10" | "V11" | "V12" | "V13" | "V14" | "V15" | "V16" | "V17" | "V18" | "V19" | "V20" | "new";

/**
 * Keyword heuristics for V1-V20 (see the vector headings in cubic-lessons.md). The
 * best-scoring vector wins; ties go to the lower number; no hit gives "new".
 */
const VECTOR_PATTERNS: Array<[Vector, RegExp]> = [
  ["V1", /\.md\b|readme|documentation|\bdocs?\b|out of date|outdated|drift|stale (doc|count|number)|wrong (count|number)|file:\/\/|out-of-order timestamps?/g],
  ["V2", /regex|pattern|matcher|case-insensitive|lowercase|bypass|\bescap\w*|lint rule|false negative|silence (a |the )?(rule|check|lint|guard)|whitespace|\bguard\b|exemption|suppress/g],
  ["V3", /fails?[- ](open|closed)|silent\w*|swallow\w*|reports? success|returns? success|treated as success|fallback|fall back|default to|empty catch|ignored error|\bmasks?\b/g],
  ["V4", /validat|schema|zod|untrusted|unvalidated|coerc|type[- ]check|out[- ]of[- ]range|reversed|duplicate (id|claim)|\bnan\b|model output|provider response|response body/g],
  ["V5", /secret|token|leak|redact|sentry|signed url|api key|credential|\bpii\b|expos\w* (a |the |any )?(secret|token|key|credential|signed|url)/g],
  ["V6", /\blayout\b|\brender(s|ed|ing)?\b|hydrat|transition|unmount|\bmount(s|ed)?\b|breakpoint|visual|ui state|overlap|shape switch|\bre-?render/g],
  ["V7", /registry|setting_definitions|settings key|setting key|config(uration)? key|env (var|template)|feature flag|not registered|unregistered|hard-?coded (url|origin|key|id)/g],
  ["V8", /timeout|time ?out|unbounded|\bhang\b|no deadline|\babort|indefinite|never resolves|wait(s|ing)? (forever|indefinitely)/g],
  ["V9", /shell|bash|installer|\binstall\b|quot(e|ing)|set -e|posix|argv|spaces in (path|file)|cli arg/g],
  ["V10", /unused|dead code|never called|unreachable|unwired|not wired|not (called|used|referenced)|orphan|vacuous|tautolog|always passes|inflated|100% (coverage|on empty)/g],
  ["V11", /gdpr|data subject|storage limitation|personal data|(buyer|customer) (email|data)|plaintext (email|pii)|\b(e-?mails?|pii)\b[^.]{0,60}\b(retention|erasure|erased?|purged?)\b|\b(retention|erasure|erased?|purged?)\b[^.]{0,60}\b(e-?mails?|pii)\b/g],
  ["V12", /atomic|partial (write|failure|state|completion)|written before|mis-?ordered|ordering|half[- ]written|\b(transaction|row|record|write|state)s? rollback|rollback of (the |a )?(transaction|row|record|write|state)|non-?atomic/g],
  ["V13", /duplicate (sentry|report|event|alert)|reported twice|double[- ]report|alert noise|reports? the same/g],
  ["V14", /workflow_dispatch|\bcron\b|(schedule|workflow|ci|pipeline) triggers?|rollout|apply before|migration (order|sequenc)|deploy order|change control|runbook/g],
  ["V15", /\bcurrenc(y|ies)\b|exchange rate|fx rate|presentment|\bminor units?\b|\bcents\b|(full|partial|part) refunds?|refund (amount|total)/g],
  ["V16", /\bconsent\b|double opt-in|opt(ed)?[- ]?(in|out)\b|per[- ]buyer|shared (by|across|between) (all |every )?buyers?|proof of (\w+ )?(consent|identity|agreement)/g],
  ["V17", /early[- ]return|short[- ]circuit|skips? (the |a )?(check|guard|validation|lookup)|bypasses the (shared|normal) (path|check)|not (checked|applied) on (the |this )?\w+ path|sibling path|only one path|(switched[- ]off|disabled|inactive|parked) (\w+ )?(rail|route|provider)s?/g],
  ["V18", /(state|env|environment|mock|stub|spy|timer)s? (leaks?|leaked|carr(y|ies|ied) over)|leaks? (between|into|across) (other )?tests?|test order|order-dependent tests?|not (reset|restored) (between|after)|\b(fake|mock|stub)\b[^.]{0,40}\b(does not|did not|ignor(es|ed)|hides?|hid)\b/g],
  ["V19", /(another|other|wrong) (linked )?(creator )?(user|person|signer|buyer|creator)('s)?\b|\bcurrent signer\b|\bsigner's (legal )?name\b|\b(newest|latest) (\w+ ){0,3}(consent|row|envelope)\b|\b(filter|bind|scope)\w*\b[^.]{0,60}\b(signed_by|signer_id)\b/g],
  ["V20", /\b(test|live|sandbox)[- ](mode|key)\b|\b(provider_?mode|sale_mode_\w+)\b|\bmode[- ]less (\w+ )?(credential|sale|key|webhook)|\b(stored|recorded|credential|provider) (key )?mode\b/g],
];

/** Hit count per vector. Exposed so every classification can be audited. */
export function vectorScores(text: string): Record<Vector, number> {
  const lower = text.toLowerCase();
  const scores = { new: 0 } as Record<Vector, number>;
  for (const [vector, pattern] of VECTOR_PATTERNS) {
    scores[vector] = lower.match(pattern)?.length ?? 0;
  }
  return scores;
}

export function classifyVector(text: string): Vector {
  const scores = vectorScores(text);
  let best: Vector = "new";
  let bestScore = 0;
  for (const [vector] of VECTOR_PATTERNS) {
    if (scores[vector] > bestScore) {
      best = vector;
      bestScore = scores[vector];
    }
  }
  return best;
}
