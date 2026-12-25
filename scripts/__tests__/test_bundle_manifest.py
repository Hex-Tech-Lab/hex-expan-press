#!/usr/bin/env python3
"""
scripts/__tests__/test_bundle_manifest.py

Automated integration test for the Unified Cryptographic Bundle Engine & Dual-Mode Watermarking.
Tests:
1. Perimeter watermarking mode for legal contracts (C1, C2, C3).
2. Diagonal watermarking mode for digital media assets (E-Book).
3. Bundle manifest generation with a root HMAC-SHA256 signature (not a Merkle tree).
4. Tamper detection: altering a manifest field, a source file, or a stamped file's bytes or metadata breaks verification.
   A stamped file's bytes are checked against a digest that the salt signs, so an edit that keeps its metadata is caught.
"""

import ast
import contextlib
import copy
import datetime
import errno
import hashlib
import hmac
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import types
import unittest.mock
import pypdf

TEST_SALT = "test-only-salt-that-is-at-least-32-chars"  # 40 characters; the scripts refuse anything shorter
# Assign, do not setdefault: a developer's shell ASSET_SALT would otherwise sign the fixtures, and a short one
# would fail every generation test.
os.environ["ASSET_SALT"] = TEST_SALT

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "../.."))
WATERMARK_SCRIPT = os.path.join(REPO_ROOT, "scripts/watermark_pdf.py")
MANIFEST_SCRIPT = os.path.join(REPO_ROOT, "scripts/generate_bundle_manifest.py")
SCRIPTS_DIR = os.path.dirname(MANIFEST_SCRIPT)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)


def create_dummy_pdf(filepath: str, text: str = "Test Legal Clause Content"):
    """Creates a minimal valid 1-page PDF for test fixtures."""
    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=612, height=792)  # Standard Letter
    writer.add_metadata({"/CustomContent": text})
    os.makedirs(os.path.dirname(os.path.abspath(filepath)), exist_ok=True)
    with open(filepath, "wb") as f:
        writer.write(f)


def run_cli(args, **kwargs):
    """Runs one of this repository's own scripts. Every argv is built in this file from fixed paths and test fixtures,
    never from input outside the test."""
    # nosemgrep: python.lang.security.audit.dangerous-subprocess-use-audit.dangerous-subprocess-use-audit
    return subprocess.run(args, capture_output=True, text=True, **kwargs)


class TestBundleManifest(unittest.TestCase):
    def setUp(self):
        self.test_dir = tempfile.mkdtemp(prefix="bundle_test_")
        self.c1_pdf = os.path.join(self.test_dir, "c1_data_accuracy.pdf")
        self.c2_pdf = os.path.join(self.test_dir, "c2_release_approval.pdf")
        self.c3_pdf = os.path.join(self.test_dir, "c3_publisher_agreement.pdf")
        self.ebook_pdf = os.path.join(self.test_dir, "ebook_asset.pdf")

        create_dummy_pdf(self.c1_pdf, "C1: Source data validated by creator.")
        create_dummy_pdf(self.c2_pdf, "C2: Release approved for public sale.")
        create_dummy_pdf(self.c3_pdf, "C3: Revenue split publisher agreement.")
        create_dummy_pdf(self.ebook_pdf, "E-Book: 500k Retirement Playbook Chapter 1.")

    def tearDown(self):
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def test_perimeter_watermarking_for_contracts(self):
        """Verify that perimeter mode creates a valid PDF with audit headers and proper metadata."""
        out_pdf = os.path.join(self.test_dir, "c1_stamped.pdf")
        cmd = [
            sys.executable,
            WATERMARK_SCRIPT,
            "--input", self.c1_pdf,
            "--output", out_pdf,
            "--creator-id", "test_creator_123",
            "--creator-name", "Jane Doe",
            "--mode", "perimeter",
            "--purpose", "c1_data_accuracy",
            "--bundle-id", "BND-TEST-001"
        ]
        res = run_cli(cmd)
        self.assertEqual(res.returncode, 0, f"Watermark perimeter failed: {res.stderr}")

        # Check PDF readability and metadata
        reader = pypdf.PdfReader(out_pdf)
        self.assertEqual(len(reader.pages), 1)
        meta = reader.metadata
        self.assertEqual(meta.get("/BundleId"), "BND-TEST-001")
        self.assertEqual(meta.get("/DocumentMode"), "perimeter")
        self.assertEqual(meta.get("/ProvenancePurpose"), "c1_data_accuracy")
        self.assertIsNotNone(meta.get("/ProvenanceFingerprint"))
        # Metadata alone also passes if the overlay merge is skipped, so the visible audit banner is asserted too.
        self.assertIn("EXPANPRESS EXECUTION BUNDLE", reader.pages[0].extract_text())

    def test_diagonal_watermarking_for_ebook(self):
        """Verify that diagonal mode creates a valid PDF with diagonal watermark and proper metadata."""
        out_pdf = os.path.join(self.test_dir, "ebook_stamped.pdf")
        cmd = [
            sys.executable,
            WATERMARK_SCRIPT,
            "--input", self.ebook_pdf,
            "--output", out_pdf,
            "--creator-id", "test_creator_123",
            "--creator-name", "Jane Doe",
            "--mode", "diagonal",
            "--purpose", "review",
            "--bundle-id", "BND-TEST-001"
        ]
        res = run_cli(cmd)
        self.assertEqual(res.returncode, 0, f"Watermark diagonal failed: {res.stderr}")

        reader = pypdf.PdfReader(out_pdf)
        self.assertEqual(len(reader.pages), 1)
        meta = reader.metadata
        self.assertEqual(meta.get("/BundleId"), "BND-TEST-001")
        self.assertEqual(meta.get("/DocumentMode"), "diagonal")
        self.assertIn("CONFIDENTIAL REVIEW COPY", reader.pages[0].extract_text())

    def test_bundle_manifest_generation_and_stamping(self):
        """Verify complete bundle generation linking all 4 documents under one root signature."""
        manifest_path = os.path.join(self.test_dir, "bundle_manifest.json")
        stamped_dir = os.path.join(self.test_dir, "stamped_output")

        cmd = [
            sys.executable,
            MANIFEST_SCRIPT,
            "--c1-doc", self.c1_pdf,
            "--c2-doc", self.c2_pdf,
            "--c3-doc", self.c3_pdf,
            "--ebook-doc", self.ebook_pdf,
            "--creator-id", "example-creator",
            "--creator-name", "the owner",
            "--product-id", "500k-playbook",
            "--output-manifest", manifest_path,
            "--output-dir", stamped_dir,
            "--stamp-bundle"
        ]
        res = run_cli(cmd)
        self.assertEqual(res.returncode, 0, f"Manifest generation failed: {res.stderr}")

        self.assertTrue(os.path.exists(manifest_path))
        with open(manifest_path, "r") as f:
            manifest = json.load(f)

        # Check required fields
        self.assertIn("bundle_id", manifest)
        self.assertIn("bundle_root_signature", manifest)
        self.assertEqual(manifest["creator"]["id"], "example-creator")
        self.assertEqual(manifest["creator"]["legal_name"], "the owner")
        self.assertEqual(manifest["status"], "PENDING_LAUNCH_GATE")

        # Verify all 4 artifacts are registered
        artifacts = manifest["artifacts"]
        self.assertIn("c1_data_accuracy", artifacts)
        self.assertIn("c2_release_approval", artifacts)
        self.assertIn("c3_publisher_agreement", artifacts)
        self.assertIn("ebook_asset", artifacts)

        # Verify stamped files were created
        stamped = manifest.get("stamped_artifacts", {})
        self.assertEqual(len(stamped), 4)
        for p in stamped.values():
            self.assertTrue(os.path.exists(p), f"Stamped file missing: {p}")
            reader = pypdf.PdfReader(p)
            self.assertEqual(reader.metadata.get("/BundleId"), manifest["bundle_id"])
            self.assertEqual(reader.metadata.get("/BundleRootHash"), manifest["bundle_root_signature"])

    def _manifest_for(self, c1, c2, c3, ebook, name):
        out = os.path.join(self.test_dir, f"{name}.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT, "--c1-doc", c1, "--c2-doc", c2, "--c3-doc", c3,
            "--ebook-doc", ebook, "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", out])
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(out, encoding="utf-8") as f:
            return json.load(f), out

    def _verify_file(self, path):
        return run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", path]).returncode

    def _verify_spliced(self, baseline, artifact, sha, name):
        """Verifies the baseline manifest with one artifact digest replaced and the baseline signature kept.

        Timestamps differ between runs, so comparing two independent signatures proves nothing. Keeping the
        baseline signature isolates the digest: only a signature that covers the digest can reject this.
        """
        spliced = copy.deepcopy(baseline)
        spliced["artifacts"][artifact]["sha256"] = sha
        path = os.path.join(self.test_dir, f"{name}.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(spliced, f)
        return self._verify_file(path)

    def test_tamper_detection(self):
        """A changed e-book digest must be rejected under the baseline root signature."""
        base, _ = self._manifest_for(self.c1_pdf, self.c2_pdf, self.c3_pdf, self.ebook_pdf, "base")
        tampered_ebook = os.path.join(self.test_dir, "ebook_tampered.pdf")
        create_dummy_pdf(tampered_ebook, "TAMPERED: Altered royalties clause or contents!")
        altered, altered_path = self._manifest_for(self.c1_pdf, self.c2_pdf, self.c3_pdf, tampered_ebook, "altered")
        self.assertEqual(self._verify_file(altered_path), 0, "the altered manifest must verify with its own signature")
        new_sha = altered["artifacts"]["ebook_asset"]["sha256"]
        self.assertNotEqual(new_sha, base["artifacts"]["ebook_asset"]["sha256"])
        self.assertEqual(self._verify_spliced(base, "ebook_asset", new_sha, "splice_ebook"), 1,
                         "a changed e-book digest verified under the baseline signature")

    def test_each_contract_change_breaks_the_signed_digest(self):
        base, _ = self._manifest_for(self.c1_pdf, self.c2_pdf, self.c3_pdf, self.ebook_pdf, "base")
        for key, artifact, idx in (("c1", "c1_data_accuracy", 0), ("c2", "c2_release_approval", 1),
                                   ("c3", "c3_publisher_agreement", 2)):
            with self.subTest(source=key):
                docs = [self.c1_pdf, self.c2_pdf, self.c3_pdf]
                altered_doc = os.path.join(self.test_dir, f"{key}_altered.pdf")
                create_dummy_pdf(altered_doc, f"{key} altered clause")
                docs[idx] = altered_doc
                altered, _ = self._manifest_for(*docs, self.ebook_pdf, f"alt_{key}")
                new_sha = altered["artifacts"][artifact]["sha256"]
                self.assertNotEqual(new_sha, base["artifacts"][artifact]["sha256"])
                self.assertEqual(self._verify_spliced(base, artifact, new_sha, f"splice_{key}"), 1,
                                 f"altering {key} verified under the baseline signature")

    def test_failed_stamp_raises_and_writes_no_manifest(self):
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gbm)
        real_run = subprocess.run

        def failing_stamp(cmd, *args, **kwargs):
            if os.path.basename(str(cmd[1])) == "watermark_pdf.py":
                return types.SimpleNamespace(returncode=1, stdout="", stderr="stamp boom")
            return real_run(cmd, *args, **kwargs)

        manifest_path = os.path.join(self.test_dir, "failed_stamp.json")
        with unittest.mock.patch.object(gbm.subprocess, "run", side_effect=failing_stamp):
            with self.assertRaisesRegex(RuntimeError, "Failed to stamp"):
                gbm.create_bundle({"c1": self.c1_pdf, "c2": self.c2_pdf, "c3": self.c3_pdf, "ebook": self.ebook_pdf},
                                  "example-creator", "the owner", "500k-playbook", manifest_path,
                                  output_dir=os.path.join(self.test_dir, "failed_out"), stamp_bundle=True)
        self.assertFalse(os.path.exists(manifest_path), "a failed stamp must not leave a signed manifest")


