'use strict';

const fs = require('fs');
const path = require('path');
const { CHECKS } = require('./checks');

const SWITCHES = Object.freeze(['voice', 'dailyBrief', 'dataAnalysis', 'promptLibrary', 'library', 'longTasks', 'canvas', 'webFiles', 'toolChaining', 'skills', 'skillProposals', 'arabicText']);
const DIR = __dirname;
const FIXTURES = path.join(DIR, 'fixtures');
const IMAGE_TYPES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' });
const CASE_KEYS = Object.freeze(['id', 'group', 'prompt', 'before', 'attach', 'needs', 'setup', 'idea', 'pass']);
const MAX_FIXTURE_BYTES = 20000;
const CHANGES_SOMETHING = /\b(remind me|send (it|this|that|an email|the email)|email (it|this) to|schedule|every (day|week|month|morning)|save (it|this) (as|to) a note|make a note|remember (that|this)|add .* to my (calendar|dictionary)|change my settings?)\b/i;

function load(file = path.join(DIR, 'set.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function fixturePath(name, dir = FIXTURES) {
  const file = path.join(dir, String(name || ''));
  if (path.dirname(file) !== dir) throw new Error(`fixture ${name} is outside the fixtures folder`);
  return file;
}

function validate(set, { fixtures = FIXTURES } = {}) {
  const problems = [];
  const say = (id, what) => problems.push(`${id}: ${what}`);
  if (!set || typeof set !== 'object') return ['the set is not an object'];
  if (!Number.isInteger(set.version)) problems.push('set: version must be a whole number');
  const groups = set.groups && typeof set.groups === 'object' ? set.groups : {};
  if (!Object.keys(groups).length) problems.push('set: no groups');
  const cases = Array.isArray(set.cases) ? set.cases : [];
  if (!cases.length) problems.push('set: no cases');
  const seen = new Set();
  for (const c of cases) {
    const id = c && typeof c.id === 'string' && c.id ? c.id : '(no id)';
    if (!c || typeof c !== 'object') { say(id, 'not an object'); continue; }
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) say(id, 'id must be lower-case words joined by hyphens');
    if (seen.has(id)) say(id, 'id is used twice');
    seen.add(id);
    for (const k of Object.keys(c)) if (!CASE_KEYS.includes(k)) say(id, `unknown field ${k}`);
    if (!Object.hasOwn(groups, c.group)) say(id, `unknown group ${c.group}`);
    if (typeof c.prompt !== 'string' || c.prompt.trim().length < 4) say(id, 'no prompt');
    const words = [c.prompt, ...(Array.isArray(c.before) ? c.before : [])];
    if ('before' in c && (!Array.isArray(c.before) || !c.before.length || c.before.some((b) => typeof b !== 'string' || b.trim().length < 4))) say(id, 'before must be a list of earlier messages');
    for (const w of words) if (typeof w === 'string' && CHANGES_SOMETHING.test(w)) say(id, 'the prompt asks for something that changes the account');
    if (!('needs' in c)) say(id, 'needs is missing (a switch name, or null)');
    else if (c.needs !== null && !SWITCHES.includes(c.needs)) say(id, `unknown switch ${c.needs}`);
    if ('setup' in c && (typeof c.setup !== 'string' || !c.setup.trim())) say(id, 'setup must be one line of text');
    if ('idea' in c && !(Number.isInteger(c.idea) && c.idea > 0)) say(id, 'idea must be an issue number');
    if ('attach' in c) {
      if (!Array.isArray(c.attach) || !c.attach.length) say(id, 'attach must be a list');
      else for (const a of c.attach) {
        if (!a || typeof a.name !== 'string' || !a.name || typeof a.fixture !== 'string' || !a.fixture) { say(id, 'an attachment needs a name and a fixture'); continue; }
        let file = null;
        try { file = fixturePath(a.fixture, fixtures); } catch (e) { say(id, e.message); }
        if (file && !fs.existsSync(file)) say(id, `fixture ${a.fixture} does not exist`);
        else if (file && fs.statSync(file).size > MAX_FIXTURE_BYTES) say(id, `fixture ${a.fixture} is larger than ${MAX_FIXTURE_BYTES} bytes`);
      }
    }
    if (!Array.isArray(c.pass) || !c.pass.length) { say(id, 'no pass rule'); continue; }
    for (const rule of c.pass) {
      const def = rule && CHECKS[rule.check];
      if (!def) { say(id, `unknown check ${rule && rule.check}`); continue; }
      for (const why of def.problems(rule)) say(id, `${rule.check}: ${why}`);
    }
    if (c.pass.filter((r) => r && r.check === 'manual').length > 1) say(id, 'more than one manual rule');
  }
  return problems;
}

function attachmentsOf(c, { fixtures = FIXTURES } = {}) {
  const files = [];
  const images = [];
  for (const a of c.attach || []) {
    const file = fixturePath(a.fixture, fixtures);
    const ext = path.extname(a.fixture).slice(1).toLowerCase();
    if (IMAGE_TYPES[ext]) images.push({ data: fs.readFileSync(file).toString('base64'), mimeType: IMAGE_TYPES[ext] });
    else files.push({ name: a.name, content: fs.readFileSync(file, 'utf8') });
  }
  return { files, images };
}

module.exports = { load, validate, attachmentsOf, fixturePath, FIXTURES, SWITCHES, CASE_KEYS, MAX_FIXTURE_BYTES };
