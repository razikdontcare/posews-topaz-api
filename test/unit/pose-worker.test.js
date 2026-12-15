'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { workerConfig, apiClient, sendParts, processTask } = require('../../src/services/pose-worker');

const token = 'x'.repeat(48);

test('worker is opt-in and sends its token only to HTTPS without redirects', async () => {
  assert.equal(workerConfig({}), null);
  assert.throws(() => workerConfig({ POSE_WORKER_URL: 'http://example.org', POSE_WORKER_TOKEN: token }));
  assert.throws(() => workerConfig({ POSE_WORKER_URL: 'https://example.org', POSE_WORKER_TOKEN: 'a' }));
  const config = workerConfig({ POSE_WORKER_URL: 'https://example.org/api/', POSE_WORKER_TOKEN: token });
  const api = apiClient(config, async (url, init) => {
    assert.equal(url, 'https://example.org/api/render-worker/claim');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    return Response.json({ task: null });
  });
  assert.deepEqual(await api('/claim', {}, new AbortController().signal), { task: null });
});

test('multipart streams exact byte ranges, preserves ETag order, and carries no worker token', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'render-parts-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = { path: path.join(dir, 'test.mp4'), size: 7 };
  await fs.writeFile(file.path, 'abcdefg');
  const chunks = [];
  const ticket = { urls: [1, 2, 3].map((n) => 'https://storage.example/' + n), partSize: 3 };
  const tags = await sendParts(file, ticket, new AbortController().signal, async (url, init) => {
    assert.equal(init.headers.Authorization, undefined);
    const bytes = await new Response(init.body).text();
    assert.equal(Number(init.headers['Content-Length']), bytes.length);
    chunks.push(bytes);
    return new Response(null, { headers: { etag: url.slice(-1) } });
  });
  assert.deepEqual(chunks, ['abc', 'def', 'g']);
  assert.deepEqual(tags, ['1', '2', '3']);
});

test('a reclaimed completed SQLite job uploads again without re-rendering', async (t) => {
  const id = randomUUID();
  const lease = randomUUID();
  const file = { path: __filename, size: (await fs.stat(__filename)).size };
  const commands = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    await new Response(init.body).arrayBuffer();
    return new Response(null, { headers: { etag: 'part1' } });
  });
  const c = {
    repository: { findById: () => ({ status: 'completed' }) },
    jobService: { getProgress: () => ({ status: 'completed' }), getDownload: async () => file },
    logger: { info() {}, warn() {} },
  };
  const api = async (url, body) => {
    commands.push(url);
    assert.equal(body.lease, lease);
    if (url.endsWith('/upload')) return { urls: ['https://storage.example/1'], partSize: file.size };
    assert.deepEqual(body.tags, ['part1']);
  };
  await processTask(c, { id, lease }, api, new AbortController().signal);
  assert.deepEqual(commands, ['/' + id + '/upload', '/' + id + '/complete']);
});

test('cancellation revokes a live lease and stops local processing', async () => {
  const id = randomUUID();
  let cancelled = false;
  const c = {
    repository: { findById: () => ({ status: 'processing' }) },
    rendererService: { isAvailable: () => true },
    settingsService: { getOutputDir: () => 'output' },
    jobService: {
      getProgress: () => ({ status: 'processing', progress: 55 }),
      cancel: async (job) => {
        cancelled = job === id;
      },
    },
  };
  await processTask(
    c,
    { id, lease: randomUUID() },
    async (url, body) => {
      assert.ok(url.endsWith('/heartbeat'));
      assert.equal(body.progress, 55);
      throw Object.assign(Error(), { status: 409 });
    },
    new AbortController().signal,
    10,
  );
  assert.equal(cancelled, true);
});

test('new render uses the task UUID in SQLite and acknowledges the verified output', async (t) => {
  const id = randomUUID();
  const lease = randomUUID();
  const file = { path: __filename, size: (await fs.stat(__filename)).size };
  const options = { width: 1920, height: 1080 };
  const downloadUrl = 'https://storage.example/input.mp4';
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    await new Response(init.body).arrayBuffer();
    return new Response(null, { headers: { etag: 'output' } });
  });
  const c = {
    repository: { findById: () => null },
    urlService: {
      receiveUrl: async ({ jobId, body }) => {
        assert.deepEqual(body, { ...options, url: downloadUrl });
        return { jobId };
      },
    },
    jobService: {
      createFromSource: async (source) => calls.push(source.jobId),
      getProgress: () => ({ status: 'completed', progress: 100 }),
      getDownload: async () => file,
    },
    logger: { info() {}, warn() {} },
  };
  await processTask(
    c,
    { id, lease, options, downloadUrl },
    async (url, body) => {
      calls.push(url);
      if (url.endsWith('/upload'))
        return { urls: ['https://storage.example/part'], partSize: file.size };
      assert.deepEqual(body, { lease, tags: ['output'] });
    },
    new AbortController().signal,
  );
  assert.deepEqual(calls, [id, '/' + id + '/upload', '/' + id + '/complete']);
});