class TestAssetSaltFailsClosed(unittest.TestCase):
    """Both scripts must refuse to sign when ASSET_SALT is unset, instead of using a built-in default."""

    def _run_without_salt(self, script, extra_args):
        env = {k: v for k, v in os.environ.items() if k != "ASSET_SALT"}
        return run_cli(
            [sys.executable, script, *extra_args],
            env=env,
        )

    def test_watermark_refuses_without_salt_and_manifest_help_needs_none(self):
        res = self._run_without_salt(MANIFEST_SCRIPT, ["--help"])
        self.assertEqual(res.returncode, 0, "--help must not need the salt")
        with tempfile.TemporaryDirectory() as tmp:
            dummy = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(dummy)
            res = self._run_without_salt(WATERMARK_SCRIPT, ["--input", dummy, "--output", os.path.join(tmp, "o.pdf"), "--mode", "perimeter", "--creator-id", "c", "--creator-name", "n", "--purpose", "review"])
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("ASSET_SALT is not set", res.stderr)

    def test_manifest_itself_refuses_to_sign_without_salt(self):
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], name)
            manifest = os.path.join(tmp, "m.json")
            res = self._run_without_salt(MANIFEST_SCRIPT, [
                "--c1-doc", docs["c1"], "--c2-doc", docs["c2"], "--c3-doc", docs["c3"],
                "--ebook-doc", docs["ebook"], "--creator-id", "c", "--creator-name", "n",
                "--product-id", "p", "--output-manifest", manifest,
            ])
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("ASSET_SALT is not set", res.stderr)
            self.assertFalse(os.path.exists(manifest), "no manifest may be written unsigned")

    def test_whitespace_only_salt_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src)
            env = dict(os.environ, ASSET_SALT="   ")
            res = run_cli(
                [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", os.path.join(tmp, "o.pdf"),
                 "--creator-id", "c", "--creator-name", "n", "--mode", "perimeter", "--purpose", "review"], env=env)
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("ASSET_SALT is not set", res.stderr)

    def test_forty_space_salt_is_refused_only_by_the_blank_rule(self):
        """P2: 40 spaces clear the 32-character length rule, so only the strip (blank) rule refuses them."""
        blank = " " * 40
        self.assertGreaterEqual(len(blank), 32)  # the length rule alone would accept this salt
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], name)
            out = os.path.join(tmp, "o.pdf")
            res = run_cli(
                [sys.executable, WATERMARK_SCRIPT, "--input", docs["c1"], "--output", out,
                 "--creator-id", "c", "--creator-name", "n", "--mode", "perimeter", "--purpose", "review"], env=dict(os.environ, ASSET_SALT=blank))
            self.assertNotEqual(res.returncode, 0, "watermark signed with a 40-space salt")
            self.assertIn("ASSET_SALT is not set", res.stderr)
            self.assertFalse(os.path.exists(out), "a refused stamp must not write output")

            manifest = os.path.join(tmp, "m.json")
            res = run_cli([
                sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--creator-id", "c",
                "--creator-name", "n", "--product-id", "p", "--output-manifest", manifest], env=dict(os.environ, ASSET_SALT=blank))
            self.assertNotEqual(res.returncode, 0, "manifest signed with a 40-space salt")
            self.assertIn("ASSET_SALT is not set", res.stderr)
            self.assertFalse(os.path.exists(manifest), "no manifest may be written with a blank salt")

    def test_short_salt_is_refused_by_both_scripts(self):
        """P2: ASSET_SALT must be at least 32 characters. A short salt makes the HMAC forgeable."""
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src)
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], name)
            for short in ("x", "a" * 31, " " + "a" * 30):
                with self.subTest(salt_length=len(short)):
                    res = run_cli(
                        [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", os.path.join(tmp, "o.pdf"),
                         "--creator-id", "c", "--creator-name", "n", "--mode", "perimeter", "--purpose", "review"], env=dict(os.environ, ASSET_SALT=short))
                    self.assertNotEqual(res.returncode, 0, "watermark signed with a short salt")
                    self.assertIn("ASSET_SALT", res.stderr)
                    manifest = os.path.join(tmp, "m.json")
                    res = run_cli([
                        sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                        "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--creator-id", "c",
                        "--creator-name", "n", "--product-id", "p", "--output-manifest", manifest], env=dict(os.environ, ASSET_SALT=short))
                    self.assertNotEqual(res.returncode, 0, "manifest signed with a short salt")
                    self.assertFalse(os.path.exists(manifest), "no manifest may be written with a short salt")

    def test_salt_of_exactly_32_characters_is_accepted(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src)
            res = run_cli(
                [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", os.path.join(tmp, "o.pdf"),
                 "--creator-id", "c", "--creator-name", "n", "--mode", "perimeter", "--purpose", "review"], env=dict(os.environ, ASSET_SALT="a" * 32))
            self.assertEqual(res.returncode, 0, res.stderr)

    def test_manifest_salt_boundary_refuses_31_and_accepts_32(self):
        """The manifest path must enforce the same 32-character floor as the watermarker."""
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], name)
            manifest = os.path.join(tmp, "m.json")

            def generate(salt):
                return run_cli([
                    sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                    "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--creator-id", "c",
                    "--creator-name", "n", "--product-id", "p", "--output-manifest", manifest], env=dict(os.environ, ASSET_SALT=salt))

            res = generate("a" * 31)
            self.assertNotEqual(res.returncode, 0, "manifest signed with a 31-character salt")
            self.assertIn("ASSET_SALT is not set", res.stderr)
            self.assertFalse(os.path.exists(manifest), "no manifest may be written with a 31-character salt")

            res = generate("a" * 32)
            self.assertEqual(res.returncode, 0, f"a 32-character salt must be accepted: {res.stderr}")
            verify = run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", manifest], env=dict(os.environ, ASSET_SALT="a" * 32))
            self.assertEqual(verify.returncode, 0, verify.stderr)

    def test_same_basename_sources_get_distinct_stamped_outputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            d1, d2 = os.path.join(tmp, "d1"), os.path.join(tmp, "d2")
            c1 = os.path.join(d2, "doc.pdf")
            ebook = os.path.join(d1, "doc.pdf")
            create_dummy_pdf(c1, "C1 contract")
            create_dummy_pdf(ebook, "ebook body")
            c2 = os.path.join(tmp, "c2.pdf")
            c3 = os.path.join(tmp, "c3.pdf")
            create_dummy_pdf(c2, "C2")
            create_dummy_pdf(c3, "C3")
            manifest = os.path.join(tmp, "m.json")
            res = run_cli([
                sys.executable, MANIFEST_SCRIPT, "--c1-doc", c1, "--c2-doc", c2, "--c3-doc", c3,
                "--ebook-doc", ebook, "--creator-id", "c", "--creator-name", "n", "--product-id", "p",
                "--output-manifest", manifest, "--output-dir", os.path.join(tmp, "out"), "--stamp-bundle"])
            self.assertEqual(res.returncode, 0, res.stderr)
            with open(manifest) as f:
                stamped = json.load(f)["stamped_artifacts"]
            self.assertEqual(len(set(stamped.values())), 4, f"stamped outputs collide: {stamped}")
            with open(c1, "rb") as f:
                c1_sha = hashlib.sha256(f.read()).hexdigest()
            self.assertEqual(pypdf.PdfReader(stamped["c1"]).metadata.get("/SourceSha256"), c1_sha)

    def test_watermark_refuses_to_overwrite_its_input(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src)
            with open(src, "rb") as f:
                before = f.read()
            res = run_cli(
                [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", src,
                 "--creator-id", "c", "--creator-name", "n", "--mode", "diagonal"], env=dict(os.environ, ASSET_SALT=TEST_SALT))
            self.assertNotEqual(res.returncode, 0)
            with open(src, "rb") as f:
                self.assertEqual(f.read(), before, "source PDF was overwritten")


