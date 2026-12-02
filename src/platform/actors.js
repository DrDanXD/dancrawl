// Actors are small programs the platform can run: a folder with actor.json (name, description,
// input form) and main.js (the code). Add a folder under actors/ and it shows up everywhere.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, assertId, readJsonSync } from './storage.js';

export function actorsDir() {
  return path.resolve(process.env.DANCRAWL_ACTORS_DIR || path.join(ROOT, 'actors'));
}

export function listActors() {
  let names = [];
  try {
    names = fs.readdirSync(actorsDir(), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  const actors = [];
  for (const name of names.sort()) {
    const spec = readJsonSync(path.join(actorsDir(), name, 'actor.json'), null);
    if (spec) actors.push({ ...spec, id: name });
  }
  return actors;
}

export function getActor(id) {
  assertId(id);
  const spec = readJsonSync(path.join(actorsDir(), id, 'actor.json'), null);
  if (!spec) throw Object.assign(new Error(`Actor "${id}" not found`), { statusCode: 404 });
  return { ...spec, id };
}

/** Fill in defaults from the actor's input form for anything the caller left out. */
export function applyInputDefaults(actor, input = {}) {
  const out = { ...input };
  for (const [key, prop] of Object.entries(actor.input?.properties || {})) {
    if (out[key] === undefined && prop.default !== undefined) out[key] = prop.default;
  }
  return out;
}

/** Check required fields and basic types before a run starts, so mistakes fail fast with a clear message. */
export function validateInput(actor, input) {
  const props = actor.input?.properties || {};
  for (const key of actor.input?.required || []) {
    const v = input[key];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) {
      throw Object.assign(new Error(`Missing "${key}" (${props[key]?.title || key})`), { statusCode: 400 });
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    const v = input[key];
    if (v === undefined || v === null) continue;
    const bad =
      (prop.type === 'integer' && !Number.isFinite(Number(v))) ||
      (prop.type === 'boolean' && typeof v !== 'boolean') ||
      (prop.type === 'array' && !Array.isArray(v)) ||
      (prop.type === 'object' && (typeof v !== 'object' || Array.isArray(v))) ||
      (prop.enum && !prop.enum.includes(v));
    if (bad) {
      const hint = prop.enum ? `one of: ${prop.enum.join(', ')}` : `a value of type ${prop.type}`;
      throw Object.assign(new Error(`"${key}" must be ${hint}`), { statusCode: 400 });
    }
  }
}

export async function loadActorMain(id) {
  const file = path.join(actorsDir(), assertId(id), 'main.js');
  const mod = await import(pathToFileURL(file).href);
  if (typeof mod.default !== 'function') throw new Error(`Actor "${id}" must export a default async function from main.js`);
  return mod.default;
}
