import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP = new Set(['node_modules', '__tests__', 'scripts', 'adminPage', 'assets']);

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return SKIP.has(name) ? [] : files(full);
    return name.endsWith('.js') ? [full] : [];
  });
}

function callText(src, start) {
  let i = src.indexOf('(', start);
  let depth = 0;
  const stack = [];
  for (; i < src.length; i++) {
    const c = src[i];
    const top = stack[stack.length - 1];
    if (top === "'" || top === '"') {
      if (c === '\\') i++;
      else if (c === top) stack.pop();
      continue;
    }
    if (top === '`') {
      if (c === '\\') i++;
      else if (c === '`') stack.pop();
      else if (c === '$' && src[i + 1] === '{') { stack.push('{'); i++; }
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { stack.push(c); continue; }
    if (top === '{' && c === '}') { stack.pop(); continue; }
    if (c === '{') { stack.push('{'); continue; }
    if (c === '(') depth++;
    if (c === ')' && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

function interpolations(text) {
  const out = [];
  for (let i = text.indexOf('${'); i !== -1; i = text.indexOf('${', i + 2)) {
    let depth = 0;
    let j = i + 1;
    for (; j < text.length; j++) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}' && --depth === 0) break;
    }
    out.push(text.slice(i + 2, j));
  }
  return out;
}

const CALL = /\b(?:logger\.(?:info|warn|error|debug)|console\.(?:log|warn|error|info))\(/g;
const USER_TEXT = /(?:^|[^\w$])(?:command|newCommand|rawText|cleaned|preview|transcript|transcriptText|summary|title|newTitle|fileName|filename|imgQuery|terms|query|to|email|generated|word|sounds_like|promptString|fileText|speaker|instructions)\b/;
const COUNT = /\.(?:length|size)\b/;
const FLAG = /\?\s*(?:''|\d+)\s*:\s*(?:''|\d+)\s*$/;

function logCalls() {
  const calls = [];
  for (const file of files(SERVER)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(CALL)) {
      const line = src.slice(0, m.index).split('\n').length;
      calls.push({ where: `${path.relative(SERVER, file)}:${line}`, text: callText(src, m.index) });
    }
  }
  return calls;
}

function problems(calls) {
  const found = [];
  for (const { where, text } of calls) {
    if (/"\$\{/.test(text)) found.push(`${where}: a quoted value`);
    for (const raw of interpolations(text)) {
      const expr = raw.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, "''");
      if (!COUNT.test(expr) && !FLAG.test(expr) && USER_TEXT.test(expr)) found.push(`${where}: ${raw.trim()}`);
    }
  }
  return found;
}

describe('server log lines carry no user text', () => {
  const calls = logCalls();

  it('finds the log calls', () => {
    expect(calls.length).toBeGreaterThan(400);
  });

  it('no log line prints what someone asked, wrote, was told or named', () => {
    expect(problems(calls)).toEqual([]);
  });

  it('the check catches the lines it is there for', () => {
    const lines = [
      { where: 'a', text: "logger.info('process', `Command: \"${command.substring(0, 80)}\", screen context`)" },
      { where: 'b', text: "logger.warn('mail', `send to ${to} failed: ${error.message}`)" },
      { where: 'c', text: "logger.info('ai', `File generated: ${filename} (${size} bytes)`)" },
      { where: 'd', text: "logger.info('memory', `Import: conv ${conv.title?.slice(0, 40)}`)" },
      { where: 'e', text: "logger.info('admin', `plan set: ${rows[0].email}`)" },
    ];
    expect(new Set(problems(lines).map((p) => p.split(':')[0]))).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));
    expect(problems([{ where: 'f', text: "logger.info('process', `Command: ${command.length} chars, ${err.message}`)" }])).toEqual([]);
  });
});