class TestManifestSignatureCoversEveryField(unittest.TestCase):
    """P1-1: the root signature covers every manifest field a reader relies on, and --verify rejects any change.

    Verifier exit codes: 0 = verified, 1 = signature mismatch (tampered), 2 = usage, read, parse or salt error.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="bundle_verify_")
        self.docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            self.docs[name] = os.path.join(self.tmp, f"{name}.pdf")
            create_dummy_pdf(self.docs[name], f"{name} body")
        self.manifest = os.path.join(self.tmp, "bundle_manifest.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT,
            "--c1-doc", self.docs["c1"], "--c2-doc", self.docs["c2"], "--c3-doc", self.docs["c3"],
            "--ebook-doc", self.docs["ebook"], "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", self.manifest,
            "--output-dir", os.path.join(self.tmp, "stamped"), "--stamp-bundle",
        ])
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(self.manifest, encoding="utf-8") as f:
            self.original = json.load(f)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _verify(self, path):
        return run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", path])

    def _write(self, manifest, path):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2)
        return path

    def test_untouched_manifest_verifies(self):
        res = self._verify(self.manifest)
        self.assertEqual(res.returncode, 0, res.stderr)

    def test_reserialized_manifest_still_verifies(self):
        """The signed form is canonical: key order and whitespace must not matter."""
        path = os.path.join(self.tmp, "reserialized.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(self.original, f, sort_keys=True, separators=(",", ":"))
        res = self._verify(path)
        self.assertEqual(res.returncode, 0, res.stderr)

    @staticmethod
    def _leaves(node, path=()):
        """Yields (path, value) for every leaf of a nested manifest, so no field is hand-listed."""
        if isinstance(node, dict):
            for key in node:
                yield from TestManifestSignatureCoversEveryField._leaves(node[key], path + (key,))
        else:
            yield path, node

    def test_editing_every_leaf_fails_verification(self):
        leaves = list(self._leaves(self.original))
        # The generated manifest has 33 leaves, including the signature. Fewer means the walker lost fields.
        self.assertGreaterEqual(len(leaves), 33, f"walker found only {len(leaves)} leaves")
        for path, value in leaves:
            with self.subTest(field="/".join(path)):
                tampered = copy.deepcopy(self.original)
                node = tampered
                for key in path[:-1]:
                    node = node[key]
                if isinstance(value, bool):
                    node[path[-1]] = not value
                elif isinstance(value, str):
                    node[path[-1]] = value + "X"
                else:
                    self.fail(f"unexpected leaf type at {'/'.join(path)}: {type(value).__name__}")
                res = self._verify(self._write(tampered, os.path.join(self.tmp, "tampered.json")))
                self.assertEqual(res.returncode, 1, f"edit to {'/'.join(path)} was not rejected: {res.stdout} {res.stderr}")

    def test_added_or_removed_field_fails_verification(self):
        added = copy.deepcopy(self.original)
        added["reviewer"] = "someone"
        res = self._verify(self._write(added, os.path.join(self.tmp, "added.json")))
        self.assertEqual(res.returncode, 1, res.stderr)

        removed = copy.deepcopy(self.original)
        del removed["created_at"]
        res = self._verify(self._write(removed, os.path.join(self.tmp, "removed.json")))
        self.assertEqual(res.returncode, 1, res.stderr)


class TestVerifyExitCodes(unittest.TestCase):
    """P1: --verify exits 0 untouched, 1 tampered, 2 for any usage, read, parse, or salt error.

    Exit 1 means tampered and must never be produced by a read or parse failure.
    """

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="bundle_exit_")
        self.docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            self.docs[name] = os.path.join(self.tmp, f"{name}.pdf")
            create_dummy_pdf(self.docs[name], f"{name} body")
        self.good = os.path.join(self.tmp, "bundle_manifest.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT,
            "--c1-doc", self.docs["c1"], "--c2-doc", self.docs["c2"], "--c3-doc", self.docs["c3"],
            "--ebook-doc", self.docs["ebook"], "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", self.good,
        ])
        self.assertEqual(res.returncode, 0, res.stderr)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _verify(self, path, env=None):
        return run_cli(
            [sys.executable, MANIFEST_SCRIPT, "--verify", path],
            env=env if env is not None else dict(os.environ),
        )

    def _assert_usage_error(self, res, label):
        self.assertEqual(res.returncode, 2, f"{label}: expected exit 2, got {res.returncode}; stderr={res.stderr!r}")
        self.assertNotIn("Traceback", res.stderr, f"{label}: a raw traceback leaked to stderr")
        self.assertEqual(len(res.stderr.strip().splitlines()), 1, f"{label}: expected one line, got {res.stderr!r}")

    def test_missing_file_exits_2(self):
        res = self._verify(os.path.join(self.tmp, "does_not_exist.json"))
        self._assert_usage_error(res, "missing file")

    def test_malformed_json_exits_2(self):
        bad = os.path.join(self.tmp, "malformed.json")
        with open(bad, "w", encoding="utf-8") as f:
            f.write('{"bundle_id": ')
        self._assert_usage_error(self._verify(bad), "malformed JSON")

    def test_undecodable_bytes_exit_2(self):
        bad = os.path.join(self.tmp, "binary.json")
        with open(bad, "wb") as f:
            f.write(b"\xff\xfe\x00\x81")
        self._assert_usage_error(self._verify(bad), "undecodable bytes")

    def test_non_object_json_exits_2(self):
        for label, body in (("array", "[1, 2]"), ("string", '"x"'), ("null", "null")):
            with self.subTest(body=label):
                path = os.path.join(self.tmp, f"non_object_{label}.json")
                with open(path, "w", encoding="utf-8") as f:
                    f.write(body)
                self._assert_usage_error(self._verify(path), f"non-object JSON ({label})")

    def test_unset_salt_exits_2(self):
        env = {k: v for k, v in os.environ.items() if k != "ASSET_SALT"}
        self._assert_usage_error(self._verify(self.good, env), "unset salt")

    def test_short_salt_exits_2(self):
        env = dict(os.environ, ASSET_SALT="a" * 31)
        self._assert_usage_error(self._verify(self.good, env), "31-character salt")

    def test_forty_space_salt_exits_2(self):
        """A blank salt of valid length is refused by the strip rule alone."""
        env = dict(os.environ, ASSET_SALT=" " * 40)
        self._assert_usage_error(self._verify(self.good, env), "40-space salt")

    def test_salt_with_bytes_that_are_not_utf8_exits_2(self):
        """os.environ keeps undecodable bytes as surrogates. That is a salt error: exit 2, one line, no traceback."""
        env = dict(os.environ, ASSET_SALT="a" * 39 + "\udcff")
        self._assert_usage_error(self._verify(self.good, env), "undecodable salt bytes")

    def test_watermark_salt_with_bytes_that_are_not_utf8_exits_2(self):
        """Direct watermark_pdf.py exits 2 without traceback when ASSET_SALT contains undecodable bytes."""
        env = dict(os.environ, ASSET_SALT="a" * 39 + "\udcff")
        out = os.path.join(self.tmp, "bad_salt.pdf")
        res = run_cli([
            sys.executable, WATERMARK_SCRIPT,
            "--input", self.docs["c1"],
            "--output", out,
            "--creator-id", "example-creator",
            "--creator-name", "the owner",
            "--mode", "perimeter",
            "--purpose", "review",
        ], env=env)
        self._assert_usage_error(res, "watermark undecodable salt bytes")
        self.assertFalse(os.path.exists(out))

    def test_wrong_salt_of_valid_length_is_tampered_not_usage(self):
        """A valid-length salt that differs from the signing salt is a verdict (exit 1), not a usage error."""
        self.assertEqual(self._verify(self.good, dict(os.environ, ASSET_SALT="b" * 32)).returncode, 1)

    def test_missing_or_non_string_signature_is_tampered_without_traceback(self):
        with open(self.good, encoding="utf-8") as f:
            base = json.load(f)
        cases = {
            "missing": lambda m: m.pop("bundle_root_signature"),
            "number": lambda m: m.__setitem__("bundle_root_signature", 123),
            "null": lambda m: m.__setitem__("bundle_root_signature", None),
        }
        for label, mutate in cases.items():
            with self.subTest(signature=label):
                manifest = copy.deepcopy(base)
                mutate(manifest)
                path = os.path.join(self.tmp, f"sig_{label}.json")
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(manifest, f)
                res = self._verify(path)
                self.assertEqual(res.returncode, 1, res.stderr)
                self.assertNotIn("Traceback", res.stderr)

    def test_verify_help_documents_exit_2(self):
        """The --verify help must name every exit code, including the usage, read, parse and salt error."""
        res = run_cli([sys.executable, MANIFEST_SCRIPT, "--help"])
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("2 usage, read, parse or salt error", " ".join(res.stdout.split()))

    def test_untouched_manifest_still_exits_0(self):
        res = self._verify(self.good)
        self.assertEqual(res.returncode, 0, res.stderr)


class TestVerifyChecksReferencedFiles(unittest.TestCase):
    """High: a valid root signature is not enough. --verify must also reject a source or stamped file that changed or vanished."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="bundle_refs_")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            self.docs[name] = os.path.join(self.tmp, f"{name}.pdf")
            create_dummy_pdf(self.docs[name], f"{name} body")
        self.manifest = os.path.join(self.tmp, "bundle_manifest.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT,
            "--c1-doc", self.docs["c1"], "--c2-doc", self.docs["c2"], "--c3-doc", self.docs["c3"],
            "--ebook-doc", self.docs["ebook"], "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", self.manifest,
            "--output-dir", os.path.join(self.tmp, "stamped"), "--stamp-bundle",
        ])
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(self.manifest, encoding="utf-8") as f:
            self.stamped = json.load(f)["stamped_artifacts"]

    def _verify(self):
        return run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", self.manifest])

    def test_untouched_bundle_verifies(self):
        self.assertEqual(self._verify().returncode, 0)

    def test_verify_rejects_signed_partial_stamp_set(self):
        """A validly signed manifest with only a subset of stamped artifacts must fail verification with exit 1."""
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gbm)

        with open(self.manifest, encoding="utf-8") as f:
            manifest = json.load(f)

        key = "c1"
        manifest["stamped_artifacts"] = {key: manifest["stamped_artifacts"][key]}
        manifest[gbm.STAMP_DIGESTS_FIELD] = {
            key: manifest[gbm.STAMP_DIGESTS_FIELD][key]
        }

        salt = TEST_SALT.encode("utf-8")
        manifest[gbm.SIGNATURE_FIELD] = gbm.sign_manifest(manifest, salt)
        manifest[gbm.STAMP_SIGNATURE_FIELD] = gbm.sign_stamped_digests(
            manifest[gbm.SIGNATURE_FIELD],
            manifest[gbm.STAMP_DIGESTS_FIELD],
            salt,
        )

        with open(self.manifest, "w", encoding="utf-8") as f:
            json.dump(manifest, f)

        result = self._verify()
        self.assertEqual(result.returncode, 1, result.stderr)

    def test_changed_source_fails_verification(self):
        create_dummy_pdf(self.docs["c1"], "c1 REPLACED after signing")
        res = self._verify()
        self.assertEqual(res.returncode, 1, f"a changed source still verified: {res.stdout} {res.stderr}")
        self.assertIn("c1_data_accuracy", res.stderr)

    def test_removed_source_fails_verification(self):
        os.remove(self.docs["c2"])
        res = self._verify()
        self.assertEqual(res.returncode, 1, f"a removed source still verified: {res.stdout} {res.stderr}")

    def test_replaced_stamped_file_fails_verification(self):
        create_dummy_pdf(self.stamped["c1"], "stamped copy swapped out")
        res = self._verify()
        self.assertEqual(res.returncode, 1, f"a replaced stamped file still verified: {res.stdout} {res.stderr}")

    def test_removed_stamped_file_fails_verification(self):
        os.remove(self.stamped["ebook"])
        res = self._verify()
        self.assertEqual(res.returncode, 1, f"a removed stamped file still verified: {res.stdout} {res.stderr}")

    def _verify_path(self, path):
        return run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", path])

    def _edited_manifest(self, edit, label):
        with open(self.manifest, encoding="utf-8") as f:
            manifest = json.load(f)
        edit(manifest)
        path = os.path.join(self.tmp, f"{label}.json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(manifest, f)
        return path

    def test_stamped_bytes_changed_with_metadata_intact_fail_verification(self):
        """The edit keeps the stamped file's metadata, so only the signed digest of its bytes can catch it."""
        with open(self.stamped["c1"], "ab") as f:
            f.write(b"\n% page content edited after stamping\n")
        with open(self.manifest, encoding="utf-8") as f:
            root = json.load(f)["bundle_root_signature"]
        self.assertEqual(pypdf.PdfReader(self.stamped["c1"]).metadata.get("/BundleRootHash"), root,
                         "the test edit must leave the metadata intact")
        res = self._verify()
        self.assertEqual(res.returncode, 1, f"an edited stamped file still verified: {res.stdout} {res.stderr}")
        self.assertIn("c1_data_accuracy", res.stderr)

    def test_stamp_digest_edit_fails_verification(self):
        path = self._edited_manifest(lambda m: m["stamped_artifact_sha256"].__setitem__("c1", "0" * 64), "digest_edit")
        self.assertEqual(self._verify_path(path).returncode, 1)

    def test_stamped_digest_and_bytes_changed_together_fail_verification(self):
        """Editing a stamped file and recomputing its digest in the manifest still fails: the digest block is signed
        with the salt, which the editor does not hold."""
        with open(self.stamped["c1"], "ab") as f:
            f.write(b"\n% page content edited after stamping\n")
        with open(self.stamped["c1"], "rb") as f:
            new_digest = hashlib.sha256(f.read()).hexdigest()
        path = self._edited_manifest(lambda m: m["stamped_artifact_sha256"].__setitem__("c1", new_digest), "digest_and_bytes")
        res = self._verify_path(path)
        self.assertEqual(res.returncode, 1, f"a stamped digest changed without the salt still verified: {res.stdout} {res.stderr}")

    def test_stamp_digest_block_cannot_be_removed(self):
        def drop(manifest):
            del manifest["stamped_artifact_sha256"]
            del manifest["stamped_artifact_signature"]
        self.assertEqual(self._verify_path(self._edited_manifest(drop, "digest_dropped")).returncode, 1)

    def test_unreadable_referenced_file_is_a_read_error_not_a_verdict(self):
        """A file the manifest names that exists but cannot be read exits 2 with one line and no traceback."""
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gbm)
        real_hash = gbm._sha256_file
        for label, target in (("source", self.docs["c2"]), ("stamped", self.stamped["c2"])):
            with self.subTest(unreadable=label):
                denied = os.path.abspath(target)

                def unreadable(path, denied=denied):
                    if os.path.abspath(path) == denied:
                        raise PermissionError(errno.EACCES, "Permission denied", path)
                    return real_hash(path)

                err = io.StringIO()
                argv = ["generate_bundle_manifest.py", "--verify", self.manifest]
                with unittest.mock.patch.object(gbm, "_sha256_file", side_effect=unreadable), \
                        unittest.mock.patch.object(sys, "argv", argv), contextlib.redirect_stderr(err), \
                        contextlib.redirect_stdout(io.StringIO()):
                    status = gbm.main()
                self.assertEqual(status, 2, err.getvalue())
                self.assertEqual(len(err.getvalue().strip().splitlines()), 1, err.getvalue())
                self.assertIn("cannot read a file the manifest names", err.getvalue())


