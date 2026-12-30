# Kanban Board Fork

> **Unofficial personal fork.** This is an unofficial personal fork based on the T3 Code source code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.

## What it is

This fork adds a **Board** surface (shortcut `K`) under **Open a surface** in the right panel. It shows a kanban board of the current thread's project:

- **Project with a GitHub repository:** the cards are the repository's GitHub issues.
- **Project without one:** the cards are kept in a file in the project folder, `.t3-board/board.json`. See [Projects without GitHub](#projects-without-github).

There is nothing to choose or set up; the board looks at the project.

It also adds a **Drawing** surface (shortcut `X`): an [Excalidraw](https://github.com/excalidraw/excalidraw) canvas for each project. See [Drawings](#drawings).

Only the web frontend (`apps/web`) changes, so you run the stock T3 Code desktop app and load this build via **View → Use Custom Frontend…**.

Cards support:

- Dragging a card to another column, or moving it from the per-card menu (for keyboard and touch).
- Adding a card (title only) at the top of Backlog, Todo, Doing, or Review.
- Clicking a card to open it: the existing issue panel, or a small editor for cards kept in a file.
- Refreshing the board on demand.

## Columns and labels

On a GitHub board, every issue appears in exactly one column:

| Column      | Rule                            |
| ----------- | ------------------------------- |
| **Backlog** | Open, no known `status:*` label |
| **Todo**    | Open, label `status:todo`       |
| **Doing**   | Open, label `status:doing`      |
| **Review**  | Open, label `status:review`     |
| **Done**    | Closed (status labels ignored)  |

Label matching is case-insensitive. GitHub creates a missing `status:*` label on first use if your account has write access to the repository. If an open issue has more than one `status:*` label, the furthest-right column wins.

## Cards are real GitHub issues

This section is about projects with a GitHub repository. GitHub is their only data store—there is no local board database or repo mapping, which is how all of your machines stay in sync.

Keep in mind:

- **On a fork, the board shows the fork.** Cards are read from and filed in your own repository (`origin`), never the one it was forked from. The board's header names the repository. GitHub turns issues off in new forks; turn them on in the fork's settings.
- **Only GitHub.** Linear, Jira and other trackers bound to a project are left out. Without a GitHub repository, such a project gets the file board.
- **Public repo = public cards.** Creating or moving a card opens, closes, or labels a public GitHub issue.
- **Shared repo = visible to colleagues.** Anyone with access to the repository sees every card you add, move, or close.

## Projects without GitHub

The cards are kept in `.t3-board/board.json` in the project folder, on the machine that hosts the project. The file is made with the first card. Every T3 Code window connected to that machine shows the same board and reads the file again every few seconds.

```json
{
  "version": 1,
  "nextId": 2,
  "cards": [
    {
      "id": 1,
      "title": "Write the outline",
      "notes": "",
      "column": "todo",
      "createdAt": "2026-01-01T09:00:00.000Z",
      "updatedAt": "2026-01-01T09:00:00.000Z"
    }
  ]
}
```

`column` is `backlog`, `todo`, `doing`, `review` or `done`. Agents and people may edit the file too: give a new card the number in `nextId` and raise `nextId` by 1. The file says this itself, under `about`.

Keep in mind:

- **The machine that hosts the project has to be on** and connected.
- **One board per project folder.** The same project on two machines has two boards, unless the folder itself is shared or the file is committed to a repository both use.
- **A file that cannot be read is never written over.** The board says what is wrong with it; correct the file and the board comes back.
- **Two changes in the same moment** from two windows, or a window and an agent, can cost one of them. There is no lock on the file.
- **Adding a GitHub repository later** switches the board to its issues. The cards stay in the file and are not moved.

## Drawings

**Drawing** opens the Excalidraw editor inside T3 Code. It does not use excalidraw.com. Each drawing is a normal `.excalidraw` file in the project folder, on the machine that hosts the project:

- Every project begins with its own drawing, `.t3-board/drawings/main.excalidraw`. The file is made with the first stroke.
- The menu at the top of the panel makes more drawings and opens any other `.excalidraw` file of the project.
- Every chat has its own canvas, so drawings of several projects can be open at the same time. Two windows on the same drawing get each other's shapes within a few seconds.
- Changes save by themselves about a second after the last stroke.
- Agents can read and edit the file. What they add appears on the open canvas within a few seconds.

Keep in mind:

- **The machine that hosts the project has to be on** and connected.
- **One set of drawings per project folder.** As with the file board, the same project on two machines has two sets.
- **A file that cannot be read is never written over.** The panel says what is wrong with it.
- **Up to 1 MB per drawing.** Large pictures are made smaller when they are pasted.
- **Rename or delete a drawing in the project folder.** The panel cannot do it.
- **Not in a chat popped out into its own window.** Excalidraw works only in the main window.
- **Excalidraw's hand-drawn Chinese font is left out**, because it is 13 MB. Chinese text shows in a system font.

## Installing on a machine

Works on Windows on ARM, macOS, and Arch Linux with no build toolchain required—only Node 20+ and the GitHub CLI (`gh`).

1. Make sure `gh` is installed and signed in (`gh auth login`).
2. Install (or update) the latest `board-*` release from your fork repository:

   ```sh
   node scripts/board/install.mjs --repo <owner>/<repo>
   ```

   By default this downloads `board-web.zip` and `board-web.zip.sha256` from the newest `board-*` release, verifies the SHA-256 checksum, and installs into `~/.t3-board/web`. You can override the release or folder with `--tag board-0.1.17-1` or `--dir <path>`, or test a local archive with `--zip <file.zip>`.

3. **One-time setup in T3 Code** (once per machine):
   - Open **View → Use Custom Frontend…** (tap **Alt** on Windows and Linux to show the menu bar).
   - Paste the installed folder path printed by the script (default `~/.t3-board/web`) and choose **Trust and Use**.

T3 Code remembers the folder and watches `index.html`. Re-running `install.mjs` updates assets first and replaces `index.html` last so the window reloads automatically without dropping back to an error page.

## Updating after a T3 Code update

When the desktop app updates to a new version (check **About T3 Code**), update your fork and publish a new release:

1. **Rebase onto the new T3 release tag** following [Keep your fork up to date](user/custom-frontends.md#keep-your-fork-up-to-date):

   ```sh
   git fetch upstream --tags
   git rebase v<T3-version>
   vp i
   vp run check
   ```

2. **Build `apps/web/dist`** (from the repo root):

   ```sh
   cd apps/web
   vp build
   cd ../..
   ```

3. **Package `board-web.zip` (with `index.html` at the archive root) and `board-web.zip.sha256`** (from the repo root):

   On Windows or macOS:

   ```sh
   tar -a -cf board-web.zip -C apps/web/dist .
   ```

   On Linux:

   ```sh
   (cd apps/web/dist && zip -r ../../../board-web.zip .)
   ```

   Generate the checksum (works on Windows, macOS, and Linux):

   ```sh
   node -e "const fs=require('fs'),c=require('crypto');fs.writeFileSync('board-web.zip.sha256',c.createHash('sha256').update(fs.readFileSync('board-web.zip')).digest('hex')+'  board-web.zip\n')"
   ```

4. **Publish a GitHub release** tagged `board-<T3-version>-<n>` (for example `board-0.1.17-1`):

   ```sh
   gh release create board-<T3-version>-1 board-web.zip board-web.zip.sha256 --repo <owner>/<repo> --title "board-<T3-version>-1"
   ```

5. **Update each machine**:

   ```sh
   node scripts/board/install.mjs --repo <owner>/<repo>
   ```

If the installed T3 Code desktop app reports a different `serverVersion` in `~/.t3/userdata/server-runtime.json` than the release tag, `install.mjs` prints a warning.

## Going back

To return to the bundled frontend at any time, choose **View → Restore Bundled Frontend** in T3 Code. You can then delete `~/.t3-board/web` if you no longer need it.
