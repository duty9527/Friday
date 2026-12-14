import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { library, range } from '../src/library.js';

test('library byte ranges stay inside a single album extent', () => {
  assert.deepEqual(range(undefined, 10), { start: 0, end: 9 });
  assert.deepEqual(range('bytes=3-22', 10), { start: 3, end: 9 });
  assert.deepEqual(range('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(range('bytes=6-', 10), { start: 6, end: 9 });
  for (const header of ['bytes=10-', 'bytes=3-1', 'bytes=-0', 'bytes=1-2,4-5', 'bytes=-']) {
    assert.equal(range(header, 10), undefined);
  }
});

test('unlocked Friday does not grant library access', async () => {
  const server = createServer((req, res) => {
    void library(req, res, new URL(req.url!, 'http://localhost'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    for (const path of ['', '/file?id=0', '/file?source=album&id=1&preview=small']) {
      const response: Response = await fetch('http://127.0.0.1:' + address.port + '/api/library' + path);
      assert.equal(response.status, 401);
    }
  } finally {
    server.close();
  }
});
