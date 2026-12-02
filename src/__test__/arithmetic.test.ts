import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';
import { evaluateArithmetic } from '../templates/components/paystub/arithmetic';

const SRC = path.join(__dirname, '..');
const CONFIGS = path.join(__dirname, '..', '..', 'public', 'configs');

const filesUnder = (dir: string, keep: (name: string) => boolean): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : filesUnder(full, keep);
    return keep(entry.name) ? [full] : [];
  });

describe('evaluateArithmetic (calculated template cells)', () => {
  it('adds, subtracts, multiplies and divides with the usual precedence', () => {
    expect(evaluateArithmetic('1200.5 + 310.25')).toBeCloseTo(1510.75, 10);
    expect(evaluateArithmetic('2 + 3 * 4')).toBe(14);
    expect(evaluateArithmetic('(2 + 3) * 4')).toBe(20);
    expect(evaluateArithmetic('10 - 4 - 3')).toBe(3);
    expect(evaluateArithmetic('100 / 4 / 5')).toBe(5);
    expect(evaluateArithmetic('0 + 0')).toBe(0);
  });

  it('copes with what a substituted value can look like: negative, tiny, or .5', () => {
    expect(evaluateArithmetic('5 - -3')).toBe(8);       // a negative value after a minus sign
    expect(evaluateArithmetic('-5 + 3')).toBe(-2);
    expect(evaluateArithmetic('1e-7 + 1')).toBeCloseTo(1.0000001, 10); // Number#toString below 0.000001
    expect(evaluateArithmetic('.5 * 2')).toBe(1);
  });

  it('refuses anything that is not arithmetic', () => {
    for (const bad of ['', '2 +', '(2 + 3', '2 + 3)', 'NaN + 1', 'alert(1)', '2 ** 3', '1 / 0', 'a + 1', '1.2.3']) {
      expect(() => evaluateArithmetic(bad)).toThrow();
    }
  });

  // The site's Content-Security-Policy has no 'unsafe-eval', which makes Function() and eval()
  // throw in the browser. Jest sends no such header, so the block is imitated here.
  it('works where the browser forbids eval and Function()', () => {
    const realFunction = global.Function;
    const realEval = global.eval;
    const blocked = () => { throw new EvalError('Refused to evaluate a string as JavaScript'); };
    try {
      (global as any).Function = blocked;
      (global as any).eval = blocked;
      expect(evaluateArithmetic('1200.5 + 310.25')).toBeCloseTo(1510.75, 10);
    } finally {
      (global as any).Function = realFunction;
      (global as any).eval = realEval;
    }
  });

  it('gives every formula in the shipped templates the value JavaScript gives it', () => {
    const formulas = filesUnder(CONFIGS, name => name.endsWith('.xml')).flatMap(file =>
      Array.from(fs.readFileSync(file, 'utf8').matchAll(/<formula>([^<]+)<\/formula>/g), m => m[1]));
    expect(formulas.length).toBeGreaterThan(0);

    for (const formula of new Set(formulas)) {
      let n = 0;
      // A different amount for each placeholder, so a swapped operand or operator shows.
      const filled = formula.replace(/\{[^}]+\}/g, () => String(1000.37 / ++n + n));
      // eslint-disable-next-line no-new-func
      const expected = Function(`"use strict"; return (${filled})`)();
      expect(evaluateArithmetic(filled)).toBeCloseTo(expected, 8);
    }
  });
});

describe('no eval in code that ships', () => {
  it('finds neither eval() nor the Function constructor under src/', () => {
    const offenders = filesUnder(SRC, name => /\.(ts|tsx|js|jsx)$/.test(name)).filter(file => {
      const code = fs.readFileSync(file, 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
      return /\beval\s*\(/.test(code) || /\bnew\s+Function\b/.test(code) || /(^|[^.\w])Function\s*\(/.test(code);
    });
    expect(offenders.map(file => path.relative(SRC, file))).toEqual([]);
  });
});
