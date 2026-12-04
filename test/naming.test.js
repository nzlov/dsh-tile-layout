import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { STORAGE_KEY, SESSION_BINDINGS_KEY, PANEL_VIEW_KEY } from '../src/state.js';
import { LAYOUT_KEY } from '../src/layout.js';
import { TILE_PANE_SLOT, TILE_SESSION_SLOT } from '../src/native-pane.js';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('runtime storage identities use the package namespace', () => {
  assert.equal(STORAGE_KEY, `${manifest.name}:order:v1`);
  assert.equal(SESSION_BINDINGS_KEY, `${manifest.name}:session-bindings:v1`);
  assert.equal(PANEL_VIEW_KEY, `${manifest.name}:active-panel:v1`);
  assert.equal(LAYOUT_KEY, `${manifest.name}:sizing:v1`);
});

test('the optional rightbar is absent from package-level dependencies', () => {
  assert.ok(!manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-sidebar-right'));
});

test('native slots use the package namespace and both icon formats ship', async () => {
  assert.equal(TILE_SESSION_SLOT, 'tileLayout.session');
  assert.equal(TILE_PANE_SLOT, 'tileLayout.pane');
  assert.equal(manifest.exports['./icon'], './icon.svg');
  assert.ok(manifest.files.includes('icon.svg') && manifest.files.includes('icon.png'));
  const png = await readFile(new URL('../icon.png', import.meta.url));
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
});
