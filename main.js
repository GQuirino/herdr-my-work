// My Work (mod folder: lanes): long-lived queues in the sidebar, between Spaces and Agents.
// For now one lane: review-lane. It fetches every open PR waiting for my review
// (gh search prs --review-requested=@me) for the checkout set in config.json (repoFolder) only, and keeps up to MAX_SESSIONS review
// sessions (tabs running claude) going at once. Click a PR to start or jump to its session.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, hc, home, appHome, readTextFile, spaces, panes, run, theme, checking, window, layout, notify } from "herdr";

const POLL_MS = 120000;

// Worktrees the review lane created: path -> { n, branch, newBranch }. Kept across restarts.
const loadWorktrees = () => { try { return JSON.parse(localStorage.getItem("worktrees") ?? "{}") ?? {}; } catch { return {}; } };
const saveWorktrees = (r) => { try { localStorage.setItem("worktrees", JSON.stringify(r)); } catch {} };
const SIGNAL = { red: "#e5534b", yellow: "#d9a441", green: "#3fb950" };

// Settings come from <mod folder>/config.json (see config.example.json). Loaded before every fetch.
const cfg = { repoFolder: null };
async function loadConfig() {
  let raw;
  try { raw = await readTextFile(`${appHome()}/mods/lanes/config.json`); }
  catch { throw new Error("Missing config.json: copy config.example.json to config.json and set repoFolder"); }
  let repoFolder;
  try { repoFolder = JSON.parse(raw)?.repoFolder; } catch { throw new Error("config.json is not valid JSON"); }
  if (typeof repoFolder !== "string" || !repoFolder.trim()) throw new Error("config.json: set repoFolder to your local checkout");
  cfg.repoFolder = repoFolder.trim().replace(/^~(?=\/|$)/, home());
}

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

