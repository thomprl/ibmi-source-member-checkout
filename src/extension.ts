import * as vscode from "vscode";
import { CheckoutService, RemoteChangedChoice, SourceCheckResult, getParallelTransfers } from "./checkoutService";
import { SourceLayout, describeProblem } from "./sourceCheck";
import { mapWithLimit } from "./concurrency";
import { CheckoutTreeProvider } from "./checkoutTreeProvider";
import { MergeHandler, threeWayMergeEnabled } from "./mergeHandler";
import {
  getInstance,
  getSystemName,
  listSourceFileMembers,
  sourceDatesSupported,
} from "./codeForIBMi";
import {
  CheckedOutMember,
  RefreshTally,
  TreeItemType,
  UntrackedFile,
  formatMemberName,
  formatMemberPath,
  formatQsysPath,
  isSamePath,
  pathKey,
} from "./types";

let outputChannel: vscode.OutputChannel;
let sharedMergeHandler: MergeHandler | undefined;

function getMergeHandler(): MergeHandler {
  if (!sharedMergeHandler) {
    throw new Error("The extension hasn't finished starting");
  }
  return sharedMergeHandler;
}

export async function activate(
  context: vscode.ExtensionContext
): Promise<void> {
  outputChannel = vscode.window.createOutputChannel("IBM i Checkout");
  context.subscriptions.push(outputChannel);

  const service = new CheckoutService(context, outputChannel);
  await service.initialize();

  const treeProvider = new CheckoutTreeProvider(service);
  const mergeHandler = new MergeHandler(service, outputChannel, context.globalStorageUri);
  await mergeHandler.initialize();
  context.subscriptions.push(mergeHandler);
  sharedMergeHandler = mergeHandler;

  const treeView = vscode.window.createTreeView("checkoutView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
    canSelectMany: true,
  });
  context.subscriptions.push(treeView);

  subscribeToConnectionEvents(treeProvider);

  const newFileWatcher = new NewFileWatcher(service);
  context.subscriptions.push(
    newFileWatcher,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("ibmi-checkout.localFolder") ||
        e.affectsConfiguration("ibmi-checkout.watchForNewFiles")
      ) {
        newFileWatcher.restart();
      }
    })
  );

  context.subscriptions.push(watchMemberSaves(service));

  registerCommands(context, service, treeProvider, mergeHandler, treeView, newFileWatcher);
}

/**
 * Saving a checked-out member straight to the IBM i (the right side of the
 * two-way diff, or the member opened from Code for IBM i) goes through Code for
 * IBM i, not this extension. Re-check that member's status afterwards so the
 * panel isn't stale. The original copy is left alone: the local file may still
 * differ, and moving the original forward would let the next upload overwrite
 * the IBM i without asking.
 */
function watchMemberSaves(service: CheckoutService): vscode.Disposable {
  // One check per member at a time; a save during a check queues one more
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();

  const check = (entry: CheckedOutMember): void => {
    if (running.has(entry.id)) {
      again.add(entry.id);
      return;
    }
    const run = (async () => {
      do {
        again.delete(entry.id);
        try {
          const status = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `IBM i: checking ${formatMemberName(entry)}…` },
            () => service.refreshRemoteStatus(entry)
          );
          outputChannel.appendLine(`[save] ${formatMemberPath(entry)}  saved on the IBM i → ${status}`);
        } catch (err: any) {
          outputChannel.appendLine(
            `[save] ${formatMemberPath(entry)}  status check after save failed: ${err.message ?? err}`
          );
        }
      } while (again.has(entry.id));
    })();
    running.set(entry.id, run);
    void run.finally(() => running.delete(entry.id));
  };

  return vscode.workspace.onDidSaveTextDocument((doc) => {
    if (doc.uri.scheme !== "member") {
      return;
    }
    const system = getSystemName();
    // /LIB/SRCFILE/MEMBER.EXT, or /ASP/LIB/SRCFILE/MEMBER.EXT: read from the end
    const parts = doc.uri.path.split("/").filter(Boolean);
    if (!system || parts.length < 3) {
      return;
    }
    const n = parts.length;
    const last = parts[n - 1];
    const dot = last.lastIndexOf(".");
    const memberName = dot > 0 ? last.substring(0, dot) : last;
    const entry = service.findEntry(system, parts[n - 3], parts[n - 2], memberName);
    if (entry) {
      check(entry);
    }
  });
}

/**
 * Watches the checkout folder for files created outside the extension (by
 * hand, a tool or an AI assistant) and offers to add them to the checkouts.
 */
class NewFileWatcher implements vscode.Disposable {
  private watcher: vscode.FileSystemWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private suspended = 0;
  private prompting = false;
  /** Files the user chose to ignore this session. */
  private readonly ignored = new Set<string>();

  constructor(private readonly service: CheckoutService) {
    this.restart();
  }

  restart(): void {
    this.watcher?.dispose();
    this.watcher = undefined;

    const config = vscode.workspace.getConfiguration("ibmi-checkout");
    if (!config.get<boolean>("watchForNewFiles", false)) {
      return;
    }

    // <root>/<system>/<LIB>/<SRCF>/<MBR>.<ext>
    this.watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.service.getCheckoutRoot(), "*/*/*/*"),
      false,
      true,
      true
    );
    this.watcher.onDidCreate(() => this.schedule());
  }

  /** Runs work that writes into the checkout folder without prompting about its files. */
  async suspendWhile<T>(work: () => Promise<T>): Promise<T> {
    this.suspended++;
    try {
      return await work();
    } finally {
      this.suspended--;
    }
  }

  private schedule(): void {
    // Debounced so a checkout has time to record its file in the index,
    // and a burst of new files produces a single prompt
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), 2000);
  }

  private async check(): Promise<void> {
    if (this.suspended > 0) {
      this.schedule();
      return;
    }
    if (this.prompting) {
      // "Add…" rescans, so files created meanwhile are picked up then
      return;
    }

    const { files } = await this.service.findUntrackedFiles();
    const fresh = files.filter((f) => !this.ignored.has(pathKey(f.uri.fsPath)));
    if (fresh.length === 0) {
      return;
    }

    this.prompting = true;
    try {
      const names = fresh
        .slice(0, 3)
        .map((f) => `${f.memberName}.${f.extension.toUpperCase()}`)
        .join(", ");
      const more = fresh.length > 3 ? ` and ${fresh.length - 3} more` : "";
      const choice = await vscode.window.showInformationMessage(
        `Found ${fresh.length} new file(s) in the checkout folder: ${names}${more}. Add them to your checkouts so they can be created on the IBM i?`,
        "Add…",
        "Ignore"
      );
      if (choice === "Add…") {
        await scanForNewFiles(this.service);
      } else if (choice === "Ignore") {
        for (const f of fresh) {
          this.ignored.add(pathKey(f.uri.fsPath));
        }
      }
    } finally {
      this.prompting = false;
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watcher?.dispose();
  }
}

function subscribeToConnectionEvents(
  treeProvider: CheckoutTreeProvider
): void {
  const instance = getInstance();
  if (!instance) {
    return;
  }

  try {
    instance.onEvent("connected", () => treeProvider.refresh());
    instance.onEvent("disconnected", () => treeProvider.refresh());
  } catch {
    // Code for i API may vary — connection events are optional
  }
}

function resolveMemberSelections(
  item: TreeItemType,
  allSelections?: TreeItemType[]
): Extract<TreeItemType, { kind: "member" }>[] {
  const selections = allSelections && allSelections.length > 1 ? allSelections : [item];
  return selections.filter(
    (s): s is Extract<TreeItemType, { kind: "member" }> => s?.kind === "member"
  );
}

/**
 * The message after refreshing several members. Lists only the counts that
 * aren't zero, most urgent first, e.g. "PAYROLL: 2 changed locally and on the
 * IBM i (use Merge Back), 3 with local changes only (ready to upload), 10 in sync."
 */
