#!/usr/bin/env python3
"""Parse the creator review queue (sections A, B, C) into SQL INSERT statements for public.review_items.

Kinds: A -> premise, B -> contradiction, C -> confirm. Options come from the ☐ choices.

Anchors (C3, 2026-11-15): each question's anchor.page is computed from the quoted passage it refers to,
searched in the exact PDF the creator reviews. The PDF's sha256 must equal the product's release_sha256,
or the script refuses to write anything. The SQL guards on that sha too. An anchor is never guessed:
no quote, no match, or more than one page each leave page null with a reason.

Output goes to data/seed/ (gitignored). The queue is private creator content and must never be committed.
Run: python3 scripts/seed_review_items.py --pdf <release.pdf> --product-slug <slug> [--expect-sha256 <sha>]
"""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
QUEUE = ROOT / "data/intel/duane_book/qa/duane_review_queue.md"
SEED_DIR = ROOT / "data/seed"

KIND = {"A": "premise", "B": "contradiction", "Q": "confirm"}


def sql_str(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def clean_label(s: str) -> str:
    s = s.strip()
    # drop trailing fill-in blanks like "____" and trailing colons before blanks
    s = re.sub(r"[:\s]*_+\s*$", "", s).strip()
    s = re.sub(r"\s+-\s*$", "", s)  # bullet hyphen from a wrapped list line
    return s


def strip_md(s: str) -> str:
    s = re.sub(r"\*\*(.+?)\*\*", r"\1", s)
    s = re.sub(r"\*(.+?)\*", r"\1", s)
    return s


def extract_options(text: str) -> list[dict]:
    """Options from ☐ choices; a pure fill-in blank is not an option label."""
    opts = []
    for i, seg in enumerate(re.split(r"☐", text)[1:]):
        label = clean_label(seg)
        if not label:
            continue
        opts.append({"key": chr(ord("A") + i), "label": label})
    return opts


def parse(md: str):
    items = []
    section = None
    in_b_table = False
    current_a = None  # (code, question, pending answer lines)

    for raw in md.splitlines():
        line = raw.rstrip()
        m = re.match(r"^## ([ABC])\. ", line)
        if m:
            section = m.group(1)
            in_b_table = False
            current_a = None
            continue
        if section == "A":
            m = re.match(r"^\*\*([ABC]\d+)\. (.+?)\*\*\s*$", line)
            if m:
                current_a = {"code": m.group(1), "question": m.group(2), "body": []}
                items.append(current_a)
            elif current_a is not None:
                current_a["body"].append(re.sub(r"^\s*-\s+", "", line))
        elif section == "B":
            if line.startswith("| # | Topic"):
                in_b_table = True
                continue
            if in_b_table and line.startswith("|") and not line.startswith("|---"):
                cols = [c.strip() for c in line.strip("|").split("|")]
                if len(cols) < 4:
                    continue
                code = cols[0]
                if not re.match(r"^[ABQ]\d+$", code):
                    continue
                topic = cols[1]
                struck = re.match(r"^~~(.+)~~$", cols[2].strip())
                v1 = strip_md(cols[2].strip("~~ ").strip())
                v2 = cols[3].strip() if len(cols) > 3 else ""
                opts = extract_options(" ".join(cols[3:]))
                if struck:
                    q = (f"{topic}. Resolved by the editor: {strip_md(v1)} "
                         "(it was an editing error, not a fact). No answer needed.")
                else:
                    q = f"{topic}. Which is right? In the book: {v1}"
                    if v2:
                        q += f" — and also: {strip_md(v2)}"
                items.append({"code": code, "question": q, "options": opts})
        elif section == "C":
            if line.startswith("- "):
                text = strip_md(line[2:].strip())
                # a numbered item may run until the last ☐; capture options within this bullet
                opts = extract_options(text)
                items.append({"code": None, "question": text, "options": opts})
            elif line.startswith("  - ") and items and items[-1]["code"] is None:
                text = strip_md(line[4:].strip())
                items[-1]["question"] += "\n" + text
                for o in extract_options(text):
                    o["key"] = chr(ord("A") + len(items[-1]["options"]))
                    items[-1]["options"].append(o)

    # assign codes for section C in order
    c_n = 1
    for it in items:
        if it["code"] is None:
            it["code"] = f"Q{c_n}"
            c_n += 1
    return items



import argparse
import hashlib
import subprocess

_QUOTE_RE = re.compile(r'["“]([^"”“]{12,})["”]')


def normalize(s: str) -> str:
    """Comparable text: curly quotes and dashes folded, hyphenated line breaks joined, whitespace collapsed."""
    s = s.replace("­", "")
    s = re.sub(r"[‘’ʼ]", "'", s)
    s = re.sub(r"[“”„]", '"', s)
    s = re.sub(r"[–—]", "-", s)
    s = re.sub(r"-\s*\n\s*", "", s)
    s = re.sub(r"\s+", " ", s)
    return s.strip().lower()


def quoted_phrases(question: str) -> list[str]:
    phrases = [normalize(m) for m in _QUOTE_RE.findall(question)]
    return [p for p in phrases if len(p) >= 12]


def find_pages(phrase: str, pages: list[str]) -> set[int]:
    """1-based page numbers whose normalized text contains the phrase."""
    return {i + 1 for i, text in enumerate(pages) if phrase in normalize(text)}


def anchor_for(question: str, pages: list[str], pdf_sha256: str | None) -> dict:
    """Compute one question's anchor. Never guesses: returns page None with a reason instead."""
    phrases = quoted_phrases(question)
    if not phrases:
        return {"page": None, "reason": "no quoted passage in the question"}
    hits = {p: find_pages(p, pages) for p in phrases}
    found = [s for s in hits.values() if s]
    if not found:
        return {"page": None, "reason": "quoted passage not found in the PDF"}
    agreed = set.intersection(*found)
    if len(agreed) == 1:
        page = next(iter(agreed))
        return {"page": page, "method": "quote-match", "pdf_sha256": pdf_sha256, "phrases": phrases}
    candidates = sorted(agreed or set.union(*found))
    return {"page": None, "reason": "passage matches more than one page; a person must choose",
            "candidates": candidates}


def pdf_pages(path: Path) -> list[str]:
    """Text of each PDF page (pdftotext splits pages on form feed)."""
    out = subprocess.run(["pdftotext", "-layout", str(path), "-"], check=True, capture_output=True, text=True).stdout
    return out.split("\f")[:-1] if out.endswith("\f") else out.split("\f")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sql_json(obj) -> str:
    return sql_str(json.dumps(obj, ensure_ascii=False))


def build_sql(items: list[dict], pages: list[str], pdf_sha256: str, product_slug: str) -> tuple[str, list[tuple]]:
    kind_of = lambda code: KIND[code[0]]
    lines = [
        f"-- Seed: review items for product slug {product_slug}, anchors computed against PDF sha256 {pdf_sha256}.",
        "-- Generated by scripts/seed_review_items.py. Private creator content: do not commit.",
        "-- Insert only if the product's release_sha256 is this PDF (guard in the where clause).",
        "",
    ]
    report = []
    for it in items:
        anchor = anchor_for(it["question"], pages, pdf_sha256)
        report.append((it["code"], anchor.get("page"), anchor.get("reason", "ok"), anchor.get("candidates", [])))
        opts = json.dumps(it["options"], ensure_ascii=False)
        lines.append(
            "insert into public.review_items (product_id, code, kind, question, options, anchor) "
            "select p.id, %s, %s::public.review_kind, %s, %s::jsonb, %s::jsonb "
            "from public.products p where p.slug = %s and p.release_sha256 = %s "
            "on conflict (product_id, code) do nothing;"
            % (sql_str(it["code"]), sql_str(kind_of(it["code"])), sql_str(it["question"]), sql_str(opts),
               sql_json(anchor), sql_str(product_slug), sql_str(pdf_sha256))
        )
    return "\n".join(lines) + "\n", report


def report_markdown(report: list[tuple], product_slug: str) -> str:
    rows = ["| Code | Page | Note |", "| --- | --- | --- |"]
    for code, page, note, candidates in report:
        extra = f" (candidates: {', '.join(map(str, candidates))})" if candidates else ""
        rows.append(f"| {code} | {page if page is not None else '—'} | {note}{extra} |")
    return f"# Anchor report: {product_slug}\n\n" + "\n".join(rows) + "\n"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--queue", type=Path, default=QUEUE)
    ap.add_argument("--pdf", type=Path, required=True, help="the exact PDF the creator reviews")
    ap.add_argument("--product-slug", required=True)
    ap.add_argument("--expect-sha256", help="refuse unless the PDF has this sha256 (use the product's release_sha256)")
    args = ap.parse_args(argv)

    pdf_sha = sha256_file(args.pdf)
    if args.expect_sha256 and pdf_sha != args.expect_sha256:
        print(f"refused: PDF sha256 {pdf_sha} does not match expected {args.expect_sha256}", file=sys.stderr)
        return 2
    items = parse(args.queue.read_text(encoding="utf-8"))
    for it in items:
        if "options" not in it:
            it["options"] = extract_options(" ".join(it["body"]))
    if not items:
        print("no items parsed", file=sys.stderr)
        return 1
    pages = pdf_pages(args.pdf)
    sql, report = build_sql(items, pages, pdf_sha, args.product_slug)
    SEED_DIR.mkdir(parents=True, exist_ok=True)
    out_sql = SEED_DIR / f"review_items_{args.product_slug}.sql"
    out_md = SEED_DIR / f"anchor_report_{args.product_slug}.md"
    out_sql.write_text(sql, encoding="utf-8")
    out_md.write_text(report_markdown(report, args.product_slug), encoding="utf-8")
    anchored = sum(1 for _, page, _, _ in report if page is not None)
    print(f"wrote {out_sql} ({len(items)} items, {anchored} anchored) and {out_md}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
