/**
 * Test harness for the database target guard (payments/src/supabase_admin.ts).
 *
 * Selects the "test" target and answers the guard's one-time key check for the test project only, through the guard's own
 * transport seam (setDatabaseTargetFetch), so suites that stub global fetch are not asked for the health check. The guard's
 * logic (URL ref match, key acceptance, selector failures) is covered by payments/test/supabase_target.test.ts.
 *
 * The test project ref is the expected test ref in the settings registry (payments.database_target.expected_ref_test).
 */
import { setDatabaseTargetFetch } from "../../payments/src/supabase_admin";

const TEST_PROJECT_HEALTH = "https://wmagphohfsbjolssqctf.supabase.co/auth/v1/health";

process.env.SUPABASE_TARGET_ENV = "test";

setDatabaseTargetFetch(async (url) => ({ status: url === TEST_PROJECT_HEALTH ? 200 : 401 }));
