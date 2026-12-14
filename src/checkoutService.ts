import * as vscode from "vscode";
import * as crypto from "crypto";
import {
  CheckedOutMember,
  CheckoutIndex,
  CheckoutStatus,
  RefreshTally,
  RelocateResult,
  UntrackedFile,
  UntrackedScanResult,
  buildCheckoutId,
  buildLocalFileName,
  emptyRefreshTally,
  formatMemberName,
  formatMemberPath,
  isSamePath,
  pathKey,
  sanitizeSystemName,
} from "./types";
import {
  createMember,
  downloadMemberContent,
  getMemberText,
  getSourceLayout,
  runQuery,
  uploadMemberContent,
  uploadMemberContentWithDates,
  getSystemName,
  memberExists,
  sourceDatesSupported,
  sourceFileExists,
} from "./codeForIBMi";
import {
  compareUploaded,
  describeComparison,
  matchLineEndingStyle,
  prepareForUpload,
  toLocalText,
} from "./sourceText";
import { BaselineStore } from "./baselineStore";
import {
  SourceLayout,
  SourceProblem,
  applyCheckRows,
  buildCheckStatements,
  planSourceCheck,
} from "./sourceCheck";
import { clampParallelTransfers, mapWithLimit } from "./concurrency";

/** How many members to download or check at once (the parallelTransfers setting, 1-10). */
export function getParallelTransfers(): number {
  return clampParallelTransfers(
    vscode.workspace.getConfiguration("ibmi-checkout").get<number>("parallelTransfers")
  );
}

/**
 * What to do when the IBM i member changed since the last checkout/upload.
 * review: don't upload; show the differences (or merge, with three-way merge on).
 */
export type RemoteChangedChoice = "overwrite" | "review" | "cancel";

export interface UploadResult {
  /**
   * uploaded: sent to the IBM i. unchanged: the IBM i already matched, nothing sent.
   * review / cancelled: the IBM i had changed and the user chose not to overwrite.
   */
  outcome: "uploaded" | "unchanged" | "review" | "cancelled";
  /** Whether the upload went through Code for IBM i with source dates kept. */
  sourceDates: boolean;
  /** Set when the member read back from the IBM i doesn't match the local file. */
  verifyProblem?: string;
  /** What the IBM i holds afterwards (uploaded and unchanged only). */
  remoteContent?: string;
}

export interface UploadOptions {
  /**
   * Upload this text instead of the local file (a saved three-way merge).
   * The local file is then left alone: the caller writes it.
   */
  content?: string;
  /** With content: the hash of the IBM i version the merge started from, checked instead of the stored one. */
  expectedRemoteHash?: string;
}

export interface SourceCheckResult {
  problems: SourceProblem[];
  /** The source file details the check used. */
  layout?: SourceLayout;
  /** Set when the check couldn't run (fully or partly), with the reason. */
  unchecked?: string;
}