class TestManifestParsingIsStrict(unittest.TestCase):
    """High: a duplicate key is rejected, not last-wins. Every parse or encoding failure is exit 2, never a traceback or a tamper verdict."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="bundle_strict_")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            docs[name] = os.path.join(self.tmp, f"{name}.pdf")
            create_dummy_pdf(docs[name], f"{name} body")
        self.good = os.path.join(self.tmp, "bundle_manifest.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"], "--c3-doc", docs["c3"],
            "--ebook-doc", docs["ebook"], "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", self.good,
        ])
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(self.good, encoding="utf-8") as f:
            self.text = f.read()

    def _verify_text(self, text):
        path = os.path.join(self.tmp, "candidate.json")
        with open(path, "w", encoding="utf-8") as f:
            f.write(text)
        return run_cli([sys.executable, MANIFEST_SCRIPT, "--verify", path])

    def test_untouched_text_still_verifies(self):
        self.assertEqual(self._verify_text(self.text).returncode, 0)

    def test_duplicate_top_level_key_is_rejected_not_last_wins(self):
        forged = self.text.replace("{", '{"bundle_id": "BND-FORGED", ', 1)
        res = self._verify_text(forged)
        self.assertEqual(res.returncode, 2, f"duplicate key was not rejected: rc={res.returncode} {res.stdout} {res.stderr}")
        self.assertNotIn("Traceback", res.stderr)

    def test_duplicate_nested_key_is_rejected(self):
        forged = self.text.replace('"creator": {', '"creator": {"id": "forged", ', 1)
        res = self._verify_text(forged)
        self.assertEqual(res.returncode, 2, f"nested duplicate key was not rejected: {res.stdout} {res.stderr}")

    def test_nan_constant_is_a_parse_error(self):
        res = self._verify_text(self.text.replace('"product_id": "500k-playbook"', '"product_id": NaN', 1))
        self.assertEqual(res.returncode, 2, f"NaN was accepted: rc={res.returncode} {res.stderr}")
        self.assertNotIn("Traceback", res.stderr)

    def test_deeply_nested_manifest_is_a_parse_error(self):
        deep = '"deep": ' + "[" * 100000 + "]" * 100000 + ", "
        res = self._verify_text(self.text.replace("{", "{" + deep, 1))
        self.assertEqual(res.returncode, 2, f"deep nesting exited {res.returncode}: {res.stderr[-300:]}")
        self.assertNotIn("Traceback", res.stderr)

    def test_nesting_limit_is_ours_and_ignores_brackets_in_text(self):
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gbm)
        limit = gbm.MAX_NESTING
        gbm._reject_deep_nesting("[" * limit + "]" * limit)
        gbm._reject_deep_nesting('{"a": "' + "[" * 500 + r'\" {' + '"}')
        with self.assertRaisesRegex(ValueError, "nested deeper"):
            gbm._reject_deep_nesting("[" * (limit + 1))

    def test_non_ascii_signature_is_a_tamper_verdict_not_a_crash(self):
        manifest = json.loads(self.text)
        manifest["bundle_root_signature"] = "sígnature-é"
        res = self._verify_text(json.dumps(manifest, ensure_ascii=False))
        self.assertEqual(res.returncode, 1, f"rc={res.returncode}: {res.stderr[-300:]}")
        self.assertNotIn("Traceback", res.stderr)

    def test_lone_surrogate_in_a_field_is_a_parse_error(self):
        res = self._verify_text(self.text.replace('"product_id": "500k-playbook"', '"product_id": "\\udc80"', 1))
        self.assertEqual(res.returncode, 2, f"lone surrogate exited {res.returncode}: {res.stderr[-300:]}")
        self.assertNotIn("Traceback", res.stderr)


class TestProvenanceFingerprintCoversBundleRoot(unittest.TestCase):
    """High: the provenance HMAC must cover the bundle root it is stamped with. Otherwise the root can change without breaking the fingerprint."""

    FIXED_NOW = datetime.datetime(2026, 11, 2, 12, 0, 0, tzinfo=datetime.timezone.utc)

    def _stamp_with_root(self, src, out, root):
        """Runs the stamper in-process with the clock frozen, so only the bundle root differs between calls."""
        spec = importlib.util.spec_from_file_location("watermark_pdf", WATERMARK_SCRIPT)
        wm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(wm)
        frozen_now = self.FIXED_NOW

        class FrozenDatetime(datetime.datetime):
            @classmethod
            def now(cls, tz=None):
                return frozen_now

        argv = ["watermark_pdf.py", "--input", src, "--output", out, "--creator-id", "c",
                "--creator-name", "n", "--mode", "perimeter", "--purpose", "review", "--bundle-root-hash", root]
        with unittest.mock.patch.object(wm, "datetime", types.SimpleNamespace(datetime=FrozenDatetime, timezone=datetime.timezone)), \
                unittest.mock.patch.object(sys, "argv", argv):
            wm.main()
        return pypdf.PdfReader(out).metadata

    def test_changing_the_bundle_root_changes_the_fingerprint(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src, "x")
            first = self._stamp_with_root(src, os.path.join(tmp, "a.pdf"), "a" * 64)
            second = self._stamp_with_root(src, os.path.join(tmp, "b.pdf"), "b" * 64)
            self.assertEqual(first["/BundleRootHash"], "a" * 64)
            self.assertEqual(second["/BundleRootHash"], "b" * 64)
            self.assertNotEqual(first["/ProvenanceFingerprint"], second["/ProvenanceFingerprint"],
                                "the provenance fingerprint does not cover the bundle root it is stamped with")


class TestStampReadsTheSourceOnce(unittest.TestCase):
    """Medium: the digest written to /SourceSha256 must describe the bytes the PDF parser reads, not a second read of the path."""

    @staticmethod
    def _load_watermarker():
        spec = importlib.util.spec_from_file_location("watermark_pdf", WATERMARK_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_parser_consumes_the_bytes_that_were_hashed(self):
        wm = self._load_watermarker()
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src, "original")
            out = os.path.join(tmp, "o.pdf")
            seen = {}
            real_reader = pypdf.PdfReader

            def spy(stream, *args, **kwargs):
                if "parsed" not in seen:
                    if isinstance(stream, str):
                        # The old code reopens the path here: swap the file first to simulate a concurrent replacement.
                        create_dummy_pdf(src, "swapped in after hashing")
                        with open(stream, "rb") as f:
                            seen["parsed"] = f.read()
                    else:
                        seen["parsed"] = stream.getvalue()
                return real_reader(stream, *args, **kwargs)

            argv = ["watermark_pdf.py", "--input", src, "--output", out, "--creator-id", "c",
                    "--creator-name", "n", "--mode", "perimeter", "--purpose", "review", "--bundle-id", "BND-T-9"]
            with unittest.mock.patch.object(pypdf, "PdfReader", side_effect=spy), \
                    unittest.mock.patch.object(sys, "argv", argv):
                wm.main()
            self.assertIn("parsed", seen)
            parsed_sha = hashlib.sha256(seen["parsed"]).hexdigest()
            self.assertEqual(real_reader(out).metadata.get("/SourceSha256"), parsed_sha,
                             "/SourceSha256 describes different bytes from the ones the parser read")


class TestOverlayStreamsAreLatin1Exact(unittest.TestCase):
    """Medium/Low: overlay streams must be encodable, and /Length must count the bytes actually written."""

    @staticmethod
    def _assert_length_matches(testcase, pdf: bytes):
        m = re.search(rb"/Length (\d+) >>\nstream\n", pdf)
        testcase.assertIsNotNone(m, "no stream length found")
        end = pdf.index(b"endstream", m.end())
        testcase.assertEqual(int(m.group(1)), end - m.end(), "declared /Length differs from the stream bytes written")

    def test_perimeter_length_counts_latin1_bytes(self):
        wm = TestStampReadsTheSourceOnce._load_watermarker()
        pdf = wm.generate_perimeter_overlay_pdf(612, 792, "BND-T-9", "abcd", "Zoé", 1, 1)
        self._assert_length_matches(self, pdf)

    def test_diagonal_length_counts_latin1_bytes(self):
        wm = TestStampReadsTheSourceOnce._load_watermarker()
        pdf = wm.generate_diagonal_overlay_pdf(612, 792, "CONFIDENTIAL REVIEW COPY - ZOÉ")
        self._assert_length_matches(self, pdf)

    def test_overlay_text_refuses_characters_outside_latin1(self):
        wm = TestStampReadsTheSourceOnce._load_watermarker()
        self.assertEqual(wm.overlay_text("Zoé"), "Zoé")
        with self.assertRaises(ValueError):
            wm.overlay_text("Zoé Ω 漢")


class TestStampRefusesWhatItCannotShow(unittest.TestCase):
    """High: a name outside Latin-1 must never reach the stamp as '?'. The stamp refuses it with a clear error and writes nothing."""

    def test_stamper_refuses_non_latin1_name_in_both_modes_and_writes_nothing(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src, "x")
            cases = (
                ("perimeter", "c1_data_accuracy", "Zoé Ω 漢"),
                ("diagonal", "review", "Zoé Ω 漢"),
                # The diagonal text is upper-cased: 'ÿ' is Latin-1 but its upper case 'Ÿ' is not.
                ("diagonal", "review", "Aÿ"),
            )
            for mode, purpose, name in cases:
                with self.subTest(mode=mode, name=name):
                    out = os.path.join(tmp, f"o_{mode}_{len(name)}.pdf")
                    res = run_cli(
                        [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out, "--creator-id", "c",
                         "--creator-name", name, "--mode", mode, "--purpose", purpose], env=dict(os.environ, ASSET_SALT=TEST_SALT))
                    self.assertNotEqual(res.returncode, 0, f"{mode} stamped {name!r} without refusing it")
                    self.assertIn("Latin-1", res.stderr)
                    self.assertFalse(os.path.exists(out), "a refused stamp left an output file")

    def test_bundle_with_stamp_and_non_latin1_name_exits_2_and_writes_no_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], f"{name} body")
            manifest = os.path.join(tmp, "m.json")
            out_dir = os.path.join(tmp, "out")
            res = run_cli([
                sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--creator-id", "example-creator",
                "--creator-name", "Zoé Ω 漢", "--product-id", "500k-playbook", "--output-manifest", manifest,
                "--output-dir", out_dir, "--stamp-bundle"], env=dict(os.environ, ASSET_SALT=TEST_SALT))
            self.assertEqual(res.returncode, 2, f"expected a usage refusal, got {res.returncode}: {res.stderr[-300:]}")
            self.assertFalse(os.path.exists(manifest), "a refused stamp left a signed manifest")
            leftover = sorted(os.listdir(out_dir)) if os.path.isdir(out_dir) else []
            self.assertEqual([n for n in leftover if n.endswith(".bundle_stamped.pdf")], [])


    def test_bundle_with_stamp_and_non_latin1_creator_id_exits_2_and_writes_no_manifest(self):
        """The creator id feeds the bundle id, and the bundle id is stamped, so a non-Latin-1 creator id is refused the same way."""
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                create_dummy_pdf(docs[name], f"{name} body")
            manifest = os.path.join(tmp, "m.json")
            out_dir = os.path.join(tmp, "out")
            res = run_cli([
                sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--creator-id", "作者-01",
                "--creator-name", "the owner", "--product-id", "500k-playbook", "--output-manifest", manifest,
                "--output-dir", out_dir, "--stamp-bundle"], env=dict(os.environ, ASSET_SALT=TEST_SALT))
            self.assertEqual(res.returncode, 2, f"expected a usage refusal, got {res.returncode}: {res.stderr[-300:]}")
            self.assertIn("Latin-1", res.stderr)
            self.assertFalse(os.path.exists(manifest), "a refused creator id left a signed manifest")
            leftover = sorted(os.listdir(out_dir)) if os.path.isdir(out_dir) else []
            self.assertEqual([n for n in leftover if n.endswith(".bundle_stamped.pdf")], [])


class TestBlankIdentifiersAreRefusedBeforeSigning(unittest.TestCase):
    """Finding 2: a blank creator-id, creator-name or product-id must stop the run before anything is signed."""

    BLANKS = ("", "   ")

    def test_manifest_refuses_each_blank_identifier_and_writes_no_manifest(self):
        base = {"--creator-id": "example-creator", "--creator-name": "the owner", "--product-id": "500k-playbook"}
        for flag in base:
            for blank in self.BLANKS:
                with self.subTest(flag=flag, value=blank), tempfile.TemporaryDirectory() as tmp:
                    docs = {}
                    for name in ("c1", "c2", "c3", "ebook"):
                        docs[name] = os.path.join(tmp, f"{name}.pdf")
                        create_dummy_pdf(docs[name], f"{name} body")
                    manifest = os.path.join(tmp, "m.json")
                    argv = [sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"],
                            "--c3-doc", docs["c3"], "--ebook-doc", docs["ebook"], "--output-manifest", manifest]
                    for key, value in base.items():
                        argv += [key, blank if key == flag else value]
                    res = run_cli(argv,
                                         env=dict(os.environ, ASSET_SALT=TEST_SALT))
                    self.assertNotEqual(res.returncode, 0, f"a blank {flag} was signed")
                    self.assertFalse(os.path.exists(manifest), f"a blank {flag} left a manifest")

    def test_stamper_refuses_each_blank_identifier_and_writes_no_output(self):
        base = {"--creator-id": "c", "--creator-name": "the owner"}
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "x.pdf")
            create_dummy_pdf(src, "x")
            for flag in base:
                for blank in self.BLANKS:
                    with self.subTest(flag=flag, value=blank):
                        out = os.path.join(tmp, f"o_{flag.strip('-')}_{len(blank)}.pdf")
                        argv = [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out]
                        for key, value in base.items():
                            argv += [key, blank if key == flag else value]
                        res = run_cli(argv,
                                             env=dict(os.environ, ASSET_SALT=TEST_SALT))
                        self.assertNotEqual(res.returncode, 0, f"a blank {flag} was stamped and signed")
                        self.assertFalse(os.path.exists(out), f"a blank {flag} left an output file")


class TestBundlePublishIsAtomicAndBounded(unittest.TestCase):
    """Medium: a failed run publishes no partial bundle, stamped paths are absolute, and sources are not held in memory."""

    @staticmethod
    def _load_generator():
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def _docs(self, tmp):
        docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            docs[name] = os.path.join(tmp, f"{name}.pdf")
            create_dummy_pdf(docs[name], f"{name} body")
        return docs

    def test_failed_fourth_stamp_publishes_no_stamped_outputs(self):
        gbm = self._load_generator()
        real_run = subprocess.run
        calls = {"stamps": 0}

        def fail_on_fourth_stamp(cmd, *args, **kwargs):
            if os.path.basename(str(cmd[1])) == "watermark_pdf.py":
                calls["stamps"] += 1
                if calls["stamps"] == 4:
                    return types.SimpleNamespace(returncode=1, stdout="", stderr="ebook stamp boom")
            return real_run(cmd, *args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            docs = self._docs(tmp)
            out_dir = os.path.join(tmp, "out")
            manifest = os.path.join(tmp, "m.json")
            with unittest.mock.patch.object(gbm.subprocess, "run", side_effect=fail_on_fourth_stamp):
                with self.assertRaisesRegex(RuntimeError, "Failed to stamp ebook"):
                    gbm.create_bundle({"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]}, "example-creator",
                                      "the owner", "500k-playbook", manifest, output_dir=out_dir, stamp_bundle=True)
            self.assertEqual(calls["stamps"], 4, "the failure was not on the fourth stamp")
            published = sorted(n for n in os.listdir(out_dir) if n.endswith(".bundle_stamped.pdf"))
            self.assertEqual(published, [], f"a failed run left stamped outputs at their final paths: {published}")
            self.assertFalse(os.path.exists(manifest))

    def test_relative_output_dir_yields_absolute_stamped_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            docs = self._docs(tmp)
            res = run_cli([
                sys.executable, MANIFEST_SCRIPT, "--c1-doc", docs["c1"], "--c2-doc", docs["c2"], "--c3-doc", docs["c3"],
                "--ebook-doc", docs["ebook"], "--creator-id", "c", "--creator-name", "n", "--product-id", "p",
                "--output-manifest", "m.json", "--output-dir", "out", "--stamp-bundle"], cwd=tmp)
            self.assertEqual(res.returncode, 0, res.stderr)
            with open(os.path.join(tmp, "m.json"), encoding="utf-8") as f:
                stamped = json.load(f)["stamped_artifacts"]
            self.assertEqual(len(stamped), 4)
            for key, path in stamped.items():
                self.assertTrue(os.path.isabs(path), f"{key} stamped path is relative: {path}")

    def test_stamp_subprocess_has_a_timeout_and_a_timeout_fails_the_bundle(self):
        """Medium: a stuck stamper must fail the bundle, not hang it. The subprocess call carries a finite timeout."""
        gbm = self._load_generator()
        real_run = subprocess.run
        seen = {}

        def stuck_stamp(cmd, *args, **kwargs):
            if os.path.basename(str(cmd[1])) == "watermark_pdf.py":
                seen["timeout"] = kwargs.get("timeout")
                raise subprocess.TimeoutExpired("watermark_pdf.py", kwargs.get("timeout") or 0)
            return real_run(cmd, *args, **kwargs)

        with tempfile.TemporaryDirectory() as tmp:
            docs = self._docs(tmp)
            manifest = os.path.join(tmp, "m.json")
            with unittest.mock.patch.object(gbm.subprocess, "run", side_effect=stuck_stamp):
                with self.assertRaisesRegex(RuntimeError, "Failed to stamp c1.*timed out"):
                    gbm.create_bundle({"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]}, "example-creator",
                                      "the owner", "500k-playbook", manifest,
                                      output_dir=os.path.join(tmp, "out"), stamp_bundle=True)
            self.assertIsInstance(seen.get("timeout"), (int, float), "the stamp subprocess was started without a timeout")
            self.assertGreater(seen["timeout"], 0)
            self.assertFalse(os.path.exists(manifest), "a timed-out stamp must not leave a manifest")

    def test_creator_name_that_looks_like_an_option_is_stamped_literally(self):
        """Medium: values pass as --flag=value, so a name starting with '-' or holding shell syntax is data, never an option or a command."""
        gbm = self._load_generator()
        # No space in the name: argparse reads a '-'-prefixed token that contains a space as a value, so only a
        # space-free token reaches the option-parsing path that this test is about.
        name = "-Jane$(touch${IFS}INJECTED_MARK)"
        with tempfile.TemporaryDirectory() as tmp:
            docs = self._docs(tmp)
            manifest = os.path.join(tmp, "m.json")
            cwd = os.getcwd()
            real_run = subprocess.run
            argvs = []

            def record(cmd, *args, **kwargs):
                argvs.append(list(cmd))
                return real_run(cmd, *args, **kwargs)

            os.chdir(tmp)
            try:
                with unittest.mock.patch.object(gbm.subprocess, "run", side_effect=record):
                    gbm.create_bundle({"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]}, "example-creator", name,
                                      "500k-playbook", manifest, output_dir=os.path.join(tmp, "out"), stamp_bundle=True)
            finally:
                os.chdir(cwd)
            self.assertEqual(len(argvs), 4)
            for argv in argvs:
                self.assertFalse(any(name in token or "INJECTED" in token for token in argv),
                                 f"the creator name reached the stamper's argv: {argv}")
            self.assertFalse(os.path.exists(os.path.join(tmp, "INJECTED_MARK")), "a shell ran on the creator name")
            with open(manifest, encoding="utf-8") as f:
                stamped = json.load(f)["stamped_artifacts"]
            self.assertEqual(pypdf.PdfReader(stamped["c1"]).metadata.get("/Author"), name)

    def test_hashing_large_sources_does_not_hold_them_in_memory(self):
        import tracemalloc
        gbm = self._load_generator()
        size = 8 * 1024 * 1024
        with tempfile.TemporaryDirectory() as tmp:
            docs = {}
            for name in ("c1", "c2", "c3", "ebook"):
                docs[name] = os.path.join(tmp, f"{name}.pdf")
                with open(docs[name], "wb") as f:
                    f.write(b"x" * size)
            tracemalloc.start()
            try:
                gbm.create_bundle({"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]}, "c", "n", "p",
                                  os.path.join(tmp, "m.json"))
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
        self.assertLess(peak, 4 * 1024 * 1024, f"peak {peak} bytes: the four {size}-byte sources were held whole")


class TestStamperRefusesDiagonalOnContracts(unittest.TestCase):
    """P2: diagonal stamping is for media only. The stamper refuses it on any contract document."""

    @staticmethod
    def _contract_purposes():
        """The contract list comes from the stamper's own constant, never a copy in this test."""
        spec = importlib.util.spec_from_file_location("watermark_pdf", WATERMARK_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return sorted(module.CONTRACT_PURPOSES)

    def test_diagonal_stamp_on_each_contract_purpose_is_refused(self):
        purposes = self._contract_purposes()
        self.assertTrue(purposes, "CONTRACT_PURPOSES is empty; the refusal would not be tested")
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "contract.pdf")
            create_dummy_pdf(src)
            for purpose in purposes:
                with self.subTest(purpose=purpose):
                    out = os.path.join(tmp, f"{purpose}.pdf")
                    res = run_cli(
                        [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out,
                         "--creator-id", "c", "--creator-name", "n", "--mode", "diagonal",
                         "--purpose", purpose, "--bundle-id", "BND-TEST-002"], env=dict(os.environ, ASSET_SALT=TEST_SALT))
                    self.assertNotEqual(res.returncode, 0, f"diagonal stamp on contract purpose {purpose} exited 0")
                    self.assertIn(f"diagonal stamping is refused for contract purpose '{purpose}'", res.stderr)
                    self.assertFalse(os.path.exists(out), "a refused stamp must not write output")

    def test_every_contract_purpose_is_an_accepted_argparse_choice(self):
        """A purpose in CONTRACT_PURPOSES must also be accepted by --purpose, or it can never be stamped."""
        purposes = self._contract_purposes()
        with tempfile.TemporaryDirectory() as tmp:
            src = os.path.join(tmp, "contract.pdf")
            create_dummy_pdf(src)
            for purpose in purposes:
                with self.subTest(purpose=purpose):
                    out = os.path.join(tmp, f"{purpose}.perimeter.pdf")
                    res = run_cli(
                        [sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out,
                         "--creator-id", "c", "--creator-name", "n", "--mode", "perimeter",
                         "--purpose", purpose, "--bundle-id", "BND-TEST-002"], env=dict(os.environ, ASSET_SALT=TEST_SALT))
                    self.assertEqual(res.returncode, 0, f"perimeter stamp rejected for {purpose}: {res.stderr}")


