// Arithmetic for `calculated` template cells: numbers, + - * /, parentheses and a leading sign.
//
// It is a small hand-written parser on purpose. The site's Content-Security-Policy has no
// 'unsafe-eval' (docs/deploy/apache-paystubissa-headers.inc), so `eval` and `Function(...)` throw
// in the browser even though they work under Jest and on the dev server, which send no such
// header. Evaluating a formula that way printed "Error" in every calculated cell on the live
// site. Do not bring either back.
export const evaluateArithmetic = (expression: string): number => {
  const expr = expression.replace(/\s+/g, '');
  let pos = 0;

  const fail = (why: string): never => {
    throw new Error(`${why} in "${expression}"`);
  };

  // number | ( expression ) | +factor | -factor
  const factor = (): number => {
    const ch = expr[pos];
    if (ch === '+' || ch === '-') {
      pos++;
      const value = factor();
      return ch === '-' ? -value : value;
    }
    if (ch === '(') {
      pos++;
      const value = sum();
      if (expr[pos] !== ')') fail('Missing ")"');
      pos++;
      return value;
    }
    const match = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(expr.slice(pos));
    if (!match) return fail(pos >= expr.length ? 'Unexpected end' : `Unexpected "${ch}"`);
    pos += match[0].length;
    return Number(match[0]);
  };

  const product = (): number => {
    let value = factor();
    while (expr[pos] === '*' || expr[pos] === '/') {
      const op = expr[pos++];
      const right = factor();
      value = op === '*' ? value * right : value / right;
    }
    return value;
  };

  const sum = (): number => {
    let value = product();
    while (expr[pos] === '+' || expr[pos] === '-') {
      const op = expr[pos++];
      const right = product();
      value = op === '+' ? value + right : value - right;
    }
    return value;
  };

  const result = sum();
  if (pos < expr.length) fail(`Unexpected "${expr[pos]}"`);
  if (!Number.isFinite(result)) fail(`Result is ${result}`);
  return result;
};
