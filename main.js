// My Work (mod folder: herdr-my-work): long-lived queues in the sidebar, between Spaces and Agents.
// Awaiting Reviews: open PRs waiting for my review (gh search prs --review-requested=@me) in the checkout set in
// config.json (repoFolder); keeps up to maxSessions review sessions (tabs running an agent) going at once. Click a PR
// to start or jump to its session. My PRs: my open PRs in any repo, each with a status signal; click opens the PR.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, hc, home, appHome, readTextFile, knownAgents, spaces, panes, run, theme, checking, window, layout, notify } from "herdr";

const TICK_MS = 5000; // how often the lanes check whether they are due; the interval itself is refreshSeconds

// Worktrees the review lane created: path -> { n, branch, newBranch }. Kept across restarts.
const loadWorktrees = () => { try { return JSON.parse(localStorage.getItem("worktrees") ?? "{}") ?? {}; } catch { return {}; } };
const saveWorktrees = (r) => { try { localStorage.setItem("worktrees", JSON.stringify(r)); } catch {} };
const SIGNAL = { red: "#e5534b", yellow: "#d9a441", green: "#3fb950" };

// Settings come from <mod folder>/config.json (see config.example.json). Loaded before every fetch.
// The folder this mod runs from, whatever it is called: herdr gives a mod no path of its own, but the
// stack of an error names main.js. Falls back to mods/herdr-my-work, the name a plain git clone gives.
const MOD_DIR = (() => {
  try { const m = /(?:\(|at )(\/.*?)\/main\.js/.exec(new Error().stack); if (m) return m[1]; } catch {}
  return `${appHome()}/mods/herdr-my-work`;
})();
const DEFAULT_MERGED_DAYS = 3;
const DEFAULT_REFRESH_SECONDS = 120;
const MIN_REFRESH_SECONDS = 15; // below this gh would hit GitHub's rate limits
const cfg = { repoFolder: null, agent: null, mergedDays: DEFAULT_MERGED_DAYS, refreshSeconds: DEFAULT_REFRESH_SECONDS,
  jiraSite: null, jiraEmail: null, jiraTokenEnv: "ATLASSIAN_TOKEN", jiraJql: null, jiraMax: 30, jiraPointsField: "customfield_10055", jiraMock: false };
const DEFAULT_JQL = "assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC";
async function readConfig() {
  let raw;
  try { raw = await readTextFile(`${MOD_DIR}/config.json`); }
  catch { throw new Error("Missing config.json: copy config.example.json to config.json and set repoFolder"); }
  let json;
  try { json = JSON.parse(raw) ?? {}; } catch { throw new Error("config.json is not valid JSON"); }
  // agent: which of herdr's installed agents runs the review sessions (a programs.json key, e.g. "claude",
  // "codex"). Optional: without it, the first installed agent in herdr's list is used.
  cfg.agent = typeof json.agent === "string" && json.agent.trim() ? json.agent.trim() : null;
  // Jira lane (optional: hidden unless jiraSite and jiraEmail are set). The API token is never in
  // this file: jiraTokenEnv names the environment variable of your shell (~/.zshrc) that holds it.
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  cfg.jiraSite = str(json.jiraSite)?.replace(/^https?:\/\//, "").replace(/\/.*$/, "") ?? null;
  cfg.jiraEmail = str(json.jiraEmail);
  cfg.jiraTokenEnv = /^[A-Za-z_][A-Za-z0-9_]*$/.test(str(json.jiraTokenEnv) ?? "") ? str(json.jiraTokenEnv) : "ATLASSIAN_TOKEN";
  cfg.jiraJql = str(json.jiraJql);
  cfg.jiraMock = json.jiraMock === true; // fictional tickets, for screenshots and demos
  // The custom field that holds story points differs per site (here "Story Points"). "none" hides the tag.
  cfg.jiraPointsField = /^(customfield_\d+|none)$/.test(str(json.jiraPointsField) ?? "") ? str(json.jiraPointsField) : "customfield_10055";
  const jm = Number(json.jiraMax);
  cfg.jiraMax = Number.isFinite(jm) ? Math.min(Math.max(Math.round(jm), 1), 100) : 30;
  // mergedDays: how long a merged PR stays in My PRs (0 hides them). Optional.
  const d = Number(json.mergedDays);
  cfg.mergedDays = json.mergedDays != null && Number.isFinite(d) && d >= 0 ? d : DEFAULT_MERGED_DAYS;
  // refreshSeconds: how often the lanes poll GitHub. Optional; applies from the next poll.
  const r = Number(json.refreshSeconds);
  cfg.refreshSeconds = json.refreshSeconds != null && Number.isFinite(r) ? Math.max(r, MIN_REFRESH_SECONDS) : DEFAULT_REFRESH_SECONDS;
  return json;
}
// For the lanes that need the checkout: repoFolder is required.
async function loadConfig() {
  const { repoFolder } = await readConfig();
  if (typeof repoFolder !== "string" || !repoFolder.trim()) throw new Error("config.json: set repoFolder to your local checkout");
  cfg.repoFolder = repoFolder.trim().replace(/^~(?=\/|$)/, home());
}
// My PRs works without a config file: only mergedDays and refreshSeconds are read, with its default when missing.
async function loadOptionalConfig() { try { await readConfig(); } catch { cfg.mergedDays = DEFAULT_MERGED_DAYS; cfg.refreshSeconds = DEFAULT_REFRESH_SECONDS; cfg.jiraSite = null; cfg.jiraMock = false; } }

// Resolves, once per lane, the GitHub repo of the configured repoFolder and my login (lane.repo, lane.me).
async function identify(lane) {
  if (!lane.repo && !lane.anyRepo) {
    const r = await exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: lane.folder, timeout: 30000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || `cannot resolve repo in ${lane.folder}`);
    lane.repo = r.stdout.trim();
  }
  if (!lane.me) {
    const r = await exec("gh", ["api", "user", "-q", ".login"], { timeout: 30000 });
    if (r.code !== 0) throw new Error(r.stderr.trim() || "cannot resolve GitHub user");
    lane.me = r.stdout.trim();
  }
}

// One call to the Jira REST API. The token comes from the shell environment of an interactive zsh (an
// app started from the Dock does not read ~/.zshrc) and is handed to curl on stdin by a builtin, so it
// never shows in `ps`. Resolves to { status, data }; throws when the call itself could not be made.
async function jiraCall(method, path, body) {
  const script = [
    'tok=${(P)3}',
    '[ -n "$tok" ] || { print -u2 "environment variable $3 is not set in your shell"; exit 3 }',
    'args=(); [ -n "$6" ] && args=(--data "$6")',
    'print "@@BEGIN@@"',
    'print -r -- "user = \"$2:$tok\"" | curl -sS --max-time 25 -K - -X "$4" "https://$1$5" -H "Accept: application/json"'
      + ' -H "Content-Type: application/json" "${args[@]}" -w "\n@@HTTP@@%{http_code}"',
  ].join("\n");
  const r = await exec("zsh", ["-ic", script, "zsh", cfg.jiraSite, cfg.jiraEmail, cfg.jiraTokenEnv, method, path, body ? JSON.stringify(body) : ""], { timeout: 45000 });
  const out = r.stdout.split("@@BEGIN@@").pop() ?? "";
  const [text, code] = out.split("\n@@HTTP@@");
  if (!code) throw new Error(r.stderr.trim().split("\n").pop() || `zsh exited ${r.code}`);
  let data = {};
  try { data = JSON.parse(text || "{}"); } catch {}
  const status = Number(code.trim());
  if (status === 401) throw new Error("authentication failed: check jiraEmail and the token");
  return { status, data };
}
const jiraError = (r) => `${(r.data.errorMessages ?? [])[0] ?? Object.values(r.data.errors ?? {})[0] ?? "request failed"} (HTTP ${r.status})`;

// Fictional Jira tickets for screenshots and demos (config.json: "jiraMock": true). Nothing leaves the
// machine: moving a ticket only changes this list, and the worktree button is disabled.
const MOCK_FLOW = { Backlog: ["In Progress"], "In Progress": ["Backlog", "Ready for Review"], "Ready for Review": ["In Progress", "Done"] };
const MOCK_CATEGORY = { Backlog: "new", "In Progress": "indeterminate", "Ready for Review": "indeterminate", Done: "done" };
const mockJira = [
  ["ACME-482", "Add retry logic to webhook delivery", "In Progress", "High", 3, "Story", 2],
  ["ACME-479", "Fix timezone handling in the booking calendar", "Ready for Review", "Medium", 2, "Bug", 5],
  ["ACME-471", "Add CSV export to the reports page", "Backlog", "Medium", 5, "Story", 20],
  ["ACME-466", "Update onboarding copy on the welcome screen", "Backlog", "Low", 1, "Task", 27],
  ["ACME-455", "Refactor invoice totals into a service object", "Backlog", "Highest", 8, "Story", 52],
  ["ACME-441", "Search results flicker when the filters change", "In Progress", "Medium", null, "Bug", 70],
].map(([key, title, status, priority, points, type, hours]) => ({ key, title, status, priority, points, type, hours }));
const mockTickets = () => mockJira.map((m) => ({
  key: m.key, number: m.key, title: m.title, isDraft: false, url: `https://acme.atlassian.net/browse/${m.key}`,
  updatedAt: new Date(Date.now() - m.hours * 3600000).toISOString(), status: m.status, category: MOCK_CATEGORY[m.status],
  priority: m.priority, type: m.type, project: "ACME", points: m.points,
}));

const LANES = [
  {
    id: "awaiting-review-lane",
    label: "Awaiting Reviews",
    maxSessions: 3, // n: review sessions the lane keeps open at once
    // The lane only works for this checkout: PRs come from its GitHub repo, sessions start in it.
    get folder() { return cfg.repoFolder; },
    // Fetch: open PRs in that repo where my review is requested.
    fetch: async function () {
      await loadConfig();
      if (!this.repo) {
        const r = await exec("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: this.folder, timeout: 30000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || `cannot resolve repo in ${this.folder}`);
        this.repo = r.stdout.trim();
      }
      if (!this.me) {
        const r = await exec("gh", ["api", "user", "-q", ".login"], { timeout: 30000 });
        if (r.code !== 0) throw new Error(r.stderr.trim() || "cannot resolve GitHub user");
        this.me = r.stdout.trim();
      }
      const list = (search) => exec("gh", [
        "pr", "list",
        "--repo", this.repo,
        "--search", search,
        "--state", "open",
        "--json", "number,title,url,author,isDraft,updatedAt,headRefName,latestReviews,reviews,reviewRequests,reviewDecision",
        "--limit", "30",
      ], { timeout: 30000 });
      // Two searches: GitHub's review-requested index does not list a PR I already reviewed when the
      // author asks me to look again, but reviewed-by does, and the PR's own reviewRequests (live)
      // says whether I am asked again. The second search only adds PRs where I am requested directly.
      const [r, again] = await Promise.all([list("review-requested:@me draft:false"), list("reviewed-by:@me draft:false -author:@me")]);
      if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
      const repository = { name: this.repo.split("/")[1], nameWithOwner: this.repo };
      // Not approved yet: drop PRs whose latest review of mine is an approval (remembered in
      // this.approved, so cleanup can tell "approved by me" from "merged or closed").
      const approvedByMe = (pr) => (pr.latestReviews ?? []).some((v) => v.author?.login === this.me && v.state === "APPROVED");
      const all = JSON.parse(r.stdout || "[]");
      if (again.code === 0) {
        const have = new Set(all.map((pr) => pr.number));
        for (const pr of JSON.parse(again.stdout || "[]")) {
          if (!have.has(pr.number) && (pr.reviewRequests ?? []).some((q) => q.login === this.me)) all.push(pr);
        }
      }
      this.approved = new Set(all.filter(approvedByMe).map((pr) => pr.number));
      return all.filter((pr) => !approvedByMe(pr)).map((pr) => ({ ...pr, repository }))
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },
    // Under the title: an author tag, then repo#number and age.
    chips: (pr) => [
      { text: `author: ${pr.author?.login ?? "?"}`, pill: "#4b5563" },
      { text: `${pr.repository?.name ?? ""}#${pr.number} · ${age(pr.updatedAt)}`, color: null },
    ],
    // Every reviewer and where they stand: a decisive review (approved / changes requested) beats
    // a plain comment; asked-but-not-yet-reviewed people come last.
    tooltip: (pr) => {
      const state = new Map();
      for (const v of pr.reviews ?? []) {
        const who = v.author?.login;
        if (!who || who === pr.author?.login) continue;
        const prev = state.get(who);
        const decisive = ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(v.state);
        if (decisive || !prev || prev === "COMMENTED") if (v.state !== "PENDING") state.set(who, v.state);
      }
      const label = { APPROVED: "✓ approved", CHANGES_REQUESTED: "✕ changes requested", COMMENTED: "commented", DISMISSED: "review dismissed" };
      const lines = [...state].map(([who, st]) => `  ${who}: ${label[st] ?? st.toLowerCase()}`);
      for (const rq of pr.reviewRequests ?? []) {
        const who = rq.login ?? rq.slug ?? rq.name;
        if (who && !state.has(who)) lines.push(`  ${who}: review requested`);
      }
      const approvers = [...state].filter(([, st]) => st === "APPROVED").map(([who]) => who);
      return `${pr.title}\n${pr.repository?.nameWithOwner}#${pr.number}\n`
        + (approvers.length ? `Approved by ${approvers.join(", ")}` : "Not approved yet")
        + (lines.length ? `\nReviewers:\n${lines.join("\n")}` : "\nNo reviewers yet");
    },
    // Each session gets a git worktree of the configured checkout on the PR's own branch, under the
    // directory the Herdr worktree dialog uses.
    // <worktrees.directory>/<repo>: where this lane's worktrees live.
    root: async function () {
      let dir = "~/.herdr/worktrees";
      try {
        const raw = await readTextFile(`${appHome()}/settings.json`);
        const d = raw ? JSON.parse(raw)?.worktrees?.directory : null;
        if (typeof d === "string" && d.trim()) dir = d.trim();
      } catch {}
      dir = dir.startsWith("~") ? home() + dir.slice(1) : dir;
      return `${dir}/${this.repo.split("/")[1]}`;
    },
    // Worktrees this lane created (path -> { n, branch, newBranch }), so cleanup only ever removes
    // its own and never one that already existed (the person's own worktree of that branch).
    // Remove the ones whose PR left the lane. A PR I approved also has its session closed first.
    // For any other reason (merged, closed), a worktree with an open session tab is kept. One with
    // uncommitted changes is kept too (git refuses without --force). Kept ones are retried next poll.
    // `act(text)` shows a line in the lane and returns its finisher: end("done" | "error", text?).
    cleanup: async function (prs, sessions, cx, act) {
      const git = (args) => exec("git", args, { cwd: this.folder, timeout: 120000 });
      const live = new Set(prs.map((pr) => pr.number));
      // Why is this PR done with? "merged", "approved" (I approved it) or null. Asked of the PR
      // itself: once reviewed, GitHub drops it from the review-requested search, so the lane's own
      // list can't tell.
      const doneBecause = async (n) => {
        const r = await exec("gh", ["pr", "view", String(n), "--repo", this.repo, "--json", "state,latestReviews"], { timeout: 30000 });
        if (r.code !== 0) return null;
        const pr = JSON.parse(r.stdout || "{}");
        if (pr.state === "MERGED") return "merged";
        return (pr.latestReviews ?? []).some((v) => v.author?.login === this.me && v.state === "APPROVED") ? "approved" : null;
      };
      // 1. Close the review session of every PR that left the lane because it was merged or I approved it.
      const closed = new Set();
      for (const [name, s] of sessions) {
        const n = name.startsWith(`review ${this.repo}#`) ? Number(name.match(/#(\d+)$/)?.[1]) : NaN;
        if (!n || live.has(n)) continue;
        const why = await doneBecause(n);
        if (!why) continue;
        const end = act(why === "merged" ? `PR #${n} merged, closing session` : `PR #${n} approved by ${this.me}, closing session`);
        run("tab.close", { id: s.tab.id, confirmed: true });
        closed.add(n);
        await cx.sleep(800); // let the terminal go before its folder does
        end("done", `Closed session of #${n} (${why === "merged" ? "merged" : `approved by ${this.me}`})`);
      }
      // 2. Remove the worktrees this lane created for PRs that left it. One whose session is
      // still open (merged, closed...) is kept until the tab goes.
      const reg = loadWorktrees();
      if (!Object.keys(reg).length) return;
      const listed = await git(["worktree", "list", "--porcelain"]);
      if (listed.code !== 0) return;
      const present = new Set(listed.stdout.split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)));
      for (const [path, w] of Object.entries(reg)) {
        if (!present.has(path)) { delete reg[path]; saveWorktrees(reg); continue; } // already gone
        if (live.has(w.n)) continue;
        if (!closed.has(w.n) && sessions.has(`review ${this.repo}#${w.n}`)) continue;
        const end = act(`Deleting worktree ${tilde(path)}`);
        const rm = await git(["worktree", "remove", path]);
        if (rm.code === 0) {
          if (w.newBranch) await git(["branch", "-D", w.branch]);
          delete reg[path];
          saveWorktrees(reg);
          end("done", `Deleted worktree ${tilde(path)}`);
        } else {
          end("error", `Kept worktree ${tilde(path)}: ${rm.stderr.trim().split("\n")[0] || "git refused"}`);
        }
      }
    },
    // A worktree on the PR's own branch (pr.headRefName), at <worktrees.directory>/<repo>/<branch>.
    // A worktree that already has the branch checked out is reused as it is. Otherwise the branch is
    // created from the PR head (or, if it exists locally, checked out and fast-forwarded).
    worktree: async function (pr, act) {
      const git = (args, cwd = this.folder) => exec("git", args, { cwd, timeout: 120000 });
      const branch = pr.headRefName;
      if (!branch) throw new Error("PR has no head branch");
      const path = `${await this.root()}/${branch.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
      const end = act(`Creating git worktree ${tilde(path)}`);
      try {
        const listed = await git(["worktree", "list", "--porcelain"]);
        let cur = null;
        let existing = null;
        for (const line of listed.stdout.split("\n")) {
          if (line.startsWith("worktree ")) cur = line.slice(9);
          else if (line === `branch refs/heads/${branch}`) existing = cur;
        }
        if (existing) {
          end("done", `Reusing git worktree ${tilde(existing)}`);
          return existing;
        }
        if (listed.stdout.split("\n").includes(`worktree ${path}`)) throw new Error(`${tilde(path)} belongs to another branch`);
        const f = await git(["fetch", "origin", `pull/${pr.number}/head`]);
        if (f.code !== 0) throw new Error(f.stderr.trim() || "git fetch failed");
        const hasBranch = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
        const a = hasBranch
          ? await git(["worktree", "add", path, branch])
          : await git(["worktree", "add", "-b", branch, path, "FETCH_HEAD"]);
        if (a.code !== 0) throw new Error(a.stderr.trim() || "git worktree add failed");
        if (hasBranch) await git(["merge", "--ff-only", "FETCH_HEAD"], path); // best effort: stays put if it diverged
        const reg = loadWorktrees();
        reg[path] = { n: pr.number, branch, newBranch: !hasBranch };
        saveWorktrees(reg);
        end("done", `Created git worktree ${tilde(path)}`);
        return path;
      } catch (e) {
        end("error", `Worktree failed: ${String(e?.message ?? e).split("\n")[0]}`);
        throw e;
      }
    },
    key: (pr) => `${pr.repository?.nameWithOwner}#${pr.number}`,
    // The session a PR gets: a tab named after it, running the agent chosen by pickAgent().
    tabName: (pr) => `review ${pr.repository?.nameWithOwner}#${pr.number}`,
    // The session is read-only: it must not change the checkout or the PR. These are denied through
    // --settings (one value, so it can't swallow the task as a variadic flag would). Inline review
    // comments stay possible through `gh api`. A deny list can't stop every shell trick, so the
    // task says the same in words.
    // `run` is the agent's own command from herdr (knownAgents). Only Claude Code can be locked down
    // with --settings; other agents rely on the read-only wording of the task.
    agent: (run, key) => key !== "claude" ? run : [...run, "--settings", JSON.stringify({
      permissions: {
        deny: [
          "Edit", "Write", "NotebookEdit",
          "Bash(git push:*)", "Bash(git commit:*)", "Bash(git add:*)", "Bash(git rm:*)", "Bash(git mv:*)",
          "Bash(git reset:*)", "Bash(git checkout:*)", "Bash(git switch:*)", "Bash(git restore:*)",
          "Bash(git merge:*)", "Bash(git rebase:*)", "Bash(git cherry-pick:*)", "Bash(git apply:*)", "Bash(git stash:*)",
          "Bash(gh pr merge:*)", "Bash(gh pr close:*)", "Bash(gh pr reopen:*)", "Bash(gh pr edit:*)",
          "Bash(gh pr ready:*)", "Bash(gh pr checkout:*)",
          // gh pr review stays allowed (it still asks first): approving or requesting changes is up to me.
        ],
      },
    })],
    task: (pr, key) => [
      // Claude Code runs its /code-review skill on the PR; any other agent gets the same ask in words.
      key === "claude" ? `/code-review ${pr.url}` : `Review this pull request: ${pr.url}`,
      `You are in a read-only review worktree of its head. Do not modify any file, do not commit or push, and do not change the PR (no merge, close, edit or push). Approve it or request changes (gh pr review) only when I ask you to, and never on your own.`,
      `Use gh pr view and gh pr diff, and read the code here. Find correctness bugs and risks, ranked.`,
      `You may write suggestions as inline comments on the PR: create a PENDING review with them (gh api repos/${pr.repository?.nameWithOwner}/pulls/${pr.number}/reviews, with a comments array of path, line, side and body, and no event), using a \`\`\`suggestion block where a concrete fix helps. Leave the pending review for me to submit.`,
      `You may also edit reviews and review comments that I authored on this PR (my pending review, or my posted inline comments), for example with gh api -X PATCH repos/${pr.repository?.nameWithOwner}/pulls/comments/<id>. Only edit mine: check the author is my login, and never touch anyone else's comments or reviews.`,
    ].join("\n"),
  },
  {
    // All my open PRs (any repo) plus the ones merged in the last `mergedDays` days (config.json, default 3), each with a signal:
    // RED: changes requested, CI failing or a merge conflict. YELLOW: CI running, merge state
    // still being computed, or the branch is behind. GREEN: nothing in the way, or merged.
    // A click opens the PR in the browser.
    id: "my-prs-lane",
    label: "My PRs",
    anyRepo: true,
    signal: true,
    link: true,
    empty: "You have no open PRs.",
    fetch: async function () {
      await loadOptionalConfig();
      await identify(this);
      const query = `query($open:String!,$merged:String!){
        open: search(query:$open,type:ISSUE,first:50){ nodes{ ...pr } }
        merged: search(query:$merged,type:ISSUE,first:30){ nodes{ ...pr } } }
        fragment pr on PullRequest { number title url isDraft state updatedAt mergedAt headRefName
          mergeable mergeStateStatus reviewDecision repository{ name nameWithOwner }
          reviews(last:100){ nodes{ author{ login } state } }
          commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts(first:100){ nodes{ __typename
            ... on CheckRun{ name status conclusion } ... on StatusContext{ context state } } } } } } } }`;
      const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`,
        "-f", `open=is:pr is:open draft:false author:${this.me}`,
        // A zero window asks for merged PRs from the future: none come back.
        "-f", `merged=is:pr is:merged author:${this.me} merged:>=${new Date(Date.now() + (cfg.mergedDays > 0 ? -cfg.mergedDays * 86400000 : 86400000)).toISOString().slice(0, 19)}Z`], { timeout: 30000 });
      if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
      const data = JSON.parse(r.stdout || "{}")?.data ?? {};
      const rank = { red: 0, yellow: 1, green: 2 };
      const since = Date.now() - cfg.mergedDays * 86400000;
      const merged = cfg.mergedDays > 0 ? (data.merged?.nodes ?? []).filter((pr) => Date.parse(pr?.mergedAt) >= since) : [];
      return [...(data.open?.nodes ?? []), ...merged]
        .filter((pr) => pr?.number)
        .map((pr) => {
          const merged = pr.state === "MERGED";
          // GitHub's rollup says FAILURE for a check that is only waiting (e.g. "Engineering Approval",
          // ACTION_REQUIRED), so judge the individual checks: failing = failed, waiting = running or
          // needing an action, otherwise passing.
          const roll = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup;
          const failing = [];
          const waiting = [];
          for (const c of roll?.contexts?.nodes ?? []) {
            const name = c.name ?? c.context;
            if (c.__typename === "CheckRun") {
              if (c.status !== "COMPLETED" || c.conclusion === "ACTION_REQUIRED") waiting.push(name);
              else if (["FAILURE", "TIMED_OUT", "STARTUP_FAILURE"].includes(c.conclusion)) failing.push(name);
            } else if (c.state === "FAILURE" || c.state === "ERROR") failing.push(name);
            else if (c.state === "PENDING" || c.state === "EXPECTED") waiting.push(name);
          }
          const ci = !roll ? null : failing.length ? "FAILURE" : waiting.length ? "PENDING" : "SUCCESS";
          // Who is blocking: each reviewer's latest decisive review (a later plain comment does not
          // withdraw a change request), kept if it is still CHANGES_REQUESTED.
          const verdict = new Map();
          for (const v of pr.reviews?.nodes ?? []) {
            if (v.author?.login && ["CHANGES_REQUESTED", "APPROVED", "DISMISSED"].includes(v.state)) verdict.set(v.author.login, v.state);
          }
          const changers = [...verdict].filter(([, st]) => st === "CHANGES_REQUESTED").map(([login]) => login);
          const changesRequested = pr.reviewDecision === "CHANGES_REQUESTED" || changers.length > 0;
          const conflict = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
          let signal = "green";
          if (!merged) {
            if (changesRequested || ci === "FAILURE" || ci === "ERROR" || conflict) signal = "red";
            else if (ci === "PENDING" || ci === "EXPECTED" || pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "BEHIND") signal = "yellow";
          }
          return { ...pr, merged, ci, ciFailing: failing, ciWaiting: waiting, changers, changesRequested, conflict, signal };
        })
        .sort((a, b) => a.merged - b.merged || rank[a.signal] - rank[b.signal] || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    },
    key: (pr) => `${pr.repository?.nameWithOwner}#${pr.number}`,
    // The status chips under the title: what is behind the signal.
    chips: (pr) => {
      if (pr.merged) return [{ text: "merged", color: SIGNAL.green }, { text: age(pr.mergedAt), color: null }];
      const ci = pr.ci === "SUCCESS" ? { text: "CI ✓", color: SIGNAL.green }
        : pr.ci === "FAILURE" || pr.ci === "ERROR" ? { text: "CI ✕", color: SIGNAL.red }
        : pr.ci ? { text: "CI …", color: SIGNAL.yellow }
        : { text: "no CI", color: null };
      const merge = pr.conflict ? { text: "conflict", color: SIGNAL.red }
        : pr.mergeable === "UNKNOWN" ? { text: "merge …", color: SIGNAL.yellow }
        : pr.mergeStateStatus === "BEHIND" ? { text: "behind", color: SIGNAL.yellow }
        : { text: "no conflict", color: SIGNAL.green };
      const out = [ci, merge];
      // First, and as a filled pill: it is what needs action, and the row clips whatever overflows.
      if (pr.changesRequested) out.unshift({ text: pr.changers.length ? `changes · ${pr.changers.join(", ")}` : "changes requested", pill: SIGNAL.red });
      return out;
    },
    tooltip: (pr) => `${pr.title}\n${pr.repository?.nameWithOwner}#${pr.number}${pr.merged ? " · merged" : ""}${pr.ciFailing?.length ? `\nCI failing: ${pr.ciFailing.join(", ")}` : ""}${pr.ciWaiting?.length ? `\nCI waiting on: ${pr.ciWaiting.join(", ")}` : ""}${pr.changesRequested ? `\nChanges requested${pr.changers.length ? ` by ${pr.changers.join(", ")}` : ""}` : ""}`,
  },
  {
    // Jira tickets assigned to me and not done (jiraJql in config.json can change the query). Hidden
    // until jiraSite and jiraEmail are configured. A click opens the ticket in the browser.
    id: "jira-lane",
    label: "Jira",
    link: true,
    disabled: true, // until the config says otherwise (see fetch)
    errorLabel: "jira",
    empty: "No tickets assigned to you.",
    fetch: async function () {
      try { await readConfig(); } catch { this.disabled = true; return []; }
      if (cfg.jiraMock) { this.disabled = false; return mockTickets(); }
      if (!cfg.jiraSite || !cfg.jiraEmail) { this.disabled = true; return []; }
      this.disabled = false;
      const q = new URLSearchParams({ jql: cfg.jiraJql ?? DEFAULT_JQL, maxResults: String(cfg.jiraMax),
        fields: `summary,status,priority,issuetype,updated,project,${cfg.jiraPointsField}` });
      const r = await jiraCall("GET", `/rest/api/3/search/jql?${q}`);
      if (r.status !== 200) throw new Error(jiraError(r));
      const data = r.data;
      return (data.issues ?? []).map((i) => {
        const f = i.fields ?? {};
        return {
          key: i.key, number: i.key, title: f.summary ?? i.key, isDraft: false,
          url: `https://${cfg.jiraSite}/browse/${i.key}`,
          updatedAt: String(f.updated ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"),
          status: f.status?.name, category: f.status?.statusCategory?.key, priority: f.priority?.name,
          type: f.issuetype?.name, project: f.project?.key,
          points: typeof f[cfg.jiraPointsField] === "number" ? f[cfg.jiraPointsField] : null,
        };
      });
    },
    key: (t) => t.key,
    // Moving a ticket on: the transitions Jira allows for it right now, and performing one.
    transitions: async (t) => {
      if (cfg.jiraMock) return (MOCK_FLOW[t.status] ?? []).map((to, i) => ({ id: String(i), name: to, to, category: MOCK_CATEGORY[to] }));
      const r = await jiraCall("GET", `/rest/api/3/issue/${t.key}/transitions`);
      if (r.status !== 200) throw new Error(jiraError(r));
      return (r.data.transitions ?? []).map((x) => ({ id: x.id, name: x.name, to: x.to?.name ?? x.name, category: x.to?.statusCategory?.key }));
    },
    transition: async (t, id) => {
      if (cfg.jiraMock) {
        const to = (MOCK_FLOW[t.status] ?? [])[Number(id)];
        const m = mockJira.find((x) => x.key === t.key);
        if (m && to) { m.status = to; m.hours = 0; }
        return;
      }
      const r = await jiraCall("POST", `/rest/api/3/issue/${t.key}/transitions`, { transition: { id } });
      if (r.status !== 204 && r.status !== 200) throw new Error(jiraError(r));
    },
    // The branch for a ticket: its key, then the title as words (TPD-1234-fix-the-thing), 40 chars of them.
    branch: (t) => {
      const words = String(t.title ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
      let slug = "";
      for (const w of words) { if ((slug ? slug.length + 1 : 0) + w.length > 40) break; slug += (slug ? "-" : "") + w; }
      return slug ? `${t.key}-${slug}` : t.key;
    },
    // Copy: the button on the row copies the ticket's link; a right-click on the row copies its key.
    copy: (t) => ({ text: t.key, link: t.url }),
    chips: (t) => {
      const out = [{ text: t.key, pill: "#4b5563" }];
      if (t.points != null) out.push({ text: `${t.points} ${t.points === 1 ? "pt" : "pts"}`, pill: "#4a5a86" });
      if (t.status) out.push({ text: t.status, color: t.category === "indeterminate" ? "#4c8dff" : null });
      if (["Highest", "High", "Blocker", "Critical"].includes(t.priority)) out.push({ text: t.priority, color: SIGNAL.red });
      out.push({ text: age(t.updatedAt), color: null });
      return out;
    },
    tooltip: (t) => `${t.key}: ${t.title}\n${[t.type, t.status, t.priority && `priority ${t.priority}`, t.points != null && `${t.points} points`].filter(Boolean).join(" · ")}\nUpdated ${age(t.updatedAt)} ago`,
  },
];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

const tilde = (p) => (p.startsWith(home()) ? `~${p.slice(home().length)}` : p);

function age(iso) {
  const m = Math.floor((Date.now() - Date.parse(iso)) / 60000);
  if (!(m >= 0)) return "";
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export default class Lanes extends View {
  init(_props, cx) {
    this.folded = new Set();
    this.menu = null; // the Jira ticket whose transitions are listed: { key, loading, items, error }
    this.creating = new Set(); // sessions whose worktree is being made
    this.activity = []; // background actions shown in the lane: { text, state }
    this.data = {}; // lane id -> { prs, error, loading, at }
    for (const lane of LANES) this.data[lane.id] = { prs: [], error: null, loading: false, at: 0, tried: 0 };
    if (checking()) return;
    // A short tick, and each lane refreshes when refreshSeconds (config.json) have passed since its
    // last try: a changed setting applies without a restart, and a hidden window catches up quickly.
    cx.timer.every(TICK_MS, (cx) => {
      if (window()?.visible === false) return;
      for (const lane of LANES) if (Date.now() - this.data[lane.id].tried >= cfg.refreshSeconds * 1000) this.refresh(lane, cx);
    });
    for (const lane of LANES) this.refresh(lane, cx);
  }

  refresh(lane, cx) {
    const d = this.data[lane.id];
    if (d.loading) return;
    d.loading = true;
    d.tried = Date.now();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        d.prs = await lane.fetch.call(lane);
        d.error = null;
        d.at = Date.now();
        // Only after a good fetch: a failed one must never look like "every PR left".
        try { await lane.cleanup?.call(lane, d.prs, this.sessions(), cx, this.act(cx, lane)); } catch {}
      } catch (e) {
        d.error = String(e?.message ?? e).split("\n")[0];
      }
      d.loading = false;
      cx.notify();
    });
  }

  // Shows a line of what's happening in the background. `this.act(cx)(text)` starts one
  // (spinner) and returns end(state, text?): "done" or "error", which lingers a few seconds.
  act(cx, lane) {
    return (text) => {
      const e = { text, state: "working", lane: lane.id };
      this.activity.push(e);
      cx.notify();
      return (state = "done", final) => {
        if (e.state !== "working") return;
        e.state = state;
        if (final) e.text = final;
        cx.notify();
        cx.spawn(async (cx) => {
          await cx.sleep(state === "error" ? 12000 : 5000);
          this.activity = this.activity.filter((x) => x !== e);
          cx.notify();
        });
      };
    };
  }

  // This lane's live sessions: tabs named by lane.tabName, by PR key.
  sessions(lane) {
    const out = new Map();
    for (const s of spaces()) {
      for (const tab of s.tabs) {
        if (tab.name.startsWith("review ")) out.set(tab.name, { space: s, tab });
      }
    }
    return out;
  }

  // The agent for a review session: the one named in config.json (`agent`), else the first of herdr's
  // installed agents. Returns { key, name, run } or throws a sentence that says what to do.
  async pickAgent() {
    const list = (await knownAgents()).filter((a) => a.installed);
    if (cfg.agent) {
      const a = list.find((x) => x.key === cfg.agent);
      if (!a) throw new Error(`Agent "${cfg.agent}" (config.json) is not installed. Installed: ${list.map((x) => x.key).join(", ") || "none"}`);
      return a;
    }
    if (!list.length) throw new Error("No agent is installed in herdr: install one (e.g. claude, codex) to start review sessions");
    return list[0];
  }

  open(lane, pr, sessions, cx) {
    const name = lane.tabName(pr);
    const existing = sessions.get(name);
    if (existing) {
      run("space.select", { id: existing.space.id });
      run("tab.select", { id: existing.tab.id });
      return;
    }
    if (this.creating.has(name)) return;
    // Open review tabs plus review sessions being set up (not the other lanes' in-flight work).
    const starting = [...this.creating].filter((k) => k.startsWith("review ")).length;
    if (sessions.size + starting >= lane.maxSessions) {
      notify({ title: lane.label, body: `${lane.maxSessions} review sessions already open. Close one first.`, level: "warning" });
      return;
    }
    this.creating.add(name);
    cx.spawn(async (cx) => {
      try {
        // Resolve the agent first, so a missing one never leaves a worktree behind.
        let agent;
        try { agent = await this.pickAgent(); }
        catch (e) { notify({ title: lane.label, body: String(e?.message ?? e), level: "warning" }); throw e; }
        const path = await lane.worktree.call(lane, pr, this.act(cx, lane));
        const end = this.act(cx, lane)(`Launching ${agent.name} session ${name}`);
        run("tab.new", { name, folder: path, argv: lane.agent(agent.run, agent.key), task: lane.task(pr, agent.key) });
        end("done", `Launched ${agent.name} session ${name}`);
      } catch {
        // worktree() already put the reason on screen
      }
      this.creating.delete(name);
      cx.notify();
    });
  }

  // PRs grouped by lane.groupBy(pr): the group with the most recent PR first, PRs newest first.
  groups(lane, prs) {
    const by = new Map();
    for (const pr of [...prs].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))) {
      const name = lane.groupBy(pr) ?? "unknown";
      if (!by.has(name)) by.set(name, []);
      by.get(name).push(pr);
    }
    return [...by].map(([name, list]) => ({ name, prs: list }));
  }

  prRow(t, lane, pr, sessions) {
    const session = lane.tabName ? sessions.get(lane.tabName(pr)) : null;
    const status = session?.tab.status;
    // Grouped by author: the group header already names them.
    const sub = lane.subtitle?.(pr) ?? `${pr.repository?.name ?? ""}#${pr.number}${lane.groupBy ? "" : ` · ${pr.author?.login ?? "?"}`} · ${age(pr.updatedAt)}${pr.isDraft ? " · draft" : ""}`;
    return h_flex()
      .id(`pr-${lane.id}-${lane.key(pr)}`)
      .px(8)
      .h(40)
      .flex_none()
      .rounded(8)
      .items_center()
      .gap(9)
      .cursor_pointer()
      .when(session?.tab.active && session?.space.active, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .tooltip(lane.tooltip?.(pr) ?? pr.title)
      .on_click((_e, cx) => (lane.link ? cx.open_url(pr.url) : this.open(lane, pr, sessions, cx)))
      .when(Boolean(lane.signal), (el) => el.child(div().size(9).flex_none().rounded(5).bg(SIGNAL[pr.signal])))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(12.5).text_color(pr.isDraft ? t.muted : t.foreground).child(pr.title))
          .child(lane.chips
            ? h_flex().gap(6).min_w(0).overflow_hidden().text_size(11)
              .children(lane.chips(pr).map((c) => c.pill
                ? div().flex_none().whitespace_nowrap().px(5).rounded(4).bg(c.pill).text_color("#ffffff").child(c.text)
                : div().flex_none().whitespace_nowrap().text_color(c.color ?? t.dim).child(c.text)))
            : div().truncate().text_size(11).text_color(t.dim).child(sub)),
      )
      .when(Boolean(session), (el) => el.child(this.dot(t, status)))
      .when(Boolean(lane.transitions), (el) => el.child(
        div().id(`move-${lane.id}-${lane.key(pr)}`).p(4).rounded(4).flex_none()
          .text_color(this.menu?.key === pr.key ? t.foreground : t.dim)
          .when(this.menu?.key === pr.key, (x) => x.bg(t.hover))
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`Move ${pr.key} to another status (now: ${pr.status ?? "?"})`)
          .on_click((_e, cx) => { cx.stop_propagation(); this.toggleMenu(lane, pr, cx); })
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(13))))
      .when(Boolean(lane.branch), (el) => el.child(
        div().id(`wt-${lane.id}-${lane.key(pr)}`).p(4).rounded(4).flex_none().text_color(this.creating.has(`worktree ${pr.key}`) ? t.muted : t.dim)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(`Create new worktree: ${lane.branch(pr)}`)
          .on_click((_e, cx) => { cx.stop_propagation(); this.newWorktree(lane, pr, cx); })
          .child(svg("mods/workspace-chrome/branch.svg").size(13))))
      .when(Boolean(lane.copy), (el) => {
        const c = lane.copy(pr);
        return el
          .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.copyText(c.text, c.text, cx); })
          .child(div().id(`copy-${lane.id}-${lane.key(pr)}`).p(4).rounded(4).flex_none().text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`Copy the link to ${c.text} (right-click the row: copy the key)`)
            .on_click((_e, cx) => { cx.stop_propagation(); this.copyText(c.link, c.link, cx); })
            .child(svg("mods/workspace-chrome/files.svg").size(13)));
      });
  }

  // Opens (or closes) the list of statuses a ticket can move to, as Jira allows them for it right now.
  toggleMenu(lane, pr, cx) {
    if (this.menu?.key === pr.key) { this.menu = null; cx.notify(); return; }
    const menu = { key: pr.key, loading: true, items: [], error: null };
    this.menu = menu;
    cx.notify();
    cx.spawn(async (cx) => {
      try { menu.items = await lane.transitions(pr); } catch (e) { menu.error = String(e?.message ?? e).split("\n")[0]; }
      menu.loading = false;
      cx.notify();
    });
  }

  menuRows(t, lane, pr) {
    const m = this.menu;
    const row = (id, ...kids) => h_flex().id(id).pl(26).pr(8).h(28).flex_none().rounded(6).items_center().gap(8).text_size(12).children(kids);
    if (m.loading) return [row(`tr-${pr.key}-loading`, div().text_color(t.dim).child("Loading statuses…"))];
    if (m.error) return [row(`tr-${pr.key}-err`, div().truncate().text_color(t.blocked).child(`jira: ${m.error}`))];
    if (!m.items.length) return [row(`tr-${pr.key}-none`, div().text_color(t.dim).child("No transitions available"))];
    const color = { new: t.dim, indeterminate: "#4c8dff", done: SIGNAL.green };
    return m.items.map((x) => row(`tr-${pr.key}-${x.id}`,
      div().size(7).flex_none().rounded(4).bg(color[x.category] ?? t.dim),
      div().flex_1().truncate().text_color(t.foreground).child(`→ ${x.to}`),
    ).cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(`Transition "${x.name}": ${pr.status ?? "?"} → ${x.to}`)
      .on_click((_e, cx) => this.moveTo(lane, pr, x, cx)));
  }

  moveTo(lane, pr, tr, cx) {
    this.menu = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const end = this.act(cx, lane)(`Moving ${pr.key} to ${tr.to}`);
      try {
        await lane.transition(pr, tr.id);
        end("done", `${pr.key} is now ${tr.to}`);
        this.refresh(lane, cx);
      } catch (e) {
        end("error", `Could not move ${pr.key}: ${String(e?.message ?? e).split("\n")[0]}`);
      }
    });
  }

  // A git worktree for a Jira ticket, on a new branch named after it, from the remote's default branch,
  // under the directory the Herdr worktree dialog uses; then a space opens on it, nested under the repo. If a worktree
  // already has that branch, it is just opened. These worktrees are not registered with the review
  // lane's cleanup, so nothing here is ever removed automatically.
  newWorktree(lane, t, cx) {
    if (cfg.jiraMock) { notify({ title: "Mock mode", body: "No worktree is created for sample tickets.", level: "info" }); return; }
    const name = `worktree ${t.key}`;
    if (this.creating.has(name)) return;
    this.creating.add(name);
    cx.notify();
    cx.spawn(async (cx) => {
      const branch = lane.branch(t);
      const end = this.act(cx, lane)(`Creating worktree ${branch}`);
      try {
        await loadConfig();
        const folder = cfg.repoFolder;
        const git = (args) => exec("git", args, { cwd: folder, timeout: 120000 });
        let dir = "~/.herdr/worktrees";
        try {
          const raw = await readTextFile(`${appHome()}/settings.json`);
          const d = raw ? JSON.parse(raw)?.worktrees?.directory : null;
          if (typeof d === "string" && d.trim()) dir = d.trim();
        } catch {}
        dir = dir.startsWith("~") ? home() + dir.slice(1) : dir;
        const path = `${dir}/${folder.replace(/\/+$/, "").split("/").pop()}/${branch}`;
        const listed = await git(["worktree", "list", "--porcelain"]);
        if (listed.code !== 0) throw new Error(listed.stderr.trim() || "git worktree list failed");
        let cur = null;
        let existing = null;
        for (const line of listed.stdout.split("\n")) {
          if (line.startsWith("worktree ")) cur = line.slice(9);
          else if (line === `branch refs/heads/${branch}`) existing = cur;
        }
        let target = existing;
        if (existing) {
          end("done", `Opened the existing worktree ${tilde(existing)}`);
        } else {
          if (listed.stdout.split("\n").includes(`worktree ${path}`)) throw new Error(`${tilde(path)} belongs to another branch`);
          const head = await git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
          const base = head.code === 0 ? head.stdout.trim() : "HEAD";
          if (head.code === 0) await git(["fetch", "origin", base.replace(/^origin\//, "")]); // best effort: an offline fetch just uses what is local
          const hasBranch = (await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
          const a = hasBranch ? await git(["worktree", "add", path, branch]) : await git(["worktree", "add", "--no-track", "-b", branch, path, base]);
          if (a.code !== 0) throw new Error(a.stderr.trim() || "git worktree add failed");
          target = path;
          end("done", `Created worktree ${tilde(path)} from ${base}`);
        }
        // A space, like the worktree dialog opens: left unnamed it follows the checkout folder and nests
        // under the repo in the sidebar. If one is already open on that folder, it is just shown.
        const open = spaces().find((x) => x.machine == null && x.folder === target);
        if (open) run("space.select", { id: open.id });
        else run("space.new", { folder: target });
      } catch (e) {
        end("error", `Worktree failed: ${String(e?.message ?? e).split("\n")[0]}`);
      }
      this.creating.delete(name);
      cx.notify();
    });
  }

  // Puts text on the clipboard and says so.
  copyText(text, what, cx) {
    cx.write_to_clipboard(text);
    notify({ title: "Copied", body: what, level: "success", timeout: 2500 });
    cx.notify();
  }

  dot(t, status) {
    if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (status === "blocked") return div().size(7).mx(3).flex_none().rounded(4).bg(t.blocked);
    if (status === "done") return div().size(7).mx(3).flex_none().rounded(4).bg(t.done);
    return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  }

  render(cx) {
    const t = theme();
    const collapsed = narrow();
    const sessions = this.sessions();

    if (collapsed) {
      const total = LANES.filter((l) => !l.disabled).reduce((n, l) => n + this.data[l.id].prs.length, 0);
      return v_flex().w_full().flex_none().items_center().py(6).bg(t.chrome).border_t(1).border_color(t.border)
        .text_size(11).text_color(t.dim).child(String(total));
    }

    const lanes = LANES.filter((l) => !l.disabled).map((lane) => {
      const d = this.data[lane.id];
      const open = !this.folded.has(lane.id);
      const mine = lane.tabName ? sessions.size : 0; // every open review tab: the number the limit checks
      const header = h_flex()
        .id(`lane-${lane.id}`)
        .px(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(lane.id) : this.folded.delete(lane.id);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none().text_color(t.dim))
        .child(div().truncate().text_color(t.dim).child(lane.label))
        .child(div().text_color(t.dim).child(String(d.prs.length)))
        .child(div().flex_1())
        .when(Boolean(lane.signal), (el) => el.children(["red", "yellow", "green"]
          .map((s) => [s, d.prs.filter((pr) => !pr.merged && pr.signal === s).length])
          .filter(([, n]) => n > 0)
          .map(([s, n]) => h_flex().gap(3).items_center().child(div().size(7).rounded(4).bg(SIGNAL[s])).child(div().text_color(t.dim).child(String(n))))))
        .when(Boolean(lane.maxSessions), (el) => el.child(div().text_color(t.dim).child(`${mine}/${lane.maxSessions}`)))
        .child(
          div().id(`refresh-${lane.id}`).p(2).rounded(4).text_color(t.dim)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Refresh")
            .on_click((_e, cx) => { cx.stop_propagation(); this.refresh(lane, cx); })
            .child(d.loading
              ? svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().spin(900)
              : div().text_size(12).child("↻")),
        );
      const body = !open ? [] : d.error
        ? [div().px(8).py(4).text_size(12).text_color(t.blocked).child(`${lane.errorLabel ?? "gh"}: ${d.error}`)]
        : d.prs.length === 0
          ? [div().px(8).py(4).text_size(12).text_color(t.dim).child(d.at ? (lane.empty ?? "Nothing waiting for your review.") : "Fetching…")]
          : lane.groupBy
            ? this.groups(lane, d.prs).flatMap((g) => {
              const gid = `${lane.id}:${g.name}`;
              const gopen = !this.folded.has(gid);
              return [
                h_flex().id(`group-${gid}`).px(8).h(26).flex_none().gap(6).items_center().text_size(11).cursor_pointer()
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => { gopen ? this.folded.add(gid) : this.folded.delete(gid); cx.notify(); })
                  .child(svg(`mods/workspace-chrome/chevron-${gopen ? "down" : "right"}.svg`).size(10).flex_none().text_color(t.dim))
                  .child(div().truncate().text_color(t.muted).child(g.name))
                  .child(div().text_color(t.dim).child(String(g.prs.length))),
                ...(gopen ? g.prs.map((pr) => this.prRow(t, lane, pr, sessions)) : []),
              ];
            })
            : d.prs.flatMap((pr) => [this.prRow(t, lane, pr, sessions), ...(lane.transitions && this.menu?.key === lane.key(pr) ? this.menuRows(t, lane, pr) : [])]);
      const log = !open ? [] : this.activity.filter((e) => e.lane === lane.id).map((e) =>
        h_flex().px(8).py(3).gap(7).flex_none().items_start().text_size(11.5)
          .tooltip(e.text)
          .child(e.state === "working"
            ? svg("mods/workspace-chrome/spinner.svg").size(12).mt(2).flex_none().text_color(t.working).spin(900)
            : div().w(12).mt(0).flex_none().text_color(e.state === "error" ? t.blocked : t.done).child(e.state === "error" ? "✕" : "✓"))
          .child(div().flex_1().min_w(0).text_color(e.state === "error" ? t.blocked : t.muted).child(e.text)));
      // Review sessions still open for PRs no longer in the lane (approved, merged...): they count
      // toward the limit, so they are listed to be opened or closed.
      const orphans = !open || !lane.tabName ? [] : [...sessions]
        .filter(([name]) => !d.prs.some((pr) => lane.tabName(pr) === name))
        .map(([name, s]) => h_flex()
          .id(`orphan-${lane.id}-${s.tab.id}`)
          .px(8).h(34).flex_none().rounded(8).items_center().gap(9).cursor_pointer()
          .hover((x) => x.bg(t.hover))
          .tooltip(`${name}\nThis PR is no longer waiting for your review. Click to open the session, close its tab to free the slot.`)
          .on_click(() => { run("space.select", { id: s.space.id }); run("tab.select", { id: s.tab.id }); })
          .child(v_flex().flex_1().min_w(0).gap(1)
            .child(div().truncate().text_size(12.5).text_color(t.muted).child(name.replace(/^review /, "")))
            .child(div().truncate().text_size(11).text_color(t.dim).child("session open · no longer waiting")))
          .child(this.dot(t, s.tab.status)));
      return [header, ...log, ...body, ...orphans];
    }).flat();

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .child(
        h_flex().px(16).h(41).pt(14).pb(5).flex_none().items_center()
          .child(div().text_size(11.5).font_medium().text_color(t.dim).child("My Work")),
      )
      .child(v_flex().id("lanes-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().mode("always").children(lanes));
  }
}
