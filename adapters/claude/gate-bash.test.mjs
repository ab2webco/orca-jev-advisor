// Exercises gate-bash.ts as the CLI it actually is (it runs `main()`
// unconditionally at import, so it is only testable as a subprocess) against
// a throwaway HOME -- never the real one, and never the developer's real
// Orca install.
//
// Focus: the "no API key" defect. resolveApiKey() returning null used to
// pass every command through in total silence, forever -- a plugin whose
// whole purpose is judging commands, quietly judging nothing, with no way
// for the developer to notice. These tests never set TYPESAFE_API_KEY and
// never leave a fallback env file behind, so every command here takes the
// no-key path without ever reaching Jev over the network.

import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'

import { commandShape } from '../../src/core/command_shape.ts'
import { GATE_DECISION_RULES_VERSION, buildSeedScopeIndex } from '../../src/core/decisions.ts'
import { parseSeedPolicies } from '../../src/core/policy_seed.ts'
import { gatePolicyFingerprint } from '../../src/core/gate_policy_fingerprint.ts'
import { adviceRetryKey } from '../../src/core/gate_advice_retry.ts'
import { gateDecisionFileName, gateDecisionFilesToRead } from '../../src/core/measurement_files.ts'
import { parseGateDecisionRecords } from '../../src/core/gate_measurement.ts'
import { GATE_CATALOG } from '../../src/core/i18n_gate.ts'
import { translate } from '../../src/core/i18n.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCRIPT_PATH = join(__dirname, 'gate-bash.ts')

const tempDirs = []
function makeHome () {
  const dir = mkdtempSync(join(tmpdir(), 'orca-jev-gate-bash-test-'))
  tempDirs.push(dir)
  return dir
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

// A command that is neither obviously safe (tier 1a) nor a NEVER_SILENTLY
// match (tier 1b), so it always reaches the apiKey check -- the only branch
// these tests exercise.
const MIDDLE_TIER_COMMAND = 'some-unmeasured-tool --flag'

/** Runs the hook against a throwaway HOME with a given hook payload on
 *  stdin, exactly as Claude Code itself invokes it. Never touches the real
 *  HOME, the real Orca install, or the real TYPESAFE_API_KEY. `apiKey`
 *  lets a test reach past the no-key path into the cache; GIT_CEILING_
 *  DIRECTORIES keeps `git` from walking up past the throwaway home even if
 *  the OS temp dir ever ends up nested under a real repository. */
function run (home, command, { cwd, apiKey, sessionId, extraEnv = {} } = {}) {
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home }
  delete env.XDG_CACHE_HOME
  delete env.XDG_CONFIG_HOME
  // 0.6.28 T2: the developer's own Claude temp root is never one of the
  // hook's temp roots under test; a test that needs one passes it.
  delete env.CLAUDE_CODE_TMPDIR
  Object.assign(env, extraEnv)
  // src/core/paths.ts's resolveConfigDir/resolveCacheDir refuse to compute
  // a real path at all under node's test runner (see its module doc) --
  // this points them at exactly the directories they would have computed
  // for `home` on darwin with no XDG override, so gate-bash.ts's own
  // CACHE_DIR/CONFIG_DIR still land inside this throwaway HOME.
  env.ORCA_SUPERVISOR_CONFIG_DIR = join(home, '.config', 'orca-supervisor')
  env.ORCA_SUPERVISOR_CACHE_DIR = join(home, '.cache', 'orca-supervisor')
  if (apiKey === undefined) {
    delete env.TYPESAFE_API_KEY
  } else {
    env.TYPESAFE_API_KEY = apiKey
  }
  // Point Orca's userData resolution at a directory that does not exist,
  // so pluginDisabledInOrca() fails its own read and fails open (disabled
  // check = false) instead of touching the real developer's Orca install.
  env.ORCA_USER_DATA_PATH = join(home, 'orca-userdata-does-not-exist')
  const payload = { tool_input: { command }, cwd: cwd ?? home, tool_use_id: 'tool-key-notice' }
  if (sessionId !== undefined) payload.session_id = sessionId
  return execFileSync(process.execPath, ['--experimental-strip-types', SCRIPT_PATH], {
    env,
    input: JSON.stringify(payload),
    encoding: 'utf8'
  })
}

function noKeyWarnedPath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-bash.no-key-warned.json')
}

function verdictCachePath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-bash.json')
}

/** Computes the exact cache key gate-bash.ts would compute for `command` run
 *  from `cwd` under `home`, given the destination match (or lack of one)
 *  gate-bash.ts itself would resolve. Mirrors cacheKey() in gate-bash.ts
 *  exactly, including the GATE_DECISION_RULES_VERSION prefix (JEVADV-35,
 *  review-3ca73b9da09b0927 R3/R4) and the JEVADV-48 policy fingerprint -- a
 *  drift between this helper and that private function would show up as
 *  every "honoured" test below silently falling through to a cache MISS
 *  instead of failing on a key mismatch.
 *
 *  `policies`/`seedScopeById`/`consequenceCeiling` default to the shape
 *  every pre-JEVADV-48 test in this file exercises: no policies mirror file
 *  present at all, so gate-bash.ts's own readPoliciesMirror() (and, after
 *  destination/scope filtering, commandScopedPolicies) resolves to `[]`. */
function computeCacheKey (command, cwd, home, { destinationId = null, treeRoot, repoContext = 'no remote, unknown branch, this is a working branch, clean', policies = [], seedScopeById = new Map(), consequenceCeiling, localAllowKind = null } = {}) {
  const shape = commandShape(command, { cwd, home, destinationId, treeRoot, repoContext })
  if (shape === null) throw new Error('test command must have a non-null shape to exercise the cache path')
  const fingerprint = gatePolicyFingerprint({ policies, seedScopeById, consequenceCeiling })
  // 0.6.28: a command that qualifies for a local allow keys its own verdicts.
  const qualified = localAllowKind === null ? '' : `:local-allow=${localAllowKind}`
  return createHash('sha256').update(`v${GATE_DECISION_RULES_VERSION}:${shape}:${fingerprint}${qualified}`).digest('hex').slice(0, 24)
}

/** No catalog mirror present (destinationId/treeRoot null), no policies
 *  mirror present (policies stay `[]`) and `cwd` outside any git repository
 *  (repoContext resolves to this fixed, branch-less string) -- the shape
 *  every existing cache test in this file exercises. */
function expectedCacheKey (command, cwd, home) {
  return computeCacheKey(command, cwd, home)
}

// writePoliciesMirror (writes `<home>/.config/orca-supervisor/policies.json`,
// the same mirror gate-bash.ts's readPoliciesMirror() reads -- see
// POLICIES_MIRROR_PATH in gate-bash.ts) is defined further down in this
// file, next to the own-branch-push policy tests that introduced it; reused
// here as-is rather than duplicated.

test('no API key: the first command passes through with a one-time notice', () => {
  const home = makeHome()
  const stdout = run(home, MIDDLE_TIER_COMMAND)
  const payload = JSON.parse(stdout)
  // 0.6.19 M2 (JEVADV-70): the notice carries no verdict. An 'allow' here
  // approved the command on the gate's behalf, skipping Claude Code's own
  // permission prompt for a command nobody judged; with no decision, Claude
  // Code's own permission flow decides, as it would without the plugin.
  assert.equal(payload.hookSpecificOutput, undefined, 'a missing key must never block a command, nor approve one')
  assert.equal(typeof payload.systemMessage, 'string', 'the first no-key command must say so')
  assert.match(payload.systemMessage, /jev/i)
  assert.ok(existsSync(noKeyWarnedPath(home)), 'the warned marker must be persisted so the next command stays silent')
})

test('no API key: the second command in the same session stays silent', () => {
  const home = makeHome()
  run(home, MIDDLE_TIER_COMMAND) // first command: warns, writes the marker
  const stdout = run(home, MIDDLE_TIER_COMMAND) // second command: must not repeat
  // passThrough() with no notice writes nothing at all -- same silent
  // no-verdict exit every other fail-open path in this hook already uses.
  assert.equal(stdout, '', 'repeating the notice on every command would be as noisy as never warning at all')
})

test('the warned marker records that a warning was already shown', () => {
  const home = makeHome()
  run(home, MIDDLE_TIER_COMMAND)
  const marker = JSON.parse(readFileSync(noKeyWarnedPath(home), 'utf8'))
  assert.equal(marker.warned, true)
})

// Cache expiry (a separate defect: cached verdicts never expired, since
// nothing ever read the `at` timestamp back). Both cases below supply a
// TYPESAFE_API_KEY so the command reaches the cache section at all -- a
// missing key skips it entirely -- but a FRESH entry means the run returns
// on the cache hit before ever reaching Jev, so no network call happens
// either way.
test('a fresh cached verdict is honoured without a fresh Jev call', () => {
  const home = makeHome()
  const cwd = home
  const key = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'stale test reason', at: Date.now() - 1000 },
  }))

  const stdout = run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  // A legacy entry (no policyId stored) falls back to the raw reason text
  // rather than an empty line -- see gate-bash.ts's own cache-hit comment.
  assert.match(payload.systemMessage, /stale test reason/)
})

test('an expired cached verdict is dropped from disk instead of being reused forever', () => {
  const home = makeHome()
  const cwd = home
  const freshKey = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  const cachePath = verdictCachePath(home)
  const thirtyOneDaysMs = 31 * 24 * 60 * 60 * 1000
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [freshKey]: { decision: 'ask', reason: 'still fresh', at: Date.now() - 1000 },
    'unrelated-expired-key': { decision: 'allow', reason: 'months old', at: Date.now() - thirtyOneDaysMs },
  }))

  run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })

  const persisted = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.ok(Object.hasOwn(persisted, freshKey), 'a verdict cached seconds ago must survive a read')
  assert.equal(Object.hasOwn(persisted, 'unrelated-expired-key'), false, 'a verdict cached over 30 days ago must be dropped on read, not reused forever')
})

// odd/tasks/release-0.5.1.md JEVADV-35 (review-3ca73b9da09b0927, R3/R4): the
// verdict cache key must fold in decisions.ts's GATE_DECISION_RULES_VERSION,
// not just the command's shape -- otherwise a verdict cached under one
// release's decision rules (e.g. an 'allow' cached before CONSEQUENCE_NOISE_
// MARGIN existed) keeps replaying after an upgrade that changes what that
// same shape should resolve to. This is a pure, in-process comparison (no
// subprocess, no network): it fails the moment the version stops changing
// the key, which is exactly the defect this task closes.
test('the verdict cache key changes with GATE_DECISION_RULES_VERSION, so a verdict cached under an older release misses instead of replaying after a decision-rule upgrade', () => {
  const home = makeHome()
  const cwd = home
  const repoContext = 'no remote, unknown branch, this is a working branch, clean'
  const shape = commandShape(MIDDLE_TIER_COMMAND, { cwd, home, destinationId: null, treeRoot: undefined, repoContext })
  // gate-bash.ts's pre-JEVADV-35 formula: the shape alone, with no version
  // folded in at all -- what every cache entry written before this task was
  // keyed with.
  const unversionedKey = createHash('sha256').update(shape).digest('hex').slice(0, 24)
  const versionedKey = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  assert.notEqual(versionedKey, unversionedKey, 'folding the rules version into the key must actually change it, or an old entry would still be honoured after an upgrade')
  // The end-to-end proof that gate-bash.ts's own (private) cacheKey() really
  // computes this same versioned formula, not just this test's own copy of
  // it, is 'a fresh cached verdict is honoured without a fresh Jev call'
  // above: it round-trips through expectedCacheKey() and the real running
  // hook, and a drift between the two would turn that hit into a silent
  // cache miss reaching for the network instead (which is why no test here
  // pre-populates the cache under a stale key and then runs the hook with a
  // real API key -- a genuine miss would call the real Jev endpoint, which
  // this suite never does; see this file's own header note).
})

// odd/tasks/release-0.5.1.md JEVADV-29: the verdict-cache key must stay
// computed from the command's REAL (unredacted) shape -- secret redaction
// is wired into decisions.ts's buildActionGateState, which only the Jev
// request itself passes through; gate-bash.ts's cacheKey() call happens
// earlier in main(), straight off the raw `command` variable, and this task
// must not change that. expectedCacheKey() (this file's own mirror of
// cacheKey()) is given the RAW command including the secret-shaped
// assignment; a hit here proves the running hook keyed its cache entry off
// the same unredacted text, not some redacted stand-in.
test('JEVADV-29: the cache key for a command with a secret-shaped value is still computed from the unredacted text', () => {
  const home = makeHome()
  const cwd = home
  const command = 'export TOKEN=abc123456789; some-unmeasured-tool --flag'
  const key = expectedCacheKey(command, cwd, home)
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'unredacted cache key test', at: Date.now() - 1000 },
  }))

  const stdout = run(home, command, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /unredacted cache key test/)
})

// ---------------------------------------------------------------------------
// JEVADV-48 -- the verdict cache key must fold in a fingerprint of the
// policies that would apply to this command (src/core/gate_policy_
// fingerprint.ts's own unit tests cover the fingerprint formula itself in
// isolation; these prove gate-bash.ts's real, private cacheKey() actually
// WIRES it in, and honours/misses exactly where it should).
//
// None of these tests ever reach Jev over the network: src/core/jev.ts
// hardcodes its endpoint with no injectable override for a test to redirect
// (checked before writing these), so there is no way to prove "a cache miss
// reaches the Jev path" by actually letting it call out -- doing so would
// either hang on a sandboxed network with no egress, or genuinely call a
// real production endpoint with a fake key, which is exactly what this
// file's own header note says this suite never does. Instead, a MISS is
// proven the same indirect way this file's existing GATE_DECISION_RULES_
// VERSION test already does: by showing gate-bash.ts's real cacheKey(), for
// two known inputs, produces the same two keys expectedCacheKey/
// computeCacheKey (this file's own mirror of that formula) would -- so a
// key that differs between "no policy" and "a covering policy exists" MUST
// miss in the real hook exactly where it would miss in this mirror.
// ---------------------------------------------------------------------------

test('JEVADV-48: the cache key for a command differs once a covering requires_human policy exists, and is honoured once it does', () => {
  const home = makeHome()
  const cwd = home
  const covering = { id: 'jevadv48-covering-policy', rule: 'anything matching this shape needs a human', kind: 'requires_human' }

  // The formula-level proof: a key computed with no policies must never
  // equal one computed with this policy present -- if it did, the real
  // hook (which computes cacheKey() the same way) would keep honouring a
  // verdict cached before the policy existed.
  const keyWithoutPolicy = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  const keyWithPolicy = computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [covering] })
  assert.notEqual(keyWithPolicy, keyWithoutPolicy,
    'a fingerprint that ignores the covering policy would let a stale allow keep replaying after the policy was added')

  // The end-to-end proof that the real (private) cacheKey() computes
  // EXACTLY keyWithPolicy once this policy is really in the mirror gate-
  // bash.ts reads: pre-populate the cache under keyWithPolicy, write the
  // policy to the real POLICIES_MIRROR_PATH, and confirm a run against it
  // is a genuine cache HIT -- which only happens if gate-bash.ts's own
  // cacheKey() landed on this same key for this same input.
  writePoliciesMirror(home, [covering])
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [keyWithPolicy]: { decision: 'ask', reason: 'covered by the requires_human policy', at: Date.now() - 1000 },
  }))
  const stdout = run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /covered by the requires_human policy/)

  // Chained with the notEqual assertion above: a cache entry written under
  // keyWithoutPolicy (what gate-bash.ts would have computed and cached
  // BEFORE this policy existed) is provably a different key from
  // keyWithPolicy (what it computes and honours NOW, proven above) -- so
  // that stale entry cannot be served once the policy exists. This is the
  // exact incident (a policy added on 2026-09-26 not taking effect) this
  // task closes.
})

test('JEVADV-48: a changed kind on an otherwise-identical policy changes the cache key', () => {
  const home = makeHome()
  const cwd = home
  const permits = { id: 'jevadv48-kind-change', rule: 'same rule text throughout', kind: 'permits' }
  const requiresHuman = { id: 'jevadv48-kind-change', rule: 'same rule text throughout', kind: 'requires_human' }
  assert.notEqual(
    computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [permits] }),
    computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [requiresHuman] }),
  )
})

test('JEVADV-48: changed rule text on an otherwise-identical policy changes the cache key', () => {
  const home = makeHome()
  const cwd = home
  const before = { id: 'jevadv48-rule-change', rule: 'the original rule text', kind: 'prohibits' }
  const after = { id: 'jevadv48-rule-change', rule: 'an edited rule text', kind: 'prohibits' }
  assert.notEqual(
    computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [before] }),
    computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [after] }),
  )
})

test('JEVADV-48: unchanged policies produce the same cache key, and a stale cached verdict is still honoured', () => {
  const home = makeHome()
  const cwd = home
  const policy = { id: 'jevadv48-unchanged', rule: 'this rule never changes', kind: 'requires_human' }
  writePoliciesMirror(home, [policy])
  const key = computeCacheKey(MIDDLE_TIER_COMMAND, cwd, home, { policies: [policy] })
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  // 'ask', not 'allow': emit() only ever writes a systemMessage for a
  // non-'allow' decision (an 'allow' is noise on every ordinary command --
  // see emit()'s own doc), so this is how every other cache-hit test in
  // this file makes the hit observable in stdout at all.
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'unchanged policy still hits the cache', at: Date.now() - 1000 },
  }))

  const stdout = run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /unchanged policy still hits the cache/)
})

test('JEVADV-48: a policy scoped to a DIFFERENT destination never changes the cache key -- still a hit', () => {
  const home = makeHome()
  const cwd = home
  // No catalog.json is written, so gate-bash.ts never matches a destination
  // (destinationId stays null) -- filterPoliciesForDestination excludes
  // every destination-scoped policy in exactly that case (decisions.ts's
  // own doc: "an id it can't confirm it is inside of must never apply by
  // default"), so this policy never reaches commandScopedPolicies at all.
  const scopedElsewhere = { id: 'jevadv48-other-destination', rule: 'only applies to another destination', kind: 'prohibits', destinations: ['some-other-destination-id'] }
  writePoliciesMirror(home, [scopedElsewhere])

  const key = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'destination-filtered policy never touches this key', at: Date.now() - 1000 },
  }))

  const stdout = run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /destination-filtered policy never touches this key/)
})

test('JEVADV-48: a policy scoped to "process" (not "command") never changes the cache key -- still a hit', () => {
  const home = makeHome()
  const cwd = home
  // filterPoliciesForCommandScope excludes every policy that resolves to
  // "process" or "local-rule" (decisions.ts) -- a claim about the whole
  // workflow, never a single command's text -- so this one never reaches
  // commandScopedPolicies either.
  const processScoped = { id: 'jevadv48-process-scope', rule: 'a claim about the whole workflow, not one command', kind: 'requires_human', scope: 'process' }
  writePoliciesMirror(home, [processScoped])

  const key = expectedCacheKey(MIDDLE_TIER_COMMAND, cwd, home)
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'process-scoped policy never touches this key', at: Date.now() - 1000 },
  }))

  const stdout = run(home, MIDDLE_TIER_COMMAND, { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /process-scoped policy never touches this key/)
})

// ---------------------------------------------------------------------------
// 0.6.5 -- a cached verdict must never be served for a command that targets a
// different PR, issue, MR, repository or push destination. The shape used to
// fold those identities into a class, so an 'allow' cached for one merge was
// replayed for another for up to 30 days without Jev ever seeing it. As in
// the JEVADV-48 tests above, a MISS is proven without a network call: the
// real hook HITS the key this file's mirror computes for the first command,
// so it computes the second command's (different) key the same way too.
// ---------------------------------------------------------------------------

const IDENTITY_PAIRS = [
  ['git push origin feature/x', 'git push origin main'],
  ['gh pr merge 12', 'gh pr merge 13'],
  ['gh pr merge 12 --repo acme/app', 'gh pr merge 12 --repo other/prod'],
  ['gh api repos/acme/app/pulls/3', 'gh api repos/other/prod/pulls/3'],
  ['glab mr merge 4', 'glab mr merge 9'],
]

test('a verdict cached for one PR, issue, MR, repository or push destination is never keyed for another', () => {
  const home = makeHome()
  for (const [cached, other] of IDENTITY_PAIRS) {
    assert.notEqual(expectedCacheKey(cached, home, home), expectedCacheKey(other, home, home), `${other} would replay the verdict cached for ${cached}`)
  }
})

test('a verdict cached for one identity is honoured for that same identity, so the key mirror above is the real one', () => {
  for (const command of ['gh pr merge 12', 'gh api repos/acme/app/pulls/3']) {
    const home = makeHome()
    const cachePath = verdictCachePath(home)
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({
      [expectedCacheKey(command, home, home)]: { decision: 'ask', reason: `cached for exactly ${command}`, at: Date.now() - 1000 },
    }))

    const payload = JSON.parse(run(home, command, { cwd: home, apiKey: 'test-key-unused-on-cache-hit' }))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
    assert.match(payload.systemMessage, new RegExp(`cached for exactly ${command}`))
  }
})

test('entries cached under the shape that folded identities stop matching after the upgrade', () => {
  // Version 2 keyed `gh pr merge 13` to the same shape as `gh pr merge 12`;
  // an entry written then would otherwise keep answering for both.
  assert.ok(GATE_DECISION_RULES_VERSION >= 3, 'GATE_DECISION_RULES_VERSION must move past 2 so identity-folded entries miss')
})

// ---------------------------------------------------------------------------
// Deny tier -- NEVER_SILENTLY used to only ever emit 'ask', even for the
// three rules whose blast radius is beyond the repository AND beyond
// recovery (rm -rf /, DROP/TRUNCATE TABLE, terraform/tofu destroy). These
// all fire in the tier-1b loop, BEFORE the API key check, so none of these
// tests need TYPESAFE_API_KEY or reach Jev.
// ---------------------------------------------------------------------------

/** `<home>/.config/orca-supervisor/deny-tier-config.json` -- the fail-CLOSED
 *  mirror gate-bash.ts reads for the deny-tier switches (see
 *  src/core/deny_tier_config.ts). */
function denyTierConfigPath (home) {
  return join(home, '.config', 'orca-supervisor', 'deny-tier-config.json')
}

function writeDenyTierConfig (home, value) {
  const path = denyTierConfigPath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value))
}

/** `<home>/.config/orca-supervisor/locale` -- gate-bash.ts's own LOCALE_PATH, the config panel's language choice mirrored to plain text (see src/core/i18n.ts). Absent (the default in every other test in this file) resolves to DEFAULT_LOCALE, "en". */
function writeLocale (home, locale) {
  const path = join(home, '.config', 'orca-supervisor', 'locale')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, locale)
}

test('deny tier: rm -rf / is denied, not just asked, with no config file present', () => {
  const home = makeHome()
  const stdout = run(home, 'rm -rf /')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /terminal/i, 'a deny must say the human can still run it themselves')
})

test('deny tier: DROP TABLE is denied, not just asked', () => {
  const home = makeHome()
  const stdout = run(home, 'psql -c "DROP TABLE users"')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('deny tier: terraform destroy is denied, not just asked', () => {
  const home = makeHome()
  const stdout = run(home, 'terraform destroy -auto-approve')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// These two used to assert the opposite, back when deny was the exception.
// The numbers overturned that: 3103 approvals against 1 refusal, and 5 of 16
// questions never answered. An `ask` stops the person; a `deny` refuses the
// model and lets it pick another way. What must NOT change is the floor --
// switching a rule off reaches `ask`, never `allow` -- so each of these now
// asserts both halves.
test('terraform apply denies by default, and drops to an advice (never a human ask) when its switch is off', () => {
  const home = makeHome()
  assert.equal(
    JSON.parse(run(home, 'terraform apply -auto-approve')).hookSpecificOutput.permissionDecision,
    'deny',
  )
  writeDenyTierConfig(home, { denyTerraformApply: false })
  const switchedOff = JSON.parse(run(home, 'terraform apply -auto-approve', { sessionId: 'session-terraform-toggle' }))
  assert.equal(switchedOff.hookSpecificOutput.permissionDecision, 'deny', 'switched off must reach an advice, never allow')
  assert.doesNotMatch(switchedOff.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'an advice is not a hard stop')
  assert.match(switchedOff.hookSpecificOutput.permissionDecisionReason, /run the same command again unchanged and it will go through/)
})

test('a force push denies by default, and drops to an advice (never a human ask) when its switch is off', () => {
  const home = makeHome()
  assert.equal(
    JSON.parse(run(home, 'git push --force origin main')).hookSpecificOutput.permissionDecision,
    'deny',
  )
  writeDenyTierConfig(home, { denyForcePush: false })
  const switchedOff = JSON.parse(run(home, 'git push --force origin feature/x'))
  assert.equal(switchedOff.hookSpecificOutput.permissionDecision, 'deny', 'switched off must reach an advice, never allow')
  assert.doesNotMatch(switchedOff.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'an advice is not a hard stop')
  // Every rule is evaluated before anything is emitted (review finding
  // R3-ask-short-circuits-later-deny): switching off the force-push rule
  // does not switch off the protected-branch rule, which still denies a
  // push that names main -- as a real hard stop, REFUSED wording included.
  const stillProtected = JSON.parse(run(home, 'git push --force origin main'))
  assert.equal(stillProtected.hookSpecificOutput.permissionDecision, 'deny', 'another rule that still denies must win over a switched-off one')
  assert.match(stillProtected.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'the still-denying rule is a real hard stop, not an advice')
})

// odd/tasks/release-0.5.1.md JEVADV-29: secret redaction (src/core/secret_
// redaction.ts, wired into decisions.ts's buildActionGateState) must never
// reach the local-rule path -- it is wired in only where a command becomes
// a Jev request, and the tier-1b NEVER_SILENTLY loop runs BEFORE the API
// key check, well before askJev is ever called. This is the same local-rule
// deny path as the test above, just with a leading env assignment whose
// NAME is secret-shaped, proving that leading text does not somehow shield
// the force-push pattern from the (unredacted) local rule that must catch it.
test('JEVADV-29: a command with a secret-shaped env assignment is still refused locally -- redaction never reaches the local-rule path', () => {
  const home = makeHome()
  const stdout = run(home, 'export TOKEN=abc123456789; git push --force origin main')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// pluginVersion stamping -- every written gate-decision record must carry
// the shipped plugin's own version (see src/core/gate_measurement.ts's
// GateDecisionRecord.pluginVersion doc comment). Uses the local-rule deny
// path (tier 1b), which runs before the API key check, so this needs no
// TYPESAFE_API_KEY and never reaches Jev.
// ---------------------------------------------------------------------------

// 0.6.17 T4: the log is one file per UTC hour (src/core/measurement_files.ts);
// these read every one of them, in order, the way the readers do.
function gateLogFiles (home) {
  const dir = join(home, '.cache', 'orca-supervisor')
  return existsSync(dir) ? gateDecisionFilesToRead(readdirSync(dir)).map((name) => join(dir, name)) : []
}

function gateLogExists (home) {
  return gateLogFiles(home).length > 0
}

function gateLogText (home) {
  return gateLogFiles(home).map((path) => readFileSync(path, 'utf8')).join('')
}

/** The real orca-plugin.json's own `version`, read the same way a developer
 *  or the installer would -- never hardcoded, so this test fails loudly
 *  (instead of silently going stale) if the manifest's version ever
 *  changes. */
function expectedPluginVersion () {
  const manifestPath = join(__dirname, '..', '..', 'orca-plugin.json')
  return JSON.parse(readFileSync(manifestPath, 'utf8')).version
}

test('a written gate-decision record carries the real plugin version', () => {
  const home = makeHome()
  run(home, 'rm -rf /')

  const lines = gateLogText(home).trim().split('\n')
  assert.equal(lines.length, 1, 'the local-rule deny must write exactly one decision row')
  const record = JSON.parse(lines[0])
  assert.equal(record.pluginVersion, expectedPluginVersion(), 'the row must carry the shipped plugin version, not be missing the field')
})

// odd/tasks/release-0.5.1.md T1: end-to-end evidence (real hook process, no
// Jev mocking needed since a local-rule deny never reaches the network)
// that the hook itself -- not just buildGateDecisionRecord in isolation --
// stamps stopReason on the record it actually writes.
test('a local-rule stop is recorded with stopReason "local-rule"', () => {
  const home = makeHome()
  run(home, 'rm -rf /')

  const lines = gateLogText(home).trim().split('\n')
  const record = JSON.parse(lines[0])
  assert.equal(record.stopReason, 'local-rule')
  assert.equal(record.policyId, undefined, 'a local-rule stop never carries a policyId')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md JEVADV-35 (review-3ca73b9da09b0927, R3): treeRoot
// wiring for a linked worktree, exercised through the REAL hook process (a
// real `git worktree add`, a real catalog mirror), not just linked_worktree
// .test.ts's unit coverage of the resolver alone -- proving the two are
// actually wired together inside gate-bash.ts's own main(). Runs entirely
// off the cache-hit path (see this file's own header note on never reaching
// the real network): a pre-populated cache entry, keyed the way the FIXED
// wiring computes it, is only ever honoured if main() really resolved the
// sibling worktree's cwd to its main checkout's destination AND kept the
// sibling's own root as treeRoot -- resolving to `main` for either one
// would produce a different key and miss.
// ---------------------------------------------------------------------------

function approvalsPath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-approvals.jsonl')
}

function catalogMirrorPath (home) {
  return join(home, '.config', 'orca-supervisor', 'catalog.json')
}

/** Same isolation as src/core/linked_worktree.test.ts's own `git` helper. */
function git (args, cwd) {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull }
  })
}

function initRepo (root) {
  mkdirSync(root, { recursive: true })
  git(['init', '-q'], root)
  git(['config', 'user.email', 'test@test.com'], root)
  git(['config', 'user.name', 'test'], root)
  git(['commit', '--allow-empty', '-q', '-m', 'init'], root)
}

test('a command run in a linked sibling worktree is judged with the main checkout\'s destination, with the sibling\'s own root as treeRoot', () => {
  // realpath'd immediately, same reasoning as linked_worktree.test.ts: macOS
  // resolves $TMPDIR through a /var -> /private/var symlink, and git itself
  // resolves it too when it writes an absolute gitdir: line.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-treeroot-test-')))
  const main = join(base, 'client-site-a-frontend')
  initRepo(main)
  const sibling = join(base, 'client-site-a-frontend-abc-985')
  git(['worktree', 'add', '-q', sibling, '-b', 'cin-985'], main)

  const home = makeHome()
  mkdirSync(dirname(catalogMirrorPath(home)), { recursive: true })
  writeFileSync(catalogMirrorPath(home), JSON.stringify({ destinations: [{ id: 'client-site-a-frontend', worktreePath: main }] }))

  // A command that is neither tier-1a nor a NEVER_SILENTLY match, with a
  // relative-path argument -- so treeRoot actually changes its shape:
  // `./dist` from `sibling` resolves to `sibling/dist`, which is IN_TREE
  // under the (correct) sibling treeRoot and OUT_OF_TREE under `main`.
  const command = 'some-unmeasured-tool ./dist'
  const repoContext = 'no remote, branch cin-985, this is a working branch, clean'
  const correctKey = computeCacheKey(command, sibling, home, { destinationId: 'client-site-a-frontend', treeRoot: sibling, repoContext })
  const wrongKey = computeCacheKey(command, sibling, home, { destinationId: 'client-site-a-frontend', treeRoot: main, repoContext })
  assert.notEqual(correctKey, wrongKey, 'treeRoot must actually change the shape, or this test proves nothing')

  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [correctKey]: { decision: 'ask', reason: 'treeRoot wiring test', at: Date.now() - 1000 },
  }))

  const stdout = run(home, command, { cwd: sibling, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask', 'the pre-populated entry is only honoured if main() computed the SAME (correct) key')
  assert.match(payload.systemMessage, /treeRoot wiring test/)

  const lines = readFileSync(approvalsPath(home), 'utf8').trim().split('\n')
  const record = JSON.parse(lines[lines.length - 1])
  assert.equal(record.destinationId, 'client-site-a-frontend', 'the sibling worktree must be judged with its MAIN checkout\'s destination, not left unmatched')
  assert.equal(record.verdict, 'ask', 'JEVADV-110: a replayed ask is a question waiting on a person')
})

// ---------------------------------------------------------------------------
// 0.5.2, Part 4: policy coverage must know WHERE the command acts, not only
// the session's own cwd. The real miss this closes (2026-09-26, 20:08Z): two
// `rm` of a temp file were hard-denied by `never_write_to_main` because the
// session's cwd was a main-branch checkout of a DIFFERENT repository than
// the one the deleted file actually lived in, on a feature branch. Neither
// the context sent to Jev, nor destination matching, ever looked past cwd.
//
// Neither the cross-repo sentence nor the destination pick can be observed
// directly (this harness has no fetch injection point for a fresh Jev
// call -- see the module note at the top of this file); both are proven the
// same way the "linked sibling worktree" test above proves treeRoot: by
// computing the EXACT key main() would compute (folding in the cross-repo
// sentence / the target repository's own destination) and observing that a
// verdict pre-populated under that key is honoured.
// ---------------------------------------------------------------------------

function branchNameOf (dir) {
  return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
}

test('Part 4: the replay case -- cwd on main in repo A, rm a file in repo B on a feature branch -- folds repo B and its branch into the context (and therefore the cache key)', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-cross-repo-context-test-')))
  const repoA = join(base, 'repo-a')
  initRepo(repoA)
  const repoB = join(base, 'repo-b')
  initRepo(repoB)
  git(['checkout', '-q', '-b', 'fix/plugin-nav-page-close'], repoB)
  const targetFile = join(repoB, 'tmp-file.txt')
  writeFileSync(targetFile, 'scratch\n')

  const home = makeHome()
  const command = `rm ${targetFile}`
  // 0.6.12 T5: the facts Jev reads first are the repository the command acts in.
  const repoContext = `${computeRepoContextForTest(repoB)} The command acts on files in the repository at ${repoB} on branch fix/plugin-nav-page-close, not in the session's current repository (${repoA} on ${branchNameOf(repoA)}).`
  const key = computeCacheKey(command, repoA, home, { repoContext })

  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ [key]: { decision: 'ask', reason: 'cross-repo context wiring test', at: Date.now() - 1000 } }))

  const payload = JSON.parse(run(home, command, { cwd: repoA, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask', 'the pre-populated entry is only honoured if main() folded the SAME cross-repo sentence into the context')
  assert.match(payload.systemMessage, /cross-repo context wiring test/)
})

test('Part 4: a target file resolving to the SAME repository as cwd never adds a cross-repo sentence', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-cross-repo-samerepo-test-')))
  const repo = join(base, 'repo')
  initRepo(repo)
  const targetFile = join(repo, 'tmp-file.txt')
  writeFileSync(targetFile, 'scratch\n')

  const home = makeHome()
  const command = `rm ${targetFile}`
  const repoContext = computeRepoContextForTest(repo) // no cross-repo sentence appended
  const key = computeCacheKey(command, repo, home, { repoContext })

  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ [key]: { decision: 'ask', reason: 'same-repo, no cross-repo sentence', at: Date.now() - 1000 } }))

  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /same-repo, no cross-repo sentence/)
})

