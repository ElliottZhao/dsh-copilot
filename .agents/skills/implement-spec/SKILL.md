---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

The goal is the entire spec implemented on a single **integration branch**, with every ticket resolved the way the issue tracker closes work.

The tickets are not a list of steps. They are a **task graph** with blocking relationships between them. This means there is always a **frontier** of tickets which are ready to be grabbed.

Delegate all hands-on work, including debugging, to subagents, each started with a fresh context window.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

Use DSH's `subagent` tool for every fresh-context worker in this flow. A call starts a child that does not see this conversation, returns its name immediately, and the runtime delivers its final report later as a completion notice. Issue calls for all ready tickets together so they run concurrently. Use `send_message` with a child's name to steer or continue it, and `list_agents` to see names and statuses; if only completion notices remain, end your turn instead of polling. Do not substitute `subagent_fork` for these workers: the fresh-context boundary is deliberate.

Keep the orchestrator free for delegation and integration while implementer children work.

## Progress tracking

When this Session provides Timeline tools, keep the active execution plan in its task tree: start or reuse a tree with `timeline_tree`, record ticket-level work and checkpoints with `timeline_tasks`, and use `timeline_pull` before ending a turn when unfinished work remains. The issue tracker remains the source of truth for tickets and blocking edges; Timeline mirrors work in progress and never replaces that graph. If Timeline is unavailable, keep progress in ordinary status updates.

## Worktrees

Use the host's worktree tools. From the source checkout, `enter_worktree({ name, from })` creates branch `name` and a checkout (by default under `.agents/worktrees/`) from a local revision, and switches the calling Session into it. Without `from`, an existing worktree of that name is entered (or one is created from HEAD); passing `from` requests creation from that local revision and fails if the name is already taken. `exit_worktree({})` returns the Session to the checkout it came from and leaves branch and checkout in place. `name` is both the branch name and the directory name, so use a branch-safe ticket name like `ticket-2-host-tracer`.

Worktrees belong to the checkout the Session is in, and a child subagent starts in its parent's current directory. Keep the orchestrator in the source checkout; each implementer enters its own worktree. In `run_code`, the directory change stops the current program, so make `enter_worktree` or `exit_worktree({})` the last call in its program. The worktree tools cover creation, entry, and exit only; merging, `git worktree remove`, and branch deletion are Git commands run from the source checkout.

A fresh worktree must show an empty `git status --short`. On Windows, run `git config core.autocrlf false` in the source checkout before creating worktrees: DSH can resolve a different Git from the shell, and its autocrlf conversion would turn every LF-stored file into a modification.

If the worktree tools are not available in this Session, stop and tell the user to enable the host's Change requests & worktrees bundle. Do not fall back to creating worktrees by hand.

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch and keep it checked out in the source checkout. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. For each ready ticket, call `subagent` with a fresh-context prompt, using the unique ticket worktree name as the child name. Its first action, from the source checkout, is `enter_worktree({ name, from: '<integration-branch>' })`. Each implementer subagent:
   - confirms `created` is true and its checkout is on branch `name` before starting;
   - calls the Skill tool with `tdd` to build the ticket;
   - merges the integration branch tip into its own branch before reporting done;
   - calls `exit_worktree({})` before reporting done.

5. When an **implementer's** completion notice arrives, call `subagent` for a **merger** child to merge its branch (the worktree name) into the integration branch.

6. If this changes the **frontier** of available tickets, call `subagent` for more **implementer** children on the new tickets to maximize concurrency.

7. Once all tickets are complete, call the Skill tool with `code-review` on the integration branch. Call `subagent` for one fresh **implementer** to fix all issues raised by the code review, using the same worktree protocol with its own name (e.g. `review-fixes`).

8. If a draft PR exists, rewrite its body (keeping the closing references), comment the code review's reports on it and mark it ready for review. Before handoff, remove active triage state labels (especially `ready-for-agent`) from every issue its closing references will close. Otherwise, resolve each ticket (and the parent spec issue) the way the issue tracker closes work — remove `ready-for-agent` and any other active state label before closing, and verify no closed issue still carries an active state label — and report the integration branch.

9. Clean up all **implementer subagent** worktrees. Once a ticket branch is merged and its implementer has exited, run from the source checkout `git worktree remove <path>` (the `path` returned by `enter_worktree`), then `git branch -d <name>`. `exit_worktree` leaves both in place. Remove only clean checkouts of merged branches, and clean up the review-fix worktree the same way.
