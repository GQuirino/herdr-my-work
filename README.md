# My Work — a herdr-app mod

A sidebar panel for [herdr-app](https://herdr.dev) that keeps your pull-request work in view, between **Spaces** and **Agents**: what is waiting on you, and where your own PRs stand.

## Screenshots

| The sidebar | Awaiting Reviews: reviewer tooltip | My PRs: status tooltip |
| :---: | :---: | :---: |
| <img src="screenshots/sidebar.png" width="300" alt="My Work in the sidebar"> | <img src="screenshots/awaiting-reviews-tooltip.png" width="300" alt="Awaiting Reviews with its reviewer tooltip"> | <img src="screenshots/my-prs-tooltip.png" width="300" alt="My PRs with its status tooltip"> |
| Both lanes at a glance | Every reviewer and who approved | CI checks and who requested changes |

*Sample data: the PRs, repo and people shown are fictional.*

## Purpose

Reviewing and shepherding PRs means a lot of tab-switching between GitHub, CI and your terminal. **My Work** pulls it into the sidebar and polls GitHub for you, so you see at a glance what needs action. It has three lanes; the third, Jira, is optional.

### Awaiting Reviews

Open PRs where your review is requested, newest first, excluding drafts and PRs you already approved.

- Each row shows the title, an `author: name` tag and `repo#number · age`.
- Hover for a tooltip with every reviewer and where they stand (approved, changes requested, commented, review requested), plus who approved.
- Click a PR to start a **read-only review session**: a git worktree on the PR's branch, with a tab running your coding agent. Click again to jump back to the session.
- Up to 3 sessions run at once. Worktrees are cleaned up once the PR is merged or you approve it.

### My PRs

Your own open PRs across all repos, plus the ones merged recently, each with a status signal:

- 🔴 **red**: changes requested, CI failing, or a merge conflict
- 🟡 **yellow**: CI running, merge state being computed, or the branch is behind
- 🟢 **green**: nothing in the way, or merged

Chips under the title show the reason: a red **`changes · reviewer`** pill (first in the row), `CI ✓ / CI … / CI ✕`, and `conflict` / `behind`. The tooltip lists failing or pending checks and who requested changes. Click a PR to open it in the browser.

### Jira (optional)

Jira tickets assigned to you that aren't done, most recently updated first. Each row shows the title, a gray ticket-key tag, the status (blue when in progress), the priority when it is High or above, and its age. Hover for the type, status and priority; click to open the ticket in the browser. The arrow icon lists the statuses Jira allows for the ticket right now; pick one to move it (the lane then refreshes). The branch icon creates a git worktree for the ticket, on a new branch named after it (`TPD-1234-short-title`, from the remote's default branch), and opens a space for it, nested under the repo like herdr's own worktree dialog does (if one is already open on that folder, it is selected); it needs `repoFolder`. The copy icon at the right of a row copies the ticket's link; right-clicking the row copies its key.

| The Jira lane | Move a ticket to another status | New worktree for a ticket |
| :---: | :---: | :---: |
| <img src="screenshots/jira-lane.png" width="300" alt="The Jira lane with sample tickets"> | <img src="screenshots/jira-move-status.png" width="300" alt="The list of statuses a ticket can move to"> | <img src="screenshots/jira-worktree.png" width="300" alt="The new-worktree button and its tooltip"> |
| Key, points, status, priority and age | The statuses Jira allows for the ticket | The branch is named after the ticket |

*Sample data: the tickets shown are fictional.*

The lane is **hidden unless `jiraSite` and `jiraEmail` are set** in `config.json`. See [Jira setup](#jira-setup).

## Requirements

- herdr-app
- [`gh`](https://cli.github.com), authenticated (`gh auth login`)
- a coding agent installed in herdr (e.g. Claude Code, Codex): the mod uses herdr's own list of installed agents, so it is not tied to one
- a local git checkout of the repo you review (for Awaiting Reviews)

## Install

```sh
cd ~/.config/herdr-app/mods
git clone https://github.com/GQuirino/herdr-my-work
cd herdr-my-work
cp config.example.json config.json   # then set repoFolder
```

herdr-app picks the mod up on its own; reload it if it doesn't show. The folder name is up to you (clone into another name with `git clone <url> <name>`): the mod finds `config.json` in whatever folder it runs from. If you place it in a layout, reference the mod by that folder name.

To update later: `git pull` in that folder.

## Configuration

Settings live in `config.json` next to `main.js` (in the mod's folder, whatever you named it). It is gitignored, so your paths stay local. Changes apply on the next refresh, with no restart.

```json
{
  "repoFolder": "~/path/to/your/github/checkout",
  "agent": "claude",
  "mergedDays": 3,
  "refreshSeconds": 120
}
```

| Key | Default | Description |
| --- | --- | --- |
| `repoFolder` | *required* | Local checkout of the repo you review. Awaiting Reviews takes its PRs from this checkout's GitHub repo and creates the review worktrees from it. `~` is expanded. |
| `agent` | first installed | Which agent runs review sessions, by its herdr key (e.g. `claude`, `codex`). Optional: without it, the first installed agent in herdr's list (most used first) is used. If the named agent isn't installed, the click shows a warning instead of starting a session. |
| `jiraSite` | none | Your Atlassian site, e.g. `your-company.atlassian.net`. With `jiraEmail`, turns the Jira lane on. |
| `jiraEmail` | none | The email of your Atlassian account. |
| `jiraTokenEnv` | `ATLASSIAN_TOKEN` | Name of the **environment variable** that holds your Jira API token. The token itself is never stored in `config.json`. |
| `jiraJql` | assigned to you, not done | The JQL query for the lane, e.g. `project = ABC AND assignee = currentUser() AND sprint in openSprints()`. |
| `jiraPointsField` | `customfield_10055` | The custom field that holds story points on your site (the id differs per site). `none` hides the points tag. |
| `jiraMax` | `30` | Maximum tickets shown (1 to 100). |
| `mergedDays` | `3` | How many days a merged PR stays in My PRs. `0` hides merged PRs. |
| `refreshSeconds` | `120` | How often the lanes poll GitHub. Minimum `15`; lower values are raised to 15. |

Only `repoFolder` is required, and only by Awaiting Reviews. If `config.json` is missing or invalid, that lane shows an error telling you what to fix, and **My PRs** keeps working with its defaults.

### Jira setup

1. Create an API token at <https://id.atlassian.com/manage-profile/security/api-tokens>.
2. Export it from your shell profile, e.g. in `~/.zshrc`: `export ATLASSIAN_TOKEN="..."`.
3. Set `jiraSite` and `jiraEmail` in `config.json` (and `jiraTokenEnv` if your variable has another name).

An app started from the Dock doesn't read `~/.zshrc`, so the mod reads the variable through an interactive `zsh`, which requires zsh. The token is handed to `curl` on stdin and never appears in a process list or in the repo.

For screenshots or demos, set `"jiraMock": true` in `config.json`: the lane then shows fictional `ACME-…` tickets, moving one only changes the sample list, and no worktree is created. Set it back to `false` (or remove it) for your real tickets.

### Agents

Review sessions use whichever agent herdr reports as installed; nothing is hard-wired. The review is always asked to be read-only (no edits, commits, pushes or PR changes; approving or requesting changes is left to you). With **Claude Code** this is also enforced through a permission deny-list and the `/code-review` skill is used. Other agents get the same instructions in plain words only, so they are not technically prevented from changing files.

## Development

```sh
herdr-app check .    # loads the mod once and reports what's wrong
```

`gpui-kit.d.ts` is generated by herdr-app and not committed; it is only for editor types.

## License

[MIT](LICENSE)