function showRefreshSummary(prefix: string, tally: RefreshTally): void {
  const { inSync, modified, remoteChanged, conflict, missing, localOnly, localMissing, errors, skipped } = tally;
  const parts: string[] = [];
  const add = (count: number, text: string) => {
    if (count > 0) {
      parts.push(`${count} ${text}`);
    }
  };
  add(errors, "couldn't be checked (see the IBM i Checkout output)");
  add(conflict, "changed locally and on the IBM i (use Merge Back)");
  add(remoteChanged, "changed on the IBM i only (re-checkout is safe)");
  add(modified, "with local changes only (ready to upload)");
  add(missing, "no longer on the IBM i");
  add(localMissing, "with the local file missing");
  add(localOnly, "new, not on the IBM i yet");
  add(inSync, "in sync");

  const checked = parts.length > 0 ? parts.join(", ") : "nothing was checked";
  const cancelled = skipped > 0 ? ` Cancelled: ${skipped} not checked.` : "";
  const everythingInSync = inSync > 0 && parts.length === 1;
  const text = everythingInSync
    ? `${prefix}: all ${inSync} in sync.${cancelled}`
    : `${prefix}: ${checked}.${cancelled}`;

  if (errors > 0 || conflict > 0 || missing > 0 || localMissing > 0) {
    vscode.window.showWarningMessage(text);
  } else {
    vscode.window.showInformationMessage(text);
  }
}

