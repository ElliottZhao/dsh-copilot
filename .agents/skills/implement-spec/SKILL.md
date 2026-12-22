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

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Worktrees

Use the host's worktree tools. From the source checkout, `enter_worktree({ name, from })` creates branch `name` and a checkout (by default under `.agents/worktrees/`) from a local revision, and switches the calling Session into it. Without `from`, an existing worktree of that name is entered (or one is created from HEAD); passing `from` requests creation from that local revision and fails if the name is already taken. `exit_worktree({})` returns the Session to the checkout it came from and leaves branch and checkout in place. `name` is both the branch name and the directory name, so use a branch-safe ticket name like `ticket-2-host-tracer`.

Worktrees belong to the checkout the Session is in, and a child subagent starts in its parent's current directory. Keep the orchestrator in the source checkout; each implementer enters its own worktree. In `run_code`, the directory change stops the current program, so make `enter_worktree` or `exit_worktree({})` the last call in its program. The worktree tools cover creation, entry, and exit only; merging, `git worktree remove`, and branch deletion are Git commands run from the source checkout.

A fresh worktree must show an empty `git status --short`. On Windows, run `git config core.autocrlf false` in the source checkout before creating worktrees: DSH can resolve a different Git from the shell, and its autocrlf conversion would turn every LF-stored file into a modification.

If the worktree tools are not available in this Session, stop and tell the user to enable the host's Change requests & worktrees bundle. Do not fall back to creating worktrees by hand.

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Create the integration branch and keep it checked out in the source checkout. If the issue tracker closes work through PRs, or the user asks for one, open a draft PR after the first merge in step 5 (a branch with no commits ahead of main can't open one), marked as closing the spec and tickets.

4. For each ready ticket, start a fresh **implementer subagent** with a unique ticket worktree name. Its first action, from the source checkout, is `enter_worktree({ name, from: '<integration-branch>' })`. Each implementer subagent:
   - confirms `created` is true and its checkout is on branch `name` before starting;
   - calls the Skill tool with `tdd` to build the ticket;
   - merges the integration branch tip into its own branch before reporting done;
   - calls `exit_worktree({})` before reporting done.

5. Once an **implementer subagent** completes, merge its branch (`name`) into the integration branch with a **merger subagent**.

6. If this changes the **frontier** of available tickets, kick off more **implementer subagents** to work on the new tickets. This allows for maximum concurrency.

7. Once all tickets are complete, call the Skill tool with `code-review` on the integration branch. Fix all issues raised by the code review in a single fresh **implementer subagent**, using the same worktree protocol with its own name (e.g. `review-fixes`).

8. If a draft PR exists, rewrite its body (keeping the closing references), comment the code review's reports on it and mark it ready for review. Otherwise, resolve each ticket the way the issue tracker closes work, and report the integration branch.

9. Clean up all **implementer subagent** worktrees. Once a ticket branch is merged and its implementer has exited, run from the source checkout `git worktree remove <path>` (the `path` returned by `enter_worktree`), then `git branch -d <name>`. `exit_worktree` leaves both in place. Remove only clean checkouts of merged branches, and clean up the review-fix worktree the same way.
