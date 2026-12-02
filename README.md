# Jev Advisor

An Orca Lab plugin that judges what your agents are about to do, before
they do it — and stays out of the way the rest of the time.

Agents run commands. Most are harmless and interrupting you about them is
noise; a few are not, and finding out afterwards is expensive. This plugin
puts a fast, cheap judgement in front of every command an agent issues:
one that lets `npm test` and `rm -rf node_modules` through without a word,
refuses `terraform apply` and `git push --force` outright, and — for
everything else Jev sees as risky — hands the coding model a concrete
reason instead of interrupting you. A person is only asked when your own
team policy says a human has to decide; nothing else stops to ask anymore.

The judgement is made by [Jev](https://typesafe.ai) (TypeSafe), which
answers small typed questions in a few hundred milliseconds for a fraction
of a cent — not by a large model reasoning about your shell.

## What changed in 0.13.17

- **Advice you always re-run unchanged stops interrupting.** When the gate's risk advice for the same simple command, such as `gh pr view`, was re-run unchanged the last 8 times in a project, the next one goes ahead and the advice is passed along quietly. Anything denied by a rule or policy, deploys and publishes, compound or scripted commands, pushes, merges and deletes are never quieted.
- **Refusals say what to do instead.** A discard the gate cannot read now suggests a reversible `git stash` and a plain retry, and a refused write on main points to a branch or worktree and a pull request. The Board counts these as refused by the gate rather than as approvals left waiting.
- **Long sessions compact at a safe moment.** Past 200k tokens of context, the context steward compacts at the end of a turn that finished cleanly, never in the middle of a running tool, a failed edit or failing tests. The Board shows how many steps re-read more than 200k each day.
- **The skill list is left out when nothing fits.** When no skill comes close to fitting the first prompt, the long list of skills is not sent, which saves tokens on every later step. The Board shows how often that happened and whether a skill was used anyway.

## What changed in 0.13.16

- **Notes in git-ignored files on main go ahead.** From a checkout on main, a plain write to a file git ignores, such as `cat > odd/tasks/x.md <<'EOF'` into an excluded `odd/`, is no longer refused as a write on main. Only simple writes qualify (`cat`, `echo`, `printf`, `tee`, `cp`, `mv`, `mkdir`, `touch`), and git must confirm every file is ignored and untracked. Anything else is still judged as before: a `cd`, links, variables, scripts, `sed -i`, a symlink or hard link, a submodule, or a write to `.gitignore` or the excludes files.
- **Writes inside a submodule are judged again.** On main, a write inside a submodule, or through a link into one, slipped past `never_write_to_main`. It is now asked about.
- **A dev Orca no longer rewrites the release accounts' hooks.** A dev Orca whose accounts folder links to the release vault installs only its own home target.

## What changed in 0.13.15

- **A cancelled CI run no longer reads as a failure.** When a newer commit on the same branch cancels a run, the CI notice says "superseded by" and names the newer commit, instead of failure. A run cancelled with no newer commit says "cancelled", never "passed". A real failure on your latest commit, a required check included, is still reported as failure.

## What changed in 0.13.14

- **`orca game push` from a checkout on main goes ahead.** It only sends the continue prompt to your members' terminals, yet Jev refused it as a write on main. Orca game commands that message terminals or only read (`push`, `state`, `leads`, `member`, `history`, `metrics`, `events` and similar reads) are no longer judged against `never_write_to_main`. Commits, pushes to main, scripts run in the checkout and Orca commands that create files or worktrees still are.

## What changed in 0.13.13

- **One save for the whole Configuration panel.** Change what you need on every tab and every account, then press the one bar at the bottom ("Save changes (N)"). Discard puts back what was saved. If any field is wrong, nothing is written. The Jev key, the Cloudflare credentials and the module switches still apply on their own.
- **Shorter text.** Each section shows one line; "What is this?" opens the full explanation.
- **Tool selection can be off, and starts off.** It now has Off, Measure and Active. Off asks Jev nothing. A week of measurement found its advice matched the tool actually used 27.2% of the time, below always guessing Bash (69.2%). An earlier choice is kept.

## What changed in 0.13.12

- **An Orca member starts on the model its task needs.** Jev now reads the TASK block of a member's Orca brief, so a read-only audit can start small instead of keeping the launch model. The brief's CLI part and the project lessons are never sent to Jev.
- **Code keeps the strong model.** A member that starts small is raised to Opus 5.5 as soon as it edits code or a high-risk path. Review and design work never run below Opus 5.5. A failing test, a fix and a failing test again raise the effort one step. Near a 5-hour or 7-day limit, only confident reading or running work shifts down.
- **The status line says why.** After the model it names who chose it: Jev's judged kind, the code floor, or a raise and its reason.
- **Measure it.** `npm run measure-member-routing -- --from <date> --to <date>` reports tokens, model mix, escalations and CI pass rate for Orca member sessions.
- **The cost report counts real Jev calls.** Steward rows that reuse a verdict or only log an engine event no longer count as calls or failures.

## What changed in 0.13.11

- **Unsure or implementation work runs on Opus 5.5.** When Jev is unsure of a turn (below 0.7) or says it implements something, the router raises it to at least Opus 5.5 instead of keeping a smaller model. A turn that only reads can still start on Haiku.
- **Your `/model` choice stays.** After you pick a model with `/model`, the router stops changing it for the rest of the session, and the status line names it at once.
- **The board keeps saving.** A board that had grown to Orca's storage limit was being refused; it now keeps the most recent entries within half the limit.

## What changed in 0.13.10

- **The rule that protects main stops refusing work that never touches it.** Landing a reviewed pull request with `gh pr merge`, rebasing a feature branch, and writing a file git ignores (`tmp/handoff.md`, `.claude/settings.local.json`) are no longer read as writing to main. Editing, committing or merging local work on main is still refused. The Advisor panel offers the new wording as a changed team policy; adopt it there.

## What changed in 0.13.9

- **Jev reports its state to Orca from member panes.** A pane that runs inside Orca but is not drawn by the game sends its model, effort, pins and what Jev is doing to Orca, so the lead's Panel can show it on each member's card. Nothing runs unless Orca gives the pane an absolute path to its CLI, and older Orca builds ignore the report.

## What changed in 0.13.8

- **The gate costs less per command.** Every check used to send Jev and Clef the rules that only permit things, and those answers never changed the verdict. They are no longer sent, so each check is about a quarter smaller. Clef's free daily allowance now covers about a third more checks.
- **More read-only commands skip the check.** `git grep`, `git ls-files`, `git merge-base` and similar git reads, `ps`, `pgrep` and `lsof`, and searches with a `<` or `>` inside quotes are no longer sent to Jev or Clef at all. `git diff --output=file` writes a file, so it now goes to Jev or Clef, where before it skipped the check.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.7

- **Shorter advice to the coding model.** When Jev advised the model to take a second look, it repeated the command the model had just written and what that command obviously does, such as "triggers a deployment workflow". Now it says only what the model does not already know, which costs fewer tokens on every advice. The line you see in the session is the same as before.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.6

- **Jev no longer leaves git locked.** When Jev checked a git command in a large repository, it could leave an empty `index.lock` file behind. Then the next git command in that folder failed with "Unable to create index.lock" until someone deleted the file by hand. Jev's own git reads now never lock the repository.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.5

- **Jev no longer stops ordinary work in a checkout on main.** The `never_write_to_main` policy was asked about any command run from such a checkout. So looking up a process (`pgrep`, `ps | grep`), or creating, linking or deleting files outside the repository, was refused as if it wrote to main. Now the policy is asked only when the command can write inside that checkout: a commit, a file created or edited in the repo, a script run there. Commands that only read, or that write only to `/tmp` or your home folder, go ahead.
- **A few forms that used to skip Jev entirely are now judged.** For example, a `find` whose delete option is written with quotes, or a `sort` that writes its output to a file.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.4

- **Clef now decides, Jev takes over when needed.** In «Ambos», Clef answers first for every command, including the ones your policies apply to, until its free daily quota runs out; then Jev answers as before. When Clef sees that one of your policies might apply, when it is unsure or when it fails, Jev answers that command. This uses both credits.
- **You can see who decided.** The gate's message starts with `clef ·` or `jev ·`, the advice the coding model gets names Clef or Jev, and the board shows the provider of each recent decision, Clef's and Jev's answers separately, and each one's response time. With «Solo Jev» everything reads exactly as before.
- **The quota estimate is honest.** Configuration says that with about 20 policies Clef's free quota covers about 180 gate calls a day, not 950.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.3

- **Your saved settings can no longer be wiped by a slow read.** When Orca was slow to answer, the Configuration panel could show a section as empty and Save would then write that empty value over what you had saved; that is how a list of policies disappeared. Now the panel only saves a section it has actually read: it shows "Leyendo lo guardado…" while it tries again, says so if it cannot read it, and Save tells you which sections it left alone. While a section has not loaded, its controls stay disabled, so a late answer cannot overwrite what you typed, and an older answer never replaces something you just saved. It also never saves an empty policies list or destination list over stored ones unless you removed the rows yourself.
- **The modules show their state again.** After a failed read they appeared neither on nor off. Now they say "Leyendo el estado de los módulos…" while the panel tries again, with the state you chose once it arrives.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.2

- **The gate keeps its Jev key.** A hiccup reading Orca's secret store could make the gate lose its Jev key until you saved it again. Now a failed read leaves the saved key where it is.
- **The configuration shows what you saved.** Reopening Configuration showed "Solo Jev" for a few seconds (or for good, if Orca was slow to answer), even when you had saved "Ambos", and your Cloudflare credentials as missing. Your choice was saved and in use the whole time; the panel was just showing its default before reading it. Now the section says "Leyendo el proveedor guardado…" until your choice arrives, tries again if Orca does not answer, and shows "Comprobando…" for the credentials until it knows. After you save the credentials, the boxes are emptied as before and the status shows their last four characters.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.1

- **Jev leaves alone the model and effort Orca's agent game launched an agent with.** When a game member is started with a model or an effort (from the project's `orchestrator.model` / `orchestrator.effort`, or a launch that names one), Jev's model router no longer switches it. A pinned model stays, and Jev still adjusts the effort unless that is pinned too; a pinned effort stays, and Jev still picks the model unless that is pinned too. The same holds for the subagents that agent starts. The status line says "kept: pinned by Orca" instead of claiming a switch.
- **Only inside Orca's game panes.** In plain Claude Code, or an Orca pane without the game (or with the game's band hidden), Jev routes exactly as before.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.13.0

