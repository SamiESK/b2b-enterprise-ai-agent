import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

function cut(from, to) {
  const a = AI.indexOf(from);
  if (a < 0) throw new Error(`anchor missing: ${from}`);
  const b = AI.indexOf(to, a + from.length);
  if (b < 0) throw new Error(`anchor missing: ${to}`);
  return AI.slice(a, b);
}

describe('the command route and ANALYZE', () => {
  const block = cut("if (event.type === 'analyze') {", "if (event.type === 'search') {");

  it('is offered only when the company switch and the sandbox say so, never on a continued answer or with the web on', () => {
    expect(AI).toContain('const _analysisOn = !_continuing && await _AN.enabledFor(req.company);');
    expect(AI).toContain('const _offerAnalysis = _analysisOn && !_analysisDone && !webOn;');
    expect(AI).toContain('const _opts = { ...routingOpts, web: webOn, lookups: _offer, analysis: _offerAnalysis };');
  });

  it('runs once a turn, shows a step, then restarts the answer with the results in its context', () => {
    expect(block).toContain('if (_analysisOn && !_analysisDone && event.query) {');
    expect(block).toContain('_analysisDone = true;');
    expect(block).toContain("fullResponse = '';");
    expect(block).toContain("status('analysis', 'Running a calculation…');");
    expect(block).toContain("_sse({ type: 'step', step: st });");
    expect(block).toContain('_analysisCtx = _an.context;');
    expect(block).toContain('stream = makeStream(_webActive);');
    expect(block).toContain('_restart = true;');
    expect(block).toContain('break;');
    expect(AI).toContain("+ _lookupCtx + _analysisCtx + require('../webPage').imageIndexNote(_webImages, _analysisCharts.length + _webImagesAfter) + _emptyCtx;");
  });

  it('a web search after a calculation still carries its results, so the answer never contradicts the charts sent', () => {
    expect(AI).toContain('const _ctx     = webOn ? _webContext + _analysisCtx : fullContext');
  });

  it('a failure still restarts the answer, told the calculation could not be done', () => {
    expect(block).toContain('_analysisCtx = _AN.resultsContext(null, event.query);');
  });

  it('the code is written by the model the user chats with, and gets this turn\'s files and the chat', () => {
    expect(block).toContain("model: modelId || require('../modelTable').DEFAULTS.companySmart,");
    expect(block).toContain("attachments: { files: _filesIn, fileText: typeof fileText === 'string' ? fileText : '', fileName },");
    expect(block).toContain('history: conversationHistory,');
  });

  it('charts go into a file made in the same reply, before attached images', () => {
    expect(AI).toContain("const _fileImages = [..._analysisCharts.map((c) => ({ buffer: c.buffer, mime: 'image/png' })), ..._attachedImages, ..._webImages.map((i) => ({ buffer: i.buffer, mime: i.mime }))];");
    expect(AI).toContain('await generateFile(spec, _fileImages, ');
  });

  it('and otherwise reach the app as a file after the answer', () => {
    const tail = cut('if (_analysisCharts.length && !clientGone) {', "if (!_made.action && _emailAsked) {");
    expect(tail).toContain('_AN.chartsFile(_analysisCharts, { made: _made.file })');
    expect(tail).toContain("type: 'file_ready', file: _chartsFile");
    expect(AI.indexOf('if (_analysisCharts.length && !clientGone) {')).toBeGreaterThan(AI.indexOf('await generateFile(spec, _fileImages, '));
  });
});