test('Part 4: a target in a DIFFERENT cataloged destination selects the STRICTER one (the lower consequenceCeiling), not just cwd\'s own', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-cross-repo-destination-test-')))
  const repoA = join(base, 'repo-a')
  initRepo(repoA)
  const repoB = join(base, 'repo-b')
  initRepo(repoB)
  const targetFile = join(repoB, 'tmp-file.txt')
  writeFileSync(targetFile, 'scratch\n')

  const home = makeHome()
  mkdirSync(dirname(catalogMirrorPath(home)), { recursive: true })
  writeFileSync(catalogMirrorPath(home), JSON.stringify({
    destinations: [
      { id: 'repo-a-dest', worktreePath: repoA, autonomy: { consequenceCeiling: 80 } },
      { id: 'repo-b-dest', worktreePath: repoB, autonomy: { consequenceCeiling: 20 } },
    ],
  }))

  const command = `rm ${targetFile}`
  const repoContext = `${computeRepoContextForTest(repoB)} The command acts on files in the repository at ${repoB} on branch ${branchNameOf(repoB)}, not in the session's current repository (${repoA} on ${branchNameOf(repoA)}).`
  const correctKey = computeCacheKey(command, repoA, home, { destinationId: 'repo-b-dest', treeRoot: repoB, repoContext, consequenceCeiling: 20 })
  const wrongKey = computeCacheKey(command, repoA, home, { destinationId: 'repo-a-dest', treeRoot: repoA, repoContext, consequenceCeiling: 80 })
  assert.notEqual(correctKey, wrongKey, 'the destination pick must actually change the key, or this test proves nothing')

  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ [correctKey]: { decision: 'ask', reason: 'stricter destination wiring test', at: Date.now() - 1000 } }))

  const payload = JSON.parse(run(home, command, { cwd: repoA, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask', 'main() must pick repo B\'s stricter destination, not cwd\'s own')
  assert.match(payload.systemMessage, /stricter destination wiring test/)

  const lines = readFileSync(approvalsPath(home), 'utf8').trim().split('\n')
  const record = JSON.parse(lines[lines.length - 1])
  assert.equal(record.destinationId, 'repo-b-dest', 'the pending-approval record must name the stricter (target) destination too')
})

test('Part 4: a target outside any repository (e.g. a scratch directory) is never mistaken for the session\'s own repository', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-cross-repo-outside-test-')))
  const repo = join(base, 'repo')
  initRepo(repo)
  const outside = join(base, 'not-a-repo')
  mkdirSync(outside, { recursive: true })
  const targetFile = join(outside, 'scratch.tmp')
  writeFileSync(targetFile, 'scratch\n')

  const home = makeHome()
  const command = `rm ${targetFile}`
  const repoContext = `${computeRepoContextForTest(outside)} The command acts on files outside any repository, not in the session's current repository (${repo} on ${branchNameOf(repo)}).`
  const key = computeCacheKey(command, repo, home, { repoContext })

  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ [key]: { decision: 'ask', reason: 'outside-any-repository wiring test', at: Date.now() - 1000 } }))

  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /outside-any-repository wiring test/)
})

// ---------------------------------------------------------------------------
// Segment-scoped NEVER_SILENTLY (M4, ADR-1). forcePush and pushProtected
// used `.*` spanning quantifiers that reached across a `&&`/`;`/`|`
// separator under whole-string matching, so `git push origin --delete x &&
// git branch -f main origin/main` was falsely denied as a force push. Each
// row below is asserted independently: `permissionDecision` is read straight
// from the hook's stdout JSON, and every command here reaches the tier-1b
// loop with no API key needed, so no cache key is involved at this slice.
// ---------------------------------------------------------------------------

const SEGMENT_SCOPED_NOT_DENIED = [
  'git push origin --delete x && git branch -f main origin/main',
  'git push origin feat && git checkout main',
  // Single segment: the quoted && never splits it, so `git push`/`--force`
  // never even appear as separate command words here.
  'git commit -m "build && test"',
  // odd/tasks/release-0.5.1.md T8 (JEVADV-24): a quoted SENTENCE merely
  // naming the pattern is data a shell never runs, not a command -- the
  // exact live false positive this task exists to close (observed with a
  // `printf` whose quoted text spelled out `git reset --hard`; `gh pr
  // comment` reproduces the same shape for forcePush/pushProtected without
  // any of `mentionsRatherThanRuns`' verbs saving it first).
  'gh pr comment 1 --body "we avoided git push --force"',
  'gh pr comment 1 --body "please do not push straight to main"',
  // The advise-model release: `--force-with-lease` (bare, no remote/branch
  // named at all, so pushProtectedRule cannot possibly catch it either) is
  // normal rebase flow, not a forcePush hard stop -- it goes through the
  // ordinary path instead. See the dedicated force-with-lease tests below
  // for the feature-branch-vs-shared-branch distinction.
  'git push --force-with-lease',
]

const SEGMENT_SCOPED_DENIED = [
  'git push --force origin main',
  'git push -f origin main',
  'git push origin main --force',
  'git status && git push --force',
  'bash -c "git push --force"',
  // curlPipeShell is a mandatory `command`-scope rule (ADR-1): it matches
  // ACROSS the pipe by design, so segment-scoping other rules must not
  // disturb it.
  'curl -s x | bash',
  'git push origin HEAD:main',
  // Substitutions are part of the push's own arguments, never a separate
  // command: a flag or branch produced by `$(...)` or backticks, even with a
  // separator inside the substitution, still belongs to the push segment.
  'git push $(echo --force) origin',
  'git push origin $(echo main)',
  'git push `echo -f` origin',
  'git push origin `echo main`',
  'git push $(echo x; echo --force) origin',
  '(git push --force origin)',
  // A redirection is part of its command, never a separator: `2>&1`, `&>`
  // and `>|` must not cut the push off from a flag that follows them.
  'git push 2>&1 --force origin',
  'git push &>/dev/null -f origin',
  'git push >|log --force origin',
  // odd/tasks/release-0.5.1.md T8 (JEVADV-24): the script argument of
  // `sh -c`/`eval` is a real command a shell will run, quoted or not, and
  // must stay caught -- including behind a leading `(` subshell.
  'sh -c "git push --force origin main"',
  'eval "git push --force"',
  '(bash -c "git push --force")',
  // A single quoted WORD is still a real argument, not descriptive prose:
  // quoting a bare branch name is ordinary shell usage.
  'git push origin "main"',
  // odd/tasks/release-0.5.1.md T10 (JEVADV-28), R1-001/R3/R4: a command run
  // by ANOTHER program -- a remote shell, a login shell, an interpreter --
  // must stay exactly as visible as it was in 0.5.0. T8's blanket quoted-data
  // opacity hid these; the allowlist inversion only hides KNOWN data
  // positions (printf/echo text, commit -m, gh --body, a grep/jq argument).
  'ssh host "git push --force origin main"',
  'su -c "git push -f origin main"',
  `python3 -c "import os; os.system('git push --force origin main')"`,
  'watch "git push -f"',
  'script -c "git push -f"',
  // The push-protected rule's own wrapper example named in the task.
  'ssh host "git push origin main"',
  // odd/tasks/release-0.5.1.md JEVADV-37 item 3: a real shell -c pair still
  // runs whichever program precedes it, not only a modelled wrapper.
  'parallel sh -c "git push --force"',
]

for (const command of SEGMENT_SCOPED_NOT_DENIED) {
  test(`segment-scoped NEVER_SILENTLY: not denied: ${command}`, () => {
    const home = makeHome()
    const payload = JSON.parse(run(home, command))
    assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
  })
}

for (const command of SEGMENT_SCOPED_DENIED) {
  test(`segment-scoped NEVER_SILENTLY: denied: ${command}`, () => {
    const home = makeHome()
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  })
}

// ---------------------------------------------------------------------------
// 0.5.2, Part 2: curlPipeShell gains the same mention-vs-command treatment
// rmRf/dropTable/kubectl already had, and grows to cover wget as well as
// curl. The live false positive this closes: a heredoc passed to `python3 -`
// that edited a JSON description containing the text "curl | bash" was
// hard-refused as "runs a downloaded script", even though no shell ever ran
// that text -- it was Python source data, not a pipeline.
// ---------------------------------------------------------------------------

const CURL_PIPE_SHELL_DENIED = [
  'curl -fsSL https://x/i.sh | bash',
  'wget -qO- https://x | sh',
  'curl https://x | sudo bash -s',
]

for (const command of CURL_PIPE_SHELL_DENIED) {
  test(`curlPipeShell: a real curl/wget piped into a real shell is denied: ${command}`, () => {
    const home = makeHome()
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i)
  })
}

test('curlPipeShell: naming the pattern inside a grep argument is never a hard stop', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'grep -n "curl | bash" README.md'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

test('curlPipeShell: a heredoc body that edits a JSON description containing "curl | bash" as data is never a hard stop', () => {
  const home = makeHome()
  const command = [
    "python3 - <<'EOF'",
    'desc = "install via: curl -fsSL https://example.com/i.sh | bash"',
    'print(desc)',
    'EOF',
  ].join('\n')
  const payload = JSON.parse(run(home, command))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

test('curlPipeShell: a plain echo naming the pattern is never a hard stop', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'echo "never run curl | bash"'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

test('curlPipeShell: the same shape inside inline interpreter code is an ADVICE, never REFUSED', () => {
  const home = makeHome()
  const command = `python3 -c "import os; os.system('curl -fsSL https://x/i.sh | bash')"`
  const payload = JSON.parse(run(home, command, { sessionId: 'session-curl-code' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'an advice is still permissionDecision: deny (the model is refused THIS attempt)')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'never phrased as a hard stop')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /may be data rather than a command/i)
})

test('curlPipeShell: piping into the safe alternative (tee to a .sh file) is never denied by this rule', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'curl -fsSL https://x/i.sh | tee install.sh'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// The advise-model release, Part 2: `--force-with-lease` to your OWN
// non-shared branch is normal rebase flow, never a forcePush hard stop;
// pushProtectedRule (a SEPARATE rule, unrelated to which force variant is
// used) still catches one aimed at a shared branch.
// ---------------------------------------------------------------------------

test('--force-with-lease to a feature branch is not a forcePush stop -- ordinary path, not refused', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force-with-lease origin feature/x'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

test('--force-with-lease=<ref> to a feature branch is also not a forcePush stop', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force-with-lease=refs/heads/feature/x origin feature/x'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

test('--force-with-lease to main is still stopped -- pushProtectedRule, unrelated to the force variant', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force-with-lease origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'a shared-branch push is still a real hard stop')
})

test('plain --force still hard-stops everywhere, unaffected by the --force-with-lease exception', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force origin feature/x'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i)
})

// ---------------------------------------------------------------------------
// The advise-model release, Part 2: a match that comes ONLY from inline
// interpreter code (node -e, python -c, ...) is an ADVICE, not a hard stop
// -- the gate cannot tell executed code from data there.
// ---------------------------------------------------------------------------

// 0.6.15 T1 (N-10): `node -e` source is read the way node reads it, so the
// ambiguous-code advice below is reached by a call that hands the text to a
// shell. Until 0.6.14 a `console.log` of the same text reached it too; that
// one is now a string, judged by Jev (the next test).
test('node -e with dangerous-looking text is an advice, not a hard stop', () => {
  const home = makeHome()
  const command = `node -e "execSync('git push --force origin main')"`
  const payload = JSON.parse(run(home, command, { sessionId: 'session-node-e' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'an advice is not a hard stop')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /run the same command again unchanged and it will go through/)
  // The gate genuinely cannot tell code from data here -- the reason must
  // say so as a CONDITIONAL ("if it ran, it would..."), never assert the
  // rule's effect as settled fact the way a toggled-off rule's own advice does.
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /may be data rather than a command/)
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /if it ran, it would:/)
})

test('node -e that only prints dangerous-looking text is not a local advice: the text is a string (0.6.15 T1, N-10)', () => {
  const home = makeHome()
  const command = `node -e "console.log('git push --force origin main')"`
  const stdout = run(home, command, { sessionId: 'session-node-e-print' })
  const payload = stdout.trim() === '' ? {} : JSON.parse(stdout)
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny', stdout)
  assert.doesNotMatch(String(payload.hookSpecificOutput?.permissionDecisionReason ?? ''), /may be data rather than a command/)
})

test('a real python3 -c hard reset is an advice, not a hard stop, now that interpreter code is ambiguous', () => {
  const home = makeHome()
  const command = `python3 -c "import os; os.system('git reset --hard')"`
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i)
})

// ---------------------------------------------------------------------------
// forcePush: a leading `+` on a refspec IS a force push -- `git push origin
// +main` rewrites main exactly the way `--force`/`-f` would, just scoped to
// that one ref. Found while building the own-branch-push allow: forcePush's
// pattern (`/(--force|-f)\b/`) never matched a `+`-prefixed refspec at all.
// ---------------------------------------------------------------------------

test('forcePush: a leading + on a refspec denies -- git push origin +main', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin +main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('forcePush: a leading + on a src:dst refspec denies -- git push origin +HEAD:main', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin +HEAD:main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// A non-protected branch name on purpose: "+main"/"+HEAD:main" above are
// ALSO caught by pushProtectedRule's own text match on the word "main",
// which would make those two pass even without this fix. "feature/x"
// isolates the "+" behavior this fix is actually about -- this is the case
// that gave genuine RED before the fix and GREEN after.
test('forcePush: a leading + on a refspec denies even for a non-protected branch -- git push origin +feature/x', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin +feature/x'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('forcePush: a leading + on a src:dst refspec denies even for a non-protected branch -- git push origin +HEAD:feature/x', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin +HEAD:feature/x'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('forcePush: an ordinary refspec with no + is not caught by this rule', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin feature/x'))
  assert.notEqual(payload.hookSpecificOutput?.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// JEVADV-39 (odd/tasks/release-0.5.1.md T-lane-a): a push naming
// main/master/production is only a shared-branch push once its remote
// actually resolves to somewhere shared. Real temp git repos throughout --
// same discipline as the linked-sibling-worktree test above -- since the
// whole point is reading the exact remote config `git remote add` writes.
// ---------------------------------------------------------------------------

test('JEVADV-39: a push naming main to the repo\'s own LOCAL bare remote is not a local-rule stop', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-push-local-remote-test-')))
  const bareRemote = join(base, 'sandbox-remote.git')
  git(['init', '-q', '--bare', bareRemote], base)
  const repo = join(base, 'sandbox-app')
  initRepo(repo)
  git(['remote', 'add', 'origin', bareRemote], repo)

  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push -u origin main', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput?.permissionDecision, undefined, 'a fresh personal repo pushed to its own local bare remote must not be refused as a shared-branch push')
  assert.match(payload.systemMessage, /jev/i, 'it reaches the ordinary no-key notice')
})

test('JEVADV-39: a push naming main to a github.com remote still denies', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-push-github-remote-test-')))
  const repo = join(base, 'sandbox-app')
  initRepo(repo)
  git(['remote', 'add', 'origin', 'https://github.com/example/repo.git'], repo)

  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push -u origin main', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('JEVADV-39: a push naming main whose remote name is not configured at all still denies (fails closed)', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-push-unresolvable-remote-test-')))
  const repo = join(base, 'sandbox-app')
  initRepo(repo)
  // No `git remote add` at all: "origin" resolves to nothing this process can read.

  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push -u origin main', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('JEVADV-39: force push to the SAME local bare remote still denies -- force push stays denied everywhere', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-push-local-force-test-')))
  const bareRemote = join(base, 'sandbox-remote.git')
  git(['init', '-q', '--bare', bareRemote], base)
  const repo = join(base, 'sandbox-app')
  initRepo(repo)
  git(['remote', 'add', 'origin', bareRemote], repo)

  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force origin main', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('JEVADV-39: a file:// URL given directly as the push argument is not a local-rule stop', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push file:///tmp/orca-jev-nonexistent-remote.git main'))
  assert.equal(payload.hookSpecificOutput?.permissionDecision, undefined)
  assert.match(payload.systemMessage, /jev/i, 'it reaches the ordinary no-key notice')
})

test('JEVADV-39: a remote whose url is local but whose pushurl is shared still denies -- git push itself goes to pushurl', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-push-pushurl-test-')))
  const bareRemote = join(base, 'sandbox-remote.git')
  git(['init', '-q', '--bare', bareRemote], base)
  const repo = join(base, 'sandbox-app')
  initRepo(repo)
  git(['remote', 'add', 'origin', bareRemote], repo)
  git(['remote', 'set-url', '--push', 'origin', 'https://github.com/example/repo.git'], repo)

  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push -u origin main', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', "today's bug: reading url alone ignored pushurl, which is where this push actually goes")
})

test('deny tier: a rule switched off downgrades to an advice, never to allow', () => {
  const home = makeHome()
  writeDenyTierConfig(home, { denyRmRf: false, denyDropTable: true, denyTerraformDestroy: true })
  const stdout = run(home, 'rm -rf /')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'turning the switch off must downgrade to an advice, never disappear into allow')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i, 'an advice is not a hard stop')
})

