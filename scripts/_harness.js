// scripts/_harness.js
let pass = 0, fail = 0;
function ok(name, cond, extra) { cond ? pass += 1 : fail += 1; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`); }
function eq(name, got, exp) { ok(name, JSON.stringify(got) === JSON.stringify(exp), `got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`); }
function approx(name, got, exp, eps) { ok(name, Math.abs(got - exp) <= (eps == null ? 1e-6 : eps), `got=${got} exp=${exp}`); }
function summary() { console.log(`\n${pass} passed, ${fail} failed`); if (fail) process.exitCode = 1; return fail; }
module.exports = { ok, eq, approx, summary };
