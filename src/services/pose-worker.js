'use strict';

const { createReadStream } = require('node:fs');
const { setTimeout: sleep } = require('node:timers/promises');

function workerConfig(env) {
  if (!env.POSE_WORKER_URL) return null;
  const url = new URL(env.POSE_WORKER_URL);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw Error('POSE_WORKER_URL must be an HTTPS API base URL');
  }
  const token = env.POSE_WORKER_TOKEN;
  if (!token || token.length < 32) throw Error('Missing or short POSE_WORKER_TOKEN');
  return { base: url.href.replace(/\/$/, '') + '/render-worker', token };
}

function apiClient({ base, token }, fetchImpl = fetch) {
  return async (path, payload, signal) => {
    const response = await fetchImpl(base + path, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(Error('Worker API rejected request'), { status: response.status });
    }
    return response.json();
  };
}

// Read a bounded range for each part. Reopening the stream lets us retry a PUT
// without retaining the video in memory or sending the PoseOS token to storage.
async function sendParts(file, ticket, signal, fetchImpl = fetch) {
  const { partSize, urls } = ticket;
  if (
    !Number.isSafeInteger(partSize) ||
    partSize <= 0 ||
    urls.length !== Math.ceil(file.size / partSize)
  )
    throw Error('Unexpected multipart ticket');
  const tags = [];
  for (const [i, url] of urls.entries()) {
    if (new URL(url).protocol !== 'https:') throw Error('Invalid upload destination');
    const start = i * partSize;
    const end = Math.min(file.size, start + partSize) - 1;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const body = createReadStream(file.path, { start, end });
      try {
        const response = await fetchImpl(url, {
          method: 'PUT',
          redirect: 'error',
          duplex: 'half',
          body,
          headers: { 'Content-Length': String(end - start + 1) },
          signal: AbortSignal.any([signal, AbortSignal.timeout(900000)]),
        });
        const tag = response.headers.get('etag');
        await response.body?.cancel();
        if (!response.ok || !tag) throw Error('Part not accepted');
        tags.push(tag);
        break;
      } catch (error) {
        if (attempt >= 2) throw error;
        await sleep(1000 * (attempt + 1), null, { signal });
      } finally {
        body.destroy();
      }
    }
  }
  return tags;
}

function nodeState(c) {
  return {
    available: c.rendererService.isAvailable(),
    outputDir: c.settingsService.getOutputDir(),
    allowOverride: c.config?.allowOutputDirOverride,
    configuredDir: c.config?.outputDir,
  };
}

async function processTask(c, task, api, stop, interval = 10000) {
  const { id, lease } = task;
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw Error('Invalid render ID');
  const lost = new AbortController();
  const signal = AbortSignal.any([stop, lost.signal]);
  const post = (action, data) => api('/' + id + '/' + action, { ...data, lease }, signal);
  let stage = 'input';
  let progress = 0;
  let lastAck = Date.now();
  let busy = false;
  const timer = setInterval(async () => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      await post('heartbeat', { ...nodeState(c), progress });
      lastAck = Date.now();
    } catch (error) {
      if (error.status === 409 || Date.now() - lastAck > 85000) lost.abort();
    } finally {
      busy = false;
    }
  }, interval);
  try {
    // Reuse SQLite state after lost acknowledgements or a worker restart.
    let row = c.repository.findById(id);
    // A cancelled local row can be reclaimed only after loss of connectivity.
    // User-cancelled tasks are terminal on the server and never reissued.
    if (
      row?.status === 'cancelled' ||
      (row?.status === 'failed' && row.error_code === 'RENDERER_INTERRUPTED')
    ) {
      await c.jobService.remove(id, { deleteOutput: false });
      row = null;
    }
    if (!row) {
      const source = await c.urlService.receiveUrl({
        body: { ...task.options, url: task.downloadUrl },
        signal,
        jobId: id,
      });
      signal.throwIfAborted();
      await c.jobService.createFromSource(source);
    }
    stage = 'render';
    for (;;) {
      signal.throwIfAborted();
      const state = c.jobService.getProgress(id);
      progress = state.progress ?? 0;
      if (state.status === 'completed') break;
      if (['failed', 'cancelled'].includes(state.status)) throw Error('Render stopped');
      await sleep(2000, null, { signal });
    }
    stage = 'output';
    const file = await c.jobService.getDownload(id);
    const ticket = await post('upload', { size: file.size });
    const tags = await sendParts(file, ticket, signal);
    for (let attempt = 0; ; attempt++) {
      try {
        await post('complete', { tags });
        break;
      } catch (error) {
        if (attempt >= 2 || error.status === 409) throw error;
        await sleep(2000, null, { signal });
      }
    }
    c.logger.info('PoseOS render delivered ' + id);
  } catch (error) {
    if (stop.aborted) return;
    if (lost.signal.aborted || error.status === 409) {
      await c.jobService.cancel(id).catch(() => {});
      return;
    }
    c.logger.warn('PoseOS task ' + id + ' failed during ' + stage);
    await post('fail', { stage, retry: stage !== 'render' });
  } finally {
    clearInterval(timer);
  }
}

function startPoseWorker(c, config) {
  const controller = new AbortController();
  const { signal } = controller;
  const api = apiClient(config);
  async function poll() {
    let delay = 5000;
    while (!signal.aborted) {
      try {
        const { task, desiredDir } = await api('/claim', nodeState(c), signal);
        if (
          desiredDir != null &&
          c.config.allowOutputDirOverride &&
          (desiredDir || c.config.outputDir) !== c.settingsService.getOutputDir()
        ) {
          try {
            c.settingsService.setOutputDir(desiredDir || null);
          } catch {
            c.logger.warn('PoseOS output directory rejected');
          }
        }
        if (task) await processTask(c, task, api, signal);
        delay = 5000;
      } catch (error) {
        if (signal.aborted) return;
        delay = Math.min(60000, delay * 2);
        c.logger.warn('PoseOS poll failed (' + (error.status || 'connection') + '), retrying');
      }
      await sleep(delay, null, { signal }).catch(() => {});
    }
  }
  void poll();
  return () => controller.abort();
}

module.exports = { workerConfig, apiClient, sendParts, processTask, startPoseWorker };