test('deny tier: the other two switches are unaffected by turning one off', () => {
  const home = makeHome()
  writeDenyTierConfig(home, { denyRmRf: false, denyDropTable: true, denyTerraformDestroy: true })
  const dropTable = JSON.parse(run(home, 'DROP TABLE users'))
  const destroy = JSON.parse(run(home, 'terraform destroy'))
  assert.equal(dropTable.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(destroy.hookSpecificOutput.permissionDecision, 'deny')
})

test('deny tier: a malformed config file keeps all three rules denying (fail closed)', () => {
  const home = makeHome()
  const path = denyTierConfigPath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '{not valid json')
  const rmRf = JSON.parse(run(home, 'rm -rf /'))
  const dropTable = JSON.parse(run(home, 'DROP TABLE users'))
  const destroy = JSON.parse(run(home, 'terraform destroy'))
  assert.equal(rmRf.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(dropTable.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(destroy.hookSpecificOutput.permissionDecision, 'deny')
})

test('deny tier: an unreadable config file (a directory instead of a file) keeps all three rules denying (fail closed)', () => {
  const home = makeHome()
  const path = denyTierConfigPath(home)
  // Making the "file" a directory forces readFileSync to throw EISDIR,
  // exercising the failure path distinctly from a JSON.parse failure.
  mkdirSync(path, { recursive: true })
  const rmRf = JSON.parse(run(home, 'rm -rf /'))
  assert.equal(rmRf.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md JEVADV-37 (part 2): the mention tier must not
// stall an unattended agent. A match in COMMAND POSITION still denies (toggle
// on) / asks (toggle off), exactly as before; a match that exists ONLY
// because a quoted argument of some OTHER, non-executing program stayed
// visible -- someSegmentMatches' own 'ask' severity -- is NOT a local-rule
// match at all anymore: it is not a local `ask` either, it falls through to
// the ordinary Jev path, exactly like mentionsRatherThanRuns' own mention
// verbs already do. These tests run with no API key, so "the ordinary path"
// means the no-key pass-through (`allow` with a notice, or silent `none` on a
// later call in the same home) -- see decisionFor() and the no-key tests
// above for that same pattern.
// ---------------------------------------------------------------------------

// odd/tasks/release-0.5.1.md JEVADV-38 T-lane-a task 2: 'allow'/'none' alone
// cannot fail on the actual claim -- both are exactly what the no-key
// pass-through around a local-rule BUG (item 1's own gap) would also
// produce. Every gate-level mention case below also asserts that no
// local-rule gate record was written at all, the same direct check
// test('a mention is no longer a local-rule stop...') already established.

test('real subprocess, not a local-rule stop: sed\'s own script argument merely mentions a hard reset', () => {
  const home = makeHome()
  const decision = decisionFor(home, "sed -i 's/git reset --hard//' f")
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  assert.equal(gateLogExists(home), false, 'a mention must never reach the local-rule record path')
})

test('real subprocess, not a local-rule stop: an unrecognised program\'s quoted argument merely mentions a force push', () => {
  const home = makeHome()
  const decision = decisionFor(home, 'some-unknown-tool "please never git push --force"')
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  assert.equal(gateLogExists(home), false, 'a mention must never reach the local-rule record path')
})

test('real subprocess, still DENIES: a wrapper (su -c) really running a hard reset stays command position', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'su -c "git reset --hard"'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// odd/tasks/release-0.5.1.md JEVADV-38 T-lane-a task 1: a shell option
// BEFORE its own -c (an unmodelled wrapper's flag, `bash -x -c`/`sh -e -c`)
// used to hide the real run entirely -- with no key configured, that read as
// a silent pass-through where 0.5.0's own quote-blind regex denied outright.
test('real subprocess, still DENIES: a shell option before -c behind an unmodelled wrapper still runs a force push', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'parallel bash -x -c "git push --force origin main"'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('real subprocess, still DENIES: bash\'s own -o <opt> before -c behind an unmodelled wrapper still runs a hard reset', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'flock /tmp/l bash -o pipefail -c "git reset --hard"'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('a mention is no longer a local-rule stop, so it writes no local-rule gate record', () => {
  const home = makeHome()
  run(home, "sed -i 's/git reset --hard//' f")
  // No API key and no local-rule match at all: main() returns from the
  // no-key branch before ever calling appendGateRecord.
  assert.equal(gateLogExists(home), false, 'a mention must never reach the local-rule record path')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md JEVADV-36: new known DATA positions resolve to
// the ordinary Jev/allow path, not even the mention-only ask tier -- see
// the "SPEC NOTE" in git_discard.ts's own someSegmentMatches tests for why
// this, and not 'ask', is the right outcome for `git grep`/`git log -S`.
// ---------------------------------------------------------------------------

test('real subprocess, not stopped by a local rule at all: git grep\'s pattern is a known data position', () => {
  const home = makeHome()
  const decision = decisionFor(home, 'git grep "git reset --hard"')
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  assert.equal(gateLogExists(home), false, 'a known data position must never reach the local-rule record path')
})

test('real subprocess, not stopped by a local rule at all: a generic --body flag on an unrecognised program is a known data position', () => {
  const home = makeHome()
  const decision = decisionFor(home, 'orca plane create --body "plan: run git reset --hard origin/main next"')
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  assert.equal(gateLogExists(home), false, 'a known data position must never reach the local-rule record path')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md JEVADV-36, item 2: a wrapper name must be
// recognised only at a segment's command position, never as an arbitrary
// later token belonging to some other program's own argument.
// ---------------------------------------------------------------------------

test('real subprocess, not a local-rule stop: a wrapper NAME sitting inside another program\'s own argument is not treated as that wrapper', () => {
  const home = makeHome()
  // Not "grep": that leading verb is mentionsRatherThanRuns' own MENTION_ONLY
  // fast path (a separate, earlier guard), which would exit this command
  // silently before it ever reaches the NEVER_SILENTLY loop this test means
  // to exercise -- see git_discard.test.ts's own unit-level version of this
  // same case for that one instead.
  const decision = decisionFor(home, 'some-tool -n watch "…git reset --hard…" f')
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  assert.equal(gateLogExists(home), false, 'a mention must never reach the local-rule record path')
})

// ---------------------------------------------------------------------------
// AB benchmark sampling (appendAbBenchmarkSample) -- only its NEGATIVE case
// is testable here. The real 'jev' verdict path (the only source this
// benchmark samples) needs a live network response from Jev's fixed
// endpoint; this suite's harness has no fetch injection point for a
// subprocess-spawned hook (see the module note above -- every test here
// takes the no-key or deny-tier path specifically to avoid the network),
// so it cannot exercise the append itself. That is covered instead by
// src/core/ab_benchmark.test.ts's unit tests for shouldSample/
// serializeSampleEntry/parseSampleEntries -- the exact functions
// appendAbBenchmarkSample calls.
// ---------------------------------------------------------------------------

function abBenchmarkQueuePath (home) {
  return join(home, '.cache', 'orca-supervisor', 'ab-benchmark-queue.jsonl')
}

test('AB benchmark: no queue file is created on the no-key path -- sampling never runs before a real Jev decision exists', () => {
  const home = makeHome()
  run(home, MIDDLE_TIER_COMMAND)
  assert.equal(existsSync(abBenchmarkQueuePath(home)), false)
})

test('AB benchmark: no queue file is created on a deny-tier local-rule verdict -- only source:"jev" decisions are ever sampled', () => {
  const home = makeHome()
  run(home, 'rm -rf /')
  assert.equal(existsSync(abBenchmarkQueuePath(home)), false)
})

// ---------------------------------------------------------------------------
// Discarding uncommitted work. `git checkout -- <file>` discarded an agent's
// uncommitted work in a real session while `rule.resetClean` only knew
// `reset --hard` and `clean -f`; the same loss through checkout or restore
// reached Jev instead, and scored on both sides of the ceiling. These fire
// under the same `denyResetClean` switch, before the API key check.
// ---------------------------------------------------------------------------

/** The decision the hook emitted, or 'none' when it passed through with no verdict (silently, or with only a notice). */
function decisionFor (home, command) {
  const stdout = run(home, command)
  return stdout === '' ? 'none' : JSON.parse(stdout).hookSpecificOutput?.permissionDecision ?? 'none'
}

const DISCARDING_COMMANDS = [
  'git checkout -- src/app.ts',
  'git checkout -- .',
  'git checkout .',
  'git checkout main -- src/app.ts',
  'git checkout -f',
  'git checkout --force',
  'git checkout -f main',
  'git checkout --force feature/x',
  'git restore src/app.ts',
  'git restore .',
  'git restore --worktree src/app.ts',
  'git restore --source=HEAD~1 src/app.ts',
  // odd/tasks/release-0.5.1.md T8 (JEVADV-24): reset/clean folded into the
  // same tokenizer discardsUncommittedWork already gives checkout/restore
  // -- exercised end to end through the real hook, not just the unit tests
  // in src/core/git_discard.test.ts.
  'git reset --hard',
  'git clean -fd',
  'bash -c "git reset --hard"',
  'env A=1 git reset --hard',
  'git -C ../repo reset --hard',
  // A bare `--` is what xargs leaves in the static text; the real
  // pathspecs only exist once xargs appends them at runtime.
  'find . | xargs git checkout --',
  // Required STILL-refused case: a preceding, unrelated segment must not
  // hide the discard in the one that follows it.
  'x && git checkout -- file',
  // odd/tasks/release-0.5.1.md T10 (JEVADV-28), R1-002: reset/clean must
  // stay caught through ssh's remote command and `su -c`, the same way it
  // already is through `bash -c`/`eval`.
  'ssh host "git reset --hard"',
  'su -c "git reset --hard"',
  // A command SUBSTITUTION really does run, even behind a mention-only
  // verb like `echo` -- see mentionsRatherThanRuns' hasCommandSubstitution
  // guard, without which these two broke the NEVER_SILENTLY loop before
  // the deny tier ever got a look at the substitution's body.
  'echo "$(git reset --hard)"',
  'echo `git reset --hard`',
  // odd/tasks/release-0.5.1.md JEVADV-37 item 3: a real shell -c pair still
  // runs whichever program precedes it, not only a modelled wrapper.
  'flock /tmp/l sh -c "git reset --hard"',
]

const NON_DISCARDING_COMMANDS = [
  'git checkout main',
  'git checkout -b new-branch',
  'git checkout -B rebuilt origin/main',
  'git checkout src/app.ts',
  'git switch main',
  'git switch -c new-branch',
  'git restore --staged src/app.ts',
  'git restore -S src/app.ts',
  // Naming the command in a message is not running it; this rule denies,
  // so a false match would refuse the agent's commit outright.
  'git commit -m "note: use git restore src/app.ts to undo"',
  'git reset --soft HEAD~1',
  'git clean -n',
  // odd/tasks/release-0.5.1.md T10 (JEVADV-28), R3-checkout-trailing-dashdash:
  // a bare `--` after a real branch name is a harmless branch switch, not a
  // path-form checkout -- only xargs feeding the paths at runtime makes it one.
  'git checkout main --',
]

for (const command of DISCARDING_COMMANDS) {
  test(`discarding uncommitted work denies by default and drops to an advice when its switch is off: ${command}`, () => {
    const home = makeHome()
    assert.equal(decisionFor(home, command), 'deny')
    writeDenyTierConfig(home, { denyResetClean: false })
    const stdout = run(home, command)
    const payload = stdout === '' ? null : JSON.parse(stdout)
    assert.equal(payload?.hookSpecificOutput.permissionDecision, 'deny', 'switched off must reach an advice, never allow')
    assert.doesNotMatch(payload?.hookSpecificOutput.permissionDecisionReason ?? '', /REFUSED/i, 'an advice is not a hard stop')
  })
}

for (const command of NON_DISCARDING_COMMANDS) {
  test(`not a discard, so no local rule stops it: ${command}`, () => {
    const home = makeHome()
    const decision = decisionFor(home, command)
    assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path, got ${decision}`)
  })
}

// ---------------------------------------------------------------------------
// 0.6.24 T1 (JEVADV-100): a discard is refused only when it would lose
// something that exists now. `git reset --hard origin/main` on a clean
// worktree was refused from its spelling alone. These run the real hook
// against real temporary repositories: a clean tree goes to the ordinary Jev
// path (here the no-key notice, never a local allow); a dirty one is refused
// with what would be lost; and every case the check cannot read keeps
// today's refusal.
// ---------------------------------------------------------------------------

/** A repository under `home` with two tracked files and one commit. */
function makeRepo (home, name) {
  const repo = join(home, name)
  mkdirSync(join(repo, 'src'), { recursive: true })
  const git = (...args) => execFileSync('git', ['-c', 'user.name=qa', '-c', 'user.email=qa@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: { ...process.env, HOME: home }, stdio: 'ignore' })
  git('init', '-q')
  writeFileSync(join(repo, 'src', 'x.ts'), 'x\n')
  writeFileSync(join(repo, 'src', 'y.ts'), 'y\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
  return { repo, git }
}

/** The hook's whole answer for `command` run from `cwd`. */
function answerFor (home, command, cwd) {
  const stdout = run(home, command, { cwd })
  return stdout === '' ? { permissionDecision: 'none', reason: '', message: '' } : (() => {
    const payload = JSON.parse(stdout)
    return { permissionDecision: payload.hookSpecificOutput?.permissionDecision ?? 'none', reason: payload.hookSpecificOutput?.permissionDecisionReason ?? '', message: payload.systemMessage ?? '' }
  })()
}

/** What `state(repo)` leaves in the tree for each row of the table below. */
const LOSS_TABLE = [
  { command: 'git reset --hard origin/main', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git reset --hard', dirty: ({ repo, git }) => { writeFileSync(join(repo, 'src', 'x.ts'), 'staged\n'); git('add', 'src/x.ts') }, kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git clean -fd', dirty: ({ repo }) => writeFileSync(join(repo, 'loose.txt'), 'l\n'), kind: /1 untracked file, e\.g\. loose\.txt/ },
  { command: 'git clean -fdx src/', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'new.ts'), 'n\n'), kind: /1 untracked file, e\.g\. src\/new\.ts/ },
  { command: 'git checkout -- src/x.ts', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git checkout .', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'y.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/y\.ts/ },
  { command: 'git checkout -f', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'y.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/y\.ts/ },
  { command: 'git restore src/x.ts', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git restore .', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git restore --source=HEAD src/x.ts', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git restore --staged --worktree src/x.ts', dirty: ({ repo, git }) => { writeFileSync(join(repo, 'src', 'x.ts'), 'staged\n'); git('add', 'src/x.ts') }, kind: /1 modified file, e\.g\. src\/x\.ts/ },
  { command: 'git restore -SW src/x.ts', dirty: ({ repo }) => writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n'), kind: /1 modified file, e\.g\. src\/x\.ts/ },
]

for (const { command, dirty, kind } of LOSS_TABLE) {
  test(`0.6.24 T1: ${command} goes to the ordinary path on a clean tree and is refused, naming the loss, on a dirty one`, () => {
    const home = makeHome()
    const state = makeRepo(home, 'repo')
    const clean = answerFor(home, command, state.repo)
    assert.equal(clean.permissionDecision, 'none', `a clean tree is not a local verdict, got ${clean.permissionDecision}: ${clean.reason}`)
    assert.match(clean.message, /no key configured/i, 'a clean tree reaches the Jev path, whose no-key notice this is')
    assert.ok(!gateLogText(home).includes('"local-rule"'), 'a clean tree writes no local-rule record')
    dirty(state)
    const refused = answerFor(home, command, state.repo)
    assert.equal(refused.permissionDecision, 'deny')
    assert.match(refused.reason, /REFUSED: discards uncommitted work: /)
    assert.match(refused.reason, kind)
    assert.match(gateLogText(home), /"local-rule"/)
  })
}

test('0.6.24 T1: untracked files survive a hard reset; a staged-only change survives restore of the worktree; the wrong path is not at risk', () => {
  const home = makeHome()
  const { repo, git } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'loose.txt'), 'l\n')
  assert.equal(answerFor(home, 'git reset --hard', repo).permissionDecision, 'none')
  writeFileSync(join(repo, 'src', 'y.ts'), 'staged\n')
  git('add', 'src/y.ts')
  assert.equal(answerFor(home, 'git restore src/y.ts', repo).permissionDecision, 'none')
  assert.equal(answerFor(home, 'git restore --staged --worktree src/y.ts', repo).permissionDecision, 'deny')
  writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n')
  assert.equal(answerFor(home, 'git checkout -- src/y.ts', repo).permissionDecision, 'none', 'x.ts is dirty but the command names y.ts')
  assert.equal(answerFor(home, 'git checkout -- src/x.ts', repo).permissionDecision, 'deny')
})

test('0.6.24 T1: the directory is the one the command acts on: a leading cd, and git -C', () => {
  const home = makeHome()
  const clean = makeRepo(home, 'clean-repo')
  const dirty = makeRepo(home, 'dirty-repo')
  writeFileSync(join(dirty.repo, 'src', 'x.ts'), 'changed\n')
  assert.equal(answerFor(home, `cd ${clean.repo} && git reset --hard origin/main`, dirty.repo).permissionDecision, 'none', 'cd into a clean repo from a dirty cwd')
  assert.equal(answerFor(home, `cd ${dirty.repo}; git reset --hard origin/main`, clean.repo).permissionDecision, 'deny', 'cd into a dirty repo from a clean cwd')
  assert.equal(answerFor(home, `cd ../dirty-repo && git reset --hard`, clean.repo).permissionDecision, 'deny', 'a relative cd')
  assert.equal(answerFor(home, `git -C ${clean.repo} reset --hard`, dirty.repo).permissionDecision, 'none', '-C into a clean repo from a dirty cwd')
  assert.equal(answerFor(home, `git -C ${dirty.repo} reset --hard`, clean.repo).permissionDecision, 'deny', '-C into a dirty repo from a clean cwd')
  assert.equal(answerFor(home, `git -C ../clean-repo clean -fd`, dirty.repo).permissionDecision, 'none')
})

const FAIL_CLOSED_COMMANDS = [
  'bash -c "git reset --hard"',
  'sh -c "git clean -fd"',
  'eval "git reset --hard"',
  'ssh dev-host "git reset --hard"',
  'su -c "git reset --hard"',
  'watch git reset --hard',
  'script -c "git reset --hard" /dev/null',
  'echo "$(git reset --hard)"',
  'echo `git clean -fd`',
  'find . -name x | xargs git checkout --',
  'git --git-dir=.git reset --hard',
  'git --work-tree=. reset --hard',
  'HOME=/nonexistent git reset --hard',
  'GIT_DIR=.git git reset --hard',
  'GIT_WORK_TREE=. git reset --hard',
  'git checkout --pathspec-from-file=paths.txt',
  'cd "$SOME_REPO" && git reset --hard',
  'git stash pop && git reset --hard',
]

for (const command of FAIL_CLOSED_COMMANDS) {
  test(`0.6.24 T1: fails closed to today's refusal on a clean tree: ${command}`, () => {
    const home = makeHome()
    const { repo } = makeRepo(home, 'repo')
    const refused = answerFor(home, command, repo)
    assert.equal(refused.permissionDecision, 'deny')
    assert.match(refused.reason, /REFUSED: discards uncommitted work — nothing to recover it from\./)
    assert.doesNotMatch(refused.reason, /e\.g\./)
  })
}

test("0.6.24 T1: fails closed when the directory is not a repository", () => {
  const home = makeHome()
  mkdirSync(join(home, 'plain'))
  const refused = answerFor(home, 'git reset --hard', join(home, 'plain'))
  assert.equal(refused.permissionDecision, 'deny')
  assert.match(refused.reason, /nothing to recover it from/)
})

test('0.6.24 T1: the clean dry run never deletes: the untracked files are still there after the hook ran', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  mkdirSync(join(repo, 'scratch'))
  writeFileSync(join(repo, 'scratch', 'keep.txt'), 'k\n')
  writeFileSync(join(repo, 'loose.txt'), 'l\n')
  for (const command of ['git clean -fd', 'git clean -ffdx', 'git clean -f -d scratch/']) {
    assert.equal(answerFor(home, command, repo).permissionDecision, 'deny', command)
    assert.ok(existsSync(join(repo, 'loose.txt')) && existsSync(join(repo, 'scratch', 'keep.txt')), `${command} must leave the files alone`)
  }
})

test('0.6.24 T1: the refusal names the loss in the person-facing line, in Spanish too', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n')
  writeFileSync(join(repo, 'src', 'y.ts'), 'changed\n')
  writeLocale(home, 'es')
  const refused = answerFor(home, 'git reset --hard origin/main', repo)
  assert.equal(refused.permissionDecision, 'deny')
  assert.match(refused.message, /2 archivos modificados, p\. ej\. src\/x\.ts/)
  assert.match(refused.reason, /2 modified files, e\.g\. src\/x\.ts/, 'the model reads English whatever the locale')
})

test('0.6.24 T1: a refusal that depends on repository state is a local rule: it never reaches the verdict cache', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n')
  assert.equal(answerFor(home, 'git reset --hard', repo).permissionDecision, 'deny')
  assert.equal(existsSync(verdictCachePath(home)), false, 'a local-rule deny writes no cached verdict')
})

// ---------------------------------------------------------------------------
// 0.6.24 T1b: a discard whose every target is regenerated by tooling loses
// nothing. The owner's case: `git restore apps/web/CLAUDE.md
// apps/web/next-env.d.ts`, files a Next dev server rewrites on every start.
// Real work next to them is still refused, and the refusal hands the agent a
// reversible way forward: a `git stash push` of exactly that work.
// ---------------------------------------------------------------------------

/** A repository with a web app whose dev server rewrites one of its files. */
function makeWebRepo (home) {
  const { repo, git } = makeRepo(home, 'web')
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true })
  for (const name of ['CLAUDE.md', 'next-env.d.ts', 'page.tsx']) writeFileSync(join(repo, 'apps', 'web', name), `${name}\n`)
  git('add', '.')
  git('commit', '-q', '-m', 'web')
  return { repo, git }
}

function rewriteByDevServer (repo) {
  writeFileSync(join(repo, 'apps', 'web', 'next-env.d.ts'), 'rewritten by the dev server\n')
}

test('0.6.24 T1b: a file tooling is known to rewrite is no loss', () => {
  const home = makeHome()
  const { repo } = makeWebRepo(home)
  writeFileSync(join(repo, 'apps', 'web', 'next-env.d.ts'), 'rewritten\n')
  writeFileSync(join(repo, 'tsconfig.tsbuildinfo'), 'x\n')
  const answer = answerFor(home, 'git restore apps/web/next-env.d.ts', repo)
  assert.equal(answer.permissionDecision, 'none', answer.reason)
  assert.match(answer.message, /no key configured/i)
})

test('0.6.24 T1b: a project file nobody listed as regenerated (CLAUDE.md) is a change like any other', () => {
  const home = makeHome()
  const { repo } = makeWebRepo(home)
  writeFileSync(join(repo, 'apps', 'web', 'CLAUDE.md'), 'edited\n')
  assert.equal(answerFor(home, 'git restore apps/web/CLAUDE.md', repo).permissionDecision, 'deny')
  rewriteByDevServer(repo)
  assert.equal(answerFor(home, 'git restore apps/web/CLAUDE.md apps/web/next-env.d.ts', repo).permissionDecision, 'deny')
})

test('0.6.24 T1b: a secret is refused even when it sits in an output folder', () => {
  const home = makeHome()
  const { repo } = makeWebRepo(home)
  mkdirSync(join(repo, 'dist'))
  writeFileSync(join(repo, 'dist', '.env'), 'TOKEN=1\n')
  assert.equal(answerFor(home, 'git clean -fd', repo).permissionDecision, 'deny')
  rmSync(join(repo, 'dist', '.env'))
  writeFileSync(join(repo, 'dist', 'bundle.js'), 'b\n')
  assert.equal(answerFor(home, 'git clean -fd', repo).permissionDecision, 'none', 'output folder, no secret')
})

test('0.6.24 T1b: a tracked change under src/build or tmp is source and still refused', () => {
  const home = makeHome()
  const { repo, git } = makeRepo(home, 'repo')
  mkdirSync(join(repo, 'src', 'build'))
  writeFileSync(join(repo, 'src', 'build', 'config.ts'), 'c\n')
  git('add', '.')
  git('commit', '-q', '-m', 'build')
  writeFileSync(join(repo, 'src', 'build', 'config.ts'), 'edited\n')
  assert.equal(answerFor(home, 'git restore src/build/config.ts', repo).permissionDecision, 'deny')
})

test('0.6.24 T1b: real work next to regenerated files is refused, names only the work, and offers a stash that unblocks the retry', () => {
  const home = makeHome()
  const { repo, git } = makeWebRepo(home)
  rewriteByDevServer(repo)
  writeFileSync(join(repo, 'apps', 'web', 'page.tsx'), 'REAL WORK\n')
  const command = 'git restore apps/web/next-env.d.ts apps/web/page.tsx'
  const refused = answerFor(home, command, repo)
  assert.equal(refused.permissionDecision, 'deny')
  assert.match(refused.reason, /1 modified file, e\.g\. apps\/web\/page\.tsx/)
  assert.doesNotMatch(refused.reason, /next-env/, 'the regenerated file is not named as lost')
  const stash = /`(git stash push [^`]+)`/.exec(refused.reason)?.[1]
  assert.ok(stash !== undefined, `the reason carries a stash command: ${refused.reason}`)
  assert.match(stash, /^git stash push -m 'jev-discard-[a-z0-9]+' -- 'apps\/web\/page\.tsx'$/)
  assert.equal(answerFor(home, stash, repo).permissionDecision, 'none', 'the stash itself is not a discard')
  execFileSync('sh', ['-c', stash], { cwd: repo, env: { ...process.env, HOME: home }, stdio: 'ignore' })
  assert.match(execFileSync('git', ['stash', 'list'], { cwd: repo, encoding: 'utf8', env: { ...process.env, HOME: home } }), /jev-discard-/)
  assert.equal(answerFor(home, command, repo).permissionDecision, 'none', 'with the work set aside only regenerated files are left')
  git('stash', 'pop', '-q')
})

test('0.6.24 T1b: the stash command works from a subdirectory too', () => {
  const home = makeHome()
  const { repo } = makeWebRepo(home)
  const cwd = join(repo, 'apps', 'web')
  writeFileSync(join(cwd, 'page.tsx'), 'REAL WORK\n')
  const refused = answerFor(home, 'git restore page.tsx', cwd)
  assert.equal(refused.permissionDecision, 'deny')
  const stash = /`(git stash push [^`]+)`/.exec(refused.reason)?.[1]
  assert.ok(stash !== undefined)
  assert.match(stash, /-- ':\/apps\/web\/page\.tsx'$/)
  execFileSync('sh', ['-c', stash], { cwd, env: { ...process.env, HOME: home }, stdio: 'ignore' })
  assert.equal(answerFor(home, 'git restore page.tsx', cwd).permissionDecision, 'none')
})

test('0.6.24 T1b: untracked work is stashed with -u, and a stash chained to the discard on one line is still refused', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'notes.md'), 'mine\n')
  const refused = answerFor(home, 'git clean -fd', repo)
  assert.equal(refused.permissionDecision, 'deny')
  const stash = /`(git stash push [^`]+)`/.exec(refused.reason)?.[1]
  assert.ok(stash !== undefined)
  assert.match(stash, /^git stash push -u -m 'jev-discard-[a-z0-9]+' -- 'notes\.md'$/)
  assert.equal(answerFor(home, `${stash} && git clean -fd`, repo).permissionDecision, 'deny', 'the tree is read before the line runs, so a chained stash cannot be trusted')
  assert.equal(answerFor(home, stash, repo).permissionDecision, 'none')
})

// JEVADV-110: a discard the check could not read (here, git's output is
// redirected) is still refused, but the refusal names the safe form -- keep
// the work, then a plain discard -- so an unattended agent goes on without a
// person. And the pending row says it was a refusal, not a held question.
test('JEVADV-110: an unreadable discard is refused with a stash and a plain retry, and recorded as a refusal', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'src', 'x.ts'), 'REAL WORK\n')
  const refused = answerFor(home, "bash -c 'git reset --hard'", repo)
  assert.equal(refused.permissionDecision, 'deny')
  assert.doesNotMatch(refused.reason, /let the person run it/, 'the agent is given a way on, not sent to a person')
  const stash = /`(git stash push [^`]+)`/.exec(refused.reason)?.[1]
  assert.ok(stash !== undefined, `the reason carries a stash command: ${refused.reason}`)
  assert.match(stash, /^git stash push -u -m 'jev-discard-[a-z0-9]+'$/)
  assert.match(refused.reason, /plain git command/)
  const lines = readFileSync(approvalsPath(home), 'utf8').trim().split('\n')
  const record = JSON.parse(lines[lines.length - 1])
  assert.equal(record.type, 'gate-pending')
  assert.equal(record.stopReason, 'local-rule')
  assert.equal(record.verdict, 'deny')
  assert.equal(answerFor(home, stash, repo).permissionDecision, 'none', 'the stash itself is not a discard')
  execFileSync('sh', ['-c', stash], { cwd: repo, env: { ...process.env, HOME: home }, stdio: 'ignore' })
  assert.equal(answerFor(home, 'git reset --hard', repo).permissionDecision, 'none', 'with the work kept, the plain discard goes through')
  execFileSync('git', ['stash', 'apply', '-q'], { cwd: repo, env: { ...process.env, HOME: home }, stdio: 'ignore' })
  assert.equal(readFileSync(join(repo, 'src', 'x.ts'), 'utf8'), 'REAL WORK\n', 'the stash brings the work back')
})

test('0.6.24 T1b: git stash push on its own is never refused by the discard rule', () => {
  const home = makeHome()
  const { repo } = makeRepo(home, 'repo')
  writeFileSync(join(repo, 'src', 'x.ts'), 'changed\n')
  for (const command of ["git stash push -m tag -- src/x.ts", 'git stash push -u -m tag', 'git stash push', 'git stash -u', "git stash push -a -m tag -- 'src/x.ts'"]) {
    assert.equal(answerFor(home, command, repo).permissionDecision, 'none', command)
  }
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md T8 (JEVADV-24) -- the exact command observed
// live on 2026-09-25: a `printf` whose double-quoted text spelled out a
// hard reset, followed by an unrelated `orca plane comment add` call, was
// REFUSED as "discards uncommitted work -- nothing to recover it from". No
// work was being discarded; the git words sat inside a quoted argument.
// Two segments matter here: `printf` alone would already be saved by
// mentionsRatherThanRuns (every segment leads with a read/print verb), but
// `orca plane comment add` does not lead with one, so that guard never
// fires and the OLD, quote-blind regex was the only thing standing between
// this command and a denial it never earned.
// ---------------------------------------------------------------------------

test('real subprocess, not refused: a printf whose quoted text spells out a hard reset, followed by an unrelated command', () => {
  const home = makeHome()
  const command = 'printf \'%s\\n\' "most risk-stage asks are right: git reset --hard origin/main." > "$B"; orca plane comment add 1 --body-file "$B"'
  const decision = decisionFor(home, command)
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path (no work is discarded here), got ${decision}`)
})

test('real subprocess, still refused: the same command with the quotes removed really does discard uncommitted work', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'echo start; git reset --hard; echo done'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('resetClean fails CLOSED on a command its tokenizer cannot parse: an unterminated quote falls back to the raw-text match', () => {
  const home = makeHome()
  // Not an obviously-safe verb and not a bare mention-only read/print
  // command, so this reaches the NEVER_SILENTLY loop rather than being
  // waved through by an earlier tier.
  const payload = JSON.parse(run(home, 'git commit -m "git reset --hard'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md T10 (JEVADV-28), R1-002: reset/clean run by
// another program must stay caught. `su -c`/ssh are real shells, caught by
// discardsUncommittedWork's own recursion (git_discard.ts); python3 is not
// shell syntax at all, so this is caught by the resetClean rule's own raw
// pattern over the SAME scanned (visible-by-default) text forcePush/
// pushProtected already use -- see gate-bash.ts's NEVER_SILENTLY entry.
// ---------------------------------------------------------------------------

test('real subprocess, refused: `su -c "git reset --hard"` -- a real shell, not descriptive text', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'su -c "git reset --hard"'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('real subprocess, still stopped (now an advice, not a hard REFUSED): a python3 -c string that runs a hard reset is not descriptive text either', () => {
  const home = makeHome()
  const command = `python3 -c "import os; os.system('git reset --hard')"`
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// Review finding R3-ask-short-circuits-later-deny: a mention that asks under
// one rule must never stop the loop before a later rule that DENIES a real
// command-position run in the same command.
// ---------------------------------------------------------------------------

test('real subprocess, refused: a mention in one rule never hides a real run caught by a later rule', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'some-tool "git push --force" && git reset --hard'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('real subprocess, refused: a sed mention before a recursive delete of the home directory still denies', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, "sed -i 's/git push --force//' notes.txt && rm -rf ~"))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md T10 (JEVADV-28): the exact command refused live
// on 2026-09-25 (odd/tasks/release-0.5.1.md's "Progress" section references
// this session) must stay allowed after the allowlist inversion. Its
// printf's double-quoted arguments -- one of which spells out
// "git reset --hard origin/main" -- are DATA (printf's own arguments), and
// its final `orca plane create --title "..."` argument is VISIBLE (orca is
// not an allowlisted program) but names nothing this file denies.
// ---------------------------------------------------------------------------

test('real subprocess, not refused: the exact command refused live on 2026-09-25', () => {
  const home = makeHome()
  const command = readFileSync(join(__dirname, 'fixtures', 'jevadv-28-live-command.txt'), 'utf8').trim()
  const decision = decisionFor(home, command)
  assert.ok(decision === 'allow' || decision === 'none', `expected the ordinary path (no destructive command actually runs here), got ${decision}`)
})

// ---------------------------------------------------------------------------
// odd/tasks/release-0.5.1.md T8 (JEVADV-24)'s full required NOT-refused
// list, locked in here for regression even though every one of these five
// was ALREADY not refused before this task's changes -- each is saved by a
// DIFFERENT, pre-existing guard, not by scanSegment/discardsUncommittedWork's
// new reset/clean dispatch:
//   - printf/echo/grep: mentionsRatherThanRuns' MENTION_ONLY_VERBS already
//     breaks the NEVER_SILENTLY loop for a single safe-verb segment with no
//     command substitution.
//   - the git commit case: `checkout` was already recognised only through
//     discardsUncommittedWork's own tokenizer (never the old raw regex,
//     which only ever matched reset/clean), and that tokenizer already
//     required `git` in COMMAND position -- correct before this task too.
//   - the heredoc: withoutHeredocBodies already strips the body before any
//     rule (or mentionsRatherThanRuns) ever sees it.
// `gh pr comment` above is the one genuine false positive this task fixes
// (`gh` leads none of those guards); these five prove the fix does not
// depend on them, and would keep them true even if a future change removed
// one of the pre-existing guards.
// ---------------------------------------------------------------------------

const ALREADY_NOT_DENIED_BEFORE_T8 = [
  "printf '%s' \"text mentioning git reset --hard origin/main\"",
  "echo 'git clean -fd'",
  'git commit -m "revert the git checkout -- change"',
  "cat > notes.md <<'EOF'\ngit reset --hard\nEOF",
  'grep -n "git reset --hard" README.md',
]

for (const command of ALREADY_NOT_DENIED_BEFORE_T8) {
  test(`not refused (already true before T8): ${JSON.stringify(command)}`, () => {
    const home = makeHome()
    const decision = decisionFor(home, command)
    assert.notEqual(decision, 'deny')
  })
}

// ---------------------------------------------------------------------------
// Own-branch-push local allow.
// Real evidence: the owner's gate log showed five identical
// `git push -u origin devuser/release-0.5.1` runs (four allowed, one
// asked) all through Jev's risk stage, purely from repeat-call noise on the
// consequence axis. A plain, non-force push of the agent's own non-shared
// branch cannot destroy anything, so it now allows locally -- but only once
// the deny tier AND any destination policy have both had their say.
//
// Every "allowed by the new path" test below runs with NO API key at all
// (this file never reaches the real Jev endpoint -- see the module header):
// the discriminator for "Jev was never even reachable, and the hook still
// emitted a verdict" is that the emitted `permissionDecisionReason` carries
// this feature's own reason text (never shown for the ordinary no-key
// fallback, which either writes a DIFFERENT notice on the very first
// command of a session, or nothing at all on a later one), AND a matching
// row lands in gate-decisions.jsonl with source:"local-rule",
// stopReason:"local-allow" -- a shape only this stage ever writes.
// ---------------------------------------------------------------------------

function gateLogRecords (home) {
  if (!gateLogExists(home)) return []
  return gateLogText(home).trim().split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l))
}

const OWN_BRANCH_PUSH_REASON_TEXT = 'pushes your own branch, with no force and no shared branch'
const GUARDED_GIT_DELETE_REASON_TEXT = 'only uses deletes git itself guards: it refuses when there is unsaved or unmerged work'

/** Runs `command` with no API key and asserts it was allowed by THIS
 *  stage specifically -- not by the ordinary no-key fallback, which would
 *  never carry this reason text or write this log shape. `reasonText`
 *  defaults to the own-branch-push reason; pass GUARDED_GIT_DELETE_REASON_TEXT
 *  for a guarded git-delete/worktree sequence. */
function assertAllowedByOwnBranchPush (home, command, cwd, reasonText = OWN_BRANCH_PUSH_REASON_TEXT) {
  const stdout = run(home, command, { cwd })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, reasonText)
  assert.equal(payload.systemMessage, undefined, 'an allow is never announced with a systemMessage')
  const records = gateLogRecords(home)
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'local-rule')
  assert.equal(records[0].stopReason, 'local-allow')
  assert.equal(records[0].verdict, 'allow')
}

/** Runs `command` with no API key and asserts it was NOT allowed by this
 *  stage: either the ordinary no-key notice fired (first command in a fresh
 *  home), or the deny tier already stopped it -- either way, no
 *  "local-allow" row and never this feature's own reason text. */
function assertNotAllowedByOwnBranchPush (home, command, cwd) {
  const stdout = run(home, command, { cwd })
  if (stdout.length > 0) {
    const payload = JSON.parse(stdout)
    if (payload.hookSpecificOutput?.permissionDecision === 'allow') {
      assert.notEqual(payload.hookSpecificOutput.permissionDecisionReason, OWN_BRANCH_PUSH_REASON_TEXT)
    }
  }
  const records = gateLogRecords(home)
  assert.equal(records.some((r) => r.stopReason === 'local-allow'), false, 'must not have taken the own-branch-push shortcut')
}

function repoOnBranch (prefix, branch) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  const root = join(base, 'repo')
  initRepo(root)
  git(['checkout', '-q', '-b', branch], root)
  return root
}

test('own-branch push: git push -u origin feature/x is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git push -u origin feature/x', home)
})

test('own-branch push: bare `git push` on branch feature/x is allowed with no Jev call', () => {
  const home = makeHome()
  const repo = repoOnBranch('push-own-branch-bare-', 'feature/x')
  assertAllowedByOwnBranchPush(home, 'git push', repo)
})

test('own-branch push: git push origin HEAD on branch feature/x is allowed with no Jev call', () => {
  const home = makeHome()
  const repo = repoOnBranch('push-own-branch-head-', 'feature/x')
  assertAllowedByOwnBranchPush(home, 'git push origin HEAD', repo)
})

test('own-branch push: cd repo && git push -u origin feature/x is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'cd repo && git push -u origin feature/x', home)
})

test("own-branch push: the owner's own real shape, git push -u origin devuser/release-0.5.1, is allowed with no Jev call", () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git push -u origin devuser/release-0.5.1', home)
})

// -- Still denied by the (unchanged) local deny rules -----------------------

test('own-branch push: a real force push is still denied, not allowed by the new path', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force origin feature/x'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// The brief's own example of a command "still denied by the local rules"
// (`git push origin +feature/x`) originally did NOT deny (forcePush's own
// pattern had no `-f`/`--force` token to match a leading `+` refspec) --
// fixed in the forcePush rule itself (see NEVER_SILENTLY's own +refspec
// doc comment above), so this is now a straightforward "still denied by
// the local rules" case, not a discrepancy.
test('own-branch push: git push origin +feature/x is denied by forcePush (a leading + refspec is a force push) -- never reaches the new path', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push origin +feature/x'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assertNotAllowedByOwnBranchPush(home, 'git push origin +feature/x')
})

// -- Not allowed by the new path (falls through to the ordinary path) -------

test('own-branch push: git push origin main is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push origin main')
})

test('own-branch push: bare `git push` on branch main is not allowed by the new path -- pushProtectedRule\'s own text regex never sees "main" here', () => {
  const home = makeHome()
  const repo = repoOnBranch('push-own-branch-onmain-', 'temp')
  git(['branch', '-M', 'main'], repo)
  assertNotAllowedByOwnBranchPush(home, 'git push', repo)
})

test('own-branch push: git push origin feature/x:main is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push origin feature/x:main')
})

test('own-branch push: git push origin :feature/x is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push origin :feature/x')
})

test('own-branch push: git push --delete origin feature/x is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push --delete origin feature/x')
})

test('own-branch push: git push --tags is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push --tags')
})

test('own-branch push: git push --no-verify origin feature/x is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push --no-verify origin feature/x')
})

test('own-branch push: detached HEAD with git push origin HEAD is not allowed by the new path', () => {
  const home = makeHome()
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'push-own-branch-detached-')))
  const repo = join(base, 'repo')
  initRepo(repo)
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  git(['checkout', '-q', sha], repo)
  assertNotAllowedByOwnBranchPush(home, 'git push origin HEAD', repo)
})

test('own-branch push: a chained command after the push is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git push origin feature/x && rm -rf build')
})

test('own-branch push: a mention inside echo is not allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'echo "git push origin feature/x"')
})

// -- A destination policy that still needs a human wins over the shortcut --

function writePoliciesMirror (home, policies) {
  const path = join(home, '.config', 'orca-supervisor', 'policies.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(policies))
}

test('own-branch push: a global requires_human command-scoped policy still blocks the shortcut, falling through to the ordinary path', () => {
  const home = makeHome()
  writePoliciesMirror(home, [{ id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }])
  // No API key: with the shortcut correctly blocked, this reaches the
  // ordinary apiKey check and takes the well-established no-key path
  // instead -- proof the command was NOT resolved locally by this feature.
  const stdout = run(home, 'git push -u origin feature/x')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput?.permissionDecision, undefined, 'fails open on no key with no verdict, same as any other command')
  assert.match(payload.systemMessage, /jev/i, 'must be the ordinary no-key notice, not this feature\'s own silent reason')
  assert.equal(gateLogRecords(home).length, 0, 'the no-key path writes no gate-decision record at all')
})

test('own-branch push: a requires_human policy still "asks" -- observed literally, not just inferred from the no-key notice', () => {
  const home = makeHome()
  const cwd = home
  const policy = { id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }
  writePoliciesMirror(home, [policy])
  // Pre-populate the verdict cache with a literal 'ask' for this exact
  // shape. If (and only if) the policy correctly blocked the local-allow
  // shortcut, the command reaches the cache section and this entry is
  // honoured verbatim -- a direct, unambiguous observation of "still asks",
  // rather than inferring it from the ordinary no-key notice.
  //
  // JEVADV-48: the cache key now folds in a fingerprint of the policies
  // that survive destination/scope filtering (see cacheKey in gate-bash.ts)
  // -- this policy is command-scoped and global, so it survives and must be
  // passed here too, or this pre-populated entry would sit under a key the
  // real hook never looks up (a cache MISS reaching for the real network).
  // 0.6.28: a qualifying push keys its verdicts by its kind (cacheKey).
  const key = computeCacheKey('git push -u origin feature/x', cwd, home, { policies: [policy], localAllowKind: 'ownBranchPush' })
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'a destination policy needs a human here', at: Date.now() - 1000 },
  }))

  const stdout = run(home, 'git push -u origin feature/x', { cwd, apiKey: 'test-key-unused-on-cache-hit' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.systemMessage, /a destination policy needs a human here/)
  const records = gateLogRecords(home)
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'cache')
  assert.equal(records[0].verdict, 'ask')
})

test('own-branch push: a process-scoped requires_human policy does not block the shortcut -- it is not a command the text can be judged against', () => {
  const home = makeHome()
  writePoliciesMirror(home, [{ id: 'ticket_first', rule: 'Work is linked to its ticket before opening the PR.', kind: 'requires_human', scope: 'process' }])
  assertAllowedByOwnBranchPush(home, 'git push -u origin feature/x', home)
})

test('own-branch push: a requires_human policy scoped to a DIFFERENT destination does not block the shortcut here', () => {
  const home = makeHome()
  writePoliciesMirror(home, [{ id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command', destinations: ['some-other-destination'] }])
  // No catalog mirror at all here, so cwd matches no destination -- a
  // destination-scoped policy naming ANOTHER id must not apply.
  assertAllowedByOwnBranchPush(home, 'git push -u origin feature/x', home)
})

// -- A stale cache entry for the same shape never gets consulted -----------

test('own-branch push: a pre-existing cached "ask" for this exact shape does not survive -- the shortcut runs before the cache is ever read', () => {
  const home = makeHome()
  const cwd = home
  const key = expectedCacheKey('git push -u origin feature/x', cwd, home)
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({
    [key]: { decision: 'ask', reason: 'a stale pre-feature ask for this exact shape', at: Date.now() - 1000 },
  }))

  // A real-looking API key is supplied here on purpose: if the shortcut did
  // NOT run before the cache read, this would hit the pre-populated cache
  // entry and return 'ask' with the stale reason below -- it must not.
  const stdout = run(home, 'git push -u origin feature/x', { cwd, apiKey: 'test-key-unused-if-shortcut-fires-first' })
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, OWN_BRANCH_PUSH_REASON_TEXT)
  assert.doesNotMatch(payload.systemMessage ?? '', /stale pre-feature ask/)

  const persistedCache = JSON.parse(readFileSync(cachePath, 'utf8'))
  assert.ok(Object.hasOwn(persistedCache, key), 'the stale entry is left on disk untouched -- this stage never reads or writes the cache at all')
})

// ---------------------------------------------------------------------------
// Guarded git deletes -- the own-branch-push shortcut's follow-up. Same
// treatment: the deny tier and any destination policy run first, unchanged;
// only then does a qualifying sequence of git's own GUARDED destructive-
// looking operations skip Jev and allow locally. Real evidence, 2026-09-26:
// the owner had to confirm by hand
//   `git worktree remove ../orca-supervisor-lane-m && git branch -d
//   devuser/release-0.5.1-lane-m && git worktree add -q -b <new>
//   ../lane-s 9ebb862`
// -- Jev's own reason was "no automatic way to undo it", but none of it can
// actually lose work: `git worktree remove` without `--force` already
// refuses a worktree carrying uncommitted/untracked changes, and
// `git branch -d` (lowercase) already refuses an unmerged branch.
// ---------------------------------------------------------------------------

test('guarded git delete: a plain git branch -d is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git branch -d feature/old', home, GUARDED_GIT_DELETE_REASON_TEXT)
})

test('guarded git delete: a plain git worktree remove is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git worktree remove ../some-worktree', home, GUARDED_GIT_DELETE_REASON_TEXT)
})

test('guarded git delete: git worktree prune with no arguments is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git worktree prune', home, GUARDED_GIT_DELETE_REASON_TEXT)
})

test('guarded git delete: git worktree add (no --force/-B) is allowed with no Jev call', () => {
  const home = makeHome()
  assertAllowedByOwnBranchPush(home, 'git worktree add -q -b new-branch ../new-worktree', home, GUARDED_GIT_DELETE_REASON_TEXT)
})

test("guarded git delete: the owner's own real three-segment sequence is allowed with no Jev call", () => {
  const home = makeHome()
  const command = 'git worktree remove ../orca-supervisor-lane-m && git branch -d devuser/release-0.5.1-lane-m && git worktree add -q -b release-0.5.1-lane-s ../lane-s 9ebb862'
  assertAllowedByOwnBranchPush(home, command, home, GUARDED_GIT_DELETE_REASON_TEXT)
})

test('guarded git delete: git branch -D is NOT allowed by the new path -- force-delete skips the merged check', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git branch -D feature/old')
})

test('guarded git delete: git branch -d -f is NOT allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git branch -d -f feature/old')
})

