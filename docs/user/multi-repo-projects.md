# Projects with several repositories

A single T3 Code project can span multiple Git repositories so one thread can read and edit all of them. This supports:

- A plain folder containing multiple repositories (e.g. `shop/api` and `shop/web`)
- A repository paired with external sibling repositories anywhere on disk
- A repository with Git submodules

The project folder itself does not need to be a Git repository.

## Discovery and configuration

T3 Code automatically discovers every Git repository inside the project folder—one level down, plus one level deeper inside non-repo folders (such as `src/` or `packages/`). Cloned or deleted repos update automatically; worktrees of other repos are ignored. View covered repos in **Settings → Projects → Repositories**.

- **Add external folders**: Use **Add folder** in **Settings → Projects → Repositories** (web/desktop), import entries from a `.code-workspace` file (web/desktop/mobile), or run `t3 project add <path> --track <folder>`. Added folders are per machine (up to 128 folders per project); removing one never deletes files.
- **Ignore a repository**: Add relative paths to `t3.json` in the project folder (applies on every machine):

```json
{
  "ignoreRepositories": ["vendor/big"]
}
```

- **Submodules**: Checked out automatically when creating a worktree. If checkout fails, run `git submodule update --init` in the thread folder. Modified submodules appear as their own repository for diffs and Git actions, while the parent shows the updated pin.

## Run a project from one conversation

A project can join several repositories and be run from one conversation, its main thread. On web and desktop, press **New thread**, tick two or more projects, change the suggested name if you like, and choose **New project from…**. The project opens straight away. A message you already typed on a new thread's screen moves along when you choose **Join several in one project…** from its project picker.

In the **New thread** list, clicking a name still starts a thread there at once, whatever is ticked. On the keyboard, `Shift+Enter` ticks the highlighted project and `Cmd/Ctrl+Enter` presses the main button. **Add project** at the bottom of the list chooses a folder, clones a Git URL, or makes a new empty repository; with projects ticked, the new one joins them at the top of the list.

- **Ask for several things at once.** Each separate piece of work gets its own thread, on its own branch, in the repositories it changes. A follow-up goes to the thread that already has the work. Quick questions are answered in place. The main thread reads, searches and runs commands itself, but with Claude and Codex, T3 Code refuses its edits to files in the project's repositories and their worktrees.
- **Find it in the sidebar.** Each project is a group at the top. Its heading opens the main thread and says where the work stands, such as "Search fixed, waiting on CI". Under it are the threads that need you, then the ones that failed, the ones that are working, and up to three that are ready for review. One line stands for the rest and says how many of those are still to review. Threads outside these projects are listed below. Fold a group to see only how many threads need you, failed, work, or wait for review.
- **Hear back.** The conversation keeps you posted on every thread in the project, including the ones you start or write to yourself: what came of it, what went wrong, and what is waiting on you. It also hears about threads it started in another project or on a linked machine. A failure, or work it handed out itself, reaches it at once; other threads once they have been quiet for five minutes.
- **See how each thread ended.** A thread that finishes, fails or is stopped shows in the main thread as a card, with what the main thread says about it. The card opens the thread or its pull request. While the thread runs again, the card says so and can stop it.
- **Answer in place.** When a thread asks something, its question sits above the message box of the main thread. Pick an answer or type your own in the card, and the thread carries on. With several questions at once, the card counts them and **Back** returns to the one before. Press a question's title to open its thread, or the arrow to fold the card. What you type in the message box goes to the main thread instead.
- **Approve in place.** Approvals work the same way: read what the thread wants to do, then approve or decline it there. So do the cards for a secret or a machine to link. These are for you alone, so the main thread is not told about them.
- **Threads see their pull requests through.** A thread that opens a pull request watches it, fixes failed checks, and answers reviews by itself. The main thread hears when it is ready or stuck, not about every check. After two rounds of review fixes, or when a fix goes beyond what you asked for, the thread stops, says how big the change has become, and asks you. It does not merge, deploy or push to someone else's branch without your yes.
- **Follow the threads.** The thread details card says what each thread is doing now: its current task, or else the last thing it said or ran. Click one to read along or answer it beside the conversation.
- **Follow the pull requests.** The card shows three of the project's pull requests, open ones first and then the newest. The line below them opens the rest, and says how many of those are open, have failing checks, or have conflicts. Pull requests on older settled threads are listed once those threads have loaded. A thread settles on its own once its pull requests are merged.
- **Add or remove a repository.** Press **+** beside **Repositories** in the card and type the name of a project you have, a folder, or a Git URL to clone. To remove one, point at it and press **×**. Its files stay where they are.
- **Tell every agent something.** Choose **Instructions** in the card. You can add files there too; they are copied into the project's own folder. Every thread follows the current version from its next message on, also threads that were already open.
- **Move a thread into a project.** Drag it onto the group, or right-click it and choose **Move to project**. It keeps its conversation, its folder and its branch, and if the project does not have its repository yet, that is added. Press **Undo** to put it back. A thread that is working or waiting for you cannot move until it is done or stopped.
- **Tidy up.** Right-click the heading and choose **Settle finished threads**. The main thread itself cannot be settled or snoozed.
- **Use a machine with another T3 Code version.** A server that cannot run a project from one conversation still groups its repositories, and clicking the heading starts a new thread. An older server does not say what a thread is doing now, and its threads cannot move into a project without losing their folder, so **Move to project** does not offer one.