class TestStampedBytesAreTheHashedBytes(unittest.TestCase):
    """P1-2: a source replaced after it was hashed must not make the stamped output differ from the signed digest."""

    PAIRS = (
        ("c1", "c1_data_accuracy"), ("c2", "c2_release_approval"),
        ("c3", "c3_publisher_agreement"), ("ebook", "ebook_asset"),
    )

    def _create_bundle_with_swap(self, gbm, swap_key):
        """Hashes every source, then replaces the swap_key source before the first stamping subprocess runs."""
        real_run = subprocess.run
        with tempfile.TemporaryDirectory() as tmp:
            docs = {name: os.path.join(tmp, f"{name}.pdf") for name in ("c1", "c2", "c3", "ebook")}
            for name, path in docs.items():
                create_dummy_pdf(path, f"{name} original")
            original = {}
            for name, path in docs.items():
                with open(path, "rb") as f:
                    original[name] = hashlib.sha256(f.read()).hexdigest()

            swapped = {"done": False}

            def swap_then_run(cmd, *args, **kwargs):
                if not swapped["done"]:
                    swapped["done"] = True
                    create_dummy_pdf(docs[swap_key], f"{swap_key} SWAPPED after hashing")
                return real_run(cmd, *args, **kwargs)

            with unittest.mock.patch.object(gbm.subprocess, "run", side_effect=swap_then_run):
                manifest = gbm.create_bundle(
                    {"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]},
                    "example-creator", "the owner", "500k-playbook",
                    os.path.join(tmp, "manifest.json"), output_dir=os.path.join(tmp, "out"), stamp_bundle=True,
                )
            # Read the stamped outputs here: the temporary directory is removed when this block exits.
            stamped_sha = {
                key: pypdf.PdfReader(path).metadata.get("/SourceSha256")
                for key, path in manifest["stamped_artifacts"].items()
            }
            return swapped["done"], original, manifest, stamped_sha

    def test_source_swapped_between_hash_and_stamp_is_not_what_gets_stamped(self):
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gbm)
        for swap_key, artifact in self.PAIRS:
            with self.subTest(swapped_source=swap_key):
                swapped, original, manifest, stamped_sha = self._create_bundle_with_swap(gbm, swap_key)
                self.assertTrue(swapped, f"the {swap_key} swap never ran; the test proves nothing")
                signed = manifest["artifacts"][artifact]["sha256"]
                self.assertEqual(signed, original[swap_key], f"{artifact}: signed digest is not the hashed bytes")
                self.assertEqual(stamped_sha[swap_key], signed, f"{artifact}: stamped bytes differ from the signed digest")


