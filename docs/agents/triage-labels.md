# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

## Label lifecycle

Triage state labels describe an item's current state, not its history.

- On an open item, keep exactly one state label. When moving between states, remove the old state label before adding the new one; never stack state labels.
- On close, remove active work-state labels: `needs-triage`, `needs-info`, `ready-for-agent`, and `ready-for-human`. A `wontfix` label may remain as the final disposition. Keep non-state labels such as area or kind.
- `ready-for-agent` means available work for an agent to pick up. It must never appear on a closed issue or PR.
- Work closed by a PR's closing keywords follows the same rule: clear the closed issues' active state labels and verify after merge.
- After closing a batch, check for stale labels (for GitHub: `gh issue list --state closed --label ready-for-agent`, and the same for the other active states) and remove any hits before finishing.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.
