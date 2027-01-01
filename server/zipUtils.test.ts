import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  buildWorkspaceBackupZip,
  inspectZipBuffer,
  shouldSkipMetadataPath,
  validateSafeZipPath,
} from './zipUtils.ts';

test('skips __MACOSX and .DS_Store entries safely', () => {
  assert.equal(shouldSkipMetadataPath('__MACOSX/._file.json'), true);
  assert.equal(shouldSkipMetadataPath('folder/.DS_Store'), true);
  assert.equal(shouldSkipMetadataPath('workspace.json'), false);
});

test('blocks zip-slip traversal and absolute paths', () => {
  assert.throws(() => validateSafeZipPath('../etc/passwd'));
  assert.throws(() => validateSafeZipPath('a/../../evil.txt'));
  assert.throws(() => validateSafeZipPath('/abs/path.txt'));
  assert.throws(() => validateSafeZipPath('C:\\Windows\\System32\\cmd.exe'));
  assert.equal(validateSafeZipPath('notes/today.md'), 'notes/today.md');
});

test('inspectZipBuffer strips metadata and round-trips valid workspace backups', async () => {
  const backup = await buildWorkspaceBackupZip({
    exportedAt: new Date().toISOString(),
    version: '4.0.0',
    ownerEmail: 'user@example.com',
    workspace: { version: 1, threads: [], documents: [] },
  });

  const parsed = await inspectZipBuffer(backup);
  const names = parsed.entries.map((e) => e.name).sort();
  assert.deepEqual(names, ['manifest.json', 'workspace.json']);
});

test('inspectZipBuffer rejects zip-slip, symlinks, entry count bombs, and size bombs', async () => {
  // Zip-slip
  const slipZip = new JSZip();
  slipZip.file('../escape.txt', 'bad');
  const slipBuf = await slipZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => inspectZipBuffer(slipBuf));

  // Symlink
  const symZip = new JSZip();
  symZip.file('link.txt', '/etc/passwd', { unixPermissions: 0o120777 });
  const symBuf = await symZip.generateAsync({ type: 'nodebuffer', platform: 'UNIX' });
  await assert.rejects(() => inspectZipBuffer(symBuf));

  // Entry count limit
  const manyZip = new JSZip();
  for (let i = 0; i < 6; i++) {
    manyZip.file(`f${i}.txt`, 'x');
  }
  const manyBuf = await manyZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => inspectZipBuffer(manyBuf, { maxEntries: 5 }));

  // Size limit
  const bigZip = new JSZip();
  bigZip.file('big.txt', 'a'.repeat(2048));
  const bigBuf = await bigZip.generateAsync({ type: 'nodebuffer' });
  await assert.rejects(() => inspectZipBuffer(bigBuf, { maxBytes: 1024 }));
});
