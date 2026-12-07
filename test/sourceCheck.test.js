// Unit tests for the pre-upload source check (no IBM i needed). Run with: npm test
const path = require("path");
const sc = require(path.join(__dirname, "..", "out", "sourceCheck.js"));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) { failed++; console.log("FAIL", name, extra !== undefined ? JSON.stringify(extra) : ""); }
  else console.log("ok  ", name);
}
const layout37 = { dataLength: 80, ccsid: 37 };

// ASCII lines are measured locally; exact limit allowed
let plan = sc.planSourceCheck(["a".repeat(80), "b".repeat(81), "plain"], layout37);
check("ascii: 80 ok, 81 too long", plan.problems.length === 1 && plan.problems[0].line === 2 && plan.problems[0].bytes === 81);
check("ascii: nothing sent to IBM i", plan.remoteLines.length === 0 && sc.buildCheckStatements(plan, 37).length === 0);

// Non-ASCII lines go to the IBM i, with distinct characters
plan = sc.planSourceCheck(["x = 'café';", "// — and — again", "ok"], layout37);
check("non-ascii lines planned", plan.remoteLines.map((l) => l.line).join() === "1,2");
check("distinct chars", plan.chars.join("") === "é—", plan.chars);

// 65535: UTF-8 bytes, no IBM i
plan = sc.planSourceCheck(["é".repeat(41), "é".repeat(40)], { dataLength: 80, ccsid: 65535 });
check("65535 utf-8 length", plan.problems.length === 1 && plan.problems[0].bytes === 82 && plan.remoteLines.length === 0);

// UX literal (incl. surrogate pair)
check("UX literal", sc.toUxLiteral("A—") === "UX'00412014'");
check("UX surrogate pair", sc.toUxLiteral("😀") === "UX'D83DDE00'");

// Statement shape
plan = sc.planSourceCheck(["a — b"], layout37);
const stmts = sc.buildCheckStatements(plan, 5035);
check("one statement", stmts.length === 1);
check("statement has CCSID and values", /CCSID 5035/.test(stmts[0]) && /UX'00610020201400200062'/.test(stmts[0]) && /\(-1, CAST\(UX'2014'/.test(stmts[0]), stmts[0]);
check("no semicolons", !stmts[0].includes(";"));

// Batching: many long non-ASCII lines -> several statements, every line present
const many = Array.from({ length: 300 }, (_, i) => `line ${i} é ${"x".repeat(60)}`);
plan = sc.planSourceCheck(many, { dataLength: 100, ccsid: 37 });
const batches = sc.buildCheckStatements(plan, 37);
check("batched", batches.length > 1 && batches.every((s) => s.length < 40000), batches.length);
const keys = batches.join(" ").match(/\((-?\d+), CAST/g).length;
check("all rows in batches", keys === 300 + 1, keys);

// Interpreting rows
plan = sc.planSourceCheck(["a — b", "café", "zz"], layout37);
let problems = sc.applyCheckRows(plan, [
  { K: 1, B: 5, OK: 0 }, { K: 2, B: 4, OK: 1 },
  { K: -1, B: 1, OK: 0 }, /* — */ { K: -2, B: 1, OK: 1 }, /* é */
], layout37);
check("bad char named with suggestion", problems.length === 1 && problems[0].kind === "bad-char" && problems[0].char === "—" && problems[0].suggestion === "-" && problems[0].lines.join() === "1", problems);
check("describe bad char", /"—" \(U\+2014\) on line 1 can't be stored in CCSID 37.*use "-"/.test(sc.describeProblem(problems[0], 37)), sc.describeProblem(problems[0], 37));

// Too long on the IBM i (DBCS bytes incl. shift chars)
plan = sc.planSourceCheck(["日本語".repeat(10)], { dataLength: 80, ccsid: 5035 });
problems = sc.applyCheckRows(plan, [{ K: 1, B: 62, OK: 1 }, { K: -1, B: 4, OK: 1 }, { K: -2, B: 4, OK: 1 }, { K: -3, B: 4, OK: 1 }], { dataLength: 60, ccsid: 5035 });
check("dbcs too long from IBM i bytes", problems.length === 1 && problems[0].kind === "too-long" && problems[0].bytes === 62, problems);

// Line fails but no single char -> bad-line
plan = sc.planSourceCheck(["é"], layout37);
problems = sc.applyCheckRows(plan, [{ K: 1, B: 2, OK: 0 }, { K: -1, B: 1, OK: 1 }], layout37);
check("bad-line fallback", problems.length === 1 && problems[0].kind === "bad-line");

// String values from the driver are accepted
plan = sc.planSourceCheck(["—"], layout37);
problems = sc.applyCheckRows(plan, [{ K: "1", B: "1", OK: "0" }, { K: "-1", B: "1", OK: "0" }], layout37);
check("string row values", problems.length === 1 && problems[0].kind === "bad-char");

// Suggestions and whitespace display
check("suggest quotes", sc.suggestReplacement("“") === '"' && sc.suggestReplacement("’") === "'");
check("nbsp shown as code", /U\+00A0/.test(sc.describeProblem({ kind: "bad-char", char: " ", lines: [3], suggestion: " " }, 37)));
check("zero-width: remove it", /remove it/.test(sc.describeProblem({ kind: "bad-char", char: "​", lines: [3], suggestion: "" }, 37)));

console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