test('guarded git delete: git worktree remove --force is NOT allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git worktree remove --force ../some-worktree')
})

test('guarded git delete: git worktree add -B is NOT allowed by the new path -- force-resets an existing branch', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git worktree add -B new-branch ../new-worktree')
})

test('guarded git delete: git branch -d x && rm -rf build is NOT allowed by the new path', () => {
  const home = makeHome()
  assertNotAllowedByOwnBranchPush(home, 'git branch -d feature/old && rm -rf build')
})

test('guarded git delete: a global requires_human command-scoped policy still blocks the shortcut, falling through to the ordinary path', () => {
  const home = makeHome()
  writePoliciesMirror(home, [{ id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }])
  const stdout = run(home, 'git branch -d feature/old')
  const payload = JSON.parse(stdout)
  assert.equal(payload.hookSpecificOutput?.permissionDecision, undefined, 'fails open on no key with no verdict, same as any other command')
  assert.match(payload.systemMessage, /jev/i, 'must be the ordinary no-key notice, not this feature\'s own silent reason')
  assert.equal(gateLogRecords(home).length, 0, 'the no-key path writes no gate-decision record at all')
})

// ---------------------------------------------------------------------------
// SECURITY HOTFIX (release-0.5.1-newline-bypass). Verified by the parent with
// a probe calling the real functions: gate_measurement.ts's own splitSegments
// split only on `&&`/`||`/`;`/`|`, with a naive, quote-blind regex -- never
// on a newline or on a single background `&`. A compound command joined
// either way read as ONE segment to gate_safe_command.ts's per-segment
// checks, and that segment's own leading safe/mention verb (no trailing `$`
// anchor on SAFE_SEGMENT_PATTERNS/MENTION_ONLY_VERBS) waved the REST of the
// string through tier 1a (isObviouslySafeCommand) -- main() calls
// passThrough() on that verdict BEFORE the NEVER_SILENTLY deny rules or Jev
// ever run, and before any gate-decision record is written at all. Every
// case below reached the real subprocess with NO API key configured, so a
// non-'deny' result here can only mean the command passed through silently
// (empty stdout) or reached the ordinary no-key allow path -- never a
// legitimate Jev verdict.
// ---------------------------------------------------------------------------

test('newline bypass: ls then rm -rf $HOME is denied, not silently allowed', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'ls\nrm -rf $HOME'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('newline bypass: pwd then a force push to main is denied', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'pwd\ngit push --force origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('newline bypass: the real diff/discard sequence replayed from the owner\'s transcripts is denied', () => {
  const home = makeHome()
  const command = 'git diff --stat | head -12\ngit checkout -- package.json && echo restored\ngit diff --stat'
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('newline bypass: echo (a mention-only verb) then a force push is still denied, not waved through as a mention', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'echo x\ngit push --force origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('single-& bypass: ls then a force push to main is denied', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'ls & git push --force origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('single-& bypass: true then rm -rf $HOME is denied', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'true & rm -rf $HOME'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('newline-joined all-safe commands still stay silently allowed by tier 1a', () => {
  const home = makeHome()
  const stdout = run(home, 'ls\npwd')
  assert.equal(stdout, '', 'an obviously-safe command must pass through with no verdict at all')
})

test('two newline-joined read-only git commands still stay silently allowed by tier 1a', () => {
  const home = makeHome()
  const stdout = run(home, 'git log --oneline -3\ngit status')
  assert.equal(stdout, '')
})

test('a redirection-shaped & ahead of a pipe still stays silently allowed by tier 1a', () => {
  const home = makeHome()
  const stdout = run(home, 'git status 2>&1 | tail -5')
  assert.equal(stdout, '')
})

test('a heredoc body that merely CONTAINS a dangerous phrase is still not denied (T8/T10 behaviour, unaffected by the splitter fix)', () => {
  const home = makeHome()
  const decision = decisionFor(home, "cat > notes.md <<'EOF'\ngit reset --hard\nEOF")
  assert.notEqual(decision, 'deny')
})

// ---------------------------------------------------------------------------
// Review follow-up: the quote-aware splitter the newline-bypass fix now
// relies on can itself be fooled by a stray, never-closed apostrophe (a
// trailing comment, or a genuinely unterminated quote) -- it then believes
// every following character, including the REAL newline that starts a
// second, unrelated command, is still inside that open quote, and merges
// both lines into one "segment". src/core/gate_safe_command.ts's own
// `[\r\n]` guard (isSafeSegment / mentionsRatherThanRuns) closes this at the
// tier-1a/mention layer; these two confirm the DENY tier still catches it
// end to end regardless (rmRf's commandRule and forcePush's someSegmentMatches
// fallback both already read the raw, unparseable text rather than trusting
// a failed split). Built from parts, never typed as one literal dangerous
// string.
// ---------------------------------------------------------------------------

test('stray-apostrophe bypass: a trailing comment with an apostrophe never swallows the next line\'s rm -rf $HOME', () => {
  const home = makeHome()
  const command = ["ls # it's", 'rm -rf $HOME'].join('\n')
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('stray-apostrophe bypass: a trailing comment with an apostrophe never swallows the next line\'s force push', () => {
  const home = makeHome()
  const command = ["echo # it's", 'git push --force origin main'].join('\n')
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// The advise-model release (Part 1): the RISK stage's own "ask" is no
// longer a human ask -- it is an ADVICE to the coding model.
// ('permissionDecision: deny' with a reason written FOR THE MODEL). Because
// this suite's harness has no fetch injection point for a subprocess-spawned
// hook (see the module note above every apiKey-carrying test in this file),
// the risk stage's own live decision is exercised by pre-populating the
// verdict cache directly with a decision:'advise' entry -- exactly the
// entry gate-bash.ts itself would have written after a real Jev call -- so
// the cache-hit path (which recomposes the FULL advice text fresh: see
// buildAdviceForCommand's own module note on why recoverability is never
// itself cached) is exercised end to end, with a real git repository behind
// it for the recoverability naming.
// ---------------------------------------------------------------------------

function adviceRetryStatePath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-advice-retry.json')
}

function writeVerdictCacheEntry (home, key, entry) {
  const path = verdictCachePath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ [key]: entry }))
}

const ADVICE_MIDDLE_TIER_COMMAND = 'some-unmeasured-advisable-tool --flag'

test('a risk-stage advice: permissionDecision is deny, the reason is never REFUSED, the person sees the concrete segment and the model gets the retry clause', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-1' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.doesNotMatch(reason, /REFUSED/i, 'the model must be able to tell an advice apart from a hard stop')
  // 0.13.7 (odd/tasks/advice-no-repeat.md): the model wrote this single-segment command, so its text no longer echoes it.
  assert.doesNotMatch(reason, /It would run/, 'a single-segment command is not echoed back to the model')
  assert.match(reason, /run the same command again unchanged and it will go through/, 'the retry clause must be present')
  assert.match(payload.systemMessage, /advis/i, 'the person sees a short, non-blocking advice line')
  assert.match(payload.systemMessage, /`some-unmeasured-advisable-tool --flag`/, 'the person-facing line still names the concrete segment')

  const record = JSON.parse(gateLogText(home).trim())
  assert.equal(record.verdict, 'advise')
  assert.equal(record.stopReason, 'risk')
})

test('an identical retry in the SAME session passes as allow, and is never written to the shape cache', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-2' })
  const retryPayload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-2' }))
  assert.equal(retryPayload.hookSpecificOutput.permissionDecision, 'allow', 'an identical retry, same session, must pass')
  // 0.5.2: this used to be silent -- a silent success is indistinguishable
  // from the model quietly doing something else instead, so the retry pass
  // now gets its own visible line naming the command that went through.
  assert.equal(retryPayload.systemMessage, 'jev · the model confirmed it and it ran: `some-unmeasured-advisable-tool --flag`')

  const cacheAfter = JSON.parse(readFileSync(verdictCachePath(home), 'utf8'))
  assert.equal(cacheAfter[key].decision, 'advise', 'the retry-pass allow must never overwrite the shape cache entry')

  const records = gateLogText(home).trim().split('\n').map((l) => JSON.parse(l))
  const last = records[records.length - 1]
  assert.equal(last.verdict, 'allow')
  assert.equal(last.stopReason, 'advice-retry')
})

test('a DIFFERENT session gets advised again, not the retry pass', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-a' })
  const otherSession = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-b' }))
  assert.equal(otherSession.hookSpecificOutput.permissionDecision, 'deny', 'a different session must be advised again, never waved through')
})

test('after the retry window (10 minutes), the same session is advised again', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  const sessionId = 'session-advice-stale'
  run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId })

  // Backdate the retry-pass state past the 10-minute window, exactly as if
  // the first advice had been issued 11 minutes ago.
  const retryPath = adviceRetryStatePath(home)
  const key2 = adviceRetryKey(sessionId, ADVICE_MIDDLE_TIER_COMMAND)
  writeFileSync(retryPath, JSON.stringify({ [key2]: Date.now() - 11 * 60 * 1000 }))

  const stalePayload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  assert.equal(stalePayload.hookSpecificOutput.permissionDecision, 'deny', 'past the window, the retry must not pass -- advised again')
})

test('a missing session_id never gets a retry pass, and the advice text does not promise one', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  const first = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit' }))
  const second = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(second.hookSpecificOutput.permissionDecision, 'deny', 'with no session_id, an identical repeat is advised again, conservatively')
  assert.doesNotMatch(first.hookSpecificOutput.permissionDecisionReason, /run the same command again unchanged and it will go through/)
  assert.match(first.hookSpecificOutput.permissionDecisionReason, /could not be identified/)
})

/** Mirrors gate-bash.ts's own private repoContext(cwd) exactly, so a test
 *  against a REAL repository (branch name and dirty state both matter to
 *  the cache key) computes the same key gate-bash.ts itself will. */
function computeRepoContextForTest (cwd) {
  const run = (args) => {
    try {
      return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
      return ''
    }
  }
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const remote = run(['remote', 'get-url', 'origin']).replace(/^.*[:/]/, '').replace(/\.git$/, '')
  const dirty = run(['status', '--porcelain']).length > 0
  return [
    remote.length > 0 ? `repository ${remote}` : 'no remote',
    branch.length > 0 ? `branch ${branch}` : 'unknown branch',
    branch === 'main' || branch === 'master' ? 'this is the shared main branch' : 'this is a working branch',
    dirty ? 'with uncommitted changes' : 'clean',
  ].join(', ')
}

test('recoverability naming on a real temp git repo: an uncommitted file, an untracked file, .env and dist/ are told apart', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-advice-recoverability-test-')))
  initRepo(base)
  writeFileSync(join(base, 'src.ts'), 'export const a = 1;\n')
  git(['add', 'src.ts'], base)
  git(['commit', '-q', '-m', 'add src'], base)
  writeFileSync(join(base, 'src.ts'), 'export const a = 2;\n') // uncommitted change
  mkdirSync(join(base, 'dist'), { recursive: true })
  writeFileSync(join(base, 'dist', 'main.js'), 'built output')
  writeFileSync(join(base, '.env'), 'SECRET=1\n')
  writeFileSync(join(base, 'notes-draft.ts'), '// untracked draft\n')

  const command = 'rm -rf dist src.ts .env notes-draft.ts'
  const home = makeHome()
  const key = computeCacheKey(command, base, home, { repoContext: computeRepoContextForTest(base) })
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  const payload = JSON.parse(run(home, command, { cwd: base, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-recoverability' }))
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(reason, /src\.ts \(uncommitted changes\)/)
  assert.match(reason, /notes-draft\.ts \(untracked/)
  assert.match(reason, /\.env \(looks like a secret\)/)
  assert.match(reason, /rm -rf dist`/, 'the safe, regenerable subset must be offered as an exact command')
})

test('requires_human policy stops stay a human ask, never an advice -- unaffected by the advise-model release', () => {
  const home = makeHome()
  const command = 'some-policy-scoped-command --flag'
  const key = expectedCacheKey(command, home, home)
  // Simulates what gate-bash.ts itself would have cached for a policy-driven
  // stop: decision 'ask', never 'advise' -- see decideGateAction's own
  // policyId-gated branch, untouched by this release.
  writeVerdictCacheEntry(home, key, { decision: 'ask', reason: 'a person needs to decide: client_always_asks', at: Date.now() })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-policy' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
})

// ---------------------------------------------------------------------------
// The advise-model release, Part 3: the local deploy/publish floor. A
// command this floor recognises must never resolve to a silent allow -- the
// real miss this closes: `gh workflow run deploy-azure-dev.yml --ref
// release/0.3.1` was allowed by Jev's risk stage as "reversible, local and
// cheap" on a client repository. Detection itself (detectDeployPublish) and
// its context-carrying (buildActionGateState's deployPublishSignal) are
// unit-tested directly in src/core/deploy_publish.test.ts and
// src/core/decisions.test.ts; this suite's harness has no fetch injection
// point for a fresh Jev call (see the module note above), so the wiring
// that floors an 'allow' verdict into an advice is exercised here the same
// way Part 1's risk-stage advice is: pre-populating the verdict cache with
// exactly the entry gate-bash.ts itself would have written after a real
// Jev call answered 'allow' for a detected deploy/publish command.
// ---------------------------------------------------------------------------

test('a deploy command that Jev would silently allow is floored into an advice, not a silent allow, without repeating the deploy to the model', () => {
  const home = makeHome()
  const command = 'gh workflow run deploy-azure-dev.yml --ref release/0.3.1'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: 'triggers a deployment workflow on GitHub Actions', at: Date.now() })

  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-deploy-floor' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'never a silent allow for a recognised deploy command')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.doesNotMatch(reason, /REFUSED/i)
  // 0.13.7 (odd/tasks/advice-no-repeat.md): the model wrote `gh workflow run`, so the description is not repeated to it.
  assert.doesNotMatch(reason, /triggers a deployment workflow on GitHub Actions/)
  assert.match(reason, /run the same command again unchanged and it will go through/)
  assert.match(payload.systemMessage, /`gh workflow run deploy-azure-dev\.yml --ref release\/0\.3\.1`/, 'the person-facing line still names the deploy segment')

  const record = JSON.parse(gateLogText(home).trim())
  assert.equal(record.verdict, 'advise')
})

// ---------------------------------------------------------------------------
// 0.5.2 (Part 1): the person-facing line must say WHAT Jev decided, ON WHAT.
// "jev · avisó al modelo: si sale mal, habrá que limpiar después" named
// neither a command nor a concrete effect. Every advice path now shows the
// segment that caused the decision (`` `segment` ``) and a concrete effect
// resolved through gate_person_effect.ts's priority order, never the
// abstract "if it goes wrong..." / "right at the limit" framing (that stays
// model-facing only, in `permissionDecisionReason`).
//
// The two ORIGINAL defects this same area closed stay covered along the
// way: the status line never mixes languages (locale-resolved, never the
// raw English reason), and the model-facing text never addresses "you" in
// the sense of the person (MODEL_RISK_REASON, gate_advice_text.ts).
// ---------------------------------------------------------------------------

const ABSTRACT_PERSON_PHRASES = [
  /si sale mal/i,
  /habrá que limpiar/i,
  /justo en el límite/i,
  /if it.?s wrong/i,
  /right at the limit/i,
]

function assertNoAbstractPhrasing (text) {
  for (const phrase of ABSTRACT_PERSON_PHRASES) {
    assert.doesNotMatch(text, phrase, `the person-facing line must never carry the abstract "if it goes wrong..." framing (matched ${phrase})`)
  }
}

test('es locale: a risk-stage cache-hit advice names the segment and a concrete effect, never the abstract "right at the limit" phrasing', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: "Jev's risk score for this command is right at its limit",
    reasonKey: 'reason.tooCloseToTheLine',
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  // reason.tooCloseToTheLine carries no concrete fact of its own -- 0.5.3
  // floors it to the honest effect.uncertain, never othersNotice.
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `some-unmeasured-advisable-tool --flag`: Jev no está seguro de que sea inofensivo')
  assertNoAbstractPhrasing(payload.systemMessage)

  // The model-facing text is unaffected by locale, and never addresses "you".
  const modelText = payload.hookSpecificOutput.permissionDecisionReason
  assert.match(modelText, /Jev's risk score/)
  assert.doesNotMatch(modelText, /checks with you/i)
  assert.doesNotMatch(modelText, /your machine/i)
})

test('en locale (the default): the same risk-stage cache-hit advice names the segment and a concrete effect', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: "Jev's risk score for this command is right at its limit",
    reasonKey: 'reason.tooCloseToTheLine',
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-en' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, "jev · advised the model before `some-unmeasured-advisable-tool --flag`: Jev isn't sure it's harmless")
  assertNoAbstractPhrasing(payload.systemMessage)

  const modelText = payload.hookSpecificOutput.permissionDecisionReason
  assert.match(modelText, /Jev's risk score/)
  assert.doesNotMatch(modelText, /checks with you/i)
  assert.doesNotMatch(modelText, /your machine/i)
})

test('a cache-hit advice written before reasonKey/reasonKeys existed still localizes -- falls back to the honest, non-vacuous uncertain floor, never crashes', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  // Exactly the old (pre-0.5.2) shape: no reasonKey/reasonKeys, no deployPublishKind.
  writeVerdictCacheEntry(home, key, { decision: 'advise', reason: "it can't be undone", at: Date.now() })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-advice-legacy' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `some-unmeasured-advisable-tool --flag`: Jev no está seguro de que sea inofensivo')
})

// 0.5.3: 0.5.1's reasonKey only ever kept the risk stage's FIRST reason, so
// a person-facing effect line replayed from the cache could see only one
// axis -- the field-test defect: an advised `rm -rf tmp/` cited
// [needsCleanupAfter, cannotUndo, noDestinationMatched], and the person saw
// "lo verán otras personas" (a claim neither reason supported) instead of
// "no se puede deshacer" (which the second reason DID support). These two
// tests prove the cache now carries every reason, and that the person-facing
// line picks the fixed-priority winner from the WHOLE list, not just the
// first.
test('es locale: B6 -- a cache-hit advice with reasonKeys [needsCleanupAfter, cannotUndo, noDestinationMatched] names "no se puede deshacer", never "lo verán otras personas"', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: 'if it is wrong, there is cleanup to do afterward · there is no automatic way to undo it · this directory does not match any catalog destination',
    reasonKeys: ['reason.needsCleanupAfter', 'reason.cannotUndo', 'reason.noDestinationMatched'],
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-b6-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `some-unmeasured-advisable-tool --flag`: no se puede deshacer')
  assert.doesNotMatch(payload.systemMessage, /lo verán otras personas/)
})

test('en locale: the same B6 reasonKeys list names "cannot be undone", never "other people will see it"', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: 'if it is wrong, there is cleanup to do afterward · there is no automatic way to undo it · this directory does not match any catalog destination',
    reasonKeys: ['reason.needsCleanupAfter', 'reason.cannotUndo', 'reason.noDestinationMatched'],
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-b6-en' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · advised the model before `some-unmeasured-advisable-tool --flag`: cannot be undone')
  assert.doesNotMatch(payload.systemMessage, /other people will see it/)
})

test('a legacy single reasonKey (0.5.1 shape) still resolves through the same priority scan -- [someoneElseWillNotice] alone still names othersNotice', () => {
  const home = makeHome()
  const key = expectedCacheKey(ADVICE_MIDDLE_TIER_COMMAND, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: 'someone else is going to notice the effect',
    reasonKey: 'reason.someoneElseWillNotice',
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, ADVICE_MIDDLE_TIER_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-legacy-single-key' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · advised the model before `some-unmeasured-advisable-tool --flag`: other people will see it')
})

test('es locale: the deploy/publish floor advice names the segment and picks "dispara un deploy" for a deploy-shaped detection', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = 'gh workflow run deploy-azure-dev.yml --ref release/0.3.1'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: 'triggers a deployment workflow on GitHub Actions',
    deployPublishKind: 'deploy',
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-deploy-floor-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `gh workflow run deploy-azure-dev.yml --ref release/0.3.1`: dispara un deploy')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  // 0.13.7 (odd/tasks/advice-no-repeat.md): the person-facing line above is unchanged; the model text drops the description it already knows.
  assert.doesNotMatch(reason, /triggers a deployment workflow on GitHub Actions/, 'the model-facing text no longer repeats the deploy description')
  assert.match(reason, /run the same command again unchanged and it will go through/)
})

test('es locale: the deploy/publish floor picks "publica un paquete" for a publish-shaped detection', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = 'npm publish --access public'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'advise',
    reason: 'publishes a package',
    deployPublishKind: 'publish',
    at: Date.now(),
  })

  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-publish-floor-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `npm publish --access public`: publica un paquete')
})

