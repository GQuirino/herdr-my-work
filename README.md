# My Work — a herdr-app mod

Sidebar "lanes" for [herdr-app](https://herdr.dev): long-lived queues that sit between Spaces and Agents.

Current lane: **Awaiting Reviews** — lists open PRs where your review is requested
(`gh search prs --review-requested=@me`) and keeps up to N Claude review sessions
(each in its own git worktree on the PR branch). Click a PR to start or jump to its session.

## Screenshots

**Awaiting Reviews** — author tag, `repo#number`, and a tooltip with every reviewer and who approved:

![Awaiting Reviews](screenshots/awaiting-reviews.png)

**My PRs** — status signal, changes-requested pill with reviewer, CI/conflict chips, recently merged PRs:

![My PRs](screenshots/my-prs.png)

## Requirements
- herdr-app
- [`gh`](https://cli.github.com) authenticated
- `claude` CLI

## Install
Copy this folder into `~/.config/herdr-app/mods/lanes`, then reload herdr-app.

## Configuration
Copy `config.example.json` to `config.json` and set `repoFolder` to your local checkout
(`~` is expanded). `config.json` is gitignored.

| Key | Default | Meaning |
| --- | --- | --- |
| `repoFolder` | required | Local checkout used by Awaiting Reviews |
| `mergedDays` | `3` | How many days a merged PR stays in My PRs (`0` hides merged PRs) |
| `refreshSeconds` | `120` | How often the lanes poll GitHub (minimum `15`) |

 Without it, the lanes show an error asking you to create it.
