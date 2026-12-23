import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// scripts/install_commit_guard.sh and the hook it generates, run for real in temporary git repos.
// Every repo lives under SCRATCH. The installer and the hook are run only with cwd inside SCRATCH,
// and git runs with an empty global and system config, so no real hook or config can be touched.
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALLER = join(REPO_ROOT, "scripts", "install_commit_guard.sh");

let SCRATCH = "";
let GLOBAL_CONFIG = "";
let REAL_GIT = "";

/** Environment for every git and hook run: no GIT_* leakage, no global or system git config. */
function testEnv(extra: Record<string, string> = {}, pathPrefix = ""): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("GIT_")) env[key] = value;
  }
  env.GIT_CONFIG_GLOBAL = GLOBAL_CONFIG;
  env.GIT_CONFIG_NOSYSTEM = "1";
  if (pathPrefix) env.PATH = `${pathPrefix}:${env.PATH ?? ""}`;
  return { ...env, ...extra };
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function git(cwd: string, args: string[]) {
  return run(REAL_GIT, args, cwd, testEnv());
}

/** Initialise a repo at `dir` (creating it) with the installer and a stub commit_guard.py. */
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const init = git(dir, ["-c", "init.defaultBranch=main", "init", "-q"]);
  if (init.status !== 0) throw new Error(`git init failed in ${dir}: ${init.stderr}`);
  installerInto(dir);
  return realpathSync(dir);
}

/** Copy the real installer into `repo/scripts/`, so it resolves `repo` as its checkout. */
function installerInto(repo: string) {
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(INSTALLER, join(repo, "scripts", "install_commit_guard.sh"));
  // The stub stands in for the real guard. It prints a marker and exits 1 in "block" mode, 0 otherwise.
  writeFileSync(
    join(repo, "scripts", "commit_guard.py"),
    [
      "import os, sys",
      'print("GUARD-RAN", file=sys.stderr)',
      'sys.exit(1 if os.environ.get("GUARD_MODE") == "block" else 0)',
      "",
    ].join("\n"),
  );
}

function hookPathOf(repo: string): string {
  const out = git(repo, ["rev-parse", "--git-path", "hooks/pre-commit"]);
  return resolve(repo, out.stdout.trim());
}

function installerRun(repo: string, args: string[], env = testEnv()) {
  return run("bash", [join(repo, "scripts", "install_commit_guard.sh"), ...args], repo, env);
}

function hookRun(hookFile: string, cwd: string, env = testEnv()) {
  return run("bash", [hookFile], cwd, env);
}

/** A fake git that prints a warning to stderr on every call, then runs the real git. */
function writeFakeGit(binDir: string, behaviour: "warning" | "bad-common-dir") {
  mkdirSync(binDir, { recursive: true });
  const lines = ["#!/usr/bin/env bash"];
  if (behaviour === "warning") {
    lines.push('echo "warning: simulated advice line" >&2');
  } else {
    lines.push('case "$*" in *--git-common-dir*) echo "/nonexistent/common-dir"; exit 0;; esac');
  }
  lines.push(`exec "${REAL_GIT}" "$@"`, "");
  const file = join(binDir, "git");
  writeFileSync(file, lines.join("\n"));
  chmodSync(file, 0o755);
  return binDir;
}

beforeAll(() => {
  SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), "guard-install-test-")));
  GLOBAL_CONFIG = join(SCRATCH, "empty-gitconfig");
  writeFileSync(GLOBAL_CONFIG, "");
  const which = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8", env: testEnv() });
  REAL_GIT = which.stdout.trim();
  if (!REAL_GIT) throw new Error("git is not on PATH");
});

afterAll(() => {
  if (SCRATCH) rmSync(SCRATCH, { recursive: true, force: true });
});