function registerCommands(
  context: vscode.ExtensionContext,
  service: CheckoutService,
  treeProvider: CheckoutTreeProvider,
  mergeHandler: MergeHandler,
  treeView: vscode.TreeView<TreeItemType>,
  newFileWatcher: NewFileWatcher
): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.checkoutMember",
      async (node: any, allSelections?: any[]) => {
        const selections = allSelections && allSelections.length > 1 ? allSelections : [node];
        const isBatch = selections.length > 1;

        if (!isBatch) {
          // Single item — existing behaviour
          try {
            const memberInfo = extractMemberInfo(node);
            if (!memberInfo) {
              outputChannel.appendLine(
                `[checkout] ERROR: Could not extract member info — raw node keys: ${node ? Object.keys(node).join(", ") : "null/undefined"}`
              );
              outputChannel.show();
              vscode.window.showErrorMessage(
                "Could not determine member details from selection. Check 'IBM i Checkout' output panel for details."
              );
              return;
            }
            await service.checkoutMember(
              memberInfo.library,
              memberInfo.sourceFile,
              memberInfo.memberName,
              memberInfo.extension,
              { memberText: memberInfo.text }
            );
          } catch (err: any) {
            if (err.message !== "Checkout cancelled") {
              outputChannel.appendLine(`Checkout error: ${err.message}`);
              outputChannel.appendLine(err.stack || "");
              outputChannel.show();
              vscode.window.showErrorMessage(`Checkout failed: ${err.message}`);
            }
          }
          return;
        }

        // Batch — multi-select
        const system = getSystemName();
        if (!system) {
          vscode.window.showErrorMessage("Not connected to IBM i.");
          return;
        }

        const memberInfoList = selections
          .map((s: any) => extractMemberInfo(s))
          .filter((m): m is NonNullable<ReturnType<typeof extractMemberInfo>> => m !== undefined);

        if (memberInfoList.length === 0) {
          vscode.window.showErrorMessage("Could not determine member details from the selection.");
          return;
        }

        await checkoutMembersBatch(service, system, memberInfoList, outputChannel);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.checkoutAllMembers",
      async (node: any) => {
        const sourceFileInfo = extractSourceFileInfo(node);
        if (!sourceFileInfo) {
          outputChannel.appendLine(
            `[checkout] ERROR: Could not extract source file info — raw node keys: ${node ? Object.keys(node).join(", ") : "null/undefined"}`
          );
          outputChannel.show();
          vscode.window.showErrorMessage(
            "Could not determine source file details from selection. Check 'IBM i Checkout' output panel for details."
          );
          return;
        }

        const system = getSystemName();
        if (!system) {
          vscode.window.showErrorMessage("Not connected to IBM i.");
          return;
        }

        let members;
        try {
          members = await listSourceFileMembers(sourceFileInfo.library, sourceFileInfo.sourceFile);
        } catch (err: any) {
          outputChannel.appendLine(`[checkout] Could not list members: ${err.message}`);
          vscode.window.showErrorMessage(
            `Could not list members of ${sourceFileInfo.library}/${sourceFileInfo.sourceFile}: ${err.message}`
          );
          return;
        }

        if (members.length === 0) {
          vscode.window.showInformationMessage(
            `${sourceFileInfo.library}/${sourceFileInfo.sourceFile} has no members.`
          );
          return;
        }

        const confirm = await vscode.window.showWarningMessage(
          `Check out all ${members.length} member(s) from ${sourceFileInfo.library}/${sourceFileInfo.sourceFile}?`,
          {
            modal: true,
            detail:
              "Downloading a large source file can take a considerable amount of time depending on the number and size of its members and your connection speed.",
          },
          "Check Out All"
        );
        if (confirm !== "Check Out All") {
          return;
        }

        const memberInfoList = members.map((m) => ({
          library: sourceFileInfo.library,
          sourceFile: sourceFileInfo.sourceFile,
          memberName: m.name,
          extension: (m.extension || "mbr").toLowerCase(),
          text: m.text ?? "",
        }));

        await checkoutMembersBatch(service, system, memberInfoList, outputChannel);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.openLocalFile",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        if (selections.length > 1) {
          const confirm = await vscode.window.showWarningMessage(
            `Open ${selections.length} local files in the editor?`,
            { modal: true },
            "Open"
          );
          if (confirm !== "Open") {
            return;
          }
        }

        const options: vscode.TextDocumentShowOptions | undefined =
          selections.length > 1 ? { preview: false } : undefined;

        for (const sel of selections) {
          try {
            // VS Code keeps a deleted file's text in memory while its tab is open,
            // so opening would just show that stale copy
            if (!(await fileExists(sel.entry.localPath))) {
              await promptMissingLocalFile(service, sel.entry);
              continue;
            }
            const doc = await vscode.workspace.openTextDocument(
              vscode.Uri.file(sel.entry.localPath)
            );
            await vscode.window.showTextDocument(doc, options);
          } catch (err: any) {
            vscode.window.showErrorMessage(
              `Could not open ${formatMemberPath(sel.entry)}: ${err.message}`
            );
          }
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.mergeBack",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        try {
          await mergeHandler.mergeBack(item.entry);
        } catch (err: any) {
          vscode.window.showErrorMessage(
            `Merge failed: ${err.message}`
          );
        }
      }
    )
  );

  // Right-click Compare: always the plain two-way diff, whatever threeWayMerge is set to
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithRemote",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        try {
          await mergeHandler.openTwoWayDiff(item.entry);
        } catch (err: any) {
          vscode.window.showErrorMessage(`Compare failed: ${err.message}`);
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.openRemoteFile",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        if (selections.length > 1) {
          const confirm = await vscode.window.showWarningMessage(
            `Open ${selections.length} remote files in the editor? This will contact the IBM i for each file.`,
            { modal: true },
            "Open"
          );
          if (confirm !== "Open") {
            return;
          }
        }

        const options: vscode.TextDocumentShowOptions | undefined =
          selections.length > 1 ? { preview: false } : undefined;

        for (const sel of selections) {
          const entry = sel.entry;
          const memberUri = vscode.Uri.from({
            scheme: "member",
            path: `/${entry.library}/${entry.sourceFile}/${entry.memberName}.${entry.extension.toUpperCase()}`,
          });
          try {
            const doc = await vscode.workspace.openTextDocument(memberUri);
            await vscode.window.showTextDocument(doc, options);
          } catch (err: any) {
            vscode.window.showErrorMessage(
              `Could not open remote member ${formatMemberPath(entry)}. It may no longer exist on the IBM i.`
            );
          }
        }
      }
    )
  );

  const uploadHandler = async (item: TreeItemType, allSelections?: TreeItemType[]) => {
    const selections = resolveMemberSelections(item, allSelections);
    if (selections.length > 0) {
      await uploadEntries(service, selections.map((s) => s.entry));
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.uploadToRemote", uploadHandler),
    vscode.commands.registerCommand("ibmi-checkout.createOnRemote", uploadHandler)
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.scanForNewFiles", async () => {
      try {
        await scanForNewFiles(service);
      } catch (err: any) {
        outputChannel.appendLine(`[scan] Error: ${err.message}`);
        vscode.window.showErrorMessage(`Scan for new files failed: ${err.message}`);
      }
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.recheckout",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        if (selections.length === 1) {
          const entry = selections[0].entry;
          const memberPath = formatMemberPath(entry);

          const confirm = await vscode.window.showWarningMessage(
            `Re-checkout ${memberPath} from the IBM i? This will overwrite your local copy and discard any local changes.`,
            { modal: true },
            "Re-checkout"
          );
          if (confirm !== "Re-checkout") {
            return;
          }

          try {
            await service.recheckout(entry);
            vscode.window.showInformationMessage(
              `Re-checked out ${memberPath} from IBM i.`
            );
          } catch (err: any) {
            vscode.window.showErrorMessage(
              `Re-checkout failed: ${err.message}`
            );
          }
          return;
        }

        const confirm = await vscode.window.showWarningMessage(
          `Re-checkout ${selections.length} members from the IBM i? This will overwrite your local copies and discard any local changes.`,
          { modal: true },
          "Re-checkout All"
        );
        if (confirm !== "Re-checkout All") {
          return;
        }

        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: "Re-checking out from IBM i...", cancellable: true },
          async (progress, token) => {
            let succeeded = 0;
            let errors = 0;
            let done = 0;
            const entries = selections.map((s) => s.entry);

            await mapWithLimit(entries, getParallelTransfers(), (entry) => service.recheckout(entry), {
              isCancelled: () => token.isCancellationRequested,
              onSettled: (index, result) => {
                const entry = entries[index];
                if (result.status === "skipped") {
                  return;
                }
                if (result.status === "fulfilled") {
                  succeeded++;
                } else {
                  errors++;
                  outputChannel.appendLine(
                    `[recheckout] Error for ${formatMemberPath(entry)}: ${(result.reason as any)?.message ?? result.reason}`
                  );
                }
                done++;
                progress.report({
                  message: `${formatMemberName(entry)} (${done}/${entries.length})`,
                  increment: 100 / entries.length,
                });
              },
            });
            const cancelled = token.isCancellationRequested && done < entries.length;

            if (cancelled) {
              vscode.window.showInformationMessage(
                `Re-checkout cancelled. ${succeeded}/${selections.length} member(s) re-checked out before cancelling.`
              );
            } else if (errors > 0) {
              vscode.window.showWarningMessage(
                `Re-checked out ${succeeded}/${selections.length} member(s) from IBM i. ${errors} error(s) — see IBM i Checkout output panel.`
              );
              outputChannel.show();
            } else {
              vscode.window.showInformationMessage(
                `Successfully re-checked out ${succeeded} member(s) from IBM i.`
              );
            }
          }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.refreshAllRemote",
      async () => {
        const system = getSystemName();
        if (!system) {
          return;
        }
        const entries = service.getEntriesForSystem(system);
        if (entries.length === 0) {
          vscode.window.showInformationMessage("No checkouts to refresh.");
          return;
        }

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Refreshing",
            cancellable: true,
          },
          async (progress, token) => {
            const tally = await service.refreshAllRemoteStatus(progress, token);
            showRefreshSummary("Refresh", tally);
          }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.refreshLibraryRemote",
      async (item: TreeItemType) => {
        if (item?.kind !== "library") {
          return;
        }
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Refreshing",
            cancellable: true,
          },
          async (progress, token) => {
            const tally = await service.refreshLibraryRemoteStatus(
              item.system,
              item.library,
              progress,
              token
            );
            showRefreshSummary(item.library, tally);
          }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.refreshSourceFileRemote",
      async (item: TreeItemType) => {
        if (item?.kind !== "sourceFile") {
          return;
        }
        const groupName = `${item.library}/${item.sourceFile}`;
        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Refreshing",
            cancellable: true,
          },
          async (progress, token) => {
            const tally = await service.refreshSourceFileRemoteStatus(
              item.system,
              item.library,
              item.sourceFile,
              progress,
              token
            );
            showRefreshSummary(groupName, tally);
          }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.runAction",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        if (selections.length > 1) {
          const confirm = await vscode.window.showWarningMessage(
            `Run action against ${selections.length} selected members?`,
            { modal: true },
            "Run"
          );
          if (confirm !== "Run") {
            return;
          }
        }

        if ((await offerToSaveUnsaved(selections.map((s) => s.entry), "Run Action")) === "cancel") {
          return;
        }

        for (const sel of selections) {
          const localUri = vscode.Uri.file(sel.entry.localPath);
          await vscode.commands.executeCommand(
            "code-for-ibmi.runAction",
            localUri
          );
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.refreshRemote",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        if (selections.length === 1) {
          const entry = selections[0].entry;
          try {
            const result = await service.refreshRemoteStatus(entry);
            const memberPath = formatMemberPath(entry);

            if (result === "in-sync") {
              vscode.window.showInformationMessage(
                `${memberPath} is in sync with the IBM i.`
              );
            } else if (result === "modified") {
              vscode.window.showInformationMessage(
                `${memberPath} has local changes only. The IBM i copy hasn't changed, so it's ready to upload.`
              );
            } else if (result === "remote-missing") {
              vscode.window.showErrorMessage(
                `${memberPath} does not exist on the remote IBM i. Your local copy is the only one left.`
              );
            } else if (result === "local-only") {
              vscode.window.showInformationMessage(
                `${memberPath} is not on the IBM i yet. Use Create on IBM i to add it.`
              );
            } else if (result === "local-missing") {
              await promptMissingLocalFile(service, entry);
            } else if (entry.localChanged === false) {
              // Only the IBM i changed: nothing local to lose
              const choice = await vscode.window.showInformationMessage(
                `${memberPath} changed on the IBM i only. Your local copy hasn't changed, so re-checkout is safe.`,
                "Re-checkout",
                "Show Differences"
              );
              if (choice === "Re-checkout") {
                await service.recheckout(entry);
                vscode.window.showInformationMessage(`Re-checked out ${memberPath} from IBM i.`);
              } else if (choice === "Show Differences") {
                await mergeHandler.openTwoWayDiff(entry);
              }
            } else {
              const choice = await vscode.window.showWarningMessage(
                `${memberPath} changed locally and on the IBM i.`,
                {
                  detail:
                    "Re-checkout will discard your local changes. Use Merge Back to review and combine the differences instead.",
                },
                "Merge Back",
                "Re-checkout (discard local changes)",
                "Cancel"
              );
              if (choice === "Re-checkout (discard local changes)") {
                await service.recheckout(entry);
                vscode.window.showInformationMessage(
                  `Re-checked out ${memberPath} from IBM i.`
                );
              } else if (choice === "Merge Back") {
                await mergeHandler.mergeBack(entry);
              }
            }
          } catch (err: any) {
            vscode.window.showErrorMessage(
              `Refresh failed: ${err.message}`
            );
          }
          return;
        }

        const confirm = await vscode.window.showWarningMessage(
          `Refresh remote status for ${selections.length} selected members? This will contact the IBM i for each one.`,
          { modal: true },
          "Refresh"
        );
        if (confirm !== "Refresh") {
          return;
        }

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Refreshing",
            cancellable: true,
          },
          async (progress, token) => {
            const entries = selections.map((s) => s.entry);
            const tally = await service.refreshEntries(entries, progress, token);
            showRefreshSummary("Refresh", tally);
          }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.discardCheckout",
      async (item: TreeItemType, allSelections?: TreeItemType[]) => {
        const selections = resolveMemberSelections(item, allSelections);
        if (selections.length === 0) {
          return;
        }

        const entries = selections.map((s) => s.entry);

        if (entries.length === 1) {
          try {
            await service.discardCheckout(entries[0]);
          } catch (err: any) {
            vscode.window.showErrorMessage(
              `Discard failed: ${err.message}`
            );
          }
          return;
        }

        const confirm = await vscode.window.showWarningMessage(
          `Delete ${entries.length} checked-out members and remove them from checkouts?`,
          {
            modal: true,
            detail: "Make sure you've already merged any changes back to the IBM i.",
          },
          "Delete"
        );
        if (confirm !== "Delete") {
          return;
        }

        try {
          await service.discardEntries(entries);
        } catch (err: any) {
          vscode.window.showErrorMessage(
            `Discard failed: ${err.message}`
          );
        }
      }
    )
  );

  let selectedForCompare: { entry: import("./types").CheckedOutMember } | undefined;

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.revealInExplorer",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        await vscode.commands.executeCommand(
          "revealFileInOS",
          vscode.Uri.file(item.entry.localPath)
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.selectForCompare",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        selectedForCompare = { entry: item.entry };
        await vscode.commands.executeCommand("setContext", "ibmi-checkout:hasCompareSelection", true);
        treeProvider.refresh();
        vscode.window.setStatusBarMessage(
          `Selected for compare: ${item.entry.memberName}.${item.entry.extension.toUpperCase()}`,
          3000
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithActive",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        const rightUri = vscode.window.activeTextEditor?.document.uri;
        if (!rightUri) {
          vscode.window.showErrorMessage("No active editor to compare with.");
          return;
        }
        const localUri = vscode.Uri.file(item.entry.localPath);
        await vscode.commands.executeCommand(
          "vscode.diff",
          localUri,
          rightUri,
          `${formatMemberName(item.entry)} ↔ Active File`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithSelected",
      async (item: TreeItemType) => {
        if (item?.kind !== "member" || !selectedForCompare) {
          return;
        }
        const leftUri = vscode.Uri.file(selectedForCompare.entry.localPath);
        const rightUri = vscode.Uri.file(item.entry.localPath);
        const leftLabel = `${selectedForCompare.entry.memberName}.${selectedForCompare.entry.extension.toUpperCase()}`;
        const rightLabel = `${formatMemberName(item.entry)}`;
        await vscode.commands.executeCommand(
          "vscode.diff",
          leftUri,
          rightUri,
          `${leftLabel} ↔ ${rightLabel}`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithLocalFile",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        const picks = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: "Compare",
        });
        if (!picks?.length) {
          return;
        }
        const localUri = vscode.Uri.file(item.entry.localPath);
        await vscode.commands.executeCommand(
          "vscode.diff",
          localUri,
          picks[0],
          `${formatMemberName(item.entry)} ↔ Local File`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithIfsFile",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        const ifsPath = await vscode.window.showInputBox({
          prompt: "Enter the IFS file path (requires active IBM i connection)",
          placeHolder: "/home/user/file.rpgle",
        });
        if (!ifsPath?.trim()) {
          return;
        }
        const ifsUri = vscode.Uri.from({ scheme: "streamfile", path: ifsPath.trim() });
        const localUri = vscode.Uri.file(item.entry.localPath);
        await vscode.commands.executeCommand(
          "vscode.diff",
          localUri,
          ifsUri,
          `${formatMemberName(item.entry)} ↔ IFS`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.compareWithMember",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        const entry = item.entry;
        const defaultValue = `${entry.library}/${entry.sourceFile}/${entry.memberName}.${entry.extension.toUpperCase()}`;
        const input = await vscode.window.showInputBox({
          prompt: "Enter member path (LIBRARY/FILE/NAME.EXT or ASP/LIBRARY/FILE/NAME.EXT)",
          placeHolder: "MYLIB/QRPGLESRC/MYPROG.RPGLE",
          value: defaultValue,
        });
        if (!input?.trim()) {
          return;
        }
        const parts = input.trim().toUpperCase().split("/");
        let memberUri: vscode.Uri;
        if (parts.length === 3) {
          memberUri = vscode.Uri.from({ scheme: "member", path: `/${parts[0]}/${parts[1]}/${parts[2]}` });
        } else if (parts.length === 4) {
          memberUri = vscode.Uri.from({ scheme: "member", path: `/${parts[0]}/${parts[1]}/${parts[2]}/${parts[3]}` });
        } else {
          vscode.window.showErrorMessage("Invalid member path. Use format: LIBRARY/FILE/NAME.EXT");
          return;
        }
        const localUri = vscode.Uri.file(entry.localPath);
        await vscode.commands.executeCommand(
          "vscode.diff",
          localUri,
          memberUri,
          `${entry.memberName}.${entry.extension.toUpperCase()} ↔ Member`
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "ibmi-checkout.copyMemberPath",
      async (item: TreeItemType) => {
        if (item?.kind !== "member") {
          return;
        }
        const path = formatQsysPath(item.entry);
        await vscode.env.clipboard.writeText(path);
        vscode.window.showInformationMessage(`Copied: ${path}`);
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.refreshView", () => {
      treeProvider.refresh();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.expandAll", async () => {
      const roots = treeProvider.getChildren();
      for (const root of roots) {
        await treeView.reveal(root, { expand: 2, select: false, focus: false });
      }
    })
  );

  const updateSearchState = () => {
    const term = treeProvider.getSearchTerm();
    vscode.commands.executeCommand(
      "setContext",
      "ibmi-checkout:searchActive",
      term.length > 0
    );
    if (term) {
      const count = treeProvider.getFilteredCount();
      treeView.message = `Filtering by "${term}" — ${count} match${count === 1 ? "" : "es"}`;
    } else {
      treeView.message = undefined;
    }
  };

  const applySearchTerm = async (value: string) => {
    treeProvider.setSearchTerm(value);
    updateSearchState();

    // TreeItem.collapsibleState only sets a node's state the first time it
    // renders — VS Code caches expand/collapse per node after that, so
    // toggling collapsibleState alone won't reopen a node that was already
    // collapsed once. Force matching groups open explicitly instead.
    if (value) {
      const roots = treeProvider.getChildren();
      for (const root of roots) {
        await treeView.reveal(root, { expand: 2, select: false, focus: false });
      }
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.search", () => {
      const previousTerm = treeProvider.getSearchTerm();
      let accepted = false;

      const input = vscode.window.createInputBox();
      input.title = "Search Checked Out Members";
      input.placeholder = "Filter by member name";
      input.value = previousTerm;

      input.onDidChangeValue((value) => {
        void applySearchTerm(value);
      });

      input.onDidAccept(() => {
        accepted = true;
        input.hide();
      });

      input.onDidHide(() => {
        if (!accepted) {
          void applySearchTerm(previousTerm);
        }
        input.dispose();
      });

      input.show();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.clearSearch", () => {
      treeProvider.setSearchTerm("");
      updateSearchState();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("ibmi-checkout.moveCheckoutFolder", async () => {
      try {
        await newFileWatcher.suspendWhile(() => moveCheckoutFolder(service));
      } catch (err: any) {
        outputChannel.appendLine(`[move] Error: ${err.message}`);
        vscode.window.showErrorMessage(`Move checkout folder failed: ${err.message}`);
      }
    })
  );
}

async function moveCheckoutFolder(service: CheckoutService): Promise<void> {
  const currentRoot = service.getCheckoutRoot();
  const picked = await vscode.window.showOpenDialog({
    title: "Choose the new checkout folder",
    defaultUri: currentRoot,
    canSelectFolders: true,
    canSelectFiles: false,
    canSelectMany: false,
    openLabel: "Use This Folder",
  });
  if (!picked || picked.length === 0) {
    return;
  }
  const newRoot = picked[0];

  // Includes entries left behind in older folders, so a move also consolidates them
  const toMove = service
    .getAllEntries()
    .filter((e) => !isSamePath(vscode.Uri.file(e.localPath), service.buildLocalUri(e, newRoot)));

  if (toMove.length === 0) {
    await updateLocalFolderSetting(newRoot);
    vscode.window.showInformationMessage(
      isSamePath(newRoot, currentRoot)
        ? `Checkouts are already stored in ${newRoot.fsPath}.`
        : `New checkouts will be stored in ${newRoot.fsPath}.`
    );
    return;
  }

  const confirm = await vscode.window.showWarningMessage(
    `Move ${toMove.length} checked-out member(s) to ${newRoot.fsPath}?`,
    {
      modal: true,
      detail: "Each file is copied to the new folder and then removed from the old one. The Local Folder setting is updated to the new folder.",
    },
    "Move"
  );
  if (confirm !== "Move") {
    return;
  }

  // Unsaved edits would be lost once the old file is deleted
  const moveKeys = new Set(toMove.map((e) => pathKey(e.localPath)));
  const dirtyDocs = vscode.workspace.textDocuments.filter(
    (d) => d.isDirty && moveKeys.has(pathKey(d.uri.fsPath))
  );
  let entries = toMove;
  if (dirtyDocs.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${dirtyDocs.length} of these files have unsaved changes.`,
      { modal: true, detail: "Save them and move them, or leave them where they are for now?" },
      "Save and Move",
      "Skip Them"
    );
    if (!choice) {
      return;
    }
    if (choice === "Save and Move") {
      for (const doc of dirtyDocs) {
        await doc.save();
      }
    } else {
      const dirtyKeys = new Set(dirtyDocs.map((d) => pathKey(d.uri.fsPath)));
      entries = entries.filter((e) => !dirtyKeys.has(pathKey(e.localPath)));
    }
  }

  let overwriteExisting = false;
  const existing: string[] = [];
  for (const entry of entries) {
    try {
      await vscode.workspace.fs.stat(service.buildLocalUri(entry, newRoot));
      existing.push(formatMemberPath(entry));
    } catch {
      // nothing there yet
    }
  }
  if (existing.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${existing.length} file(s) already exist in the new folder.`,
      {
        modal: true,
        detail: `${existing.slice(0, 10).join("\n")}${existing.length > 10 ? "\n…" : ""}\n\nOverwrite them with the checked-out copies, or skip those members?`,
      },
      "Overwrite",
      "Skip Them"
    );
    if (!choice) {
      return;
    }
    overwriteExisting = choice === "Overwrite";
  }

  // Remember which moved files were open so they can be reopened from the new folder
  const openTabs = new Map<string, vscode.Tab[]>();
  for (const tab of vscode.window.tabGroups.all.flatMap((g) => g.tabs)) {
    if (tab.input instanceof vscode.TabInputText) {
      const key = pathKey(tab.input.uri.fsPath);
      openTabs.set(key, [...(openTabs.get(key) ?? []), tab]);
    }
  }

  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Moving checkouts" },
    (progress) => service.relocateCheckouts(entries, newRoot, overwriteExisting, progress)
  );

  await updateLocalFolderSetting(newRoot);

  for (const { from, to } of result.moved) {
    const tabs = openTabs.get(pathKey(from.fsPath));
    if (!tabs) {
      continue;
    }
    const viewColumn = tabs[0].group.viewColumn;
    await vscode.window.tabGroups.close(tabs);
    await vscode.window.showTextDocument(to, { viewColumn, preview: false, preserveFocus: true });
  }

  outputChannel.appendLine(
    `[move] Moved ${result.moved.length} checkout(s) to ${newRoot.fsPath}` +
      (result.missing.length ? `; ${result.missing.length} had no local file` : "") +
      (result.skipped.length ? `; skipped ${result.skipped.length} already in the new folder` : "") +
      (result.failed.length ? `; ${result.failed.length} failed` : "")
  );
  for (const { entry, error } of result.failed) {
    outputChannel.appendLine(`[move]   ${formatMemberPath(entry)}: ${error}`);
  }

  const movedCount = result.moved.length + result.missing.length;
  const skippedCount = toMove.length - entries.length + result.skipped.length;
  if (result.failed.length > 0) {
    outputChannel.show();
    vscode.window.showWarningMessage(
      `Moved ${movedCount} checkout(s); ${result.failed.length} could not be moved and still use their old location. See the 'IBM i Checkout' output for details.`
    );
  } else if (skippedCount > 0) {
    vscode.window.showInformationMessage(
      `Moved ${movedCount} checkout(s) to ${newRoot.fsPath}; ${skippedCount} skipped and still use their old location.`
    );
  } else {
    vscode.window.showInformationMessage(
      `Moved ${movedCount} checkout(s) to ${newRoot.fsPath}.`
    );
  }
}

