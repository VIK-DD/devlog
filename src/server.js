import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activityEmbed, discordMessage, actorMatches, makeEmbeds, workflowEmbed } from './embeds.js';
import { expandPush, makeGitHubClient } from './github.js';
import { startDiscordPresence } from './presence.js';
import { isActionsMetadata, mergeWorkflow, workflowUpdate } from './workflows.js';

const {
  PORT = '3000', HOST = '127.0.0.1', DATABASE_PATH = 'data/devlog.sqlite',
  GITHUB_WEBHOOK_SECRET: secret, GITHUB_LOGIN,
  GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_FILE,
  DISCORD_BOT_TOKEN: discordToken, DISCORD_CHANNEL_ID: channel,
} = process.env;
const login = GITHUB_LOGIN?.trim().toLowerCase();
if (!secret?.trim() || !discordToken?.trim() || !/^\d{17,20}$/.test(channel ?? '')) {
  throw new Error('Setează GITHUB_WEBHOOK_SECRET, DISCORD_BOT_TOKEN și DISCORD_CHANNEL_ID în .env.');
}

const compare = makeGitHubClient(GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY_FILE);
mkdirSync(dirname(DATABASE_PATH), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(DATABASE_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = FULL;
  CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    event TEXT NOT NULL,
    received INTEGER NOT NULL,
    payload TEXT,
    embeds TEXT,
    next_embed INTEGER NOT NULL DEFAULT 0,
    due INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS pending_deliveries
    ON deliveries (due, received) WHERE payload IS NOT NULL OR embeds IS NOT NULL;
  CREATE TABLE IF NOT EXISTS workflow_messages (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    message_id TEXT,
    embed TEXT,
    updated INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS activity_messages (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    opened INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    entries TEXT NOT NULL,
    message_id TEXT,
    dirty INTEGER NOT NULL DEFAULT 1,
    due INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS activity_scope ON activity_messages (scope, opened DESC);
  CREATE INDEX IF NOT EXISTS pending_activity ON activity_messages (due, opened) WHERE dirty = 1;
`);
if (!db.prepare('PRAGMA table_info(workflow_messages)').all().some(column => column.name === 'activity_id')) {
  db.exec('ALTER TABLE workflow_messages ADD COLUMN activity_id TEXT');
}

const enqueue = db.prepare(`
  INSERT INTO deliveries (id, event, received, payload)
  VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
`);
const pending = db.prepare(`
  SELECT * FROM deliveries WHERE (payload IS NOT NULL OR embeds IS NOT NULL) AND due <= ?
  ORDER BY due, received LIMIT 1
`);
const advance = db.prepare('UPDATE deliveries SET next_embed = ?, attempts = 0 WHERE id = ?');
const finish = db.prepare('UPDATE deliveries SET payload = NULL, embeds = NULL WHERE id = ?');
const retry = db.prepare('UPDATE deliveries SET attempts = ?, due = ? WHERE id = ?');
const prune = db.prepare('DELETE FROM deliveries WHERE payload IS NULL AND embeds IS NULL AND received < ?');
const loadWorkflow = db.prepare('SELECT state, message_id, embed, activity_id FROM workflow_messages WHERE id = ?');
const saveWorkflow = db.prepare(`
  INSERT INTO workflow_messages (id, state, message_id, embed, updated, activity_id) VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET state = excluded.state, message_id = excluded.message_id,
    embed = excluded.embed, updated = excluded.updated, activity_id = excluded.activity_id
`);
const pruneWorkflows = db.prepare('DELETE FROM workflow_messages WHERE updated < ?');
const activityWindowMs = 5 * 60_000;
const loadActivity = db.prepare('SELECT id, entries FROM activity_messages WHERE id = ?');
const recentActivity = db.prepare(`
  SELECT id, entries FROM activity_messages WHERE scope = ? AND opened <= ? AND opened > ?
  ORDER BY opened DESC LIMIT 1
`);
const saveActivity = db.prepare(`
  INSERT INTO activity_messages (id, scope, opened, updated, entries) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET entries = excluded.entries, updated = excluded.updated, dirty = 1
`);
const pendingActivity = db.prepare(`
  SELECT id, entries, message_id FROM activity_messages
  WHERE dirty = 1 AND due <= ? ORDER BY due, opened LIMIT 1
`);
const finishActivity = db.prepare('UPDATE activity_messages SET message_id = ?, dirty = 0, due = 0 WHERE id = ?');
const retryActivity = db.prepare('UPDATE activity_messages SET due = ? WHERE id = ?');
const pruneActivity = db.prepare(`
  DELETE FROM activity_messages WHERE dirty = 0 AND updated < ?
  AND id NOT IN (SELECT activity_id FROM workflow_messages WHERE activity_id IS NOT NULL)
`);

function transaction(write) {
  db.exec('BEGIN');
  try {
    write();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function recordActivity(delivery, repo, key, kind, embed, activityId) {
  const scope = channel + ':' + (repo.id ?? repo.full_name ?? repo.html_url ?? repo.name);
  const at = delivery.received;
  const group = activityId ? loadActivity.get(activityId) : recentActivity.get(scope, at, at - activityWindowMs);
  const id = group?.id ?? channel + ':' + delivery.id;
  const entries = group ? JSON.parse(group.entries) : {};
  const entry = { kind, embed };
  if (JSON.stringify(entries[key]) !== JSON.stringify(entry)) {
    entries[key] = entry;
    saveActivity.run(id, scope, at, Date.now(), JSON.stringify(entries));
  }
  return id;
}

const discordEndpoint = 'https://discord.com/api/v10/channels/' + channel + '/messages';
let discordReady = 0;

async function publish(embed, id, index, messageId) {
  const nonce = createHash('sha256').update(id + ':' + index).digest('base64url').slice(0, 25);
  const body = messageId ? { embeds: [embed], allowed_mentions: { parse: [] } } : discordMessage(embed, nonce);
  const response = await fetch(messageId ? discordEndpoint + '/' + messageId : discordEndpoint, {
    method: messageId ? 'PATCH' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(12_000),
    headers: { authorization: 'Bot ' + discordToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (response.status === 429) {
    const data = await response.json().catch(() => ({}));
    discordReady = Date.now() + 250 + (Number(data.retry_after || response.headers.get('retry-after')) || 1) * 1000;
    return undefined;
  }
  if (!response.ok) {
    if (messageId && response.status === 404) {
      const data = await response.json().catch(() => ({}));
      if (data.code === 10008) return null;
    } else {
      await response.body?.cancel();
    }
    const error = new Error('Discord API HTTP ' + response.status);
    if (response.status < 500) discordReady = Date.now() + 60_000;
    throw error;
  }
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    discordReady = Date.now() + (Number(response.headers.get('x-ratelimit-reset-after')) || 0) * 1000;
  }
  if (messageId) {
    await response.body?.cancel();
    return messageId;
  }
  const data = await response.json();
  if (typeof data.id !== 'string') throw new Error('Discord returned no message ID');
  return data.id;
}

async function deliverWorkflow(delivery, payload, update) {
  const key = channel + ':' + update.key;
  const saved = loadWorkflow.get(key);
  const previous = saved ? JSON.parse(saved.state) : undefined;
  const state = mergeWorkflow(previous, update, new Date(delivery.received).toISOString());
  let messageId = saved?.message_id ?? null;
  let rendered = saved?.embed ?? null;

  // Continue editing standalone cards created before repository grouping.
  if (messageId) {
    const embed = workflowEmbed(state, update.runId);
    const nextRender = JSON.stringify(embed);
    if (nextRender !== rendered) {
      let sent = await publish(embed, key, 0, messageId);
      if (sent === null) sent = await publish(embed, key + ':' + messageId, 0);
      if (!sent) return;
      messageId = sent;
      rendered = nextRender;
    }
  }

  transaction(() => {
    let activityId = saved?.activity_id ?? null;
    if (!messageId && (activityId || actorMatches(delivery.event, payload, login))) {
      const embed = workflowEmbed(state, update.runId);
      if (Number.isSafeInteger(state.workflow.number)) embed.title += ' #' + state.workflow.number;
      activityId = recordActivity(delivery, payload.repository, key, 'ci', embed, activityId);
    }
    saveWorkflow.run(key, JSON.stringify(state), messageId, rendered, Date.now(), activityId);
    finish.run(delivery.id);
  });
}

async function deliverActivity(group) {
  try {
    const embed = activityEmbed(JSON.parse(group.entries));
    let sent = await publish(embed, group.id, 0, group.message_id);
    if (sent === null) sent = await publish(embed, group.id + ':' + group.message_id, 0);
    if (sent) finishActivity.run(sent, group.id);
  } catch (error) {
    console.error('Repository activity pending:', group.id, error.message);
    retryActivity.run(Date.now() + 30_000, group.id);
  }
}

let busy = false;
let stopping = false;
async function deliver() {
  if (busy || stopping || discordReady > Date.now()) return;
  busy = true;
  let job;
  try {
    const group = pendingActivity.get(Date.now());
    if (group) {
      await deliverActivity(group);
      return;
    }
    job = pending.get(Date.now());
    if (!job) return;
    let embeds = job.embeds ? JSON.parse(job.embeds) : [];
    if (!job.embeds) {
      const payload = JSON.parse(job.payload);
      const update = workflowUpdate(job.event, payload);
      if (update) {
        await deliverWorkflow(job, payload, update);
        return;
      }
      if (isActionsMetadata(job.event, payload)) {
        finish.run(job.id);
        return;
      }
      const incomplete = job.event === 'push' && await expandPush(payload, compare);
      if (actorMatches(job.event, payload, login)) {
        embeds = makeEmbeds(job.event, payload, new Date(job.received).toISOString(), incomplete);
      }
      if (!embeds.length) {
        finish.run(job.id);
        return;
      }
      const kind = job.event === 'push' && !payload.deleted ? 'commits' : 'updates';
      transaction(() => {
        recordActivity(job, payload.repository, job.id, kind, embeds[0]);
        finish.run(job.id);
      });
      return;
    }
    const i = job.next_embed;
    if (!await publish(embeds[i], job.id, i)) return;
    if (i + 1 === embeds.length) finish.run(job.id);
    else advance.run(i + 1, job.id);
  } catch (error) {
    console.error('Livrare în așteptare:', job?.id, error.message);
    if (job) {
      const attempts = job.attempts + 1;
      const delay = Math.max(error.retryAfter ?? 0, Math.min(900_000, 1000 * 2 ** Math.min(attempts, 10)));
      retry.run(attempts, Date.now() + delay, job.id);
    }
  } finally {
    busy = false;
  }
}

const maxBody = 25 * 1024 * 1024;

async function webhook(req, res) {
  if (req.method === 'GET' && req.url === '/healthz') return res.writeHead(200).end('ok');
  if (req.method !== 'POST' || req.url !== '/webhooks/github') return res.writeHead(404).end();

  const signature = req.headers['x-hub-signature-256'];
  const id = req.headers['x-github-delivery'];
  const event = req.headers['x-github-event'];
  if (!/^sha256=[a-f\d]{64}$/i.test(signature ?? '')) return res.writeHead(401).end();
  if (!/^[a-f\d-]{36}$/i.test(id ?? '') || !/^[a-z\d_]{1,80}$/.test(event ?? '')) {
    return res.writeHead(400).end();
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBody) {
      await new Promise((resolve) => res.writeHead(413, { connection: 'close' }).end(resolve));
      return;
    }
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks);
  const expected = createHmac('sha256', secret).update(body).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) {
    return res.writeHead(401).end();
  }
  if (event === 'ping') return res.writeHead(200).end('pong');

  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    return res.writeHead(400).end();
  }
  if (!payload?.repository) return res.writeHead(204).end();

  enqueue.run(id, event, Date.now(), body.toString());
  return res.writeHead(202).end();
}

const server = createServer((req, res) => {
  webhook(req, res).catch((error) => {
    console.error('Webhook:', error.message);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
});
let stopPresence;
server.listen(Number(PORT), HOST, () => {
  console.log('Devlog ascultă pe ' + HOST + ':' + server.address().port);
  stopPresence = startDiscordPresence(discordToken);
});
const worker = setInterval(() => void deliver(), 250);
const day = 24 * 60 * 60 * 1000;
const cleanup = setInterval(() => {
  prune.run(Date.now() - 7 * day);
  pruneWorkflows.run(Date.now() - 30 * day);
  pruneActivity.run(Date.now() - 30 * day);
}, 60 * 60 * 1000);

function shutdown() {
  stopping = true;
  stopPresence?.();
  clearInterval(worker);
  clearInterval(cleanup);
  server.close(() => {
    const drain = setInterval(() => {
      if (busy) return;
      clearInterval(drain);
      db.close();
    }, 100);
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
