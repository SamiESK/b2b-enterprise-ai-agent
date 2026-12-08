'use strict';

const zlib = require('zlib');
const path = require('path');

const IMAGE_FILE_TYPES = Object.freeze(['png', 'jpg', 'gif', 'webp', 'svg']);
const FILE_TYPES = Object.freeze(['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'md', 'txt', ...IMAGE_FILE_TYPES]);
const TEXT_TYPES = Object.freeze(['docx', 'pptx', 'xlsx', 'csv', 'md', 'txt']);
const SCRIPTS = Object.freeze({ arabic: /[\u0600-\u06FF\u0750-\u077F]/ });

function latinDigits(text) {
  return String(text == null ? '' : text)
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
    .replace(/\u066B/g, '.')
    .replace(/\u066C/g, ',');
}

function plain(text) {
  return latinDigits(text)
    .replace(/(\d)[,\u00A0\u202F](?=\d{3}(?!\d))/g, '$1')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

const _has = (hay, needle) => hay.includes(plain(needle));

function hasFigure(text, value) {
  const [whole, part] = String(value).split('.');
  const tail = part ? `\\.${part}` : '(?:\\.0+)?';
  return new RegExp(`(?<![\\d.])${whole}${tail}(?!\\.?\\d)`).test(plain(text));
}

function scriptShare(text, script) {
  const letters = String(text || '').match(/\p{L}/gu) || [];
  if (!letters.length) return 0;
  return letters.filter((ch) => SCRIPTS[script].test(ch)).length / letters.length;
}

function wordCount(text) {
  return (String(text || '').trim().match(/\S+/g) || []).length;
}

function zipEntries(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > buf.length) return null;
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLen = buf.readUInt16LE(p + 28);
    out.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
      method: buf.readUInt16LE(p + 10),
      size: buf.readUInt32LE(p + 20),
      at: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return out;
}

function zipRead(buf, entry) {
  try {
    const start = entry.at + 30 + buf.readUInt16LE(entry.at + 26) + buf.readUInt16LE(entry.at + 28);
    const data = buf.subarray(start, start + entry.size);
    return (entry.method === 0 ? data : zlib.inflateRawSync(data)).toString('utf8');
  } catch {
    return '';
  }
}

function xmlText(xml) {
  return String(xml || '')
    .replace(/<\/(w:p|a:p|si|c|row|c:pt|c:v)>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&');
}

const _byNumber = (a, b) => Number((a.name.match(/(\d+)\.xml$/) || [0, 0])[1]) - Number((b.name.match(/(\d+)\.xml$/) || [0, 0])[1]);

function _office(buf, entries) {
  const names = entries.map((e) => e.name);
  const pick = (re) => entries.filter((e) => re.test(e.name)).sort(_byNumber);
  const text = (list) => list.map((e) => xmlText(zipRead(buf, e))).join('\n');
  const count = (re) => names.filter((n) => re.test(n)).length;
  if (names.includes('word/document.xml')) {
    return { type: 'docx', text: text(pick(/^word\/document\.xml$/)), images: count(/^word\/media\/[^/]+$/), charts: count(/^word\/charts\/chart\d+\.xml$/) };
  }
  if (names.includes('ppt/presentation.xml')) {
    const slides = pick(/^ppt\/slides\/slide\d+\.xml$/);
    const charts = pick(/^ppt\/charts\/chart\d+\.xml$/);
    return { type: 'pptx', slides: slides.length, text: text([...slides, ...charts]), images: count(/^ppt\/media\/[^/]+$/), charts: charts.length };
  }
  if (names.includes('xl/workbook.xml')) {
    const sheets = pick(/^xl\/worksheets\/sheet\d+\.xml$/);
    return { type: 'xlsx', sheets: sheets.length, text: text([...pick(/^xl\/sharedStrings\.xml$/), ...sheets]), images: count(/^xl\/media\/[^/]+$/), charts: count(/^xl\/charts\/chart\d+\.xml$/) };
  }
  return { type: 'zip' };
}

function _pdf(buf) {
  const raw = buf.toString('latin1');
  let pages = (raw.match(/\/Type\s*\/Page(?![A-Za-z])/g) || []).length;
  if (!pages) pages = Math.max(0, ...[...raw.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1])));
  return { type: 'pdf', pages, images: (raw.match(/\/Subtype\s*\/Image(?![A-Za-z])/g) || []).length };
}

function inspectFile(file) {
  const filename = path.basename(String((file && file.filename) || 'file').replace(/\\/g, '/'));
  const buf = Buffer.isBuffer(file && file.buffer) ? file.buffer : Buffer.from(String((file && file.base64) || ''), 'base64');
  const base = { filename, size: buf.length, type: 'unknown', images: 0, charts: 0 };
  const head = buf.subarray(0, 12);
  if (head.subarray(0, 4).toString('latin1') === '%PDF') return { ...base, ..._pdf(buf) };
  if (head[0] === 0x50 && head[1] === 0x4b) {
    const entries = zipEntries(buf);
    return { ...base, ...(entries ? _office(buf, entries) : { type: 'zip' }) };
  }
  if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { ...base, type: 'png' };
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return { ...base, type: 'jpg' };
  if (head.subarray(0, 4).toString('latin1') === 'GIF8') return { ...base, type: 'gif' };
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return { ...base, type: 'webp' };
  const text = buf.toString('utf8');
  if (/^\s*(<\?xml[^>]*>\s*)?<svg[\s>]/.test(text.slice(0, 400))) return { ...base, type: 'svg' };
  const ext = path.extname(filename).slice(1).toLowerCase();
  const type = { csv: 'csv', md: 'md', markdown: 'md', txt: 'txt' }[ext] || 'unknown';
  return { ...base, type, text };
}

const isImageFile = (f) => IMAGE_FILE_TYPES.includes(f.type);
const hasPicture = (f) => isImageFile(f) || f.images > 0 || f.charts > 0;

const _list = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.trim());
const _count = (v) => Number.isInteger(v) && v >= 0;
const _only = (rule, keys) => Object.keys(rule).filter((k) => k !== 'check' && !keys.includes(k)).map((k) => `unknown field ${k}`);

