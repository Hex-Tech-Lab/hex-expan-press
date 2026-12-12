// Shared vitest setup for the root config, which covers the root and web suites. The providers settings come from the committed
// fixture in tests/fixtures, never from the gitignored data/settings/providers.json. The registry reads EXPAN_SETTINGS_PROVIDERS
// before any disk file, so setting it here keeps the providers settings hermetic in every suite, and a CI run with no providers.json behaves the same.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "providers.fixture.json");
process.env.EXPAN_SETTINGS_PROVIDERS = readFileSync(fixture, "utf8");
