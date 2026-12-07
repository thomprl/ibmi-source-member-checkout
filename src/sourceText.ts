/**
 * Plain text helpers for preparing source for upload and checking what landed
 * on the IBM i. No VS Code dependencies, so they're easy to test on their own.
 */

/** Strips a byte-order mark and turns CRLF / CR line endings into LF. */
export function normalizeLineEndings(content: string): string {
  return content.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/**
 * The local file text for a downloaded member. The download ends every record
 * with a line ending, including the last, so VS Code would show an extra empty
 * line that isn't a record. Code for IBM i's member editor shows the records
 * joined with no final line ending; the local file is written the same way, so
 * both show the same lines.
 *
 * Except when the last record is blank: the upload treats a final line ending
 * as the end of the last record (prepareForUpload), so the line ending stays
 * and the blank record survives the round trip.
 */
export function toLocalText(downloaded: string): string {
  const stripped = downloaded.replace(/(\r\n|\n|\r)$/, "");
  return /(\r\n|\n|\r)$/.test(stripped) ? downloaded : stripped;
}

/** Replaces tabs with spaces up to the next tab stop. */
export function expandTabs(line: string, tabSize: number): string {
  if (!line.includes("\t")) {
    return line;
  }
  const size = tabSize > 0 ? tabSize : 4;
  let out = "";
  for (const ch of line) {
    if (ch === "\t") {
      out += " ".repeat(size - (out.length % size));
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Turns local file content into the text sent to the IBM i, where each
 * "\n"-separated line becomes one source record:
 * - BOM removed, line endings LF
 * - the final line terminator removed, so it doesn't add an empty record
 * - tabs expanded and trailing blanks removed, as a source record stores them
 *
 * Line order, line count and the text of each line are otherwise unchanged.
 */
export function prepareForUpload(content: string, tabSize: number): string {
  const text = normalizeLineEndings(content).replace(/\n$/, "");
  if (text === "") {
    return "";
  }
  return text
    .split("\n")
    .map((line) => expandTabs(line, tabSize).trimEnd())
    .join("\n");
}

/**
 * Lines as they'd be stored in a source member, for comparing local and
 * remote text. Ignores only differences the IBM i can't keep anyway: line
 * endings, BOM, tabs vs spaces, trailing blanks on a line and whether the
 * last line has a terminator. Blank lines at the end count: each one is a
 * record in the member.
 */
export function comparableLines(content: string, tabSize: number): string[] {
  const text = normalizeLineEndings(content).replace(/\n$/, "");
  if (text === "") {
    return [];
  }
  return text.split("\n").map((line) => expandTabs(line, tabSize).trimEnd());
}

export interface UploadComparison {
  matches: boolean;
  /** 1-based line numbers cut short on the IBM i (the remote line is the start of the local one). */
  truncatedLines: number[];
  /** 1-based line numbers that differ in some other way. */
  changedLines: number[];
  expectedLineCount: number;
  actualLineCount: number;
}

/** Compares the text that was uploaded with what the IBM i now holds. */
export function compareUploaded(
  expected: string,
  actual: string,
  tabSize: number
): UploadComparison {
  const want = comparableLines(expected, tabSize);
  const got = comparableLines(actual, tabSize);
  const truncatedLines: number[] = [];
  const changedLines: number[] = [];

  const common = Math.min(want.length, got.length);
  for (let i = 0; i < common; i++) {
    if (want[i] === got[i]) {
      continue;
    }
    if (got[i].length < want[i].length && want[i].startsWith(got[i])) {
      truncatedLines.push(i + 1);
    } else {
      changedLines.push(i + 1);
    }
  }

  return {
    matches:
      truncatedLines.length === 0 && changedLines.length === 0 && want.length === got.length,
    truncatedLines,
    changedLines,
    expectedLineCount: want.length,
    actualLineCount: got.length,
  };
}

/** A short, readable description of why an upload comparison failed. */
export function describeComparison(result: UploadComparison): string {
  const parts: string[] = [];
  if (result.truncatedLines.length > 0) {
    parts.push(`${result.truncatedLines.length} line(s) cut off (${listLines(result.truncatedLines)})`);
  }
  if (result.changedLines.length > 0) {
    parts.push(`${result.changedLines.length} line(s) differ (${listLines(result.changedLines)})`);
  }
  if (result.expectedLineCount !== result.actualLineCount) {
    parts.push(
      `the IBM i has ${result.actualLineCount} line(s) where ${result.expectedLineCount} were expected`
    );
  }
  return parts.join("; ");
}

function listLines(lines: number[]): string {
  const shown = lines.slice(0, 10).join(", ");
  return lines.length > 10 ? `${shown}, …` : shown;
}

/**
 * Gives text the line ending style (CRLF or LF) and final line terminator of
 * an existing file's content, so writing it back doesn't churn the file.
 * Blank lines at the end of text are kept (they're records in the member);
 * only its own final line terminator is replaced.
 */
export function matchLineEndingStyle(text: string, like: string): string {
  const crlf = /\r\n/.test(like);
  const normalized = normalizeLineEndings(text);
  let out = normalized.replace(/\n$/, "");
  if (crlf) {
    out = out.replace(/\n/g, "\r\n");
  }
  if (normalized !== "" && /\r?\n$/.test(like)) {
    out += crlf ? "\r\n" : "\n";
  }
  return out;
}

/**
 * Text as a source member would store it (tabs expanded, trailing blanks
 * trimmed) in the line ending style of `like`. Used for the three-way merge
 * inputs, so whitespace the IBM i can't keep doesn't show up as a change.
 */
export function evenOutForMerge(text: string, tabSize: number, like: string): string {
  const prepared = prepareForUpload(text, tabSize);
  // prepareForUpload drops the final terminator; matchLineEndingStyle expects one
  return prepared === "" ? "" : matchLineEndingStyle(prepared + "\n", like);
}
