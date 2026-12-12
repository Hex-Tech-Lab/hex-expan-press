// Matrix router no-op mode (fail-closed decision, option A). The setting has one explicit value per environment and no default.
// A missing or invalid value is a configuration fault: it is reported through reportPaymentFault and resolves to ok:false, so the
// router refuses. The no-op is allowed only when the value is "true" AND the runtime is not a deployed (money-path) runtime.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isDeployedRuntime, matrixRouterMode, MATRIX_ROUTER_ENV_VARS } from "../src/settings_registry";
import { reportPaymentFault } from "../src/fault_reporter";

vi.mock("../src/fault_reporter.ts", () => ({ reportPaymentFault: vi.fn() }));

const KEYS = ["NODE_ENV", "VERCEL_ENV", "AWS_LAMBDA_FUNCTION_NAME", MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  // A bare local/test runtime: no VERCEL_ENV at all (an empty string still counts as a Vercel runtime to isMoneyPath).
  delete process.env.VERCEL_ENV;
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  process.env.NODE_ENV = "test";
  delete process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop];
  vi.mocked(reportPaymentFault).mockClear();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("matrixRouterMode: explicit per-environment value, no default", () => {
  it("resolves \"true\" to the no-op in a local or test runtime", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    expect(matrixRouterMode()).toEqual({ ok: true, unconfiguredNoop: true });
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("resolves \"false\" to fail-closed in a local or test runtime", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
    expect(matrixRouterMode()).toEqual({ ok: true, unconfiguredNoop: false });
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("treats a missing value as a reported configuration fault, never as a no-op", () => {
    const result = matrixRouterMode();
    expect(result).toEqual({ ok: false, reason: "missing" });
    expect(reportPaymentFault).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({
      area: "settings_registry.matrix_router",
      level: "error",
      tags: { path: "matrix_router_mode_missing" },
    });
  });

  it("treats an empty value as missing", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "";
    expect(matrixRouterMode()).toEqual({ ok: false, reason: "missing" });
  });

  it.each(["TRUE", "1", " true", "yes", "on"])("refuses the non-exact value %j as invalid, reported", (raw) => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = raw;
    expect(matrixRouterMode()).toEqual({ ok: false, reason: "invalid" });
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({ tags: { path: "matrix_router_mode_invalid" } });
  });

  it.each([
    ["Vercel preview", { VERCEL_ENV: "preview" }],
    ["Vercel production", { VERCEL_ENV: "production" }],
    ["NODE_ENV production", { NODE_ENV: "production" }],
    ["AWS Lambda", { AWS_LAMBDA_FUNCTION_NAME: "checkout" }],
  ])("refuses the no-op \"true\" in a deployed runtime (%s), reported", (_label, env) => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    expect(matrixRouterMode()).toEqual({ ok: false, reason: "noop_in_deployed_environment" });
    expect(vi.mocked(reportPaymentFault).mock.calls[0][1]).toMatchObject({ tags: { path: "matrix_router_noop_deployed" } });
  });

  it("allows the no-op \"true\" under local vercel dev (VERCEL_ENV=development), which is a local runtime", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    process.env.VERCEL_ENV = "development";
    expect(matrixRouterMode()).toEqual({ ok: true, unconfiguredNoop: true });
    expect(reportPaymentFault).not.toHaveBeenCalled();
  });

  it("allows an explicit \"false\" in a deployed runtime (fail closed is the deployed value)", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "false";
    process.env.VERCEL_ENV = "production";
    expect(matrixRouterMode()).toEqual({ ok: true, unconfiguredNoop: false });
  });
});

describe("isDeployedRuntime: only vercel dev and tests are non-deployed; everything else fails closed", () => {
  it.each([
    ["Vercel development (vercel dev)", { VERCEL_ENV: "development", NODE_ENV: "test" }, false],
    ["NODE_ENV test with no Vercel", { NODE_ENV: "test" }, false],
    ["Vercel preview", { VERCEL_ENV: "preview", NODE_ENV: "test" }, true],
    ["Vercel production even with NODE_ENV test", { VERCEL_ENV: "production", NODE_ENV: "test" }, true],
    ["NODE_ENV production", { NODE_ENV: "production" }, true],
    ["AWS Lambda even with NODE_ENV test", { AWS_LAMBDA_FUNCTION_NAME: "checkout", NODE_ENV: "test" }, true],
    ["NODE_ENV unset (fail closed)", {}, true],
    ["NODE_ENV development without Vercel is local development", { NODE_ENV: "development" }, false],
    ["Vercel preview is deployed even with NODE_ENV development", { VERCEL_ENV: "preview", NODE_ENV: "development" }, true],
    ["Vercel production is deployed", { VERCEL_ENV: "production", NODE_ENV: "test" }, true],
  ])("%s is deployed: %s", (_label, env, deployed) => {
    delete process.env.VERCEL_ENV;
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    delete process.env.NODE_ENV;
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    expect(isDeployedRuntime()).toBe(deployed);
  });

  it("a deployed runtime (Vercel preview) refuses the no-op \"true\" even under NODE_ENV development", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    process.env.VERCEL_ENV = "preview";
    process.env.NODE_ENV = "development";
    expect(matrixRouterMode()).toEqual({ ok: false, reason: "noop_in_deployed_environment" });
  });

  it("local development (NODE_ENV development, no Vercel) may run the no-op \"true\"", () => {
    process.env[MATRIX_ROUTER_ENV_VARS.unconfiguredNoop] = "true";
    delete process.env.VERCEL_ENV;
    process.env.NODE_ENV = "development";
    expect(matrixRouterMode().ok).toBe(true);
  });
});