describe("install_commit_guard.sh: real runs in temporary repos", () => {
  it("installs a hook for a repo whose path has a space and an apostrophe, and that hook runs the guard", () => {
    const repo = makeRepo(join(SCRATCH, "it's a repo"));
    const install = installerRun(repo, ["--install"]);
    expect(install.status, install.stderr).toBe(0);
    const hook = hookPathOf(repo);
    expect(hook.startsWith(SCRATCH)).toBe(true);
    const body = readFileSync(hook, "utf8");
    expect(spawnSync("bash", ["-n", hook]).status).toBe(0);
    const ran = hookRun(hook, repo, testEnv({ GUARD_MODE: "pass" }));
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toContain("GUARD-RAN");
    expect(body).not.toContain("GUARD-RAN"); // the body is the hook, not the stub
  });

  it("a git warning printed on a successful lookup does not corrupt the installed path, and the hook still blocks", () => {
    // A plain path, so the compare value in the body equals the real common dir with no %q escaping.
    const repo = makeRepo(join(SCRATCH, "warning-repo"));
    const fakeBin = writeFakeGit(join(SCRATCH, "fake-warning-bin"), "warning");
    const env = testEnv({ GUARD_MODE: "block" }, fakeBin);
    const install = installerRun(repo, ["--install"], env);
    expect(install.status, install.stderr).toBe(0);
    const body = readFileSync(hookPathOf(repo), "utf8");
    // The compare value must be the real common dir and nothing else.
    expect(body).toContain(realpathSync(join(repo, ".git")));
    expect(body).not.toContain("simulated advice line");
    const blocked = hookRun(hookPathOf(repo), repo, env);
    expect(blocked.stderr).not.toContain("skipped, this hook belongs to another git dir");
    expect(blocked.stderr).toContain("GUARD-RAN");
    expect(blocked.status).toBe(1);
  });

  it("refuses to install when the resolved git common dir is not an existing directory", () => {
    const repo = makeRepo(join(SCRATCH, "bad common dir repo"));
    const fakeBin = writeFakeGit(join(SCRATCH, "fake-bad-common-bin"), "bad-common-dir");
    const env = testEnv({}, fakeBin);
    const install = installerRun(repo, ["--install"], env);
    expect(install.status).toBe(1);
    expect(install.stderr).toContain("not an existing directory");
    expect(existsSync(hookPathOf(repo))).toBe(false);
  });

  it("refuses to install when the main worktree path has a line break, and writes no hook", () => {
    const repo = makeRepo(join(SCRATCH, "line\nbreak"));
    const result = installerRun(repo, ["--install"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("cannot resolve the main worktree");
    expect(existsSync(join(repo, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("stops with the git reason when the installer is run outside any git worktree", () => {
    const outside = join(SCRATCH, "not a repo");
    installerInto(outside);
    const result = installerRun(outside, []);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not inside a git worktree");
    expect(result.stderr).toContain("not a git repository");
  });

  it("the installed hook skips with a message when it runs in another git dir", () => {
    const repoA = makeRepo(join(SCRATCH, "repo A"));
    expect(installerRun(repoA, ["--install"]).status).toBe(0);
    const repoB = makeRepo(join(SCRATCH, "repo B"));
    const result = hookRun(hookPathOf(repoA), repoB, testEnv({ GUARD_MODE: "block" }));
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("skipped, this hook belongs to another git dir");
    expect(result.stderr).not.toContain("GUARD-RAN");
  });

  it("the installed hook blocks with a message when the git common dir cannot be resolved", () => {
    const repo = makeRepo(join(SCRATCH, "unresolvable repo"));
    expect(installerRun(repo, ["--install"]).status).toBe(0);
    const outside = join(SCRATCH, "no git here");
    mkdirSync(outside, { recursive: true });
    const result = hookRun(hookPathOf(repo), outside, testEnv({ GUARD_MODE: "pass" }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot resolve the git common dir; blocking the commit");
  });

  it("an external git dir (git init --separate-git-dir) installs a hook that runs the guard", () => {
    const worktree = join(SCRATCH, "external worktree");
    const externalDir = join(SCRATCH, "external git dir");
    mkdirSync(worktree, { recursive: true });
    const init = git(worktree, ["-c", "init.defaultBranch=main", "init", "-q", "--separate-git-dir", externalDir]);
    expect(init.status, init.stderr).toBe(0);
    installerInto(worktree);
    const install = installerRun(worktree, ["--install"]);
    expect(install.status, install.stderr).toBe(0);
    const hook = hookPathOf(worktree);
    expect(hook.startsWith(SCRATCH)).toBe(true);
    const ran = hookRun(hook, worktree, testEnv({ GUARD_MODE: "pass" }));
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stderr).toContain("GUARD-RAN");
  });

  it("a linked sparse checkout without scripts falls back to the main checkout, not external git metadata", () => {
    const main = join(SCRATCH, "separate-meta-main");
    const meta = join(main, "git-metadata");
    const linked = join(SCRATCH, "separate-meta-linked");
    mkdirSync(main, { recursive: true });
    const init = git(main, ["-c", "init.defaultBranch=main", "init", "-q", "--separate-git-dir", meta]);
    expect(init.status, init.stderr).toBe(0);
    installerInto(main);
    expect(git(main, ["add", "scripts"]).status).toBe(0);
    const commit = git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init", "-q"]);
    expect(commit.status, commit.stderr).toBe(0);
    const wt = git(main, ["worktree", "add", "-q", linked]);
    expect(wt.status, wt.stderr).toBe(0);
    const sparse = git(linked, ["sparse-checkout", "set", "--no-cone", "/*", "!scripts/"]);
    expect(sparse.status, sparse.stderr).toBe(0);
    expect(existsSync(join(linked, "scripts", "commit_guard.py"))).toBe(false);

    const install = installerRun(main, ["--install"]);
    expect(install.status, install.stderr).toBe(0);
    const hook = hookPathOf(main);
    const pass = hookRun(hook, linked, testEnv({ GUARD_MODE: "pass" }));
    expect(pass.status, pass.stderr).toBe(0);
    expect(pass.stderr).toContain("GUARD-RAN");
    const block = hookRun(hook, linked, testEnv({ GUARD_MODE: "block" }));
    expect(block.status).toBe(1);
    expect(block.stderr).toContain("GUARD-RAN");
  });

  it("with --separate-git-dir, prefers the installer checkout ($TOP) over a linked worktree that may be removed later", () => {
    const main = join(SCRATCH, "separate-order-main");
    const meta = join(SCRATCH, "separate-order-meta");
    const normal = join(SCRATCH, "separate-order-normal");
    const sparse = join(SCRATCH, "separate-order-sparse");
    mkdirSync(main, { recursive: true });
    const init = git(main, ["-c", "init.defaultBranch=main", "init", "-q", "--separate-git-dir", meta]);
    expect(init.status, init.stderr).toBe(0);
    installerInto(main);
    expect(git(main, ["add", "scripts"]).status).toBe(0);
    const commit = git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init", "-q"]);
    expect(commit.status, commit.stderr).toBe(0);

    expect(git(main, ["worktree", "add", "-q", normal]).status).toBe(0);
    expect(git(main, ["worktree", "add", "-q", sparse]).status).toBe(0);
    expect(git(sparse, ["sparse-checkout", "set", "--no-cone", "/*", "!scripts/"]).status).toBe(0);
    expect(existsSync(join(sparse, "scripts", "commit_guard.py"))).toBe(false);

    const install = installerRun(main, ["--install"]);
    expect(install.status, install.stderr).toBe(0);

    const removed = git(main, ["worktree", "remove", "--force", normal]);
    expect(removed.status, removed.stderr).toBe(0);

    const hook = hookPathOf(main);
    const pass = hookRun(hook, sparse, testEnv({ GUARD_MODE: "pass" }));
    expect(pass.status, pass.stderr).toBe(0);
    expect(pass.stderr).toContain("GUARD-RAN");
    const block = hookRun(hook, sparse, testEnv({ GUARD_MODE: "block" }));
    expect(block.status).toBe(1);
    expect(block.stderr).toContain("GUARD-RAN");
  });

  it.each([
    ["other-repo", {}],
    ["other-repo-env", { GIT_DIR: "other-repo-env-meta" }],
  ])("never falls back to another repository through a reused path or a line break in a path (%s)", (name, inherited: { GIT_DIR?: string }) => {
    const main = join(SCRATCH, `${name}-main`);
    mkdirSync(main, { recursive: true });
    expect(git(main, ["-c", "init.defaultBranch=main", "init", "-q", "--separate-git-dir", join(SCRATCH, `${name}-meta`)]).status).toBe(0);
    installerInto(main);
    expect(git(main, ["add", "scripts"]).status).toBe(0);
    const commit = git(main, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init", "-q"]);
    expect(commit.status, commit.stderr).toBe(0);
    const reused = join(SCRATCH, `${name}-a`);
    const prefix = join(SCRATCH, `${name}-b`);
    const good = join(SCRATCH, `${name}-c`);
    for (const path of [reused, `${prefix}\nrest`, good]) {
      const added = git(main, ["worktree", "add", "-q", "--detach", path]);
      expect(added.status, added.stderr).toBe(0);
    }
    rmSync(reused, { recursive: true });
    makeRepo(reused);
    makeRepo(prefix);
    rmSync(join(main, "scripts", "commit_guard.py"));

    const extra: Record<string, string> = inherited.GIT_DIR ? { GIT_DIR: join(SCRATCH, inherited.GIT_DIR) } : {};
    const install = installerRun(main, ["--install"], testEnv(extra));
    expect(install.status, install.stderr).toBe(0);
    const hook = readFileSync(hookPathOf(main), "utf8");
    expect(hook).toContain(good);
    expect(hook).not.toContain(reused);
    expect(hook).not.toContain(prefix);
  });
});
