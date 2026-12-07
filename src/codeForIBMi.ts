import * as vscode from "vscode";

export interface IBMiConnection {
  currentHost: string;
  /** Connection settings. Optional so older Code for IBM i versions still type-check. */
  getConfig?(): { enableSourceDates?: boolean; readOnlyMode?: boolean } | undefined;
  /** Code for IBM i needs the SQL runner for source dates; it turns them off without it. */
  sqlRunnerAvailable?(): boolean;
  /** Code for IBM i 2.x+; an array is run statement by statement, without splitting on ";". */
  runSQL?(statements: string | string[]): Promise<Record<string, unknown>[]>;
  runCommand(command: {
    command: string;
    environment?: "ile" | "qsh" | "pase";
  }): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export interface IBMiMember {
  library: string;
  file: string;
  name: string;
  extension: string;
  text?: string;
}

export interface IBMiContent {
  downloadMemberContent(
    library: string,
    sourceFile: string,
    member: string
  ): Promise<string>;
  uploadMemberContent(
    library: string,
    sourceFile: string,
    member: string,
    content: string
  ): Promise<boolean>;
  checkObject(object: {
    library: string;
    name: string;
    type: string;
    member?: string;
  }): Promise<boolean>;
  getMemberList(filter: {
    library: string;
    sourceFile: string;
    members?: string;
  }): Promise<IBMiMember[]>;
  runSQL(statement: string): Promise<Record<string, unknown>[]>;
}

export interface IBMiInstance {
  getConnection(): IBMiConnection | undefined;
  getContent(): IBMiContent | undefined;
  onEvent(
    event: "connected" | "disconnected",
    callback: () => void
  ): vscode.Disposable;
}

export interface CodeForIBMiExports {
  instance: IBMiInstance;
}

let cachedExports: CodeForIBMiExports | undefined;

export function getCodeForIBMi(): CodeForIBMiExports | undefined {
  if (cachedExports) {
    return cachedExports;
  }

  const ext = vscode.extensions.getExtension<CodeForIBMiExports>(
    "halcyontechltd.code-for-ibmi"
  );
  if (!ext) {
    return undefined;
  }

  if (!ext.isActive) {
    return undefined;
  }

  cachedExports = ext.exports;
  return cachedExports;
}

export function getInstance(): IBMiInstance | undefined {
  return getCodeForIBMi()?.instance;
}

export function getConnection(): IBMiConnection | undefined {
  return getInstance()?.getConnection();
}

export function getContent(): IBMiContent | undefined {
  return getInstance()?.getContent();
}

export function getSystemName(): string | undefined {
  return getConnection()?.currentHost;
}

/** Downloads of members that go through Code for IBM i's shared QTEMP copy, one at a time. */
let sharedTempDownloads: Promise<unknown> = Promise.resolve();

/**
 * Whether Code for IBM i downloads this member through its shared
 * QTEMP/QTEMPSRC work file: on systems whose CCSID has "variant" characters,
 * for names containing them (often $ # @). Two of those at once on the same
 * SQL job would overwrite each other's copy, so they mustn't run in parallel.
 */
function usesSharedTempCopy(library: string, sourceFile: string, member: string): boolean {
  const connection = getConnection() as
    | (IBMiConnection & { dangerousVariants?: boolean; variantChars?: { local?: string } })
    | undefined;
  const path = `${library}/${sourceFile}/${member}`;
  if (connection?.dangerousVariants === false) {
    return false;
  }
  const local = connection?.variantChars?.local;
  if (connection?.dangerousVariants === true && local) {
    return [...local].some((ch) => path.includes(ch));
  }
  // Can't tell: be careful with the usual variant characters
  return /[$#@]/.test(path);
}

export async function downloadMemberContent(
  library: string,
  sourceFile: string,
  member: string
): Promise<string> {
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  if (!usesSharedTempCopy(library, sourceFile, member)) {
    return content.downloadMemberContent(library, sourceFile, member);
  }
  const run = sharedTempDownloads.then(() =>
    content.downloadMemberContent(library, sourceFile, member)
  );
  sharedTempDownloads = run.catch(() => undefined);
  return run;
}

export async function uploadMemberContent(
  library: string,
  sourceFile: string,
  member: string,
  fileContent: string
): Promise<boolean> {
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  return content.uploadMemberContent(library, sourceFile, member, fileContent);
}

/** The Code for IBM i `member:` URI for a source member, opened for editing. */
export function memberUri(
  library: string,
  sourceFile: string,
  member: string,
  extension: string
): vscode.Uri {
  return vscode.Uri.from({
    scheme: "member",
    path: `/${library}/${sourceFile}/${member}.${extension.toUpperCase()}`,
    query: "readonly=false",
  });
}

/**
 * True when saving through Code for IBM i keeps source dates: the connection
 * has Enable Source Dates turned on and the IBM i has the SQL runner it needs.
 */
export function sourceDatesSupported(): boolean {
  const connection = getConnection();
  if (!connection || typeof connection.getConfig !== "function") {
    return false;
  }
  if (connection.getConfig()?.enableSourceDates !== true) {
    return false;
  }
  return typeof connection.sqlRunnerAvailable === "function"
    ? connection.sqlRunnerAvailable()
    : true;
}

/**
 * Saves content to a member through Code for IBM i's `member:` file system,
 * the same way its editor saves: unchanged lines keep their source dates,
 * changed and new lines get today's date.
 *
 * Code for IBM i works out the dates by comparing against a copy of the member
 * it keeps from the last time the member was read through this URI. That copy
 * can be out of date (an earlier read, an open editor), so the member is read
 * again first to bring it up to date.
 *
 * Content should use "\n" line endings with no trailing line terminator, since
 * every "\n"-separated line becomes a record.
 */
export async function uploadMemberContentWithDates(
  library: string,
  sourceFile: string,
  member: string,
  extension: string,
  fileContent: string
): Promise<void> {
  if (!getContent()) {
    throw new Error("Not connected to IBM i");
  }
  const uri = memberUri(library, sourceFile, member, extension);
  await vscode.workspace.fs.readFile(uri);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(fileContent, "utf8"));
}

export async function listSourceFileMembers(
  library: string,
  sourceFile: string
): Promise<IBMiMember[]> {
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  return content.getMemberList({ library, sourceFile });
}


export async function memberExists(
  library: string,
  sourceFile: string,
  member: string
): Promise<boolean> {
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  return content.checkObject({
    library,
    name: sourceFile,
    type: "*FILE",
    member,
  });
}

export async function sourceFileExists(
  library: string,
  sourceFile: string
): Promise<boolean> {
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  return content.checkObject({ library, name: sourceFile, type: "*FILE" });
}

/** Looks up a member's text. Returns undefined if it can't be determined. */
export async function getMemberText(
  library: string,
  sourceFile: string,
  member: string
): Promise<string | undefined> {
  const content = getContent();
  if (!content) {
    return undefined;
  }
  try {
    const members = await content.getMemberList({ library, sourceFile, members: member });
    const match = members.find((m) => m.name.toUpperCase() === member.toUpperCase());
    return match ? (match.text ?? "").trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates an empty source member. The source type comes from the file
 * extension; "mbr" (no real type) leaves it unset.
 */
export async function createMember(
  library: string,
  sourceFile: string,
  member: string,
  extension: string
): Promise<void> {
  const connection = getConnection();
  if (!connection) {
    throw new Error("Not connected to IBM i");
  }
  const srcType =
    extension && extension.toLowerCase() !== "mbr"
      ? extension.toUpperCase().substring(0, 10)
      : "*NONE";
  const command = `ADDPFM FILE(${library}/${sourceFile}) MBR(${member}) SRCTYPE(${srcType})`;
  const result = await connection.runCommand({ command, environment: "ile" });
  if (result.code !== 0) {
    const message = (result.stderr || result.stdout || "").trim();
    throw new Error(`${command} failed${message ? `: ${message}` : ""}`);
  }
}

/**
 * Runs one SQL query and returns its rows. Passed as a one-item array, so
 * Code for IBM i doesn't split the statement on semicolons.
 */
export async function runQuery(statement: string): Promise<Record<string, unknown>[]> {
  const connection = getConnection();
  if (connection && typeof connection.runSQL === "function") {
    return connection.runSQL([statement]);
  }
  const content = getContent();
  if (!content) {
    throw new Error("Not connected to IBM i");
  }
  return content.runSQL(statement);
}

/**
 * The source text column (SRCDTA) of a source file: how many bytes each
 * record holds for source text, and its CCSID. Read from the column itself
 * rather than worked out from the record length.
 */
export async function getSourceLayout(
  library: string,
  sourceFile: string
): Promise<{ dataLength: number; ccsid: number }> {
  const quote = (value: string) => `'${value.toUpperCase().replace(/'/g, "''")}'`;
  const rows = await runQuery(
    `SELECT LENGTH, CCSID FROM QSYS2.SYSCOLUMNS WHERE SYSTEM_TABLE_SCHEMA = ${quote(library)} AND SYSTEM_TABLE_NAME = ${quote(sourceFile)} AND SYSTEM_COLUMN_NAME = 'SRCDTA'`
  );
  if (rows.length === 0) {
    throw new Error(`${library}/${sourceFile} wasn't found, or isn't a source file`);
  }
  const dataLength = Number(rows[0].LENGTH);
  const ccsid = Number(rows[0].CCSID);
  if (!(dataLength > 0)) {
    throw new Error(`couldn't read the record length of ${library}/${sourceFile}`);
  }
  if (!(ccsid > 0)) {
    throw new Error(`couldn't read the CCSID of ${library}/${sourceFile}`);
  }
  return { dataLength, ccsid };
}