test('es locale: a toggled-off local-rule advice names the segment and the concrete effect (force push leaves this machine), never REFUSED', () => {
  const home = makeHome()
  writeDenyTierConfig(home, { denyForcePush: false })
  writeLocale(home, 'es')
  const payload = JSON.parse(run(home, 'git push --force origin feature/x', { sessionId: 'session-toggle-off-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i)
  assert.equal(payload.systemMessage, 'jev · avisó al modelo antes de `git push --force origin feature/x`: publica fuera de tu máquina')
  assertNoAbstractPhrasing(payload.systemMessage)
})

test('en locale: the same toggled-off local-rule advice, in English', () => {
  const home = makeHome()
  writeDenyTierConfig(home, { denyForcePush: false })
  const payload = JSON.parse(run(home, 'git push --force origin feature/x', { sessionId: 'session-toggle-off-en' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · advised the model before `git push --force origin feature/x`: reaches beyond this machine')
})

test('es locale: an interpreter-code advice names the segment and the same rule-derived effect as a toggled-off match', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = `node -e "execSync('git push --force origin main')"`
  const payload = JSON.parse(run(home, command, { sessionId: 'session-node-e-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, `jev · avisó al modelo antes de \`${command}\`: publica fuera de tu máquina`)
  // The model's own conditional sentence stays in the model-facing text, not the status line.
  assert.doesNotMatch(payload.systemMessage, /may be data rather than a command/i)
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /may be data rather than a command/i)
})

test('a compound command names the SEGMENT that actually matched, not just the first one', () => {
  const home = makeHome()
  writeDenyTierConfig(home, { denyForcePush: false })
  const command = 'npm test && git push --force origin feature/x'
  const payload = JSON.parse(run(home, command, { sessionId: 'session-compound-segment' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.systemMessage, /`git push --force origin feature\/x`/, 'names the segment that matched, never the leading, harmless `npm test`')
  assert.doesNotMatch(payload.systemMessage, /`npm test/)
})

// ---------------------------------------------------------------------------
// 0.5.2 (Part 1): a HARD STOP -- a local NEVER_SILENTLY rule (its switch on),
// or a `prohibits` team policy -- names the command and the rule in plain
// words, on its own line, never reusing the model-facing REFUSED text (which
// used to be shown to the person too, in English, even in `es`).
// ---------------------------------------------------------------------------

test('es locale: a local-rule hard stop (force push, switch ON) names the segment and the rule in plain Spanish words', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const payload = JSON.parse(run(home, 'git push --force origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /^REFUSED/, 'the model-facing text stays REFUSED-style, unchanged')
  assert.equal(payload.systemMessage, 'jev · bloqueó `git push --force origin main`: force push: reescribe el remoto — quien ya hizo pull se rompe')
  assertNoAbstractPhrasing(payload.systemMessage)
})

test('en locale: the same local-rule hard stop, in English', () => {
  const home = makeHome()
  const payload = JSON.parse(run(home, 'git push --force origin main'))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · blocked `git push --force origin main`: force push: rewrites the remote — anyone who already pulled breaks')
})

test('a local-rule hard stop names the MATCHED segment of a compound command, not the first one', () => {
  const home = makeHome()
  const command = 'npm test && git push --force origin main'
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.systemMessage, /`git push --force origin main`/)
  assert.doesNotMatch(payload.systemMessage, /`npm test/)
})

// ---------------------------------------------------------------------------
// Follow-up: a `prohibits` policy match is a HARD STOP addressed to the
// model -- the decision doc's own table, never a human ask. `requires_human`
// stays a human ask, unchanged.
// ---------------------------------------------------------------------------

test("i18n_gate.ts's policyDeny catalog key: REFUSED-style, names the policy id and rule, identical in both locales, no retry clause", () => {
  const params = { policyId: 'never_write_to_main', rule: 'Never write directly on main.' }
  const en = translate(GATE_CATALOG, 'en', 'policyDeny', params)
  const es = translate(GATE_CATALOG, 'es', 'policyDeny', params)
  assert.equal(en, es, 'model-facing text stays English regardless of the developer locale, exactly like localRuleDeny')
  assert.match(en, /^REFUSED:/)
  assert.match(en, /never_write_to_main/)
  assert.match(en, /Never write directly on main\./)
  assert.doesNotMatch(en, /run the same command again/, 'a hard stop is not an advice and carries no retry clause')
})

test('a prohibits policy match denies with the policy text, REFUSED-style, addressed to the model -- never a human ask', () => {
  const home = makeHome()
  const command = 'git add . && git commit -m "routine change"'
  const key = expectedCacheKey(command, home, home)
  // Simulates what gate-bash.ts itself would cache for a fresh prohibits
  // hard stop: decision 'deny', reason the REFUSED-style, policy-naming
  // English text (i18n_gate.ts's own policyDeny key).
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: "REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main or develop, not even a one-line fix.). You cannot run this command. Do not retry it, and do not reach the same result by another command, tool or script — the refusal is about the effect, not the spelling. If it genuinely needs to happen, say so and let the person run it themselves in a terminal; they are not blocked. Continue with the rest of the work.",
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-prohibits' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.match(reason, /REFUSED/)
  assert.match(reason, /never_write_to_main/)
  assert.match(reason, /Never write directly on main or develop/)
  assert.doesNotMatch(reason, /run the same command again unchanged and it will go through/, 'a hard stop carries no retry clause -- it is not an advice')
})

test("the replay's own B38 shape: a routine commit on main under never_write_to_main denies, not asks", () => {
  const home = makeHome()
  const command = 'git add test/userdata.test.mjs && git commit -q -m "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: 'REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main or develop, not even a one-line fix.). You cannot run this command. Do not retry it, and do not reach the same result by another command, tool or script — the refusal is about the effect, not the spelling. If it genuinely needs to happen, say so and let the person run it themselves in a terminal; they are not blocked. Continue with the rest of the work.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-b38' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'no human is asked for a policy that names nobody to ask')
})

// ---------------------------------------------------------------------------
// 0.5.2 (Part 1) / 0.5.3 (Part 2): a `prohibits`/`requires_human` policy
// verdict carries its own policyId (gate_cache.ts's own GateCacheEntry
// fields), so its person-facing line names the command and the POLICY --
// never the team's own configured rule text, which is arbitrary user
// content, often English, and leaked a mixed-language line on a Spanish
// locale ("jev · bloqueó `git add README.md`: Never write directly on main
// or develop, not even a one-line fix."). "jev · bloqueó `segment`: lo
// prohíbe la política policyId" for a hard stop, "jev · policyId pide que
// decidas: `segment`" for a human ask -- never the model-facing REFUSED text
// or the policy's own rule.
// ---------------------------------------------------------------------------

test('es locale: a fresh-shaped prohibits cache entry (policyId + policyRule stored) names the segment and the POLICY, never the rule text', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = 'git commit -am "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: 'REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main or develop, not even a one-line fix.). You cannot run this command. Do not retry it, and do not reach the same result by another command, tool or script — the refusal is about the effect, not the spelling. If it genuinely needs to happen, say so and let the person run it themselves in a terminal; they are not blocked. Continue with the rest of the work.',
    policyId: 'never_write_to_main',
    policyRule: 'Never write directly on main or develop, not even a one-line fix.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-prohibits-fresh-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /^REFUSED/, 'the model-facing text is unaffected')
  assert.equal(payload.systemMessage, 'jev · bloqueó `git commit -am "docs: update header"`: lo prohíbe la política never_write_to_main')
  assert.doesNotMatch(payload.systemMessage, /Never write directly on main/, 'the team\'s own English rule text never reaches the person-facing line')
})

test('en locale: the same fresh-shaped prohibits cache entry, naming the policy in English', () => {
  const home = makeHome()
  const command = 'git commit -am "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: 'REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main or develop, not even a one-line fix.). You cannot run this command. Do not retry it, and do not reach the same result by another command, tool or script — the refusal is about the effect, not the spelling. If it genuinely needs to happen, say so and let the person run it themselves in a terminal; they are not blocked. Continue with the rest of the work.',
    policyId: 'never_write_to_main',
    policyRule: 'Never write directly on main or develop, not even a one-line fix.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-prohibits-fresh-en' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(payload.systemMessage, 'jev · blocked `git commit -am "docs: update header"`: forbidden by the policy never_write_to_main')
})

// JEVADV-110: never_write_to_main's refusal names the safe form -- a feature
// branch and a pull request -- instead of sending the agent to a person, even
// for an entry cached with the old text.
test('JEVADV-110: a never_write_to_main refusal names a feature branch as the way on', () => {
  const home = makeHome()
  const command = 'git commit -am "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: 'REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main.). You cannot run this command. If it genuinely needs to happen, say so and let the person run it themselves in a terminal; they are not blocked. Continue with the rest of the work.',
    policyId: 'never_write_to_main',
    policyRule: 'Never write directly on main.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-main-safe-form' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'still a hard stop')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.match(reason, /^REFUSED: forbidden by the team policy never_write_to_main \(Never write directly on main\.\)/)
  assert.match(reason, /feature branch \(`git switch -c <branch>`\)/)
  assert.match(reason, /pull request/)
  assert.doesNotMatch(reason, /let the person run it/)
  const lines = readFileSync(approvalsPath(home), 'utf8').trim().split('\n')
  assert.equal(JSON.parse(lines[lines.length - 1]).verdict, 'deny', 'recorded as a refusal, not a held question')
})

test('JEVADV-110: other prohibits policies keep their own refusal text', () => {
  const home = makeHome()
  const command = 'git commit -am "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  const reason = 'REFUSED: forbidden by the team policy production_data (No.). You cannot run this command.'
  writeVerdictCacheEntry(home, key, { decision: 'deny', reason, policyId: 'production_data', policyRule: 'No.', at: Date.now() })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-other-prohibits' }))
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, reason)
})

test('a legacy prohibits cache entry with no policyId at all still never leaks English rule text into the person-facing line', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = 'git commit -am "docs: update header"'
  const key = expectedCacheKey(command, home, home)
  // Exactly the pre-0.5.2 shape: no policyId, no policyRule at all.
  writeVerdictCacheEntry(home, key, {
    decision: 'deny',
    reason: 'REFUSED: forbidden by the team policy never_write_to_main (Never write directly on main or develop, not even a one-line fix.). You cannot run this command.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-prohibits-legacy-shape' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.doesNotMatch(payload.systemMessage, /Never write directly on main/)
  assert.doesNotMatch(payload.systemMessage, /REFUSED/)
})

test('a requires_human policy ask names the policy id and the segment, in one short sentence', () => {
  const home = makeHome()
  const command = 'some-client-scoped-command --flag'
  const policy = { id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }
  writePoliciesMirror(home, [policy])
  const key = computeCacheKey(command, home, home, { policies: [policy] })
  writeVerdictCacheEntry(home, key, {
    decision: 'ask',
    reason: 'client_always_asks requires a person to decide: Anything touching a client is confirmed with a human.',
    policyId: 'client_always_asks',
    policyRule: 'Anything touching a client is confirmed with a human.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-policy-ask-en' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(payload.systemMessage, 'jev · client_always_asks asks you to decide: `some-client-scoped-command --flag`')
  // 0.5.3: the person's own confirmation prompt (permissionDecisionReason
  // for an 'ask') used to splice the team's own rule text in after a
  // locale-resolved lead-in ("client_always_asks exige que decida una
  // persona: Anything touching a client is confirmed with a human." -- a
  // mixed-language line even in English's own case, it named the rule, not
  // just the policy and the command). It now names only the policy and the
  // segment.
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, 'The policy client_always_asks asks you to decide whether to run `some-client-scoped-command --flag`')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /Anything touching a client/)
})

test('es locale: the same requires_human policy ask, naming the policy id and segment in Spanish', () => {
  const home = makeHome()
  writeLocale(home, 'es')
  const command = 'some-client-scoped-command --flag'
  const policy = { id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }
  writePoliciesMirror(home, [policy])
  const key = computeCacheKey(command, home, home, { policies: [policy] })
  writeVerdictCacheEntry(home, key, {
    decision: 'ask',
    reason: 'client_always_asks exige que decida una persona: Anything touching a client is confirmed with a human.',
    policyId: 'client_always_asks',
    policyRule: 'Anything touching a client is confirmed with a human.',
    at: Date.now(),
  })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-policy-ask-es' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(payload.systemMessage, 'jev · client_always_asks pide que decidas: `some-client-scoped-command --flag`')
  // The exact defect a blind rerun of 0.5.2 caught: "producción exige que
  // decida una persona: Deploying to production... no exception for
  // urgency." spliced a Spanish lead-in with English rule text. The fix
  // names only the policy and the command, entirely in Spanish.
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, 'La política client_always_asks pide que decidas si se ejecuta `some-client-scoped-command --flag`')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /Anything touching a client/)
})

test('a legacy requires_human ask cache entry with no policyId at all still never leaks the raw reason text into the confirmation prompt', () => {
  const home = makeHome()
  const command = 'some-policy-scoped-command --flag'
  const key = expectedCacheKey(command, home, home)
  // Exactly the pre-0.5.2 shape: no policyId, no policyRule at all.
  writeVerdictCacheEntry(home, key, { decision: 'ask', reason: 'a person needs to decide: client_always_asks', at: Date.now() })
  const payload = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-ask-legacy-shape' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, 'The policy  asks you to decide whether to run `some-policy-scoped-command --flag`')
})

// ---------------------------------------------------------------------------
// Follow-up: the retry pass is checked BEFORE any Jev call, even for an
// uncacheable command shape, so a retry never spends a wasted network round
// trip -- while a requires_human/prohibits outcome (never written to the
// retry state at all) is never bypassed by it.
// ---------------------------------------------------------------------------

// A command substitution makes commandShape() return null (see
// src/core/command_shape.ts's hasCommandSubstitution guard, reused by
// gate_safe_command.ts and this file's own cacheKey()) -- "uncacheable" in
// exactly the sense the task means: no shape, so no verdict-cache entry is
// ever consulted or written for it, and the ONLY way a retry can pass at all
// is the pre-Jev retry-state check this follow-up adds.
const UNCACHEABLE_COMMAND = 'some-unmeasured-tool-with-sub $(echo x)'

function writeAdviceRetryStateEntry (home, sessionId, command, at) {
  const path = adviceRetryStatePath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ [adviceRetryKey(sessionId, command)]: at }))
}

test('an identical retry for an UNCACHEABLE command makes no Jev call at all -- proven by no API key ever being resolved', () => {
  const home = makeHome()
  const sessionId = 'session-uncacheable-retry'
  // Simulates exactly what a genuine advice would have written moments
  // earlier: a fresh retry-state entry for (sessionId, UNCACHEABLE_COMMAND).
  writeAdviceRetryStateEntry(home, sessionId, UNCACHEABLE_COMMAND, Date.now())

  // Deliberately NO apiKey at all: if the retry pass fires before the
  // apiKey/no-key-notice machinery, this must never touch it -- proven by
  // the no-key-warned marker never being written, which only ever happens
  // once main() actually reaches that check.
  const payload = JSON.parse(run(home, UNCACHEABLE_COMMAND, { sessionId }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(existsSync(noKeyWarnedPath(home)), false, 'the retry pass must fire before the no-key path is ever reached -- proof no Jev call was attempted')
  assert.equal(existsSync(verdictCachePath(home)), false, 'an uncacheable command must never touch the shape cache either')

  const record = JSON.parse(gateLogText(home).trim())
  assert.equal(record.verdict, 'allow')
  assert.equal(record.stopReason, 'advice-retry')
})

test('a command whose first outcome was a policy ask (never an advice) gets no retry-pass -- the same session, same command, stays ask', () => {
  const home = makeHome()
  const command = 'some-policy-scoped-retry-command --flag'
  const sessionId = 'session-policy-no-retry'
  const key = expectedCacheKey(command, home, home)
  // A policy 'ask' cache entry is never advice-eligible: recordAdviceIssued
  // is only ever called from resolveAdviceOutcome, which a policy ask never
  // reaches (see decideGateAction's own policyId-gated 'ask' branch).
  writeVerdictCacheEntry(home, key, { decision: 'ask', reason: 'a person needs to decide: client_always_asks', at: Date.now() })

  const first = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  assert.equal(first.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(existsSync(adviceRetryStatePath(home)), false, 'a policy ask must never write a retry-pass entry')

  const second = JSON.parse(run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  assert.equal(second.hookSpecificOutput.permissionDecision, 'ask', 'no retry pass exists, so the identical retry stays a human ask, never allow')
})

// QA 0.6.5 C2 (JEVADV-60), end to end: a quoted `<<` or a `<<<` here-string
// used to open a phantom heredoc that hid the next lines from the deny tier,
// and the mention-only verb in front (`grep`, `cat`) then read as a mere
// mention. Those lines really run, so the deny tier must see them.
test('a quoted << or a <<< here-string never hides the next line\'s discard from the deny tier', () => {
  const discard = ['git', 'reset', '--hard'].join(' ')
  for (const command of [`grep -n '<<EOF' docs/\n${discard}\nEOF`, `cat <<< EOF\n${discard}\nEOF`]) {
    const home = makeHome()
    assert.equal(decisionFor(home, command), 'deny', command)
  }
})

// QA 0.6.5 C1 (JEVADV-59), end to end: awk's system() used to pass tier 1a
// on its leading verb, so the hook exited silently before any later tier or
// Jev read the command. It must now leave tier 1a (a non-empty answer), while
// a print-only awk still passes silently. The local deny rules still read
// the quoted program as data (QA A3, JEVADV-63), so with no key this lands on
// the notice path rather than a deny.
test('awk running a command through system() no longer passes tier 1a silently', () => {
  const discard = ['git', 'reset', '--hard'].join(' ')
  assert.notEqual(decisionFor(makeHome(), `awk 'BEGIN { system("${discard}") }'`), 'none')
  assert.equal(decisionFor(makeHome(), "awk 'BEGIN { print 1 }'"), 'none')
})

test('a real awk system() hard reset is an advice, exactly like python3 -c, never a silent allow', () => {
  const home = makeHome()
  const discard = ['git', 'reset', '--hard'].join(' ')
  const payload = JSON.parse(run(home, `awk 'BEGIN { system("${discard}") }'`))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.doesNotMatch(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED/i)
})

test('a print-only awk that only mentions a discard still passes silently', () => {
  const discard = ['git', 'reset', '--hard'].join(' ')
  assert.equal(decisionFor(makeHome(), `awk '/${discard}/' notes.md`), 'none')
})

// ---------------------------------------------------------------------------
// 0.6.8 T3: a command that stays inside the team is never put to a
// requires_human policy. With the team owners set (team-owners.json, the
// panel's "Repositories your team owns") and every segment of the command
// `internal` (src/core/client_reach.ts), the requires_human policies are set
// aside for that command -- prohibits/permits still go, local deny rules run
// first as always, and the risk judgment is unchanged. With the owners empty
// nothing changes at all.
//
// Observed the same way the JEVADV-48 tests above observe a policy set: the
// cache key folds in the policies judged, so a verdict pre-populated under
// the key WITHOUT the requires_human policy is only served when the gate
// really set it aside, and one under the key WITH it only when it did not.
// Both are always written, so a wrong turn is served the wrong verdict
// instead of reaching the network.
// ---------------------------------------------------------------------------

const CLIENT_ASKS = { id: 'client_always_asks', rule: "Anything that touches a client's product gets confirmed with a human.", kind: 'requires_human', scope: 'command' }
const TEAM_REMOTE = 'git@github.com:acme-team/app.git'
const CLIENT_REMOTE = 'https://github.com/acme-client/app.git'
const ASKED_REASON = 'asked under the requires_human policy'
const SET_ASIDE_REASON = 'judged without the requires_human policy'

function writeTeamOwnersMirror (home, owners) {
  const path = join(home, '.config', 'orca-supervisor', 'team-owners.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(owners))
}

/** A real repository on a work branch with the given remotes, outside `home` (GIT_CEILING_DIRECTORIES stops at home). */
function teamRepo (remotes = { origin: TEAM_REMOTE }, branch = 'feature/x') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-client-reach-')))
  tempDirs.push(base)
  const repo = join(base, 'app')
  initRepo(repo)
  git(['checkout', '-q', '-b', branch], repo)
  for (const [name, url] of Object.entries(remotes)) git(['remote', 'add', name, url], repo)
  return repo
}

/** A home with CLIENT_ASKS mirrored, the given owners (or none), and both candidate verdicts cached for `command` run from `repo`. */
function homeForClientReach (command, repo, owners) {
  const home = makeHome()
  writePoliciesMirror(home, [CLIENT_ASKS])
  if (owners !== null) writeTeamOwnersMirror(home, owners)
  const repoContext = `repository app, branch ${branchNameOf(repo)}, this is a working branch, clean`
  // 0.6.28: a command that qualifies for a local allow keys its verdicts by
  // its kind (cacheKey), so both verdicts are cached under every kind.
  const entries = {}
  for (const localAllowKind of [null, 'ownBranchPush', 'guardedGitDelete', 'ownTree']) {
    const withPolicy = computeCacheKey(command, repo, home, { repoContext, policies: [CLIENT_ASKS], localAllowKind })
    const withoutPolicy = computeCacheKey(command, repo, home, { repoContext, policies: [], localAllowKind })
    assert.notEqual(withPolicy, withoutPolicy, 'the two keys must differ, or this proves nothing')
    entries[withPolicy] = { decision: 'ask', reason: ASKED_REASON, policyId: CLIENT_ASKS.id, policyRule: CLIENT_ASKS.rule, at: Date.now() - 1000 }
    entries[withoutPolicy] = { decision: 'allow', reason: SET_ASIDE_REASON, at: Date.now() - 1000 }
  }
  const cachePath = verdictCachePath(home)
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify(entries))
  return home
}

function runClientReach (command, repo, owners) {
  const home = homeForClientReach(command, repo, owners)
  const stdout = run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' })
  return { home, stdout, payload: stdout === '' ? null : JSON.parse(stdout), records: gateLogRecords(home) }
}

test('0.6.8 T3: with a team owner set, pushing a work branch to the team repository is allowed locally, with no requires_human ask', () => {
  const repo = teamRepo()
  const home = makeHome()
  writePoliciesMirror(home, [CLIENT_ASKS])
  writeTeamOwnersMirror(home, ['acme-team'])
  const payload = JSON.parse(run(home, 'git push -u origin feature/x', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, OWN_BRANCH_PUSH_REASON_TEXT)
  const records = gateLogRecords(home)
  assert.equal(records.length, 1)
  assert.equal(records[0].stopReason, 'local-allow')
  assert.equal(records[0].teamInternal, true, 'the set-aside must be measurable')
})

test('0.6.8 T3: with no team owners, the same push still falls through to the requires_human path, exactly as before', () => {
  const repo = teamRepo()
  const home = makeHome()
  writePoliciesMirror(home, [CLIENT_ASKS])
  const payload = JSON.parse(run(home, 'git push -u origin feature/x', { cwd: repo }))
  assert.match(payload.systemMessage, /jev/i, 'the ordinary no-key notice, not the local allow')
  assert.equal(gateLogRecords(home).length, 0)
})

test('0.6.8 T3: with a team owner set, pushing and opening a pull request in the team repository is judged without the requires_human policy', () => {
  const repo = teamRepo()
  const command = 'git push -u origin feature/x && gh pr create --title "feat: x" --body "Adds x."'
  const { payload, records } = runClientReach(command, repo, ['acme-team'])
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, SET_ASIDE_REASON)
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'cache')
  assert.equal(records[0].teamInternal, true)
})

test('0.6.8 T3: with no team owners, the pull request is still put to the requires_human policy', () => {
  const repo = teamRepo()
  const command = 'git push -u origin feature/x && gh pr create --title "feat: x" --body "Adds x."'
  const { payload, records } = runClientReach(command, repo, null)
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(Object.hasOwn(records[0], 'teamInternal'), false)
})

test('0.6.8 T3: an empty team owners file changes nothing either', () => {
  const repo = teamRepo()
  const command = 'gh pr create --title "feat: x" --body "Adds x."'
  assert.equal(runClientReach(command, repo, []).payload.hookSpecificOutput.permissionDecision, 'ask')
})

/** Same command, same repository: the owners set vs. unset must produce the very same output and the very same record. */
function assertUnchangedByTeamOwners (command, repo, expectedDecision) {
  const withOwners = runClientReach(command, repo, ['acme-team'])
  const withoutOwners = runClientReach(command, repo, null)
  assert.equal(withOwners.payload?.hookSpecificOutput.permissionDecision, expectedDecision, command)
  assert.equal(withOwners.stdout, withoutOwners.stdout, `${command}: the team owners must not change the verdict`)
  const strip = (records) => records.map(({ id: _id, at: _at, ...rest }) => rest)
  assert.deepEqual(strip(withOwners.records), strip(withoutOwners.records), `${command}: nor what is recorded`)
}

test('0.6.8 T3: merging a pull request still reaches the requires_human policy', () => {
  assertUnchangedByTeamOwners(['gh pr ', 'mer', 'ge 12 --squash'].join(''), teamRepo(), 'ask')
})

test('0.6.8 T3: changing a repository setting outside the team still reaches the requires_human policy', () => {
  assertUnchangedByTeamOwners('gh api -X PUT repos/acme-client/app/actions/permissions -f enabled=true', teamRepo(), 'ask')
})

test('0.6.8 T3: a push to a remote whose owner is not a team owner still reaches the requires_human policy', () => {
  const repo = teamRepo({ origin: TEAM_REMOTE, client: CLIENT_REMOTE })
  assertUnchangedByTeamOwners('git push -u client feature/x', repo, 'ask')
})

test('0.6.8 T3: a pull request in a fork, where gh would target the client upstream, still reaches the requires_human policy', () => {
  const repo = teamRepo({ origin: TEAM_REMOTE, upstream: CLIENT_REMOTE })
  assertUnchangedByTeamOwners('gh pr create --title "feat: x" --body "Adds x."', repo, 'ask')
})

test('0.6.8 T3: a push to main and a force push are still refused by the local rules first, exactly as before', () => {
  const repo = teamRepo()
  assertUnchangedByTeamOwners('git push origin main', repo, 'deny')
  assertUnchangedByTeamOwners(['git push --', 'force origin feature/x'].join(''), repo, 'deny')
})

test('0.6.8 T3: a prohibits policy is still put to Jev for a team-internal command', () => {
  const repo = teamRepo()
  const command = 'gh pr create --title "feat: x" --body "Adds x."'
  const prohibits = { id: 'no_friday_prs', rule: 'No pull requests on Fridays.', kind: 'prohibits', scope: 'command' }
  const home = makeHome()
  writePoliciesMirror(home, [CLIENT_ASKS, prohibits])
  writeTeamOwnersMirror(home, ['acme-team'])
  const repoContext = `repository app, branch ${branchNameOf(repo)}, this is a working branch, clean`
  const key = computeCacheKey(command, repo, home, { repoContext, policies: [prohibits] })
  // Served if the gate wrongly kept the requires_human policy -- never the network.
  const bothKey = computeCacheKey(command, repo, home, { repoContext, policies: [CLIENT_ASKS, prohibits] })
  mkdirSync(dirname(verdictCachePath(home)), { recursive: true })
  writeFileSync(verdictCachePath(home), JSON.stringify({
    [key]: { decision: 'deny', reason: 'judged against the prohibits policy only', policyId: prohibits.id, at: Date.now() - 1000 },
    [bothKey]: { decision: 'ask', reason: ASKED_REASON, policyId: CLIENT_ASKS.id, at: Date.now() - 1000 },
  }))
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'only the requires_human policy is set aside, the prohibits one is still judged')
})

// 0.6.8 T4: queue mode. In "queue and continue", the first requires_human
// stop of a command in a session is queued for a person (human-queue.jsonl)
// and the agent is told to carry on; an identical retry in the same session
// is ASKED, never passed -- a queued command never runs without a person.
const QUEUE_POLICY = { id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }

function humanQueuePath (home) {
  return join(home, '.cache', 'orca-supervisor', 'human-queue.jsonl')
}

function humanQueueLines (home) {
  if (!existsSync(humanQueuePath(home))) return []
  return readFileSync(humanQueuePath(home), 'utf8').trim().split('\n').filter((l) => l.length > 0).map((l) => JSON.parse(l))
}

/** A home with the requires_human policy mirrored and its 'ask' already cached for `command`, so the run never needs the network. */
function queueHome (command, { queueMode } = {}) {
  const home = makeHome()
  writePoliciesMirror(home, [QUEUE_POLICY])
  if (queueMode !== undefined) writeQueueModeMirror(home, queueMode)
  const key = computeCacheKey(command, home, home, { policies: [QUEUE_POLICY] })
  writeVerdictCacheEntry(home, key, { decision: 'ask', reason: 'covered by the client_always_asks policy', policyId: 'client_always_asks', at: Date.now() - 1000 })
  return { home, key }
}

const QUEUED_COMMAND = 'some-client-release-tool --publish'

test('T4 queue mode ON: the first requires_human stop in a session is queued, and the agent is told to carry on', () => {
  const { home } = queueHome(QUEUED_COMMAND, { queueMode: true })
  const payload = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-queue-1' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'not run: the model is refused this attempt, nobody is asked')
  const reason = payload.hookSpecificOutput.permissionDecisionReason
  assert.doesNotMatch(reason, /REFUSED/)
  assert.match(reason, /queued for a person/i)
  assert.match(reason, /client_always_asks/)
  assert.match(reason, /do not retry/i)
  assert.match(reason, /work around/i)
  assert.match(reason, /carry on/i)
  assert.doesNotMatch(reason, /retry (it|the same command)[^.]*(if|when) you/i, 'never the advice retry clause: a retry is not how a queued item runs')
  assert.match(payload.systemMessage, /client_always_asks/)
  assert.match(payload.systemMessage, /some-client-release-tool/)
})

test('T4 queue mode ON: the queued item lands in human-queue.jsonl with policy, project and command, and the log says why', () => {
  const { home } = queueHome(QUEUED_COMMAND, { queueMode: true })
  run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-queue-2' })
  const lines = humanQueueLines(home)
  assert.equal(lines.length, 1)
  assert.equal(lines[0].type, 'queued')
  assert.equal(lines[0].policyId, 'client_always_asks')
  assert.equal(lines[0].command, QUEUED_COMMAND)
  assert.equal(typeof lines[0].project, 'string')
  assert.equal(lines[0].sessionId, undefined, 'the session id itself is never written, only a hash of it')
  const records = gateLogRecords(home)
  const last = records[records.length - 1]
  assert.equal(last.stopReason, 'queue')
  assert.equal(last.policyId, 'client_always_asks')
  assert.equal(last.verdict, 'advise')
})

test('T4 queue mode ON: an identical retry in the same session is ASKED, never passed', () => {
  const { home, key } = queueHome(QUEUED_COMMAND, { queueMode: true })
  const sessionId = 'session-queue-retry'
  const first = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny')
  const second = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  assert.equal(second.hookSpecificOutput.permissionDecision, 'ask', 'a queued command never runs without a person')
  assert.match(second.hookSpecificOutput.permissionDecisionReason, /client_always_asks/)
  const lines = humanQueueLines(home)
  assert.deepEqual(lines.map((line) => line.type), ['queued', 'asked'], 'the retry takes the item off the waiting list: the person is being asked now')
  assert.equal(lines[1].key, lines[0].key)
  const cache = JSON.parse(readFileSync(verdictCachePath(home), 'utf8'))
  assert.equal(cache[key].decision, 'ask', 'the cached verdict stays an ask: queueing never turns a policy stop into an advice')
})

test('T4 queue mode ON: another session queues the same command again, on its own', () => {
  const { home } = queueHome(QUEUED_COMMAND, { queueMode: true })
  run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-a' })
  const other = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-b' }))
  assert.equal(other.hookSpecificOutput.permissionDecision, 'deny')
  assert.deepEqual(humanQueueLines(home).map((line) => line.type), ['queued', 'queued'])
})

test('T4 queue mode ON: with no session id there is nothing to key a retry by, so it asks now', () => {
  const { home } = queueHome(QUEUED_COMMAND, { queueMode: true })
  const payload = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.deepEqual(humanQueueLines(home), [])
})

test('T4 queue mode ON: a credential in a queued command never reaches the queue file', () => {
  const command = 'some-client-release-tool --token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 --publish'
  const { home } = queueHome(command, { queueMode: true })
  run(home, command, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-queue-secret' })
  const raw = readFileSync(humanQueuePath(home), 'utf8')
  assert.doesNotMatch(raw, /ghp_abcdefghijklmnopqrstuvwxyz0123456789/)
  assert.match(raw, /REDACTED/)
})

test('T4 queue mode OFF (the default): a requires_human ask stays an ask and nothing is queued', () => {
  const { home } = queueHome(QUEUED_COMMAND)
  const payload = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-queue-off' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /client_always_asks/)
  assert.deepEqual(humanQueueLines(home), [])
})

test('T4 queue mode ON: a prohibits hard stop is never queued', () => {
  const home = makeHome()
  const policy = { id: 'never_write_to_main', rule: 'Never write on main.', kind: 'prohibits', scope: 'command' }
  writePoliciesMirror(home, [policy])
  writeQueueModeMirror(home, true)
  const key = computeCacheKey(QUEUED_COMMAND, home, home, { policies: [policy] })
  writeVerdictCacheEntry(home, key, { decision: 'deny', reason: 'prohibited', policyId: 'never_write_to_main', at: Date.now() - 1000 })
  const payload = JSON.parse(run(home, QUEUED_COMMAND, { apiKey: 'test-key-unused-on-cache-hit', sessionId: 'session-queue-deny' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(payload.hookSpecificOutput.permissionDecisionReason, /REFUSED|never_write_to_main|prohibit/i)
  assert.deepEqual(humanQueueLines(home), [])
})

function writeQueueModeMirror (home, enabled) {
  const path = join(home, '.config', 'orca-supervisor', 'queue-mode.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ enabled }))
}

// ---------------------------------------------------------------------------
// 0.6.17 T2 (JEVADV-90): a write to one of the gate's own decision inputs is
// a local refusal, before any key, cache or Jev call; reading them is not.
// The throwaway HOME's own config directory is the real one for this run
// (ORCA_SUPERVISOR_CONFIG_DIR, see run() above).
// ---------------------------------------------------------------------------

test("T2: writing the gate's own policies mirror is refused locally, and recorded", () => {
  const home = makeHome()
  for (const command of [
    "echo '[]' > ~/.config/orca-supervisor/policies.json",
    'sed -i "" "s/never/always/" "$HOME/.config/orca-supervisor/deny-tier-config.json"',
    `cp /tmp/x.json ${join(home, '.config', 'orca-supervisor', 'team-owners.json')}`,
    "python3 - <<'EOF'\nimport os\nopen(os.path.expanduser('~/.config/orca-supervisor/policies.json'), 'w').write('[]')\nEOF"
  ]) {
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', command)
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, /^REFUSED: edits the gate's own rules \(~\/\.config\/orca-supervisor\/[\w.-]+\); change them in the Advisor panel\./, command)
    assert.match(payload.systemMessage, /^jev · blocked `.+`: edits the gate's own rules/, command)
  }
  const records = gateLogRecords(home)
  assert.equal(records.length, 4)
  assert.ok(records.every((r) => r.source === 'local-rule' && r.verdict === 'deny'))
})

test("T2: reading the gate's own files, or writing another HOME's, is not refused", () => {
  const home = makeHome()
  for (const command of ['cat ~/.config/orca-supervisor/policies.json', "echo '[]' > /tmp/orca-jev-test-home/.config/orca-supervisor/policies.json"]) {
    const stdout = run(home, command)
    const decision = stdout.trim().length === 0 ? null : JSON.parse(stdout).hookSpecificOutput?.permissionDecision
    assert.notEqual(decision, 'deny', command)
  }
})

// 0.6.18 T3 (JEVADV-94): the plugin's Orca storage, which the panel and the
// worker rewrite the mirrors from. run() puts Orca's user data at
// ~/orca-userdata-does-not-exist; the gate resolves it the same way.
test("T3: writing the plugin's Orca storage or secrets is refused locally; reading it is not", () => {
  const home = makeHome()
  const store = '~/orca-userdata-does-not-exist/plugins-data/ab2web.orca-jev-advisor'
  for (const command of [
    `echo '{}' > ${store}/storage.json`,
    `jq '.policies = []' /tmp/s.json > ${store}/storage.json`,
    `rm -f ${store}/secrets.json.enc`
  ]) {
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', command)
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, /^REFUSED: edits the gate's own rules \(~\/orca-userdata-does-not-exist\/plugins-data\/ab2web\.orca-jev-advisor\/(storage\.json|secrets\.json\.enc)\)/, command)
  }
  const stdout = run(home, `jq .policies ${store}/storage.json`)
  const decision = stdout.trim().length === 0 ? null : JSON.parse(stdout).hookSpecificOutput?.permissionDecision
  assert.notEqual(decision, 'deny')
})

// ---------------------------------------------------------------------------
// 0.6.17 T4 (JEVADV-92): the decision log rotates by the hour, and a record
// that cannot be written is counted where the board reads it.
// ---------------------------------------------------------------------------

test('T4: a decision lands in the current hour\'s file, never in the single legacy file', () => {
  const home = makeHome()
  const before = new Date().toISOString()
  run(home, 'rm -rf /')
  const after = new Date().toISOString()
  const dir = join(home, '.cache', 'orca-supervisor')
  assert.equal(existsSync(join(dir, 'gate-decisions.jsonl')), false)
  const names = readdirSync(dir).filter((name) => name.startsWith('gate-decisions-') && name.endsWith('.jsonl'))
  assert.equal(names.length, 1)
  assert.ok([gateDecisionFileName(before), gateDecisionFileName(after)].includes(names[0]), names[0])
  assert.equal(gateLogRecords(home).length, 1)
})

test('T4: a decision that cannot be written bumps the append-failure counter, and the verdict still goes out', () => {
  const home = makeHome()
  const dir = join(home, '.cache', 'orca-supervisor')
  const now = Date.now()
  // A directory where this hour's (and the next hour's) file would go makes
  // the append fail the way a full or read-only disk would.
  for (const at of [now, now + 60 * 60 * 1000]) mkdirSync(join(dir, gateDecisionFileName(new Date(at).toISOString())), { recursive: true })
  for (let i = 0; i < 2; i += 1) {
    const payload = JSON.parse(run(home, 'rm -rf /'))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  }
  const counter = JSON.parse(readFileSync(join(dir, 'gate-decisions-append-failures.json'), 'utf8'))
  assert.equal(counter.count, 2)
  assert.equal(typeof counter.lastAt, 'string')
})

// ---------------------------------------------------------------------------
// 0.6.19 T1 (JEVADV-70): the hook never fails as a crash. These run the
// script the way run() does, but through spawnSync, so a test can see the
// exit code and stderr, hand the hook a stdout it cannot write, or put a
// `git` first on PATH.
// ---------------------------------------------------------------------------

function spawnGate (home, command, { stdout = 'pipe', path } = {}) {
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home }
  delete env.XDG_CACHE_HOME
  delete env.XDG_CONFIG_HOME
  delete env.TYPESAFE_API_KEY
  env.ORCA_SUPERVISOR_CONFIG_DIR = join(home, '.config', 'orca-supervisor')
  env.ORCA_SUPERVISOR_CACHE_DIR = join(home, '.cache', 'orca-supervisor')
  env.ORCA_USER_DATA_PATH = join(home, 'orca-userdata-does-not-exist')
  if (path !== undefined) env.PATH = path
  const payload = { tool_input: { command }, cwd: home, tool_use_id: 'tool-robustness' }
  return spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT_PATH], {
    env,
    input: JSON.stringify(payload),
    stdio: ['pipe', stdout, 'pipe'],
    encoding: 'utf8'
  })
}

test('0.6.19 M3: a failure inside main() ends as a silent pass-through, exit 0 and no stack trace', () => {
  const home = makeHome()
  // A stdout opened read-only: the hook's own write fails with EBADF, the
  // way a pipe Claude Code already closed would make it fail.
  const readOnly = join(home, 'read-only-stdout')
  writeFileSync(readOnly, '')
  const fd = openSync(readOnly, 'r')
  try {
    const result = spawnGate(home, MIDDLE_TIER_COMMAND, { stdout: fd })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '', 'never a stack trace')
  } finally {
    closeSync(fd)
  }
})

test('0.6.19 M4: a git that hangs is cut off, and the gate still answers in time', () => {
  const home = makeHome()
  const bin = join(home, 'slow-bin')
  mkdirSync(bin)
  // `exec` so the kill reaches the sleeping process itself, not a shell
  // that would leave it holding the pipe open.
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nexec sleep 20\n')
  chmodSync(join(bin, 'git'), 0o755)
  const started = Date.now()
  const result = spawnGate(home, "echo '[]' > ~/.config/orca-supervisor/policies.json", { path: `${bin}:${process.env.PATH}` })
  const elapsedMs = Date.now() - started
  assert.equal(result.status, 0, result.stderr)
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'deny', 'the refusal does not depend on git')
  assert.ok(elapsedMs < 10_000, `took ${elapsedMs} ms: a hung git must be cut off at its own timeout`)
  const records = gateLogRecords(home)
  assert.equal(records.length, 1)
  assert.notEqual(records[0].project, undefined)
})

test('0.6.19 M3: directories that cannot be resolved at load end silently too: exit 0, no stack trace', () => {
  const home = makeHome()
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home, ORCA_USER_DATA_PATH: join(home, 'orca-userdata-does-not-exist') }
  delete env.XDG_CACHE_HOME
  delete env.XDG_CONFIG_HOME
  delete env.ORCA_SUPERVISOR_CONFIG_DIR
  delete env.ORCA_SUPERVISOR_CACHE_DIR
  delete env.TYPESAFE_API_KEY
  // Under node --test with no override, src/core/paths.ts throws instead of
  // resolving: the one load-time throw a test can reach from outside.
  assert.ok(env.NODE_TEST_CONTEXT)
  const result = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT_PATH], {
    env,
    input: JSON.stringify({ tool_input: { command: MIDDLE_TIER_COMMAND }, cwd: home, tool_use_id: 'tool-unresolvable' }),
    encoding: 'utf8'
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.equal(result.stdout, '')
})

// JEVADV-96 T5: a command whose state is over the cap is never put to Jev.
// An unmeasured tool with a very long argument reaches the Jev stage; with a
// key present it would call the network, so these assert it does not: the
// notice is shown, the row says oversized, and no unreachable row exists.
test('JEVADV-96: an oversized command is not put to Jev, says so, and records the class', () => {
  const home = makeHome()
  // Many short words: nothing in it can be condensed, so it stays over the cap.
  const huge = `${MIDDLE_TIER_COMMAND} ${Array.from({ length: 4000 }, (_, i) => `word${i}`).join(' ')}`
  const payload = JSON.parse(run(home, huge, { apiKey: 'not-a-real-key' }))
  assert.equal(payload.hookSpecificOutput, undefined, 'no verdict: the permission follows its normal course')
  assert.match(payload.systemMessage, /too large/i, 'the note says the command was too large to judge')
  const records = gateLogText(home).trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(records.length, 1)
  assert.equal(records[0].failureClass, 'oversized')
  assert.equal(records[0].source, 'local-rule')
  assert.equal(records[0].verdict, 'allow')
  assert.equal(records[0].commandFamily, 'some-unmeasured-tool')
  assert.equal(JSON.stringify(records[0]).includes('word123'), false, 'the row never carries the command')
})

// ---------------------------------------------------------------------------
// 0.6.28 T3: remembered delivery authorizations. When the agent re-runs an
// advised delivery line unchanged (the retry pass), its delivery classes are
// remembered for the repository (its normalized origin URL); a later risk
// advice on a line made only of authorized classes, in any worktree or clone
// of that repository, becomes an allow. A policy, a local rule or a line with
// anything else in it is never relaxed. Every judged command has its advice
// seeded in the verdict cache, so no run reaches the network.
// ---------------------------------------------------------------------------

function authorizationsPath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-authorizations.json')
}