class TestLaunchGateClaimsAreNotOverstated(unittest.TestCase):
    """High: the manifest must not sign a launch-gate result or a legal-text check that the generator never computed."""

    def test_identical_c2_and_ebook_does_not_sign_a_passed_gate(self):
        tmp = tempfile.mkdtemp(prefix="bundle_gate_")
        self.addCleanup(shutil.rmtree, tmp, True)
        same = os.path.join(tmp, "same.pdf")  # C2 and the e-book are the same bytes: the case the finding names
        create_dummy_pdf(same, "identical release bytes")
        c1, c3 = os.path.join(tmp, "c1.pdf"), os.path.join(tmp, "c3.pdf")
        create_dummy_pdf(c1, "c1 body")
        create_dummy_pdf(c3, "c3 body")
        manifest_path = os.path.join(tmp, "m.json")
        res = run_cli([
            sys.executable, MANIFEST_SCRIPT, "--c1-doc", c1, "--c2-doc", same, "--c3-doc", c3,
            "--ebook-doc", same, "--creator-id", "example-creator", "--creator-name", "the owner",
            "--product-id", "500k-playbook", "--output-manifest", manifest_path])
        self.assertEqual(res.returncode, 0, res.stderr)
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
        self.assertTrue(manifest["artifacts"]["c2_release_approval"]["identical_to_asset_binary"])
        self.assertFalse(manifest["security_policy"]["launch_gate_verified"], "the generator never runs the launch gate")
        self.assertFalse(manifest["security_policy"]["zero_obscured_legal_text"], "the generator never checks page content")
        self.assertEqual(manifest["status"], "PENDING_LAUNCH_GATE")