/** Writes the setting at the scope it's already defined in, so a workspace value isn't shadowed. */
async function updateLocalFolderSetting(folder: vscode.Uri): Promise<void> {
  const config = vscode.workspace.getConfiguration("ibmi-checkout");
  const inspected = config.inspect<string>("localFolder");
  const target =
    inspected?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await config.update("localFolder", folder.fsPath, target);
}

/**
 * The source check results for the upload confirmation, or undefined when
 * there's nothing to say. Member names are left out for a single member,
 * since the message already names it.
 */
function describeSourceChecks(
  entries: CheckedOutMember[],
  results: SourceCheckResult[]
): string | undefined {
  const MAX_LINES = 15;
  const single = entries.length === 1;
  const out: string[] = [];
  let problemMembers = 0;
  let uncheckedMembers = 0;

  results.forEach((result, i) => {
    const entry = entries[i];
    const ccsid = result.layout?.ccsid ?? 0;
    if (result.problems.length > 0) {
      problemMembers++;
      if (!single) {
        out.push(`${formatMemberPath(entry)}:`);
      }
      for (const p of result.problems) {
        out.push(`${single ? "" : "  "}• ${describeProblem(p, ccsid)}`);
      }
    }
    if (result.unchecked) {
      uncheckedMembers++;
      out.push(
        single
          ? `The pre-upload check couldn't run fully: ${result.unchecked}.`
          : `${formatMemberPath(entry)}: the check couldn't run fully: ${result.unchecked}.`
      );
    }
  });

  if (out.length === 0) {
    return undefined;
  }
  const shown = out.length > MAX_LINES ? [...out.slice(0, MAX_LINES), "…"] : out;
  const intro =
    problemMembers > 0
      ? "Possible problems found. You can still upload; afterwards the member is read back and anything cut off or replaced is reported."
      : "You can still upload; afterwards the member is read back and anything cut off or replaced is reported.";
  if (uncheckedMembers > 0 || problemMembers > 0) {
    outputChannel.appendLine(`[check] ${out.join("\n[check] ")}`);
  }
  return `${intro}\n\n${shown.join("\n")}`;
}

