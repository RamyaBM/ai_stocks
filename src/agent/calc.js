// A small, safe calculator for the agent: no eval, just a parser for arithmetic.
// Supports + - * / ^, parentheses, unary minus, constants pi and e, and a few functions.

const FUNCS = {
  sqrt: [1, Math.sqrt], exp: [1, Math.exp], ln: [1, Math.log], log10: [1, Math.log10], abs: [1, Math.abs],
  round: [[1, 2], (x, d = 0) => { const f = 10 ** d; return Math.round(x * f) / f; }],
  min: [[1, 20], Math.min], max: [[1, 20], Math.max], pow: [2, Math.pow],
  fib: [1, (n) => {
    if (!Number.isInteger(n) || n < 1 || n > 78) throw new CalcError(`fib(n) needs a whole number n from 1 to 78, got ${n}.`);
    let a = 1, b = 1; for (let i = 2; i < n; i++) [a, b] = [b, a + b]; return n === 1 ? 1 : b;   // fib(1)=1, fib(2)=1, fib(3)=2 …
  }],
};
const CONSTS = { pi: Math.PI, e: Math.E };

export class CalcError extends Error {}

function tokenize(src) {
  const out = [];
  const re = /\s*(?:(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)|([a-z_][a-z0-9_]*)|(\*\*|[-+*/^(),]))/iy;
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i])) { i++; continue; }
    re.lastIndex = i;
    const m = re.exec(src);
    if (!m) throw new CalcError(`Unexpected character "${src[i]}" at position ${i + 1}. Use only numbers, + - * / ^, parentheses and these functions: ${Object.keys(FUNCS).join(', ')}.`);
    if (m[1]) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2]) out.push({ t: 'id', v: m[2].toLowerCase() });
    else out.push({ t: 'op', v: m[3] === '**' ? '^' : m[3] });
    i = re.lastIndex;
  }
  return out;
}

/** Evaluates an arithmetic expression. Throws CalcError with a message that says how to fix it. */
export function calculate(expression) {
  if (typeof expression !== 'string' || !expression.trim()) throw new CalcError('Give an expression such as "(1050 - 1000) / 1000 * 100".');
  if (expression.length > 500) throw new CalcError('The expression is too long (max 500 characters). Split it into smaller steps.');
  if (expression.includes('%')) throw new CalcError('Don\'t use "%". Write percentages as fractions: 5% is 0.05 or 5/100, and a percent change is (new - old) / old * 100.');
  const toks = tokenize(expression);
  let p = 0;
  const peek = () => toks[p];
  const eat = (v) => { const t = toks[p]; if (!t || t.v !== v) throw new CalcError(`Expected "${v}"${t ? ` but found "${t.v}"` : ' at the end'}. Check the parentheses and commas.`); p++; };

  const expr = () => { let v = term(); while (peek()?.t === 'op' && '+-'.includes(peek().v)) { const o = toks[p++].v; v = o === '+' ? v + term() : v - term(); } return v; };
  const term = () => {
    let v = unary();
    while (peek()?.t === 'op' && '*/'.includes(peek().v)) {
      const o = toks[p++].v, r = unary();
      if (o === '/' && r === 0) throw new CalcError('Division by zero.');
      v = o === '*' ? v * r : v / r;
    }
    return v;
  };
  const unary = () => { if (peek()?.t === 'op' && '+-'.includes(peek().v)) { const o = toks[p++].v; const v = unary(); return o === '-' ? -v : v; } return power(); };
  const power = () => { const b = atom(); if (peek()?.t === 'op' && peek().v === '^') { p++; return b ** unary(); } return b; };   // right-associative
  const atom = () => {
    const t = toks[p++];
    if (!t) throw new CalcError('The expression ended too early.');
    if (t.t === 'num') return t.v;
    if (t.t === 'op' && t.v === '(') { const v = expr(); eat(')'); return v; }
    if (t.t === 'id') {
      if (t.v in CONSTS) return CONSTS[t.v];
      if (!(t.v in FUNCS)) throw new CalcError(`Unknown name "${t.v}". Write the numbers themselves (look them up with a tool first). Functions you can use: ${Object.keys(FUNCS).join(', ')}; constants: pi, e.`);
      const [arity, fn] = FUNCS[t.v];
      eat('(');
      const args = [expr()];
      while (peek()?.v === ',') { p++; args.push(expr()); }
      eat(')');
      const [lo, hi] = Array.isArray(arity) ? arity : [arity, arity];
      if (args.length < lo || args.length > hi) throw new CalcError(`${t.v}() takes ${lo === hi ? lo : `${lo} to ${hi}`} argument(s), got ${args.length}.`);
      return fn(...args);
    }
    throw new CalcError(`Unexpected "${t.v}".`);
  };

  const v = expr();
  if (p < toks.length) throw new CalcError(`Unexpected "${toks[p].v}" after a complete expression. Did you forget an operator such as * between two values?`);
  if (!Number.isFinite(v)) throw new CalcError('The result is not a finite number (too large, or e.g. the square root of a negative number).');
  return v;
}