class TestSaltHelperHasOneHome(unittest.TestCase):
    """P3: the salt rule lives in one module that both scripts import, so the refusal cannot drift apart."""

    @staticmethod
    def _load(path, name):
        spec = importlib.util.spec_from_file_location(name, path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def test_both_scripts_use_the_shared_salt_function(self):
        scripts_dir = os.path.dirname(MANIFEST_SCRIPT)
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        shared = importlib.import_module("bundle_salt")
        gbm = self._load(MANIFEST_SCRIPT, "generate_bundle_manifest")
        wm = self._load(WATERMARK_SCRIPT, "watermark_pdf")
        self.assertIs(gbm.fingerprint_salt, shared.fingerprint_salt, "generate_bundle_manifest has its own salt helper")
        self.assertIs(wm.fingerprint_salt, shared.fingerprint_salt, "watermark_pdf has its own salt helper")

    def test_salt_function_is_defined_in_exactly_one_script_file(self):
        scripts_dir = os.path.dirname(MANIFEST_SCRIPT)
        definers = []
        for name in sorted(os.listdir(scripts_dir)):
            if name.endswith(".py"):
                with open(os.path.join(scripts_dir, name), encoding="utf-8") as f:
                    if "def fingerprint_salt(" in f.read():
                        definers.append(name)
        self.assertEqual(len(definers), 1, f"fingerprint_salt is defined in {definers}")


def _file_digest(path: str) -> str:
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


class TestOutputPathsNeverOverwriteSources(unittest.TestCase):
    """A destination that is a source document, or that another output names, is refused before anything reaches its final path."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        patch = unittest.mock.patch.dict(os.environ, {"ASSET_SALT": TEST_SALT})
        patch.start()
        self.addCleanup(patch.stop)
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        self.gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.gbm)
        self.src_dir = os.path.join(self.tmp, "src")
        os.makedirs(self.src_dir)
        self.docs = {}
        for key in ("c1", "c2", "c3", "ebook"):
            path = os.path.join(self.src_dir, f"{key}.pdf")
            create_dummy_pdf(path, key)
            self.docs[key] = path

    def _bundle(self, output_manifest, output_dir=None, stamp=False, docs=None):
        d = docs or self.docs
        return self.gbm.create_bundle({"c1": d["c1"], "c2": d["c2"], "c3": d["c3"], "ebook": d["ebook"]}, "example-creator", "the owner",
                                      "sample-product", output_manifest, output_dir=output_dir, stamp_bundle=stamp)

    def test_manifest_path_that_is_a_source_is_refused_and_source_is_untouched(self):
        before = _file_digest(self.docs["c1"])
        with self.assertRaisesRegex(ValueError, "source document c1"):
            self._bundle(output_manifest=self.docs["c1"])
        self.assertEqual(_file_digest(self.docs["c1"]), before, "the source must not be overwritten")

    def test_stamped_output_that_is_another_source_is_refused_before_any_stamp(self):
        out_dir = os.path.join(self.tmp, "out")
        os.makedirs(out_dir)
        # c1's stamped output is out/c1_doc.bundle_stamped.pdf. Make that the ebook source, so a stamp would overwrite it.
        doc1 = os.path.join(self.src_dir, "doc.pdf")
        create_dummy_pdf(doc1, "c1 source")
        clash = os.path.join(out_dir, "c1_doc.bundle_stamped.pdf")
        create_dummy_pdf(clash, "ebook source")
        docs = dict(self.docs, c1=doc1, ebook=clash)
        before = _file_digest(clash)
        manifest = os.path.join(out_dir, "bundle_manifest.json")
        with self.assertRaisesRegex(ValueError, "source document ebook"):
            self._bundle(output_manifest=manifest, output_dir=out_dir, stamp=True, docs=docs)
        self.assertEqual(_file_digest(clash), before)
        self.assertFalse(os.path.exists(manifest), "no manifest may be written for a refused call")

    def test_manifest_path_equal_to_a_stamped_output_is_refused(self):
        out_dir = os.path.join(self.tmp, "out")
        os.makedirs(out_dir)
        doc1 = os.path.join(self.src_dir, "doc.pdf")
        create_dummy_pdf(doc1, "c1 source")
        docs = dict(self.docs, c1=doc1)
        with self.assertRaisesRegex(ValueError, "both name"):
            self._bundle(output_manifest=os.path.join(out_dir, "c1_doc.bundle_stamped.pdf"),
                         output_dir=out_dir, stamp=True, docs=docs)

    def test_cli_refuses_a_manifest_path_that_is_a_source_with_exit_2(self):
        before = _file_digest(self.docs["c2"])
        env = dict(os.environ, ASSET_SALT=TEST_SALT)
        res = run_cli(
            [sys.executable, MANIFEST_SCRIPT, "--c1-doc", self.docs["c1"], "--c2-doc", self.docs["c2"],
             "--c3-doc", self.docs["c3"], "--ebook-doc", self.docs["ebook"], "--creator-id", "example-creator",
             "--creator-name", "the owner", "--product-id", "sample-product", "--output-manifest", self.docs["c2"]], env=env,
        )
        self.assertEqual(res.returncode, 2, res.stderr)
        self.assertIn("source document c2", res.stderr)
        self.assertEqual(_file_digest(self.docs["c2"]), before)


class TestSiteCheckRoutes(unittest.TestCase):
    """live_site_check.py must check the product page and the creator hub, and derive the hub from the handle."""

    def _load_with_config(self, site_slug):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        os.makedirs(os.path.join(tmp, "payments"))
        with open(os.path.join(tmp, "payments", "config.duane.json"), "w", encoding="utf-8") as f:
            json.dump({"site_slug": site_slug, "price_usd": 1, "title": "t", "checkout_mode": "gated"}, f)
        from pathlib import Path
        fake_book_config = types.ModuleType("book_config")  # live_site_check imports REPO and QA from it
        fake_book_config.REPO = Path(tmp)
        fake_book_config.QA = Path(tmp) / "qa"
        spec = importlib.util.spec_from_file_location(
            "live_site_check", os.path.join(REPO_ROOT, "scripts", "live_site_check.py"))
        module = importlib.util.module_from_spec(spec)
        with unittest.mock.patch.dict(sys.modules, {"book_config": fake_book_config}):
            spec.loader.exec_module(module)
        return module

    def test_pages_are_the_home_page_the_product_page_and_the_creator_hub(self):
        mod = self._load_with_config("example-creator/sample-book")
        self.assertEqual(mod.PAGES, ("/", "/books/example-creator/sample-book/", "/books/example-creator/"))
        self.assertEqual(mod.CREATOR_HUB, "/books/example-creator/")

    def test_hub_is_not_the_product_page(self):
        mod = self._load_with_config("example-creator/sample-book")
        self.assertNotEqual(mod.CREATOR_HUB, mod.PRODUCT_PAGE)


class TestAliasAndRepeatRunOverwrites(unittest.TestCase):
    """A symlink or hard link to a source is the same file, and a second run must not replace a bundle."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.src = os.path.join(self.tmp, "src.pdf")
        create_dummy_pdf(self.src, "source")
        self.digest = _file_digest(self.src)

    def _watermark(self, output):
        env = dict(os.environ, ASSET_SALT=TEST_SALT)
        return run_cli(
            [sys.executable, WATERMARK_SCRIPT, "--input", self.src, "--output", output, "--mode", "perimeter",
             "--creator-id", "c", "--creator-name", "n", "--purpose", "review"], env=env,
        )

    def test_watermark_refuses_a_symlink_to_the_source(self):
        alias = os.path.join(self.tmp, "alias.pdf")
        os.symlink(self.src, alias)
        res = self._watermark(alias)
        self.assertNotEqual(res.returncode, 0, res.stderr)
        self.assertIn("must differ from --input", res.stderr)
        self.assertEqual(_file_digest(self.src), self.digest, "the source must not be overwritten through a symlink")

    def test_watermark_refuses_a_hard_link_to_the_source(self):
        link = os.path.join(self.tmp, "hard.pdf")
        os.link(self.src, link)
        res = self._watermark(link)
        self.assertNotEqual(res.returncode, 0, res.stderr)
        self.assertIn("must differ from --input", res.stderr)
        self.assertEqual(_file_digest(self.src), self.digest)

    def test_watermark_replaces_a_symlink_at_the_output_instead_of_writing_through_it(self):
        """A symlink at the output path is replaced by the new file. Its target, another document, is left alone."""
        victim = os.path.join(self.tmp, "victim.pdf")
        create_dummy_pdf(victim, "victim")
        before = _file_digest(victim)
        link = os.path.join(self.tmp, "out.pdf")
        os.symlink(victim, link)
        res = self._watermark(link)
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(_file_digest(victim), before, "the stamper wrote through a symlink into another document")
        self.assertFalse(os.path.islink(link), "the output path is still a symlink")

    def test_second_bundle_run_into_the_same_directory_is_refused(self):
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        gbm = importlib.util.module_from_spec(spec)
        with unittest.mock.patch.dict(os.environ, {"ASSET_SALT": TEST_SALT}):
            spec.loader.exec_module(gbm)
            docs = {}
            for key in ("c1", "c2", "c3", "ebook"):
                docs[key] = os.path.join(self.tmp, f"{key}.pdf")
                create_dummy_pdf(docs[key], key)
            out_dir = os.path.join(self.tmp, "out")
            os.makedirs(out_dir)
            manifest = os.path.join(out_dir, "bundle_manifest.json")
            args = ({"c1": docs["c1"], "c2": docs["c2"], "c3": docs["c3"], "ebook": docs["ebook"]}, "example-creator", "the owner",
                    "sample-product", manifest)
            gbm.create_bundle(*args, output_dir=out_dir, stamp_bundle=True)
            with self.assertRaisesRegex(ValueError, "already exists"):
                gbm.create_bundle(*args, output_dir=out_dir, stamp_bundle=True)


class TestPublishNeverOverwritesAFileCreatedDuringTheRun(unittest.TestCase):
    """The existence check runs before stamping, so a second writer can create an output path during the stamping
    window. Publishing must refuse to replace that file, fail the run, and remove only what this run published."""

    INJECTED = b"written by a second writer during the stamping window"

    @staticmethod
    def _load_generator():
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.gbm = self._load_generator()
        self.docs = {}
        for name in ("c1", "c2", "c3", "ebook"):
            self.docs[name] = os.path.join(self.tmp, f"{name}.pdf")
            create_dummy_pdf(self.docs[name], f"{name} body")
        self.out_dir = os.path.join(self.tmp, "out")
        self.manifest = os.path.join(self.out_dir, "bundle_manifest.json")
        self.real_run = subprocess.run

    def _stamped_path(self, key):
        return os.path.join(self.out_dir, f"{key}_{key}.bundle_stamped.pdf")

    def _injecting_run(self, stamp_number, path):
        """Runs each subprocess as usual. When the stamp_number-th stamp returns, a second writer creates path."""
        calls = {"n": 0}

        def run(cmd, *args, **kwargs):
            result = self.real_run(cmd, *args, **kwargs)
            if os.path.basename(str(cmd[1])) == "watermark_pdf.py":
                calls["n"] += 1
                if calls["n"] == stamp_number:
                    with open(path, "wb") as f:
                        f.write(self.INJECTED)
            return result

        return run

    def _create(self):
        sources = {key: self.docs[key] for key in ("c1", "c2", "c3", "ebook")}
        return self.gbm.create_bundle(sources, "example-creator", "the owner", "500k-playbook", self.manifest,
                                      output_dir=self.out_dir, stamp_bundle=True)

    def test_file_created_at_a_stamped_path_mid_run_fails_the_run_and_is_kept(self):
        injected = self._stamped_path("c2")
        argv = ["generate_bundle_manifest.py", "--c1-doc", self.docs["c1"], "--c2-doc", self.docs["c2"],
                "--c3-doc", self.docs["c3"], "--ebook-doc", self.docs["ebook"], "--creator-id", "example-creator",
                "--creator-name", "the owner", "--product-id", "500k-playbook",
                "--output-manifest", self.manifest, "--output-dir", self.out_dir, "--stamp-bundle"]
        with unittest.mock.patch.object(self.gbm.subprocess, "run", side_effect=self._injecting_run(2, injected)), \
                unittest.mock.patch.object(sys, "argv", argv), contextlib.redirect_stderr(io.StringIO()):
            status = self.gbm.main()
        self.assertNotEqual(status, 0, "a run that found a file at an output path it was publishing must not succeed")
        with open(injected, "rb") as f:
            self.assertEqual(f.read(), self.INJECTED, "the second writer's file was overwritten")
        self.assertFalse(os.path.exists(self.manifest), "a failed run wrote a manifest")

    def test_manifest_created_mid_run_fails_the_run_and_leaves_no_stamped_output(self):
        with unittest.mock.patch.object(self.gbm.subprocess, "run", side_effect=self._injecting_run(1, self.manifest)):
            with self.assertRaisesRegex(ValueError, "already exists"):
                self._create()
        with open(self.manifest, "rb") as f:
            self.assertEqual(f.read(), self.INJECTED, "the second writer's manifest was overwritten")
        for key in ("c1", "c2", "c3", "ebook"):
            self.assertFalse(os.path.exists(self._stamped_path(key)),
                             f"a failed run left its {key} stamped output at the final path")

    def test_rollback_warns_about_a_published_output_it_cannot_remove(self):
        stuck = self._stamped_path("c1")
        real_remove = os.remove

        def remove(path, *args, **kwargs):
            if os.path.abspath(str(path)) == stuck:
                raise PermissionError(errno.EACCES, "denied")
            return real_remove(path, *args, **kwargs)

        err = io.StringIO()
        with unittest.mock.patch.object(self.gbm.subprocess, "run", side_effect=self._injecting_run(1, self.manifest)), \
                unittest.mock.patch.object(os, "remove", side_effect=remove), contextlib.redirect_stderr(err):
            with self.assertRaisesRegex(ValueError, "already exists"):
                self._create()
        self.assertIn(f"WARNING: could not remove {stuck}", err.getvalue(),
                      "a published output the rollback could not remove was dropped silently")
        self.assertTrue(os.path.exists(stuck), "the path the warning names must still exist")

    def test_failed_publish_leaves_no_partial_bundle_in_the_output_directory(self):
        # The ebook output is published last among the stamped outputs, so c1 to c3 are already published when it collides.
        injected = self._stamped_path("ebook")
        with unittest.mock.patch.object(self.gbm.subprocess, "run", side_effect=self._injecting_run(4, injected)):
            with self.assertRaisesRegex(ValueError, "already exists"):
                self._create()
        self.assertEqual(sorted(os.listdir(self.out_dir)), [os.path.basename(injected)],
                         "a failed publish left files other than the one the second writer created")
        with open(injected, "rb") as f:
            self.assertEqual(f.read(), self.INJECTED)

    def test_publish_is_refused_where_hard_links_are_unavailable(self):
        """Without hard links an output cannot appear whole in one step. The run is refused and publishes nothing."""
        with unittest.mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "hard links refused")):
            with self.assertRaisesRegex(RuntimeError, "hard links"):
                self._create()
        leftovers = sorted(os.listdir(self.out_dir)) if os.path.isdir(self.out_dir) else []
        self.assertEqual(leftovers, [], "a refused run left files in the output directory")

    def test_temp_manifest_cleanup_failure_after_publish_is_a_warning(self):
        """The manifest is published before its temporary name is removed. A failure to remove that name must not fail a run that succeeded."""
        real_remove = os.remove

        def remove(path, *args, **kwargs):
            if os.path.basename(str(path)).startswith(".manifest_"):
                raise PermissionError(errno.EACCES, "denied")
            return real_remove(path, *args, **kwargs)

        err = io.StringIO()
        with unittest.mock.patch.object(os, "remove", side_effect=remove), contextlib.redirect_stderr(err):
            self._create()
        self.assertTrue(os.path.isfile(self.manifest), "the run succeeded but its manifest is missing")
        self.assertIn("WARNING: could not remove temporary manifest", err.getvalue())