/**
 * Uploads local copies to the IBM i, creating members that aren't there yet.
 * Checks the source first (long lines, characters the CCSID can't store) and warns.
 */
async function uploadEntries(service: CheckoutService, entries: CheckedOutMember[]): Promise<void> {
  // Before the source check, which reads the saved files
  const saved = await offerToSaveUnsaved(entries, "Upload");
  if (saved === "cancel") {
    return;
  }
  const unsavedNote =
    saved === "unsaved"
      ? " Your unsaved changes were not included. Save the file and upload again to send them."
      : "";

  const toCreate = entries.filter((e) => service.needsRemoteCreate(e));

  // Source check: long lines and characters the CCSID can't store. Warns only;
  // the upload's read-back afterwards is the backstop.
  const layouts = new Map<string, Promise<SourceLayout>>();
  const checks = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: "IBM i: checking source…" },
    () => mapWithLimit(entries, getParallelTransfers(), (entry) => service.checkSource(entry, layouts))
  );
  const sourceCheckDetail = describeSourceChecks(
    entries,
    checks.map((c) => (c.status === "fulfilled" ? c.value : { problems: [], unchecked: "the check failed" }))
  );

  // Only mentioned when source dates are off, since that's the surprising case
  const sourceDates = sourceDatesSupported();
  const datesNote = sourceDates
    ? ""
    : " Source dates are not turned on for this connection in Code for IBM i, so all source dates will be reset.";
  const mergeHandler = getMergeHandler();

  if (entries.length === 1) {
    const entry = entries[0];
    const memberPath = formatMemberPath(entry);
    const creating = toCreate.length === 1;

    // A plain upload goes straight ahead; the confirmation is only for creating
    // a member, source problems, or source dates being reset
    if (creating || sourceCheckDetail || !sourceDates) {
      const action = creating ? "Create and Upload" : "Upload";
      const confirm = await vscode.window.showWarningMessage(
        creating
          ? `Create ${memberPath} on the IBM i and upload your local copy?`
          : `Upload local copy of ${memberPath} to the IBM i? This replaces the remote member.${datesNote}`,
        { modal: true, detail: sourceCheckDetail },
        action
      );
      if (confirm !== action) {
        return;
      }
    }

    try {
      // Status-bar spinner, like Code for IBM i's "Saving"
      const result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: `IBM i: ${formatMemberName(entry)}` },
        (progress) =>
          service.uploadToRemote(entry, askAboutRemoteChanges, (step) =>
            progress.report({ message: step })
          )
      );
      switch (result.outcome) {
        case "uploaded":
          if (result.verifyProblem) {
            outputChannel.show();
            vscode.window.showWarningMessage(
              `Uploaded ${memberPath}, but the IBM i copy doesn't match your local file: ${result.verifyProblem}. Your local file was not changed.`
            );
          } else {
            vscode.window.showInformationMessage(
              creating
                ? `Created ${memberPath} on the IBM i.`
                : `Uploaded ${memberPath} to IBM i${result.sourceDates ? " (source dates kept)" : ""}.${unsavedNote}`
            );
          }
          await resyncAfterUpload(service, [entry]);
          break;
        case "unchanged":
          vscode.window.showInformationMessage(
            `${memberPath} on the IBM i already matches your saved local file. Nothing was uploaded.${unsavedNote}`
          );
          await resyncAfterUpload(service, [entry]);
          break;
        case "review":
          await mergeHandler.mergeBack(entry);
          break;
        case "cancelled":
          break;
      }
    } catch (err: any) {
      outputChannel.appendLine(`[upload] Error for ${memberPath}: ${err.message}`);
      vscode.window.showErrorMessage(
        `Upload failed: ${err.message}`
      );
    }
    return;
  }

  const createNote =
    toCreate.length > 0 ? ` ${toCreate.length} of them will be created as new members.` : "";
  const confirm = await vscode.window.showWarningMessage(
    `Upload ${entries.length} local files to the IBM i? This replaces the remote members.${datesNote}${createNote}`,
    {
      modal: true,
      detail: [
        "Members that were changed on the IBM i since you checked them out will be asked about one at a time.",
        sourceCheckDetail,
      ]
        .filter(Boolean)
        .join("\n\n"),
    },
    "Upload All"
  );
  if (confirm !== "Upload All") {
    return;
  }

  const toDiff: CheckedOutMember[] = [];
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Uploading to IBM i...", cancellable: true },
    async (progress, token) => {
      let uploaded = 0;
      let unchanged = 0;
      let skipped = 0;
      let mismatched = 0;
      let errors = 0;
      let cancelled = false;

      for (let i = 0; i < entries.length; i++) {
        if (token.isCancellationRequested) {
          cancelled = true;
          break;
        }
        const entry = entries[i];
        const label = `${formatMemberName(entry)} (${i + 1}/${entries.length})`;
        progress.report({ message: label });
        try {
          const result = await service.uploadToRemote(entry, askAboutRemoteChanges, (step) =>
            progress.report({ message: `${label} — ${step}` })
          );
          switch (result.outcome) {
            case "uploaded":
              uploaded++;
              if (result.verifyProblem) {
                mismatched++;
                outputChannel.appendLine(
                  `[upload] ${formatMemberPath(entry)}: IBM i copy doesn't match the local file: ${result.verifyProblem}`
                );
              }
              break;
            case "unchanged":
              unchanged++;
              break;
            case "review":
              skipped++;
              toDiff.push(entry);
              break;
            case "cancelled":
              skipped++;
              break;
          }
        } catch (err: any) {
          errors++;
          outputChannel.appendLine(`[upload] Error for ${formatMemberPath(entry)}: ${err.message}`);
        }
      }

      const parts = [`Uploaded ${uploaded}/${entries.length} member(s) to IBM i.`];
      if (unchanged > 0) {
        parts.push(`${unchanged} already matched and weren't uploaded.`);
      }
      if (unsavedNote) {
        parts.push("Unsaved changes were not included.");
      }
      if (skipped > 0) {
        parts.push(`${skipped} changed on the IBM i and were skipped.`);
      }
      if (mismatched > 0) {
        parts.push(`${mismatched} don't match your local copy after uploading.`);
      }
      if (errors > 0) {
        parts.push(`${errors} error(s).`);
      }
      if (cancelled) {
        parts.unshift("Upload cancelled.");
      }
      if (mismatched > 0 || errors > 0) {
        parts.push("See the IBM i Checkout output panel.");
        outputChannel.show();
        vscode.window.showWarningMessage(parts.join(" "));
      } else {
        vscode.window.showInformationMessage(parts.join(" "));
      }
    }
  );

  await resyncAfterUpload(
    service,
    entries.filter((e) => !toDiff.includes(e))
  );

  if (toDiff.length > 0 && threeWayMergeEnabled()) {
    // One merge editor at a time: the next is offered when the previous closes
    const names = toDiff.map((e) => formatMemberName(e));
    const choice = await vscode.window.showWarningMessage(
      `${toDiff.length} member(s) changed on the IBM i and weren't uploaded: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""}`,
      "Merge Next"
    );
    if (choice === "Merge Next") {
      await mergeHandler.mergeEach(toDiff);
    }
    return;
  }

  for (const entry of toDiff) {
    try {
      await mergeHandler.mergeBack(entry);
    } catch (err: any) {
      vscode.window.showErrorMessage(`Couldn't open the diff for ${formatMemberPath(entry)}: ${err.message}`);
    }
  }
}