const LANES = [
  {
    id: "awaiting-review-lane",
    label: "Awaiting Reviews",
    maxSessions: 3, // n: review sessions the lane keeps open at once
    groupBy: (pr) => pr.author?.login, // PRs are listed under their author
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
      const r = await exec("gh", [
        "pr", "list",
        "--repo", this.repo,
        "--search", "review-requested:@me draft:false",
        "--state", "open",
        "--json", "number,title,url,author,isDraft,updatedAt,headRefName,latestReviews",
        "--limit", "30",
      ], { timeout: 30000 });
      if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
      const repository = { name: this.repo.split("/")[1], nameWithOwner: this.repo };
      // Not approved yet: drop PRs whose latest review of mine is an approval (remembered in
      // this.approved, so cleanup can tell "approved by me" from "merged or closed").
      const approvedByMe = (pr) => (pr.latestReviews ?? []).some((v) => v.author?.login === this.me && v.state === "APPROVED");
      const all = JSON.parse(r.stdout || "[]");
      this.approved = new Set(all.filter(approvedByMe).map((pr) => pr.number));
      return all.filter((pr) => !approvedByMe(pr)).map((pr) => ({ ...pr, repository }));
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
    // The session a PR gets: a tab named after it, running claude.
    tabName: (pr) => `review ${pr.repository?.nameWithOwner}#${pr.number}`,
    // The session is read-only: it must not change the checkout or the PR. These are denied through
    // --settings (one value, so it can't swallow the task as a variadic flag would). Inline review
    // comments stay possible through `gh api`. A deny list can't stop every shell trick, so the
    // task says the same in words.
    agent: () => ["claude", "--settings", JSON.stringify({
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
    task: (pr) => [
      // The first line makes the session run the /code-review skill on the PR; the rest is its brief.
      `/code-review ${pr.url}`,
      `You are in a read-only review worktree of its head. Do not modify any file, do not commit or push, and do not change the PR (no merge, close, edit or push). Approve it or request changes (gh pr review) only when I ask you to, and never on your own.`,
      `Use gh pr view and gh pr diff, and read the code here. Find correctness bugs and risks, ranked.`,
      `You may write suggestions as inline comments on the PR: create a PENDING review with them (gh api repos/${pr.repository?.nameWithOwner}/pulls/${pr.number}/reviews, with a comments array of path, line, side and body, and no event), using a \`\`\`suggestion block where a concrete fix helps. Leave the pending review for me to submit.`,
      `You may also edit reviews and review comments that I authored on this PR (my pending review, or my posted inline comments), for example with gh api -X PATCH repos/${pr.repository?.nameWithOwner}/pulls/comments/<id>. Only edit mine: check the author is my login, and never touch anyone else's comments or reviews.`,
    ].join("\n"),
  },
  {
    // My own open PRs with feedback to address: changes requested, or approved/commented with
    // unresolved review threads. No new session: a click focuses the session already on the PR's
    // branch and hands it the list of comments to address.
    id: "changes-requested-lane",
    label: "Changes Requested",
    get folder() { return cfg.repoFolder; },
    empty: "No review feedback waiting on you.",
    fetch: async function () {
      await loadConfig();
      await identify(this);
      const query = `query($q:String!){ search(query:$q,type:ISSUE,first:30){ nodes{ ... on PullRequest{
        number title url isDraft updatedAt headRefName reviewDecision
        latestReviews(first:10){ nodes{ author{login} state body } }
        reviewThreads(first:100){ nodes{ isResolved isOutdated path line
          comments(first:20){ nodes{ author{login} body url } } } } } } } }`;
      const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`, "-f", `q=repo:${this.repo} is:pr is:open draft:false author:${this.me}`], { timeout: 30000 });
      if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
      const repository = { name: this.repo.split("/")[1], nameWithOwner: this.repo };
      const nodes = JSON.parse(r.stdout || "{}")?.data?.search?.nodes ?? [];
      return nodes
        .filter((pr) => pr?.number)
        .map((pr) => ({
          ...pr,
          repository,
          threads: (pr.reviewThreads?.nodes ?? []).filter((th) => !th.isResolved),
          // Review bodies that carry feedback: someone else's changes-requested or approval with text.
          reviews: (pr.latestReviews?.nodes ?? []).filter((v) => v.author?.login !== this.me && v.body?.trim() && (v.state === "CHANGES_REQUESTED" || v.state === "APPROVED")),
        }))
        // Only what is still open: an unresolved thread, or a changes-requested review whose text
        // says what to change. A changes-requested PR with every thread resolved and nothing else
        // to act on is not shown (the reviewer just hasn't re-approved yet).
        .filter((pr) => pr.threads.length > 0 || (pr.reviewDecision === "CHANGES_REQUESTED" && pr.reviews.some((v) => v.state === "CHANGES_REQUESTED")))
        .sort((a, b) => (b.reviewDecision === "CHANGES_REQUESTED") - (a.reviewDecision === "CHANGES_REQUESTED"));
    },
    key: (pr) => `${pr.repository?.nameWithOwner}#${pr.number}`,
    subtitle: (pr) => {
      const state = pr.reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : pr.reviewDecision === "APPROVED" ? "approved" : "comments";
      return `#${pr.number} · ${state} · ${pr.threads.length} unresolved · ${age(pr.updatedAt)}`;
    },
    // The session already working on the PR's branch: a terminal pane there, an agent first.
    pane: (pr) => {
      const c = panes().filter((p) => p.terminal && p.branch === pr.headRefName);
      return c.find((p) => p.program?.agent) ?? c[0] ?? null;
    },
    prompt: (pr) => {
      const clip = (s, n = 1500) => (s.length > n ? `${s.slice(0, n)}…` : s);
      const out = [
        `Address the review feedback on PR #${pr.number} (${pr.url}) for branch ${pr.headRefName}.`,
        `Review decision: ${pr.reviewDecision ?? "none"}.`,
      ];
      for (const v of pr.reviews) out.push(``, `Review by @${v.author?.login} (${v.state}):`, clip(v.body.trim()));
      out.push(``, `Unresolved review threads (${pr.threads.length}):`);
      pr.threads.forEach((th, i) => {
        const [first, ...replies] = th.comments?.nodes ?? [];
        out.push(``, `${i + 1}. ${th.path ?? "?"}${th.line ? `:${th.line}` : ""}${th.isOutdated ? " (outdated)" : ""}`,
          `   @${first?.author?.login ?? "?"}: ${clip((first?.body ?? "").trim()).replace(/\n/g, "\n   ")}`);
        for (const c of replies) out.push(`   ↳ @${c.author?.login ?? "?"}: ${clip((c.body ?? "").trim(), 600).replace(/\n/g, "\n     ")}`);
        if (first?.url) out.push(`   ${first.url}`);
      });
      out.push(``, `Work through them one at a time: make the fix, or say why it shouldn't change. Don't push or reply on GitHub until I say so.`);
      return out.join("\n");
    },
  },
  {
    // All my open PRs (any repo), merged ones are left out, each with a signal:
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
      await identify(this);
      const query = `query($open:String!){
        open: search(query:$open,type:ISSUE,first:50){ nodes{ ...pr } } }
        fragment pr on PullRequest { number title url isDraft state updatedAt mergedAt headRefName
          mergeable mergeStateStatus reviewDecision repository{ name nameWithOwner }
          latestReviews(first:20){ nodes{ author{ login } state } }
          commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts(first:100){ nodes{ __typename
            ... on CheckRun{ name status conclusion } ... on StatusContext{ context state } } } } } } } }`;
      const r = await exec("gh", ["api", "graphql", "-f", `query=${query}`,
        "-f", `open=is:pr is:open draft:false author:${this.me}`], { timeout: 30000 });
      if (r.code !== 0) throw new Error(r.stderr.trim() || `gh exited ${r.code}`);
      const data = JSON.parse(r.stdout || "{}")?.data ?? {};
      const rank = { red: 0, yellow: 1, green: 2 };
      return (data.open?.nodes ?? [])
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
          const changers = [...new Set((pr.latestReviews?.nodes ?? []).filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.author?.login).filter(Boolean))];
          const conflict = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
          let signal = "green";
          if (!merged) {
            if (changers.length || ci === "FAILURE" || ci === "ERROR" || conflict) signal = "red";
            else if (ci === "PENDING" || ci === "EXPECTED" || pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "BEHIND") signal = "yellow";
          }
          return { ...pr, merged, ci, ciFailing: failing, ciWaiting: waiting, changers, conflict, signal };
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
      if (pr.changers.length) out.push({ text: `changes: ${pr.changers.join(", ")}`, color: SIGNAL.red });
      return out;
    },
    tooltip: (pr) => `${pr.title}\n${pr.repository?.nameWithOwner}#${pr.number}${pr.merged ? " · merged" : ""}${pr.ciFailing?.length ? `\nCI failing: ${pr.ciFailing.join(", ")}` : ""}${pr.ciWaiting?.length ? `\nCI waiting on: ${pr.ciWaiting.join(", ")}` : ""}${pr.changers.length ? `\nChanges requested by ${pr.changers.join(", ")}` : ""}`,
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
    this.creating = new Set(); // sessions whose worktree is being made
    this.activity = []; // background actions shown in the lane: { text, state }
    this.data = {}; // lane id -> { prs, error, loading, at }
    for (const lane of LANES) this.data[lane.id] = { prs: [], error: null, loading: false, at: 0 };
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      for (const lane of LANES) this.refresh(lane, cx);
    });
    for (const lane of LANES) this.refresh(lane, cx);
  }

  refresh(lane, cx) {
    const d = this.data[lane.id];
    if (d.loading) return;
    d.loading = true;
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
        const path = await lane.worktree.call(lane, pr, this.act(cx, lane));
        const end = this.act(cx, lane)(`Launching session ${name}`);
        run("tab.new", { name, folder: path, argv: lane.agent(), task: lane.task(pr) });
        end("done", `Launched session ${name}`);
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

  // Changes Requested lane: focus the session on the PR's branch and hand it the comments.
  pick(lane, pr, cx) {
    const pane = lane.pane(pr);
    if (!pane) {
      // No session on the branch: look for a git worktree that has it checked out, and open one there.
      const key = `${lane.id}:${pr.number}`;
      if (this.creating.has(key)) return;
      this.creating.add(key);
      cx.spawn(async (cx) => {
        const act = this.act(cx, lane);
        const end = act(`No open session on ${pr.headRefName}, looking for its git worktree`);
        try {
          const r = await exec("git", ["worktree", "list", "--porcelain"], { cwd: lane.folder, timeout: 30000 });
          if (r.code !== 0) throw new Error(r.stderr.trim() || "git worktree list failed");
          let path = null;
          let cur = null;
          for (const line of r.stdout.split("\n")) {
            if (line.startsWith("worktree ")) cur = line.slice(9);
            else if (line === `branch refs/heads/${pr.headRefName}`) path = cur;
          }
          if (!path) {
            end("error", `No git worktree has ${pr.headRefName} checked out`);
          } else {
            end("done", `Found git worktree ${tilde(path)}`);
            const launched = act(`Launching session on ${tilde(path)}`);
            run("tab.new", { name: `address #${pr.number} ${pr.headRefName}`, folder: path, argv: ["claude"], task: lane.prompt(pr) });
            launched("done", `Launched session on ${tilde(path)} with ${pr.threads.length} review comments`);
          }
        } catch (e) {
          end("error", `Worktree lookup failed: ${String(e?.message ?? e).split("\n")[0]}`);
        }
        this.creating.delete(key);
        cx.notify();
      });
      return;
    }
    run("pane.focus", { pane: pane.pane });
    // A session exists: just open it, and check where the PR stands now (nothing is sent to it).
    const checkKey = `${lane.id}:${pr.number}`;
    if (this.creating.has(checkKey)) return;
    this.creating.add(checkKey);
    cx.spawn(async (cx) => {
      const end = this.act(cx, lane)(`Opened session on ${pr.headRefName}, checking the status of #${pr.number}`);
      try {
        const prs = await lane.fetch.call(lane);
        const d = this.data[lane.id];
        d.prs = prs;
        d.error = null;
        d.at = Date.now();
        const now = prs.find((p) => p.number === pr.number);
        if (!now) end("done", `#${pr.number} has no open review feedback anymore`);
        else {
          const decision = now.reviewDecision === "CHANGES_REQUESTED" ? "changes requested" : now.reviewDecision === "APPROVED" ? "approved" : "comments";
          end("done", `#${pr.number}: ${decision}, ${now.threads.length} unresolved thread${now.threads.length === 1 ? "" : "s"}`);
        }
      } catch (e) {
        end("error", `Could not check #${pr.number}: ${String(e?.message ?? e).split("\n")[0]}`);
      }
      this.creating.delete(checkKey);
      cx.notify();
    });
  }

  prRow(t, lane, pr, sessions) {
    const session = lane.tabName ? sessions.get(lane.tabName(pr)) : null;
    const branchPane = lane.pane?.(pr);
    const status = lane.pane ? branchPane?.status : session?.tab.status;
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
      .when((session?.tab.active && session?.space.active) || branchPane?.focused, (el) => el.bg(t.selected))
      .hover((s) => s.bg(t.hover))
      .tooltip(lane.tooltip?.(pr) ?? pr.title)
      .on_click((_e, cx) => (lane.link ? cx.open_url(pr.url) : lane.pane ? this.pick(lane, pr, cx) : this.open(lane, pr, sessions, cx)))
      .when(Boolean(lane.signal), (el) => el.child(div().size(9).flex_none().rounded(5).bg(SIGNAL[pr.signal])))
      .child(
        v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(12.5).text_color(pr.isDraft ? t.muted : t.foreground).child(pr.title))
          .child(lane.chips
            ? h_flex().gap(6).min_w(0).overflow_hidden().text_size(11)
              .children(lane.chips(pr).map((c) => div().flex_none().whitespace_nowrap().text_color(c.color ?? t.dim).child(c.text)))
            : div().truncate().text_size(11).text_color(t.dim).child(sub)),
      )
      .when(Boolean(session || branchPane), (el) => el.child(this.dot(t, status)));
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
      const total = LANES.reduce((n, l) => n + this.data[l.id].prs.length, 0);
      return v_flex().w_full().flex_none().items_center().py(6).bg(t.chrome).border_t(1).border_color(t.border)
        .text_size(11).text_color(t.dim).child(String(total));
    }

    const lanes = LANES.map((lane) => {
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
        ? [div().px(8).py(4).text_size(12).text_color(t.blocked).child(`gh: ${d.error}`)]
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
            : d.prs.map((pr) => this.prRow(t, lane, pr, sessions));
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