function _textProblems(rule) {
  const out = _only(rule, ['all', 'any']);
  if (!('all' in rule) && !('any' in rule)) out.push('needs all or any');
  for (const k of ['all', 'any']) if (k in rule && !_list(rule[k])) out.push(`${k} must be a list of words`);
  return out;
}

function _fileMisses(f, rule) {
  const out = [];
  const range = (what, value, min, max) => {
    if (min != null && !(value >= min)) out.push(`${value || 0} ${what}, at least ${min} wanted`);
    if (max != null && !(value <= max)) out.push(`${value || 0} ${what}, at most ${max} wanted`);
  };
  range('pages', f.pages, rule.minPages, rule.maxPages);
  range('slides', f.slides, rule.minSlides, rule.maxSlides);
  range('sheets', f.sheets, rule.minSheets, null);
  const text = plain(f.text || '');
  for (const w of rule.has || []) if (!_has(text, w)) out.push(`"${w}" is not in the file`);
  if (rule.hasAny && !rule.hasAny.some((w) => _has(text, w))) out.push(`none of ${rule.hasAny.map((w) => `"${w}"`).join(', ')} is in the file`);
  if (rule.image && !f.images) out.push('no picture in the file');
  if (rule.chart && !f.charts) out.push('no chart in the file');
  if (rule.chartOrImage && !f.charts && !f.images) out.push('no chart or picture in the file');
  return out;
}

