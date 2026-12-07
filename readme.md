# IBMi Source Member Checkout

<p>
  <img src="images/icon.png" alt="IBMi Source Member Checkout logo" width="128">
</p>

Check out IBM i source members to local files, edit them at your own pace (or let AI tools work on them), and upload or merge your changes back when you're ready. Requires [Code for IBM i](https://marketplace.visualstudio.com/items?itemName=HalcyonTechLtd.code-for-ibmi).

## Getting Started

1. **Pick a checkout folder.** By default, checkouts are stored in hidden extension storage. Run **IBM i Checkout: Move Checkout Folder...** (Command Palette or the panel's **...** menu) to use a folder you can open in your workspace. Existing checkouts move with it.
2. **Check out a member.** Right-click a member in the Code for IBM i Object Browser → **Check Out Member**. Select several to check them out together, or right-click a source file → **Check Out All Members**.
3. **Edit** the local file.
4. **Send it back** with **Upload to IBM i** or **Merge Back to IBM i** from the **Checked Out Members** panel.

## The Checked Out Members Panel

Checkouts are grouped by library and source file. Hover over one to see its member text, status and local path. Search by member name to filter the list.

### Status

| Status | Meaning |
|---|---|
| **In sync** | Local and IBM i copies match. |
| **Local changes** | You changed the local copy. The IBM i copy hasn't changed, so it's ready to upload. |
| **Changed on the IBM i** | Only the IBM i copy changed. Re-checkout is safe. |
| **Changed locally and on the IBM i** | Both copies changed. Use Merge Back. |
| **Remote member does not exist** | The member was deleted or renamed on the IBM i. |
| **Local file missing** | The local file was moved, renamed or deleted. |
| **New — not on the IBM i yet** | A file you added locally. Use **Create on IBM i**. |

Use **Refresh Remote Status** (inline icon, or per source file, library, or everything from the toolbar) to update it. Saving a member straight to the IBM i also refreshes its status.

## Sending Changes Back

### Upload to IBM i

Replaces the IBM i member with your local file. Before sending, it checks:

- **Has the IBM i member changed** since your checkout or last upload? If so, you choose: **Show Differences** (or **Merge** with three-way merge on), **Overwrite Anyway**, or cancel.
- **Will the source fit?** Lines too long for the source file, and characters its CCSID can't store (like curly quotes in CCSID 37), are listed. You can still upload.
- **Unsaved changes?** You're offered to save first.

After uploading, the member is read back and compared with your local file. Anything cut off or changed is reported.

**Source dates** are kept when **Enable Source Dates** is turned on for the connection in Code for IBM i: unchanged lines keep their dates, changed lines get today's date. When it's off, you're warned that all dates will be reset.

### Merge Back to IBM i

The diff icon on a checkout (or right-click → **Merge Back to IBM i**) opens your local copy next to the live IBM i member. Copy changes across with the diff arrows and save the IBM i side.

**Compare with Remote (Two-Way Diff)** in the right-click menu always opens this plain diff.

### Three-Way Merge (optional)

Turn on `ibmi-checkout.threeWayMerge`. When the IBM i member has changed since your checkout or last upload, Merge Back opens VS Code's merge editor instead:

- **IBM i (now)** and **Local (yours)** side by side, with the original underneath.
- The result starts as your copy. Tick the IBM i changes you want.
- **Save** uploads the result and updates your local file. **Close without saving** to cancel.

If the IBM i hasn't changed, you get the normal two-way diff.

## Files Created Locally

New files in the checkout folder (`<folder>/<system>/<LIBRARY>/<SOURCEFILE>/<MEMBER>.<type>`) can be added as checkouts:

- **Scan for New Local Files...** (panel **...** menu) lists them, or turn on `ibmi-checkout.watchForNewFiles` to be asked as they appear.
- **Create on IBM i** adds the member (source type from the file extension) and uploads it. The source file must already exist.

## Other Actions

- **Re-checkout from IBM i**: replace your local copy with a fresh download (discards local changes).
- **Open Local File** / **Open Remote File**
- **Run Action**: Code for IBM i's actions (compile, etc.) on the local file.
- **Compare With**: another checkout, the active file, a local file, an IFS file or any member.
- **Copy Member Path**: copies `LIBRARY/SOURCEFILE(MEMBER)`.
- **Reveal in File Explorer**
- **Discard Checkout**: delete the local file and stop tracking it.

Most actions work on a multi-selection. Merge Back, Compare and Copy Member Path work on one member at a time.

If a local file goes missing, opening the checkout offers to restore it from an open editor, re-checkout it, or remove the checkout.

## Settings

| Setting | Default | Description |
|---|---|---|
| `ibmi-checkout.localFolder` | *(extension storage)* | Where checkouts are stored. Use **Move Checkout Folder...** to change it and move existing checkouts. |
| `ibmi-checkout.autoOpenOnCheckout` | `true` | Open the file after checking out a single member. |
| `ibmi-checkout.warnOnRedownload` | `true` | Ask before checking out a member that's already checked out. |
| `ibmi-checkout.allowCheckoutFromProtectedFilter` | `false` | Allow checkout from protected (read-only) filters. |
| `ibmi-checkout.parallelTransfers` | `3` | Members downloaded or refreshed at once (1–10). Lower it if you see connection errors. |
| `ibmi-checkout.threeWayMerge` | `false` | Merge Back opens the three-way merge editor when the IBM i member changed. |
| `ibmi-checkout.watchForNewFiles` | `false` | Offer to add new files created in the checkout folder. |

## Requirements

- [Code for IBM i](https://marketplace.visualstudio.com/items?itemName=HalcyonTechLtd.code-for-ibmi) v3.0.0 or later
- An active connection to an IBM i system

## License

GPL-3.0