export class CheckoutService {
  private index: CheckoutIndex = { version: 1, entries: [] };
  private storageUri: vscode.Uri;
  private checkoutsUri: vscode.Uri;
  private indexUri: vscode.Uri;
  private baselines: BaselineStore;
  private saveChain: Promise<void> = Promise.resolve();
  private queuedSave: Promise<void> | undefined;

  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel
  ) {
    this.storageUri = context.globalStorageUri;
    this.checkoutsUri = vscode.Uri.joinPath(this.storageUri, "checkouts");
    this.indexUri = vscode.Uri.joinPath(this.storageUri, "checkout-index.json");
    this.baselines = new BaselineStore(vscode.Uri.joinPath(this.storageUri, "baselines"));
  }

  async initialize(): Promise<void> {
    try {
      await vscode.workspace.fs.createDirectory(this.checkoutsUri);
    } catch {
      // already exists
    }
    await this.baselines.initialize();
    await this.loadIndex();
  }

  getEntriesForSystem(system: string): CheckedOutMember[] {
    return this.index.entries.filter(
      (e) => e.system.toUpperCase() === system.toUpperCase()
    );
  }

  findEntry(
    system: string,
    library: string,
    sourceFile: string,
    memberName: string
  ): CheckedOutMember | undefined {
    const id = buildCheckoutId(system, library, sourceFile, memberName);
    return this.index.entries.find((e) => e.id === id);
  }

  async checkoutMember(
    library: string,
    sourceFile: string,
    memberName: string,
    memberExtension: string,
    options?: {
      redownloadBehavior?: "ask" | "skip" | "force";
      suppressAutoOpen?: boolean;
      /** Member text, when the caller already has it; otherwise it's looked up. */
      memberText?: string;
    }
  ): Promise<CheckedOutMember> {
    const { redownloadBehavior = "ask", suppressAutoOpen = false } = options ?? {};

    const system = getSystemName();
    if (!system) {
      throw new Error("Not connected to IBM i");
    }

    const existing = this.findEntry(system, library, sourceFile, memberName);
    // Nothing to keep or open when the local file is gone, so just download it again
    if (existing && (await uriExists(vscode.Uri.file(existing.localPath)))) {
      if (redownloadBehavior === "skip") {
        return existing;
      }

      if (redownloadBehavior === "ask") {
        const config = vscode.workspace.getConfiguration("ibmi-checkout");
        const warn = config.get<boolean>("warnOnRedownload", true);

        if (warn) {
          const choice = await vscode.window.showWarningMessage(
            `${formatMemberPath(existing)} is already checked out since ${new Date(existing.checkedOutAt).toLocaleDateString()}. What would you like to do?`,
            "Open Existing",
            "Re-download",
            "Cancel"
          );

          if (choice === "Open Existing") {
            const doc = await vscode.workspace.openTextDocument(
              vscode.Uri.file(existing.localPath)
            );
            await vscode.window.showTextDocument(doc);
            return existing;
          }

          if (choice !== "Re-download") {
            throw new Error("Checkout cancelled");
          }
        }
      }
      // redownloadBehavior === "force" falls through to re-download below
    }

    const content = await downloadMemberContent(
      library,
      sourceFile,
      memberName
    );
    const memberText =
      options?.memberText?.trim() ?? (await getMemberText(library, sourceFile, memberName));

    const entry: CheckedOutMember = {
      id: buildCheckoutId(system, library, sourceFile, memberName),
      system,
      library: library.toUpperCase(),
      sourceFile: sourceFile.toUpperCase(),
      memberName: memberName.toUpperCase(),
      extension: memberExtension.toLowerCase(),
      memberText,
      localPath: "",
      checkedOutAt: new Date().toISOString(),
      remoteHashAtCheckout: "",
      status: "checked-out",
    };

    const localPath = await this.getLocalPath(entry);
    entry.localPath = localPath;

    const hash = this.hashContent(content, vscode.Uri.file(localPath));
    entry.remoteHashAtCheckout = hash;

    this.log.appendLine(
      `[checkout] ${formatMemberPath(entry)}  remoteHashAtCheckout=${hash.substring(0, 12)}`
    );

    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(localPath),
      Buffer.from(toLocalText(content), "utf-8")
    );
    await this.saveBaseline(entry, content);

    if (existing) {
      const idx = this.index.entries.findIndex((e) => e.id === entry.id);
      this.index.entries[idx] = entry;
    } else {
      this.index.entries.push(entry);
    }

    await this.saveIndex();
    this._onDidChange.fire();

    if (!suppressAutoOpen) {
      const config = vscode.workspace.getConfiguration("ibmi-checkout");
      if (config.get<boolean>("autoOpenOnCheckout", true)) {
        const doc = await vscode.workspace.openTextDocument(
          vscode.Uri.file(localPath)
        );
        await vscode.window.showTextDocument(doc);
      }

      vscode.window.showInformationMessage(
        `Checked out ${formatMemberPath(entry)} from ${system}`
      );
    }

    return entry;
  }

  async refreshRemoteStatus(
    entry: CheckedOutMember
  ): Promise<"in-sync" | "modified" | "conflict" | "remote-missing" | "local-only" | "local-missing"> {
    const localUri = vscode.Uri.file(entry.localPath);
    const memberPath = formatMemberPath(entry);

    // Checked first so the IBM i isn't contacted for a file that can't be compared.
    // Only the status changes, so the entry recovers on the next refresh if the file returns.
    if (!(await uriExists(localUri))) {
      this.log.appendLine(`[refresh] ${memberPath}  → local-missing (${entry.localPath})`);
      await this.setStatus(entry, "local-missing");
      return "local-missing";
    }

    let remoteContent: string;
    try {
      remoteContent = await downloadMemberContent(
        entry.library,
        entry.sourceFile,
        entry.memberName
      );
    } catch (err: any) {
      // A failed download may just be a transient error; only flag the member
      // as missing when the IBM i confirms it no longer exists.
      let exists = true;
      try {
        exists = await memberExists(entry.library, entry.sourceFile, entry.memberName);
      } catch {
        // can't tell — treat as a normal error below
      }
      if (!exists) {
        // A member that was never on the IBM i isn't "missing" — it's still new
        // An empty baseline means it was added locally and never created
        const neverCreated = entry.status === "local-only" || entry.remoteHashAtCheckout === "";
        const status = neverCreated ? "local-only" : "remote-missing";
        this.log.appendLine(`[refresh] ${memberPath}  → ${status}`);
        await this.setStatus(entry, status);
        return status;
      }
      throw err;
    }

    if (entry.memberText === undefined) {
      // Checkouts made before member text was recorded pick it up once
      entry.memberText = await getMemberText(entry.library, entry.sourceFile, entry.memberName);
    }

    const remoteHash = this.hashContent(remoteContent, localUri);

    const localContent = Buffer.from(
      await vscode.workspace.fs.readFile(localUri)
    ).toString("utf-8");
    const localHash = this.hashContent(localContent, localUri);

    // Baselines stored before the hash normalization changed were computed with
    // the legacy algorithm; accept those too and upgrade the stored baseline.
    const remoteUnchanged =
      remoteHash === entry.remoteHashAtCheckout ||
      this.legacyHashContent(remoteContent, localUri) === entry.remoteHashAtCheckout;
    if (remoteUnchanged) {
      entry.remoteHashAtCheckout = remoteHash;
      // Checkouts made before the original source was kept get it now. The
      // IBM i still matches the checkout, so it's a trustworthy merge base.
      if ((await this.getBaseline(entry)) === undefined) {
        await this.saveBaseline(entry, remoteContent);
      }
    }

    let status: "in-sync" | "modified" | "conflict";
    // In sync means the same records, or text that differs only in blank lines
    // at the end (the hash ignores those). The second case covers a member whose
    // last record is blank: Code for IBM i shows it as a final line ending, so
    // copying the IBM i side of the diff into the local file gives a file that
    // looks identical but reads as one record shorter. Calling that a conflict
    // would leave it stuck there after a complete two-way merge.
    const sameRecords = this.sameRecords(localContent, remoteContent, localUri);
    if (sameRecords || localHash === remoteHash) {
      if (!sameRecords) {
        this.log.appendLine(
          `[refresh] ${memberPath}  local and IBM i differ only in blank lines at the end; treated as in sync`
        );
      }
      status = "in-sync";
      if (!remoteUnchanged) {
        // Both sides agree on a newer version (e.g. saved on the IBM i from the
        // two-way diff): that's the new original, or the next upload would
        // report the IBM i as changed
        entry.remoteHashAtCheckout = remoteHash;
        await this.saveBaseline(entry, remoteContent);
      }
    } else if (remoteUnchanged) {
      status = "modified";
    } else {
      status = "conflict";
      // Still as checked out (or last uploaded)? Then only the IBM i changed
      entry.localChanged = !(
        localHash === entry.remoteHashAtCheckout ||
        this.legacyHashContent(localContent, localUri) === entry.remoteHashAtCheckout
      );
    }

    this.log.appendLine(
      `[refresh] ${memberPath}` +
      `  local=${localHash.substring(0, 12)}` +
      `  remote=${remoteHash.substring(0, 12)}` +
      `  baseline=${entry.remoteHashAtCheckout?.substring(0, 12)}` +
      `  → ${status}`
    );

    await this.setStatus(entry, status);
    return status;
  }

  private async setStatus(entry: CheckedOutMember, status: CheckoutStatus): Promise<void> {
    entry.status = status;
    entry.lastCheckedAt = new Date().toISOString();
    await this.saveIndex();
    this._onDidChange.fire();
  }

  async recheckout(entry: CheckedOutMember): Promise<void> {
    const content = await downloadMemberContent(
      entry.library,
      entry.sourceFile,
      entry.memberName
    );
    const hash = this.hashContent(content, vscode.Uri.file(entry.localPath));
    const memberText = await getMemberText(entry.library, entry.sourceFile, entry.memberName);

    // The folder may be gone too if the local file was moved away
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(vscode.Uri.file(entry.localPath), ".."));
    await vscode.workspace.fs.writeFile(
      vscode.Uri.file(entry.localPath),
      Buffer.from(toLocalText(content), "utf-8")
    );
    await this.saveBaseline(entry, content);

    entry.memberText = memberText ?? entry.memberText;
    entry.remoteHashAtCheckout = hash;
    entry.checkedOutAt = new Date().toISOString();
    entry.lastCheckedAt = entry.checkedOutAt;
    entry.status = "in-sync";
    await this.saveIndex();
    this._onDidChange.fire();
  }

  /** True when uploading this entry will need to create the member first. */
  needsRemoteCreate(entry: CheckedOutMember): boolean {
    return entry.status === "local-only" || entry.status === "remote-missing";
  }

  /**
   * Uploads the local file to the IBM i.
   *
   * 1. Checks the IBM i member hasn't changed since the last checkout/upload;
   *    if it has, onRemoteChanged decides whether to overwrite, show the differences or stop.
   * 2. Saves through Code for IBM i so source dates are kept, when the
   *    connection has source dates turned on; otherwise uses the plain upload,
   *    which resets them.
   * 3. Reads the member back and compares it with the local file. The checkout
   *    only becomes in sync when they match.
   *
   * With options.content (a saved three-way merge), that text is uploaded
   * instead, checked against options.expectedRemoteHash, and the local file
   * isn't touched.
   */
  async uploadToRemote(
    entry: CheckedOutMember,
    onRemoteChanged: (entry: CheckedOutMember) => Promise<RemoteChangedChoice>,
    /** Called with each step ("Uploading…") so callers can show progress. */
    reportStep: (step: string) => void = () => {},
    options: UploadOptions = {}
  ): Promise<UploadResult> {
    const localUri = vscode.Uri.file(entry.localPath);
    const memberPath = formatMemberPath(entry);
    const fromMerge = options.content !== undefined;
    const localContent =
      options.content ?? Buffer.from(await vscode.workspace.fs.readFile(localUri)).toString("utf-8");
    const localHash = this.hashContent(localContent, localUri);
    const sourceDates = sourceDatesSupported();

    if (this.needsRemoteCreate(entry)) {
      reportStep("Creating member…");
      await this.createRemoteMember(entry);
    } else {
      reportStep("Checking the IBM i copy…");
      const remoteContent = await this.downloadForUpload(entry);
      const remoteHash = this.hashContent(remoteContent, localUri);

      // Record by record, not by hash: the hash ignores blank lines at the end,
      // and removing a blank record locally should still upload
      if (this.sameRecords(localContent, remoteContent, localUri)) {
        this.log.appendLine(`[upload] ${memberPath}  already the same on the IBM i; nothing uploaded`);
        entry.remoteHashAtCheckout = remoteHash;
        await this.saveBaseline(entry, remoteContent);
        await this.setStatus(entry, "in-sync");
        return { outcome: "unchanged", sourceDates, remoteContent };
      }

      const remoteUnchanged = fromMerge
        ? remoteHash === options.expectedRemoteHash
        : remoteHash === entry.remoteHashAtCheckout ||
          this.legacyHashContent(remoteContent, localUri) === entry.remoteHashAtCheckout;
      if (!remoteUnchanged) {
        this.log.appendLine(`[upload] ${memberPath}  changed on the IBM i since the last checkout/upload`);
        entry.localChanged = localHash !== entry.remoteHashAtCheckout;
        await this.setStatus(entry, "conflict");
        const choice = await onRemoteChanged(entry);
        this.log.appendLine(`[upload] ${memberPath}  user chose: ${choice}`);
        if (choice === "review") {
          return { outcome: "review", sourceDates };
        }
        if (choice !== "overwrite") {
          return { outcome: "cancelled", sourceDates };
        }
      }
    }

    const tabSize = this.tabSizeFor(localUri);
    const prepared = prepareForUpload(localContent, tabSize);
    reportStep("Uploading…");

    // An empty member has no dates to keep, and writing empty content through
    // the member: file system is treated by Code for IBM i as "create member".
    if (sourceDates && prepared !== "") {
      this.log.appendLine(`[upload] ${memberPath}  uploading with source dates`);
      await uploadMemberContentWithDates(
        entry.library,
        entry.sourceFile,
        entry.memberName,
        entry.extension,
        prepared
      );
    } else {
      this.log.appendLine(
        `[upload] ${memberPath}  uploading without source dates${sourceDates ? " (empty member)" : ""}`
      );
      const success = await uploadMemberContent(
        entry.library,
        entry.sourceFile,
        entry.memberName,
        localContent
      );
      if (!success) {
        throw new Error("Code for IBM i reported that the upload failed.");
      }
    }

    // Verify by reading the member back
    reportStep("Verifying…");
    let uploaded: string;
    try {
      uploaded = await downloadMemberContent(entry.library, entry.sourceFile, entry.memberName);
    } catch (err: any) {
      // Baseline left alone: the next refresh compares the real remote content
      throw new Error(
        `The upload was sent, but the member couldn't be read back to check it (${err.message}). Use Refresh Remote Status to check it.`
      );
    }

    // The IBM i now holds exactly what was just read back, so that's the new
    // baseline even when it doesn't match the local file. Otherwise our own
    // upload would show up later as someone else's change (a false conflict).
    const uploadedHash = this.hashContent(uploaded, localUri);
    entry.remoteHashAtCheckout = uploadedHash;
    await this.saveBaseline(entry, uploaded);

    const comparison = compareUploaded(localContent, uploaded, tabSize);
    if (!comparison.matches) {
      const problem = describeComparison(comparison);
      this.log.appendLine(
        `[upload] ${memberPath}  read-back does not match ${fromMerge ? "the merge result" : "local file"}: ${problem}`
      );
      await this.setStatus(entry, "modified");
      return { outcome: "uploaded", sourceDates, verifyProblem: problem, remoteContent: uploaded };
    }

    if (fromMerge) {
      // The caller writes the local file and sets the final status
      this.log.appendLine(`[upload] ${memberPath}  merge result verified on the IBM i`);
      return { outcome: "uploaded", sourceDates, remoteContent: uploaded };
    }

    // Matched, apart from what a source member can't store (tabs, trailing
    // blanks). Bring the local file in line so the two compare as equal.
    let status: CheckoutStatus = "in-sync";
    if (uploadedHash !== localHash) {
      if (isOpenWithUnsavedChanges(localUri)) {
        status = "modified";
        this.log.appendLine(
          `[upload] ${memberPath}  local file has unsaved edits; not updating its whitespace to match the IBM i`
        );
      } else {
        await this.writeLocalMatchingRemote(localUri, localContent, uploaded);
        this.log.appendLine(`[upload] ${memberPath}  updated local tabs/trailing blanks to match the IBM i`);
      }
    }

    this.log.appendLine(`[upload] ${memberPath}  verified → ${status}`);
    await this.setStatus(entry, status);
    return { outcome: "uploaded", sourceDates, remoteContent: uploaded };
  }

  /** Downloads the member before an upload, flagging it if it's gone from the IBM i. */
  private async downloadForUpload(entry: CheckedOutMember): Promise<string> {
    try {
      return await downloadMemberContent(entry.library, entry.sourceFile, entry.memberName);
    } catch (err) {
      let exists = true;
      try {
        exists = await memberExists(entry.library, entry.sourceFile, entry.memberName);
      } catch {
        // can't tell — report the original error
      }
      if (!exists) {
        await this.setStatus(entry, "remote-missing");
        throw new Error(
          `${formatMemberPath(entry)} no longer exists on the IBM i. Use Create on IBM i to put it back.`
        );
      }
      throw err;
    }
  }

  /** Writes the remote text to the local file, keeping the file's line ending style. */
  private async writeLocalMatchingRemote(
    localUri: vscode.Uri,
    localContent: string,
    remoteContent: string
  ): Promise<void> {
    const text = matchLineEndingStyle(remoteContent, localContent);
    await vscode.workspace.fs.writeFile(localUri, Buffer.from(text, "utf-8"));
  }

  tabSizeFor(resource: vscode.Uri): number {
    const size = vscode.workspace.getConfiguration("editor", resource).get<number>("tabSize", 4);
    return typeof size === "number" && size > 0 ? size : 4;
  }

  private async createRemoteMember(entry: CheckedOutMember): Promise<void> {
    const memberPath = formatMemberPath(entry);

    if (!(await sourceFileExists(entry.library, entry.sourceFile))) {
      throw new Error(
        `Source file ${entry.library}/${entry.sourceFile} does not exist on the IBM i. Create it first, then try again.`
      );
    }

    if (await memberExists(entry.library, entry.sourceFile, entry.memberName)) {
      // Someone created it in the meantime — don't overwrite it blindly
      const status = await this.refreshRemoteStatus(entry);
      if (status === "in-sync") {
        return;
      }
      throw new Error(
        `${memberPath} already exists on the IBM i and differs from your local copy. Use Merge Back to review the differences.`
      );
    }

    await createMember(entry.library, entry.sourceFile, entry.memberName, entry.extension);
    this.log.appendLine(`[create] Created ${memberPath} on the IBM i`);

    // The member now exists (empty). If the upload that follows fails, a retry
    // sees an unchanged remote and uploads normally instead of reporting a conflict.
    entry.remoteHashAtCheckout = this.hashContent("", vscode.Uri.file(entry.localPath));
    await this.saveBaseline(entry, "");
    entry.status = "checked-out";
    await this.saveIndex();
    this._onDidChange.fire();
  }

  /**
   * Checks the local file before upload: lines longer than the source file
   * holds, and characters its CCSID can't store. Measures the text as it will
   * be uploaded. layouts caches source file lookups for the upload batch.
   * text, when given, is checked instead of the local file (a merge result).
   * Never throws: when the check can't run, unchecked says why.
   */
  async checkSource(
    entry: CheckedOutMember,
    layouts: Map<string, Promise<SourceLayout>>,
    text?: string
  ): Promise<SourceCheckResult> {
    const memberPath = formatMemberPath(entry);
    const key = `${entry.library}/${entry.sourceFile}`;
    let lookup = layouts.get(key);
    if (!lookup) {
      lookup = getSourceLayout(entry.library, entry.sourceFile);
      layouts.set(key, lookup);
    }

    let layout: SourceLayout;
    try {
      layout = await lookup;
    } catch (err: any) {
      this.log.appendLine(`[check] ${memberPath}  source file details unavailable: ${err.message ?? err}`);
      return { problems: [], unchecked: `the source file's record length and CCSID couldn't be read (${err.message ?? err})` };
    }

    const localUri = vscode.Uri.file(entry.localPath);
    let content: string;
    try {
      content = text ?? Buffer.from(await vscode.workspace.fs.readFile(localUri)).toString("utf-8");
    } catch {
      return { problems: [], layout, unchecked: "the local file couldn't be read" };
    }

    const prepared = prepareForUpload(content, this.tabSizeFor(localUri));
    const plan = planSourceCheck(prepared === "" ? [] : prepared.split("\n"), layout);
    if (plan.remoteLines.length === 0) {
      this.logCheck(memberPath, layout, plan.problems.length, 0);
      return { problems: plan.problems, layout };
    }

    const rows: Record<string, unknown>[] = [];
    try {
      for (const statement of buildCheckStatements(plan, layout.ccsid)) {
        rows.push(...(await runQuery(statement)));
      }
    } catch (err: any) {
      this.log.appendLine(`[check] ${memberPath}  CCSID check failed: ${err.message ?? err}`);
      return {
        problems: plan.problems,
        layout,
        unchecked: `lines with special characters couldn't be checked on the IBM i (${err.message ?? err})`,
      };
    }
    const problems = applyCheckRows(plan, rows, layout);
    this.logCheck(memberPath, layout, problems.length, plan.remoteLines.length);
    return { problems, layout };
  }

  private logCheck(memberPath: string, layout: SourceLayout, problems: number, remoteLines: number): void {
    this.log.appendLine(
      `[check] ${memberPath}  ${layout.dataLength} bytes/line, CCSID ${layout.ccsid}; ` +
        `${remoteLines} line(s) checked on the IBM i; ${problems} problem(s)`
    );
  }

  /**
   * Finds files under the current system's checkout folder
   * (<root>/<system>/<LIB>/<SRCF>/<MBR>.<ext>) that aren't in the index.
   */
  async findUntrackedFiles(): Promise<UntrackedScanResult> {
    const result: UntrackedScanResult = { files: [], skipped: [] };
    const system = getSystemName();
    if (!system) {
      return result;
    }

    const systemDir = vscode.Uri.joinPath(this.getCheckoutRoot(), sanitizeSystemName(system));
    const tracked = new Set(this.index.entries.map((e) => pathKey(e.localPath)));

    for (const [library, libType] of await readDirectorySafe(systemDir)) {
      if (libType !== vscode.FileType.Directory || library.startsWith(".")) {
        continue;
      }
      const libDir = vscode.Uri.joinPath(systemDir, library);

      for (const [sourceFile, spfType] of await readDirectorySafe(libDir)) {
        if (spfType !== vscode.FileType.Directory || sourceFile.startsWith(".")) {
          continue;
        }
        const spfDir = vscode.Uri.joinPath(libDir, sourceFile);

        for (const [fileName, fileType] of await readDirectorySafe(spfDir)) {
          if (fileType !== vscode.FileType.File || fileName.startsWith(".")) {
            continue;
          }
          const uri = vscode.Uri.joinPath(spfDir, fileName);
          if (tracked.has(pathKey(uri.fsPath))) {
            continue;
          }

          const dotIdx = fileName.lastIndexOf(".");
          const memberName = (dotIdx > 0 ? fileName.substring(0, dotIdx) : fileName).toUpperCase();
          const extension = (dotIdx > 0 ? fileName.substring(dotIdx + 1) : "mbr").toLowerCase();

          const reason = invalidNameReason(library, sourceFile, memberName);
          if (reason) {
            result.skipped.push({ uri, reason });
            continue;
          }

          const existing = this.findEntry(system, library, sourceFile, memberName);
          const replaces =
            existing && !(await uriExists(vscode.Uri.file(existing.localPath))) ? existing : undefined;
          if (existing && !replaces) {
            result.skipped.push({
              uri,
              reason: `${formatMemberPath(existing)} is already checked out at ${existing.localPath}`,
            });
            continue;
          }

          result.files.push({
            uri,
            library: library.toUpperCase(),
            sourceFile: sourceFile.toUpperCase(),
            memberName,
            extension,
            replaces,
          });
        }
      }
    }

    return result;
  }

  /**
   * Adds untracked files to the index as new members that aren't on the IBM i
   * yet. A file for a member whose checkout lost its local file re-links that
   * checkout instead, keeping its baseline so the next refresh compares properly.
   */
  async adoptLocalFiles(
    files: UntrackedFile[]
  ): Promise<{ added: CheckedOutMember[]; relinked: CheckedOutMember[] }> {
    const system = getSystemName();
    if (!system) {
      throw new Error("Not connected to IBM i");
    }

    const relinked = files
      .filter((f) => f.replaces)
      .map((f) => {
        const entry = f.replaces!;
        entry.localPath = f.uri.fsPath;
        entry.extension = f.extension;
        entry.status = entry.remoteHashAtCheckout === "" ? "local-only" : "checked-out";
        this.log.appendLine(`[scan] Re-linked ${formatMemberPath(entry)} to ${entry.localPath}`);
        return entry;
      });

    const now = new Date().toISOString();
    const adopted = files.filter((f) => !f.replaces).map((f): CheckedOutMember => ({
      id: buildCheckoutId(system, f.library, f.sourceFile, f.memberName),
      system,
      library: f.library,
      sourceFile: f.sourceFile,
      memberName: f.memberName,
      extension: f.extension,
      localPath: f.uri.fsPath,
      checkedOutAt: now,
      remoteHashAtCheckout: "",
      status: "local-only",
    }));

    const ids = new Set(adopted.map((e) => e.id));
    this.index.entries = this.index.entries.filter((e) => !ids.has(e.id)).concat(adopted);
    for (const entry of adopted) {
      this.log.appendLine(`[scan] Added new local file ${entry.localPath} as ${formatMemberPath(entry)}`);
    }
    await this.saveIndex();
    this._onDidChange.fire();
    return { added: adopted, relinked };
  }

  async refreshSourceFileRemoteStatus(
    system: string,
    library: string,
    sourceFile: string,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    token?: vscode.CancellationToken
  ): Promise<RefreshTally> {
    const entries = this.getEntriesForSystem(system).filter(
      (e) =>
        e.library.toUpperCase() === library.toUpperCase() &&
        e.sourceFile.toUpperCase() === sourceFile.toUpperCase()
    );
    return this.refreshEntries(entries, progress, token);
  }

  async refreshLibraryRemoteStatus(
    system: string,
    library: string,
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    token?: vscode.CancellationToken
  ): Promise<RefreshTally> {
    const entries = this.getEntriesForSystem(system).filter(
      (e) => e.library.toUpperCase() === library.toUpperCase()
    );
    return this.refreshEntries(entries, progress, token);
  }

  async refreshAllRemoteStatus(
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    token?: vscode.CancellationToken
  ): Promise<RefreshTally> {
    const system = getSystemName();
    if (!system) {
      return emptyRefreshTally();
    }

    return this.refreshEntries(this.getEntriesForSystem(system), progress, token);
  }

  /**
   * Refreshes entries, several at a time (the parallelTransfers setting),
   * starting them in the order the panel shows them (library, source file,
   * member name). Progress moves as each member finishes. Once cancelled, no
   * more members start; those under way finish and are counted.
   */
  async refreshEntries(
    entries: CheckedOutMember[],
    progress?: vscode.Progress<{ message?: string; increment?: number }>,
    token?: vscode.CancellationToken
  ): Promise<RefreshTally> {
    const tally = emptyRefreshTally();

    const ordered = [...entries].sort(
      (a, b) =>
        a.library.localeCompare(b.library) ||
        a.sourceFile.localeCompare(b.sourceFile) ||
        a.memberName.localeCompare(b.memberName)
    );

    let done = 0;
    await mapWithLimit(ordered, getParallelTransfers(), (entry) => this.refreshRemoteStatus(entry), {
      isCancelled: () => token?.isCancellationRequested === true,
      onSettled: (index, result) => {
        const entry = ordered[index];
        if (result.status === "skipped") {
          tally.skipped++;
          return;
        }
        if (result.status === "rejected") {
          tally.errors++;
          this.log.appendLine(
            `[refresh] ${formatMemberPath(entry)}  error: ${(result.reason as any)?.message ?? result.reason}`
          );
        } else {
          const status = result.value;
          if (status === "in-sync") {
            tally.inSync++;
          } else if (status === "modified") {
            tally.modified++;
          } else if (status === "conflict" && entry.localChanged === false) {
            tally.remoteChanged++;
          } else if (status === "remote-missing") {
            tally.missing++;
          } else if (status === "local-only") {
            tally.localOnly++;
          } else if (status === "local-missing") {
            tally.localMissing++;
          } else {
            tally.conflict++;
          }
        }
        done++;
        progress?.report({
          message: `${formatMemberName(entry)} (${done}/${ordered.length})`,
          increment: 100 / ordered.length,
        });
      },
    });

    return tally;
  }

  async discardCheckout(entry: CheckedOutMember): Promise<void> {
    const choice = await vscode.window.showWarningMessage(
      `Delete ${formatMemberPath(entry)} and remove from checkouts?`,
      { detail: "Make sure you've already merged any changes back to the IBM i.", modal: true },
      "Delete"
    );

    if (choice !== "Delete") {
      return;
    }

    await this.discardEntries([entry]);
  }

  async discardEntries(entries: CheckedOutMember[]): Promise<void> {
    for (const entry of entries) {
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(entry.localPath));
      } catch {
        // file may already be gone
      }
      await this.baselines.delete(entry.id);
    }

    const ids = new Set(entries.map((e) => e.id));
    this.index.entries = this.index.entries.filter((e) => !ids.has(e.id));
    await this.saveIndex();
    this._onDidChange.fire();
  }

  /**
   * The member's source as it was on the IBM i at checkout, last upload or
   * last saved merge: the three-way merge BASE. Undefined when there's no
   * stored copy (checkouts from before 1.0.5 not refreshed since) or it doesn't
   * match the recorded hash, so can't be trusted.
   */
  async getBaseline(entry: CheckedOutMember): Promise<string | undefined> {
    if (!entry.remoteHashAtCheckout) {
      return undefined;
    }
    const content = await this.baselines.load(entry.id);
    if (content === undefined) {
      return undefined;
    }
    const resource = vscode.Uri.file(entry.localPath);
    const trusted =
      this.hashContent(content, resource) === entry.remoteHashAtCheckout ||
      this.legacyHashContent(content, resource) === entry.remoteHashAtCheckout;
    return trusted ? content : undefined;
  }

  /** Stores the merge base. Stored always, so turning three-way merge on works straight away. */
  async saveBaseline(entry: CheckedOutMember, content: string): Promise<void> {
    try {
      await this.baselines.save(entry.id, content);
    } catch (err: any) {
      // Merge Back then shows the two-way diff instead
      this.log.appendLine(
        `[baseline] ${formatMemberPath(entry)}  could not save the original source: ${err.message ?? err}`
      );
    }
  }

  /** Records that the local and IBM i copies are identical, making that text the new base. */
  async markInSync(entry: CheckedOutMember, remoteContent: string): Promise<void> {
    entry.remoteHashAtCheckout = this.hashContent(remoteContent, vscode.Uri.file(entry.localPath));
    await this.saveBaseline(entry, remoteContent);
    await this.setStatus(entry, "in-sync");
  }

  /** Sets a checkout's status and saves the index. */
  async updateStatus(entry: CheckedOutMember, status: CheckoutStatus): Promise<void> {
    await this.setStatus(entry, status);
  }

  /**
   * True when two copies hold the same source records, blank lines at the end
   * included. Ignores only what a member can't store (line endings, tabs vs
   * spaces, trailing blanks on a line, the final line ending).
   */
  sameRecords(a: string, b: string, resource: vscode.Uri): boolean {
    return compareUploaded(a, b, this.tabSizeFor(resource)).matches;
  }

  hashContent(content: string, resource?: vscode.Uri): string {
    const filesConfig = vscode.workspace.getConfiguration("files", resource);
    const trimTrailingWhitespace = filesConfig.get<boolean>("trimTrailingWhitespace", false);

    let normalized = content
      .replace(/^\uFEFF/, "")
      .replace(/\r\n?/g, "\n");
    if (trimTrailingWhitespace) {
      normalized = normalized.replace(/[ \t]+$/gm, "");
    }
    // Ignore everything after the last non-blank character: trailing blank
    // lines (including lines holding only blank-padding) never affect the hash.
    // Anchored to the very end (no /m flag), so embedded blank lines still count.
    normalized = normalized.replace(/\s+$/, "");
    return crypto.createHash("sha256").update(normalized, "utf-8").digest("hex");
  }

  /** Hash algorithm used before 1.0.2 — kept only to match old stored baselines. */
  private legacyHashContent(content: string, resource?: vscode.Uri): string {
    const filesConfig = vscode.workspace.getConfiguration("files", resource);
    const trimTrailingWhitespace = filesConfig.get<boolean>("trimTrailingWhitespace", false);

    let normalized = content.replace(/\r\n/g, "\n");
    if (trimTrailingWhitespace) {
      normalized = normalized.replace(/[ \t]+$/gm, "");
    }
    normalized = normalized.replace(/\n+$/, "");
    return crypto.createHash("sha256").update(normalized, "utf-8").digest("hex");
  }

  getAllEntries(): CheckedOutMember[] {
    return [...this.index.entries];
  }

  /** Folder new checkouts are written under: the localFolder setting, or extension storage. */
  getCheckoutRoot(): vscode.Uri {
    const config = vscode.workspace.getConfiguration("ibmi-checkout");
    const customFolder = config.get<string>("localFolder", "");
    return customFolder ? vscode.Uri.file(customFolder) : this.checkoutsUri;
  }

  /** Where an entry's local file belongs under the given root folder. */
  buildLocalUri(entry: CheckedOutMember, root: vscode.Uri): vscode.Uri {
    return vscode.Uri.joinPath(
      root,
      sanitizeSystemName(entry.system), entry.library, entry.sourceFile,
      buildLocalFileName(entry)
    );
  }

  /**
   * Moves each entry's local file under newRoot and repoints the index at it.
   * Entries whose file can't be moved keep their old path, so they still work.
   */
  async relocateCheckouts(
    entries: CheckedOutMember[],
    newRoot: vscode.Uri,
    overwriteExisting: boolean,
    progress?: vscode.Progress<{ message?: string; increment?: number }>
  ): Promise<RelocateResult> {
    const result: RelocateResult = { moved: [], missing: [], skipped: [], failed: [] };

    for (const entry of entries) {
      progress?.report({ message: formatMemberPath(entry), increment: 100 / entries.length });

      const from = vscode.Uri.file(entry.localPath);
      const to = this.buildLocalUri(entry, newRoot);
      if (isSamePath(from, to)) {
        continue;
      }

      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(to, ".."));

        if (!(await uriExists(from))) {
          // Nothing to copy — just point the entry at its new home
          entry.localPath = to.fsPath;
          result.missing.push(entry);
          continue;
        }

        if (!overwriteExisting && (await uriExists(to))) {
          result.skipped.push(entry);
          continue;
        }

        await vscode.workspace.fs.copy(from, to, { overwrite: true });
        entry.localPath = to.fsPath;
        result.moved.push({ entry, from, to });
      } catch (err: any) {
        result.failed.push({ entry, error: err.message ?? String(err) });
        this.log.appendLine(`[move] Failed to move ${from.fsPath}: ${err.message ?? err}`);
        continue;
      }

      try {
        await vscode.workspace.fs.delete(from);
        await this.removeEmptyParents(from);
      } catch (err: any) {
        this.log.appendLine(
          `[move] Copied ${formatMemberPath(entry)} but could not remove the old file ${from.fsPath}: ${err.message ?? err}`
        );
      }
    }

    await this.saveIndex();
    this._onDidChange.fire();
    return result;
  }

  /** Removes the now-empty source file, library and system folders left behind by a move. */
  private async removeEmptyParents(fileUri: vscode.Uri): Promise<void> {
    let dir = vscode.Uri.joinPath(fileUri, "..");
    for (let level = 0; level < 3; level++) {
      const children = await vscode.workspace.fs.readDirectory(dir);
      if (children.length > 0) {
        return;
      }
      await vscode.workspace.fs.delete(dir);
      dir = vscode.Uri.joinPath(dir, "..");
    }
  }

  private async getLocalPath(entry: CheckedOutMember): Promise<string> {
    const fileUri = this.buildLocalUri(entry, this.getCheckoutRoot());

    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(fileUri, ".."));
    } catch {
      // already exists
    }

    return fileUri.fsPath;
  }

  private async loadIndex(): Promise<void> {
    try {
      const data = await vscode.workspace.fs.readFile(this.indexUri);
      this.index = JSON.parse(Buffer.from(data).toString("utf-8"));
    } catch {
      this.index = { version: 1, entries: [] };
    }
  }

  /**
   * Saves the index. Writes run one at a time, so parallel batches can't
   * interleave them. Calls made while a write is already waiting share it;
   * since the index is serialized when the write starts, it carries all their
   * changes, and the last write always has the latest state.
   */
  private saveIndex(): Promise<void> {
    if (this.queuedSave) {
      return this.queuedSave;
    }
    const save = this.saveChain.then(() => {
      this.queuedSave = undefined;
      return this.writeIndex();
    });
    this.queuedSave = save;
    this.saveChain = save.catch(() => undefined);
    return save;
  }

  private async writeIndex(): Promise<void> {
    const data = JSON.stringify(this.index, null, 2);
    await vscode.workspace.fs.writeFile(
      this.indexUri,
      Buffer.from(data, "utf-8")
    );
  }
}

async function readDirectorySafe(dir: vscode.Uri): Promise<[string, vscode.FileType][]> {
  try {
    return await vscode.workspace.fs.readDirectory(dir);
  } catch {
    return [];
  }
}

/**
 * Only checks rules that hold on every IBM i: 1-10 characters, not starting
 * with a digit. Which other characters are valid depends on the system's
 * CCSID, so anything else is left for the IBM i to accept or reject.
 */
function invalidNameReason(library: string, sourceFile: string, member: string): string | undefined {
  for (const [kind, name] of [["Library", library], ["Source file", sourceFile], ["Member", member]]) {
    if (name.length === 0 || name.length > 10) {
      return `${kind} name "${name}" must be 1-10 characters`;
    }
    if (/^[0-9]/.test(name)) {
      return `${kind} name "${name}" can't start with a digit`;
    }
  }
  return undefined;
}

function isOpenWithUnsavedChanges(uri: vscode.Uri): boolean {
  return vscode.workspace.textDocuments.some(
    (doc) => doc.isDirty && doc.uri.scheme === "file" && isSamePath(doc.uri, uri)
  );
}

async function uriExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}
