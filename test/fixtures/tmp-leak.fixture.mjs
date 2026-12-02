// Not a suite test (no .test.mjs): used by daemon-default.test.mjs to check that `npm test`
// removes every temp folder a test makes under os.tmpdir().
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
test("makes a temp folder and does not clean it up", () => {
  fs.writeFileSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "leak-")), "x"), "x");
});
