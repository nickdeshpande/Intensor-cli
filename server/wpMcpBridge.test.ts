import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  WP_BRIDGE_TOOL_NAMES,
  isWpBridgeTool,
  listWpBackups,
  normalizeElementorTree,
  readWpBackupSnapshot,
  saveWpBackupSnapshot,
  validateWpBakeryContent,
} from './wpMcpBridge.ts';

test('wpMcpBridge exposes all 15 required WordPress tools', () => {
  assert.equal(WP_BRIDGE_TOOL_NAMES.length, 15);
  assert.equal(isWpBridgeTool('wp_detect_builders'), true);
  assert.equal(isWpBridgeTool('wp_save_elementor_layout'), true);
  assert.equal(isWpBridgeTool('wp_save_wpbakery_layout'), true);
  assert.equal(isWpBridgeTool('wp_restore_page_backup'), true);
  assert.equal(isWpBridgeTool('wp_drop_database'), false);
});

test('normalizeElementorTree enforces unique 7-char hex IDs and valid widget types', () => {
  const tree = normalizeElementorTree([
    {
      id: 'dup1234',
      elType: 'container',
      elements: [
        { id: 'dup1234', elType: 'widget', widgetType: 'heading', settings: { title: 'Hello' } },
        { id: 'bad-id!', elType: 'widget', widgetType: 'text-editor', settings: {} },
      ],
    },
  ]);

  assert.equal(tree.length, 1);
  assert.match(tree[0].id!, /^[0-9a-f]{7}$/);
  assert.equal(tree[0].elements?.length, 2);
  const childIds = new Set(tree[0].elements?.map((c) => c.id));
  assert.equal(childIds.size, 2);
  assert.ok(!childIds.has(tree[0].id));
  for (const id of childIds) {
    assert.match(id!, /^[0-9a-f]{7}$/);
  }
});

test('normalizeElementorTree rejects widgets missing widgetType', () => {
  assert.throws(() => normalizeElementorTree([{ elType: 'widget' }]), /missing widgetType/i);
});

test('validateWpBakeryContent checks balanced tags and preserves third-party shortcodes', () => {
  const good = validateWpBakeryContent(
    '[vc_row][vc_column][vc_column_text]Hi[/vc_column_text][contact-form-7 id="42"][/vc_column][/vc_row]'
  );
  assert.equal(good.valid, true);
  assert.equal(good.warnings.length, 0);
  assert.deepEqual(good.preservedShortcodes, ['contact-form-7']);

  const wrapped = validateWpBakeryContent('[rev_slider alias="hero"]');
  assert.equal(wrapped.valid, true);
  assert.ok(wrapped.normalized.startsWith('[vc_row][vc_column]'));
  assert.deepEqual(wrapped.preservedShortcodes, ['rev_slider']);

  const broken = validateWpBakeryContent('[vc_row][vc_column]Oops[/vc_row]');
  assert.equal(broken.valid, false);
  assert.ok(broken.warnings.length > 0);
});

test('wp backup snapshots save, list, read safely and reject traversal IDs', () => {
  const testUser = 'test_wp_unit_user';
  const summary = saveWpBackupSnapshot(testUser, {
    pageId: 101,
    title: 'Home Page',
    reason: 'unit-test',
    contentRaw: '<p>Original</p>',
    elementorData: '[]',
    wpbCustomCss: null,
    customCss: null,
    meta: {},
  });
  const list = listWpBackups(testUser, 101);
  assert.ok(list.some((b) => b.backupId === summary.backupId));
  const readBack = readWpBackupSnapshot(testUser, summary.backupId);
  assert.equal(readBack?.title, 'Home Page');
  assert.throws(() => readWpBackupSnapshot(testUser, '../secret'), /Invalid backup identifier/i);

  fs.rmSync(`./data/wp-backups/${testUser}`, { recursive: true, force: true });
});
