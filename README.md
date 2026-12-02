# My Work — a herdr-app mod

Sidebar "lanes" for [herdr-app](https://herdr.dev): long-lived queues that sit between Spaces and Agents.

Current lane: **Awaiting Reviews** — lists open PRs where your review is requested
(`gh search prs --review-requested=@me`) and keeps up to N Claude review sessions
(each in its own git worktree on the PR branch). Click a PR to start or jump to its session.

## Requirements
- herdr-app
- [`gh`](https://cli.github.com) authenticated
- `claude` CLI

## Install
Copy this folder into `~/.config/herdr-app/mods/lanes`, then reload herdr-app.

## Configuration
Edit `REPO_FOLDER` at the top of `main.js` to point at your local checkout.