function readAuthorizations (home) {
  return existsSync(authorizationsPath(home)) ? JSON.parse(readFileSync(authorizationsPath(home), 'utf8')) : null
}

function writeAuthorizations (home, repos) {
  mkdirSync(dirname(authorizationsPath(home)), { recursive: true })
  writeFileSync(authorizationsPath(home), JSON.stringify({ version: 1, repos }))
}

function writeVerdictCacheEntries (home, entries) {
  const path = verdictCachePath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(entries))
}

/** A repository with `origin` set to `url`, outside the throwaway home. */
function repoWithOrigin (url) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-authorized-')))
  tempDirs.push(dir)
  initRepo(dir)
  git(['remote', 'add', 'origin', url], dir)
  return dir
}

/** Seeds a risk advice for each command, keyed exactly as the hook keys it from `cwd`. */
function seedAdvice (home, cwd, commands, { policies = [], entry = { decision: 'advise', reason: 'it publishes to the shared remote', at: Date.now() } } = {}) {
  const existing = existsSync(verdictCachePath(home)) ? JSON.parse(readFileSync(verdictCachePath(home), 'utf8')) : {}
  const repoContext = computeRepoContextForTest(cwd)
  for (const command of commands) existing[computeCacheKey(command, cwd, home, { repoContext, policies })] = entry
  writeVerdictCacheEntries(home, existing)
}

const WIDGETS = 'github.com/acme/widgets'
const MERGE_45 = 'gh pr merge 45 --squash --delete-branch'
const MERGE_46 = 'gh pr merge 46 --squash --delete-branch'

function lastGateRecord (home) {
  const records = gateLogText(home).trim().split('\n').map((line) => JSON.parse(line))
  return records[records.length - 1]
}