class TestRollbackRemovesOnlyWhatItPublished(unittest.TestCase):
    """Publishing records the identity of the file it created. Rollback removes only that file, and reports any it cannot remove."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        spec = importlib.util.spec_from_file_location("generate_bundle_manifest", MANIFEST_SCRIPT)
        self.gbm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.gbm)
        self.src = os.path.join(self.tmp, "staged.pdf")
        self.dst = os.path.join(self.tmp, "final.pdf")
        with open(self.src, "wb") as f:
            f.write(b"this run's bytes")

    def test_rollback_does_not_remove_a_file_another_writer_put_at_the_path_right_after_the_link(self):
        real_link = os.link

        def link_then_other_writer(a, b, *args, **kwargs):
            real_link(a, b, *args, **kwargs)
            other = os.path.join(self.tmp, "other.pdf")
            with open(other, "wb") as f:
                f.write(b"another writer")
            os.replace(other, b)

        with unittest.mock.patch.object(os, "link", side_effect=link_then_other_writer):
            owned = self.gbm._publish_new(self.src, self.dst)
        self.assertEqual(self.gbm._unpublish([(self.dst, owned)]), [])
        with open(self.dst, "rb") as f:
            self.assertEqual(f.read(), b"another writer", "rollback removed a file this run did not publish")

    def test_publish_without_hard_links_never_creates_the_output(self):
        """The old copy fallback wrote the output in place, where a reader could see it half-written. Publishing refuses instead."""
        with unittest.mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "hard links refused")):
            with self.assertRaisesRegex(RuntimeError, "hard links"):
                self.gbm._publish_new(self.src, self.dst)
        self.assertFalse(os.path.exists(self.dst), "a publish without hard links left a file at the output path")

    def test_rollback_reports_a_published_file_it_cannot_remove(self):
        owned = self.gbm._publish_new(self.src, self.dst)
        with unittest.mock.patch.object(os, "remove", side_effect=PermissionError(errno.EACCES, "denied")):
            leftovers = self.gbm._unpublish([(self.dst, owned)])
        self.assertEqual(leftovers, [self.dst], "a leftover this run published must be reported, not dropped silently")


def write_text_pdf(path: str, stream: bytes, width: int = 612, height: int = 792) -> None:
    """Writes a one-page PDF whose page content is stream. Written independently of the stamper under test."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width} {height}] "
         "/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>").encode("ascii"),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length %d >>\nstream\n" % len(stream) + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref_at = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer << /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % xref_at
    with open(path, "wb") as f:
        f.write(out)


class TestPerimeterStampRefusesCoveredText(unittest.TestCase):
    """The perimeter stamp is drawn in the top and bottom 26 pt. A page with text there is refused, never stamped over."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)

    def _stamp(self, stream, label):
        src = os.path.join(self.tmp, f"{label}.pdf")
        out = os.path.join(self.tmp, f"{label}_out.pdf")
        write_text_pdf(src, stream)
        res = run_cli([sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out, "--mode", "perimeter",
                       "--creator-id", "c", "--creator-name", "n", "--purpose", "c1_data_accuracy"],
                      env=dict(os.environ, ASSET_SALT=TEST_SALT))
        return res, out

    def test_text_in_the_footer_band_is_refused_and_nothing_is_written(self):
        res, out = self._stamp(b"BT /F1 12 Tf 72 5 Td (Governing law clause) Tj ET", "footer")
        self.assertNotEqual(res.returncode, 0, "a stamp was drawn over text in the footer band")
        self.assertIn("stamp is drawn", res.stderr)
        self.assertFalse(os.path.exists(out), "a refused stamp left an output behind")

    def test_text_in_the_header_band_is_refused(self):
        res, out = self._stamp(b"BT /F1 12 Tf 72 780 Td (Header clause) Tj ET", "header")
        self.assertNotEqual(res.returncode, 0, res.stderr)
        self.assertFalse(os.path.exists(out))

    def test_text_clear_of_both_bands_is_stamped(self):
        res, out = self._stamp(b"BT /F1 12 Tf 72 400 Td (Body clause) Tj ET", "body")
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertTrue(os.path.isfile(out))


class TestOverlayXrefIsMeasured(unittest.TestCase):
    """The xref table and startxref name the byte offsets of the objects actually written, for both overlay generators."""

    @staticmethod
    def _load():
        spec = importlib.util.spec_from_file_location("watermark_pdf", WATERMARK_SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def _assert_offsets_point_at_objects(self, pdf: bytes):
        start = pdf.rindex(b"startxref")
        xref_at = int(pdf[start:].split()[1])
        self.assertEqual(pdf[xref_at:xref_at + 4], b"xref", "startxref does not point at the xref table")
        first_entry = xref_at + len(b"xref\n0 6\n")
        for number in range(1, 6):
            entry = pdf[first_entry + 20 * number:first_entry + 20 * (number + 1)]
            label = f"{number} 0 obj".encode("ascii")
            self.assertEqual(pdf[int(entry[:10]):int(entry[:10]) + len(label)], label,
                             f"xref entry {number} does not point at object {number}")

    def test_perimeter_overlay(self):
        wm = self._load()
        self._assert_offsets_point_at_objects(wm.generate_perimeter_overlay_pdf(612, 792, "BND-T-9", "abcd", "Zoé", 1, 1))

    def test_diagonal_overlay(self):
        wm = self._load()
        self._assert_offsets_point_at_objects(wm.generate_diagonal_overlay_pdf(612, 792, "CONFIDENTIAL REVIEW COPY"))


class TestFingerprintCoversTheDocumentMode(unittest.TestCase):
    def test_the_fingerprint_payload_names_the_mode(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        src = os.path.join(tmp, "src.pdf")
        out = os.path.join(tmp, "out.pdf")
        create_dummy_pdf(src, "body")
        res = run_cli([sys.executable, WATERMARK_SCRIPT, "--input", src, "--output", out, "--mode", "diagonal",
                       "--creator-id", "example-creator", "--creator-name", "the owner", "--purpose", "author_copy"],
                      env=dict(os.environ, ASSET_SALT=TEST_SALT))
        self.assertEqual(res.returncode, 0, res.stderr)
        meta = pypdf.PdfReader(out).metadata
        payload = (f"{meta['/BundleId']}:example-creator:the owner:author_copy:diagonal:"
                   f"{meta['/SourceSha256']}:{meta['/ProvenanceTimestamp']}:")
        expected = hmac.new(TEST_SALT.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
        self.assertEqual(meta["/ProvenanceFingerprint"], expected, "the fingerprint does not name the document mode")


class TestSiteCheckAcceptsTheSitePages(unittest.TestCase):
    """The site prints decimal prices, and the product page's title carries a creator suffix. A matching page passes,
    and a wrong price still fails."""

    PRODUCT_HTML = (
        "<html><head><title>Sample Book \u00b7 Duane \u00b7 ExpanPress</title>"
        '<meta property="og:title" content="Sample Book \u00b7 Duane \u00b7 ExpanPress">'
        '<meta name="description" content="A sample. Sold for $19.99. Buy now.">'
        "</head><body><h1>Sample Book</h1>"
        '<div class="pricebox"><p class="card-price">$19.99 <small>USD</small></p></div></body></html>'
    )

    def _load(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        os.makedirs(os.path.join(tmp, "payments"))
        os.makedirs(os.path.join(tmp, "qa"))
        with open(os.path.join(tmp, "payments", "config.duane.json"), "w", encoding="utf-8") as f:
            json.dump({"site_slug": "duane/sample-book", "price_usd": 19.99, "title": "Sample Book",
                       "checkout_mode": "live"}, f)
        from pathlib import Path
        fake_book_config = types.ModuleType("book_config")  # live_site_check imports REPO and QA from it
        fake_book_config.REPO = Path(tmp)
        fake_book_config.QA = Path(tmp) / "qa"
        spec = importlib.util.spec_from_file_location(
            "live_site_check", os.path.join(REPO_ROOT, "scripts", "live_site_check.py"))
        module = importlib.util.module_from_spec(spec)
        with unittest.mock.patch.dict(sys.modules, {"book_config": fake_book_config}):
            spec.loader.exec_module(module)
        return module

    @staticmethod
    def _run_main(mod, page_html):
        mod.fetch = lambda path, local: page_html
        with unittest.mock.patch.object(sys, "argv", ["live_site_check.py"]), \
                unittest.mock.patch.object(mod.subprocess, "run"), \
                contextlib.redirect_stdout(io.StringIO()):
            return mod.main()

    def test_matching_pages_pass(self):
        self.assertEqual(self._run_main(self._load(), self.PRODUCT_HTML), 0)

    def test_a_wrong_price_still_fails(self):
        wrong = self.PRODUCT_HTML.replace("$19.99 <small>", "$19 <small>")
        self.assertEqual(self._run_main(self._load(), wrong), 1)

    def test_description_price_with_words_after_passes(self):
        html = self.PRODUCT_HTML.replace("$19.99. Buy now.", "$19.99 today.")
        self.assertEqual(self._run_main(self._load(), html), 0)

    def test_h1_with_suffix_fails(self):
        html = self.PRODUCT_HTML.replace("<h1>Sample Book</h1>", "<h1>Sample Book \u00b7 Duane \u00b7 ExpanPress</h1>")
        self.assertEqual(self._run_main(self._load(), html), 1)


class TestEntryPointRunsAfterEveryTestClass(unittest.TestCase):
    def test_the_main_guard_is_the_last_statement(self):
        """A direct run executes unittest.main() where the guard sits. The guard must come last, or the classes below it never run."""
        with open(os.path.abspath(__file__), encoding="utf-8") as f:
            tree = ast.parse(f.read())
        last = tree.body[-1]
        self.assertIsInstance(last, ast.If, "the file's last statement is not the __main__ guard")
        self.assertEqual(ast.unparse(last.test), "__name__ == '__main__'")


if __name__ == "__main__":
    unittest.main()
