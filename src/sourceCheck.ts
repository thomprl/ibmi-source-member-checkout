/**
 * Pre-upload source check: lines too long for the source file, and characters
 * the source file's CCSID can't store. No VS Code dependencies, so it can be
 * tested on its own.
 *
 * Approach (plans/improvements.md section 3.8): the IBM i does the measuring.
 * - Pure-ASCII lines take 1 byte per character in every EBCDIC CCSID, so
 *   they're measured here with no round trip.
 * - Lines with any non-ASCII character are sent to the IBM i in one SQL
 *   statement per member (batched if large). Db2 converts each line to the
 *   source file's CCSID and returns its byte length there, including the
 *   shift-out/shift-in bytes of double-byte runs, and whether it converts
 *   back unchanged. A change means a character was replaced by a substitute.
 *   Each distinct non-ASCII character is checked the same way, so a problem
 *   can name the character.
 * - CCSID 65535 isn't converted: lines are measured in UTF-8 bytes and
 *   characters aren't checked.
 *
 * Text is sent as UX'…' (UTF-16 hex) constants, so the statement itself
 * never goes through a character conversion and needs no escaping.
 */

/** The SRCDTA column of a source physical file. */
export interface SourceLayout {
  /** Bytes available for source text in each record. */
  dataLength: number;
  ccsid: number;
}

export type SourceProblem =
  | { kind: "too-long"; line: number; bytes: number; limit: number }
  | { kind: "bad-char"; char: string; lines: number[]; suggestion?: string }
  /** The line doesn't survive conversion, but no single character was singled out. */
  | { kind: "bad-line"; line: number };

export interface CheckPlan {
  /** Problems found without the IBM i. */
  problems: SourceProblem[];
  /** Lines (1-based) that need measuring on the IBM i. */
  remoteLines: { line: number; text: string }[];
  /** Distinct non-ASCII characters in those lines, to check one by one. */
  chars: string[];
}

/** Longest line, in UTF-16 code units, sent to the IBM i; longer ones are too long anyway. */
const MAX_REMOTE_LINE = 16000;
/** Rough size limit for one statement, in characters. */
const MAX_STATEMENT = 30000;
export const NO_CONVERSION_CCSID = 65535;

export function isAscii(text: string): boolean {
  return /^[\x00-\x7F]*$/.test(text);
}

export function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Splits the check into what can be decided here and what the IBM i must
 * measure. lines are the records as they'll be uploaded (tabs expanded,
 * trailing blanks removed).
 */
export function planSourceCheck(lines: string[], layout: SourceLayout): CheckPlan {
  const plan: CheckPlan = { problems: [], remoteLines: [], chars: [] };
  const seen = new Set<string>();
  const limit = layout.dataLength;

  lines.forEach((text, i) => {
    const line = i + 1;
    if (isAscii(text)) {
      if (text.length > limit) {
        plan.problems.push({ kind: "too-long", line, bytes: text.length, limit });
      }
      return;
    }
    if (layout.ccsid === NO_CONVERSION_CCSID) {
      const bytes = utf8Length(text);
      if (bytes > limit) {
        plan.problems.push({ kind: "too-long", line, bytes, limit });
      }
      return;
    }
    const codePoints = Array.from(text);
    if (text.length > MAX_REMOTE_LINE) {
      // Every character takes at least one byte, so this is certainly too long
      plan.problems.push({ kind: "too-long", line, bytes: codePoints.length, limit });
      return;
    }
    plan.remoteLines.push({ line, text });
    for (const ch of codePoints) {
      if (ch.charCodeAt(0) > 0x7f && !seen.has(ch)) {
        seen.add(ch);
        plan.chars.push(ch);
      }
    }
  });

  return plan;
}

/** The text as a UTF-16 (CCSID 1200) hex constant, e.g. UX'00410042'. */
export function toUxLiteral(text: string): string {
  let hex = "";
  for (let i = 0; i < text.length; i++) {
    hex += text.charCodeAt(i).toString(16).toUpperCase().padStart(4, "0");
  }
  return `UX'${hex}'`;
}

/**
 * SQL statements measuring the plan's lines and characters in the given CCSID.
 * Each row has K (line number, or -1-n for chars[n]), B (bytes in the CCSID)
 * and OK (1 if the text converts back unchanged).
 */