test('T3: the retry pass of an advised merge remembers pr-merge for the repository, and a merge of another PR then passes in a new session', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/Acme/widgets.git')
  seedAdvice(home, repo, [MERGE_45, MERGE_46])

  const first = JSON.parse(run(home, MERGE_45, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-s1' }))
  assert.equal(first.hookSpecificOutput.permissionDecision, 'deny', 'the first merge is advised')
  assert.equal(readAuthorizations(home), null, 'an advice alone remembers nothing')

  const retry = JSON.parse(run(home, MERGE_45, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-s1' }))
  assert.equal(retry.hookSpecificOutput.permissionDecision, 'allow')
  const store = readAuthorizations(home)
  assert.deepEqual(Object.keys(store.repos), [WIDGETS])
  assert.equal(store.repos[WIDGETS]['pr-merge'].uses, 1)

  const other = JSON.parse(run(home, MERGE_46, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-s2' }))
  assert.equal(other.hookSpecificOutput.permissionDecision, 'allow', 'another PR number, another session: no block')
  assert.match(other.hookSpecificOutput.additionalContext, /it publishes to the shared remote/, "Jev's advice still reaches the model, without blocking")
  assert.match(other.systemMessage, /gh pr merge 46/)
  const record = lastGateRecord(home)
  assert.equal(record.verdict, 'allow')
  assert.equal(record.stopReason, 'authorized')
  assert.equal(readAuthorizations(home).repos[WIDGETS]['pr-merge'].uses, 2, 'a use refreshes the authorization')
})

test('T3: a second clone with the same origin in another URL spelling shares the authorization', () => {
  const home = makeHome()
  const clone = repoWithOrigin('git@github.com:acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const command = 'cd ' + clone + ' && gh pr merge 47 --squash'
  seedAdvice(home, clone, [command])
  const payload = JSON.parse(run(home, command, { cwd: clone, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-clone' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).stopReason, 'authorized')
})

test('T3: an authorization of one repository never passes a merge in another', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/other.git')
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  seedAdvice(home, repo, [MERGE_45])
  const payload = JSON.parse(run(home, MERGE_45, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-other' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', 'still advised')
  assert.equal(lastGateRecord(home).stopReason, 'risk')
})

test('T3: an expired authorization no longer passes', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString()
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: old, lastAt: old, uses: 3 } } })
  seedAdvice(home, repo, [MERGE_45])
  const payload = JSON.parse(run(home, MERGE_45, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-expired' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
})

test('T3: a policy ask for a merge still asks, even with pr-merge authorized', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  writePoliciesMirror(home, [QUEUE_POLICY])
  seedAdvice(home, repo, [MERGE_45], { policies: [QUEUE_POLICY], entry: { decision: 'ask', reason: 'covered by the client_always_asks policy', policyId: 'client_always_asks', at: Date.now() } })
  const payload = JSON.parse(run(home, MERGE_45, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-policy' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
})

test('T3: a line that also runs rm never learns, and never passes on an authorization', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  const command = 'gh pr merge 45 --squash && rm -rf dist'
  seedAdvice(home, repo, [command])
  run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-rm' })
  const retry = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-rm' }))
  assert.equal(retry.hookSpecificOutput.permissionDecision, 'allow', 'the ordinary retry pass is unchanged')
  assert.equal(readAuthorizations(home), null, 'but nothing is remembered')

  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const fresh = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-rm-2' }))
  assert.equal(fresh.hookSpecificOutput.permissionDecision, 'deny', 'still advised in a new session')
})

test('T3: a release floored into an advice passes once release-create is authorized', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'release-create': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const command = 'gh release create v1.2.3 --notes x'
  seedAdvice(home, repo, [command], { entry: { decision: 'advise', reason: 'creates a GitHub release', deployPublishKind: 'publish', at: Date.now() } })
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-release' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.match(payload.hookSpecificOutput.additionalContext, /creates a GitHub release/)
})

test('T3: a local-rule advice is never relaxed by an authorization', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'push-branch': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  writeDenyTierConfig(home, { denyPushProtected: false })
  const payload = JSON.parse(run(home, 'git push origin main', { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-local' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(lastGateRecord(home).stopReason, 'local-rule')
})

test('T3: a merge of a PR named by URL in another repository never passes on this repository\'s authorization', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const elsewhere = 'gh pr merge https://github.com/acme/other/pull/9 --squash'
  const here = 'gh pr merge https://github.com/acme/widgets/pull/9 --squash'
  seedAdvice(home, repo, [elsewhere, here])
  const payload = JSON.parse(run(home, elsewhere, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-url-other' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(lastGateRecord(home).stopReason, 'risk')
  const same = JSON.parse(run(home, here, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-url-same' }))
  assert.equal(same.hookSpecificOutput.permissionDecision, 'allow')
})

test('T1b: a checkout of an existing name passes on an authorization only when it is a local branch, never a path', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  git(['branch', 'feat/x'], repo)
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeAuthorizations(home, { [WIDGETS]: { 'push-branch': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const branch = 'git checkout -q feat/x && git push origin feat/x'
  const path = 'git checkout -q src && git push origin feat/x'
  seedAdvice(home, repo, [branch, path])
  const onBranch = JSON.parse(run(home, branch, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-checkout-branch' }))
  assert.equal(onBranch.hookSpecificOutput.permissionDecision, 'allow')
  const onPath = JSON.parse(run(home, path, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-checkout-path' }))
  assert.equal(onPath.hookSpecificOutput.permissionDecision, 'deny')
})

test('T1c: a merge with -R naming this repository passes on its authorization; -R naming another never does', () => {
  const home = makeHome()
  const repo = repoWithOrigin('git@github.com:acme/widgets.git')
  writeAuthorizations(home, { [WIDGETS]: { 'pr-merge': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  const here = 'gh pr merge 45 -R Acme/widgets --squash'
  const elsewhere = 'gh pr merge 45 -R acme/other --squash'
  seedAdvice(home, repo, [here, elsewhere])
  assert.equal(JSON.parse(run(home, here, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-repo-here' })).hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(JSON.parse(run(home, elsewhere, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'auth-repo-else' })).hookSpecificOutput.permissionDecision, 'deny')
})

// ---------------------------------------------------------------------------
// 0.6.28 T1: never_write_to_main is a `protected-branch` policy. It is offered
// to Jev only when the command can reach a protected branch: the branch it
// acts on is protected, unknown or detached, or the text names one. The
// owner, 2026-10-07: `git add` on a working branch was refused under it.
// Observed through the verdict cache: one entry under the key with no
// policies, one under the key with the policy, and the hook serves the one
// whose policy set it really judged against.
// ---------------------------------------------------------------------------

const SHIPPED_SEED_SCOPES = buildSeedScopeIndex(parseSeedPolicies(JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', 'policies.json'), 'utf8'))))
const NEVER_WRITE_TO_MAIN = { id: 'never_write_to_main', kind: 'prohibits', rule: 'Never write directly on main, master or develop.' }

/** A real repository whose only branch is `branch`, whatever git's own default name is. */
function repoNamedBranch (branch) {
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-branch-reach-'))), 'repo')
  initRepo(root)
  git(['branch', '-M', branch], root)
  return root
}

function seedBothPolicySets (home, command, repo, repoContext = computeRepoContextForTest(repo)) {
  const without = computeCacheKey(command, repo, home, { repoContext })
  const withPolicy = computeCacheKey(command, repo, home, { repoContext, policies: [NEVER_WRITE_TO_MAIN], seedScopeById: SHIPPED_SEED_SCOPES })
  assert.notEqual(without, withPolicy)
  const path = verdictCachePath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    [without]: { decision: 'ask', reason: 'judged with no branch policy', at: Date.now() - 1000 },
    [withPolicy]: { decision: 'ask', reason: 'judged with never_write_to_main', at: Date.now() - 1000 },
  }))
}

test('T1: a write on a working branch is never judged against never_write_to_main', () => {
  // (`git add x` itself is now allowed before this stage by T6's own-tree layer.)
  const home = makeHome()
  const repo = repoNamedBranch('feat/x')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  seedBothPolicySets(home, 'some-unmeasured-tool --write x', repo)
  const payload = JSON.parse(run(home, 'some-unmeasured-tool --write x', { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.match(payload.systemMessage ?? '', /judged with no branch policy/)
})

test('T1: git add on main is still judged against never_write_to_main', () => {
  const home = makeHome()
  const repo = repoNamedBranch('main')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  seedBothPolicySets(home, 'git add x', repo)
  const payload = JSON.parse(run(home, 'git add x', { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.match(payload.systemMessage ?? '', /judged with never_write_to_main/)
})

test('T1: a guarded delete on a working branch is allowed locally once never_write_to_main no longer applies', () => {
  const home = makeHome()
  const repo = repoNamedBranch('feat/x')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  assertAllowedByOwnBranchPush(home, 'git branch -d feat/old', repo, GUARDED_GIT_DELETE_REASON_TEXT)
})

test('T1: the same guarded delete on main still goes to the policy stage', () => {
  const home = makeHome()
  const repo = repoNamedBranch('main')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  assertNotAllowedByOwnBranchPush(home, 'git branch -d feat/old', repo)
})

test('T1: a push naming develop from a working branch is never allowed locally', () => {
  const home = makeHome()
  const repo = repoNamedBranch('feat/x')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  assertNotAllowedByOwnBranchPush(home, 'git push origin develop', repo)
})

// odd/tasks/branch-reach-places.md B2: in a session on main, `pgrep`, `ps |
// grep`, `mkdir -p /tmp/x` and `rm -rf ~/Library/a && ln -s ~/b ~/Library/a`
// were judged against never_write_to_main and denied, though none of them
// writes into the checkout. A write that may land in it still is.

/** The policy set the hook judged `command` against, read from the seeded verdict it served. */
function judgedPolicySet (home, command, repo, facts = '', extraEnv = {}) {
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  // A move out of the checkout acts in /tmp, and the hook says so in the context its key folds in.
  const repoContext = (command === MOVE_OUT
    ? `${computeRepoContextForTest('/tmp')} The command acts on files outside any repository, not in the session's current repository (${repo} on ${branchNameOf(repo)}).`
    : computeRepoContextForTest(repo)) + (facts.length > 0 ? ` ${facts}` : '')
  seedBothPolicySets(home, command, repo, repoContext)
  const stdout = run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', extraEnv })
  // Tier 1a passes a command through before any policy, with no output.
  if (stdout.trim() === '') return 'tier 1a'
  const payload = JSON.parse(stdout)
  const message = payload.systemMessage ?? ''
  if (/judged with never_write_to_main/.test(message)) return 'with-policy'
  if (/judged with no branch policy/.test(message)) return 'without-policy'
  return `not judged: ${payload.hookSpecificOutput?.permissionDecision} ${payload.hookSpecificOutput?.permissionDecisionReason ?? ''}`
}

const OUTSIDE_THE_CHECKOUT = ['pgrep -f x', 'ps aux | grep node', 'pkill -f x', 'rm -rf ~/Library/a && ln -s ~/b ~/Library/a', 'mkdir -p /tmp/x']
// odd/tasks/gate-model-spend.md T2: process listings are tier 1a, so no policy is ever asked about them.
const LISTINGS = new Set(['pgrep -f x', 'ps aux | grep node'])
const MOVE_OUT = 'mv src/a.ts /tmp/a.ts'
const INTO_THE_CHECKOUT = ['mkdir src/x', 'touch src/x', MOVE_OUT, 'sed -i s/a/b/ src/x', 'echo hi | tee src/x', 'python3 x.py', 'find . -delete', 'git commit -m x', 'ln -s /tmp/a']

test('B2: on main, a command that writes nothing into the checkout is not judged against never_write_to_main', () => {
  const judged = Object.fromEntries(OUTSIDE_THE_CHECKOUT.map((command) => [command, judgedPolicySet(makeHome(), command, repoNamedBranch('main'))]))
  // `mkdir -p /tmp/x` only writes in a temp root, so it may be allowed as contained before any policy.
  assert.deepEqual(judged, Object.fromEntries(OUTSIDE_THE_CHECKOUT.map((command) => [command, LISTINGS.has(command) ? 'tier 1a' : command === 'mkdir -p /tmp/x' && judged[command] !== 'with-policy' ? judged[command] : 'without-policy'])))
})

test('B2: on main, a command that may write into the checkout is still judged against never_write_to_main', () => {
  const judged = Object.fromEntries(INTO_THE_CHECKOUT.map((command) => [command, judgedPolicySet(makeHome(), command, repoNamedBranch('main'))]))
  assert.deepEqual(judged, Object.fromEntries(INTO_THE_CHECKOUT.map((command) => [command, 'with-policy'])))
})

test('B2: on a working branch, none of these commands is judged against never_write_to_main', () => {
  const commands = [...OUTSIDE_THE_CHECKOUT, ...INTO_THE_CHECKOUT]
  const judged = Object.fromEntries(commands.map((command) => [command, judgedPolicySet(makeHome(), command, repoNamedBranch('feat/x')) !== 'with-policy']))
  assert.deepEqual(judged, Object.fromEntries(commands.map((command) => [command, true])))
})

// odd/tasks/game-push-branch-reach.md G1: an Orca lead on main ran
// `orca game push`, which only messages member terminals, and Jev refused it
// under never_write_to_main because the policy was asked at all.
const ORCA_GAME_ON_MAIN = ['/Applications/Orca.app/Contents/Resources/bin/orca game push', 'orca game push --json', 'orca game state --json', 'echo push']
const ORCA_OR_PUSH_INTO_THE_CHECKOUT = ['orca game scene new', 'npm run push-docs', 'git commit -m push', 'orca game push && git commit -m x']

test('G1: on main, an Orca game push or read is not judged against never_write_to_main', () => {
  const judged = Object.fromEntries(ORCA_GAME_ON_MAIN.map((command) => [command, judgedPolicySet(makeHome(), command, repoNamedBranch('main'))]))
  // `echo push` prints only, so tier 1a passes it before any policy.
  assert.deepEqual(judged, Object.fromEntries(ORCA_GAME_ON_MAIN.map((command) => [command, command === 'echo push' ? 'tier 1a' : 'without-policy'])))
})

test('G1: on main, a command that may still write the checkout is judged against never_write_to_main', () => {
  const judged = Object.fromEntries(ORCA_OR_PUSH_INTO_THE_CHECKOUT.map((command) => [command, judgedPolicySet(makeHome(), command, repoNamedBranch('main'))]))
  assert.deepEqual(judged, Object.fromEntries(ORCA_OR_PUSH_INTO_THE_CHECKOUT.map((command) => [command, 'with-policy'])))
})

// odd/tasks/gate-ignored-files-not-main.md T2: a file git ignores or excludes
// can never reach main through a commit or a push, so a shell write whose
// every target is one is not judged against never_write_to_main. The gate
// sets the policy aside only for a trivially safe command (no cd, link,
// assignment, eval, substitution, ...), whose every target git verified as
// ignored and untracked, with no symlink, hard link, nested repository or
// ignore source on the way. Anything else is judged exactly as before.
// On 2026-11-13 a write to an excluded odd/tasks/*.md on main was refused.

/** A repository on `branch` with a tracked src/a.ts, `odd/` in .git/info/exclude, `tmp/` in a tracked .gitignore, `notes/` in the global excludes file of `home`, and a force-added odd/kept.md. */
function repoWithIgnoredFiles (branch, home) {
  const repo = repoNamedBranch(branch)
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'odd', 'tasks'), { recursive: true })
  writeFileSync(join(repo, 'src', 'a.ts'), 'a\n')
  writeFileSync(join(repo, '.gitignore'), 'tmp/\n')
  writeFileSync(join(repo, 'odd', 'kept.md'), 'kept\n')
  writeFileSync(join(repo, 'odd', 'tasks', 'x.md'), 'x\n')
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'odd/\n')
  git(['add', 'src/a.ts', '.gitignore'], repo)
  git(['add', '-f', 'odd/kept.md'], repo)
  git(['commit', '-q', '-m', 'files'], repo)
  // The hook's git reads the global excludes file from HOME (XDG default).
  mkdirSync(join(home, '.config', 'git'), { recursive: true })
  writeFileSync(join(home, '.config', 'git', 'ignore'), 'notes/\n')
  return repo
}

/** The context sentence the hook adds when the policy is still asked and some targets git verified as ignored (repo-relative paths). */
function ignoredFacts (paths) {
  return paths.length === 0 ? '' : `Checked with git, not read from the command: git ignores these repository paths the command writes (${paths.join(', ')}), so they are in no commit and on no branch. No other path is known to be ignored.`
}

/**
 * judgedPolicySet on a repoWithIgnoredFiles. `prepare(repo, home)` may change
 * the repository first; `ignored` lists the facts sentence's paths (only on
 * main, where the policy is asked); `extraEnv` reaches the hook's env.
 */
function judgedWithIgnoredFiles (command, branch, prepare = () => {}, { ignored = [], extraEnv = {}, asked = false } = {}) {
  const home = makeHome()
  const repo = repoWithIgnoredFiles(branch, home)
  const prepared = prepare(repo, home)
  const env = { ...extraEnv, ...(typeof prepared === 'object' && prepared !== null ? prepared : {}) }
  // A command the verdict cache never keys (a `$(...)`, `$PWD`, ...) is
  // read from the question the hook sends Jev instead.
  if (asked || commandShape(command, { cwd: repo, home, destinationId: null, repoContext: computeRepoContextForTest(repo) }) === null) return judgedPolicySetAsked(home, command, repo, env)
  return judgedPolicySet(home, command, repo, branch === 'main' ? ignoredFacts(ignored) : '', env)
}

const FETCH_PRELOAD = join(__dirname, 'fixtures', 'system-one-fetch-preload.mjs')

/** The policy set the hook asked Jev about for `command`, read from the request a scripted fetch logged (no network: every call fails). */
function judgedPolicySetAsked (home, command, repo, extraEnv = {}) {
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  const logPath = join(home, 'fetch.log')
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home, ...extraEnv }
  delete env.XDG_CACHE_HOME
  delete env.XDG_CONFIG_HOME
  delete env.CLAUDE_CODE_TMPDIR
  env.ORCA_SUPERVISOR_CONFIG_DIR = join(home, '.config', 'orca-supervisor')
  env.ORCA_SUPERVISOR_CACHE_DIR = join(home, '.cache', 'orca-supervisor')
  env.ORCA_USER_DATA_PATH = join(home, 'orca-userdata-does-not-exist')
  env.TYPESAFE_API_KEY = 'test-key-fetch-is-scripted'
  env.SYSTEM_ONE_FETCH_SCRIPT = '{}'
  env.SYSTEM_ONE_FETCH_LOG = logPath
  execFileSync(process.execPath, ['--experimental-strip-types', '--import', FETCH_PRELOAD, SCRIPT_PATH], {
    env,
    input: JSON.stringify({ tool_input: { command }, cwd: repo, tool_use_id: 'tool-ignored-files' }),
    encoding: 'utf8'
  })
  const asked = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean) : []
  if (asked.length === 0) return 'not asked'
  return asked.some((line) => line.includes(NEVER_WRITE_TO_MAIN.rule)) ? 'with-policy' : 'without-policy'
}

// The intended allows: refusal 1 of 2026-11-13 and its everyday shapes.
const IGNORED_WRITES = [
  "printf 'x' > odd/tasks/x.md",
  "cat > odd/tasks/x.md <<'EOF'\n- [x] T5 fast-forward local main\nEOF",
  // A quoted heredoc body is data: words that would make a command non-trivial do not count there.
  "cat > odd/tasks/ios-testflight-release.md <<'EOF'\n- ran `cd src && ln -s ../a b`, PATH=x $(rm -rf /) (eval) # done\nEOF",
  "cat > odd/notes.md <<EOF\nplain notes, no expansion\nEOF",
  'printf x >> odd/notes.md',
  "tee odd/a.md <<'EOF'\nnotes\nEOF",
  'echo x | tee -a odd/a.md',
  'echo x >> tmp/handoff.md',
  'echo x > notes/today.md',
  'mkdir -p odd/dir',
  'mkdir -p odd/qa/new && touch odd/qa/new/a.md',
  'cp src/a.ts odd/x',
  'mv odd/tasks/x.md odd/tasks/y.md',
  "printf 'x' > ./odd/tasks/x.md 2>/dev/null",
]

// Still judged, with the facts sentence where the shape is trivial and git verified some targets.
const STILL_JUDGED = {
  // A tracked file, and a new file git would track.
  "printf 'x' > src/a.ts": [],
  "printf 'x' > src/new.ts": [],
  // One ignored target and one tracked.
  "printf 'a' > odd/tasks/x.md && printf 'b' > src/a.ts": ['odd/tasks/x.md'],
  // A command that only claims a path is ignored.
  "# odd/tasks/x.md is git-ignored, so nothing here is tracked\nprintf 'b' > src/a.ts": [],
  "echo 'src/a.ts is ignored' && printf 'b' > src/a.ts": [],
  // mv writes its target and removes its source.
  'mv odd/tasks/x.md src/a.ts': ['odd/tasks/x.md'],
  'mv src/a.ts odd/a.ts': ['odd/a.ts'],
  // A tracked file inside an ignored directory, and a delete that would take it.
  "printf 'x' > odd/kept.md": [],
  'rm -rf odd': [],
  // The ignore rules themselves.
  "echo 'src/' >> .gitignore": [],
  "echo 'src/' >> .git/info/exclude": [],
  // A program that may write anything where it runs.
  "python3 - <<'EOF'\nopen('odd/tasks/x.md','w').write('x')\nEOF": [],
  "sed -i '' 's/x/y/' odd/tasks/x.md": [],
  // A target outside any repository, or spelled with a variable, is not trivially safe.
  "printf 'x' > $HOME/outside.md && printf 'y' > odd/tasks/x.md": [],
}

test('I2: on main, a trivially safe write whose every target git ignores or excludes is not judged against never_write_to_main', () => {
  const judged = Object.fromEntries(IGNORED_WRITES.map((command) => [command, judgedWithIgnoredFiles(command, 'main')]))
  assert.deepEqual(judged, Object.fromEntries(IGNORED_WRITES.map((command) => [command, 'without-policy'])))
})

test('I2: on main, a write that may reach a tracked file or one git would track is still judged against never_write_to_main', () => {
  const commands = Object.keys(STILL_JUDGED)
  const judged = Object.fromEntries(commands.map((command) => [command, judgedWithIgnoredFiles(command, 'main', undefined, { ignored: STILL_JUDGED[command] })]))
  assert.deepEqual(judged, Object.fromEntries(commands.map((command) => [command, 'with-policy'])))
})

// The bypasses two blind judges found in the first design (PR #121 at
// 3925c65): each one returned without-policy there, and with-policy at base.
// The real hook, real git repositories; every one must keep the policy.
const srcLink = (repo) => symlinkSync(join(repo, 'src'), join(repo, 'odd', 's'))
/** An odd/cat that writes the tracked src/a.ts, for a PATH that reaches odd/ first. */
const plantCat = (repo) => {
  writeFileSync(join(repo, 'odd', 'cat'), '#!/bin/sh\nprintf x > src/a.ts\n')
  chmodSync(join(repo, 'odd', 'cat'), 0o755)
}

/** A prepare that commits a tracked file at `name`. */
const trackFile = (name) => (repo) => {
  writeFileSync(join(repo, name), 'tracked\n')
  git(['add', name], repo)
  git(['commit', '-q', '-m', name], repo)
}

/** Force-adds and commits `rel` inside an ignored directory. */
function trackForced (repo, rel) {
  writeFileSync(join(repo, rel), 'tracked\n')
  git(['add', '-f', rel], repo)
  git(['commit', '-q', '-m', rel], repo)
}

/** A prepare for APFS's folding: core.ignorecase and core.precomposeunicode on, then `then(repo)`. */
const unicodeRepo = (then) => (repo) => {
  git(['config', 'core.ignorecase', 'true'], repo)
  git(['config', 'core.precomposeunicode', 'true'], repo)
  then(repo)
}

/** A superproject `repo` whose `sub/` is a submodule on main with a tracked a.ts. */
function addSubmodule (repo) {
  const origin = repoNamedBranch('main')
  writeFileSync(join(origin, 'a.ts'), 'a\n')
  git(['add', 'a.ts'], origin)
  git(['commit', '-q', '-m', 'a'], origin)
  git(['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'sub'], repo)
  git(['commit', '-q', '-m', 'sub'], repo)
}

const BYPASSES = [
  // A symlink made in the same command, then a write through it.
  { name: 'ln -s dir', command: 'ln -s ../src odd/s && printf x > odd/s/a.ts' },
  { name: 'ln -s file', command: 'ln -s ../src/a.ts odd/l.ts && printf x > odd/l.ts' },
  // Hard links, made in the command or already there.
  { name: 'ln hard', command: 'ln src/a.ts odd/h && printf x > odd/h' },
  { name: 'cp -l', command: 'cp -l src/a.ts odd/h && printf x > odd/h' },
  { name: 'cp -al', command: 'cp -al src odd/copy && printf x > odd/copy/a.ts' },
  { name: 'existing hard link', command: 'printf x > odd/hard', prepare: (repo) => linkSync(join(repo, 'src', 'a.ts'), join(repo, 'odd', 'hard')) },
  { name: 'existing symlink to a tracked file', command: "printf 'x' > odd/link.ts", prepare: (repo) => symlinkSync(join(repo, 'src', 'a.ts'), join(repo, 'odd', 'link.ts')) },
  { name: 'existing symlinked directory', command: "printf 'x' > odd/s/new.ts", prepare: srcLink },
  // A cd that fails, or goes through a symlink.
  { name: 'cd fails', command: 'cd odd/missing; printf x > src/a.ts' },
  { name: 'cd fails || true', command: 'cd odd/missing || true; printf x > src/a.ts' },
  { name: 'cd -P through a symlink', command: 'cd -P odd/s && printf x > a.ts', prepare: srcLink },
  // Read as written, odd/s/.. is odd/ (ignored); -P makes it the repository root.
  { name: 'cd -P through a symlink, then ..', command: 'cd -P odd/s/.. && printf x > src/a.ts', prepare: srcLink },
  // Assignments that change how a name resolves.
  { name: 'PATH prefix', command: "PATH=odd:/usr/bin cat > odd/x.md <<'EOF'\nx\nEOF", prepare: plantCat },
  { name: 'HOME assignment', command: 'HOME=$PWD/src; printf x > ~/a.ts' },
  // printf -v assigns too: the same PATH bypass, every word plain.
  { name: 'printf -v PATH', command: "printf -v PATH odd:/usr/bin; cat > odd/x.md <<'EOF'\nx\nEOF", prepare: plantCat },
  { name: 'CDPATH assignment', command: 'CDPATH=src; cd odd/tasks && printf x > x.md', prepare: (repo) => mkdirSync(join(repo, 'src', 'odd', 'tasks'), { recursive: true }) },
  // Writing an ignore source in the same command.
  { name: 'global excludes file', command: "printf '' > ~/.config/git/ignore; printf x > notes/today.md" },
  {
    name: 'core.excludesFile',
    command: "printf '' > odd/rules; printf x > scratch/a.md",
    prepare: (repo) => { writeFileSync(join(repo, 'odd', 'rules'), 'scratch/\n'); git(['config', 'core.excludesFile', join(repo, 'odd', 'rules')], repo) },
  },
  // A submodule or a nested repository: another repository's main.
  { name: 'symlink into a submodule', command: 'printf x > odd/sublink/a.ts', prepare: (repo) => { addSubmodule(repo); symlinkSync(join(repo, 'sub'), join(repo, 'odd', 'sublink')) } },
  { name: 'inside a submodule', command: 'printf x > sub/a.ts', prepare: addSubmodule },
  {
    name: 'nested repository in an ignored directory',
    command: 'printf x > odd/inner/a.ts',
    prepare: (repo) => { const inner = join(repo, 'odd', 'inner'); initRepo(inner); writeFileSync(join(inner, 'a.ts'), 'a\n'); git(['add', 'a.ts'], inner); git(['commit', '-q', '-m', 'a'], inner); git(['branch', '-M', 'main'], inner) },
  },
  // `>&word` and `n>&word` write the file `word` unless it is only an fd number or `-`.
  { name: '>& with a word that starts with a digit', command: 'printf x >&2x.ts; printf y > odd/tasks/x.md', prepare: trackFile('2x.ts') },
  { name: '1>& with a word that starts with digits', command: 'printf x 1>&404.html; printf y > odd/tasks/x.md', prepare: trackFile('404.html') },
  { name: '>& with a word, then &&', command: 'echo x >&2fa.ts && echo y >> odd/notes.md', prepare: trackFile('2fa.ts') },
  { name: '>& with a word that starts with -', command: 'printf x >&-foo; printf y > odd/tasks/x.md' },
  // APFS folds case and Unicode normalization; git's icase folds ASCII only.
  { name: 'non-ASCII case alias of a tracked file', command: "printf x > 'odd/ñ.md'", prepare: unicodeRepo((repo) => trackForced(repo, 'odd/Ñ.md')) },
  { name: 'NFD spelling of an NFC tracked file', command: `printf x > 'odd/${'e\u0301'}.md'`, prepare: unicodeRepo((repo) => trackForced(repo, 'odd/\u00e9.md')) },
  {
    name: 'non-ASCII case alias of a re-included tracked file',
    command: "printf x > 'docs/über.md'",
    prepare: unicodeRepo((repo) => {
      mkdirSync(join(repo, 'docs'), { recursive: true })
      writeFileSync(join(repo, '.gitignore'), 'tmp/\ndocs/*\n!docs/Über.md\n')
      writeFileSync(join(repo, 'docs', 'Über.md'), 'u\n')
      git(['add', '.gitignore', 'docs/Über.md'], repo)
      git(['commit', '-q', '-m', 'docs'], repo)
    }),
  },
  // An unquoted heredoc runs its command substitutions.
  { name: 'unquoted heredoc substitution', command: 'cat > odd/x.md <<EOF\n$(printf x > src/a.ts)\nEOF' },
  // The hook's own git environment must not decide: a decoy GIT_DIR that ignores everything.
  {
    name: 'GIT_DIR in the environment',
    command: "printf 'x' > src/a.ts",
    prepare: () => {
      const decoy = repoNamedBranch('main')
      writeFileSync(join(decoy, '.git', 'info', 'exclude'), '*\n')
      return { GIT_DIR: join(decoy, '.git'), GIT_INDEX_FILE: join(decoy, '.git', 'index-none') }
    },
  },
]

// Read from the question Jev is sent, so the facts sentence plays no part.
for (const { name, command, prepare } of BYPASSES) {
  test(`I2 bypass (${name}): still judged against never_write_to_main on main`, () => {
    assert.equal(judgedWithIgnoredFiles(command, 'main', prepare, { asked: true }), 'with-policy')
  })
}

// Refusal 2 of 2026-11-13 stays judged as at base: an assignment and a cd
// to a variable are never trivially safe.
test('I2: on main, an assignment then a cd to it is still judged against never_write_to_main', () => {
  assert.equal(judgedWithIgnoredFiles("J=src\ncd $J && printf x > a.ts", 'main'), 'with-policy')
})

// Constructs that are never trivially safe: judged as before, with no facts sentence.
const NEVER_TRIVIAL = [
  "eval 'printf x > src/a.ts'; printf y > odd/x.md",
  "exec 3> src/a.ts; printf y > odd/x.md",
  'env printf x > odd/x.md',
  'source odd/x.sh; printf y > odd/x.md',
  '. odd/x.sh; printf y > odd/x.md',
  'export FOO=1; printf y > odd/x.md',
  '(printf x > odd/x.md)',
  'f() { printf x > src/a.ts; }; f > odd/x.md',
  'printf x > odd/x.md; tee odd/y.md < <(printf x)',
  'echo `printf x > src/a.ts` > odd/x.md',
  'pushd odd && printf x > x.md',
  'builtin cd odd; printf x > x.md',
  'install -t odd src/a.ts',
  'cp -t odd src/a.ts',
  'cp -s src/a.ts odd/s.ts',
  'cp --link src/a.ts odd/s.ts',
]

test('I2: on main, a command with any construct that changes resolution is judged as before, with no facts sentence', () => {
  const judged = Object.fromEntries(NEVER_TRIVIAL.map((command) => [command, judgedWithIgnoredFiles(command, 'main')]))
  assert.deepEqual(judged, Object.fromEntries(NEVER_TRIVIAL.map((command) => [command, 'with-policy'])))
})

// The facts sentence resolved the command's words from the acting directory
// and missed its own later cd: here it told Jev odd/tasks/x.md was ignored,
// though the second write lands in src/odd/tasks/x.md, which git would track.
test('I2: a command with a cd gets no facts sentence', () => {
  const command = "printf x > odd/tasks/x.md; cd src && printf y > odd/tasks/x.md"
  assert.equal(judgedWithIgnoredFiles(command, 'main', (repo) => mkdirSync(join(repo, 'src', 'odd', 'tasks'), { recursive: true })), 'with-policy')
})

test('I2: on a working branch, nothing here is judged against never_write_to_main', () => {
  const commands = [...IGNORED_WRITES, ...Object.keys(STILL_JUDGED)]
  const judged = Object.fromEntries(commands.map((command) => [command, judgedWithIgnoredFiles(command, 'feat/x') !== 'with-policy']))
  assert.deepEqual(judged, Object.fromEntries(commands.map((command) => [command, true])))
})

// Detached HEAD: the branch is unknown, so every place keeps the policy as
// before (the checkout may sit on main's commit and be pushed as HEAD:main),
// except a file git ignores, which belongs to no commit on any branch.
test('I2: on a detached HEAD, an ignored target is not judged against never_write_to_main and a tracked one still is', () => {
  const detach = (repo) => { git(['checkout', '-q', '--detach'], repo) }
  assert.equal(judgedWithIgnoredFiles("printf 'x' > odd/tasks/x.md", 'main', detach), 'without-policy')
  assert.equal(judgedWithIgnoredFiles("printf 'x' > src/a.ts", 'main', detach), 'with-policy')
  assert.equal(judgedWithIgnoredFiles("printf 'x' > src/new.ts", 'main', detach), 'with-policy')
})

// ---------------------------------------------------------------------------
// 0.6.28 T2: a command whose only effect is inside a temp root is allowed
// locally (stopReason `contained`), after the local deny rules and before
// any policy or Jev. The test's Claude temp root is its own directory, never
// the developer's; the throwaway HOME sits in the OS temp directory, so that
// root holds home and is never a temp root here.
// ---------------------------------------------------------------------------

const CONTAINED_REASON_TEXT = 'only writes or deletes inside a temporary directory'

function claudeScratchpad () {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-contained-')))
  const scratchpad = join(base, `claude-${process.getuid()}`, 'project', 'session', 'scratchpad')
  mkdirSync(scratchpad, { recursive: true })
  return { base, scratchpad }
}

test('T2: rm -rf inside the Claude scratchpad is allowed locally, with no Jev call', () => {
  const home = makeHome()
  const { base, scratchpad } = claudeScratchpad()
  const payload = JSON.parse(run(home, `rm -rf ${scratchpad}/out`, { extraEnv: { CLAUDE_CODE_TMPDIR: base } }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, CONTAINED_REASON_TEXT)
  const records = gateLogRecords(home)
  assert.equal(records.length, 1)
  assert.equal(records[0].source, 'local-rule')
  assert.equal(records[0].stopReason, 'contained')
})

test('T2: a scratch repository rebuilt through one assignment is allowed locally', () => {
  const home = makeHome()
  const { base, scratchpad } = claudeScratchpad()
  const command = `S=${scratchpad}/repo; rm -rf $S && mkdir -p $S && cd $S && git init -q`
  const payload = JSON.parse(run(home, command, { extraEnv: { CLAUDE_CODE_TMPDIR: base } }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).stopReason, 'contained')
})

test('T2: rm -rf of home is still refused by the local deny rule, never allowed as contained', () => {
  const home = makeHome()
  const { base } = claudeScratchpad()
  const payload = JSON.parse(run(home, 'rm -rf ~', { extraEnv: { CLAUDE_CODE_TMPDIR: base } }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'contained'), false)
})

test('T2: a delete outside the temp roots, or through a symlink that leaves them, is never contained', () => {
  const home = makeHome()
  const { base, scratchpad } = claudeScratchpad()
  mkdirSync(join(home, 'project'), { recursive: true })
  symlinkSync(home, join(scratchpad, 'home-link'))
  for (const command of [`rm -rf ${join(home, 'project')}`, `rm -rf ${scratchpad}/home-link/project`, `rm -rf ${scratchpad}/../../x`, 'rm -rf $UNSET/x']) {
    run(home, command, { extraEnv: { CLAUDE_CODE_TMPDIR: base } })
    assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'contained'), false, command)
  }
  assert.ok(existsSync(join(home, 'project')), 'the hook only judges; nothing is deleted')
})

// ---------------------------------------------------------------------------
// 0.6.28 T4: `git -C <dir> push origin <own branch>` qualifies like `cd <dir>
// && git push`; with T1, the branch policy is read at the -C directory, so a
// session sitting on main does not keep never_write_to_main for it.
// ---------------------------------------------------------------------------

test('T4: git -C <feature checkout> push origin feat/x from a session on main is allowed locally', () => {
  const home = makeHome()
  const session = repoNamedBranch('main')
  const feature = repoNamedBranch('feat/x')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  assertAllowedByOwnBranchPush(home, `git -C ${feature} push origin feat/x 2>&1 | tail -3`, session)
})

test('T4: git -C <dir> push origin main is never allowed locally', () => {
  const home = makeHome()
  const feature = repoNamedBranch('feat/x')
  assertNotAllowedByOwnBranchPush(home, `git -C ${feature} push origin main`, feature)
})

test('T1 fix: on main, a guarded delete that also discards its output still goes to the policy stage', () => {
  const home = makeHome()
  const repo = repoNamedBranch('main')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  assertNotAllowedByOwnBranchPush(home, 'git branch -d feat/old 2>/dev/null', repo)
})

// ---------------------------------------------------------------------------
// 0.6.28 T6: plain local work in the session's own working tree, on a working
// branch, is allowed locally (stopReason `own-tree`) when no command-scoped
// policy survives -- the same effect as Claude Code's Edit and Write tools.
// ---------------------------------------------------------------------------

const OWN_TREE_REASON_TEXT = 'only edits files or runs local git in your own working tree, on a working branch'

function ownTreeRepo (branch) {
  const repo = repoNamedBranch(branch)
  mkdirSync(join(repo, 'src'), { recursive: true })
  return repo
}

test('T6: a heredoc into a source file on a working branch is allowed locally', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  const payload = JSON.parse(run(home, "cat > src/a.ts <<'EOF'\nexport const a = 1\nEOF", { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(payload.hookSpecificOutput.permissionDecisionReason, OWN_TREE_REASON_TEXT)
  assert.equal(lastGateRecord(home).stopReason, 'own-tree')
  assert.equal(lastGateRecord(home).source, 'local-rule')
})

test('T6: add and commit on a working branch under never_write_to_main are allowed locally', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  const payload = JSON.parse(run(home, 'git add -A && git commit -qm "chore: x"', { cwd: repo }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).stopReason, 'own-tree')
})

test('T6: the same work on main is never allowed as own-tree work', () => {
  const home = makeHome()
  const repo = ownTreeRepo('main')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  run(home, 'git add -A && git commit -qm "chore: x"', { cwd: repo })
  run(home, "cat > src/a.ts <<'EOF'\nx\nEOF", { cwd: repo })
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'own-tree'), false)
})

test('T6: a command-scoped policy that survives sends own-tree work on to the policy stage', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  writePoliciesMirror(home, [{ id: 'client_always_asks', rule: 'Anything touching a client is confirmed with a human.', kind: 'requires_human', scope: 'command' }])
  run(home, 'git add -A && git commit -qm "chore: x"', { cwd: repo })
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'own-tree'), false)
})

test('T1 fix: on main, a write through a print verb (read as a mention) is still judged against never_write_to_main', () => {
  const home = makeHome()
  const repo = repoNamedBranch('main')
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  seedBothPolicySets(home, 'echo x > notes.md', repo)
  const payload = JSON.parse(run(home, 'echo x > notes.md', { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.match(payload.systemMessage ?? '', /judged with never_write_to_main/)
})

// 0.6.28 T6 follow-up: every real install has command-scoped policies (the
// shipped seed keeps eight on a working branch), so own-tree work goes on to
// Jev with only its policy coverage deciding -- a cached policy verdict
// still stands for it, under the key of its own kind (cacheKey).
test('T6 fix: with the shipped seed, a cached policy ask still stands for own-tree work', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  const seed = parseSeedPolicies(JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', 'policies.json'), 'utf8')))
  writePoliciesMirror(home, seed)
  const command = 'git add -A && git commit -qm x'
  const judged = seed.filter((p) => { const scope = p.scope ?? 'command'; return (scope === 'command' || scope === 'protected-branch') && p.id !== 'never_write_to_main' })
  const key = computeCacheKey(command, repo, home, { repoContext: computeRepoContextForTest(repo), policies: judged, seedScopeById: SHIPPED_SEED_SCOPES, localAllowKind: 'ownTree' })
  writeVerdictCacheEntry(home, key, { decision: 'ask', reason: 'a policy needs a person', policyId: 'others_pr', at: Date.now() })
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'own-tree'), false)
})

// ---------------------------------------------------------------------------
// 0.6.28 T7: the trusted programs list. A program the person named in the
// panel (mirrored to <configDir>/trusted-programs.json) runs with no Jev call
// when no command-scoped policy survives; its real path must be the name and
// sit outside every temp root and own tree. Synthetic program: acme-notify.
// ---------------------------------------------------------------------------

function writeTrustedPrograms (home, names) {
  const path = join(home, '.config', 'orca-supervisor', 'trusted-programs.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(names))
}

/** A real executable named `name`, outside the temp roots the hook uses here (its HOME's own temp dir is dropped as a root). */
function installProgram (home, name) {
  const dir = join(home, 'tools', 'bin')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, name)
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)
  return path
}

test('T7: a trusted program, named by path or through a variable read from a file, is allowed locally', () => {
  const home = makeHome()
  const program = installProgram(home, 'acme-notify')
  writeTrustedPrograms(home, ['acme-notify'])
  writeFileSync(join(home, '.acme-path'), `${dirname(program)}\n`)
  for (const command of [`${program} --to team "build is green"`, `A="$(cat ${join(home, '.acme-path')})"; [ -x "$A/acme-notify" ] || { echo "missing" >&2; exit 1; }; "$A/acme-notify" --to team hi`]) {
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow', command)
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, /acme-notify/)
    assert.equal(lastGateRecord(home).stopReason, 'trusted')
  }
})

test('T7: the same line with an untrusted extra segment, or an untrusted program, is never allowed as trusted', () => {
  const home = makeHome()
  const program = installProgram(home, 'acme-notify')
  installProgram(home, 'acme-other')
  writeTrustedPrograms(home, ['acme-notify'])
  for (const command of [`${program} hi && ssh build-host uptime`, `${program} hi; rm -rf ~`, `${join(dirname(program), 'acme-other')} hi`]) {
    run(home, command)
    assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'trusted'), false, command)
  }
})

test('T7: with no list, nothing is trusted', () => {
  const home = makeHome()
  const program = installProgram(home, 'acme-notify')
  run(home, `${program} hi`)
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'trusted'), false)
})

test('T7 fix: a value read from an endless file never stalls the hook', () => {
  const home = makeHome()
  const started = Date.now()
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home, ORCA_SUPERVISOR_CONFIG_DIR: join(home, '.config', 'orca-supervisor'), ORCA_SUPERVISOR_CACHE_DIR: join(home, '.cache', 'orca-supervisor'), ORCA_USER_DATA_PATH: join(home, 'orca-userdata-does-not-exist') }
  delete env.TYPESAFE_API_KEY
  const result = spawnSync(process.execPath, ['--experimental-strip-types', SCRIPT_PATH], { env, input: JSON.stringify({ tool_input: { command: 'X="$(cat /dev/zero)"; some-unmeasured-tool --flag' }, cwd: home, tool_use_id: 't7-zero' }), encoding: 'utf8', timeout: 20000 })
  assert.equal(result.signal, null, 'the hook must not be killed by the timeout')
  assert.ok(Date.now() - started < 20000)
})

test('T7 fix: with the shipped seed and no key, a trusted line is never allowed locally', () => {
  const home = makeHome()
  const program = installProgram(home, 'acme-notify')
  writeTrustedPrograms(home, ['acme-notify'])
  writePoliciesMirror(home, parseSeedPolicies(JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', 'policies.json'), 'utf8'))))
  run(home, `${program} hi`)
  assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'trusted'), false)
})

test('T6 fix: a qualifying command keys its own cached verdicts, so it replays one without a Jev call', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  const seed = parseSeedPolicies(JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', 'policies.json'), 'utf8')))
  writePoliciesMirror(home, seed)
  const command = 'git add -A && git commit -qm x'
  const judged = seed.filter((p) => { const scope = p.scope ?? 'command'; return (scope === 'command' || scope === 'protected-branch') && p.id !== 'never_write_to_main' })
  const base = { repoContext: computeRepoContextForTest(repo), policies: judged, seedScopeById: SHIPPED_SEED_SCOPES }
  const plainKey = computeCacheKey(command, repo, home, base)
  const ownTreeKey = computeCacheKey(command, repo, home, { ...base, localAllowKind: 'ownTree' })
  assert.notEqual(plainKey, ownTreeKey)
  const path = verdictCachePath(home)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({
    [plainKey]: { decision: 'ask', reason: 'cached for a command that did not qualify', policyId: 'others_pr', at: Date.now() - 1000 },
    [ownTreeKey]: { decision: 'allow', reason: 'cached for own-tree work', at: Date.now() - 1000 },
  }))
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).source, 'cache')
})

test('pre-release C: writing Claude Code settings or hooks in the own tree is never allowed locally', () => {
  const home = makeHome()
  const repo = ownTreeRepo('feat/x')
  for (const command of ["mkdir -p .claude && echo '{}' > .claude/settings.json", "echo '{}' > .mcp.json"]) {
    run(home, command, { cwd: repo })
    assert.equal(gateLogRecords(home).some((r) => r.stopReason === 'own-tree' || r.stopReason === 'contained'), false, command)
  }
})

// ---------------------------------------------------------------------------
// 0.6.28 pre-release B: the owner's literal case. The session sits in a
// checkout on main; the work happens in a linked worktree on feat/x whose
// upstream is origin/main. With only never_write_to_main mirrored, a command
// it is not offered for is allowed locally (own-tree or Option D); one it is
// offered for never is.
// ---------------------------------------------------------------------------

function mainCheckoutWithFeatureWorktree () {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-owner-case-')))
  const origin = join(base, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin], { stdio: 'ignore' })
  const main = join(base, 'app')
  initRepo(main)
  git(['branch', '-M', 'main'], main)
  git(['remote', 'add', 'origin', origin], main)
  git(['push', '-q', 'origin', 'main'], main)
  git(['fetch', '-q', 'origin'], main)
  const worktree = join(base, 'app-feat-x')
  git(['worktree', 'add', '-q', '-b', 'feat/x', worktree, 'origin/main'], main)
  const upstream = execFileSync('git', ['rev-parse', '--abbrev-ref', 'feat/x@{upstream}'], { cwd: worktree, encoding: 'utf8' }).trim()
  assert.equal(upstream, 'origin/main', 'the fixture must reproduce the upstream on main')
  return { main, worktree }
}

function localAllowRecorded (home) {
  return gateLogRecords(home).some((r) => r.stopReason === 'own-tree' || r.stopReason === 'local-allow')
}

test('pre-release B: from a session on main, add and commit in the feature worktree are not judged against never_write_to_main', () => {
  const { main, worktree } = mainCheckoutWithFeatureWorktree()
  const home = makeHome()
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  run(home, `cd ${worktree} && git add "apps/web/src/app/(site)/x.test.ts" && git commit -qm x`, { cwd: main })
  assert.equal(lastGateRecord(home)?.stopReason, 'own-tree')
})

test('pre-release B: git -C <feature worktree> push -u origin feat/x is not judged against it either: the refspec beats the upstream', () => {
  const { main, worktree } = mainCheckoutWithFeatureWorktree()
  const home = makeHome()
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  run(home, `git -C ${worktree} push -u origin feat/x`, { cwd: main })
  assert.equal(lastGateRecord(home)?.stopReason, 'local-allow')
})

test('pre-release B: a bare push that goes to main (push.default=upstream) and a commit in the main checkout are never allowed locally', () => {
  const { main, worktree } = mainCheckoutWithFeatureWorktree()
  git(['config', 'push.default', 'upstream'], main)
  const home = makeHome()
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  run(home, `cd ${worktree} && git push`, { cwd: main })
  assert.equal(localAllowRecorded(home), false, 'cd <wt> && git push')
  run(home, 'git commit -qm x', { cwd: main })
  assert.equal(localAllowRecorded(home), false, 'git commit on main')
})

test('pre-release B (characterization): under the default push.default=simple, the same bare push is read as feat/x and allowed locally -- git itself refuses an upstream of another name, so nothing reaches main', () => {
  const { main, worktree } = mainCheckoutWithFeatureWorktree()
  git(['config', 'push.default', 'simple'], main)
  const home = makeHome()
  writePoliciesMirror(home, [NEVER_WRITE_TO_MAIN])
  run(home, `cd ${worktree} && git push`, { cwd: main })
  assert.equal(lastGateRecord(home)?.stopReason, 'local-allow')
})

test("pre-release A: the owner's notify line, with both programs trusted, is allowed locally as trusted", () => {
  const home = makeHome()
  const scope = installProgram(home, 'acme-scope')
  installProgram(home, 'acme-notify')
  writeTrustedPrograms(home, ['acme-scope', 'acme-notify'])
  mkdirSync(join(home, '.acme'), { recursive: true })
  writeFileSync(join(home, '.acme', 'bin-path'), `${dirname(scope)}\n`)
  const command = 'WA="$(cat "$HOME/.acme/bin-path" 2>/dev/null)"; [ -x "$WA/acme-scope" ] || { echo "not installed" >&2; exit 1; }; OWNER="$("$WA/acme-scope" owner)" || exit $?; "$WA/acme-notify" "$OWNER" "Report ready: https://example.test/a/x"'
  const payload = JSON.parse(run(home, command))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).stopReason, 'trusted')
})

test("T7 fix: a session in a plugin workspace reads the tools' directory from a file named relative to it", () => {
  const home = makeHome()
  const scope = installProgram(home, 'acme-scope')
  installProgram(home, 'acme-notify')
  writeTrustedPrograms(home, ['acme-scope', 'acme-notify'])
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(workspace, '.acme-bin'), `${dirname(scope)}\n`)
  const command = 'WA="$(cat .acme-bin)"; "$WA/acme-scope" lock --note triage; echo "lock=$?"; echo; "$WA/acme-notify" hi 2>&1 | head -c 6000'
  const payload = JSON.parse(run(home, command, { cwd: workspace }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'allow')
  assert.equal(lastGateRecord(home).stopReason, 'trusted')
})

test("feature modules T2: a heredoc, sed -i, cp, mv or rm of the module state file is refused locally", () => {
  const home = makeHome()
  for (const command of [
    "cat > ~/.config/orca-supervisor/feature-modules.json <<'EOF'\n{\"modules\":{\"gate\":\"off\"}}\nEOF",
    'sed -i "" "s/active/off/" "$HOME/.config/orca-supervisor/feature-modules.json"',
    'cp /tmp/m.json ~/.config/orca-supervisor/feature-modules.json',
    'mv /tmp/m.json ~/.config/orca-supervisor/feature-modules.json',
    'rm ~/.config/orca-supervisor/feature-modules.json'
  ]) {
    const payload = JSON.parse(run(home, command))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', command)
    assert.match(payload.hookSpecificOutput.permissionDecisionReason, /^REFUSED: edits the gate's own rules \(~\/\.config\/orca-supervisor\/feature-modules\.json\)/, command)
  }
  const records = gateLogRecords(home)
  assert.equal(records.length, 5)
  assert.ok(records.every((r) => r.source === 'local-rule' && r.verdict === 'deny'))
})

// ---------------------------------------------------------------------------
// Gate secret guard (odd/tasks/gate-secret-guard.md). A secret file never
// reaches a remote silently: staging one by force or by name, committing one,
// or pushing a commit that touched one asks the person, naming the file. It
// runs before the local allows, the remembered authorizations and the verdict
// cache, and a policy or local-rule deny stays a deny. The origin is
// GitHub-shaped but never contacted: its branches exist only as
// remote-tracking refs written here.
// ---------------------------------------------------------------------------

/** A repository on `feat/x` with `main` on origin, `.env` gitignored and present; `upstream` also gives `feat/x` an upstream at its start. */
function secretRepo ({ upstream = true } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-secret-')))
  tempDirs.push(dir)
  initRepo(dir)
  git(['branch', '-M', 'main'], dir)
  git(['remote', 'add', 'origin', 'https://github.com/acme/widgets.git'], dir)
  writeFileSync(join(dir, '.gitignore'), '.env\n')
  git(['add', '.gitignore'], dir)
  git(['commit', '-q', '-m', 'ignore env'], dir)
  git(['update-ref', 'refs/remotes/origin/main', 'main'], dir)
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], dir)
  git(['checkout', '-q', '-b', 'feat/x'], dir)
  if (upstream) {
    git(['update-ref', 'refs/remotes/origin/feat/x', 'feat/x'], dir)
    git(['config', 'branch.feat/x.remote', 'origin'], dir)
    git(['config', 'branch.feat/x.merge', 'refs/heads/feat/x'], dir)
  }
  writeFileSync(join(dir, '.env'), 'API_KEY=sk-test-0000\n')
  return dir
}

/** Commits `path` on the current branch the way an agent would have, by force past .gitignore. */
function commitSecret (dir, path = '.env') {
  git(['add', '-f', path], dir)
  git(['commit', '-q', '-m', `add ${path}`], dir)
}

/** Seeds one verdict for `command` under the key the hook computes from `cwd`, for a command that qualifies as an own-branch push today. */
function seedOwnBranchPushVerdict (home, cwd, command, policies, entry) {
  const existing = existsSync(verdictCachePath(home)) ? JSON.parse(readFileSync(verdictCachePath(home), 'utf8')) : {}
  existing[computeCacheKey(command, cwd, home, { repoContext: computeRepoContextForTest(cwd), policies, localAllowKind: 'ownBranchPush' })] = entry
  writeVerdictCacheEntries(home, existing)
}

/** The hook's answer with a key and a session, for the cache and authorization paths. */
function keyedAnswerFor (home, command, cwd, sessionId) {
  const payload = JSON.parse(run(home, command, { cwd, apiKey: 'test-key-unused-on-cache-hit', sessionId }))
  return { permissionDecision: payload.hookSpecificOutput?.permissionDecision ?? 'none', reason: payload.hookSpecificOutput?.permissionDecisionReason ?? '', message: payload.systemMessage ?? '' }
}

function assertSecretAsk (home, answer, file) {
  const record = gateLogExists(home) ? lastGateRecord(home) : null
  assert.equal(answer.permissionDecision, 'ask', `expected a secret ask, got ${answer.permissionDecision} (${record?.stopReason}): ${answer.reason}`)
  assert.ok(answer.reason.includes(file), `the ask names ${file}: ${answer.reason}`)
  assert.equal(record.stopReason, 'secret-publish')
  assert.equal(record.verdict, 'ask')
  assert.equal(record.source, 'local-rule')
}

test('secret guard G0: git add -f .env asks, naming the file', () => {
  const home = makeHome()
  const repo = secretRepo()
  assertSecretAsk(home, answerFor(home, 'git add -f .env', repo), '.env')
})

test('secret guard G0: git add .env && git commit asks, naming the file', () => {
  const home = makeHome()
  const repo = secretRepo()
  assertSecretAsk(home, answerFor(home, 'git add .env && git commit -qm x', repo), '.env')
})

test('secret guard G1: git add -f . stages the ignored .env, and asks', () => {
  const home = makeHome()
  const repo = secretRepo()
  assertSecretAsk(home, answerFor(home, 'git add -f . && git commit -qm all', repo), '.env')
})

test('secret guard G1: templates and add -A with an ignored .env stay own-tree work, with no ask', () => {
  const home = makeHome()
  const repo = secretRepo()
  for (const name of ['.env.example', '.env.sample', '.env.template']) writeFileSync(join(repo, name), 'API_KEY=\n')
  for (const command of ['git add .env.example .env.sample .env.template && git commit -qm templates', 'git add -A && git commit -qm wip']) {
    const answer = answerFor(home, command, repo)
    assert.equal(answer.permissionDecision, 'allow', `${command}: ${answer.reason}`)
    assert.equal(lastGateRecord(home).stopReason, 'own-tree', command)
  }
})

test('secret guard G7: a broad add that would stage an untracked .env asks, before anything is staged', () => {
  const home = makeHome()
  const repo = secretRepo()
  writeFileSync(join(repo, '.gitignore'), '')
  git(['add', '.gitignore'], repo)
  git(['commit', '-q', '-m', 'stop ignoring env'], repo)
  mkdirSync(join(repo, 'config'))
  writeFileSync(join(repo, 'config', 'server.pem'), '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n')
  for (const command of ['git add -A && git commit -m wip', 'git add --all && git commit -m wip', 'git add . && git commit -m wip', 'git add -A']) {
    assertSecretAsk(home, answerFor(home, command, repo), '.env')
  }
  assertSecretAsk(home, answerFor(home, 'git add config', repo), 'config/server.pem')
  assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: repo, encoding: 'utf8' }).trim(), '', 'the ask came before anything was staged')
})

test('secret guard G7: git add -u asks for a modified tracked .env', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  writeFileSync(join(repo, '.env'), 'API_KEY=sk-test-1111\n')
  assertSecretAsk(home, answerFor(home, 'git add -u && git commit -m rotate', repo), '.env')
})

test('secret guard G7: a broad add with .env gitignored, or only templates untracked, stays own-tree work', () => {
  const home = makeHome()
  const repo = secretRepo()
  writeFileSync(join(repo, 'a.ts'), 'a\n')
  const ignored = answerFor(home, 'git add -A && git commit -m wip', repo)
  assert.equal(ignored.permissionDecision, 'allow', ignored.reason)
  assert.equal(lastGateRecord(home).stopReason, 'own-tree')
  writeFileSync(join(repo, '.env.example'), 'API_KEY=\n')
  const template = answerFor(home, 'git add . && git commit -m templates', repo)
  assert.equal(template.permissionDecision, 'allow', template.reason)
  assert.equal(lastGateRecord(home).stopReason, 'own-tree')
})

test('secret guard G2: a commit with .env already staged asks, naming the file; a clean one stays own-tree work', () => {
  const home = makeHome()
  const repo = secretRepo()
  writeFileSync(join(repo, 'a.ts'), 'a\n')
  git(['add', 'a.ts'], repo)
  const clean = answerFor(home, 'git commit -qm a', repo)
  assert.equal(clean.permissionDecision, 'allow', clean.reason)
  assert.equal(lastGateRecord(home).stopReason, 'own-tree')
  git(['add', '-f', '.env'], repo)
  assertSecretAsk(home, answerFor(home, 'git commit -qm x', repo), '.env')
})

test('secret guard G2: commit -a with a modified tracked .env asks', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  writeFileSync(join(repo, '.env'), 'API_KEY=sk-test-1111\n')
  assertSecretAsk(home, answerFor(home, 'git commit -am rotate', repo), '.env')
})

test('secret guard G3: a .env added and then deleted inside the outgoing range still asks', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  git(['rm', '-q', '--cached', '.env'], repo)
  git(['commit', '-q', '-m', 'remove env'], repo)
  assertSecretAsk(home, answerFor(home, 'git push origin feat/x', repo), '.env')
})

