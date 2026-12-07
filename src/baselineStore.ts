import * as vscode from "vscode";

/**
 * Keeps a copy of each checkout's source as it was on the IBM i at checkout,
 * last upload or last saved merge: the BASE for a three-way merge.
 *
 * Stored in extension storage, apart from the editable local file, one file
 * per checkout id (system, library, source file and member), so it survives
 * restarts and moving the checkout folder.
 */
export class BaselineStore {
  constructor(private readonly root: vscode.Uri) {}

  async initialize(): Promise<void> {
    try {
      await vscode.workspace.fs.createDirectory(this.root);
    } catch {
      // already exists
    }
  }

  async save(id: string, content: string): Promise<void> {
    await vscode.workspace.fs.writeFile(this.uriFor(id), Buffer.from(content, "utf-8"));
  }

  /** The stored copy, or undefined when there is none. */
  async load(id: string): Promise<string | undefined> {
    try {
      return Buffer.from(await vscode.workspace.fs.readFile(this.uriFor(id))).toString("utf-8");
    } catch {
      return undefined;
    }
  }

  async delete(id: string): Promise<void> {
    try {
      await vscode.workspace.fs.delete(this.uriFor(id));
    } catch {
      // already gone
    }
  }

  private uriFor(id: string): vscode.Uri {
    return vscode.Uri.joinPath(this.root, `${id.replace(/[^A-Za-z0-9._-]/g, "_")}.txt`);
  }
}
