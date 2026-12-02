// Saved sites. Each one is an actor plus its input, with an optional schedule and webhook,
// so "scrape this site again" is one click, one API call, or automatic.

import path from 'node:path';
import { storageDir, readJsonSync, writeJsonSync, newId, assertId } from './storage.js';
import { getActor, validateInput, applyInputDefaults } from './actors.js';
import { parseCron, nextCronTime } from './cron.js';

const file = () => path.join(storageDir(), 'tasks.json');
const load = () => readJsonSync(file(), []);
const save = (tasks) => writeJsonSync(file(), tasks);

function clean(body, existing = {}) {
  const actorId = body.actorId || existing.actorId || 'site-crawler';
  const actor = getActor(actorId);
  const input = body.input !== undefined ? body.input : existing.input || {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Object.assign(new Error('"input" must be an object'), { statusCode: 400 });
  validateInput(actor, applyInputDefaults(actor, input));

  const schedule = body.schedule !== undefined ? String(body.schedule || '').trim() : existing.schedule || '';
  if (schedule) {
    try {
      parseCron(schedule);
    } catch (err) {
      throw Object.assign(new Error(err.message), { statusCode: 400 });
    }
  }
  const webhookUrl = body.webhookUrl !== undefined ? String(body.webhookUrl || '').trim() : existing.webhookUrl || '';
  if (webhookUrl && !/^https?:\/\//i.test(webhookUrl)) throw Object.assign(new Error('Webhook must be an http(s) address'), { statusCode: 400 });

  const name = String(body.name ?? existing.name ?? '').trim().slice(0, 120);
  if (!name) throw Object.assign(new Error('Give the site a name'), { statusCode: 400 });
  return { name, actorId, input, schedule, webhookUrl };
}

/** Add computed fields the dashboard shows. */
export function describeTask(task) {
  let nextRunAt = null;
  if (task.schedule) {
    try {
      nextRunAt = nextCronTime(parseCron(task.schedule))?.toISOString() || null;
    } catch {
      nextRunAt = null;
    }
  }
  return { ...task, nextRunAt };
}

export function listTasks() {
  return load();
}

export function getTask(id) {
  assertId(id);
  const task = load().find((t) => t.id === id);
  if (!task) throw Object.assign(new Error(`Site "${id}" not found`), { statusCode: 404 });
  return task;
}

export function createTask(body) {
  const tasks = load();
  const task = { id: newId('site'), ...clean(body), createdAt: new Date().toISOString(), lastRunId: null, lastScheduledAt: null };
  tasks.push(task);
  save(tasks);
  return task;
}

export function updateTask(id, body) {
  const tasks = load();
  const i = tasks.findIndex((t) => t.id === assertId(id));
  if (i < 0) throw Object.assign(new Error(`Site "${id}" not found`), { statusCode: 404 });
  tasks[i] = { ...tasks[i], ...clean(body, tasks[i]), modifiedAt: new Date().toISOString() };
  save(tasks);
  return tasks[i];
}

/** Internal bookkeeping (last run, last schedule tick) that skips validation. */
export function patchTask(id, patch) {
  const tasks = load();
  const i = tasks.findIndex((t) => t.id === id);
  if (i < 0) return null;
  tasks[i] = { ...tasks[i], ...patch };
  save(tasks);
  return tasks[i];
}

export function deleteTask(id) {
  const tasks = load();
  const next = tasks.filter((t) => t.id !== assertId(id));
  if (next.length === tasks.length) throw Object.assign(new Error(`Site "${id}" not found`), { statusCode: 404 });
  save(next);
}
