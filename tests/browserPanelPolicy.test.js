import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { dom, element, noop, state } from './helpers/browserPanelFixture.js';

const panelUrl = new URL('../src/web/client/browserPanel.js', import.meta.url);
const fixture = new URL('./helpers/browserPanelFixture.js', import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === panelUrl.href && specifier.startsWith('./')) {
      return { url: fixture.href, shortCircuit: true };
    }
    return next(specifier, context);
  }
});
const panel = await import(panelUrl);
hooks.deregister();

test('browser address length applies to the final serialized URL', () => {
  const parse = input => panel.parseBrowserAddress(input, 'https://studio.example');
  const prefix = 'https://example.org/';
  assert.equal(parse(prefix + 'a'.repeat(16384 - prefix.length)).ok, true);
  assert.equal(parse(prefix + 'é'.repeat(3000)).reason, 'too-long');
  assert.equal(parse(prefix + 'é').url, prefix + '%C3%A9');
});
