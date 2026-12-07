import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { carriesOwnNumbers, searchFirst } = require('../webGate.js');

const SALES = 'Here are our monthly sales for this year: Jan 42,300; Feb 38,900; Mar 51,200; Apr 47,800; May 55,600; Jun 61,400; Jul 58,200; Aug 63,900; Sep 59,700; Oct 66,100; Nov 70,400. Calculate the total, the monthly average, and a forecast for December from a linear trend, then make a bar chart.';

describe('a request that carries its own numbers brings its own data', () => {
  it('the GOFSCO sales request carries its own numbers', () => {
    expect(carriesOwnNumbers(SALES)).toBe(true);
  });

  it('it is not sent to the web, though "forecast" sounds live', () => {
    expect(searchFirst({ ownNumbers: carriesOwnNumbers(SALES), strongCurrent: true, looksCurrent: true })).toBe(false);
  });

  it('a live question with a few numbers, or a list of years, still searches', () => {
    for (const c of [
      'what is the forecast for Chicago this weekend?',
      'what was the bitcoin price on 1/1 vs 2/1?',
      'AAPL stock price in 2020, 2021, 2022, 2023, 2024 and 2025',
      'weather in 10001 tomorrow at 3pm',
    ]) {
      expect(carriesOwnNumbers(c), c).toBe(false);
      expect(searchFirst({ ownNumbers: carriesOwnNumbers(c), strongCurrent: true, looksCurrent: true }), c).toBe(true);
    }
  });

  it('percentages and decimals count as numbers', () => {
    expect(carriesOwnNumbers('margins: 12.5%, 13.1%, 9.8%, 14%, 15.2% and 11% — average them')).toBe(true);
  });

  it('the command route and the scorecard pass the signal to the gate', () => {
    expect(readFileSync(new URL('../routes/ai.js', import.meta.url), 'utf8'))
      .toMatch(/ownNumbers: require\('\.\.\/webGate'\)\.carriesOwnNumbers\(command\)/);
    expect(readFileSync(new URL('../scorecard/todayRouting.js', import.meta.url), 'utf8'))
      .toMatch(/ownNumbers: carriesOwnNumbers\(say\)/);
  });
});