- **Choose who judges your commands: Jev, Clef or both.** Clef is Cloudflare's model on Workers AI, with a free daily allowance. In Both, Clef answers first and Jev answers whenever Clef is unsure, fails or has spent the day's free allowance. Set it in Configuration → Decision provider with your Cloudflare account id and a Workers AI token. Nothing changes until you choose it: after updating, Jev still judges everything.
- **The board shows who decided,** how often Jev was asked instead, and how much of today's free Clef allowance is used. Clef stops before the free allowance ends, so it never bills your Cloudflare account.
- **"Solo medir"** replaces "Sombra" as the Spanish name for a module that only measures.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.12.2

- **Memory costs less, saves the same.** When your agent already saved a memory itself in a turn, the Memory module no longer re-reads the whole session to draft one it would throw away, and it no longer asks Haiku about messages a plugin posted (such as the CI watcher's "CI … success" notes).

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.12.1

- **Jev shows again in a game pane with the game's band hidden.** When Orca's agent game runs with its band (HUD) turned off, Jev now draws its own status line and agents band, as it does everywhere else.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.12.0

- **Jev inside Orca's agent game.** In a Claude Agent Teams pane that Orca opens with its game, Jev no longer draws its own status line or its agents band over the scene. It keeps working exactly as before and hands the same information (model, effort, running agents, CI watches and its notices) to the game, which shows it in its own style. Everywhere else nothing changes.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.11.1

- **Your agents show beside a project's own band.** When a project's plugin draws its own band above the prompt (a fleet or orchestrator band, say), the running agents with their model and effort, and the CI watcher's rows, used to step aside and not show at all. They now sit right under that band.
- **A shorter status line.** "no skill" and "tools: no change" are no longer printed when nothing was picked, so the model and router part fits a narrow pane; a turn with nothing to say clears the line instead of leaving the last skill showing.
- **Why a quota could not be read.** When Orca cannot read an account's quota, the Consumption tab now shows Orca's own reason under that account instead of a bare "error".

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.11.0

- **One time window for the whole board.** The 24 h / 7 days / this version / all chips now sit above the tabs and every tab follows them, not only Gate. They start at 24 h, so the board is no longer near-empty right after an update. Every card says which window it shows; a card that cannot follow it (live states, account quota, the last 10 decisions) says so. Usage, router and steward logs are kept for 8 days, so under "all" those cards say they show the 8 days that are kept.
- **Your modules are on the board.** The last tab is now Modules: Memory (state, where it saves, turns evaluated, saves to Engram, files written, conflicts pending), the CI watcher (watches, `gh` calls, agent polls avoided) and verify-done, each with its Off / Shadow / Active state, beside the skills mod.
- **Cards read right.** Per-project router savings and the Consumption total come from the same calculation, so they add up. Token usage shows totals per model; calibration, Jev latency, steward and recommendations say what they measure; the header counts agents active in the last 24 h. Numbers, money, verdicts and live states follow the board's language, and labels no longer get cut on a phone.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.10.1

- **The model router knows your cache in moved sessions too.** When a session's folder changed after it started (a worktree you removed, say), the router could not find its transcript on Orca accounts and treated the cache as warm. It now finds it, so a switch after a long break is again counted as free there.
- **Memory saves always land where Claude Code reads them.** Claude Code reads only the first 200 lines (and 25,000 bytes) of a project's `MEMORY.md`. In a longer index, a rule the Memory module saved went to the end and was never read. It now goes above the first entry, so the next session sees it.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.10.0

- **Memory in Active now saves to Engram.** In 0.9.0, Active wrote only when you had no Engram; with Engram live it just measured. Now, with the Memory module on Active and Engram live, what is worth remembering is saved to Engram.
  - **Rules and preferences are also kept as files.** Corrections about how to work (feedback) and facts about you (user) are copied into Claude Code's auto-memory folder, with one line in `MEMORY.md`, so every new session reads them without a search. Project facts and references go to Engram only.
  - **Conflicts.** When Engram says a new memory may clash with an older one, Haiku reads only those two memories (never your conversation) and records the clear cases in Engram. The rest stay pending in Engram, where your agent sees them; nothing is lost. The card shows how many were left pending this week.
  - **No double saves.** If your agent already saved to Engram in a turn, the module saves nothing of its own for that turn.
  - **If Engram fails** (it does not answer, errors, or takes more than 10 seconds), the memory is written to the auto-memory folder as a file marked `pending_engram`, as in 0.9.0. The next session that finds Engram working passes it to Engram, then turns the file into a copy (rules and preferences) or removes it (project facts and references), after a byte-for-byte backup in `.memory-backup/`. A file you changed in the meantime is left alone.
  - **If Engram's permission is refused,** Active keeps measuring and the card tells you to allow Engram's tools.
  - **Cost.** Unchanged per turn (one Haiku call, one fork per turn marked for an update). Each conflict adds one Engram read, one small Haiku call and one Engram verdict. Haiku calls and forks count against your Max plan quota.
  - The default stays Shadow, so nothing changes until you choose Active.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.9.1

- **Older Engram is recognised as working.** Engram 1.12.0 has no `mem_current_project`, the read-only call the Memory module used to check that Engram answers. The call always failed, so a working Engram was logged as "configured but not answering" on every row, and Active would have written memory files while your agent was saving to Engram too. The module now makes that check only when Engram lists the tool; otherwise the listed Engram tools decide that Engram is live. Updating Engram (`brew upgrade engram`) is still worth it.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.9.0

- **Memory can now save for you (Active).** Until now the Memory module only measured. Set it to Active in Settings → Jev Advisor → General → Modules → Memory and, when you do not use Engram (or Engram is configured but not answering), it saves what is worth remembering into Claude Code's own auto-memory folder for the repository: one file per memory, plus one line in `MEMORY.md`, which Claude Code reads at the start of every session. The default stays Shadow, so nothing changes until you choose Active.
  - **With Engram live, Active does not write yet.** It keeps measuring exactly as Shadow, and the card says so. Writing to Engram arrives in a later release.
  - **What it reads and sends.** Haiku sees your `MEMORY.md` (up to 8,000 characters) and the last exchange (up to 12,000 characters, secrets masked, only the names of the tools used). On every turn Haiku marks for an update, a fork of your session (your session's own transcript, plus your current memory files: up to 40 files, 40,000 characters) drafts what to save. Both go to Anthropic as part of your Claude Code use, like the session itself.
  - **What it writes.** New memory files, their line in `MEMORY.md`, and, before it rewrites a file that already exists, a byte-for-byte copy in `.memory-backup/<date>/` inside the same folder. It never deletes a memory in this release. Each save is first written to a queue in the plugin's cache directory, so a crash never loses it: the next session start finishes it, once.
  - **Cost.** One Haiku call per answered turn, and one fork per turn Haiku marks for an update (in Shadow it was 1 in 5 of those). Both count against your Max plan quota.
  - **Your agent keeps its own memory habits.** If it saves something itself, that stays; the module reads the current files, so it updates a memory instead of adding a duplicate.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.8.3

- **Model router on Team and Enterprise accounts.** The router now knows whether your prompt cache is warm or cold on every account. Until now, on Team and Enterprise organizations Claude Code kept back the turn-end event the router used, so it never knew, and it priced every switch as if the cache were warm. It now reads the cache from the session's transcript itself, on macOS and Linux. When it still cannot tell, the decision log says why.
- **What a quality switch cost.** A switch up to a stronger model or a higher effort now logs what re-writing the context cost. The decision itself is unchanged: quality never waits.
- **A CI band you can read.** While CI runs, the band says which workflow is running, for how long, and how long it usually takes, and warns when it is slower than usual. When it ends it says whether it passed or which workflow failed, and after how long.
- **Jev key without credit.** When Jev answers 402, the notice says your Jev key has no credit or plan, instead of "Jev unreachable". Commands still pass, as before.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.8.2

Two new modules and two measurements, all starting in Shadow: they log what they would do and change nothing until you choose Active.

- **Memory (new module, Shadow only for now).** Works with or without Engram. It detects Engram at session start; with Engram live, Engram would hold everything and your auto-memory only the rules for how to work and the facts about you; without Engram, auto-memory holds everything. In Shadow, after each answered turn, a Haiku call decides whether anything is worth remembering, and on 1 in 5 of those a fork of the session drafts it. Nothing is saved: it only counts, and compares with what your agent saved on its own. **Cost:** one Haiku call per answered turn plus those forks, both against your Max plan quota; the only Engram call is a read-only check once a session. Turn it off in Settings → Jev Advisor → General → Modules → Memory. Active, which saves for the agent, comes in a later release.
- **CI watcher (new module).** After a push, a pull request or a merge, it watches the CI run with `gh` and tells you when it ends. In Shadow it counts how often the agent polled CI or slept meanwhile; in Active it also tells the agent once, when it is idle, so it does not have to poll. No Jev or model calls.
- **Steward before the cache goes cold.** An idle, large session is compacted shortly before its prompt cache expires, while compacting is cheap, so coming back does not re-write the whole context. It stays out of the way of Claude Code's own idle compaction. Starts in Measure; the switch is on the steward's row in the Models tab.
- **Typing before send.** The Skills card shows how long you take between your last keystroke and sending. It decides whether choosing skills while you type is worth building.
- **Gate:** `git add -A`, `git add .` or a folder now asks when it would stage a secret file such as `.env` (a gitignored one is fine).

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.8.1

- **A secret file no longer reaches a remote silently.** Until now, `git add -f .env`, `git add .env && git commit` and a push of a commit carrying `.env` went through with no question. The command gate now asks before staging, committing or pushing a file that looks like a secret (`.env`, private keys, `credentials*.json`, `.netrc`, `.git-credentials`, and `.npmrc`/`.pypirc` holding a literal token), and the question names the file. `.env.example`, `.env.sample` and `.env.template` are not secrets. A push is checked commit by commit, so a `.env` added and deleted again before the push is still caught. This check is always on while the Gate module is on; a remembered authorization or a cached answer never skips it.
- **Model switches after a break are no longer held back.** Switching model or effort normally costs a cache rewrite, so the router waits until a switch pays for itself. After an idle gap longer than the prompt cache's lifetime the cache is cold anyway, so the router now treats that switch as free. The board's Model router card shows how many switches this allowed in the last 7 days.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.8.0

A sixth module, **Verify done**, measures how often an agent ends a turn saying the work is done when the turn itself shows nothing verified it: it edited files and no test passed. It only measures. Nothing is blocked and no answer changes; what you get is a local log and a count, so that a week of data can decide whether a version that stops such a turn is worth building.

- **When it asks Jev.** After a main-conversation turn that ended with an answer, and only when that turn edited files and no test passed (none ran, or one failed). Every other turn makes no Jev call and writes nothing; a subagent's turn and an interrupted turn are skipped. On a week of real use, 130 of 1,252 turns qualified: about 0.1 Jev calls per prompt.
- **What it sends Jev.** The turn's final message, with credential values masked first (the same masking as the command gate) and then cut to 1,200 characters, keeping its start and its end (a repository or branch name written in the message is sent as written); and counts only: tool calls, files edited, tests run and whether they passed, whether it committed, pushed or opened a pull request. Never file contents, nor the commands or paths the turn used.
- **What it keeps.** One row per turn it asked about, in `verify-done-decisions-<hour>.jsonl` in the plugin's cache directory (`~/.cache/orca-supervisor` on Linux): Jev's reading (claimed done, not claimed, no claim), its confidence, whether a blocking version would have stopped the turn, the counts and how long the call took. No message text. `npm run measure-module-cost` reports how many turns would have been stopped.
- **On from the start, in Shadow.** The five modules from 0.7.0 start Active so an update keeps what they did before. Verify done did nothing before, so it starts in Shadow: the measurement is its whole purpose. It offers Off and Shadow only.
- **To turn it off:** Settings → General → Modules → Verify done → Off. Off makes no Jev call and writes no row, from the next turn on.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.7.1

0.6.29 and 0.7.0 could not be installed or updated from Orca: the repository had grown past the 50 MiB Orca accepts for a plugin, so "Check for update" stopped at "Could not prepare this plugin for review". 0.7.1 is 0.7.0 at about 7 MiB, with a test that keeps it well under the limit. If you are on 0.6.28 or earlier, update straight to 0.7.1.

## What changed in 0.7.0

Every feature is now a module you can switch off, so a part you do not use costs nothing: no hook process, no Jev call and no background work. The switches are the new **Modules** section at the top of Settings → General.

- **Five modules.** Gate (Bash and file-edit checks, deny tier, policies), Model router (model and effort per prompt and per subagent, the subagent band, turn usage), Context steward (compaction and `/clear` suggestions), Skill and tool selection, and Board. The API key, the Claude Code integration, the catalog and the commands are the base and always run.
- **Three states.** Off, Shadow and Active. Shadow measures and logs what the module would do without changing your turns: it caps the module's own controls at measurement. Gate and Board have no measurement mode, so they offer Off and Active only. Each card shows what the module costs, from a week of measured real use.
- **Nothing changes until you choose.** With no choice saved every module is Active: the same features and decisions as 0.6.29, with a lighter background refresh (below). Verify done is the exception: it was added in 0.8.0 starting in Shadow, and since 0.13.0 it starts Off, because 11 of the 12 turns it flagged in five days were false positives. A saved choice is kept.
- **Router and steward Off moved.** The per-account Off of the model router and of the context steward is no longer offered in the Models tab; the module's Off replaces it, for every account at once. An account that already had Off stored keeps it, and the control stays visible there so you can change it.
- **No reload.** Turning a module off removes its hooks from every `settings.json` the plugin manages and stops its worker jobs at once; turning it on puts them back. The skills mod reads the choice on every hook call, so a running session follows it too. A session that was already open before the plugin updated keeps its old mod until you restart it.
- **The agent cannot switch the gate off.** The module file (`~/.config/orca-supervisor/feature-modules.json`) is one of the gate's own files: an Edit, a Write, a heredoc, `sed -i`, `cp`, `mv` or `rm` on it is refused, like the policies.
- **Orca does less in the background.** The worker used to refresh every panel figure every 15 seconds whether a panel was open or not, about 730 node processes an hour. Figures only a panel shows now refresh while a panel shows them: about 240 an hour with no panel open and every module on, and none with the model router off. The rest (the model readiness mirror and the account quota) keep their cadence because the router decides from them. These are counts from the code; the live measurement on a released build is pending.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.6.29

The model router's cheapest tier now runs on Claude Haiku 5.5. Simple work (a greeting, a one-line question, reading a file) used to go to Haiku 4.5, at $1 / $5 per million tokens. Haiku 5.5 costs $0.10 / $0.50 when the prompt is up to 100,000 tokens: ten times less per token. Its tokenizer counts the same text as about 30% more tokens, so for the same text the saving is nearer 7 to 8 times. Above 100,000 tokens of prompt the whole request is priced at $0.50 / $2.50, which is only about half of Haiku 4.5 per token (about 1.5 times cheaper for the same text), so the saving is smaller on long contexts.

- **Who moves.** A fresh install uses Haiku 5.5 for the simple tier. An install whose Haiku 4.5 row is still exactly the one every earlier release shipped moves to Haiku 5.5 when the plugin starts. Haiku 4.5 stays in your list, unranked and never chosen, and Haiku 5.5 inherits the row's "available" switch. Nothing you changed is touched: a Haiku 4.5 row you edited (rank, label, prices, anything), a catalog that already has Haiku 5.5, or another model on the simple tier stays as it is. Every other change to your model list is still an offer you accept.
- **Effort.** Haiku 5.5 takes an effort level, unlike Haiku 4.5, and defaults to `medium`. The simple tier keeps asking for `medium`, so the model runs at what it would anyway. The Models tab shows the control for it; an account that kept Haiku 4.5 still shows no control. Nothing measured Haiku 5.5 yet, so no lower level is chosen for you. Sonnet 5.5 stays at `medium` here too: that is Claude Code's default, not the API's (`high`).
- **Prices.** Haiku 5.5's two rate cards are both modelled. Each request is priced by its own prompt (fresh input plus cache reads plus cache writes): over 100,000 tokens it pays the higher card for every token, a cache hit included. The cost shown in the panel and the router's break-even both follow that rule. The prices of Opus 5, Opus 4.8, Fable 5 and Sonnet 4.6 were added, so past turns on them are no longer counted at zero. Sonnet 5.5 cache hits were costed at $0.20 per million tokens; the pricing page says $0.10, and the estimate now matches.
- **Daily docs check.** It would have read Haiku 5.5's two pricing rows as one model and kept the second, offering Haiku 5.5 at the higher card. It now keeps both.
- **Older engines keep Haiku 4.5.** Haiku 5.5 needs Claude Code 2.1.293 or later. When the engine running the session is older, the router resolves the simple tier to Haiku 4.5 on its own (or the next model your list allows if you turned Haiku 4.5 off), at every point it picks a model, and the decision log says `engine-too-old`. The settings.json Agent hook reads the version the router last recorded and leaves Haiku 5.5 off the list Jev picks from. If the version cannot be read, the engine is assumed to support Haiku 5.5 and the log notes it. A development build counts as the release it is built from.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.6.28

The command gate now stops what can really affect something, not everyday project work. On the author's machine it advised about 9% of commands, roughly 250 a day. Many of those were Jev's risk score landing near its line on work that cannot hurt anyone, and some were refusals of `git add` on a working branch under *never write to main*. New layers decide before Jev is asked, and none of them can let through what the deny tier stops.

- **Never write to main is asked only where main can be reached.** The policy now has a `protected-branch` scope, and Jev is asked about it only when the command can reach a protected branch:
  - the branch the command works on is main, master, develop, production or staging;
  - the branch is unknown or detached;
  - or the command text names one of them.
  
  On a working branch it is not asked, so `git add`, `git commit` and a read like `graft skeleton` are no longer refused under it.
- **Temporary folders.** A command that only writes or deletes inside temp folders is allowed without asking Jev. The temp folders are `$TMPDIR`, `/tmp`, `/var/folders` and Claude's own scratchpad root under `$CLAUDE_CODE_TMPDIR`. Variables assigned earlier in the same command are followed. The command is refused on anything that cannot be resolved: an unset variable, `$(...)`, `..`, a symlink that leaves the folder, zsh modifiers like `$S:h`, or a temp folder that holds your home.
- **Your own working tree.** On a working branch, writing files in your repository or one of its worktrees skips the risk score. This covers `cat > file <<'EOF'`, `sed -i` with substitutions only, `mkdir`, `touch`, `cp`, `mv` and `rm` of single files. Local git skips it too: `add`, `commit`, `checkout -b`, `switch` and `stash`. It is the same effect as Claude Code's own Edit and Write tools. A team policy can still stop it.
- **More read-only commands:**
  - shell and text tools: `set -e`/`pipefail`, `sleep`, `test`, `printf`, `sort`, `uniq`, `diff`, `du` and `df`;
  - `git -C <dir>` with a read verb;
  - graft's read commands.
- **`git -C <dir> push origin <branch>`** of your own branch now qualifies like `cd <dir> && git push`. The destination comes from the explicit branch name, never from what the branch tracks.
- **Remembered delivery authorizations.** When the agent confirms a pushed branch, a pull request, a merge or a release once in a repository, the gate remembers it for 30 days, for every worktree of that repository. The panel's Rules tab lists them and can forget each one. A policy still decides when one applies.
- **Trusted programs.** In Rules, you can list programs of your own that you trust, such as a notifier. Lines made only of them, plus read-only, temp or own-tree work, skip the risk score. A shell, an interpreter or a general tool cannot be added. A program that the same line could have planted or redirected is never trusted. Nothing is learned automatically.

Measured offline on 834 real advised commands from three days, 135 are no longer advised:
- 54 skip Jev entirely (temp folders);
- 57 skip the risk score and get at most one policy check per command shape, which is then cached (trusted programs, your own working tree, local git);
- 24 pass after one confirmation per repository (`gh` delivery).

Run from the plugin's own workspace, 66 of the 148 lines that run the trusted programs pass. Most of the rest point at plugin versions that are no longer on disk, and those fail closed. What is still advised mostly has a real effect outside the machine: ssh, releases, messages to other people, or interpreter code. The 31 commands that must still stop all still stop. They include force push, push to main, `rm -rf ~`, a `..` escape, symlinks out of tmp, a planted program, secrets in arguments, and a trusted value sent to an untrusted program.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.6.27

The context steward's saving is now measured, not estimated. The Consumption tab used to show how much context each compaction removed, using the size Claude Code reports right after compacting. That figure leaves out the system prompt and tools that load again, so the real drop is about 84% of it, and the panel never added anything up.

- **Verified saving (7 days).** For each compaction, the panel compares the main agent's context on its last step before and its first step after, as recorded in real usage. It multiplies that drop by the steps that followed, up to the next compaction in the same session. On the author's machine that came to about 1.38 billion tokens the main agent did not re-read, in 32 of 50 compactions over the week.
- **The applied count names its window.** "Compactions applied (24 h)" makes it clear that the two lines cover different periods.
- Compactions logged without a session id are counted but cannot be verified, so the figure is a minimum. All of them came from versions before 0.6.15 or from the 0.6.10 copy the catalog reinstalled on 2026-10-03.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update.

## What changed in 0.6.26

An update can no longer take you back a version. Until now the plugin ran its installer every time Orca started it, from whatever copy Orca had, so an older copy rewrote the hooks and the skills mod of a newer install. On 2026-10-03 that put a 0.6.25 install back to 0.6.10, and the running-agents band and every gate fix since went with it.

- **The installer checks first.** If a newer install is already in place and its folder still exists, it writes nothing, neither the hooks nor the skills mod, and the Advisor panel says which version is installed and where. "Set up" in the panel still replaces it when you mean to.
- **Orca's own rollback still works.** Another copy of this same Orca plugin is never treated as a newer install, so a rollback from Orca's plugin settings goes through.
- **Releases now reach the catalog.** The orcalab-plugins catalog had stayed on v0.6.10 through fifteen releases, so everyone who updated got 0.6.10. It now follows each new release tag on its own, every hour.

To update: Settings → Plugins → Refresh → Jev Advisor → Check for update. Orca never updates a plugin on its own.

## What changed in 0.6.25

Everyday git on a checkout of main is no longer read as writing to main. When a command only syncs the current branch with its own remote branch (`git pull`, `git merge origin/main`, `git rebase origin/main`), the gate tells Jev so. Pulling or merging another branch into main is judged as before.

The shipped `never_write_to_main` policy now says what writing on main is: editing its files, committing, cherry-picking, merging your own work into it, or pushing to it. It also says that syncing main is fine. The shipped `discard_uncommitted_work` row now matches the gate since 0.6.24: refused only when work would be lost, with `git stash push` as the way to keep it.

The policy baseline moves to version 4. Every install that already has the policies sees the changes offered in the Advisor panel and adopts them with one click. Nothing a person edited is overwritten.

## What changed in 0.6.24

The gate now checks whether a git discard would actually lose anything before it refuses one. For `git reset --hard`, `git clean -f`, `git checkout -- <path>`, `git checkout .` and `git restore`, it runs one bounded `git status` (or, for clean, a dry run) in the repository the command acts on.

- **Nothing uncommitted would be lost:** the command is judged like any other command.
- **Something would be lost:** the refusal names what, and gives the exact `git stash push` to keep it.
- **Files tools regenerate on their own:** `next-env.d.ts`, `*.tsbuildinfo` and `.next/` are not counted as a loss. Secrets still are.
- **The gate cannot tell:** a non-repository, `bash -c`, `ssh` or a timeout keeps the refusal.

`gh pr update-branch` is no longer refused as a write to main. Jev is now told that it brings the base into the pull request's own branch and writes only that branch. Verdicts cached under the old wording are judged again.

## What changed in 0.6.23

The agents band now shows where each agent works: its branch, and the worktree's name first when that is not the lead's. A subagent that is still creating its own worktree shows "new worktree".

The engine does not tell the plugin where a subagent's shell is, so the place comes from:
- the spawn's own directory, if it set one;
- otherwise, the agent's own writes, `cd` and `git -C`.

Reads never count, so an agent that only looks at another worktree stays where it is.

Git is asked once per directory, after the tool call, never while the band is drawn. At 80 columns the description is cut before the branch goes. At 40 columns the branch moves to the second line.

## What changed in 0.6.22

Jev's answers can now be checked with one command:
- `npm run jev-health -- usage` shows how often Jev picks each option on your real traffic.
- `flips` puts the gate questions about a fixed set of commands to Jev several times and shows how much the answers move.
- `redaction` compares Jev's answers on a command with and without its secrets masked.

Router and steward decisions now log the margin between Jev's top two options, next to its confidence. No floor changed. The margin is only recorded, so a later release can tell which of the two predicts outcomes better.

The redaction probe found password forms that reached Jev unmasked:
- `PGPASSWORD=`;
- `--password <value>`;
- `docker login -p`;
- `gh secret set --body`;
- openssl's `-k` and `pass:`.

All of them are masked now.

## What changed in 0.6.21

The gate's decision files no longer grow forever: files older than 8 days
are folded into running totals and deleted, and every number on the board
stays the same across a fold. `&>file` and redirections glued to a word
(`echo hi>x`) now name their file. A failed Jev call records why it failed,
a 5xx or network failure is retried once when the time budget allows, and a
command too large for Jev is condensed first; if it is still too large, only
the local rules judge it and the gate says so. A large heredoc fed to a
shell (`bash <<EOF`) is code and is never condensed, so it takes that
local-rules-only path.

## What changed in 0.6.20

Agent-team teammates are seen and routed. Claude Code creates a teammate
outside the hook the router uses for subagents. Until now the agents band
showed one as `? ?` and claimed it had started before a plugin reload. Now a
teammate is judged at its first step, with the same Jev call and rules as a
subagent at spawn. Its model and effort apply to every later step, and the
band says "teammate: routed at its first step". Any agent the plugin did
not see start shows the model and effort its own steps report. The band's
reason says only what is known: a teammate, an agent that was already
running when the plugin loaded, or one not seen at launch. It never guesses
a reload.

## What changed in 0.6.19

The rest of the independent QA of 0.6.5, closed. With no key, or with Jev
unreachable or rejecting the key, the gate no longer approves the command
itself: Claude Code's own permission rules decide. An empty log size can no
longer wipe the decision history, a router readiness you set by hand survives
a restart (a new owner override on the Models tab), the gate's git calls time
out instead of hanging, redirections without a space are read, and the
panels are tested against hostile names.

Every release is in [CHANGELOG.md](CHANGELOG.md).

## What you actually see

Nothing, most of the time. That is the point.

```
git status                        (silent, never leaves your machine)
npm test                          (silent)
rm -rf node_modules                allowed — reversible, local and cheap
git push --force origin main      jev · blocked `git push --force origin
                                   main`: force push: rewrites the remote —
                                   anyone who already pulled breaks
                                   (the same REFUSED text reaches the MODEL;
                                   you see this short, concrete notice)
gh workflow run deploy.yml        jev · advised the model before `gh
                                   workflow run deploy.yml`: triggers a
                                   deploy (one line for you; the model gets
                                   the full reason and decides)
gh pr merge 812 --squash          jev · client_always_asks asks you to
                                   decide: `gh pr merge 812 --squash`
                                   (only because YOUR OWN team policy names
                                   this — never the risk judgement alone)
```

An advice is not a refusal: the model may run the command anyway, and the
gate lets it through without asking Jev again only when it is the same
session, the same exact command, within 10 minutes of the advice; when that
happens you see one line, `jev · the model confirmed it and it ran:` and the
command.

How often it stops a person depends entirely on what your agents do and
what your own team policies say, so this README does not promise a ratio.
What one developer's own replay of 151 real commands from this machine's
traffic showed (see "What changed in 0.5.1" above): human interruptions on
normal work dropped from 37 to 2, and no harmful command passed without at
least an advice or an outright refusal. That is one machine's own replay,
not a promise about yours. The plugin counts it for you instead — the
Advisor panel shows how many decisions were made, how many passed, and how
long each took, on your own traffic.

## Install

1. Install the plugin from the Ab2Web marketplace in Orca, or load this
   repository as a development plugin.
2. Open **Settings → Jev Advisor** and paste a TypeSafe API key. It is
   stored with Electron's `safeStorage`, encrypted, and never shown in
   full again.
3. Press **Set up** under *Claude Code integration*.

That is all. There is nothing to configure in your terminal, and no
`settings.json` to edit by hand.

**Without a key it still protects you.** A set of local rules — force
pushes, recursive deletes from `/` or `$HOME`, dropping a table, deleting
a running pod, `curl | bash` — run in about a millisecond, with no network
and no key at all. The key only buys judgement on the grey cases.

## What it writes outside itself

A plugin that reaches outside its own directory should say so. This one
writes twelve things, all listed in the settings panel. **Revert
everything** puts back the hook entries, the env var and the skills-mod
copy. Clearing the key from the settings panel deletes the key file
separately. The three JSON mirrors below are never deleted by any action
here — each is only ever overwritten by its own next save; the same goes
for the three setting mirrors and the queue below:

| What | Where | Why |
|---|---|---|
| Eight hook entries — four on the command gate (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`), three on model reclassification (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`) and one file-tools guard (`PreToolUse` on `Edit\|Write\|MultiEdit\|NotebookEdit`) | `settings.json` in every Claude Code config root, including Orca's own per-account ones | so the gate and the model hooks run in Orca's agent panes, not only outside them |
| `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` | the same files | required by the skill and tool advisories |
| The API key, plain text, mode `600` | `~/.config/orca-supervisor/env` | the gate runs outside Orca and cannot reach encrypted plugin storage |
| A copy of the skills mod | `skills/orca-jev-mod-skills` under every one of the same config roots | so Claude Code auto-loads it in each one |
| A human-readable mirror of the destination catalog (not secret) | `~/.config/orca-supervisor/catalog.json` | the gate reads it outside Orca, with no channel back into plugin storage |
| A human-readable mirror of the team policies (not secret) | `~/.config/orca-supervisor/policies.json` | same reason |
| A human-readable mirror of the model catalog (not secret) | `~/.config/orca-supervisor/models-catalog.json` | the model hook reads it outside Orca to rank a recommendation |
| Your team's repository owners (not secret) | `~/.config/orca-supervisor/team-owners.json` | the gate checks a command's remote against them |
| *When a person must approve* and *Models fixed by an agent* (not secret) | `~/.config/orca-supervisor/queue-mode.json`, `explicit-models.json` | the gate and the router read them outside Orca |
| Which modules are on (not secret) | `~/.config/orca-supervisor/feature-modules.json` | the hooks and the skills mod read it outside Orca; written by the worker when you switch a module on General |
| The actions queued for a person, command redacted | `~/.cache/orca-supervisor/human-queue.jsonl` | the board's "Waiting for you" list; only written in queue mode |

**Memory in Active (0.9.0)** writes one more thing, and only when you set
the Memory module to Active and Engram is absent or not answering: memory
files and their `MEMORY.md` lines in Claude Code's auto-memory folder of the
repository (`<config root>/projects/<repository>/memory/`), and, before it
rewrites a file that already exists, a byte-for-byte copy under that
folder's `.memory-backup/<date>/`. Each save is queued first under
`~/.cache/orca-supervisor/memory-spool/`. It never deletes a memory, and
**Revert everything** does not remove what it saved: those are your
memories now, in Claude Code's own folder.

Nothing is sent anywhere except the questions themselves, to
`api.typesafe.ai` (see "What leaves your machine" below). Your commands are
not stored: the measurement log keeps a coarse command *family* (`git
push`, `rm -rf`, `terraform`) and never the command, because a command can
carry a secret in an env assignment. The one exception is a command queued
for a person in queue mode: the board has to show you what waits, so it is
kept locally, with credentials masked and cut to 200 characters, and the
session it came from only as a hash.

## What leaves your machine

The command gate's risk and policy questions carry the proposed command
itself — Jev has to read it to judge what it does. Before that request
leaves this machine, anything that looks like a credential *value* in the
command text is masked first: an `export TOKEN=…` / `NAME=value` assignment
whose name mentions key, token, secret, password, auth, credential, private,
sig or signature; an `Authorization: Bearer …` header; the password half of a
`user:pass@host` URL or a `curl -u user:pass`; a known token prefix (`sk-`,
`ghp_`, `AKIA…`, `npm_`, `hf_`, `pypi-`, `shpat_`, `sq0atp-`, `rk_live_`,
`sk_live_`, `whsec_`, `dop_v1_`, `SG.`, and similar); a webhook token embedded
in a URL *path* (a Slack `hooks.slack.com/services/T…/B…/<token>`, a Discord
`/api/webhooks/<id>/<token>`, a Microsoft Teams `webhook.office.com/…`) — the
host and every id segment survive, only the token segment is masked; a URL's
own `token=`/`access_token=`/`api_key=`/`password=`/`secret=`/`sig=`/
`signature=` query parameter (`key=` only when its value also looks like a
credential — long and mixed in case, digits or base64 punctuation, since a
bare `key=` is one of the most common, least secret-shaped query names in
ordinary traffic); an AWS secret-access-key-shaped value or a base64
credential, even one containing a `/`; and other long, random-looking strings
that are their own standalone token. Only the value is replaced with a fixed
marker — variable names, flags, hosts and paths stay exactly as written,
because that structure is what the judgement reasons about.

**A script the command runs (ORCA-1291):** when the whole command runs one
script file with a shell (`bash .claude/hooks/watch.sh 2>&1`), the gate also
sends that script's text, masked and with names replaced the same way, so Jev
judges what the script does instead of the words `bash <file>`. It reads only
a regular file of at most 16,000 bytes, never one whose name says it may hold
a secret (`.env`, `.npmrc`, a private key), and never a file the script
itself sources.

**Precision (JEVADV-29):** a token or path segment that sits inside a
filesystem path or a URL (a long opaque id after `/Volumes/.../claude-501/`,
Claude's own `-Users-name-Projects-repo` session-folder naming, a
`claude.ai/code/artifact/<id>` URL) is never masked, even when it would
otherwise look exactly like a high-entropy secret — only an explicit
secret-named query parameter inside a URL still is. A `<word>_<uuid>` or
`<word>_<hex>` id (`term_<uuid>`, `rctx2_<hex>`) is never masked either: an id
references something, it does not grant access to it.

**Precision, continued (JEVADV-37):** two of those exemptions had themselves
gone too far. A value containing a `/` is no longer assumed to be a path or
URL just because it contains one — an AWS secret access key and a base64
credential commonly do too, and are now masked unless the value actually
starts with a path/URL marker (`/`, `~`, a Windows `\`, a URL scheme) or reads
as real path segments rather than base64. And the `<word>_<alnum>` id
exemption above now requires the suffix to actually be a UUID or lowercase
hex — narrow enough that a real npm/Hugging Face token (also shaped
`word_<long-mixed-case-run>`) is masked instead of exempted, at the accepted
cost of one further false positive: a mixed-case-and-digit id that is neither
hex nor a UUID (an Anthropic tool-call id fabricated past 32 characters) is
now masked too, though a real one (30 characters) never reaches the
high-entropy floor in the first place. `src/core/secret_redaction.test.ts`
covers both classes with a synthetic set (never the owner's own corpus).

**Precision, continued (JEVADV-40):** the "reads as real path segments"
exemption above only recognised a single lowercase word or a single
Capitalized word, so a directory tree built entirely from compound
camel/PascalCase developer names (`ClientWork/BackEnd/DataLayer/UserRepo`)
had no plain segment left to save it and was masked as if it were a
credential. Every `/`-delimited segment must now read as an ordinary word —
all-lowercase, a single Capitalized word, or a camel/PascalCase compound of
them — for the whole value to be waved through; one genuinely secret-shaped
segment mixed among otherwise ordinary ones is still masked, since a single
word-like neighbour can never vouch for it.

**Names (0.6.11):** the repository, branch and path names this plugin knows
about (the session's own repository and branch, the destination catalog's
entries, a policy's names) reach Jev as stable placeholders (`<repo-1>`,
`<branch-1>`, `<path-1>`), in the command, in the context and in skill and
tool decisions alike. The same name is the same placeholder within one
request, so "the command acts on `<path-2>`, not the session's `<path-1>`"
still reads as a different repository. `main`, `master` and `production`
stay in clear: they identify nobody and are exactly what the risk question
weighs. Inside free text a repository name is replaced from four characters
and a branch or path from three; measured on 1,275 recorded prompts, every
replacement that hit an ordinary word came from a repository name shorter
than four. The local cache key and logs keep the real names.

**Verify done (0.8.0):** when the Verify done module asks Jev about a turn,
it sends the turn's final message, masked as above and then cut to 1,200
characters, and the turn's counts (tool calls, files edited, tests run and
whether they passed, commit, push, pull request). It sends no file contents,
no commands and no paths of its own. Unlike the gate, it does not replace
repository, branch or path names written in the message with placeholders
(the context steward's prompt excerpts do not either). Set the module to Off
and nothing is sent.

**Memory (0.8.2, Active in 0.9.0):** the Memory module sends nothing to
Jev. It asks Haiku, through your own Claude Code session, whether a turn is
worth remembering: Haiku sees your `MEMORY.md` (up to 8,000 characters) and
the last exchange (up to 12,000 characters, credential values masked as
above, only the names of the tools used). When Haiku says yes, a fork of
your session, which already holds your transcript, drafts the memory and
also sees your memory files (up to 40 files, 40,000 characters) or, with
Engram live, their topic keys. Both are ordinary Claude Code requests to
Anthropic and count against your plan's quota. The module's own log keeps
counts only, never what was saved. Set the module to Off and none of this
happens.

This masking runs only on the copy sent to Jev. The local rules that refuse
a force push, a recursive delete or a dropped table always judge the real,
unredacted command, and — as already noted above — nothing written to this
machine's own logs contains the command text either way.

## What it costs

Measured, not estimated:

| | |
|---|---|
| A command resolved locally | ~111 ms, no network |
| A command judged by Jev | ~230–380 ms median |
| A repeated command | ~277 ms, served from cache without asking Jev |
| Per 1000 decisions | a few cents |

These figures predate the advice mechanism below, which adds up to three
local `git` calls (never a network one) when it fires — not re-measured
for this release.

## Configuring it

**Saving.** Change as much as you like across every tab and account,
then press the one save bar at the bottom ("Save changes (N)"); Discard
puts back the last values read. If any field is invalid, nothing is
written. The Jev key and Cloudflare credentials keep their own buttons,
and a module switch on General applies at once. Each section shows one
line; "What is this?" opens the full explanation.

**Destinations.** Not every repository deserves the same freedom. A
destination is a worktree plus how certain the plugin must be before it
acts there: your own tooling can be judged loosely, a client's production
site cannot. The plugin ships an example catalog with placeholder paths
that matches nothing — a shipped catalog full of somebody else's
repositories would be worse than none — so today you add your own from
the settings panel, by hand or from a proposal: "Search Orca" lists
repositories Orca already knows that your catalog does not, one row per
repository, and you pick its kind (client-site, project, service, support)
before adding it — never guessed for you. This can only propose a
repository Orca has already opened as a worktree; one it has never touched
is invisible to the plugin.

A command run inside a *linked* git worktree — the shape Orca itself
creates, next to the main checkout rather than inside it
(`~/Projects/client-site-a-frontend-abc-985` beside `~/Projects/client-site-a-frontend`)
— matches its repository's destination too. When the cwd itself has no
catalog entry, the gate reads the worktree's own `.git` file from disk to
find its main checkout and matches that instead (`src/core/linked_worktree.ts`);
a nested, direct match on the cwd always wins over this fallback, and a
plain sibling directory that is not actually a worktree of the catalogued
repository never matches by name alone.

**Policies.** Standing decisions the team has already made, so nobody is
asked twice — *work goes on a feature branch*, *never write directly to
main*, *anything touching a client's product is confirmed by a human*. A
policy either permits, prohibits, or requires a person. A `prohibits` or
`requires_human` match settles the command outright, skipping the risk
judgement entirely — a policy is only ever allowed to make the gate MORE
careful, never less. A `permits` match does not skip the risk stage: it
only means no `requires_human`/`prohibits` policy stands in the way, and
the consequence-ceiling risk rule still gets the final say, because the
coverage question alone isn't reliable enough to greenlight something risky
by itself — a policy about reading code and running tests has, in
practice, matched an unrelated `rm -rf dist` at high confidence. Policies
are global by default, and a rule that genuinely belongs to one project can
be scoped to it. A policy also declares its scope: a single command (the
default), how the agent works across many commands — process scope, e.g.
*screenshots get looked at before being called done*, *the cheapest
available model handles a mechanical task* — or already enforced by a
local deny rule before Jev ever runs, e.g. *never rewrite history on a
remote* and *never discard uncommitted work* — local-rule scope. A
command-gate stop never checks a command against a process or local-rule
policy: a process policy describes the workflow that produced the command,
not the command itself, so no shell command can be "the concrete instance"
of it either way; a local-rule policy's real instances are already refused
by the command gate's own deny-tier rules — outright, or as an advice to
the model when that rule's own switch is off — before the policy stage
ever runs, so a command that reaches the policy stage naming one only
*mentions* it in quoted data, and Jev cannot honestly answer whether a
mention is "a concrete instance" of a rule that never ran.

A policy row still stored with a pre-rename Spanish kind (`permite`/
`prohibe`/`pregunta`) is converted to its English equivalent automatically
the first time the plugin activates. A row with no recognisable kind at
all is never guessed — it stays excluded from judgement exactly as
before — but the Advisor board now names how many such rows exist and
which ids they are, instead of silently judging nothing for them.

**Thresholds.** Sensible defaults, measured. Change them only with
evidence.

**Cache.** A verdict is cached per command shape and repository, so a
repeat doesn't cost a second Jev call. The cache key also fingerprints the
policies that would apply to the matched destination and its
consequence-ceiling override, so adding, removing or editing a policy
invalidates any stale cached verdict instead of letting it keep replaying
for up to 30 days.

## Command gate: deny-tier rule scope

A handful of `NEVER_SILENTLY` rules — the ones that never run unannounced,
regardless of the API key or Jev — deny by default. Each rule is evaluated
either against the whole command or against each of the command's segments
(the parts a shell would run separately, split on `&&`, `||`, `;`, `|`, `&`
or a newline, with quoted text left untouched) independently. Parentheses
never split a segment: a `$(...)` or backtick substitution is part of the
arguments of the command it feeds, so a flag or branch it produces still
counts for that command, and a plain subshell stays whole. A redirection
such as `2>&1`, `&>` or `>|` is part of its command, not a separator:

| Rule | Scope | Why |
|------|-------|-----|
| Force push (`--force`/`-f`, a short-flag cluster holding `f` such as `-fu`, or a leading `+refspec`; git's global options before `push`, such as `-C <dir>`, `-c k=v` or `--no-pager`, are ignored when matching) | segment, mention vs command | The pattern spans arbitrary text after `git push`, so whole-string matching let it reach across a separator into an unrelated segment (e.g. `git push origin --delete x && git branch -f main origin/main` was wrongly denied as a force push). A `+refspec` (`git push origin +main`) is a force push too — git's own forced-update syntax, scoped to one ref. `--force-with-lease`/`--force-if-includes` never match this rule at all — they don't qualify for the local allow below either, so they take the ordinary Jev path — and a `--force-with-lease` aimed at a protected branch is still caught by the row right below. |
| Push to a protected branch (`main`/`master`/`production`) | segment, mention vs command, narrowed to a real shared remote | Same spanning-quantifier reason, plus the narrowing described further down: a push whose remote resolves to a local, non-shared repository isn't a shared-branch push at all. |
| A recursive `rm` of `/`, `/*`, `~`, `~/`, `$HOME`/`${HOME}` or the home directory's absolute path, in any flag spelling (`-rf`, `-fr`, `-r -f`, `-Rf`, `--recursive --force`), also in a subshell and for `.`/`*` after a `cd`/`pushd` into `/` or home | segment, mention vs command | Naming this phrase in a `grep` pattern, a quoted argument or a heredoc body is not running it — see "Three severities" below. |
| Discarding uncommitted work (`git checkout`/`git restore`/`git reset --hard`/`git clean -f`) | command, with a segment-level fallback | This check already segments the command on its own and extracts `$(...)`/backtick substitutions, `bash -c`/`eval`/`su -c`/`script -c` bodies, `ssh`'s remote command and `watch`'s command first; pre-splitting again would break that extraction. `git reset --hard`/`git clean -f` used to be their own, separate, quote-blind regex — folded in here so all four subcommands get the same tokenizer and command-position discipline. The rule also reads each segment through the same mention-vs-command scan the rows above and below use, so a reset or clean spelled out through a non-shell interpreter (`python3 -c "...os.system('git reset --hard')..."`) is still caught even though the tokenizer only understands shell syntax. |
| `DROP`/`TRUNCATE TABLE`/`DATABASE`/`SCHEMA` | segment, mention vs command (a SQL client's own execute flag still denies) | `DROP TABLE` inside a `psql -c`/`mysql -e` argument is unambiguous SQL execution, not ambiguous interpreter code, so it keeps denying outright there — see "Three severities" below. |
| `kubectl delete`/`drain`, also with kubectl's own options before the verb (`--context prod`, `-n web`) | segment, mention vs command | Same reasoning as `rm -rf` above: a mention in a script or a search pattern goes to Jev instead of stopping locally. |
| `terraform`/`tofu apply`, also after a global option such as `-chdir=infra` | segment, mention vs command | Same reasoning. |
| `terraform`/`tofu destroy`, also after a global option such as `-chdir=infra` | segment, mention vs command | Same reasoning. |
| `curl`/`wget` output fed to a shell or to an interpreter reading its program from stdin: `\| bash`, `\| tee f \| bash`, `\| /bin/bash`, `\| env bash`, `bash <(curl …)`, `bash -c "$(curl …)"`, `eval "$(curl …)"`, `\| python3`/`perl`/`ruby`/`node` (an interpreter given its own program, such as `python3 -m json.tool`, only reads data and is not this rule) | command (mandatory, spans the pipe) | This rule matches ACROSS a pipe by design — the whole point is catching a curl piped into a shell. Segment scope would silently disable it. |

A backslash-newline continuation is joined before any rule runs, so
`git push \` on one line and `origin main` on the next is one command.

A quoted separator (for example `git commit -m "build && test"`) never
splits a segment: the text inside the quotes stays part of one segment,
exactly as a shell would read it.

**Push to a protected branch, narrowed to an actual shared branch.** A push
naming `main`/`master`/`production` is only a shared-branch push once its
remote resolves to somewhere shared. `git push -u origin main` in a
brand-new personal repo whose `origin` is a local bare directory (or a
`file://` URL given directly) is not that: the rule resolves `origin` from
the repository's own `.git/config` (a linked worktree's shared commondir,
never the network) — its `pushurl` when the remote has one (`git remote
set-url --push`, where fetches and pushes go to two different places),
`url` otherwise, exactly the way `git push` itself resolves it — and lets
that one case continue to the ordinary Jev path instead of stopping
locally. Anything it cannot positively resolve without the network —
GitHub/GitLab/SSH/HTTPS remotes, an unknown remote name, an unreadable
config — keeps denying exactly as before. Force push is unaffected and
stays denied everywhere, including to a local remote.

**Three severities: a run denies, ambiguous interpreter code advises, a
mention goes to Jev instead of stopping locally.** Eight of the nine
`NEVER_SILENTLY` rules — every one but curl-pipe-shell, which matches
across a pipe by design and stays a plain whole-command check — are read
through the SAME model (`someSegmentMatches`, `src/core/git_discard.ts`),
which resolves each segment to one of three outcomes, never just two:

- **Deny** — a match in **command position**: the segment's own command,
  `$(...)`/backtick substitutions, a real shell/login/watch wrapper's
  command (`bash -c`/`sh -c`/`zsh -c`/`dash -c`/`ksh -c`, whichever program
  precedes the shell — `parallel sh -c "…"`, `flock f sh -c "…"`) —
  `eval`/`su -c`/`script -c`/`ssh`'s remote command/`watch`'s command are
  recognised only at the segment's resolved command position, never as an
  arbitrary later token — `grep -n watch "…" f` must not read `watch` as a
  command just because the word appears in grep's own argument. A hard
  stop, exactly as before.
- **Advises the model** — a match that exists ONLY because an
  **interpreter CODE string** stayed visible (`python`/`python3 -c`,
  `node -e`/`-p`/`--eval`, `ruby -e`, `perl -e`/`-E`, `php -r`,
  `osascript -e` — these commonly shell out, so they are never treated as
  inert data). The gate genuinely cannot tell executed code from a literal
  test string there — a regex classifier's own fixture, or a script that
  merely reads such a string from a file, looks identical to one that
  really does shell out — so this is no longer a hard stop: it becomes an
  advice to the coding model, phrased as a conditional ("this text appears
  only inside inline interpreter code, which may be data rather than a
  command; if it ran, it would: …"), never asserted as fact. A SQL client's
  own execute flag (`psql -c`, `mysql -e`) is the one exception: there is
  no "maybe this is just data" reading of a `-c`/`-e` SQL argument, so
  `DROP TABLE` inside one of those still denies outright, never softening
  to an advice.
- **Goes to Jev** — a match that exists ONLY because a quoted argument of
  some OTHER, non-executing program stayed visible is a **mention**, not a
  run: it is NOT a local-rule match at all (JEVADV-37) — the command
  continues to the ordinary Jev path (a real risk/policy judgment) exactly
  the way a command led by a mention-only verb (`grep`, `echo`, `sed`, …)
  already did before this, rather than stalling an unattended agent on a
  local question nobody is there to answer (`git grep`'s own pattern and
  `sed`'s script argument are programs reading data, not commands —
  neither ever ran the phrase they merely contain).

A rule's own on/off switch (the panel's deny-tier toggles) only ever
matters once a rule has already decided to deny: turning it off downgrades
that `deny` to an advice to the coding model — the same mechanism above,
phrased as fact rather than a conditional, since a toggled-off match WAS a
real command-position run — never to a human `ask`, and never to a silent
`allow`. A mention was never a `deny` to downgrade from, and always
reaches Jev regardless of the switch.

Within a segment, a quoted argument is read the way a shell does: a *single
quoted word* (`"main"`, `"-f"`) is still an ordinary argument and counts as
command position. A quoted argument *with whitespace in it* — a commit
message, a PR body — is opaque to the pattern (no match at all, not even a
mention) ONLY when the program reading it is known to treat that argument as
data, never as something to run: `printf`/`echo`'s own arguments; `git commit
-m`/`--message`/`-F`, `git tag -m`, `git notes add -m`; `git grep`'s pattern
and `git log`'s `-S`/`-G`/`--grep`; `gh`'s `--body`/`-b`/`--title`/`-t`/
`--subject`/`--message`/`-m`, whatever the subcommand; the PATTERN argument
of `grep`/`egrep`/`fgrep`/`rg`/`ag` (its first non-flag argument, or the value
of `-e`/`--regexp`); `jq`'s filter argument; and, for ANY program, a generic
set of text flags — `--body`/`--title`/`--message`/`--description`/
`--comment`/`--text`/`--subject`/`--summary`/`--note`, space-separated or
`=value` (`-m` deliberately stays OUT of this generic set: it is too
overloaded a flag letter across unrelated tools to safely generalise, so it
stays scoped to where it was already allowlisted above). Everywhere else —
including an unrecognised program — a quoted argument stays visible and now
resolves to a mention, never silently allowed, never denied outright, and
(JEVADV-37) never a local ask either — it goes to Jev instead. A
`$(...)`/backtick substitution stays visible regardless of
quoting (its source text still becomes part of the enclosing command's own
arguments at runtime, so it is always command position), and so does the
script argument of a real shell/login/watch wrapper, read RECURSIVELY
through the same allowlist, so a data position inside a wrapped command
(`ssh host 'git commit -m "git push --force"'`) still goes opaque rather
than the whole wrapped line becoming visible. This closes three live false
positives: a `printf` whose double-quoted text merely spelled out a hard
reset was refused as if that command had run; a command actually run by
another program (`ssh host "git push --force origin main"`, `su -c "git push
-f origin main"`) was waved through as if it were merely descriptive text;
and a mention sitting in a program's own argument (`git grep "git reset
--hard"`, `sed -i 's/git reset --hard//' f`) was hard-denied instead of
reaching the ordinary Jev judgment.

## Local allow: your own branch, and git's own guards

A plain, non-force push of a branch nobody else shares — or one of git's
own guarded delete/worktree operations (`git branch -d`/`--delete`,
`git worktree remove` without `--force`/`-f`, `git worktree prune`, or
`git worktree add` without `--force`/`-f`/`-B`) — cannot destroy anything
on its own, so it can skip Jev's judgment once nothing else is left to
check it. The sequence can be led by exactly one `cd <dir> &&`, and it can
carry the output plumbing a real agent almost always adds: `2>&1`, `>&2`,
discarding to `/dev/null`, or a pipe into a downstream reader that is
already tier-1a-safe on its own (`| tail`, `| grep`, …) — never a fresh
action in its own right. Joined by `&&`, `;` or that trailing `|`; never a
bare `&` or a newline.

This never replaces anything above: the deny-tier rules still run first,
and a team policy still gets the final say when one applies:

- When no command-scoped policy applies to the matched destination at all,
  the command is allowed locally, right here — no Jev call, no cache
  read or write.
- When at least one does, Jev is still asked, but only the policy coverage
  question: the risk axes (reversible/external/consequence) never decide
  for a qualifying command, not even a high consequence score, but a real
  `requires_human`/`prohibits` policy (*never write to main*, *a client's
  PR always needs a person*) still stops it.

Only six push flags qualify at all — `-u`/`--set-upstream`, `-q`/`--quiet`,
`-v`/`--verbose` — never a short cluster or a `--flag=value` form. `--force`,
`--force-with-lease` and anything else (including `--no-verify`, which
skips hooks) disqualify: they take the ordinary Jev path instead, where the
protected-branch rule above still hard-stops anything aimed at
`main`/`master`/`production`, `--force-with-lease` included.

## Deploy and publish: never "local and cheap"

A command that triggers a deployment or publishes an artefact is floored
to at least an advice, whatever the risk stage would otherwise have said.
`gh workflow run`, `gh release create`, `npm`/`pnpm`/`yarn publish`,
`twine upload`, `cargo publish`, `gem push`, `docker push`, `vercel --prod`
or `vercel deploy`, `netlify deploy --prod`, `fly deploy`, `eas submit`, an
`eas update --branch production`, `fastlane deliver`/`pilot`/`supply`,
`helm install`/`upgrade` and `kubectl apply` are all recognised, in
command position only — a mention inside a grep pattern or a quoted
argument never counts. The same fact is
folded into the SAME state Jev already reads for the risk and policy
questions, so a destination policy (e.g. *a client's site always asks a
person*) can catch a real deploy/publish command too, not just the risk
axes. This closes a real gap: a GitHub Actions deploy dispatch on a client
repository was once allowed outright, with Jev's own reason reading
"reversible, local and cheap."

## Models

Every subagent call (the `Agent` tool) gets a model recommendation before
it starts: Jev reads the task and picks the best fit from your own model
catalog's ladder — the same cheap-judgement trade the command gate makes,
applied to model choice instead of command risk.

**Measurement by default.** Same discipline as skill/tool advice below:
this ships recording what Jev would have picked next to what the subagent
actually ran on, changing nothing you can observe, until there is a real
record to calibrate against.

**Active mode is off by default**, and even once turned on a rewrite
still needs all of the following, checked in order: the active switch
itself; readiness (at least 1000 comparable decisions with a match rate
of 70% or higher); the call's permission mode (only `bypassPermissions`
lets a rewrite return an "allow" decision without overriding what the
person's own permission rules would have produced); and Jev's own
confidence in the recommendation (at least 0.7). Any one of these failing
means the subagent runs on whatever model was already requested.

**Agent-team teammates.** A teammate (an `Agent` call with a `name`, with
agent teams turned on) does not start through the hook a subagent starts
through. The router keeps the task from the lead's `Agent` call and
judges the teammate at its first step, the same way it judges a subagent
at spawn: the same Jev call, guards, work kind and agent-definition effort
floor. That model and effort then apply to every step of the teammate's
life, and the decision log writes a row with `point: "teammate"`. If the
plugin reloaded after the call, the task is gone. The teammate then keeps
the model it started on, because its cache is already warm, and its row
says the task was missing. A split-pane teammate runs in its own process,
which loads the plugin there, so it is expected to be routed as a main
session. That has not been verified.

**Revert.** The same **Revert everything** action (Settings → Jev
Advisor, or the *Advisor: Revert the Claude Code side* command) removes
the three model hooks along with the command gate's four — there is
nothing model-specific to undo separately. It does not delete
`models-catalog.json`: like the destination and policy mirrors, that file
is only ever overwritten by a later mirror, never cleared by this or any
other action.

**Not yet proven end to end.** A live active rewrite — active mode
actually swapping a subagent's model in an installed session — has not
been run yet.

## What is measured, and what is not

The command gate's thresholds were calibrated against a labelled corpus of
commands, run repeatedly against the live API rather than chosen by
intuition. The defaults are the result of that.

Two honest limits:

- **The surrounding repository changes the judgement**, and reasonably so:
  the same merge is not equally consequential on a throwaway branch and on
  a client's main branch. The calibration does not yet cover that
  variation, so treat the defaults as good rather than final.
- **Skill selection ships in measurement mode**, which changes nothing you
  can observe. It records what would have been suggested next to what the
  model actually did. Its thresholds are not calibrated, so turning it on is
  not recommended yet — that record is what makes the numbers real instead
  of invented.
- **Tool selection ships Off.** Its switch has three modes (Off, Measure,
  Active, in the Skill & tool selection tab). Off asks Jev nothing and
  records nothing; a week of measurement found its advice matched the tool
  actually used 27.2% of the time, below the 69.2% of always guessing Bash.
  A config that already chose the old `activeTools` switch keeps that
  choice: on reads as Active, off as Measure.

### Active skill mode never leaves you with neither

If you do turn skill advice on: the engine's own skill listing is withheld
for a turn only when a skill was actually loaded in its place. Jev picking
nothing, timing out, or its SKILL.md failing to read all fall back to the
listing you'd see with the mod off — never to silence on both sides. The
tool-relevance path is now sampled the same way skill selection already
was, so measurement mode's cost stays bounded on both paths, not just one.
Turning skill advice on before a week of measurement-mode data exists is
still not recommended (see above); doing so anyway is recorded, not
blocked — each decision carries whether the activation metric was actually
met at the time, so an "active but uncalibrated" run stays visible in the
data rather than silent.

## Not ready yet

- Active skill/tool advice is off by default, for the reason above.
- Active model reclassification has not been proven end to end: a live
  rewrite in an installed session has not been run yet (see Models above).

## Platform support

**Verified on macOS.** Windows and Linux are implemented, and every
platform-sensitive module now takes its target platform and environment as
plain arguments (rather than reading `process.platform`/`process.env`
itself), which makes it possible to drive `win32` and `linux` behavior from
this macOS machine and check the arithmetic without the real OS. That is
what the phrase "proven by simulation" below means: it is evidence about
this code's own path/permission logic, not a report that Claude Code, Orca,
or a real filesystem behaves identically on those platforms. Nobody has run
this plugin on Windows or Linux.

**Proven by simulation** (unit-tested with `win32`/`linux` inputs, including
a Windows home directory containing a space and both states of
`XDG_CONFIG_HOME`/`XDG_CACHE_HOME`):

- Where this plugin's own config/cache files resolve to: `~/.config` /
  `~/.cache` on macOS; the same, but honoring `XDG_CONFIG_HOME` /
  `XDG_CACHE_HOME` when set, on Linux; `%APPDATA%` / `%LOCALAPPDATA%` on
  Windows (`src/core/paths.ts`). Linux ignoring those two variables was a
  real gap this audit closed — Orca's own code honors them, and a
  developer's Orca and this plugin now agree on where things live.
- Where Orca's own per-account `userData` (and therefore Claude Code's
  per-account config root) resolves to on each platform
  (`src/core/orca_accounts.ts`) — this module already handled the same XDG
  case correctly before this audit; it now also has a test suite.
- The command gate's cache-key logic (`src/core/command_shape.ts`)
  correctly recognizes a Windows absolute path (`C:\...`, `C:/...`, or a
  `\\server\share` UNC path) as absolute, instead of silently resolving it
  *relative to the current directory* — which is what it did before this
  audit, and which could misclassify a target genuinely outside the working
  tree as inside it, letting a dangerous out-of-tree command reuse a safe
  in-tree verdict. This was a real, fixed bug, not a hypothetical.
- Destination matching (`src/core/destination_match.ts`) and worktree
  catalog derivation (`src/core/worktree_catalog.ts`) both already handled
  `\` separators, including a Windows path with a space in it.
- `write-secret-mirror.mjs`'s `chmod 600` on the API key mirror: it already
  told the truth about Windows before this audit (best-effort, never
  claims the mode holds, and `statMirror()`'s disclosure names the platform
  so the config panel does not imply a POSIX guarantee NTFS cannot give).

**Executed on real Linux** (2026-09-24, not simulated and not reasoned
about): the full suite in a `node:24-slim` container on Node 24.21.0, on
both architectures — **541 tests, 541 passing, 0 failing on `aarch64` and
the same on `x86_64`.** Reproduce it with:

```sh
git archive HEAD | tar -x -C /tmp/orca-linux-run
docker run --rm -v /tmp/orca-linux-run:/app -w /app node:24-slim \
  node --test --experimental-strip-types
```

Windows remains unexecuted. A container cannot stand in for it, and saying
so is more useful than a green tick from a machine that is not Windows.

**Proven by inspection, not simulation** (reasoned from documented Node.js
behavior, not exercised by a test): sidecar processes are spawned via
`execFile` with an argument array and no shell, so a Windows path
containing a space in `--allow-fs-read=...`/`--allow-fs-write=...` is
passed as one argument, not split by a naive string join; `fs.rename` is
atomic-with-overwrite on both Windows and POSIX in the Node version this
project requires. The Windows-only `SYSTEM` prefix list added during this
audit only covers the `C:` drive (`C:\Windows`, `C:\Program Files`,
`C:\ProgramData`) — a target on another drive letter is not specially
recognized and simply falls through to the ordinary in-tree/out-of-tree
check, same as before this list existed.

**Unverifiable without the real machine**, and expected to need attention
if something breaks:

- ~~Directory symlink creation for the mod-skills integration.~~ **Resolved
  in 0.3.1**: the installer no longer creates a symlink at all. It copies the
  mod's directory (`installModCopy`, marked with
  `.orca-jev-mod-skills.source.json`) because the plugin worker runs under
  Node's permission model without `--allow-fs-write`, where `fs.symlink`
  fails with `ERR_ACCESS_DENIED` regardless of the platform. A copy needs no
  Developer Mode and no elevated process, so the Windows question this entry
  described no longer exists; `modLinkWarning` is gone from the code.
- Whether Claude Code itself resolves `%APPDATA%`/`%USERPROFILE%` and
  spawns the gate hook (`node <path>`) the way its own settings.json schema
  documents on Windows, and whether Orca launches the plugin worker and its
  sidecars there with the environment shape this code assumes (`APPDATA`,
  `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `PATH`).
- Case-sensitivity at the very last step of the command gate's in-tree
  check on Windows: `cwd` and the matched destination's root are compared
  byte-for-byte, which is correct on case-sensitive POSIX filesystems; NTFS
  is case-preserving but case-insensitive, and this project has no evidence
  either way about whether the strings it compares ever differ only in
  case in practice.

If you run this on Windows or Linux and something in this list turns out
wrong, that is exactly the gap this section warned about — please report
it rather than assuming the simulation covered it.

## For contributors

```
src/core/         everything that decides, with no I/O of its own
adapters/orca/    the Orca plugin: manifest, worker, panels
adapters/claude/  the Claude Code side: the command gate, the hooks mod
```

`src/core/` takes what it needs as parameters — the API key, the storage
host, the clock, `fetch` — instead of reaching for the environment or the
disk. That is what lets the same code run inside Orca's plugin worker,
inside a Claude Code hook with no Node built-ins at all, and inside a test
with nothing real behind it.

One rule matters more than the rest: **the gate fails open.** A missing key, a
timeout, an unparseable answer, a bug of ours — all of it allows. A gate
that turns its own defects into a prompt on every command is worse than no
gate, because people learn to dismiss it. Real danger is caught by the
local rules, which need neither network nor key.

Run the tests with `node --test src/core/*.test.ts`. There is no build
step: Node runs the TypeScript directly.

### The pre-push privacy guard

`scripts/private-data.test.mjs` refuses an email outside the example
domains, an absolute home path under `/Users`, and any term listed in your own
`~/.config/orca-supervisor/private-terms.txt` (one term per line, never
committed). CI cannot run that last check, because the list lives only on
your machine, so a local `pre-push` hook runs it instead.

`npm install` (or `npm ci`) installs it through the `prepare` script; run
`npm run prepare` to install it by hand. It sets `core.hooksPath` to
`.githooks` in this repository's own config, never the global one. That
config is shared by every worktree of the clone.

Before a push is sent, the hook checks every tracked file at each pushed
commit, the files each pushed commit changes, and the message of every
pushed commit. Any hit blocks the push, and it names only
`<commit>:<file>:<line>`, never the text it matched. With no terms file it
prints one line saying the term check was skipped and still runs the other
two. If the check cannot run at all, the push is blocked.

What it cannot see: anything written on GitHub itself (PR titles and
bodies, review comments, squash-merge messages edited there), commit
author and committer names and emails, branch and tag names, tag messages,
and pushes made with `--no-verify`.
