import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';

const discordMessageId = '123456789012345678';
const mockDiscord = `
  import { appendFileSync } from 'node:fs';
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    static CLOSING = 2;
    close() { this.dispatchEvent(new Event('close')); }
  };
  globalThis.fetch = async (url, request) => {
    if (!url.startsWith('https://discord.com/api/')) throw new Error('Unexpected request');
    appendFileSync(process.env.DISCORD_LOG, JSON.stringify({
      url, method: request.method, payload: JSON.parse(request.body),
    }) + '\\n');
    return Response.json({ id: '${discordMessageId}' });
  };
`;

test('Repository activity keeps pushes and CI in one card across restarts and reruns', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'devlog-workflows-'));
  const preload = join(dir, 'discord.mjs');
  const log = join(dir, 'discord.jsonl');
  writeFileSync(preload, mockDiscord);
  writeFileSync(log, '');
  const env = {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_PATH: join(dir, 'db.sqlite'),
    DISCORD_LOG: log,
    DISCORD_CHANNEL_ID: '234567890123456789',
    DISCORD_BOT_TOKEN: 'test-token',
    GITHUB_WEBHOOK_SECRET: 'test-secret',
    GITHUB_LOGIN: 'octocat',
    GITHUB_APP_ID: '',
    GITHUB_APP_PRIVATE_KEY_FILE: '',
  };
  const repoUrl = 'https://github.com/example/project';
  const runUrl = repoUrl + '/actions/runs/456';
  const repo = { id: 123, name: 'Project', full_name: 'example/project', html_url: repoUrl };
  const owner = { login: 'octocat' };
  const asynchronousActor = { login: 'github-actions[bot]' };
  let child;
  let source;

  async function start() {
    child = spawn(process.execPath, ['--import', preload, 'src/server.js'], { env });
    const ready = await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk).match(/:(\d+)/)?.[1]),
      once(child, 'exit').then(([code]) => assert.fail('Devlog exited with code ' + code)),
    ]);
    assert.ok(ready, 'Devlog did not return a local port');
    source = 'http://127.0.0.1:' + ready;
  }

  async function stop() {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    child = undefined;
  }

  async function webhook(type, payload) {
    const body = JSON.stringify({ repository: repo, ...payload });
    const signature = createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex');
    const response = await fetch(source + '/webhooks/github', {
      method: 'POST',
      headers: {
        'x-github-delivery': randomUUID(),
        'x-github-event': type,
        'x-hub-signature-256': 'sha256=' + signature,
      },
      body,
    });
    assert.equal(response.status, 202);
  }

  function workflow(status, conclusion, attempt = 1, id = 456) {
    return webhook('workflow_run', {
      action: status,
      sender: owner,
      workflow_run: {
        id, run_attempt: attempt, run_number: id, name: 'Build preview', event: 'workflow_dispatch',
        head_branch: 'main', html_url: repoUrl + '/actions/runs/' + id, status, conclusion, actor: owner,
      },
    });
  }

  function job(status, conclusion) {
    return webhook('workflow_job', {
      action: status,
      sender: asynchronousActor,
      workflow_job: {
        id: 789, run_id: 456, run_attempt: 1, name: 'Build demo page',
        workflow_name: 'Build preview', head_branch: 'main', html_url: runUrl + '/job/789',
        status, conclusion,
      },
    });
  }

  function messages() {
    return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  }

  async function expectCount(count) {
    for (let attempt = 0; attempt < 40 && messages().length < count; attempt++) await wait(100);
    const requests = messages();
    assert.equal(requests.length, count);
    return requests.at(-1).payload.embeds[0];
  }

  try {
    await start();
    const push = (ref, subject) => webhook('push', {
      sender: owner, ref: 'refs/heads/' + ref, compare: repoUrl + '/compare/before...after',
      commits: [{ id: '123abcdef', message: subject, url: repoUrl + '/commit/123abcdef' }],
    });
    await push('main', 'feat(ui): first commit');
    assert.match((await expectCount(1)).description, /\*\*Commits\*\*.*feat\(ui\): first commit/s);
    await webhook('workflow_dispatch', { sender: owner });
    await workflow('queued');
    assert.match((await expectCount(2)).description, /\*\*CI\*\*.*Queued on/s);
    await job('in_progress');
    assert.match((await expectCount(3)).description, /🟡 \[Build demo page\]/);
    await push('feature', 'Follow-up commit');
    assert.match((await expectCount(4)).description, /commit on feature.*Follow-up commit/s);
    await webhook('delete', { sender: owner, ref_type: 'branch', ref: 'old-feature' });
    assert.match((await expectCount(5)).description, /\*\*Updates\*\*.*Branch deleted · old-feature/s);

    await stop();
    await start();
    await workflow('completed', 'success');
    assert.match((await expectCount(6)).description, /Finished successfully on/);
    await job('completed', 'success');
    const completed = await expectCount(7);
    assert.match(completed.description, /✅ \[Build demo page\]/);
    assert.match(completed.description, /first commit/);
    await workflow('queued');
    await job('queued');
    await webhook('check_suite', { sender: owner, check_suite: { app: { slug: 'github-actions' } } });
    await webhook('check_suite', { sender: owner, action: 'requested' });
    await wait(1400);
    assert.equal(messages().length, 7);

    await stop();
    const db = new DatabaseSync(env.DATABASE_PATH);
    db.prepare('UPDATE activity_messages SET opened = ?').run(Date.now() - 6 * 60_000);
    db.close();
    await start();

    await workflow('in_progress', null, 2);
    const rerun = await expectCount(8);
    assert.match(rerun.description, /In progress on.*Attempt 2/);
    assert.doesNotMatch(rerun.description, /Build demo page/);
    const [first, ...edits] = messages();
    assert.equal(first.method, 'POST');
    assert.ok(first.payload.enforce_nonce);
    assert.ok(edits.every((request) => request.method === 'PATCH' && request.url.endsWith('/' + discordMessageId)));
    await push('main', 'Fresh activity');
    const fresh = await expectCount(9);
    assert.match(fresh.description, /Fresh activity/);
    assert.doesNotMatch(fresh.description, /first commit|Build preview/);
    assert.equal(messages().at(-1).method, 'POST');
    await workflow('queued', null, 1, 457);
    assert.match((await expectCount(10)).description, /Build preview #457/);
    await workflow('in_progress', null, 1, 458);
    const parallel = await expectCount(11);
    assert.match(parallel.description, /Build preview #457/);
    assert.match(parallel.description, /Build preview #458/);
    assert.equal(messages().at(-1).method, 'PATCH');
  } finally {
    await stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