The groups and the thread details card are on web and desktop.

### On your phone

The official T3 Code app shows a project as one chat, its main thread, with the line that says where the work stands. On iOS it needs version 2.6.4 or later. Open the app twice if it was not opened since January 2, 2027: it then loads what it needs by itself. Nothing has to be switched on.

- **Write to the main thread** as on your computer. Its replies arrive whole instead of word by word.
- **Answer and approve** in the main thread. A question can take up to half a minute to appear there, because the phone gives the main thread the first go.
- **See the threads:** open the Git menu in the main thread and choose **Threads**. Open one to read along or write in it. **Ask the captain** there leads back to the main thread, which the app calls a captain.
- **Remove** takes a thread out of the project, back to where it was before. One that began in the project stays.
- Settled and snoozed threads are in the app's own lists. So are threads that run on another machine than the main thread.
- Making a project, its repositories and instructions, and moving a project to another machine need the web or desktop app.

## Run a project on two machines

A project can be on several machines, for example a laptop and a server. Each has its own folder and clones, and the project has one main thread, on one of them. The sidebar shows it as one project. A small icon by its name means that its main thread is on another machine than this one. An icon on a thread means that this thread runs somewhere else than the main thread.

### Continue on another machine

Tell the main thread, in your own words: "continue this on the server", or "hand it back to my Mac". It answers with a card that says what moves, what stays, and what will be missing. One button moves the project:

- **The main thread goes first**, then its open and snoozed threads. Each continues there with its conversation, its branch, its commits that are on no remote, and its uncommitted changes. Nothing is pushed, and nothing is committed for you.
- **Threads that are working stop and carry on there.** Choose **Let them finish** in the card to move each when its turn ends instead. Messages that were waiting go along, and an open question is asked again there.
- **Some threads stay**, and the card says why: one that uses this machine's simulator, an agent that is not signed in there, or a repository without a remote. Settled threads stay too. All of them can still be read, and those that work go on.
- **Repositories the other machine lacks are cloned there first.** Clones that are there already are only read.
- **Files in the project's own folder**, such as notes, are copied. Choose **Leave them here** to keep them back. Nothing there is overwritten: one that differs lands in a folder named after the machine it came from.
- **`.env` files, sign-ins and scheduled tasks do not move.** The card names the repositories that have no `.env` file there.

What was moved becomes read-only where it was. The move goes on without this window, but leave T3 Code running on the machine it moves from. If that machine goes to sleep half way, the threads that are not there yet stay on it, and the move goes on when it wakes.

If the other machine does not answer, nothing moves and nothing stops. The card stays, and its button works again once the machine does.

If a branch changed on both machines, both versions are kept. The one that arrives gets the machine's name added, such as `fix/login-macbook`, and the card and the thread say so.

To move only some threads, ask for them: "do the dark mode one on my Mac". The main thread stays where it is.

### Start work on the other machine

- **A new project:** with two machines, the list where you tick repositories has **Run on**. It decides where the main thread lives. What that machine lacks is cloned there.
- **A thread:** tell the main thread where to run it. Or right-click the project's heading, choose **New thread**, and pick the machine under the message box. Choose **Add to another machine** there for a machine that does not have the project yet.

The main thread hears about its threads on both machines. News from a machine that is off arrives when it is back.

