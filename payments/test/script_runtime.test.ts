import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioQaReport } from "../../scripts/audio_qa_layers";

// Behavioural pin for scripts/audio_qa.ts (K-A13a). A failing gate must set process.exitCode, never call process.exit():
// process.exit() ends the process at once, so stdout still pending when output is piped can be truncated; exitCode lets it flush. main() takes the runner as a parameter, so the test feeds a fixed report.
describe("audio_qa exit path (K-A13a)", () => {
  const originalExitCode = process.exitCode;
  const restores: Array<() => void> = [];
  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
    process.exitCode = originalExitCode;
  });
  const quiet = () => {
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("process.exit called");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    restores.push(() => exit.mockRestore(), () => log.mockRestore());
    return exit;
  };
  const report = (passed: boolean): AudioQaReport => ({ bookId: "fixture", passed, layers: [], personas: [] });

  it("a failed report sets process.exitCode = 1 and never calls process.exit", async () => {
    const exit = quiet();
    const { main } = await import("../../scripts/audio_qa.ts");
    await main(async () => report(false));
    expect(process.exitCode).toBe(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it("a passed report leaves process.exitCode unset and never calls process.exit", async () => {
    const exit = quiet();
    const { main } = await import("../../scripts/audio_qa.ts");
    await main(async () => report(true));
    expect(process.exitCode).toBeUndefined();
    expect(exit).not.toHaveBeenCalled();
  });
});