/**
 * Runs the same check as Refresh Remote Status on members just uploaded, so
 * the panel shows their real status (in sync, or still modified).
 */
async function resyncAfterUpload(service: CheckoutService, entries: CheckedOutMember[]): Promise<void> {
  if (entries.length === 0) {
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: "IBM i: checking status…" },
      () => service.refreshEntries(entries)
    );
  } catch (err: any) {
    outputChannel.appendLine(`[upload] Status check after upload failed: ${err.message ?? err}`);
  }
}

/** Open editors for these checkouts' local files that have unsaved edits. */
function unsavedDocuments(entries: CheckedOutMember[]): vscode.TextDocument[] {
  return vscode.workspace.textDocuments.filter(
    (doc) =>
      doc.isDirty &&
      doc.uri.scheme === "file" &&
      entries.some((entry) => isSamePath(doc.uri, vscode.Uri.file(entry.localPath)))
  );
}

/**
 * Before an action that works from the local files on disk, offers to save any
 * of them with unsaved edits. Returns "cancel" if the user backs out, and
 * "unsaved" if they chose to go ahead without saving.
 */
async function offerToSaveUnsaved(
  entries: CheckedOutMember[],
  action: string
): Promise<"ok" | "unsaved" | "cancel"> {
  const dirty = unsavedDocuments(entries);
  if (dirty.length === 0) {
    return "ok";
  }

  const names = dirty.map((doc) => doc.uri.path.split("/").pop() ?? doc.uri.fsPath);
  const saveLabel = `Save and ${action}`;
  const skipLabel = `${action} Without Saving`;
  const choice = await vscode.window.showWarningMessage(
    dirty.length === 1
      ? `${names[0]} has unsaved changes.`
      : `${dirty.length} files have unsaved changes.`,
    {
      modal: true,
      detail:
        (dirty.length > 1 ? `${names.slice(0, 10).join("\n")}${names.length > 10 ? "\n…" : ""}\n\n` : "") +
        `${action} uses the saved file, so unsaved changes won't be included unless you save first.`,
    },
    saveLabel,
    skipLabel
  );

  if (choice === skipLabel) {
    return "unsaved";
  }
  if (choice !== saveLabel) {
    return "cancel";
  }

  for (const doc of dirty) {
    if (!(await doc.save())) {
      vscode.window.showErrorMessage(`Couldn't save ${doc.uri.fsPath}. Nothing was done.`);
      return "cancel";
    }
  }
  return "ok";
}

