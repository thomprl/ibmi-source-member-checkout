// Unit tests for upload text preparation and read-back comparison (no IBM i needed). Run with: npm test
const path = require("path");
const st = require(path.join(__dirname, "..", "out", "sourceText.js"));

let failed = 0;
function check(name, cond, extra) {
  if (!cond) { failed++; console.log("FAIL", name, extra !== undefined ? JSON.stringify(extra) : ""); }
  else console.log("ok  ", name);
}

// Trailing blank line is uploaded as a record
check("prepare keeps trailing blank line", st.prepareForUpload("A\nB\n\n", 4) === "A\nB\n");
check("prepare drops only the terminator", st.prepareForUpload("A\nB\n", 4) === "A\nB");

// Downloaded member → local file: only the last record's line ending goes
check("local text drops final CRLF", st.toLocalText("A\r\nB\r\n") === "A\r\nB");
check("local text keeps a trailing blank record", st.toLocalText("A\r\nB\r\n\r\n") === "A\r\nB\r\n\r\n");
check("local text LF", st.toLocalText("A\nB\n") === "A\nB");
check("local text without terminator unchanged", st.toLocalText("A\nB") === "A\nB");
check("local text empty", st.toLocalText("") === "");
// Round trip: the local text uploads as the same records
check("local text round trip", st.prepareForUpload(st.toLocalText("A\r\nB\r\n"), 4) === "A\nB");
check("local text round trip, trailing blank record", st.prepareForUpload(st.toLocalText("A\r\nB\r\n\r\n"), 4) === "A\nB\n");
// Rewriting after an upload keeps the local file's no-final-line-ending style
check("match style after upload, no terminator", st.matchLineEndingStyle("A\r\nB\r\n", st.toLocalText("A\r\nB\r\n")) === "A\r\nB");

// Read-back comparison counts trailing blank records
let cmp = st.compareUploaded("A\nB\n\n", "A\nB\n", 4);
check("missing trailing blank record detected", !cmp.matches && cmp.expectedLineCount === 3 && cmp.actualLineCount === 2, cmp);
cmp = st.compareUploaded("A\r\nB\r\n\r\n", "A   \nB\n\n", 4);
check("trailing blank record present matches", cmp.matches, cmp);
cmp = st.compareUploaded("A\nB", "A\nB\n", 4);
check("missing final terminator still matches", cmp.matches, cmp);
cmp = st.compareUploaded("", "", 4);
check("empty matches empty", cmp.matches, cmp);

// Rewriting the local file keeps trailing blank lines
check("match style keeps trailing blank (LF)", st.matchLineEndingStyle("A\nB\n\n", "A\tx\nB\n\n") === "A\nB\n\n");
check("match style keeps trailing blank (CRLF)", st.matchLineEndingStyle("A\nB\n\n", "A\r\nB\r\n\r\n") === "A\r\nB\r\n\r\n");
check("match style no terminator when local had none", st.matchLineEndingStyle("A\nB\n", "A\nB") === "A\nB");
check("match style empty stays empty", st.matchLineEndingStyle("", "A\n") === "");

// Three-way merge inputs: whitespace the IBM i can't keep is evened out
check("merge: tabs and trailing blanks evened out, CRLF kept", st.evenOutForMerge("\tA  \nB\n", 4, "X\r\n") === "    A\r\nB\r\n");
check("merge: LF from a CRLF source", st.evenOutForMerge("A\r\nB\r\n", 4, "X\n") === "A\nB\n");
check("merge: trailing blank record kept", st.evenOutForMerge("A\nB\n\n", 4, "X\n") === "A\nB\n\n");
check("merge: no terminator when the local copy has none", st.evenOutForMerge("A\nB\n", 4, "X") === "A\nB");
check("merge: empty stays empty", st.evenOutForMerge("", 4, "X\n") === "");

if (failed) { console.log(`${failed} failure(s)`); process.exit(1); }
console.log("all sourceText tests passed");
