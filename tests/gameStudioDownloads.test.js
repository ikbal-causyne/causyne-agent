import assert from 'node:assert/strict';
import test from 'node:test';
import { installGameStudio } from '../src/game/gameProvisioner.js';

// All requests use a mock. A literal address avoids DNS lookups in URL validation.
const manifestUrl = 'https://1.1.1.1/causyne-game.json';
const manifest = JSON.stringify({
  schema: 1,
  product: 'causyne-game',
  version: '1.2.3',
  archive: { url: './game.tar.gz', sha256: '0'.repeat(64) }
});

test('only boolean confirmation permits a game archive download', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return new Response(manifest);
  });
  const result = await installGameStudio({ confirm: 'false', manifestUrl });
  assert.deepEqual(requests, [manifestUrl]);
  assert.equal(result.requiresConsent, true);
  assert.equal(result.version, '1.2.3');
});
