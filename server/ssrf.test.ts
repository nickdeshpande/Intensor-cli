import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  isCloudMetadataIp,
  isPrivateOrReservedIp,
  safeFetch,
  validateOutboundUrl,
} from './ssrf.ts';

test('blocks cloud metadata IPs and IPv4-mapped metadata IPs', () => {
  assert.equal(isCloudMetadataIp('169.254.169.254'), true);
  assert.equal(isCloudMetadataIp('169.254.170.2'), true);
  assert.equal(isCloudMetadataIp('fd00:ec2::254'), true);
  assert.equal(isCloudMetadataIp('::ffff:169.254.169.254'), true);
  assert.equal(isCloudMetadataIp('::ffff:a9fe:a9fe'), true);
  assert.equal(isCloudMetadataIp('8.8.8.8'), false);
});

test('identifies private, loopback, and reserved IP ranges', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('172.16.0.1'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
});

test('validateOutboundUrl blocks private IPs by default and metadata even with allowLocal', async () => {
  await assert.rejects(() => validateOutboundUrl('file:///etc/passwd'));
  await assert.rejects(() => validateOutboundUrl('http://127.0.0.1:11434', { allowLocal: false }));
  await assert.rejects(() => validateOutboundUrl('http://localhost:8080', { allowLocal: false }));
  await assert.rejects(() => validateOutboundUrl('http://169.254.169.254/latest/meta-data/', { allowLocal: true }));
  await assert.rejects(() => validateOutboundUrl('http://metadata.google.internal/', { allowLocal: true }));

  const allowedLocal = await validateOutboundUrl('http://127.0.0.1:11434/api/tags', { allowLocal: true });
  assert.equal(allowedLocal.hostname, '127.0.0.1');

  await assert.rejects(() =>
    validateOutboundUrl('https://evil.example.test', {
      allowLocal: false,
      lookupFn: async () => [{ address: '10.0.0.1', family: 4 }],
    })
  );

  await assert.rejects(() =>
    validateOutboundUrl('https://rebind.example.test', {
      allowLocal: true,
      lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
    })
  );
});

test('safeFetch blocks redirects to cloud metadata and combines AbortSignal timeouts', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect-meta') {
      res.statusCode = 302;
      res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
      res.end();
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        res.statusCode = 200;
        res.end('ok');
      }, 2000);
      return;
    }
    res.statusCode = 200;
    res.end('hello-safe');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  try {
    // Allowed with explicit opt-in
    const okRes = await safeFetch(`http://127.0.0.1:${port}/ok`, { allowLocal: true, timeoutMs: 3000 });
    assert.equal(await okRes.text(), 'hello-safe');

    // Redirect hop to cloud metadata is strictly blocked
    await assert.rejects(() =>
      safeFetch(`http://127.0.0.1:${port}/redirect-meta`, { allowLocal: true, timeoutMs: 3000 })
    );

    // Caller AbortSignal combined via AbortSignal.any aborts cleanly
    const userController = new AbortController();
    setTimeout(() => userController.abort(new Error('caller cancelled')), 50);
    await assert.rejects(() =>
      safeFetch(`http://127.0.0.1:${port}/slow`, {
        allowLocal: true,
        timeoutMs: 5000,
        signal: userController.signal,
      })
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