/**
 * Asked when a member changed on the IBM i since it was checked out or last
 * uploaded. Overwriting needs a second confirmation.
 */
async function askAboutRemoteChanges(entry: CheckedOutMember): Promise<RemoteChangedChoice> {
  const memberPath = formatMemberPath(entry);
  // With three-way merge on, Merge opens the merge editor, and saving it is the upload
  const review = threeWayMergeEnabled() ? "Merge" : "Show Differences";
  const reviewDetail = threeWayMergeEnabled()
    ? "Merge opens the merge editor. Tick the IBM i changes you want and save: that updates both the IBM i and your local copy."
    : "Show Differences opens your local copy next to the IBM i member. Nothing is uploaded.";
  const choice = await vscode.window.showWarningMessage(
    `${memberPath} has been changed on the IBM i since you checked it out or last uploaded it.`,
    {
      modal: true,
      detail:
        `${reviewDetail}\n\n` +
        "Overwrite Anyway replaces the IBM i version with your local copy, and the changes made on the IBM i will be lost.",
    },
    review,
    "Overwrite Anyway"
  );
  if (choice === review) {
    return "review";
  }
  if (choice !== "Overwrite Anyway") {
    return "cancel";
  }

  const confirm = await vscode.window.showWarningMessage(
    `Overwrite ${memberPath} on the IBM i with your local copy?`,
    {
      modal: true,
      detail: "The changes made on the IBM i since your checkout or last upload will be lost. This can't be undone.",
    },
    "Overwrite"
  );
  return confirm === "Overwrite" ? "overwrite" : "cancel";
}

async function fileExists(fsPath: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
    return true;
  } catch {
    return false;
  }
}

/** Offers ways to deal with a checkout whose local file is gone. */
async function promptMissingLocalFile(service: CheckoutService, entry: CheckedOutMember): Promise<void> {
  const memberPath = formatMemberPath(entry);
  // The text may still be open in an editor tab, e.g. after an accidental rename or delete
  const openDoc = vscode.workspace.textDocuments.find((d) =>
    isSamePath(d.uri, vscode.Uri.file(entry.localPath))
  );
  // An empty baseline means the member was never on the IBM i, so there's nothing to download
  const canRecheckout = entry.remoteHashAtCheckout !== "";

  const RESTORE = "Restore from Open Editor";
  const RECHECKOUT = "Re-checkout from IBM i";
  const REMOVE = "Remove from Checkouts";
  const choice = await vscode.window.showWarningMessage(
    `The local file for ${memberPath} is missing.`,
    {
      modal: true,
      detail: `${entry.localPath}\n\nIt may have been renamed, moved or deleted.${
        openDoc ? " Its contents are still open in an editor and can be saved back." : ""
      }`,
    },
    ...[openDoc ? RESTORE : undefined, canRecheckout ? RECHECKOUT : undefined, REMOVE].filter(
      (c): c is string => c !== undefined
    )
  );

  try {
    if (choice === RESTORE && openDoc) {
      const fileUri = vscode.Uri.file(entry.localPath);
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(fileUri, ".."));
      await vscode.workspace.fs.writeFile(fileUri, Buffer.from(openDoc.getText(), "utf-8"));
      await vscode.window.showTextDocument(fileUri);
      const status = await service.refreshRemoteStatus(entry);
      vscode.window.showInformationMessage(`Restored ${memberPath} (${status}).`);
    } else if (choice === RECHECKOUT) {
      await service.recheckout(entry);
      vscode.window.showInformationMessage(`Re-checked out ${memberPath} from IBM i.`);
    } else if (choice === REMOVE) {
      await service.discardEntries([entry]);
      vscode.window.showInformationMessage(`Removed ${memberPath} from your checkouts.`);
    }
  } catch (err: any) {
    vscode.window.showErrorMessage(`${choice} failed: ${err.message}`);
  }
}

/** Finds files in the checkout folder that aren't checked out and lets the user add them. */
async function scanForNewFiles(service: CheckoutService): Promise<void> {
  if (!getSystemName()) {
    vscode.window.showErrorMessage("Not connected to IBM i.");
    return;
  }

  const { files, skipped } = await service.findUntrackedFiles();

  for (const { uri, reason } of skipped) {
    outputChannel.appendLine(`[scan] Skipped ${uri.fsPath}: ${reason}`);
  }
  const skippedNote =
    skipped.length > 0
      ? ` ${skipped.length} file(s) couldn't be added — see the 'IBM i Checkout' output for details.`
      : "";

  if (files.length === 0) {
    if (skipped.length > 0) {
      outputChannel.show();
      vscode.window.showWarningMessage(`No new files could be added.${skippedNote}`);
    } else {
      vscode.window.showInformationMessage("No new files found in the checkout folder.");
    }
    return;
  }

  const picked = await vscode.window.showQuickPick(
    files.map((file) => ({
      label: `${file.memberName}.${file.extension.toUpperCase()}`,
      description: file.replaces
        ? `${file.library}/${file.sourceFile} — replaces missing ${file.replaces.localPath}`
        : `${file.library}/${file.sourceFile}`,
      detail: file.uri.fsPath,
      picked: true,
      file,
    })),
    {
      canPickMany: true,
      title: "Add New Files to Checkouts",
      placeHolder: "Select the files to add. They'll be created on the IBM i when you upload them.",
    }
  );
  if (!picked || picked.length === 0) {
    return;
  }

  const { added, relinked } = await service.adoptLocalFiles(
    picked.map((p): UntrackedFile => p.file)
  );
  if (skipped.length > 0) {
    outputChannel.show();
  }

  const parts = [
    added.length > 0 ? `Added ${added.length} new member(s) to your checkouts.` : "",
    relinked.length > 0
      ? `Re-linked ${relinked.length} checkout(s) whose local file was missing; refresh them to check their status.`
      : "",
  ].filter(Boolean);
  // Re-linked members already exist on the IBM i, so only brand-new ones are offered for creation
  const newMembers = [...added, ...relinked].filter((e) => service.needsRemoteCreate(e));
  const choice = await vscode.window.showInformationMessage(
    `${parts.join(" ")}${skippedNote}`,
    ...(newMembers.length > 0 ? ["Create on IBM i Now"] : [])
  );
  if (choice === "Create on IBM i Now") {
    await uploadEntries(service, newMembers);
  }
}