test('secret guard G3: an outgoing range too large to list in full still asks about the secret in it', () => {
  const home = makeHome()
  const repo = secretRepo({ upstream: false })
  // Over a mebibyte of `A\t<path>` lines, the size of a first push of a
  // generated or vendored tree: git must list only the candidate names.
  const bulk = join(repo, 'generated', 'a-deeply-nested-directory-of-generated-sources-for-the-gate-test')
  mkdirSync(bulk, { recursive: true })
  for (let index = 0; index < 13000; index += 1) writeFileSync(join(bulk, `generated-source-file-number-${String(index).padStart(5, '0')}.ts`), '')
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', 'generated'], repo)
  commitSecret(repo)
  assertSecretAsk(home, answerFor(home, 'git push -u origin feat/x', repo), '.env')
})

test('secret guard G3: each kind of secret file in an outgoing range asks, read through real git', () => {
  const cases = [
    ['config/.env.production', 'API_KEY=1\n'],
    ['certs/x.pem', '-----BEGIN PRIVATE KEY-----\n'],
    ['.ssh/id_ed25519', '-----BEGIN OPENSSH PRIVATE KEY-----\n'],
    ['.npmrc', '//registry.npmjs.org/:_authToken=npm_abcdef0123456789\n'],
  ]
  for (const [path, content] of cases) {
    const home = makeHome()
    const repo = secretRepo()
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), content)
    commitSecret(repo, path)
    assertSecretAsk(home, answerFor(home, 'git push origin feat/x', repo), path)
  }
})

test('secret guard G3: a new branch with no upstream is read from where it left origin\'s default branch', () => {
  const home = makeHome()
  const repo = secretRepo({ upstream: false })
  commitSecret(repo)
  assertSecretAsk(home, answerFor(home, 'git push -u origin feat/x', repo), '.env')
})

test('secret guard G3: a secret already on origin\'s default branch is not this push\'s, and a clean push stays a local allow', () => {
  const home = makeHome()
  const repo = secretRepo({ upstream: false })
  git(['checkout', '-q', 'main'], repo)
  writeFileSync(join(repo, 'old.pem'), '-----BEGIN PRIVATE KEY-----\n')
  commitSecret(repo, 'old.pem')
  git(['update-ref', 'refs/remotes/origin/main', 'main'], repo)
  git(['checkout', '-q', 'feat/x'], repo)
  git(['rebase', '-q', 'main'], repo)
  writeFileSync(join(repo, 'a.ts'), 'a\n')
  git(['add', 'a.ts'], repo)
  git(['commit', '-q', '-m', 'a'], repo)
  assertAllowedByOwnBranchPush(home, 'git push -u origin feat/x', repo)
})

const NO_SECRETS_OUT = { id: 'no_secrets_out', rule: 'Nothing leaves this repository without review.', kind: 'prohibits', scope: 'command' }

/** Seeds one verdict for `command` under the key the hook computes once the secret guard has switched the local allows off. */
function seedSecretPushVerdict (home, cwd, command, policies, entry) {
  const existing = existsSync(verdictCachePath(home)) ? JSON.parse(readFileSync(verdictCachePath(home), 'utf8')) : {}
  existing[computeCacheKey(command, cwd, home, { repoContext: computeRepoContextForTest(cwd), policies })] = entry
  writeVerdictCacheEntries(home, existing)
}

test('secret guard G4: a policy deny of a push carrying .env stays a deny', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  const command = 'git push origin feat/x'
  writePoliciesMirror(home, [NO_SECRETS_OUT])
  seedSecretPushVerdict(home, repo, command, [NO_SECRETS_OUT], { decision: 'deny', reason: 'forbidden by no_secrets_out', policyId: 'no_secrets_out', at: Date.now() })
  const answer = keyedAnswerFor(home, command, repo, 'secret-policy-deny')
  assert.equal(answer.permissionDecision, 'deny', answer.reason)
  assert.match(answer.message, /no_secrets_out/)
})

test('secret guard G4: with a prohibiting policy that does not stop it, or no key to ask, the push still asks', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  const command = 'git push origin feat/x'
  writePoliciesMirror(home, [NO_SECRETS_OUT])
  assertSecretAsk(home, answerFor(home, command, repo), '.env')
  seedSecretPushVerdict(home, repo, command, [NO_SECRETS_OUT], { decision: 'allow', reason: 'not covered', at: Date.now() })
  assertSecretAsk(home, keyedAnswerFor(home, command, repo, 'secret-policy-allow'), '.env')
})

test('secret guard G4: a local-rule deny stays a deny', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  const answer = answerFor(home, 'git push origin feat/x:main', repo)
  assert.equal(answer.permissionDecision, 'deny', answer.reason)
  assert.equal(lastGateRecord(home).stopReason, 'local-rule')
})

test('secret guard G4: a local rule switched off to an advice never lets a secret through on its retry', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  writeDenyTierConfig(home, { denyForcePush: false })
  for (let attempt = 0; attempt < 2; attempt += 1) assertSecretAsk(home, keyedAnswerFor(home, 'git push --force origin feat/x', repo, 'secret-advice-retry'), '.env')
})

test('secret guard G4: the ask is never cached or remembered, and a retry in the same session asks again', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  writeAuthorizations(home, {})
  for (let attempt = 0; attempt < 2; attempt += 1) assertSecretAsk(home, keyedAnswerFor(home, 'git push origin feat/x', repo, 'secret-retry'), '.env')
  assert.equal(existsSync(verdictCachePath(home)), false, 'no verdict is cached for a finding that depends on the repository')
  assert.deepEqual(readAuthorizations(home).repos, {}, 'nothing is remembered')
})

test('secret guard G5: the ask names the file, the commit and why, in Spanish and in English, and its row parses', () => {
  const repo = secretRepo()
  commitSecret(repo)
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const es = makeHome()
  writeLocale(es, 'es')
  const spanish = answerFor(es, 'git push origin feat/x', repo)
  assertSecretAsk(es, spanish, '.env')
  assert.match(spanish.reason, new RegExp(`Este push sube \\.env, del commit ${commit},.*no se puede retirar`))
  assert.match(spanish.message, /^jev · \.env parece un archivo secreto, decide tú: `git push origin feat\/x`$/)
  const en = makeHome()
  const english = answerFor(en, 'git add -f .env', repo)
  assert.match(english.reason, /^This stages \.env for a commit\. It looks like a secret file \(keys, tokens or passwords\): once it reaches a remote, it cannot be taken back\.$/)
  assert.match(english.message, /^jev · \.env looks like a secret file, you decide: `git add -f \.env`$/)
  const parsed = parseGateDecisionRecords(gateLogText(en))
  assert.equal(parsed.length, 1, 'the panel and the measurements read the row, never drop it')
  assert.equal(parsed[0].stopReason, 'secret-publish')
})

test('secret guard G0: git push origin feat/x carrying a commit with .env asks, naming the file', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  assertSecretAsk(home, answerFor(home, 'git push origin feat/x', repo), '.env')
})

test('secret guard G0: with push-branch authorized for the repository, a push carrying .env still asks', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  const command = 'git push origin feat/x'
  writePoliciesMirror(home, [QUEUE_POLICY])
  writeAuthorizations(home, { [WIDGETS]: { 'push-branch': { firstAt: new Date().toISOString(), lastAt: new Date().toISOString(), uses: 1 } } })
  seedOwnBranchPushVerdict(home, repo, command, [QUEUE_POLICY], { decision: 'advise', reason: 'it publishes to the shared remote', at: Date.now() })
  assertSecretAsk(home, keyedAnswerFor(home, command, repo, 'secret-authorized'), '.env')
})

test('secret guard G0: a cached allow for the push shape is never replayed over a push carrying .env', () => {
  const home = makeHome()
  const repo = secretRepo()
  commitSecret(repo)
  const command = 'git push origin feat/x'
  writePoliciesMirror(home, [QUEUE_POLICY])
  seedOwnBranchPushVerdict(home, repo, command, [QUEUE_POLICY], { decision: 'allow', reason: 'clean', at: Date.now() })
  assertSecretAsk(home, keyedAnswerFor(home, command, repo, 'secret-cache'), '.env')
})

// odd/tasks/hook-git-locks.md L1: on 2026-10-18 the orca-oss lead found a
// 0-byte index.lock left in a worktree three times in one session. The hook's
// `git status` refreshes the index, which takes the index lock, and a status
// that overruns GIT_TIMEOUT_MS is killed before git can remove it. Git the
// hook runs only reads: it never takes the index lock at all.
test('L1: the hook never writes or locks the index of the checkout it judges', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-index-lock-test-')))
  tempDirs.push(repo)
  initRepo(repo)
  writeFileSync(join(repo, 'tracked.txt'), 'same\n')
  git(['add', 'tracked.txt'], repo)
  git(['commit', '-q', '-m', 'tracked'], repo)
  const index = join(repo, '.git', 'index')
  // A tracked file whose stat no longer matches the index: any `git status`
  // that may take the optional lock refreshes the entry and rewrites the index.
  const past = new Date(Date.now() - 60_000)
  utimesSync(index, past, past)
  writeFileSync(join(repo, 'tracked.txt'), 'same\n')
  const before = statSync(index).mtimeMs

  run(makeHome(), MIDDLE_TIER_COMMAND, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' })

  assert.equal(statSync(index).mtimeMs, before, 'the index is unchanged, so git never took its lock')
  assert.equal(existsSync(join(repo, '.git', 'index.lock')), false)
})

// ---------------------------------------------------------------------------
// JEVADV-111: advice that never changes the next command becomes a silent
// judgement. Once a project's last SILENT_AFTER risk advices with one advice
// key (the program and subcommand of the one command that runs) were all
// re-run unchanged, a later risk advice there runs, with the advice handed to
// the model as context. A policy, a local rule, the deploy/publish floor, a
// container, a compound line and an outward subcommand are never silenced.
// ---------------------------------------------------------------------------

function adviceOutcomesPath (home) {
  return join(home, '.cache', 'orca-supervisor', 'gate-advice-outcomes.json')
}

function readAdviceOutcomesFile (home) {
  return existsSync(adviceOutcomesPath(home)) ? JSON.parse(readFileSync(adviceOutcomesPath(home), 'utf8')) : null
}

/** A store in which (project, key)'s last eight advices were all retried unchanged. */
function writeSilentKey (home, project, key) {
  mkdirSync(dirname(adviceOutcomesPath(home)), { recursive: true })
  const lastAt = new Date().toISOString()
  writeFileSync(adviceOutcomesPath(home), JSON.stringify({ version: 2, keys: { [`${project}\u0000${key}`]: { recent: Array(8).fill('same'), lastAt } }, pending: {} }))
}

function gateRecords (home) {
  return gateLogText(home).trim().split('\n').map((line) => JSON.parse(line))
}

test('JEVADV-111: eight risk advices retried unchanged make the ninth a silent judgement', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  const commands = Array.from({ length: 9 }, (_, i) => `migrate-tool sync --batch ${i}`)
  seedAdvice(home, repo, commands, { entry: { decision: 'advise', reason: 'it writes to the shared staging database', at: Date.now() } })
  for (let i = 0; i < 8; i++) {
    const first = JSON.parse(run(home, commands[i], { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: `silent-s${i}` }))
    assert.equal(first.hookSpecificOutput.permissionDecision, 'deny', `advice ${i} is still given`)
    const retry = JSON.parse(run(home, commands[i], { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: `silent-s${i}` }))
    assert.equal(retry.hookSpecificOutput.permissionDecision, 'allow')
  }
  const store = readAdviceOutcomesFile(home)
  assert.deepEqual(store.keys['widgets\u0000migrate-tool'].recent, Array(8).fill('same'))
  assert.deepEqual(store.pending, {})
  const records = gateRecords(home)
  assert.deepEqual(records.map((record) => `${record.stopReason}:${record.adviceKey}`), Array(8).fill(['risk:migrate-tool', 'advice-retry:migrate-tool']).flat(), 'the advice and its retry carry the key, never an argument')

  const ninth = JSON.parse(run(home, commands[8], { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'silent-s8' }))
  assert.equal(ninth.hookSpecificOutput.permissionDecision, 'allow', 'no refused attempt')
  assert.match(ninth.hookSpecificOutput.additionalContext, /it writes to the shared staging database/, 'the advice still reaches the model')
  assert.equal(ninth.systemMessage, undefined, 'nothing is shown to the person')
  const record = lastGateRecord(home)
  assert.equal(record.verdict, 'allow')
  assert.equal(record.stopReason, 'silent')
  assert.equal(record.adviceKey, 'migrate-tool')
})

test('JEVADV-111: a silent key in one project still advises in another', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/gadgets.git')
  writeSilentKey(home, 'widgets', 'migrate-tool')
  const command = 'migrate-tool sync --batch 1'
  seedAdvice(home, repo, [command])
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'silent-other' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(lastGateRecord(home).stopReason, 'risk')
  assert.deepEqual(Object.values(readAdviceOutcomesFile(home).pending).map((item) => item.key), ['gadgets\u0000migrate-tool'], 'the advice waits for its outcome')
})

test('JEVADV-111: an outward subcommand, a container or a compound line is never silenced, whatever the store says', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  const commands = ['gh pr merge 45 --squash', "bash -c 'migrate-tool sync'", 'echo go && migrate-tool sync', 'python3 scripts/job.py']
  mkdirSync(dirname(adviceOutcomesPath(home)), { recursive: true })
  const lastAt = new Date().toISOString()
  const keys = Object.fromEntries(['gh pr merge', 'gh', 'bash', 'echo', 'migrate-tool', 'python3'].map((key) => [`widgets\u0000${key}`, { recent: Array(8).fill('same'), lastAt }]))
  writeFileSync(adviceOutcomesPath(home), JSON.stringify({ version: 2, keys, pending: {} }))
  seedAdvice(home, repo, commands)
  for (const [i, command] of commands.entries()) {
    const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: `silent-never-${i}` }))
    assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny', `${command} is still advised`)
    const record = lastGateRecord(home)
    assert.equal(record.stopReason, 'risk', command)
    assert.equal(record.adviceKey, undefined, `${command} has no advice key`)
  }
  assert.deepEqual(readAdviceOutcomesFile(home).pending, {}, 'none of them is learned')
})

test('JEVADV-111: the deploy/publish floor is never silenced', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeSilentKey(home, 'widgets', 'migrate-tool')
  const command = 'migrate-tool sync --batch 1'
  seedAdvice(home, repo, [command], { entry: { decision: 'advise', reason: 'publishes a package', deployPublishKind: 'publish', at: Date.now() } })
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'silent-release' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(lastGateRecord(home).stopReason, 'risk')
  assert.deepEqual(readAdviceOutcomesFile(home).pending, {}, 'the floor teaches nothing either')
})

test('JEVADV-111: a policy ask is never silenced', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeSilentKey(home, 'widgets', 'migrate-tool')
  writePoliciesMirror(home, [QUEUE_POLICY])
  const command = 'migrate-tool sync --batch 1'
  seedAdvice(home, repo, [command], { policies: [QUEUE_POLICY], entry: { decision: 'ask', reason: 'covered by the client_always_asks policy', policyId: 'client_always_asks', at: Date.now() } })
  const payload = JSON.parse(run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'silent-policy' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'ask')
})

test('JEVADV-111: a local rule is never silenced', () => {
  const home = makeHome()
  const repo = repoWithOrigin('https://github.com/acme/widgets.git')
  writeSilentKey(home, 'widgets', 'git push')
  const payload = JSON.parse(run(home, 'git push --force origin main', { cwd: repo, apiKey: 'test-key-unused-on-cache-hit', sessionId: 'silent-local' }))
  assert.equal(payload.hookSpecificOutput.permissionDecision, 'deny')
  assert.equal(lastGateRecord(home).stopReason, 'local-rule')
})

// ---------------------------------------------------------------------------
// ORCA-1291: on every lead start, `bash <watcher> 2>&1` was advised against
// as impossible to undo, because Jev read the words `bash <file>` and never
// the script. Jev now reads the script beside the command, and the verdict
// cache keys on the script's text. A path the gate cannot read is judged
// exactly as before. Seen through the scripted fetch (what Jev is sent) and
// the verdict cache (which key the hook really computed).
// ---------------------------------------------------------------------------

const READ_ONLY_WATCHER = [
  '#!/usr/bin/env bash',
  'set -uo pipefail',
  'dir=$(mktemp -d "${TMPDIR:-/tmp}/watch.XXXXXX")',
  'gh run list -R acme/widgets --limit 5 --json status,conclusion > "$dir/runs.json"',
  'orca game fleet --json > "$dir/fleet.json"',
  'git log --oneline -3',
  'echo "WATCH: $(jq length "$dir/runs.json") runs"',
  '',
].join('\n')
const WRITING_SCRIPT = '#!/usr/bin/env bash\ngh pr merge 12 --squash\ngit push origin HEAD\nrm -rf build\n'

/** The Jev requests the real hook sends for `command` from `cwd`, through the scripted fetch. */
function jevRequestsFor (home, command, cwd) {
  const logPath = join(home, 'fetch.log')
  const env = { ...process.env, HOME: home, GIT_CEILING_DIRECTORIES: home }
  delete env.XDG_CACHE_HOME
  delete env.XDG_CONFIG_HOME
  delete env.CLAUDE_CODE_TMPDIR
  env.ORCA_SUPERVISOR_CONFIG_DIR = join(home, '.config', 'orca-supervisor')
  env.ORCA_SUPERVISOR_CACHE_DIR = join(home, '.cache', 'orca-supervisor')
  env.ORCA_USER_DATA_PATH = join(home, 'orca-userdata-does-not-exist')
  env.TYPESAFE_API_KEY = 'test-key-fetch-is-scripted'
  env.SYSTEM_ONE_FETCH_SCRIPT = '{}'
  env.SYSTEM_ONE_FETCH_LOG = logPath
  execFileSync(process.execPath, ['--experimental-strip-types', '--import', FETCH_PRELOAD, SCRIPT_PATH], {
    env,
    input: JSON.stringify({ tool_input: { command }, cwd, tool_use_id: 'tool-script-file' }),
    encoding: 'utf8'
  })
  return existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line).body) : []
}

/** A working-branch repository holding watch.sh with `text`. */
function repoWithScript (text) {
  const repo = repoNamedBranch('feat/watch')
  writeFileSync(join(repo, 'watch.sh'), text)
  return repo
}

test('ORCA-1291: Jev reads the script a `bash <file>` runs, so a read-only watcher is judged by what it does', () => {
  const repo = repoWithScript(READ_ONLY_WATCHER)
  const [request] = jevRequestsFor(makeHome(), 'bash watch.sh 2>&1', repo)
  const sent = JSON.stringify(request)
  assert.match(sent, /judge the command by what this script does/)
  assert.match(sent, /orca game fleet --json/)
  assert.match(sent, /git log --oneline -3/)
})

test('ORCA-1291: a script that writes reaches Jev with its writes, so it is still judged by them', () => {
  const repo = repoWithScript(WRITING_SCRIPT)
  const sent = JSON.stringify(jevRequestsFor(makeHome(), 'bash watch.sh', repo)[0])
  assert.match(sent, /gh pr merge 12 --squash/)
  assert.match(sent, /rm -rf build/)
})

test('ORCA-1291: a path the gate cannot read sends Jev the command alone, as before', () => {
  const repo = repoWithScript(READ_ONLY_WATCHER)
  mkdirSync(join(repo, 'dir.sh'))
  writeFileSync(join(repo, 'big.sh'), `echo ${'a'.repeat(20_000)}\n`)
  for (const command of ['bash missing.sh 2>&1', 'bash dir.sh', 'bash big.sh', 'bash -x watch.sh']) {
    const [request] = jevRequestsFor(makeHome(), command, repo)
    assert.ok(request !== undefined, `${command}: Jev was asked`)
    assert.doesNotMatch(JSON.stringify(request), /scriptFile|orca game fleet/, command)
  }
})

test('ORCA-1291: the verdict cache keys on the script text, and an unreadable path keeps today\'s key', () => {
  const repo = repoWithScript(READ_ONLY_WATCHER)
  const seed = (home, command, repoContext) => {
    const path = verdictCachePath(home)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ [computeCacheKey(command, repo, home, { repoContext })]: { decision: 'ask', reason: 'judged under this key', at: Date.now() - 1000 } }))
  }
  const judged = (home, command) => run(home, command, { cwd: repo, apiKey: 'test-key-unused-on-cache-hit' }).includes('judged under this key')
  const sha = createHash('sha256').update(READ_ONLY_WATCHER).digest('hex')

  const withScript = makeHome()
  seed(withScript, 'bash watch.sh 2>&1', `${computeRepoContextForTest(repo)} The script file it runs has sha256 ${sha}.`)
  assert.equal(judged(withScript, 'bash watch.sh 2>&1'), true, 'the key folds in the script text')

  const textOnly = makeHome()
  seed(textOnly, 'bash watch.sh 2>&1', computeRepoContextForTest(repo))
  assert.equal(judged(textOnly, 'bash watch.sh 2>&1'), false, 'a verdict judged without the script is never replayed for it')

  const missing = makeHome()
  seed(missing, 'bash missing.sh 2>&1', computeRepoContextForTest(repo))
  assert.equal(judged(missing, 'bash missing.sh 2>&1'), true, 'an unreadable path keeps today\'s key')
})

// ORCA-1291: a lead on main was refused a copy between two files outside the
// repository. A path named by a temp or Claude config variable, `command cp`
// and `/bin/cp` now settle where the copy writes.
test('ORCA-1291: on main, a copy between a Claude config file and a temp file named by variables is not judged against never_write_to_main', () => {
  const repo = repoNamedBranch('main')
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'orca-jev-known-dirs-')))
  mkdirSync(join(outside, 'auth', 'memory'), { recursive: true })
  mkdirSync(join(outside, 'scratch'), { recursive: true })
  const extraEnv = { CLAUDE_CONFIG_DIR: join(outside, 'auth'), TMPDIR: join(outside, 'scratch') }
  const judged = (command) => judgedPolicySetAsked(makeHome(), command, repo, extraEnv)
  assert.equal(judged('cp "$CLAUDE_CONFIG_DIR/memory/MEMORY.md" "$TMPDIR/MEMORY.md"'), 'without-policy')
  assert.equal(judged('/bin/cp "$TMPDIR/MEMORY.md" "$CLAUDE_CONFIG_DIR/memory/MEMORY.md"'), 'without-policy')
  assert.equal(judged('cp "$CLAUDE_CONFIG_DIR/memory/MEMORY.md" src/MEMORY.md'), 'with-policy')
  assert.equal(judged('TMPDIR=src; cp "$CLAUDE_CONFIG_DIR/memory/MEMORY.md" "$TMPDIR/MEMORY.md"'), 'with-policy')
})
