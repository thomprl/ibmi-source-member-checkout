import * as vscode from "vscode";
import { CheckoutService, RemoteChangedChoice } from "./checkoutService";
import {
  CheckedOutMember,
  buildLocalFileName,
  formatMemberName,
  formatMemberPath,
  isSamePath,
} from "./types";
import { downloadMemberContent, memberUri } from "./codeForIBMi";
import { evenOutForMerge, matchLineEndingStyle } from "./sourceText";
import { SourceLayout, describeProblem } from "./sourceCheck";

/** URI scheme of the merge result documents. Saving one is the upload. */
const RESULT_SCHEME = "ibmi-merge";

/** The ibmi-checkout.threeWayMerge setting (off by default). */
export function threeWayMergeEnabled(): boolean {
  return vscode.workspace.getConfiguration("ibmi-checkout").get<boolean>("threeWayMerge", false) === true;
}

/** A three-way merge open in the merge editor. */
interface MergeSession {
  /** Unique per merge: names the snapshot folder and the result document's folder. */
  key: string;
  entry: CheckedOutMember;
  /** Folder holding the original / IBM i / local snapshots shown as the merge inputs. */
  dir: vscode.Uri;
  /** The merge result, an ibmi-merge: document. */
  resultUri: vscode.Uri;
  /** What the result document holds: the starting text, then each saved version. */
  result: Uint8Array;
  ctime: number;
  mtime: number;
  /** The IBM i source the merge started from. A save fails if the IBM i has changed since. */
  remoteContent: string;
  remoteHash: string;
  /** Hash of the local file (or its open editor) when the merge started or was last saved. */
  localFileHash: string;
  /** Arguments for the merge editor, to bring it back if Merge Back is run again. */
  editorArgs: unknown;
  statusMessage?: vscode.Disposable;
  saving: boolean;
  /** Merge Again took over: this one is being closed. */
  replaced: boolean;
}

/**
 * Merge Back to IBM i.
 *
 * Setting off (default): the two-way diff, local on the left and the live
 * IBM i member on the right.
 *
 * Setting on, when the IBM i member changed since the stored original (BASE):
 * VS Code's merge editor, with the IBM i now and the local copy as inputs. The
 * result starts as the local copy and nothing is merged automatically: the user
 * ticks the IBM i changes they want. The result is a virtual document, and
 * saving it is the upload: the IBM i member first (source check, conflict
 * check, source dates, read-back), then the local file. A failed save leaves
 * both untouched, and closing without saving changes nothing.
 */
export class MergeHandler implements vscode.Disposable {
  private readonly sessions = new Map<string, MergeSession>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly mergesRoot: vscode.Uri;
  /** Members still to merge after a multi-member upload (Merge Next). */
  private queue: CheckedOutMember[] = [];

  constructor(
    private readonly service: CheckoutService,
    private readonly log: vscode.OutputChannel,
    storageUri: vscode.Uri
  ) {
    this.mergesRoot = vscode.Uri.joinPath(storageUri, "merges");
    this.disposables.push(
      vscode.workspace.registerFileSystemProvider(RESULT_SCHEME, new MergeResultFileSystem(this), {
        isCaseSensitive: true,
      }),
      vscode.window.tabGroups.onDidChangeTabs((e) => {
        for (const tab of e.closed) {
          const result = mergeResultOf(tab);
          if (result?.scheme === RESULT_SCHEME) {
            void this.onMergeEditorClosed(result);
          }
        }
      })
    );
  }

  /** Removes merge snapshots left from an earlier session. */
  async initialize(): Promise<void> {
    try {
      await vscode.workspace.fs.delete(this.mergesRoot, { recursive: true, useTrash: false });
    } catch {
      // nothing left over
    }
  }

  /**
   * Merge Back. Returns true when a merge editor was opened (or brought back),
   * false when a two-way diff or a message was shown instead.
   */
  async mergeBack(entry: CheckedOutMember): Promise<boolean> {
    if (!threeWayMergeEnabled()) {
      await this.openTwoWayDiff(entry);
      return false;
    }
    return this.threeWayMergeBack(entry);
  }

  /** Merges members one at a time: the next starts when the previous merge editor closes. */
  async mergeEach(entries: CheckedOutMember[]): Promise<void> {
    this.queue = [...entries];
    await this.mergeNext();
  }