### What it needs

Both machines run this version of T3 Code and are linked in both directions with full access. The card makes the links if this app is connected to both, and says so first: from then on, agents on each machine can work on the other. At least 5 GB must stay free on the machine it moves to.

If the project was deleted on the machine that had its main thread, click its name in the sidebar to start a new one. T3 Code asks that machine first, so there are never two.

## Review, commit, and open pull requests

- **Turn diffs**: Each turn groups changed files by repository. In the Diff pane (web/desktop), **Uncommitted**, **Changes**, and **Commits** read one repository at a time via the repository picker. See [Review turn changes](./source-control.md#review-turn-changes).
- To commit, push, or open a PR on web and desktop, [turn on Git actions](./source-control.md#show-git-actions) and expand a repository. If the list is hidden, turn on **Repositories** too. On mobile, open **Git controls**. Use **Other repositories…** to include untouched repos. PRs link under their own repository.

## Worktree threads

**New worktree** creates a thread folder matching the project layout, giving each selected repository its own worktree on the thread's branch.

- Choose repositories from the repositories control next to the workspace picker before sending (all repos are selected by default when there are 8 or fewer; none when more; repos with no commits are excluded).
- Add more repositories to a running thread from **Other repositories…** (web/desktop) or the mobile Git sheet.
- Each repository branches from the thread's base branch if it has one, otherwise its own default branch.
- In a plain project folder, files outside repositories are linked (shared) rather than copied—editing them affects all threads.

### Custom worktree layout

For custom workspace generation (e.g., per-thread build dirs or submodule setup), declare `worktreeLayout` in the project folder's `t3.json`:

```json
{
  "worktreeLayout": {
    "create": "./scripts/new-workspace.sh",
    "remove": "./scripts/remove-workspace.sh"
  }
}
```

`create` runs in the project folder (10-minute timeout, serialized per project) with these environment variables:

| Variable                   | Value                                         |
| -------------------------- | --------------------------------------------- |
| `T3_PROJECT_ROOT`          | The project folder.                           |
| `T3_WORKTREE_ROOT`         | Empty folder to populate for this thread.     |
| `T3_WORKTREE_PROJECT_PATH` | Target path for the project folder inside it. |
| `T3_WORKTREE_BRANCH`       | The thread's branch name.                     |
| `T3_WORKTREE_BASE`         | Base branch, or empty if none.                |
| `T3_WORKTREE_REPOSITORIES` | Selected repositories, one path per line.     |

Requirements for layout scripts:

- Create linked worktrees on `T3_WORKTREE_BRANCH` via `git worktree add` (clones or other branches are rejected).
- `create` must be idempotent (if re-run when a folder is missing, check out the existing branch). Failed `create` runs roll back created checkouts.
- `remove` (optional) runs before T3 Code cleans up and should handle partially missing folders and delete generated files.

Example (`sh`) for a single repo that also initializes submodules:

```json
{
  "worktreeLayout": {
    "create": "(git worktree add \"$T3_WORKTREE_PROJECT_PATH\" \"$T3_WORKTREE_BRANCH\" 2>/dev/null || git worktree add -b \"$T3_WORKTREE_BRANCH\" \"$T3_WORKTREE_PROJECT_PATH\" ${T3_WORKTREE_BASE:-HEAD}) && git -C \"$T3_WORKTREE_PROJECT_PATH\" submodule update --init"
  }
}
```

#### Command approval and security

T3 Code prompts you to approve the exact `create` and `remove` command strings on web/desktop before running them (manage approvals in **Settings → Projects → Worktree layout**; requires `terminal:operate`). Approvals are stored per environment and invalidated if the command string in `t3.json` changes.

- Unapproved commands block worktree creation from mobile, scheduled tasks, and agents.
- Agents can never approve commands and must be in **Full access** to trigger `worktreeLayout` or worktree-creation setup scripts.
- Administrators can disable layout commands with [`worktreeLayoutCommands`](./managed-policy.md#other-capabilities).

## Rewind and limits

- **Rewind**: Restores every repository with an earlier snapshot. Plain-folder files outside repositories and repositories with no earlier snapshot keep their current contents (the rewind reports any skipped repos).
- **Limits**: Git actions run one repository at a time; only the project folder's `t3.json` is read; the Diff pane repository picker and plain-folder base branch field are web/desktop only.
