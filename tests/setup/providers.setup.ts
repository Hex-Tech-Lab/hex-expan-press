// Shared vitest setup for the root config, which covers the root and web suites. providers.json and global.json are pinned to committed
// fixtures in tests/fixtures, so no suite reads either from the gitignored data/settings. The registry reads EXPAN_SETTINGS_<NAME> before
// any disk file. global.fixture.json sets only the admin allowlist; the other global sections take the inline DEFAULT_GLOBAL values, which
// are part of the code under test, so a change there does change test results.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
process.env.EXPAN_SETTINGS_PROVIDERS = readFileSync(path.join(fixtures, "providers.fixture.json"), "utf8");
process.env.EXPAN_SETTINGS_GLOBAL = readFileSync(path.join(fixtures, "global.fixture.json"), "utf8");