  /** The two-way diff: local on the left, the live IBM i member (editable) on the right. */
  async openTwoWayDiff(entry: CheckedOutMember): Promise<void> {
    await vscode.commands.executeCommand(
      "vscode.diff",
      vscode.Uri.file(entry.localPath),
      memberUri(entry.library, entry.sourceFile, entry.memberName, entry.extension),
      `${formatMemberName(entry)} — Local ↔ Remote`
    );
  }

  private async mergeNext(): Promise<void> {
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      try {
        if (await this.mergeBack(entry)) {
          return; // the next is offered when this merge editor closes
        }
      } catch (err: any) {
        vscode.window.showErrorMessage(`Merge of ${formatMemberPath(entry)} failed: ${err.message ?? err}`);
      }
    }
  }

  private async threeWayMergeBack(entry: CheckedOutMember): Promise<boolean> {
    const memberPath = formatMemberPath(entry);
    const name = formatMemberName(entry);
    const localUri = vscode.Uri.file(entry.localPath);

    // A merge already open for this member: bring it back
    const open = [...this.sessions.values()].find((s) => s.entry.id === entry.id && !s.replaced);
    if (open) {
      await vscode.commands.executeCommand("_open.mergeEditor", open.editorArgs);
      return true;
    }

    // Nothing on the IBM i to merge with
    if (this.service.needsRemoteCreate(entry)) {
      await this.openTwoWayDiff(entry);
      return false;
    }

    const { base, local, remote } = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `IBM i: ${name}` },
      async (progress) => {
        progress.report({ message: "Reading the IBM i copy…" });
        const remote = await downloadMemberContent(entry.library, entry.sourceFile, entry.memberName);
        const local = await readLocal(localUri);
        const base = await this.service.getBaseline(entry);
        return { base, local, remote };
      }
    );
    if (local === undefined) {
      throw new Error(`the local file ${entry.localPath} couldn't be read`);
    }

    const hash = (text: string) => this.service.hashContent(text, localUri);
    const localHash = hash(local);
    const remoteHash = hash(remote);

    // Differing only in blank lines at the end (equal hashes) counts as the
    // same, as in the status check: nothing there to merge
    if (this.service.sameRecords(local, remote, localUri) || localHash === remoteHash) {
      // An open editor with unsaved edits may match while the file on disk doesn't
      if (!isDirty(localUri)) {
        await this.service.markInSync(entry, remote);
      }
      this.log.appendLine(`[merge] ${memberPath}  local and IBM i copies are identical; two-way diff`);
      await this.openTwoWayDiff(entry);
      vscode.window.setStatusBarMessage(`$(check) ${name}: local and IBM i are the same. Nothing to merge.`, 8000);
      return false;
    }

    const remoteUnchanged =
      remoteHash === entry.remoteHashAtCheckout || (base !== undefined && hash(base) === remoteHash);
    if (remoteUnchanged) {
      if (base === undefined) {
        // Older checkout: the IBM i still matches it, so it's a trustworthy original
        await this.service.saveBaseline(entry, remote);
      }
      this.log.appendLine(`[merge] ${memberPath}  IBM i unchanged since the original; two-way diff`);
      await this.openTwoWayDiff(entry);
      vscode.window.setStatusBarMessage(`${name}: IBM i unchanged — ready to upload`, 10000);
      return false;
    }

    if (base === undefined) {
      this.log.appendLine(`[merge] ${memberPath}  no stored original source; two-way diff`);
      await this.openTwoWayDiff(entry);
      vscode.window.setStatusBarMessage(
        `${name}: no original copy is stored for this checkout, so a two-way diff is shown. Re-checkout or upload to store one.`,
        15000
      );
      return false;
    }

    this.log.appendLine(
      `[merge] ${memberPath}  IBM i changed since the original; local ${localHash === hash(base) ? "unchanged" : "changed"}`
    );
    return this.openMerge(entry, base, local, remote, "Local (yours)", localHash);
  }

  /**
   * Opens the merge editor. localSide is the text shown as "yours" and the
   * result's starting text; localFileHash is the local file's hash now, to
   * notice edits made to it during the merge.
   */
  private async openMerge(
    entry: CheckedOutMember,
    base: string,
    localSide: string,
    remote: string,
    localTitle: string,
    localFileHash: string
  ): Promise<boolean> {
    const memberPath = formatMemberPath(entry);
    const name = formatMemberName(entry);
    const localUri = vscode.Uri.file(entry.localPath);
    const tabSize = this.service.tabSizeFor(localUri);

    // Whitespace a source member can't keep (tabs, trailing blanks, line
    // endings) is evened out, so it doesn't show up as a change
    const even = (text: string) => evenOutForMerge(text, tabSize, localSide);
    const localEven = even(localSide);

    const key = `${entry.id.replace(/[^A-Za-z0-9._-]/g, "_")}-${Date.now()}`;
    const dir = vscode.Uri.joinPath(this.mergesRoot, key);
    const fileName = buildLocalFileName(entry);
    const baseUri = vscode.Uri.joinPath(dir, "original", fileName);
    const remoteUri = vscode.Uri.joinPath(dir, "ibmi", fileName);
    const localSnapshotUri = vscode.Uri.joinPath(dir, "local", fileName);
    const write = (uri: vscode.Uri, text: string) => vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf-8"));
    await write(baseUri, even(base));
    await write(remoteUri, even(remote));
    await write(localSnapshotUri, localEven);

    const resultUri = vscode.Uri.from({ scheme: RESULT_SCHEME, path: `/${key}/${fileName}` });
    const editorArgs = {
      base: baseUri,
      input1: { uri: remoteUri, title: "IBM i (now)", description: memberPath },
      input2: { uri: localSnapshotUri, title: localTitle, description: "original = last checkout or upload" },
      output: resultUri,
    };
    const now = Date.now();
    const session: MergeSession = {
      key,
      entry,
      dir,
      resultUri,
      result: Buffer.from(localEven, "utf-8"),
      ctime: now,
      mtime: now,
      remoteContent: remote,
      remoteHash: this.service.hashContent(remote, localUri),
      localFileHash,
      editorArgs,
      saving: false,
      replaced: false,
    };
    this.sessions.set(key, session);

    try {
      // Internal VS Code command, the one the built-in Git extension uses.
      // Kept to this one call, with the two-way diff as the fallback.
      await vscode.commands.executeCommand("_open.mergeEditor", editorArgs);
    } catch (err: any) {
      this.log.appendLine(`[merge] ${memberPath}  merge editor unavailable (${err.message ?? err}); two-way diff`);
      await this.endSession(session);
      await this.openTwoWayDiff(entry);
      vscode.window.setStatusBarMessage(`${name}: the merge editor couldn't open, so a two-way diff is shown`, 15000);
      return false;
    }

    session.statusMessage = vscode.window.setStatusBarMessage(
      `$(git-merge) Merging ${name}: tick the IBM i changes you want, then save to update the local file and the IBM i. Close without saving to cancel.`
    );
    this.log.appendLine(`[merge] ${memberPath}  merge editor open`);
    return true;
  }

  // ---- The result document ----

  findSession(uri: vscode.Uri): MergeSession | undefined {
    const key = uri.path.split("/")[1];
    const session = key ? this.sessions.get(key) : undefined;
    return session && session.resultUri.path === uri.path ? session : undefined;
  }

  isSessionFolder(uri: vscode.Uri): boolean {
    const parts = uri.path.split("/").filter(Boolean);
    return parts.length === 0 || (parts.length === 1 && this.sessions.has(parts[0]));
  }

  /** Saving the result document: the upload. Throwing makes VS Code report the save as failed. */
  async saveResult(session: MergeSession, content: Uint8Array): Promise<void> {
    if (session.replaced) {
      throw new Error("This merge was replaced by a newer one. Close it without saving.");
    }
    if (session.saving) {
      throw new Error("This merge is already being saved.");
    }
    session.saving = true;
    try {
      await this.saveBothSides(session, Buffer.from(content).toString("utf-8"));
      session.result = content;
      session.mtime = Math.max(Date.now(), session.mtime + 1);
    } finally {
      session.saving = false;
    }
  }

  private async saveBothSides(session: MergeSession, text: string): Promise<void> {
    const entry = session.entry;
    const memberPath = formatMemberPath(entry);
    const name = formatMemberName(entry);
    const localUri = vscode.Uri.file(entry.localPath);
    const hash = (t: string) => this.service.hashContent(t, localUri);

    // 1. Local edits made while merging would be overwritten
    const localNow = await readLocal(localUri);
    if (localNow !== undefined && hash(localNow) !== session.localFileHash) {
      const choice = await vscode.window.showWarningMessage(
        `${memberPath} was changed locally while you were merging.`,
        { modal: true, detail: "Saving replaces those changes with the merge result." },
        "Save Anyway"
      );
      if (choice !== "Save Anyway") {
        throw new Error("Not saved: the local file changed during the merge.");
      }
    }

    // 2. Source check: long lines, characters the CCSID can't store
    const check = await this.service.checkSource(entry, new Map<string, Promise<SourceLayout>>(), text);
    if (check.unchecked) {
      this.log.appendLine(`[merge] ${memberPath}  source check couldn't run fully: ${check.unchecked}`);
    }
    if (check.problems.length > 0) {
      const ccsid = check.layout?.ccsid ?? 0;
      const lines = check.problems.map((p) => `• ${describeProblem(p, ccsid)}`);
      this.log.appendLine(`[check] ${lines.join("\n[check] ")}`);
      const choice = await vscode.window.showWarningMessage(
        `The merge result for ${memberPath} may not fit the source file.`,
        {
          modal: true,
          detail:
            (lines.length > 15 ? [...lines.slice(0, 15), "…"] : lines).join("\n") +
            "\n\nYou can still save; afterwards the member is read back and anything cut off or replaced is reported.",
        },
        "Save Anyway"
      );
      if (choice !== "Save Anyway") {
        throw new Error("Not saved. Fix the lines listed and save again, or close without saving.");
      }
    }

    // 3. Upload, checked against the IBM i version the merge started from
    let mergeAgain = false;
    const onRemoteChanged = async (): Promise<RemoteChangedChoice> => {
      const choice = await vscode.window.showWarningMessage(
        `${memberPath} was changed on the IBM i while you were merging.`,
        {
          modal: true,
          detail:
            "Nothing was saved. Merge Again starts a new merge with your result as the local side and the newest IBM i version, so the choices you made aren't lost.",
        },
        "Merge Again"
      );
      mergeAgain = choice === "Merge Again";
      return mergeAgain ? "review" : "cancel";
    };
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `IBM i: ${name}` },
      (progress) =>
        this.service.uploadToRemote(entry, onRemoteChanged, (step) => progress.report({ message: step }), {
          content: text,
          expectedRemoteHash: session.remoteHash,
        })
    );

    if (result.outcome === "review" && mergeAgain) {
      // The save "succeeds" without writing anything, so this merge editor can
      // close without asking; the new merge carries the result over
      this.log.appendLine(`[merge] ${memberPath}  IBM i changed during the merge; merging again`);
      session.replaced = true;
      setTimeout(() => void this.mergeAgain(session, text), 0);
      return;
    }
    if (result.outcome === "review" || result.outcome === "cancelled") {
      throw new Error(`Not saved: ${memberPath} changed on the IBM i while you were merging.`);
    }

    // 4. The local file: the IBM i copy when it matched, otherwise the result as merged
    const remote = result.remoteContent ?? text;
    const localText = matchLineEndingStyle(result.verifyProblem ? text : remote, localNow ?? text);
    try {
      await writeLocal(localUri, localText);
    } catch (err: any) {
      this.log.appendLine(`[merge] ${memberPath}  local file write failed after upload: ${err.message ?? err}`);
      await this.service.updateStatus(entry, "modified");
      session.remoteContent = remote;
      session.remoteHash = hash(remote);
      vscode.window.showErrorMessage(
        `The merge of ${memberPath} was saved on the IBM i, but your local file couldn't be written (${err.message ?? err}). Use Re-checkout from IBM i to bring it up to date.`
      );
      return;
    }

    // 5. The read-back becomes the new original
    session.remoteContent = remote;
    session.remoteHash = hash(remote);
    session.localFileHash = hash(localText);

    if (result.verifyProblem) {
      this.log.show(true);
      vscode.window.showWarningMessage(
        `Saved the merge of ${memberPath}, but the IBM i copy doesn't match it: ${result.verifyProblem}. Your local file has the merge result.`
      );
      return;
    }

    await this.service.markInSync(entry, remote);
    const datesNote = result.sourceDates
      ? " (source dates kept)"
      : ". Source dates are turned off for this connection in Code for IBM i, so they were reset";
    this.log.appendLine(`[merge] ${memberPath}  merge saved to the IBM i and the local file → in-sync`);
    if (result.outcome === "unchanged") {
      vscode.window.showInformationMessage(
        `Saved the merge of ${memberPath}. The IBM i already matched it, so nothing was uploaded; your local file was updated.`
      );
    } else {
      vscode.window.showInformationMessage(
        `Saved the merge of ${memberPath} to the IBM i and your local file${datesNote}.`
      );
    }
  }

  /** The IBM i changed during a merge: a new merge with the result as the local side. */
  private async mergeAgain(old: MergeSession, resultText: string): Promise<void> {
    const entry = old.entry;
    await this.closeMergeEditor(old);
    try {
      const remote = await downloadMemberContent(entry.library, entry.sourceFile, entry.memberName);
      // Base: the IBM i version already merged, so only the newer IBM i changes show
      await this.openMerge(entry, old.remoteContent, resultText, remote, "Your merge result", old.localFileHash);
    } catch (err: any) {
      vscode.window.showErrorMessage(`Couldn't merge ${formatMemberPath(entry)} again: ${err.message ?? err}`);
    }
  }

  /** Closes a merge editor once its save has finished (so it closes without asking). */
  private async closeMergeEditor(session: MergeSession): Promise<void> {
    const tabs = () =>
      vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .filter((tab) => mergeResultOf(tab)?.toString() === session.resultUri.toString());
    for (let i = 0; i < 30 && tabs().some((t) => t.isDirty); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const open = tabs();
    if (open.length > 0) {
      await vscode.window.tabGroups.close(open);
    }
  }

  private async onMergeEditorClosed(resultUri: vscode.Uri): Promise<void> {
    const session = this.findSession(resultUri);
    if (!session) {
      return;
    }
    const stillOpen = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .some((tab) => mergeResultOf(tab)?.toString() === resultUri.toString());
    if (stillOpen) {
      return;
    }
    this.log.appendLine(`[merge] ${formatMemberPath(session.entry)}  merge editor closed`);
    await this.endSession(session);

    if (!session.replaced && this.queue.length > 0) {
      const next = this.queue[0];
      const choice = await vscode.window.showInformationMessage(
        `${this.queue.length} more member(s) to merge. Next: ${formatMemberPath(next)}`,
        "Merge Next"
      );
      if (choice === "Merge Next") {
        await this.mergeNext();
      }
    }
  }

  private async endSession(session: MergeSession): Promise<void> {
    this.sessions.delete(session.key);
    session.statusMessage?.dispose();
    try {
      await vscode.workspace.fs.delete(session.dir, { recursive: true, useTrash: false });
    } catch {
      // already gone
    }
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      session.statusMessage?.dispose();
    }
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

/**
 * The ibmi-merge: file system: one file per open merge, the merge result.
 * Reading gives the result as it stands; writing is the save to both sides.
 */
class MergeResultFileSystem implements vscode.FileSystemProvider {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;

  constructor(private readonly handler: MergeHandler) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const session = this.handler.findSession(uri);
    if (session) {
      return { type: vscode.FileType.File, ctime: session.ctime, mtime: session.mtime, size: session.result.byteLength };
    }
    if (this.handler.isSessionFolder(uri)) {
      return { type: vscode.FileType.Directory, ctime: 0, mtime: 0, size: 0 };
    }
    throw vscode.FileSystemError.FileNotFound(uri);
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const session = this.handler.findSession(uri);
    if (!session) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return session.result;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const session = this.handler.findSession(uri);
    if (!session) {
      throw new Error("This merge has ended. Run Merge Back again.");
    }
    await this.handler.saveResult(session, content);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}

/** The result document of a merge editor tab, if the tab is one. */
function mergeResultOf(tab: vscode.Tab): vscode.Uri | undefined {
  const result = (tab.input as { result?: unknown } | undefined)?.result;
  return result instanceof vscode.Uri ? result : undefined;
}

function openLocalDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
  return vscode.workspace.textDocuments.find((d) => d.uri.scheme === "file" && isSamePath(d.uri, uri));
}

function isDirty(uri: vscode.Uri): boolean {
  return openLocalDocument(uri)?.isDirty === true;
}

/** The local copy: an open editor's text (unsaved edits included), else the file. Undefined if unreadable. */
async function readLocal(uri: vscode.Uri): Promise<string | undefined> {
  const doc = openLocalDocument(uri);
  if (doc) {
    return doc.getText();
  }
  try {
    return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf-8");
  } catch {
    return undefined;
  }
}

/** Writes the local file. An open editor with unsaved edits gets the text and is saved instead. */
async function writeLocal(uri: vscode.Uri, text: string): Promise<void> {
  const doc = openLocalDocument(uri);
  if (doc?.isDirty) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
    if (!(await vscode.workspace.applyEdit(edit)) || !(await doc.save())) {
      throw new Error("the open editor couldn't be saved");
    }
    return;
  }
  await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, ".."));
  await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf-8"));
}