const CHECKS = Object.freeze({
  answer_has: {
    problems: _textProblems,
    run(rule, run) {
      const text = plain(run.answer);
      const missing = (rule.all || []).filter((w) => !_has(text, w));
      if (missing.length) return `the answer does not say ${missing.map((w) => `"${w}"`).join(', ')}`;
      if (rule.any && !rule.any.some((w) => _has(text, w))) return `the answer says none of ${rule.any.map((w) => `"${w}"`).join(', ')}`;
      return null;
    },
  },
  answer_matches: {
    problems(rule) {
      const out = _only(rule, ['pattern']);
      try { new RegExp(String(rule.pattern || '(')); } catch { out.push('pattern is not a valid pattern'); }
      return out;
    },
    run: (rule, run) => (new RegExp(rule.pattern, 'i').test(latinDigits(run.answer)) ? null : 'the answer does not have the expected form'),
  },
  answer_length: {
    problems(rule) {
      const out = _only(rule, ['minWords', 'maxWords']);
      if (!('minWords' in rule) && !('maxWords' in rule)) out.push('needs minWords or maxWords');
      for (const k of ['minWords', 'maxWords']) if (k in rule && !_count(rule[k])) out.push(`${k} must be a whole number`);
      return out;
    },
    run(rule, run) {
      const n = wordCount(run.answer);
      if (!n) return 'no answer';
      if (rule.minWords != null && n < rule.minWords) return `${n} words, at least ${rule.minWords} wanted`;
      if (rule.maxWords != null && n > rule.maxWords) return `${n} words, at most ${rule.maxWords} wanted`;
      return null;
    },
  },
  answer_script: {
    problems(rule) {
      const out = _only(rule, ['script', 'share']);
      if (!SCRIPTS[rule.script]) out.push(`script must be one of: ${Object.keys(SCRIPTS).join(', ')}`);
      if ('share' in rule && !(rule.share > 0 && rule.share <= 1)) out.push('share must be between 0 and 1');
      return out;
    },
    run(rule, run) {
      const share = scriptShare(run.answer, rule.script);
      const want = rule.share || 0.6;
      return share >= want ? null : `${Math.round(share * 100)}% of the letters are ${rule.script}, ${Math.round(want * 100)}% wanted`;
    },
  },
  figure: {
    problems(rule) {
      const out = _only(rule, ['value']);
      if (typeof rule.value !== 'string' || !/^\d+(\.\d+)?$/.test(rule.value)) out.push('value must be a number written as text, such as "14215" or "37.5"');
      return out;
    },
    run: (rule, run) => (hasFigure(run.answer, rule.value) ? null : `the figure ${rule.value} is not in the answer`),
  },
  source: {
    problems: (rule) => _only(rule, []),
    run: (rule, run) => ((run.sources || []).length || /https?:\/\/[^\s)\]]+\.[^\s)\]]+/i.test(run.answer || '') ? null : 'no source was given'),
  },
  image: {
    problems(rule) {
      const out = _only(rule, ['from']);
      if (!['web', 'made', 'any'].includes(rule.from)) out.push('from must be web, made or any');
      return out;
    },
    run(rule, run) {
      const web = (run.images || []).length > 0;
      const made = (run.files || []).some(isImageFile);
      if (rule.from === 'web') return web ? null : 'no picture from the web was shown';
      if (rule.from === 'made') return made ? null : 'no picture file was returned';
      return web || made ? null : 'no picture was returned';
    },
  },
  chart: {
    problems: (rule) => _only(rule, []),
    run: (rule, run) => ((run.files || []).some(hasPicture) ? null : 'no chart was returned, as a picture or inside a file'),
  },
  file: {
    problems(rule) {
      const out = _only(rule, ['type', 'minPages', 'maxPages', 'minSlides', 'maxSlides', 'minSheets', 'has', 'hasAny', 'image', 'chart', 'chartOrImage']);
      if (!FILE_TYPES.includes(rule.type)) out.push(`type must be one of: ${FILE_TYPES.join(', ')}`);
      for (const k of ['minPages', 'maxPages', 'minSlides', 'maxSlides', 'minSheets']) if (k in rule && !_count(rule[k])) out.push(`${k} must be a whole number`);
      if (('minPages' in rule || 'maxPages' in rule) && rule.type !== 'pdf') out.push('pages can be counted in a pdf only');
      if (('minSlides' in rule || 'maxSlides' in rule) && rule.type !== 'pptx') out.push('slides can be counted in a pptx only');
      if ('minSheets' in rule && rule.type !== 'xlsx') out.push('sheets can be counted in an xlsx only');
      for (const k of ['has', 'hasAny']) {
        if (!(k in rule)) continue;
        if (!_list(rule[k])) out.push(`${k} must be a list of words`);
        if (!TEXT_TYPES.includes(rule.type)) out.push(`the text of a ${rule.type} cannot be read`);
      }
      for (const k of ['image', 'chart', 'chartOrImage']) if (k in rule && rule[k] !== true) out.push(`${k} must be true or left out`);
      if (rule.image && !['pdf', 'docx', 'pptx', 'xlsx'].includes(rule.type)) out.push('a picture can be looked for in pdf, docx, pptx and xlsx');
      if ((rule.chart || rule.chartOrImage) && !['docx', 'pptx', 'xlsx'].includes(rule.type)) out.push('a chart can be looked for in docx, pptx and xlsx');
      return out;
    },
    run(rule, run) {
      const files = (run.files || []).filter((f) => f.type === rule.type);
      if (!files.length) {
        const got = (run.files || []).map((f) => f.type).join(', ');
        return got ? `a ${rule.type} file was wanted, ${got} was returned` : `no file was returned, a ${rule.type} file was wanted`;
      }
      const misses = files.map((f) => _fileMisses(f, rule));
      return misses.some((m) => !m.length) ? null : misses[0].join('; ');
    },
  },
  manual: {
    problems(rule) {
      const out = _only(rule, ['rule']);
      if (typeof rule.rule !== 'string' || rule.rule.trim().length < 10 || /\n/.test(rule.rule)) out.push('rule must be one line that says what a person looks for');
      return out;
    },
    run: () => null,
  },
});

function judge(c, run) {
  if (run.error) return { status: 'fail', reasons: [run.error], manual: null };
  const reasons = [];
  let manual = null;
  for (const rule of c.pass) {
    if (rule.check === 'manual') { manual = rule.rule; continue; }
    const why = CHECKS[rule.check].run(rule, run);
    if (why) reasons.push(why);
  }
  if (reasons.length) return { status: 'fail', reasons, manual };
  return { status: manual ? 'manual' : 'pass', reasons: [], manual };
}

module.exports = { CHECKS, FILE_TYPES, judge, inspectFile, hasFigure, scriptShare, plain, latinDigits, wordCount, zipEntries, xmlText };
