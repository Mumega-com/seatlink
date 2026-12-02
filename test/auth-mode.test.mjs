import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeWeld } from '../lib/mupot.mjs';
process.umask(0o077); // token files must not be group/world readable (readToken refuses them)

// Removing the explicit-mode guard would make this test authenticate using a bearer again.
test('a configured bearer file is never read or used without explicit deprecated opt-in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seatlink-auth-mode-'));
  const file = path.join(dir, 'legacy-fixture');
  fs.writeFileSync(file, 'test-fixture-only');
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return new Response(JSON.stringify({ result: { bound_agent_id: 'a1' } }));
  };
  try {
    const spec = { seat: 's', mupot_agent_id: 'a1', mupot_token_file: file };
    const implicit = await probeWeld(spec, 'https://pot.example', { fetchImpl });
    assert.equal(implicit.ok, false);
    assert.equal(calls, 0, 'no implicit bearer request');
    const explicit = await probeWeld({ ...spec, auth_mode: 'bearer' }, 'https://pot.example', { fetchImpl });
    assert.equal(explicit.ok, true);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy SSE is available only after explicit deprecated opt-in', async () => {
  const { openInboxStream } = await import('../lib/mupot.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seatlink-sse-mode-'));
  const file = path.join(dir, 'legacy-fixture');
  fs.writeFileSync(file, 'test-fixture-only');
  try {
    for (const auth_mode of [undefined, 'oauth-harness', 'typo', 'bearer']) {
      const ac = new AbortController();
      let calls = 0;
      await openInboxStream({
        spec: { seat: 'legacy', mupot_token_file: file, auth_mode }, api: 'https://pot.example',
        getSince: () => 0, onHints: () => assert.fail('refused stream cannot supply hints'),
        signal: ac.signal, log: () => {},
        fetchImpl: async (_url, init) => {
          calls++;
          ac.abort(); // a refusal is now retried forever (see sse-retry.test.mjs); stop after the first request
          assert.equal(init.headers.Authorization, 'Bearer test-fixture-only');
          return { status: 403, ok: false };
        },
      });
      assert.equal(calls, auth_mode === 'bearer' ? 1 : 0);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