async function checkoutMembersBatch(
  service: CheckoutService,
  system: string,
  memberInfoList: { library: string; sourceFile: string; memberName: string; extension: string; text?: string }[],
  outputChannel: vscode.OutputChannel
): Promise<void> {
  const alreadyCheckedOut = memberInfoList.filter(
    (m) => service.findEntry(system, m.library, m.sourceFile, m.memberName)
  );

  let redownloadBehavior: "skip" | "force" = "force";
  if (alreadyCheckedOut.length > 0) {
    const choice = await vscode.window.showWarningMessage(
      `${alreadyCheckedOut.length} of ${memberInfoList.length} selected member(s) are already checked out. What would you like to do?`,
      "Re-download All",
      "Skip Existing",
      "Cancel"
    );
    if (!choice || choice === "Cancel") {
      return;
    }
    redownloadBehavior = choice === "Re-download All" ? "force" : "skip";
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "Checking out members...", cancellable: true },
    async (progress, token) => {
      let succeeded = 0;
      let errors = 0;
      let done = 0;
      const total = memberInfoList.length;

      // Several at a time (parallelTransfers setting). No prompts happen in
      // here: the re-download question was answered above.
      await mapWithLimit(
        memberInfoList,
        getParallelTransfers(),
        (m) =>
          service.checkoutMember(m.library, m.sourceFile, m.memberName, m.extension, {
            redownloadBehavior,
            suppressAutoOpen: true,
            memberText: m.text,
          }),
        {
          isCancelled: () => token.isCancellationRequested,
          onSettled: (index, result) => {
            const m = memberInfoList[index];
            if (result.status === "skipped") {
              return;
            }
            if (result.status === "fulfilled") {
              succeeded++;
            } else {
              const message = (result.reason as any)?.message ?? String(result.reason);
              if (message !== "Checkout cancelled") {
                errors++;
                outputChannel.appendLine(`[checkout] Error for ${m.library}/${m.sourceFile}(${formatMemberName(m)}): ${message}`);
              }
            }
            done++;
            progress.report({ message: `${formatMemberName(m)} (${done}/${total})`, increment: 100 / total });
          },
        }
      );
      const cancelled = token.isCancellationRequested && done < total;

      if (cancelled) {
        vscode.window.showInformationMessage(
          `Checkout cancelled. ${succeeded}/${memberInfoList.length} member(s) checked out from ${system} before cancelling.`
        );
      } else if (errors > 0) {
        vscode.window.showWarningMessage(
          `Checked out ${succeeded}/${memberInfoList.length} members from ${system}. ${errors} error(s) — see IBM i Checkout output panel.`
        );
        outputChannel.show();
      } else {
        vscode.window.showInformationMessage(
          `Checked out ${succeeded} member(s) from ${system}.`
        );
      }
    }
  );
}

function extractSourceFileInfo(node: any): { library: string; sourceFile: string } | undefined {
  if (!node) {
    return undefined;
  }

  // Pattern 1: Code for i SPF tree item — node.object has library/name
  if (node.object?.library && node.object?.name) {
    return { library: node.object.library, sourceFile: node.object.name };
  }

  // Pattern 2: node.path is "LIBRARY/FILE"
  if (typeof node.path === "string") {
    const parts = node.path.split("/").filter(Boolean);
    if (parts.length === 2) {
      return { library: parts[0], sourceFile: parts[1] };
    }
  }

  // Pattern 3: resourceUri — scheme "object", path "/LIBRARY/FILE.TYPE"
  if (node.resourceUri) {
    const uri =
      node.resourceUri instanceof vscode.Uri
        ? node.resourceUri
        : vscode.Uri.parse(node.resourceUri.toString());
    if (uri.scheme === "object") {
      const parts = uri.path.split("/").filter(Boolean);
      if (parts.length >= 2) {
        const lastPart = parts[parts.length - 1];
        const dotIdx = lastPart.lastIndexOf(".");
        const fileName = dotIdx > 0 ? lastPart.substring(0, dotIdx) : lastPart;
        return { library: parts[parts.length - 2], sourceFile: fileName };
      }
    }
  }

  // Pattern 4: direct properties (library, file/name)
  if (node.library && (node.file || node.name)) {
    return { library: node.library, sourceFile: node.file || node.name };
  }

  return undefined;
}

function extractMemberInfo(node: any): {
  library: string;
  sourceFile: string;
  memberName: string;
  extension: string;
  text?: string;
} | undefined {
  if (!node) {
    return undefined;
  }

  let result: {
    library: string;
    sourceFile: string;
    memberName: string;
    extension: string;
    text?: string;
  } | undefined;

  // Pattern 1: resourceUri based (member:// scheme) — most reliable for Code for i
  if (node.resourceUri) {
    const uri =
      node.resourceUri instanceof vscode.Uri
        ? node.resourceUri
        : vscode.Uri.parse(node.resourceUri.toString());

    if (uri.scheme === "member") {
      // member:// URIs: path is /LIB/SRCFILE/MEMBER.EXT, or /ASP/LIB/SRCFILE/MEMBER.EXT
      // for iASP members — read from the end so an ASP prefix is never taken as the library.
      const parts = uri.path.split("/").filter(Boolean);
      if (parts.length >= 3) {
        const n = parts.length;
        const lastPart = parts[n - 1];
        const dotIdx = lastPart.lastIndexOf(".");
        const memberName = dotIdx > 0 ? lastPart.substring(0, dotIdx) : lastPart;
        const ext = dotIdx > 0 ? lastPart.substring(dotIdx + 1) : "mbr";
        result = {
          library: parts[n - 3],
          sourceFile: parts[n - 2],
          memberName,
          extension: ext.toLowerCase(),
        };
      }
    }
  }

  // Pattern 2: node has path property like "/QSYS.LIB/MYLIB.LIB/QRPGLESRC.FILE/MYPROG.MBR"
  if (!result && node.path && typeof node.path === "string") {
    const match = node.path.match(
      /\/QSYS\.LIB\/([^.]+)\.LIB\/([^.]+)\.FILE\/([^.]+)\.(\w+)/i
    );
    if (match) {
      result = {
        library: match[1],
        sourceFile: match[2],
        memberName: match[3],
        extension: match[4].toUpperCase() === "MBR" ? "mbr" : match[4].toLowerCase(),
      };
    }
  }

  // Pattern 3: node has direct properties (library, file, name)
  if (!result && node.library && node.file && node.name) {
    result = {
      library: node.library,
      sourceFile: node.file,
      memberName: node.name,
      extension: node.extension || "mbr",
    };
  }

  // Pattern 4: node has member property with nested info
  if (!result && node.member) {
    const lib = node.member.library || node.library;
    const file = node.member.file || node.member.sourceFile || node.file;
    const name = node.member.name || node.member.member;
    const ext = node.member.extension || "mbr";

    if (lib && file && name) {
      result = {
        library: lib,
        sourceFile: file,
        memberName: name,
        extension: ext.toLowerCase(),
      };
    }
  }

  // Pattern 5: Code for i MemberItem — has _filter with library/object
  if (!result && node._filter) {
    const lib = node._filter.library;
    const file = node._filter.object;
    const name = node.label || node.name;
    const ext = node.extension || "mbr";

    if (lib && file && name) {
      result = {
        library: lib,
        sourceFile: file,
        memberName: name,
        extension: ext.toLowerCase(),
      };
    }
  }

  // Validate: all fields must be non-empty strings
  if (result) {
    if (!result.library || !result.sourceFile || !result.memberName || !result.extension) {
      outputChannel.appendLine(
        `Extracted but has undefined fields: ${JSON.stringify(result)}`
      );
      return undefined;
    }
    // Code for i member items carry the member's text; when absent it's looked up at checkout
    if (typeof node.member?.text === "string") {
      result.text = node.member.text;
    }
  }

  return result;
}


export function deactivate(): void {
  // cleanup handled by disposables
}