export function buildCheckStatements(plan: CheckPlan, ccsid: number): string[] {
  const rows: { key: number; text: string }[] = [
    ...plan.remoteLines.map((l) => ({ key: l.line, text: l.text })),
    ...plan.chars.map((ch, i) => ({ key: -1 - i, text: ch })),
  ];
  const statements: string[] = [];
  let batch: typeof rows = [];
  let size = 0;

  const flush = () => {
    if (batch.length === 0) {
      return;
    }
    const units = Math.max(1, ...batch.map((r) => r.text.length));
    const bytes = Math.min(32000, units * 4 + 2);
    const values = batch
      .map((r) => `(${r.key}, CAST(${toUxLiteral(r.text)} AS VARGRAPHIC(${units}) CCSID 1200))`)
      .join(", ");
    const converted = `CAST(T AS VARCHAR(${bytes}) CCSID ${ccsid})`;
    statements.push(
      `SELECT K, LENGTH(${converted}) AS B, ` +
        `CASE WHEN CAST(${converted} AS VARGRAPHIC(${units}) CCSID 1200) = T THEN 1 ELSE 0 END AS OK ` +
        `FROM (VALUES ${values}) AS X (K, T)`
    );
    batch = [];
    size = 0;
  };

  for (const row of rows) {
    const rowSize = row.text.length * 4 + 60;
    if (size + rowSize > MAX_STATEMENT) {
      flush();
    }
    batch.push(row);
    size += rowSize;
  }
  flush();
  return statements;
}

/** Turns the rows returned by buildCheckStatements into problems, added to the plan's own. */
export function applyCheckRows(
  plan: CheckPlan,
  rows: Record<string, unknown>[],
  layout: SourceLayout
): SourceProblem[] {
  const problems = [...plan.problems];
  const badChars = new Set<string>();
  const badLines: number[] = [];

  for (const row of rows) {
    const key = Number(row.K ?? row.k);
    const bytes = Number(row.B ?? row.b);
    const ok = Number(row.OK ?? row.ok) === 1;
    if (!Number.isFinite(key)) {
      continue;
    }
    if (key < 0) {
      const ch = plan.chars[-1 - key];
      if (ch !== undefined && !ok) {
        badChars.add(ch);
      }
      continue;
    }
    if (Number.isFinite(bytes) && bytes > layout.dataLength) {
      problems.push({ kind: "too-long", line: key, bytes, limit: layout.dataLength });
    }
    if (!ok) {
      badLines.push(key);
    }
  }

  for (const ch of plan.chars.filter((c) => badChars.has(c))) {
    const lines = plan.remoteLines.filter((l) => l.text.includes(ch)).map((l) => l.line);
    problems.push({ kind: "bad-char", char: ch, lines, suggestion: suggestReplacement(ch) });
  }
  for (const line of badLines) {
    const text = plan.remoteLines.find((l) => l.line === line)?.text ?? "";
    if (!Array.from(text).some((ch) => badChars.has(ch))) {
      problems.push({ kind: "bad-line", line });
    }
  }

  return problems.sort((a, b) => firstLine(a) - firstLine(b));
}

function firstLine(p: SourceProblem): number {
  return p.kind === "bad-char" ? p.lines[0] ?? 0 : p.line;
}

/** Plain-text stand-ins for typographic characters that editors and AI tools like to insert. */
const REPLACEMENTS: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
  "–": "-", "—": "-", "‒": "-", "―": "-", "−": "-", "‐": "-", "‑": "-",
  "…": "...",
  " ": " ", " ": " ", " ": " ", " ": " ", " ": " ",
  "​": "", "‌": "", "‍": "", "﻿": "",
  "•": "*", "·": "*",
  "→": "->", "←": "<-", "⇒": "=>",
  "≤": "<=", "≥": ">=", "≠": "<>",
  "×": "x",
  "™": "(TM)", "©": "(C)", "®": "(R)",
};

export function suggestReplacement(ch: string): string | undefined {
  return REPLACEMENTS[ch];
}

/** U+2014 style code for a character. */
export function codePointLabel(ch: string): string {
  return `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}`;
}

/** One line of text describing a problem, for the upload confirmation. */
export function describeProblem(p: SourceProblem, ccsid: number): string {
  switch (p.kind) {
    case "too-long":
      return `line ${p.line} is ${p.bytes} bytes; the source file allows ${p.limit}, so it will be cut off`;
    case "bad-char": {
      const quote = (s: string) => (s.includes('"') ? `'${s}'` : `"${s}"`);
      const shown = /\s/.test(p.char) || p.suggestion === "" ? codePointLabel(p.char) : `${quote(p.char)} (${codePointLabel(p.char)})`;
      const where = p.lines.length === 1 ? `line ${p.lines[0]}` : `lines ${listLines(p.lines)}`;
      const fix =
        p.suggestion === undefined ? "" : p.suggestion === "" ? "; remove it" : `; use ${quote(p.suggestion)} instead`;
      return `${shown} on ${where} can't be stored in CCSID ${ccsid} and would be replaced${fix}`;
    }
    case "bad-line":
      return `line ${p.line} has characters that can't be stored in CCSID ${ccsid} and would be replaced`;
  }
}

function listLines(lines: number[]): string {
  const shown = lines.slice(0, 5).join(", ");
  return lines.length > 5 ? `${shown} and ${lines.length - 5} more` : shown;
}
