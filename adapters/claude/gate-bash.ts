/**
 * gate-bash — PreToolUse hook. Decides whether a command runs, gets asked
 * about, or gets blocked, without the agent having to remember any of it.
 *
 * The problem with putting a model in the path of every command is cost and
 * latency. That's why there are three tiers, and only the third one calls Jev:
 *
 *   0. settings.json's `if` filter. The hook doesn't even launch for
 *      commands that don't match the patterns of interest. Claude Code does
 *      this before spending a process.
 *   1. Local lists, in microseconds. Harmless passes through; catastrophic
 *      gets blocked. No network, no cost.
 *   2. Only what's left in the middle goes to Jev, and the result is cached
 *      per command and repository, so the second time doesn't cost either.
 *
 * ALWAYS fails open: any error, timeout or missing key ends in a clean exit
 * with no verdict, and the permission follows its normal course. A gate that
 * breaks work when the network drops is worse than no gate at all. That same
 * fail-open contract now also covers the optional catalog/policies mirror
 * (see readCatalogMirror/readPoliciesMirror below): a missing, unreadable or
 * malformed mirror degrades to the pre-existing global-thresholds behavior,
 * never a crash and never an extra prompt.
 *
 * ONE DELIBERATE EXCEPTION: readDenyTierConfig (below) fails CLOSED. EVERY
 * NEVER_SILENTLY rule denies by default, and a missing, unreadable or
 * malformed deny-tier-config.json must never be read as quiet permission to
 * downgrade one -- see src/core/deny_tier_config.ts. Turning a rule off is
 * still possible, but only through an explicit, well-formed `false`; it
 * downgrades to 'ask', never to 'allow'.
 *
 * Why deny rather than ask: an 'ask' stops the PERSON and waits, a 'deny'
 * refuses the MODEL and hands it the reason, so it picks another approach and
 * nobody waits. Measured on the real approvals log before the change -- 3103
 * commands approved against 1 refused, and 5 of 16 questions never answered
 * at all -- the question was not buying safety, it was buying attention, and
 * the dialog opens on "Yes" anyway. Only the agent is refused; the person can
 * always run the command themselves, which is what the message says.
 *
 * This is the Claude Code adapter: the three-tier design and the local
 * pattern lists below are this file's own (measured, and correct -- do not
 * fold them into src/core, they are not Jev questions). The Jev call
 * itself (question shapes, retry/backoff, latency budget, response
 * guards) and the key resolution come from src/core, shared with the Orca
 * plugin adapter -- see adapters/orca/.
 *
 * Tier 1a used to be a list of whole-string regexes: `/^\s*git\s+status\b/`
 * tested against the entire command. That worked for a simple command but
 * silently waved through a compound one that merely STARTED with a safe
 * verb (`git status && rm -rf /` matched the `git status` regex and never
 * reached tier 1b or Jev). `isObviouslySafeCommand` (src/core, pure and
 * unit-tested) fixes this by splitting on `&&`/`||`/`;`/`|` first and
 * requiring every resulting segment to be independently safe.
 *
 * Tier 2's single Jev call now also carries the destination-scoped policy
 * questions when the cwd matches a catalog destination with policies that
 * apply to it (see askJev below): one combined question set, one callJev
 * call, exactly as before -- decideGateAction (src/core/decisions.ts) is
 * what composes "does a policy already resolve this" with the existing
 * consequence-ceiling risk rule, substituting a per-destination ceiling
 * override when the matched destination's catalog entry carries one.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATE_CONSEQUENCE_CEILING, GATE_DECISION_RULES_VERSION, buildActionGateQuestions, buildActionGateState, buildPolicyQuestions, buildSeedScopeIndex, decideGateAction, filterPoliciesForBranchReach, filterPoliciesForCommandScope, filterPoliciesForDestination, gateJudgedPolicies, migratePolicyKind } from '../../src/core/decisions.ts'
import type { GateActionReason, GateActionResult, Policy, PolicyScope } from '../../src/core/decisions.ts'
import { gatePolicyFingerprint } from '../../src/core/gate_policy_fingerprint.ts'
import { adviceRetryKey, isAdviceRetryFresh, pruneAdviceRetryState } from '../../src/core/gate_advice_retry.ts'
import { ADVICE_OUTCOMES_FILE, EMPTY_ADVICE_OUTCOMES, adviceKey, isSilentKey, parseAdviceOutcomes, recordAdviceIssued as recordOutcomeAdviceIssued, recordIdenticalRetry, type AdviceOutcomeStore } from '../../src/core/gate_advice_outcomes.ts'
import { affectedSegments, composeAdviceText, modelRiskReasonFor } from '../../src/core/gate_advice_text.ts'
import { assessDiscard, stashCommandFor } from '../../src/core/discard_loss.ts'
import type { DiscardLossDetail } from '../../src/core/discard_loss.ts'
import { resolveRecoverabilityTargets } from '../../src/core/git_recoverability.ts'
import type { GitStatusSets, RecoverabilitySegmentResult } from '../../src/core/git_recoverability.ts'
import { resolvePersonEffect } from '../../src/core/gate_person_effect.ts'
import type { ResolvePersonEffectInput } from '../../src/core/gate_person_effect.ts'
import { detectDeployPublish } from '../../src/core/deploy_publish.ts'
import { detectBranchEffect, syncActingDirectories } from '../../src/core/branch_effect.ts'
import { parseSeedPolicies } from '../../src/core/policy_seed.ts'
import { buildPendingApprovalRecord, serializeApprovalRecord } from '../../src/core/approval_record.ts'
import type { PendingVerdict } from '../../src/core/approval_record.ts'
import { commandShape } from '../../src/core/command_shape.ts'
import { orcaUserDataPath, pluginDisabledInOrca } from './orca-plugin-enablement.ts'
import { hasGitEntry, matchDestinationForCwd, resolveBranchForCwd, resolveGitDirForConfig, resolveLinkedWorktreeMainCheckout, resolveRepoRootForCwd } from '../../src/core/linked_worktree.ts'
import { isContainedToTempRoots, isOwnTreeWork, tempRootsFromEnvironment, trustedProgramsRun } from '../../src/core/contained_effect.ts'
import { localAllowReasonKey, localAllowStopReason } from '../../src/core/local_allow.ts'
import type { LocalAllowKind } from '../../src/core/local_allow.ts'
import type { ContainedEffectInput, OwnTreeInput } from '../../src/core/contained_effect.ts'
import { resolveCommandTargetDirs } from '../../src/core/command_targets.ts'
import { resolveActingDirectory } from '../../src/core/acting_location.ts'
import { buildCrossRepoSentence, buildGhMergeSentence, buildPushDestinationSentence, pickStricterDestination, renderRepoContext } from '../../src/core/cross_repo_context.ts'
import type { RepoFacts, RepoLocation, TargetLocation } from '../../src/core/cross_repo_context.ts'
import { IDENTITY_NAMES, createJevPseudonyms } from '../../src/core/jev_pseudonyms.ts'
import type { JevNames } from '../../src/core/jev_pseudonyms.ts'
import { parseGitConfigRemotes } from '../../src/core/push_remote.ts'
import { SHARED_BRANCH_NAMES, classifyClientReach } from '../../src/core/client_reach.ts'
import { branchReachPlaces, namesProtectedBranch } from '../../src/core/branch_reach.ts'
import { SCRIPT_FILE_MAX_BYTES, scriptFileRun } from '../../src/core/script_file_run.ts'
import { buildIgnoredPathsSentence, gitSubprocessEnv, verifyIgnoredTargets } from '../../src/core/ignored_files.ts'
import type { GitResult } from '../../src/core/ignored_files.ts'
import { trivialWriteTargets } from '../../src/core/trivial_write.ts'
import type { ReachRemote } from '../../src/core/client_reach.ts'
import { QUEUE_MODE_MIRROR_FILE, parseQueueMode } from '../../src/core/queue_mode.ts'
import { HUMAN_QUEUE_FILE, buildAskedEntry, buildQueuedItem, humanQueueKey, isQueuedInSession, parseHumanQueue, serializeHumanQueueEntry } from '../../src/core/human_queue.ts'
import type { HumanQueueEntry } from '../../src/core/human_queue.ts'
import { TEAM_OWNERS_MIRROR_FILE, parseTeamOwners } from '../../src/core/team_owners.ts'
import { TRUSTED_PROGRAMS_MIRROR_FILE, parseTrustedPrograms } from '../../src/core/trusted_programs.ts'
import { qualifiesForLocalGitAllow } from '../../src/core/push_own_branch.ts'
import { findSecretPublish } from '../../src/core/secret_publish.ts'
import { SECRET_PATH_GLOBS } from '../../src/core/secret_paths.ts'
import type { SecretPublishFinding, SecretPublishReader, SecretPublishResult } from '../../src/core/secret_publish.ts'
import { deliveryClassesOf } from '../../src/core/delivery_class.ts'
import type { DeliveryClass } from '../../src/core/delivery_class.ts'
import { AUTHORIZATIONS_FILE, EMPTY_AUTHORIZATIONS, isAuthorized, parseAuthorizations, pruneExpired, recordAuthorization, repoIdentity, repoSpecIdentity, touchAuthorization } from '../../src/core/gate_authorizations.ts'
import type { AuthorizationStore } from '../../src/core/gate_authorizations.ts'
import type { LocalGitAllowResult } from '../../src/core/push_own_branch.ts'
import { fitJevState } from '../../src/core/jev_state_cap.ts'
import { jevFailureOf, JevRequestError, type Answer } from '../../src/core/jev.ts'
import { resolveApiKey, resolveClefCredentials } from '../../src/core/secrets.ts'
import { createJevProvider, type DecisionProvider, type ProviderId } from '../../src/core/decision_provider.ts'
import { ClefError, clefFailureOf, createClefProvider, type ClefProvider } from '../../src/core/clef.ts'
import { CascadeBudgetError, gateConsequenceDoubt, gatePolicyHit, runCascade, type CascadeBudget, type Escalation } from '../../src/core/provider_cascade.ts'
import { appendNeuronLedger, budgetOpen, readNeuronBudget } from '../../src/core/neuron_budget.ts'
import { PROVIDER_SETTINGS_MIRROR_FILE, parseProviderSettings, type ProviderSettings } from '../../src/core/provider_settings.ts'
import { DEFAULT_LOCALE, parseLocaleFile, translate, translateReason } from '../../src/core/i18n.ts'
import type { Locale } from '../../src/core/i18n.ts'
import { GATE_CATALOG, gateCatalogFor } from '../../src/core/i18n_gate.ts'
import type { GateJudge, GateKey } from '../../src/core/i18n_gate.ts'
import { DESTINATION_CATALOG } from '../../src/core/i18n_destination.ts'
import type { DestinationKey } from '../../src/core/i18n_destination.ts'
import { buildGateDecisionRecord, commandFamily, serializeGateRecord } from '../../src/core/gate_measurement.ts'
import { GATE_DECISIONS_APPEND_FAILURES_FILE, gateDecisionFileName, nextAppendFailures, parseAppendFailures } from '../../src/core/measurement_files.ts'
import type { GateFailure, GateSource, GateStopReason, GateVerdict } from '../../src/core/gate_measurement.ts'
import { withoutHeredocBodies, withoutLineContinuations } from '../../src/core/command_text.ts'
import { FORCE_PUSH_SHAPE, curlToShellOutcome, droppedTableOutcome, ghMerges, protectedPushOutcome, pushTargets, recursiveRmOfRootOrHomeOutcome } from '../../src/core/deny_rule_shapes.ts'
import { discardsUncommittedWork, someSegmentMatches, splitOnCommandSeparators, splitOnCommandSeparatorsDetailed } from '../../src/core/git_discard.ts'
import { resolveImplicitPushDestination, resolvePushRemoteIsLocal } from '../../src/core/push_remote.ts'
import { isObviouslySafeCommand, mentionsRatherThanRuns } from '../../src/core/gate_safe_command.ts'
import { decideNoKeyNotice } from '../../src/core/gate_key_notice.ts'
import { decideUnreachableNotice, unreachableNoticeKey } from '../../src/core/gate_unreachable_notice.ts'
import { pruneGateCache } from '../../src/core/gate_cache.ts'
import { commandWritesGateOwnFile, gateOwnFiles } from '../../src/core/gate_own_files.ts'
import type { GateCacheEntry } from '../../src/core/gate_cache.ts'
import { mirroredDestinationContext, parseMirroredCatalog, parseMirroredPolicies } from '../../src/core/gate_catalog_mirror.ts'
import type { MirroredDestination } from '../../src/core/gate_catalog_mirror.ts'
import { DEFAULT_DENY_TIER_SWITCHES, parseDenyTierConfig } from '../../src/core/deny_tier_config.ts'
import type { DenyTierSwitches, DenyToggleKey } from '../../src/core/deny_tier_config.ts'
import { normalizePlatform, resolveCacheDir, resolveConfigDir } from '../../src/core/paths.ts'
import { parseAbBenchmarkConfig } from '../../src/core/ab_benchmark_config.ts'
import { parseSampleEntries, serializeSampleEntry, shouldSample } from '../../src/core/ab_benchmark.ts'
import type { AbSampleEntry, GateLikeVerdict } from '../../src/core/ab_benchmark.ts'

// `os.homedir()` is already HOME-vs-USERPROFILE correct per platform;
// resolveCacheDir/resolveConfigDir only decide the `.cache`/`.config` vs
// `%LOCALAPPDATA%`/`%APPDATA%` vs XDG convention on top of it -- see
// src/core/paths.ts.
const PLATFORM = normalizePlatform(process.platform)
const HOME_PATHS = {
  home: homedir(),
  appDataDir: process.env.APPDATA,
  localAppDataDir: process.env.LOCALAPPDATA,
  xdgConfigHome: process.env.XDG_CONFIG_HOME,
  xdgCacheHome: process.env.XDG_CACHE_HOME,
}
/**
 * 0.6.19 M3 (JEVADV-70): a directory that cannot be resolved at load ends the
 * hook as a silent pass-through, like any other failure here -- this runs
 * before main() and so before its last-resort catch.
 */
function resolvedOrPass(resolve: () => string): string {
  try {
    return resolve()
  } catch {
    process.exit(0)
  }
}
const CACHE_DIR = resolvedOrPass(() => resolveCacheDir(PLATFORM, HOME_PATHS))
const CONFIG_DIR = resolvedOrPass(() => resolveConfigDir(PLATFORM, HOME_PATHS))

const CACHE_PATH = join(CACHE_DIR, 'gate-bash.json')
const AUTH_WARNED_PATH = join(CACHE_DIR, 'gate-bash.auth-warned.json')
const NO_KEY_WARNED_PATH = join(CACHE_DIR, 'gate-bash.no-key-warned.json')
const UNREACHABLE_WARNED_PATH = join(CACHE_DIR, 'gate-bash.unreachable-warned.json')
// How many consecutive `{ kind: 'none' }` outcomes (askJev could not reach
// the backend at all) must happen before decideUnreachableNotice fires --
// see src/core/gate_unreachable_notice.ts. A single dropped request is
// ordinary network noise, not a signal the gate is disarmed.
const UNREACHABLE_WARN_THRESHOLD = 3
const LOCALE_PATH = join(CONFIG_DIR, 'locale')
// 0.6.17 T4 (JEVADV-92): one decision file per UTC hour (gateDecisionFileName);
// a record that cannot be written is counted in GATE_APPEND_FAILURES_PATH.
const GATE_APPEND_FAILURES_PATH = join(CACHE_DIR, GATE_DECISIONS_APPEND_FAILURES_FILE)
const APPROVALS_PATH = join(CACHE_DIR, 'gate-approvals.jsonl')
// The advise-model release's own small state file: one entry per
// sha256(session_id + NUL + command), so an identical retry within the
// window (src/core/gate_advice_retry.ts) passes without a fresh Jev call.
// Never the real ~/.config or ~/.cache paths in a test -- same
// ORCA_SUPERVISOR_CACHE_DIR override every other path in this file honors.
const ADVICE_RETRY_PATH = join(CACHE_DIR, 'gate-advice-retry.json')
// JEVADV-111: what each risk advice led to, per project and command family
// (src/core/gate_advice_outcomes.ts).
const ADVICE_OUTCOMES_PATH = join(CACHE_DIR, ADVICE_OUTCOMES_FILE)
// 0.6.28: the delivery classes each repository already confirmed -- see
// src/core/gate_authorizations.ts. One of the gate's own files
// (gate_own_paths.ts), so the model cannot write itself an authorization.
const AUTHORIZATIONS_PATH = join(CACHE_DIR, AUTHORIZATIONS_FILE)
// This file runs IN PLACE from `<pluginRoot>/adapters/claude/gate-bash.ts`
// (see adapters/orca/install-claude-integration.mjs's hookSpecs, which
// points Claude Code's hook entry straight at the installed copy rather
// than copying it elsewhere), so two directories up from this module is
// always the installed plugin's own root.
const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// The shipped baseline this plugin ships inside its own tree (see
// src/core/policy_seed.ts's module note) -- read here only for the id ->
// scope map filterPoliciesForCommandScope's fallback needs (see
// readSeedScopeById below), never for the rows themselves: a developer's
// OWN stored policies (readPoliciesMirror) are what the gate actually
// judges against.
const SEED_POLICIES_PATH = join(PLUGIN_ROOT, 'seed', 'policies.json')
const ENABLEMENT_CACHE_PATH = join(CACHE_DIR, 'gate-enablement.json')
// Written by adapters/orca/write-secret-mirror.mjs, refreshed on plugin
// activation and on every config-panel save -- this hook has no channel
// into Orca's own `storage`, so this file mirror is its only way to see
// the catalog/policies at all. See src/core/gate_catalog_mirror.ts for
// the validation that stands between this file and the gate's decision.
const CATALOG_MIRROR_PATH = join(CONFIG_DIR, 'catalog.json')
const POLICIES_MIRROR_PATH = join(CONFIG_DIR, 'policies.json')
// 0.6.8 T1/T3: the panel's "Repositories your team owns", mirrored by the
// same sidecar on the same save. Fails open to an empty list, and an empty
// list changes no decision -- see readTeamOwnersMirror below.
const TEAM_OWNERS_MIRROR_PATH = join(CONFIG_DIR, TEAM_OWNERS_MIRROR_FILE)
// 0.6.28 T7: the person's trusted programs, mirrored by the worker from the
// config panel's Rules tab. See readTrustedProgramsMirror below.
const TRUSTED_PROGRAMS_MIRROR_PATH = join(CONFIG_DIR, TRUSTED_PROGRAMS_MIRROR_FILE)
// 0.6.8 T4: queue mode -- "when a person must approve: ask now | queue and
// continue". Defaults to false (ask now). See readQueueModeMirror below.
const QUEUE_MODE_MIRROR_PATH = join(CONFIG_DIR, QUEUE_MODE_MIRROR_FILE)
// Multi-provider (odd/tasks/multi-provider.md): Jev, Clef or both, mirrored by the worker.
const PROVIDER_SETTINGS_PATH = join(CONFIG_DIR, PROVIDER_SETTINGS_MIRROR_FILE)
// 0.6.8 T4/T5: the actions queued for a person -- see src/core/human_queue.ts.
const HUMAN_QUEUE_PATH = join(CACHE_DIR, HUMAN_QUEUE_FILE)
// Written by adapters/orca/write-secret-mirror.mjs's deny-tier-config-save,
// refreshed on plugin activation and on every config-panel save, same
// channel as the catalog/policies mirrors above. Unlike those two -- and
// unlike every other best-effort read in this file -- a missing, malformed
// or unreadable read of THIS file must never lower protection: see
// readDenyTierConfig below and src/core/deny_tier_config.ts's module note.
const DENY_TIER_CONFIG_PATH = join(CONFIG_DIR, 'deny-tier-config.json')
// No panel writes this today -- see src/core/ab_benchmark_config.ts's own
// module note. Created/edited by hand or by adapters/cli/ab_benchmark_cli.ts's
// `config` subcommand. Fails open to disabled, so a missing file behaves
// exactly like an install that never turned this on.
const AB_BENCHMARK_CONFIG_PATH = join(CONFIG_DIR, 'ab-benchmark-config.json')
// Appended by appendAbBenchmarkSample below, out of band, with no network
// call and no added latency; drained later by adapters/cli/ab_benchmark_cli.ts.
const AB_BENCHMARK_QUEUE_PATH = join(CACHE_DIR, 'ab-benchmark-queue.jsonl')
const BUDGET_MS = 1800
/**
 * Multi-provider, review note 5: Clef's share of BUDGET_MS in both mode. The
 * other 600 ms always fit a whole Jev call (Jev's p95 was 231 ms over the
 * 51-command probe), so a Clef timeout escalates instead of failing open.
 */
const CLEF_BUDGET_MS = 1200
/** Review note 12: the share of confident Clef answers also put to Jev, in parallel, to measure Clef's confident errors. */
const GATE_SHADOW_SHARE = 0.05

/**
 * The config panel's language choice, mirrored to plain text next to (not
 * inside) the API key's fallback file -- this process is a plain Node
 * script Claude Code spawns per command, with no channel back into Orca's
 * own `storage`, so the worker writes the choice out where this can just
 * read it. Not Orca's own `contributes.languagePacks` (see
 * src/core/i18n.ts's note): that mechanism replaces Orca's whole UI
 * language, not one plugin's own messages. Missing or unreadable defaults
 * to DEFAULT_LOCALE, same as an unrecognized value -- a hook must never
 * fail over something as small as which language to speak.
 */
function resolveLocale(): Locale {
  try {
    return parseLocaleFile(readFileSync(LOCALE_PATH, 'utf8'))
  } catch {
    return DEFAULT_LOCALE
  }
}

const LOCALE = resolveLocale()
const t = (key: GateKey, params?: Readonly<Record<string, string>>): string => translate(GATE_CATALOG, LOCALE, key, params)
/**
 * C2 (odd/tasks/clef-decides-policies.md): who judged the command a line
 * reports. Clef only when Clef's answer decided it (providerStamp, set by
 * askJev after the cascade); Jev in Jev-only mode, after an escalation, and
 * for anything decided before a provider was asked (a local rule, a cache
 * replay), so those lines read exactly as before.
 */
const decidedBy = (): GateJudge => (providerStamp?.provider === 'clef' || cacheHitJudge === 'clef' ? 'clef' : 'jev')
/** C3b: the provider a replayed cache entry names (its `provider`), set on a hit; null otherwise. */
let cacheHitJudge: GateJudge | null = null
/** C3b: what a cache entry written now records about who decided it -- nothing for Jev, so Jev's entries are as before. */
const cacheProvider = (): { readonly provider?: 'clef' } => (decidedBy() === 'clef' ? { provider: 'clef' } : {})
/** `t` for a line that names the judge: GATE_CATALOG itself when Jev judged. */
const tJudged = (key: GateKey, params?: Readonly<Record<string, string>>): string => translate(gateCatalogFor(decidedBy()), LOCALE, key, params)
/** The judge's name in model-facing English. */
const judgeName = (): string => (decidedBy() === 'clef' ? 'Clef' : 'Jev')

/** For text the MODEL reads rather than a person: always English, whatever
 *  locale the developer picked. A refusal is an instruction to the model, and
 *  its one reader understands English. */
const tEnglish = (key: GateKey, params?: Readonly<Record<string, string>>): string => translate(GATE_CATALOG, 'en', key, params)

/** True when `key` belongs to DESTINATION_CATALOG (a policy citation) rather than this file's own GATE_CATALOG (a risk reason) -- GateKey and DestinationKey are disjoint string unions by construction, so membership alone is enough to route it. */
function isDestinationReasonKey(key: string): key is DestinationKey {
  return Object.prototype.hasOwnProperty.call(DESTINATION_CATALOG.en, key)
}

/** True when `key` is one of this file's own GATE_CATALOG keys -- used to validate a cache-read `reasonKey`/`reasonKeys` entry (an arbitrary string off disk, possibly stale or hand-edited) before it is ever handed to `t()`. */
function isGateCatalogKey(key: string): key is GateKey {
  return Object.prototype.hasOwnProperty.call(GATE_CATALOG.en, key)
}

/**
 * An `"advise"` cache entry's own risk-reason keys, for resolvePersonEffect
 * (gate_person_effect.ts) -- tolerating three shapes actually found on disk:
 * `reasonKeys` (a list, written from 0.5.3 on -- every reason Jev cited),
 * `reasonKey` (0.5.1's single-key predecessor, from an entry written before
 * `reasonKeys` existed), or neither (an entry written before either field
 * existed). Every raw string is validated against GATE_CATALOG's own keys
 * before ever reaching resolvePersonEffect -- a stale or hand-edited value
 * is silently dropped, never crashes; an entry left with nothing
 * recognisable resolves through resolvePersonEffect's own floor
 * (effect.uncertain) rather than an empty status line.
 */
function cachedRiskReasonKeys(hit: GateCacheEntry): readonly GateKey[] | undefined {
  if (hit.reasonKeys !== undefined) return hit.reasonKeys.filter(isGateCatalogKey)
  if (hit.reasonKey !== undefined && isGateCatalogKey(hit.reasonKey)) return [hit.reasonKey]
  return undefined
}

/**
 * Every reason's own GateKey, in order -- carried alongside a risk-stage
 * advice (fresh or cached) so its person-facing summary can be localized to
 * whatever locale is ACTIVE WHEN IT IS SHOWN, never frozen to whichever
 * locale (or, before 0.5.2, language) first produced it.
 *
 * 0.5.3: this used to keep only the FIRST reason (firstGateReasonKey), so a
 * person-facing effect line (gate_person_effect.ts) could only ever see one
 * axis even when Jev cited several -- the field-test defect this closes: an
 * advised `rm -rf tmp/` cited [needsCleanupAfter, cannotUndo], and only the
 * first (which carries no concrete fact of its own) ever reached the effect
 * resolver, which then fell back to a claim ("someone else will notice")
 * the SECOND reason (cannotUndo) never supported either, but the actual
 * situation did. Every reason now reaches the resolver, which scans them in
 * its own fixed priority order -- never this array's own order.
 *
 * A DESTINATION_CATALOG citation among `reasons` never actually happens for
 * the isRiskAdvice case this feeds (see decideGateAction: a policy citation
 * implies a non-null policyId, which isRiskAdvice already excludes) -- such
 * an entry is filtered out defensively rather than assumed it never will
 * occur.
 */
function gateReasonKeys(reasons: readonly GateActionReason[]): readonly GateKey[] {
  return reasons.filter((reason) => !isDestinationReasonKey(reason.key)).map((reason) => reason.key as GateKey)
}

/** Resolves a decideGateAction reason through whichever catalog its key actually belongs to. */
function resolveGateActionReason(reason: GateActionReason): string {
  if (isDestinationReasonKey(reason.key)) {
    return translateReason(DESTINATION_CATALOG, LOCALE, { key: reason.key, params: reason.params })
  }
  return translateReason(gateCatalogFor(decidedBy()), LOCALE, { key: reason.key as GateKey, params: reason.params })
}

/**
 * Same as resolveGateActionReason, but always English -- for the advice
 * mechanism's own core reason, which is model-facing text and so must stay
 * in English regardless of the developer's chosen locale (same rule as
 * localRuleDeny/tEnglish above). For the risk stage's own six axis reasons
 * this reaches for MODEL_RISK_REASON's own model-facing phrasing first --
 * GATE_CATALOG.en's text for the same keys is written for a PERSON ("...
 * checks with you...", "...leaves your machine") and was, until this fix,
 * handed to the model verbatim. Falls back to the person-facing English for
 * any key MODEL_RISK_REASON does not cover (e.g. reason.noDestinationMatched,
 * which addresses nobody in particular to begin with).
 */
function resolveGateActionReasonEnglish(reason: GateActionReason): string {
  if (isDestinationReasonKey(reason.key)) {
    return translateReason(DESTINATION_CATALOG, 'en', { key: reason.key, params: reason.params })
  }
  return modelRiskReasonFor(reason.key as GateKey, decidedBy()) ?? translateReason(gateCatalogFor(decidedBy()), 'en', { key: reason.key as GateKey, params: reason.params })
}

/**
 * The REFUSED-style, model-facing message for a `prohibits` policy's own
 * hard stop -- decideGateAction's `verdict: 'deny'` with a non-null
 * `policyId`. Same wording pattern as localRuleDeny (see i18n_gate.ts's own
 * `policyDeny` key): the model is told plainly it cannot run this and must
 * not route around it, naming the policy and its rule rather than a local
 * rule's own catalog description. `gate.reasons` always carries exactly the
 * one `policy.forbidden` rationale entry for this case (see
 * interpretDestinationPolicy in decisions.ts); a missing `rule` param
 * (never happens in practice) falls back to the empty string rather than
 * throwing -- this text must never be the reason a stop fails to emit.
 */
function policyDenyReasonEnglish(gate: GateActionResult): string {
  const rule = gate.reasons.find((r) => r.key === 'policy.forbidden')?.params?.rule ?? ''
  // JEVADV-110: the one shipped prohibits policy with a safe form an agent can
  // take on its own says so, instead of sending the agent to a person.
  return tEnglish(gate.policyId === 'never_write_to_main' ? 'policyDenyMain' : 'policyDeny', { policyId: gate.policyId ?? '', rule })
}

type Decision = 'allow' | 'deny' | 'ask'

/**
 * Every NEVER_SILENTLY rule below denies by default: all nine switches in
 * DEFAULT_DENY_TIER_SWITCHES (src/core/deny_tier_config.ts) are `true`. A
 * rule's `denyToggle` names its switch -- `denyResetClean` guards two
 * entries -- and turning one off downgrades its rules to 'ask', never to
 * 'allow'.
 *
 * This used to be three rules (`rm -rf /`, DROP/TRUNCATE, terraform
 * destroy), with force push, pushes to protected branches, reset/clean,
 * kubectl delete|drain and `curl | bash` left at 'ask' because a person was
 * right there to answer. The approvals log overturned that (see the module
 * note above and deny_tier_config.ts): the question was answered "yes"
 * almost every time, or not at all, so it bought attention rather than
 * safety. What did not change is the floor: no switch reaches 'allow'.
 */

/**
 * resetClean's raw-text-over-SCANNED-segment check (T10, JEVADV-28): read
 * through someSegmentMatches, so it only ever sees a segment reduced to the
 * text a shell -- or the program that segment names -- would actually treat
 * as a run (see git_discard.ts's module note on the allowlist inversion).
 * It exists for a command that IS parseable but is not shell syntax at all,
 * e.g. `python3 -c "...os.system('git reset --hard')..."` --
 * discardsUncommittedWork's tokenizer only understands shell grammar, so it
 * cannot look inside a Python string, but the string's own text is visible
 * (python3's `-c` argument is a known CODE position, never hidden -- see
 * git_discard.ts's INTERPRETER_CODE_FLAGS) and this pattern only needs to
 * find it there. Allows a flag or two between `reset` and `--hard` (`git
 * reset --quiet --hard`), same as discardsUncommittedWork's own
 * args-not-order reading of --hard.
 */
const RESET_CLEAN_RAW_PATTERN = /git\s+(reset(\s+-\S+)*\s+--hard|clean\s+(-\S*f\S*|--force))/

/**
 * One rule's outcome: `'deny'` means "this rule's pattern matched in command
 * position" (still subject to the rule's own `denyToggle` below); `'code'`
 * (the advise-model release) means "this rule's pattern matched, but ONLY
 * because an ambiguous interpreter-code position was visible" -- the gate
 * cannot tell executed code from data there, so this becomes an advice to
 * the coding model, never a hard stop, whatever the rule's own `denyToggle`
 * says; `'ask'` means "this rule's pattern matched, but ONLY as a mention"
 * -- the NEVER_SILENTLY loop below (JEVADV-37, odd/tasks/release-0.5.1.md)
 * treats that exactly like `null`: it is not a local-rule match at all, and
 * the command falls through to the ordinary Jev path instead of stopping
 * locally; `null` means no match at all. Every non-deny outcome makes the
 * loop move on to the next rule.
 */
type RuleOutcome = 'deny' | 'code' | 'ask' | null

/**
 * What a NEVER_SILENTLY rule's `evaluate` actually needs: the command text
 * (already de-heredoc'd) and the cwd the hook itself was invoked from.
 * `cwd` exists only for pushProtectedRule below (JEVADV-39) -- every other
 * rule ignores it -- but it is threaded through every rule uniformly rather
 * than special-cased, so the array's own shape (`{ evaluate, why,
 * denyToggle }[]`) never has to distinguish "rules that read cwd" from
 * "rules that don't".
 */
interface RuleContext {
  readonly command: string
  readonly cwd: string
}

/**
 * forcePush, pushProtected and resetClean read the command through
 * git_discard.ts's someSegmentMatches (odd/tasks/release-0.5.1.md JEVADV-36):
 * a match in COMMAND POSITION (including a real shell/interpreter wrapper's
 * own command, `$(...)`/backticks, or an interpreter CODE string) resolves
 * to `'deny'`; a match that exists ONLY because a quoted argument of some
 * OTHER, non-executing program stayed visible resolves to `'ask'` instead --
 * a MENTION, which the NEVER_SILENTLY loop below (JEVADV-37) routes to the
 * ordinary Jev path rather than stopping locally to ask a person who may not
 * be there to answer. See someSegmentMatches' own doc comment
 * (src/core/git_discard.ts) for exactly how the two scan passes decide this.
 */
// A global option with its value, joined (`--context=prod`, `-chdir=infra`)
// or as the next word (`--context prod`, `-n web`).
const KUBECTL_DELETE_SHAPE = /\bkubectl(\s+--?[\w-]+(=\S+|\s+(?!-)\S+)?)*?\s+(delete|drain)\b/
function terraformShape (verb: string): RegExp {
  return new RegExp(`\\b(terraform|tofu)(\\s+-[\\w-]+(=\\S+)?)*\\s+${verb}\\b`)
}

function segmentRule(pattern: { test(segment: string): boolean }): (ctx: RuleContext) => RuleOutcome {
  return (ctx) => someSegmentMatches(ctx.command, pattern)
}

/**
 * A real `curl`/`wget` in COMMAND POSITION piping into a real shell in
 * COMMAND POSITION of the NEXT pipeline stage -- the fix for a live false
 * positive (2026-09-26): a heredoc passed to `python3 -` that edited a JSON
 * description containing the text "curl | bash" was hard-refused as "runs a
 * downloaded script", even though no shell ever saw that text -- it was a
 * quoted Python string, not a pipeline.
 *
 * curlPipeShell used to be a single whole-command regex
 * (`/curl[^|]*\|\s*(bash|sh|zsh)\b/`) tested against the RAW, unsplit
 * command text -- the one NEVER_SILENTLY rule with no mention-vs-command
 * treatment at all, unlike rmRf/dropTable/kubectl (0.5.1). Fixed here with
 * TWO checks, both reusing this file's existing pipeline/segment parsing
 * (splitOnCommandSeparatorsDetailed and someSegmentMatches) rather than a
 * new parser:
 *
 *   1. A genuine TOP-LEVEL pipe: `splitOnCommandSeparatorsDetailed` already
 *      tells two commands joined by a real, unquoted `|` apart from one
 *      quoted whole (`grep -n "curl | bash" x`, `echo "... curl | bash"`,
 *      where the `|` never becomes a joiner at all because it sits inside
 *      quotes). For each segment immediately preceded by a bare `|` joiner
 *      (never `||`, which is logical-or, not a pipe), each STAGE is checked
 *      on its own through someSegmentMatches -- a plain, standalone segment
 *      with no separators left inside it, so this is exactly the same
 *      command-position scan every other rule already gets, just applied to
 *      each side of the pipe rather than the joined whole (which is what
 *      the OLD whole-command regex could not do: a segment split on `|`
 *      separates the curl from the shell it feeds, so a spanning pattern
 *      run through someSegmentMatches on the FULL command would silently
 *      never match a real pipe at all -- this is why the two stages are
 *      checked SEPARATELY, each anchored to its own start, rather than as
 *      one someSegmentMatches call over a spanning pattern).
 *   2. The SAME shape sitting inside ONE segment's own text -- an
 *      interpreter-code string (`python3 -c "...curl ... | bash..."`) or a
 *      mention (a quoted argument of some other, non-executing program) --
 *      is never a genuine top-level pipe (a real one is always split apart
 *      by (1) above), so it is read with the ORIGINAL spanning pattern
 *      through someSegmentMatches over the whole command: an interpreter
 *      CODE position stays visible only under "command" mode, giving
 *      `'code'` (an advice, exactly like every other rule's own
 *      interpreter-code match); a plain mention stays visible only under
 *      "visible" mode, giving `'ask'` (routed to the ordinary Jev path,
 *      never a local stop); a known DATA position (grep's pattern, echo's
 *      argument, ...) stays opaque in every mode, giving `null`.
 *
 * Both the per-stage patterns and the spanning pattern anchor the shell
 * name to the STAGE's own start (`^(?:sudo ...)?(bash|sh|zsh|dash|ksh)(\s|$)`
 * for the per-stage check; `\|\s*(?:sudo ...)?(bash|sh|zsh|dash|ksh)\b` for
 * the spanning one, where `\s*` cannot skip over an intervening word) so
 * neither ever matches a plain FILENAME that merely ends in `.sh`
 * (`curl -fsSL x | tee install.sh` must stay unmatched: `tee`, not a shell,
 * is what actually runs).
 *
 * 0.6.12 F-04 widened it (curlToShellOutcome, deny_rule_shapes.ts): any
 * later stage of the pipeline (`curl | tee f | bash`), `/bin/bash`, `env
 * bash`, an interpreter reading its program on stdin (`| python3`), and a
 * download's output run by `bash -c "$(curl ...)"`, `eval`, `source` or
 * `bash <(curl ...)`.
 */
function curlPipeShellRule(ctx: RuleContext): RuleOutcome {
  return curlToShellOutcome(ctx.command)
}

/**
 * pushProtected's own two-level match (segmentRule, same as forcePush above)
 * plus one narrowing step (JEVADV-39, odd/tasks/release-0.5.1.md T-lane-a):
 * a push naming main/master/production is only a shared-branch push once
 * its remote actually resolves to somewhere shared. `git push -u origin
 * main` in a brand-new personal repo whose `origin` is a LOCAL bare
 * directory (or a `file://` URL given directly) is not that -- it downgrades
 * a COMMAND-position match to `null`, not `'ask'`, so it takes the exact
 * same ordinary-Jev-path route a mention already does, never a local stop
 * either way. A MENTION-severity match is untouched: nothing about the
 * remote matters for text that was never actually run.
 *
 * Deliberately narrow: resolvePushRemoteIsLocal (src/core/push_remote.ts)
 * fails CLOSED (returns `false`) on anything it cannot positively resolve
 * without the network -- an unknown remote name, an unreadable config, a
 * GitHub/GitLab/SSH/HTTPS remote -- so every one of those keeps today's
 * `'deny'` exactly as before. Force push stays denied everywhere, including
 * to a local remote: that is forcePush's own rule above, untouched by this.
 */
function pushProtectedRule(ctx: RuleContext): RuleOutcome {
  // 0.6.12 F-03: the remote is read in the repository the push acts on.
  // 0.6.13 T0b: a push naming no destination is judged by where git would send it.
  return protectedPushOutcome(ctx.command, ctx.cwd, homedir(), (push, dir) => resolvePushRemoteIsLocal({ command: push, cwd: dir }), (dir, head) => resolveImplicitPushDestination({ cwd: dir, head }))
}

/**
 * `git reset --hard` and `git clean -f` throw away uncommitted work with no
 * reflog behind them -- the closest call of the nine, since the blast
 * radius is one working tree. The same loss through `git checkout --
 * <path>`, `git checkout .`, `git checkout -f` or `git restore <path>`: the
 * working tree is overwritten and uncommitted changes are gone. This form
 * discarded an agent's work in a real session while reset/clean did not
 * know it. A branch switch, `-b`/`-B`, `git switch` and `git restore
 * --staged` are not matched -- see src/core/git_discard.ts for each reason.
 * All four subcommands share `rule.resetClean` on purpose: that text
 * ("discards uncommitted work -- nothing to recover it from") names the
 * effect, not the command.
 *
 * discardsUncommittedWork already segments the command on its own and
 * extracts `$(...)`/backticks/`bash -c`/`eval` first, so this reads the
 * WHOLE command, never a pre-split segment -- pre-splitting here would
 * break its substitution extraction. Until T8 (odd/tasks/release-0.5.1.md,
 * JEVADV-24) reset/clean were matched by their OWN separate, quote-blind
 * regex here -- a `printf` whose double-quoted argument merely SPELLED OUT
 * `git reset --hard` was refused as if that command had run. Folding
 * reset/clean into discardsUncommittedWork's tokenizer fixed that, and T10
 * (JEVADV-28) added someSegmentMatches(RESET_CLEAN_RAW_PATTERN) as a second
 * check reading each segment through the SAME visibility rules forcePush/
 * pushProtected already use, so a command spelled out through a non-shell
 * interpreter is still caught even though discardsUncommittedWork's
 * tokenizer, which only understands real shell syntax, cannot see into it.
 *
 * There used to be a THIRD disjunct here -- `cannotScanWithConfidence(command)
 * && RESET_CLEAN_FALLBACK_PATTERN.test(command)`, a second, quote-blind
 * regex kept as an explicit fallback for the one input someSegmentMatches'
 * own scan cannot parse with confidence (an unbalanced quote). It is
 * removed (odd/tasks/release-0.5.1.md JEVADV-36, review-3 follow-up on
 * this rule's dead-fallback question): someSegmentMatches now performs that
 * exact fallback ITSELF, per segment, matching the raw segment text and
 * resolving it to 'deny' whenever its own scan fails -- see its doc comment
 * in src/core/git_discard.ts. A second copy of the same fallback, gated on
 * `cannotScanWithConfidence` over the WHOLE unsplit command rather than one
 * segment, added no case this one does not already cover, and reading the
 * unsplit command risked the opposite mistake (treating an unrelated
 * segment's own unterminated quote as reason to fall back for a segment
 * that parsed just fine).
 */
function resetCleanRule(ctx: RuleContext): RuleOutcome {
  discardLossFound = null
  const assessment = assessDiscard(ctx.command, ctx.cwd, homedir(), gitOutput, RESET_CLEAN_RAW_PATTERN)
  discardLossFound = assessment.loss
  return assessment.severity
}

/**
 * 0.6.24 T1 (JEVADV-100): what resetCleanRule found would be lost, handed to
 * the emit below because a rule returns only its outcome. The hook is one
 * process per command and tier 1b evaluates each rule once, so this is never
 * stale; it is null for a refusal the check could not read (today's text).
 */
let discardLossFound: DiscardLossDetail | null = null

/**
 * What the model may do instead of being told to ask a person: set the work
 * aside with a stash (reversible: `git stash pop` brings it back) as a
 * command of its own, then run the discard again. The two are never chained
 * on one line, because the tree is read before the line runs. A stash entry
 * carries a tag so it can be found among those other worktrees add to the
 * shared stack.
 */
function discardWayForward(loss: DiscardLossDetail): string {
  const stash = stashCommandFor(loss, `jev-discard-${Date.now().toString(36)}`)
  if (stash === null) return 'If the changes are not needed, commit or stash them first, as a separate command, then run the discard again.'
  return `If the changes are not needed, set them aside first with this command, on its own: \`${stash}\` (a stash is reversible: \`git stash pop\` brings it back), then run the discard again. If they are real work, commit them instead. If these are files a tool regenerates on its own, say so and the person can list them in the Advisor panel.`
}

/**
 * JEVADV-110: the whole-tree stash for a refused discard whose loss the check
 * could not read (so there are no paths to name). Tagged like
 * discardWayForward's, because the stash stack is shared across worktrees.
 */
function discardStashCommand(): string {
  return `git stash push -u -m 'jev-discard-${Date.now().toString(36)}'`
}

/** What would be lost, in words: "2 modified files, e.g. src/x.ts", in the language `translator` speaks. */
function describeDiscardLoss(loss: DiscardLossDetail, translator: (key: GateKey, params?: Readonly<Record<string, string>>) => string): string {
  const quantity = loss.count === 1 ? 'one' : 'other'
  return translator(`discardLoss.${loss.kind}.${quantity}`, { count: String(loss.count), example: loss.example })
}

/** resetCleanRule's own spelling-only reading: no git call, for naming a segment of a rule that already matched. */
function resetCleanSpelling(ctx: RuleContext): RuleOutcome {
  if (discardsUncommittedWork(ctx.command)) return 'deny'
  return someSegmentMatches(ctx.command, RESET_CLEAN_RAW_PATTERN)
}

/**
 * Tier 1b: the rules that never run unannounced. `why` is a catalog key,
 * resolved at emit time in the panel's chosen language.
 *
 * Every rule carries a `denyToggle`, and every toggle denies by default:
 * `deny` refuses the call and hands the reason to the model, which then picks
 * another approach, while `ask` stops the person and waits. Running with
 * permission prompts off is a deliberate choice that agents should not sit
 * waiting on a human, and an `ask` quietly puts that waiting back. Turning a
 * switch off downgrades that one rule's OWN `'deny'` outcome to `'ask'` --
 * never to `'allow'`, and never touches a rule's own `'ask'` outcome (see
 * the NEVER_SILENTLY loop below: the switch only ever matters once a rule
 * has already decided `'deny'`).
 *
 * Only the agent is refused. The person can always run the command in a
 * terminal, which is what the deny message tells them.
 */
/**
 * A leading `+` on a refspec IS a force push -- `git push origin +main`
 * rewrites main exactly the way `--force`/`-f` would, just scoped to that
 * one ref (git's own `+<src>:<dst>` / bare `+<ref>` forced-update syntax).
 * `(?:^|\s)\+\S` requires the `+` to actually START a token (preceded by
 * whitespace or the beginning of the segment, never mid-word) and to be
 * followed by a non-whitespace character, so a bare `+` alone never matches
 * and this can never fire on an unrelated `+` inside some other argument.
 * Found while building the own-branch-push allow (push_own_branch.ts):
 * this rule's own `(--force|-f)\b` pattern never matched `+feature/x` at
 * all, which is a real gap this closes rather than works around.
 */
const NEVER_SILENTLY: readonly {
  readonly evaluate: (ctx: RuleContext) => RuleOutcome
  readonly why: GateKey
  readonly denyToggle: DenyToggleKey
}[] = [
  // Two-level rules (odd/tasks/release-0.5.1.md JEVADV-36, and the
  // advise-model release): read through someSegmentMatches, which is what
  // can return 'code' or 'ask' as well as 'deny' -- see segmentRule's own
  // doc comment above. A leading `--force` NOT followed by `-with-lease`/
  // `-if-includes`: a `--force-with-lease` rebase against your OWN,
  // non-shared branch is normal rebase flow (pushProtectedRule below still
  // catches one aimed at a shared branch), and plain `--force`/`-f`/a
  // `+refspec` are unaffected. 0.6.12 F-02: clustered flags (`-fu`) and git
  // global options before `push` (`-C dir`, `--no-pager`) -- FORCE_PUSH_SHAPE.
  { evaluate: segmentRule(FORCE_PUSH_SHAPE), why: 'rule.forcePush', denyToggle: 'denyForcePush' },
  { evaluate: pushProtectedRule, why: 'rule.pushProtected', denyToggle: 'denyPushProtected' },
  // Irrecoverable, and beyond any repo: the whole home directory or the
  // filesystem root, in every flag and path spelling (0.6.12 F-01), read
  // segment by segment so a mention stays data -- see deny_rule_shapes.ts.
  { evaluate: (ctx) => recursiveRmOfRootOrHomeOutcome(ctx.command, ctx.cwd, homedir()), why: 'rule.rmRf', denyToggle: 'denyRmRf' },
  { evaluate: resetCleanRule, why: 'rule.resetClean', denyToggle: 'denyResetClean' },
  // Irrecoverable without a backup nobody can assume exists. `DROP TABLE`
  // inside a `psql -c`/`mysql -e` argument is unambiguous SQL execution, not
  // ambiguous interpreter code -- see git_discard.ts's SQL_EXEC_FLAGS -- so
  // it keeps denying outright, never softening to 'code'/advice.
  // 0.6.15 T3 (N-07): SQL fed to the client on stdin (a pipe, a here-string,
  // a heredoc) is the same statement, read by droppedTableOutcome.
  { evaluate: (ctx) => droppedTableOutcome(ctx.command), why: 'rule.dropTable', denyToggle: 'denyDropTable' },
  // The tools' own global options may come before the verb (`kubectl
  // --context prod delete`, `-n web`, `terraform -chdir=infra apply`): the
  // same command as the plain spelling (0.6.13 T3), as git's are for a push.
  { evaluate: segmentRule(KUBECTL_DELETE_SHAPE), why: 'rule.kubectlDelete', denyToggle: 'denyKubectlDelete' },
  { evaluate: segmentRule(terraformShape('apply')), why: 'rule.terraformApply', denyToggle: 'denyTerraformApply' },
  { evaluate: segmentRule(terraformShape('destroy')), why: 'rule.terraformDestroy', denyToggle: 'denyTerraformDestroy' },
  // curlPipeShell (see curlPipeShellRule's own doc comment above): a real
  // curl/wget piping into a real shell, in command position on both sides,
  // never a mention (a quoted grep/echo argument) or data (a heredoc body
  // handed to a non-shell program).
  { evaluate: curlPipeShellRule, why: 'rule.curlPipeShell', denyToggle: 'denyCurlPipeShell' },
]

type HookInput = { readonly command: string; readonly cwd: string; readonly toolUseId: string | null; readonly sessionId: string | null }

function readHookInput(): HookInput | null {
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  const toolInput = record['tool_input']
  if (typeof toolInput !== 'object' || toolInput === null) return null
  const command = (toolInput as Record<string, unknown>)['command']
  if (typeof command !== 'string' || command.trim().length === 0) return null
  const cwd = typeof record['cwd'] === 'string' ? record['cwd'] : process.cwd()
  // Carried so a later PostToolUse/PermissionDenied can be joined back to the
  // question this process asked. Absent in a hand-made payload, which only
  // means that one decision goes unlabelled.
  const rawId = record['tool_use_id']
  const toolUseId = typeof rawId === 'string' && rawId.length > 0 ? rawId : null
  // The advise-model release's retry pass keys on this: a missing session_id
  // means no retry pass at all (conservative) -- see gate_advice_retry.ts's
  // own module note and this file's own checkAdviceRetryPass.
  const rawSessionId = record['session_id']
  const sessionId = typeof rawSessionId === 'string' && rawSessionId.length > 0 ? rawSessionId : null
  return { command, cwd, toolUseId, sessionId }
}

/**
 * `permissionDecisionReason` is the MODEL-facing text (English for a deny,
 * the developer's own locale for a policy ask -- unchanged by 0.5.2).
 * `systemMessage`, when supplied, is the separate PERSON-facing line: 0.5.2
 * stopped deriving it FROM `reason` (a local rule's hard stop used to show
 * the model's own English REFUSED text inside the person's status line,
 * even in `es`) -- every caller now builds its own, already-localized
 * systemMessage naming the command and a concrete effect or rule, and hands
 * it in explicitly. Omitted entirely for a silent path (an ordinary clean
 * `allow`): an 'allow' per command would be noise that buries the one
 * notice that mattered. The one deliberate exception is the identical-retry
 * pass (tryAdviceRetryPass): a truthful `allow` that DOES get a visible
 * line, because a silent success there is indistinguishable from the model
 * quietly doing something else instead.
 */
function emit(decision: Decision, reason: string, systemMessage?: string): void {
  const payload: Record<string, unknown> = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  }
  if (systemMessage !== undefined) payload['systemMessage'] = systemMessage
  // 0.6.13 T5 (JEVADV-68): written synchronously, because the process exits
  // as soon as main() returns (see the end of this file); a pipe write on
  // macOS is asynchronous and could be cut off by that exit.
  writeSync(1, JSON.stringify(payload))
}

/** No verdict: the permission follows its normal course. This is the default exit. */
function passThrough(): never {
  process.exit(0)
}

/**
 * No verdict, but with a notice: the permission follows its course (failing
 * open is still correct), but the user learns that Jev couldn't weigh in --
 * failing open in silence is worse than failing open with one line. Used
 * for the missing key, an unreachable Jev and the authentication rejection
 * (401/403), each only once per mark (see readAuthWarned/writeAuthWarned and
 * their siblings): every command repeating the same notice would be as noisy
 * as never warning at all.
 *
 * 0.6.19 M2 (JEVADV-70): the payload carries the notice only, no
 * `permissionDecision`. It used to say 'allow', which approved the command
 * on the gate's behalf and skipped Claude Code's own permission prompt for a
 * command nobody judged; with no decision, Claude Code's own permission
 * flow decides, exactly as it would without the plugin.
 */
function passThroughWithNotice(message: string): never {
  writeSync(1, JSON.stringify({ systemMessage: t('notice', { message }) }))
  process.exit(0)
}

type CacheEntry = GateCacheEntry

/**
 * The cache key for a command, or null when it must not be cached.
 *
 * It used to hash the literal command text, which over 702 real decisions
 * hit 3.1% of the time: commands almost never repeat verbatim. The key is
 * now the command's SHAPE (see src/core/command_shape.ts), which collapses
 * `node --test a.test.ts` and `node --test b.test.ts` into one entry while
 * keeping `rm -rf dist` apart from `rm -rf ../other-project` -- measured at
 * 1.37 and 2.13, so merging those two would be a hole, not a cache.
 *
 * Null means "ask every time": a command whose meaning cannot be known
 * without running it never borrows another command's answer.
 *
 * The hashed material is prefixed with decisions.ts's own
 * GATE_DECISION_RULES_VERSION, not just the shape -- see that constant's
 * own comment (review-3ca73b9da09b0927, R3/R4 on JEVADV-26/T3). Without it,
 * an `allow` cached before a decision-rule change (e.g. CONSEQUENCE_NOISE_
 * MARGIN's introduction) keeps replaying after the upgrade, for a command
 * the NEW rules would no longer silently allow -- an older entry now simply
 * misses instead of being trusted across a rule change it never saw.
 *
 * JEVADV-48: the hashed material also carries
 * gatePolicyFingerprint's own fingerprint of `policies` (the same
 * destination/scope-filtered `commandScopedPolicies` askJev judges this
 * command against) and `consequenceCeiling` (the matched destination's own
 * autonomy override, when it has one). Without this, an `allow` cached
 * before a team added a `requires_human`/`prohibits` policy that covers
 * this exact command kept being served from the cache for up to
 * gate_cache.ts's own GATE_CACHE_TTL_MS (30 days) after the policy was
 * added -- verified on the owner's own machine, 2026-09-26. Unchanged
 * policies (including one filtered out for this destination or command
 * scope, or one whose stored `kind` merely got migrated from its legacy
 * Spanish spelling to English) fingerprint identically, so this never
 * costs a hit it didn't have to.
 */
function cacheKey(command: string, context: string, cwd: string, destinationId: string | null, treeRoot: string | null, policies: readonly Policy[], consequenceCeiling: number | undefined, localAllowKind: LocalAllowKind | null = null, providerSettings: ProviderSettings | null = null): string | null {
  const shape = commandShape(command, { cwd, home: HOME_PATHS.home, destinationId, treeRoot: treeRoot ?? undefined, repoContext: context })
  if (shape === null) return null
  const fingerprint = gatePolicyFingerprint({ policies, seedScopeById: SEED_SCOPE_BY_ID, consequenceCeiling })
  // 0.6.28: a command that qualifies for a local allow (src/core/local_allow.ts)
  // is judged by its policies alone, never by the risk axes, so its verdicts
  // are its own: a command of the same shape that does not qualify must
  // never replay them, nor they its. Every other key is byte-identical.
  const qualified = localAllowKind === null ? '' : `:local-allow=${localAllowKind}`
  // Multi-provider, review note 13: verdicts are keyed by who may answer them,
  // so changing the mode or the Clef model never replays another provider's
  // verdict. Jev-only keys are byte-identical to before.
  const providers = providerSettings === null || providerSettings.mode === 'jev' ? '' : `:providers=${providerSettings.mode}/${providerSettings.clefModel}`
  return createHash('sha256').update(`v${GATE_DECISION_RULES_VERSION}:${shape}:${fingerprint}${qualified}${providers}`).digest('hex').slice(0, 24)
}

/**
 * Reads the cache, dropping expired and malformed entries (see
 * pruneGateCache, src/core/gate_cache.ts, for the TTL and its rationale).
 * When anything was dropped, the pruned set is persisted immediately so
 * this file doesn't quietly keep growing with verdicts nobody can use
 * anymore -- best-effort, same fail-open discipline as writeCache itself.
 */
function readCache(): Record<string, CacheEntry> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(CACHE_PATH, 'utf8'))
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null) return {}
  const { fresh, changed } = pruneGateCache(parsed as Record<string, unknown>)
  if (changed) writeCache(fresh)
  return fresh
}

function writeCache(cache: Record<string, CacheEntry>): void {
  try {
    mkdirSync(dirname(CACHE_PATH), { recursive: true })
    writeFileSync(CACHE_PATH, JSON.stringify(cache), 'utf8')
  } catch {
    // A cache that can't be written is never a reason to block anything.
  }
}

// ---------------------------------------------------------------------------
// The advise-model release: the advice retry-pass state, and the git-status
// reads that power recoverability naming. Both fail open, same discipline
// as every other read in this file: a missing/unreadable/malformed state
// never blocks anything, it just means the next command is judged fresh.
// ---------------------------------------------------------------------------

function readAdviceRetryState(): Record<string, number> {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(ADVICE_RETRY_PATH, 'utf8'))
  } catch {
    return {}
  }
  const { fresh, changed } = pruneAdviceRetryState(parsed)
  if (changed) writeAdviceRetryState(fresh)
  return fresh
}

function writeAdviceRetryState(state: Readonly<Record<string, number>>): void {
  try {
    mkdirSync(dirname(ADVICE_RETRY_PATH), { recursive: true })
    writeFileSync(ADVICE_RETRY_PATH, JSON.stringify(state), 'utf8')
  } catch {
    // A retry-pass state that can't be written only costs the next identical
    // retry a fresh advice instead of a pass -- never a reason to block.
  }
}

/**
 * Whether (sessionId, command) already has a fresh advice on record -- an
 * identical retry within the window. `sessionId === null` (missing on the
 * hook's own stdin) always answers false: a missing session_id means no
 * retry pass at all, conservative by design (see gate_advice_retry.ts).
 */
function checkAdviceRetryPass(sessionId: string | null, command: string): boolean {
  if (sessionId === null) return false
  const key = adviceRetryKey(sessionId, command)
  const advisedAt = readAdviceRetryState()[key]
  return advisedAt !== undefined && isAdviceRetryFresh(advisedAt, Date.now())
}

/** Marks that an advice was just issued for (sessionId, command), opening its retry window. A missing session_id writes nothing -- there is nothing to key it by. */
function recordAdviceIssued(sessionId: string | null, command: string): void {
  if (sessionId === null) return
  const state = readAdviceRetryState()
  writeAdviceRetryState({ ...state, [adviceRetryKey(sessionId, command)]: Date.now() })
}

// JEVADV-111: the advice-outcome store. Every read fails open to an empty
// store and every write is best effort: a store that cannot be read only
// means the advice is given as before.
function readAdviceOutcomes(): AdviceOutcomeStore {
  try {
    return parseAdviceOutcomes(JSON.parse(readFileSync(ADVICE_OUTCOMES_PATH, 'utf8')))
  } catch {
    return EMPTY_ADVICE_OUTCOMES
  }
}

/** Written to a temporary file and renamed over the store, so a reader never sees half a file. */
function writeAdviceOutcomes(store: AdviceOutcomeStore): void {
  const temporary = `${ADVICE_OUTCOMES_PATH}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(ADVICE_OUTCOMES_PATH), { recursive: true })
    writeFileSync(temporary, JSON.stringify(store), 'utf8')
    renameSync(temporary, ADVICE_OUTCOMES_PATH)
  } catch {
    // Not learned this time; the advice is still given as before.
  }
}

/** A risk advice with advice key `key` was issued: wait for its identical retry, or for its window to close. */
function learnAdviceIssued(sessionId: string | null, command: string, actingCwd: string, key: string): void {
  if (sessionId === null) return
  writeAdviceOutcomes(recordOutcomeAdviceIssued(readAdviceOutcomes(), adviceRetryKey(sessionId, command), projectName(actingCwd), key, Date.now()))
}

/**
 * The identical command was retried: its advice changed nothing. Only a
 * pending risk advice is counted; returns whether this was one, so the retry's
 * own log row carries the advice key the replay links it by.
 */
function learnIdenticalRetry(sessionId: string | null, command: string): boolean {
  if (sessionId === null) return false
  const store = readAdviceOutcomes()
  const key = adviceRetryKey(sessionId, command)
  if (store.pending[key] === undefined) return false
  writeAdviceOutcomes(recordIdenticalRetry(store, key, Date.now()))
  return true
}

/**
 * 0.6.19 M4 (JEVADV-70): how long one git call may take before it is killed.
 * Every call below reads something the gate can do without (a project name,
 * a branch, recoverability for the advice text); a git that hangs -- a lock,
 * a network filesystem, a credential prompt -- would otherwise hold the hook
 * until Claude Code's own timeout. Ordinary calls take milliseconds.
 */
const GIT_TIMEOUT_MS = 1500

/**
 * Runs git and returns its stdout, or null when it fails, exits non-zero or
 * runs past GIT_TIMEOUT_MS. Null means "unknown": every caller already reads
 * a failed call that way, never as a reason to stop.
 *
 * Every call only reads, so none may leave the checkout's index.lock behind
 * (odd/tasks/hook-git-locks.md): GIT_OPTIONAL_LOCKS=0 keeps `status` and
 * `diff` from taking it to refresh the index, and an overrun gets SIGTERM,
 * on which git removes the lock files it holds (`add --dry-run` still takes
 * one). SIGKILL left a 0-byte lock in a large worktree whose status overran.
 */
function gitOutput(args: readonly string[], cwd: string): string | null {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGTERM' })
  } catch {
    return null
  }
}

/**
 * git for src/core/ignored_files.ts: `input` on stdin, the exit status kept
 * (`check-ignore` exits 1 for "none ignored"), and an environment with no
 * GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE or GIT_CONFIG* of the hook's own
 * (gitSubprocessEnv). Null when git cannot run, is killed or overruns
 * GIT_TIMEOUT_MS: the caller fails closed.
 */
function sanitizedGit(args: readonly string[], cwd: string, input: string): GitResult | null {
  const result = spawnSync('git', args, { cwd, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], env: gitSubprocessEnv(process.env), timeout: GIT_TIMEOUT_MS, killSignal: 'SIGTERM' })
  if (result.error !== undefined || result.status === null) return null
  return { status: result.status, stdout: result.stdout }
}

/** The repository root for recoverability resolution, or null when `cwd` is not inside a git repository at all (no recoverability naming, the advice still says what it can). */
function getRepoRootForAdvice(cwd: string): string | null {
  return gitOutput(['rev-parse', '--show-toplevel'], cwd)?.trim() ?? null
}

/** Already-fetched git status, read exactly once per advice -- `git status --porcelain --ignored -uall` plus `git ls-files`, the same two calls the validated advice-experiment prototype used (jobs/74914c09/tmp/advice-exp/proto-hook.mjs). Best-effort: any failure yields empty sets, which git_recoverability.ts reads as "nothing to protect" -- never a throw, never a block. */
function getGitStatusSetsForAdvice(repoRoot: string): GitStatusSets {
  const modified = new Set<string>()
  const untracked = new Set<string>()
  const ignored = new Set<string>()
  // A failed call leaves its sets empty; the caller reads that as "nothing resolved".
  const out = gitOutput(['status', '--porcelain', '--ignored', '-uall'], repoRoot) ?? ''
  for (const line of out.split('\n')) {
    if (line.length === 0) continue
    const code = line.slice(0, 2)
    const path = line.slice(3).trim().replace(/^"|"$/g, '')
    if (code === '??') untracked.add(path)
    else if (code === '!!') ignored.add(path)
    else modified.add(path)
  }
  const tracked = new Set((gitOutput(['ls-files'], repoRoot) ?? '').split('\n').filter((line) => line.length > 0))
  return { modified, untracked, ignored, tracked }
}

/**
 * ~60 chars for the PERSON-facing `<segment>` -- distinct from
 * gate_advice_text.ts's own SEGMENT_MAX_CHARS (80), which feeds the
 * MODEL-facing advice text and is a separate budget.
 */
const PERSON_SEGMENT_MAX_CHARS = 60

function truncateForPersonLine(text: string): string {
  const trimmed = text.trim()
  return trimmed.length <= PERSON_SEGMENT_MAX_CHARS ? trimmed : `${trimmed.slice(0, PERSON_SEGMENT_MAX_CHARS - 1)}…`
}

/**
 * The part of `command` that caused a LOCAL rule's own decision (0.5.2's
 * own person-facing line contract): re-runs `evaluate` on each of the
 * command's own segments in isolation, in order, and names the first one
 * that reproduces a match ('deny' or 'code') on its own. A rule that only
 * matches ACROSS two adjacent segments (curlPipeShellRule's own pipeline
 * pair) never reproduces on a single isolated segment, so this falls back
 * to the first segment affectedSegments (gate_advice_text.ts) would already
 * name -- the same heuristic every Jev-sourced line already uses. Without
 * this, a compound command (`npm test && rm -rf ~`) would name its FIRST
 * segment as "the part that caused the decision" even when a LATER one is
 * what actually matched.
 */
function matchedSegmentForRule(command: string, cwd: string, evaluate: (ctx: RuleContext) => RuleOutcome): string {
  for (const segment of splitOnCommandSeparators(command)) {
    const outcome = evaluate({ command: segment, cwd })
    if (outcome === 'deny' || outcome === 'code') return truncateForPersonLine(segment)
  }
  return truncateForPersonLine(affectedSegments(command)[0] ?? command)
}

/**
 * The part of `command` a Jev-sourced decision (a policy, or the risk
 * stage) is shown against -- Jev judges the WHOLE command, not one local
 * rule's own pattern, so the best available naming is the first segment
 * that changes something at all, same as the model-facing text already
 * uses (affectedSegments, gate_advice_text.ts).
 */
function jevSegmentFor(command: string): string {
  return truncateForPersonLine(affectedSegments(command)[0] ?? command)
}

/** Resolves a concrete person-facing effect (gate_person_effect.ts) through GATE_CATALOG's own effect.* keys, in the active locale. */
function localizePersonEffect(input: ResolvePersonEffectInput): string {
  const effect = resolvePersonEffect(input)
  return effect.key === 'effect.namedFiles' ? t('effect.namedFiles', { files: (effect.files ?? []).join(', ') }) : tJudged(effect.key)
}

/**
 * Composes the full advice, resolving recoverability against the REAL,
 * CURRENT git status -- never a stale, cached one (see gate_cache.ts's own
 * module note on GateCacheDecision's "advise" entry: the shape cache stores
 * only the core English reason, and this is recomputed fresh on every
 * advice, cache hit or not, because the repository's own state can change
 * between two occurrences of the identical command SHAPE). The person-facing
 * effect is resolved the same way, fresh every time and for the same reason
 * (a named-files effect can only be known against the CURRENT git status).
 */
function buildAdviceForCommand(command: string, cwd: string, reasonsEnglish: readonly string[], sessionEligibleForRetry: boolean, effectSource: Omit<ResolvePersonEffectInput, 'recoverability'>) {
  const repoRoot = getRepoRootForAdvice(cwd)
  const recoverability = repoRoot === null ? undefined : resolveRecoverabilityTargets(command, cwd, repoRoot, getGitStatusSetsForAdvice(repoRoot))
  const personEffectSummary = localizePersonEffect({ ...effectSource, recoverability })
  return composeAdviceText({ command, reasons: reasonsEnglish, recoverability, sessionEligibleForRetry, personEffectSummary, judge: decidedBy() })
}

/**
 * Emits an advice: `permissionDecision: 'deny'` (the model is refused THIS
 * attempt, not asked -- Claude Code has no third verb), with a model-facing
 * reason that is never "REFUSED" and always carries the retry clause. The
 * person sees one short, non-blocking line, always -- unlike an ordinary
 * 'allow' this is never silent, because a person who never sees the model
 * changing course cannot tell an advice from the model simply doing
 * something else on its own. 0.5.2: the line names the command
 * (`segment`) alongside the concrete effect -- "avisó al modelo: {{effect}}"
 * named neither a command nor anything concrete on its own.
 */
function emitAdvice(segment: string, effect: string, modelText: string): void {
  const payload = {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: modelText },
    systemMessage: tJudged('advisedLine', { segment, effect }),
  }
  writeSync(1, JSON.stringify(payload))
}

/**
 * Whether an identical retry pass fires for (sessionId, command), and if so,
 * emits it: a truthful 'allow' (recorded stopReason 'advice-retry'), never a
 * fresh Jev call and never a fresh advice composition. Returns whether it
 * fired, so a caller that checked this BEFORE calling Jev at all (main()'s
 * own early check, below) knows to stop right there, and resolveAdviceOutcome
 * (which every advice path still funnels through) can reuse the exact same
 * check for the paths that reach it with no earlier chance to ask -- a local
 * rule's own advice, and a cache-hit replay of a previously-cached 'advise'
 * entry.
 *
 * 0.5.2: this used to be silent (the person had already seen the original
 * advice line once) -- but a silent success is indistinguishable from the
 * model quietly doing something else instead, so it now gets its own
 * visible line naming the command that went through.
 *
 * `source` records what WOULD have been asked, had the pass not fired --
 * 'jev' for the risk-stage/deploy-floor/cache-hit paths, 'local-rule' for a
 * local rule's own toggled-off/interpreter-code advice.
 */
function tryAdviceRetryPass(command: string, sessionCwd: string, cwd: string, sessionId: string | null, source: GateSource, latencyMs: number | null = null, teamInternal = false): boolean {
  if (!checkAdviceRetryPass(sessionId, command)) return false
  // 0.6.28: re-running an advised delivery line unchanged is the confirmation
  // the gate remembers for the repository. Never a local rule's own advice:
  // only the risk stage's advice may ever be relaxed later.
  if (source !== 'local-rule') learnAuthorization(command, sessionCwd, cwd)
  const learned = learnIdenticalRetry(sessionId, command)
  appendGateRecord(cwd, command, source, 'allow', latencyMs, 'advice-retry', null, teamInternal, null, learned ? adviceKey(command) : null)
  emit('allow', `${judgeName()}: identical retry within the advice window; proceeding.`, tJudged('advisedRetryLine', { segment: jevSegmentFor(command) }))
  return true
}

// ---------------------------------------------------------------------------
// 0.6.28: remembered delivery authorizations. The store is read and written
// here; what a delivery line is (src/core/delivery_class.ts) and how the store
// changes (src/core/gate_authorizations.ts) are pure. Every read fails open to
// an empty store and every write is best effort: an authorization that cannot
// be read only costs the ordinary advice, never a crash or a block.
// ---------------------------------------------------------------------------

function readAuthorizationStore(): AuthorizationStore {
  try {
    return parseAuthorizations(JSON.parse(readFileSync(AUTHORIZATIONS_PATH, 'utf8')))
  } catch {
    return EMPTY_AUTHORIZATIONS
  }
}

/** Written to a temporary file and renamed over the store, so a reader never sees half a file. */
function writeAuthorizationStore(store: AuthorizationStore): void {
  const temporary = `${AUTHORIZATIONS_PATH}.${process.pid}.tmp`
  try {
    mkdirSync(dirname(AUTHORIZATIONS_PATH), { recursive: true })
    writeFileSync(temporary, JSON.stringify(pruneExpired(store, Date.now())), 'utf8')
    renameSync(temporary, AUTHORIZATIONS_PATH)
  } catch {
    // Not remembered this time; the next confirmation tries again.
  }
}

/**
 * The delivery classes of `command` for `repo`: a push naming no branch read
 * where it runs (the leading `cd` target, else the session's cwd), and a pull
 * request named by URL (or a `--repo`/`-R`) accepted only when it is `repo` itself, and a
 * `git checkout <name>` only when `name` is a local branch there (otherwise
 * git reads it as a path and discards its changes).
 */
function deliveryClassesForCommand(command: string, sessionCwd: string, repo: string): readonly DeliveryClass[] | null {
  return deliveryClassesOf(command, {
    implicitPushDestination: (cdDir, head) => resolveImplicitPushDestination({ cwd: cdDir === null ? sessionCwd : resolve(sessionCwd, cdDir), head }),
    prUrlInRepository: (url) => repoIdentity(url.replace(/\/pull\/.*$/, ''), null) === repo,
    repoInRepository: (spec) => repoSpecIdentity(spec) === repo,
    isLocalBranch: (name, cdDir) => gitOutput(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], cdDir === null ? sessionCwd : resolve(sessionCwd, cdDir)) !== null,
  })
}

/** The repository `actingCwd` belongs to: its normalized origin URL, shared by every worktree and clone, else its root. */
function authorizationRepo(actingCwd: string): string | null {
  return repoIdentity(gitOutput(['remote', 'get-url', 'origin'], actingCwd), getRepoRootForAdvice(actingCwd))
}

function learnAuthorization(command: string, sessionCwd: string, actingCwd: string): void {
  const repo = authorizationRepo(actingCwd)
  if (repo === null) return
  const classes = deliveryClassesForCommand(command, sessionCwd, repo)
  if (classes === null) return
  writeAuthorizationStore(recordAuthorization(readAuthorizationStore(), repo, classes, new Date().toISOString()))
}

/**
 * A risk advice on a delivery line whose every class this repository already
 * confirmed: an allow, with Jev's advice handed to the model as non-blocking
 * context, the person told in one line, and the log row `authorized`.
 */
function tryAuthorizedPass(input: {
  readonly command: string
  readonly cwd: string
  readonly actingCwd: string
  readonly reasonsEnglish: readonly string[]
  readonly source: GateSource
  readonly latencyMs: number | null
  readonly teamInternal: boolean
}): boolean {
  const repo = authorizationRepo(input.actingCwd)
  if (repo === null) return false
  const classes = deliveryClassesForCommand(input.command, input.cwd, repo)
  if (classes === null) return false
  const store = readAuthorizationStore()
  if (!isAuthorized(store, repo, classes, Date.now())) return false
  writeAuthorizationStore(touchAuthorization(store, repo, classes, new Date().toISOString()))
  appendGateRecord(input.actingCwd, input.command, input.source, 'allow', input.latencyMs, 'authorized', null, input.teamInternal)
  const advice = input.reasonsEnglish.filter((reason) => reason.length > 0).join(' · ')
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: `${judgeName()}: this delivery was already confirmed in this repository; proceeding.`,
      additionalContext: `${judgeName()} advice (not a block; this delivery was already confirmed in this repository, so it runs): ${advice.length > 0 ? advice : 'it may affect something worth a second look'}`,
    },
    systemMessage: tJudged('authorizedLine', { segment: jevSegmentFor(input.command) }),
  }
  writeSync(1, JSON.stringify(payload))
  return true
}

/**
 * JEVADV-111: a risk advice in a project whose last advices with the same
 * advice key (gate_advice_outcomes.ts) were all re-run unchanged is judged
 * silently: an allow, the advice handed to the model as context in one
 * directive line, the log row `silent`. Nothing is shown to the person; the
 * decision log records it (`npm run measure-advice-outcomes`). Never a
 * policy, a local rule, the deploy/publish floor, or a command with no key.
 */
function trySilentJudgement(input: {
  readonly command: string
  readonly key: string
  readonly actingCwd: string
  readonly reasonsEnglish: readonly string[]
  readonly source: GateSource
  readonly latencyMs: number | null
  readonly teamInternal: boolean
}): boolean {
  if (!isSilentKey(readAdviceOutcomes(), projectName(input.actingCwd), input.key, Date.now())) return false
  appendGateRecord(input.actingCwd, input.command, input.source, 'allow', input.latencyMs, 'silent', null, input.teamInternal, null, input.key)
  const advice = input.reasonsEnglish.filter((reason) => reason.length > 0).join(' · ')
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      permissionDecisionReason: `${judgeName()}: allowed; advice given as context.`,
      additionalContext: `${judgeName()} (runs, not a block): ${advice.length > 0 ? advice : 'check the result before going on.'}`,
    },
  }
  writeSync(1, JSON.stringify(payload))
  return true
}

/**
 * The single choke point every advice path (the risk stage, fresh or
 * replayed from the shape cache; a local rule whose deny-tier switch is
 * off; an interpreter-code-only local-rule match) resolves through: the
 * retry pass is checked FIRST, so an identical retry always passes
 * regardless of which path produced the ORIGINAL advice, and only a fresh
 * (non-retry) occurrence ever composes and shows the advice text.
 *
 * By the time either of THIS function's own callers reaches it, main()'s own
 * early check (tryAdviceRetryPass, called before any Jev call -- see below)
 * has already run and found no pass; this call is therefore never redundant
 * with it -- it covers the two paths that never go anywhere NEAR that early
 * check at all: a local rule's own advice (decided before Jev is even
 * considered) and a cache-hit replay of a previously-cached 'advise' entry
 * (which also never calls Jev).
 */
function resolveAdviceOutcome(input: {
  readonly command: string
  readonly cwd: string
  /** Where the command acts (acting_location.ts), for the records; `cwd` when absent. */
  readonly actingCwd?: string
  readonly sessionId: string | null
  readonly toolUseId: string | null
  readonly reasonsEnglish: readonly string[]
  /** What resolvePersonEffect (gate_person_effect.ts) needs to name a concrete effect -- never the recoverability field itself, which buildAdviceForCommand always resolves fresh. */
  readonly effectSource: Omit<ResolvePersonEffectInput, 'recoverability'>
  /** The already-truncated, person-facing `<segment>` -- see matchedSegmentForRule/jevSegmentFor. */
  readonly segment: string
  readonly source: GateSource
  readonly stopReason: GateStopReason
  readonly latencyMs?: number | null
  /** 0.6.8 T3: the requires_human policies were set aside for this command. */
  readonly teamInternal?: boolean
  /** 0.6.28: a risk advice with no policy behind it (fresh, floored or replayed from the cache), which a remembered authorization may turn into an allow. Never set for a local rule's advice. */
  readonly authorizable?: boolean
  /** JEVADV-111: a risk-stage advice (never the deploy/publish floor, a policy or a local rule) that may be learned and judged silently when the command has an advice key. */
  readonly silenceable?: boolean
}): void {
  const { command, cwd, sessionId, reasonsEnglish, effectSource, segment, source, stopReason } = input
  const teamInternal = input.teamInternal ?? false
  if (tryAdviceRetryPass(command, cwd, input.actingCwd ?? cwd, sessionId, source, input.latencyMs ?? null, teamInternal)) return
  if (input.authorizable === true && tryAuthorizedPass({ command, cwd, actingCwd: input.actingCwd ?? cwd, reasonsEnglish, source, latencyMs: input.latencyMs ?? null, teamInternal })) return
  const key = input.silenceable === true && stopReason === 'risk' ? adviceKey(command) : null
  if (key !== null && trySilentJudgement({ command, key, actingCwd: input.actingCwd ?? cwd, reasonsEnglish, source, latencyMs: input.latencyMs ?? null, teamInternal })) return
  const sessionEligible = sessionId !== null
  const advice = buildAdviceForCommand(command, cwd, reasonsEnglish, sessionEligible, effectSource)
  appendGateRecord(input.actingCwd ?? cwd, command, source, 'advise', input.latencyMs ?? null, stopReason, null, teamInternal, null, key)
  recordAdviceIssued(sessionId, command)
  if (key !== null) learnAdviceIssued(sessionId, command, input.actingCwd ?? cwd, key)
  emitAdvice(segment, advice.effectSummary, advice.modelText)
}

/**
 * Whether the last authentication rejection was already warned about --
 * persisted alongside the cache because this process doesn't live between
 * commands (Claude Code spawns the hook once per command): without this
 * mark on disk, "once" would actually mean "on every command".
 */
function readAuthWarned(): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(AUTH_WARNED_PATH, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && (parsed as { warned?: unknown }).warned === true
  } catch {
    return false
  }
}

function writeAuthWarned(warned: boolean): void {
  try {
    mkdirSync(dirname(AUTH_WARNED_PATH), { recursive: true })
    writeFileSync(AUTH_WARNED_PATH, JSON.stringify({ warned, at: Date.now() }), 'utf8')
  } catch {
    // A mark that can't be written is never a reason to block anything;
    // worst case, the notice repeats next time.
  }
}

/**
 * Same marker shape as readAuthWarned/writeAuthWarned, for the OTHER way
 * Jev goes quiet: no key configured at all (see decideNoKeyNotice,
 * src/core/gate_key_notice.ts, for the warn-once/reset rule itself). A
 * missing key must never block a command, but a plugin whose whole purpose
 * is judging commands, quietly judging nothing forever, is the worst
 * failure this thing can have -- especially since the local, no-key-needed
 * rules keep running and mask that the rest is gone.
 */
function readNoKeyWarned(): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(NO_KEY_WARNED_PATH, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && (parsed as { warned?: unknown }).warned === true
  } catch {
    return false
  }
}

function writeNoKeyWarned(warned: boolean): void {
  try {
    mkdirSync(dirname(NO_KEY_WARNED_PATH), { recursive: true })
    writeFileSync(NO_KEY_WARNED_PATH, JSON.stringify({ warned, at: Date.now() }), 'utf8')
  } catch {
    // A mark that can't be written is never a reason to block anything;
    // worst case, the notice repeats next time.
  }
}

/**
 * Same marker shape as readAuthWarned/readNoKeyWarned, for the THIRD way
 * Jev goes quiet: a key that is present and accepted, but the backend never
 * answers at all -- askJev's `{ kind: 'none' }` outcome (network error,
 * timeout, or budget exceeded). This one persists a consecutive-failure
 * COUNT rather than a boolean, because decideUnreachableNotice
 * (src/core/gate_unreachable_notice.ts) only warns once a run of failures
 * reaches UNREACHABLE_WARN_THRESHOLD, not on the very first one. A missing,
 * unreadable or malformed marker reads as 0 -- same fail-open default every
 * other marker in this file already uses.
 */
function readUnreachableFailures(): number {
  try {
    const parsed: unknown = JSON.parse(readFileSync(UNREACHABLE_WARNED_PATH, 'utf8'))
    const count = typeof parsed === 'object' && parsed !== null ? (parsed as { consecutiveFailures?: unknown }).consecutiveFailures : undefined
    return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : 0
  } catch {
    return 0
  }
}

function writeUnreachableFailures(consecutiveFailures: number): void {
  try {
    mkdirSync(dirname(UNREACHABLE_WARNED_PATH), { recursive: true })
    writeFileSync(UNREACHABLE_WARNED_PATH, JSON.stringify({ consecutiveFailures, at: Date.now() }), 'utf8')
  } catch {
    // A mark that can't be written is never a reason to block anything;
    // worst case, the notice fires on a different call than it should.
  }
}

/**
 * Best-effort, fail-open reads of the optional catalog/policies mirror --
 * same discipline as readCache/resolveLocale above: a missing file, an
 * unreadable one, or one that fails src/core/gate_catalog_mirror.ts's shape
 * validation is never a throw, it is simply "no catalog" / "no policies",
 * and the gate keeps working exactly as it did before this feature existed.
 */
function readCatalogMirror(): { readonly destinations: readonly MirroredDestination[] } | null {
  try {
    return parseMirroredCatalog(JSON.parse(readFileSync(CATALOG_MIRROR_PATH, 'utf8')))
  } catch {
    return null
  }
}

function readPoliciesMirror(): readonly Policy[] {
  try {
    return parseMirroredPolicies(JSON.parse(readFileSync(POLICIES_MIRROR_PATH, 'utf8'))) ?? []
  } catch {
    return []
  }
}

/**
 * 0.6.8 T3: the team owners, best-effort like the two mirrors above. Failing
 * open is safe here in the other direction too: a missing, unreadable or
 * malformed file reads as no owners, and with no owners nothing is ever
 * called team-internal, so every decision stays exactly what it was.
 */
function readTeamOwnersMirror(): readonly string[] {
  try {
    return parseTeamOwners(JSON.parse(readFileSync(TEAM_OWNERS_MIRROR_PATH, 'utf8')))
  } catch {
    return []
  }
}

/**
 * 0.6.28 T7: the trusted programs, best-effort like the mirrors above, and
 * failing closed: a missing, unreadable or malformed file trusts nothing.
 */
function readTrustedProgramsMirror(): readonly string[] {
  try {
    return parseTrustedPrograms(JSON.parse(readFileSync(TRUSTED_PROGRAMS_MIRROR_PATH, 'utf8')))
  } catch {
    return []
  }
}

/** The most of a file a `$(cat f)` value is read from: a path, not a document. */
const FIRST_LINE_MAX_BYTES = 4096

/**
 * The first line of a small regular file, for a `X="$(cat f)"` assignment
 * (0.6.28 T7); null when it cannot be read. Never more than
 * FIRST_LINE_MAX_BYTES, and never a device, a FIFO or a directory:
 * `$(cat /dev/zero)` or a FIFO would otherwise stall or exhaust the hook,
 * which fails open when it is killed.
 */
function readFirstLineOf(path: string): string | null {
  let fd: number | null = null
  try {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > FIRST_LINE_MAX_BYTES) return null
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(FIRST_LINE_MAX_BYTES)
    const read = readSync(fd, buffer, 0, FIRST_LINE_MAX_BYTES, 0)
    const line = buffer.subarray(0, read).toString('utf8').split('\n')[0]?.trim() ?? ''
    return line.length > 0 ? line : null
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** A script file `command` runs and its text (ORCA-1291). */
type ScriptFile = { readonly path: string; readonly text: string }

/**
 * ORCA-1291: the script file `command` runs, for Jev to read beside it; null
 * when it runs no single script, or the file is not a regular text file of at
 * most SCRIPT_FILE_MAX_BYTES -- then the command is judged as before.
 */
function readScriptFile(command: string, cwd: string): ScriptFile | null {
  if (PLATFORM === 'win32') return null
  const path = scriptFileRun(command, cwd, homedir())
  if (path === null) return null
  let fd: number | null = null
  try {
    if (!statSync(path).isFile()) return null
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(SCRIPT_FILE_MAX_BYTES + 1)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    const text = buffer.subarray(0, read).toString('utf8')
    return read > SCRIPT_FILE_MAX_BYTES || text.includes('\u0000') ? null : { path, text }
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** Whether `path` is an executable regular file (0.6.28 T7). */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The owner's provider choice; a missing or malformed mirror is Jev only, as before it existed. */
function readProviderSettings(): ProviderSettings {
  try {
    return parseProviderSettings(readFileSync(PROVIDER_SETTINGS_PATH, 'utf8'))
  } catch {
    return parseProviderSettings(null)
  }
}

/** Clef's daily neuron budget, over the append-only ledger in the cache dir (src/core/neuron_budget.ts). A ledger that cannot be written never blocks a verdict. */
const CLEF_BUDGET: CascadeBudget = {
  isOpen: () => budgetOpen(readNeuronBudget(CACHE_DIR)),
  spend: (neurons, model) => {
    try {
      appendNeuronLedger(CACHE_DIR, { type: 'neurons', at: new Date().toISOString(), model, neurons })
    } catch {
      // Best-effort, like every other record this hook writes.
    }
  },
  markExhausted: () => {
    try {
      appendNeuronLedger(CACHE_DIR, { type: 'allowance-exhausted', at: new Date().toISOString() })
    } catch {
      // Same: the verdict never waits on a log line.
    }
  },
}

function readQueueModeMirror(): boolean {
  try {
    return parseQueueMode(JSON.parse(readFileSync(QUEUE_MODE_MIRROR_PATH, 'utf8')))
  } catch {
    return false
  }
}

function readHumanQueue(): readonly HumanQueueEntry[] {
  try {
    return parseHumanQueue(readFileSync(HUMAN_QUEUE_PATH, 'utf8'))
  } catch {
    return []
  }
}

/** Whether the line reached the file. Unlike the measurement log, a caller acts on this: an item that is not on disk is not queued. */
function appendHumanQueueEntry(entry: HumanQueueEntry): boolean {
  try {
    mkdirSync(dirname(HUMAN_QUEUE_PATH), { recursive: true })
    appendFileSync(HUMAN_QUEUE_PATH, serializeHumanQueueEntry(entry), 'utf8')
    return true
  } catch {
    return false
  }
}

/**
 * 0.6.8 T4: queue mode's one decision point, for a `requires_human` ask
 * fresh from Jev or replayed from the cache. Returns true when the command
 * was queued (and the deny already emitted); false when the caller asks the
 * person as usual. It asks as usual when:
 *
 *   - queue mode is off (the default), or the hook got no session id (there
 *     is nothing to match a retry by, so a queued item could never be
 *     released -- asking now is the safe answer);
 *   - this exact command was already queued in this session: the agent is
 *     only told to run it again by the person, who is present now. The
 *     `asked` line takes the item off the board's waiting list;
 *   - the queue file cannot be written: an item that is not on disk is not
 *     waiting anywhere, so it is not queued.
 *
 * Never an advice: resolveAdviceOutcome would open the identical-retry pass,
 * and a queued command must never run without a person.
 */
function tryQueueForPerson(input: {
  readonly queueMode: boolean
  readonly command: string
  readonly cwd: string
  readonly sessionId: string | null
  readonly policyId: string
  readonly source: GateSource
  readonly latencyMs: number | null
  readonly teamInternal: boolean
}): boolean {
  const { command, cwd, sessionId, policyId } = input
  if (!input.queueMode || sessionId === null) return false
  const key = humanQueueKey(sessionId, command)
  const at = new Date().toISOString()
  if (isQueuedInSession(readHumanQueue(), key)) {
    appendHumanQueueEntry(buildAskedEntry({ key, at }))
    return false
  }
  const queued = appendHumanQueueEntry(buildQueuedItem({ id: randomUUID(), at, sessionId, command, project: projectName(cwd), policyId }))
  if (!queued) return false
  appendGateRecord(cwd, command, input.source, 'advise', input.latencyMs, 'queue', policyId, input.teamInternal)
  const segment = jevSegmentFor(command)
  emit('deny', tEnglish('queuedReason', { policyId, segment }), tJudged('queuedLine', { policyId, segment }))
  return true
}

/**
 * Every remote of the repository `cwd` sits in, read off `.git/config` (the
 * commondir's, for a linked worktree) with no `git` subprocess -- the same
 * resolution resolvePushRemoteIsLocal uses. An unreadable config reads as
 * no remotes, which client_reach.ts treats as "not the team's".
 */
function readReachRemotes(cwd: string): readonly ReachRemote[] {
  try {
    const gitDir = resolveGitDirForConfig(cwd)
    return gitDir === null ? [] : parseGitConfigRemotes(readFileSync(join(gitDir, 'config'), 'utf8'))
  } catch {
    return []
  }
}

/**
 * Fails CLOSED, not open -- the one deliberate exception to every other
 * best-effort read in this file. A missing DENY_TIER_CONFIG_PATH (nobody
 * has touched the panel's switches yet), an unreadable one, or one that
 * fails parseDenyTierConfig's own shape validation all read the exact same
 * way a brand-new install does: every switch stays at its default of
 * `true`, still denying. See src/core/deny_tier_config.ts's module note --
 * a config that cannot be read is not permission to stop protecting.
 */
function readDenyTierConfig(): DenyTierSwitches {
  try {
    return parseDenyTierConfig(readFileSync(DENY_TIER_CONFIG_PATH, 'utf8'))
  } catch {
    return DEFAULT_DENY_TIER_SWITCHES
  }
}

/**
 * The project name the measurement log records: the repo's short remote
 * name when there is one (matches what a person calls the project),
 * falling back to the working directory's own name for a repo with no
 * remote. Never the full path, which can carry a username or a client's
 * name in a way the remote's short form does not.
 */
function projectName(cwd: string): string | null {
  const remote = (gitOutput(['remote', 'get-url', 'origin'], cwd) ?? '')
    .trim()
    .replace(/^.*[:/]/, '')
    .replace(/\.git$/, '')
  if (remote.length > 0) return remote
  try {
    return basename(cwd) || null
  } catch {
    return null
  }
}

/**
 * Leaves the question behind, so the answer can be joined to it later.
 *
 * Only written when the gate actually stops something: a command that passed
 * was never a question, and recording it would drown the few real decisions
 * in hundreds of non-events. Carries no command -- the shape hash and a
 * coarse family are enough to calibrate against and cannot be read back.
 */
function appendPendingApproval(
  toolUseId: string | null,
  cwd: string,
  command: string,
  shape: string | null,
  destinationId: string | null,
  axes: { readonly reversible: number | null; readonly external: number | null; readonly consequence: number | null },
  ceiling: number,
  stopReason: GateStopReason,
  policyId: string | null,
  verdict: PendingVerdict,
): void {
  if (toolUseId === null) return
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    appendFileSync(
      APPROVALS_PATH,
      serializeApprovalRecord(
        buildPendingApprovalRecord({
          toolUseId,
          at: new Date().toISOString(),
          project: projectName(cwd),
          destinationId,
          commandFamily: commandFamily(command),
          shape,
          reversible: axes.reversible,
          external: axes.external,
          consequence: axes.consequence,
          ceiling,
          stopReason,
          policyId,
          verdict,
        }),
      ),
    )
  } catch {
    // Best effort, exactly like the measurement log: never a reason to delay
    // or change a verdict.
  }
}

/**
 * The shipped plugin's own version, read once from `orca-plugin.json` at
 * PLUGIN_ROOT -- never from `package.json`, which carries the whole
 * monorepo's own (private) version, not the manifest that is actually
 * installed and versioned as this Claude Code plugin. This is the "which
 * plugin build produced this decision" GateDecisionRecord.pluginVersion
 * documents (src/core/gate_measurement.ts), read here at the adapter layer
 * so that module stays free of I/O -- never in src/core.
 *
 * Read once at module load and cached, same reasoning as PLATFORM/HOME_
 * PATHS above: it cannot change while this process is running. Best-effort,
 * same fail-open discipline as every other read in this file: a missing or
 * malformed manifest must never block or delay a verdict -- it simply
 * leaves pluginVersion off the record, exactly like a record written before
 * this field existed (see buildGateDecisionRecord's conditional spread).
 */
function readPluginVersion(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'orca-plugin.json'), 'utf8')) as { readonly version?: unknown }
    return typeof manifest.version === 'string' ? manifest.version : undefined
  } catch {
    return undefined
  }
}
const PLUGIN_VERSION = readPluginVersion()

/**
 * Which of the SHIPPED policies are `"process"` or `"local-rule"` scoped
 * (see decisions.ts's PolicyScope), for resolvePolicyScope's fallback when a
 * stored row omits its own `scope` -- see filterPoliciesForCommandScope
 * below. Read once at module load, same reasoning and same fail-open
 * discipline as readPluginVersion above: a missing or unreadable seed file
 * yields an empty index, which makes every unscoped stored row resolve to
 * `"command"` -- today's behavior, unchanged. This never lowers protection
 * (no rule that used to ask starts allowing silently); the worst case is
 * simply that the bugs T2 (a process policy gating an individual command)
 * and T10/JEVADV-28 (a local-rule policy asked about instead of being
 * refused by the deny tier that already covers it) are not fixed on a
 * machine whose own plugin install is broken in an unrelated way.
 */
function readSeedScopeById(): ReadonlyMap<string, PolicyScope> {
  try {
    const parsed = JSON.parse(readFileSync(SEED_POLICIES_PATH, 'utf8'))
    return buildSeedScopeIndex(parseSeedPolicies(parsed))
  } catch {
    return new Map()
  }
}
const SEED_SCOPE_BY_ID = readSeedScopeById()

/**
 * Appends one measurement record to the current hour's file. Best-effort, same
 * as the auth-warned marker: a log that cannot be written is never a reason
 * to block or delay a verdict. It is never silent either (0.6.17 T4): the
 * failure is counted in GATE_APPEND_FAILURES_PATH, which the board's "is the
 * gate working?" card shows.
 */
function appendGateRecord(cwd: string, command: string, source: GateSource, verdict: GateVerdict, latencyMs: number | null, stopReason: GateStopReason, policyId: string | null, teamInternal = false, failure: GateFailure | null = null, adviceKeyValue: string | null = null): void {
  const at = new Date().toISOString()
  try {
    mkdirSync(CACHE_DIR, { recursive: true })
    const record = buildGateDecisionRecord({
      id: randomUUID(),
      at,
      project: projectName(cwd),
      command,
      source,
      verdict,
      latencyMs,
      stopReason,
      ...(policyId !== null ? { policyId } : {}),
      ...(failure !== null ? { failure } : {}),
      ...(source === 'jev' && stateCondensed ? { stateCondensed: true } : {}),
      ...((source === 'jev' || source === 'none') && providerStamp !== null ? { provider: providerStamp.provider, escalation: providerStamp.escalation, shadowAgrees: providerStamp.shadowAgrees } : {}),
      // 0.6.8 T3: the requires_human policies were set aside for this
      // command -- see main()'s own note where that is decided.
      teamInternal,
      // JEVADV-111: the advice key of a risk advice, its retry or a silent
      // judgement, so the replay can link them without the command.
      adviceKey: adviceKeyValue,
      // BuildGateDecisionRecordInput declares this required -- true for
      // every caller that already knows its own build's version. This is
      // the one caller that resolves it from disk, so it stays honest about
      // the read possibly failing rather than forcing a fake version string.
      pluginVersion: PLUGIN_VERSION,
    })
    appendFileSync(join(CACHE_DIR, gateDecisionFileName(at)), serializeGateRecord(record), 'utf8')
  } catch {
    countGateAppendFailure(at)
  }
}

/** One more record that could not be written. If even this cannot be written, there is nowhere left to say so; the verdict still goes out. */
function countGateAppendFailure(at: string): void {
  try {
    let previous: unknown = null
    try {
      previous = JSON.parse(readFileSync(GATE_APPEND_FAILURES_PATH, 'utf8'))
    } catch {
      // No counter yet, or an unreadable one: start from zero.
    }
    writeFileSync(GATE_APPEND_FAILURES_PATH, JSON.stringify(nextAppendFailures(parseAppendFailures(previous), at)))
  } catch {
    // Nothing more to do: a verdict is never held for a log line.
  }
}

function readAbBenchmarkConfig() {
  try {
    return parseAbBenchmarkConfig(readFileSync(AB_BENCHMARK_CONFIG_PATH, 'utf8'))
  } catch {
    return parseAbBenchmarkConfig('')
  }
}

/** How many samples this queue already holds for `today` (UTC date), so the daily cap means "today", not "ever". */
function samplesQueuedToday(today: string): number {
  try {
    const entries = parseSampleEntries(readFileSync(AB_BENCHMARK_QUEUE_PATH, 'utf8'))
    return entries.filter((e) => e.at.startsWith(today)).length
  } catch {
    return 0
  }
}

/**
 * Samples this real Jev decision for the AB benchmark, out of band: a
 * probabilistic, config-gated, best-effort append to a queue file, with NO
 * network call and NO added latency -- see src/core/ab_benchmark.ts's own
 * module note for the full design and adapters/cli/ab_benchmark_cli.ts for
 * what later drains this queue and asks the large model the same
 * family-level question.
 *
 * Never the raw command, same discipline as appendPendingApproval above:
 * only commandFamily and the matched destination's coarse `kind` (never its
 * label, id or path) are persisted, plus Jev's own verdict/latency/tokens --
 * already known here, so this never triggers a second Jev call.
 */
function appendAbBenchmarkSample(
  command: string,
  verdict: GateLikeVerdict,
  latencyMs: number,
  usage: { readonly inputTokens: number; readonly outputTokens: number },
  destinationKind: string | null,
): void {
  try {
    const config = readAbBenchmarkConfig()
    if (!config.enabled) return
    const now = new Date()
    const today = now.toISOString().slice(0, 10)
    if (!shouldSample(config, samplesQueuedToday(today), Math.random())) return
    const entry: AbSampleEntry = {
      id: randomUUID(),
      at: now.toISOString(),
      commandFamily: commandFamily(command),
      destinationKind,
      jevVerdict: verdict,
      jevLatencyMs: latencyMs,
      jevInputTokens: usage.inputTokens,
      jevOutputTokens: usage.outputTokens,
    }
    mkdirSync(dirname(AB_BENCHMARK_QUEUE_PATH), { recursive: true })
    appendFileSync(AB_BENCHMARK_QUEUE_PATH, serializeSampleEntry(entry), 'utf8')
  } catch {
    // Best-effort sampling; never blocks or delays a verdict.
  }
}

/**
 * What git says about the session's own checkout. Rendered by
 * cross_repo_context.ts's renderRepoContext twice (0.6.11 T3): in clear for
 * the verdict-cache key, and through a Jev pseudonym table for the copy Jev
 * reads -- so no repository or branch name reaches Jev in clear, while the
 * cache key stays byte-for-byte what it always was.
 */
function readRepoFacts(cwd: string): RepoFacts {
  const run = (args: string[]): string => gitOutput(args, cwd)?.trim() ?? ''
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD'])
  const remote = run(['remote', 'get-url', 'origin']).replace(/^.*[:/]/, '').replace(/\.git$/, '')
  const dirty = run(['status', '--porcelain']).length > 0
  return { remote, branch, dirty }
}

type GateAxes = { readonly reversible: number | null; readonly external: number | null; readonly consequence: number | null; readonly ceiling: number } | null

type JevOutcome =
  | {
      readonly kind: 'verdict'
      readonly decision: Decision
      readonly reason: string
      readonly axes: GateAxes
      readonly destinationId: string | null
      /** The matched destination's catalog `kind` (never its label, id or path) -- coarse enough for the AB benchmark to persist. Null when no destination matched. */
      readonly destinationKind: string | null
      /** Jev's own token usage for this call -- carried out so the AB benchmark can record it for free, with no second Jev call. */
      readonly usage: { readonly inputTokens: number; readonly outputTokens: number }
      /** The policy that resolved this verdict, or null when the risk stage decided (or no policy matched). See decisions.ts's GateActionResult.policyId. */
      readonly policyId: string | null
      /** The matched policy's own configured rule text, verbatim -- present whenever `policyId` is, null otherwise. 0.5.2's own person-facing hard-stop/ask line (`blockedLine`/`policyAskLine`) needs this alongside `policyId`; the model-facing REFUSED text already carries it too, through `reason` above for a deny. */
      readonly policyRule: string | null
      /**
       * True when this 'allow' happened because the command already
       * structurally qualified for the local-only allow (own-branch push /
       * guarded git delete -- push_own_branch.ts's qualifiesForLocalGitAllow)
       * and no policy stopped it (Option D, see decisions.ts's
       * DecideGateActionInput.localAllowQualifies). The risk axes never
       * decided this verdict; `reason` is already this feature's own local
       * text, never a risk-derived one. Always false when the command did
       * not so qualify.
       */
      readonly viaLocalAllow: boolean
      /**
       * True when this Jev-sourced 'ask' is the RISK stage's own ask (no
       * policy resolved it -- policyId is null, and it is not an Option D
       * local allow) -- the advise-model release's own trigger: this
       * becomes an ADVICE to the coding model, not a human ask. A policy's
       * own requires_human/prohibits ask (policyId non-null) keeps
       * isRiskAdvice false and stays a human ask, unchanged.
       */
      readonly isRiskAdvice: boolean
      /** The risk stage's own reasons, resolved in ENGLISH, model-facing text -- only meaningful when isRiskAdvice is true; empty otherwise. */
      readonly riskAdviceReasonsEnglish: readonly string[]
      /** EVERY one of those reasons' own GateKey, in order -- carried so the caller (and, through the cache, a later hit) can resolve a LOCALIZED person-facing summary that considers every axis Jev cited, never just the English text above and never just the first (see gateReasonKeys's own doc). Empty when isRiskAdvice is false. */
      readonly riskAdviceReasonKeys: readonly GateKey[]
      /**
       * Part 3(b)'s own local floor: non-null only when `decision` is
       * 'allow' AND src/core/deploy_publish.ts detected this command as a
       * deploy/publish action -- names it, so the caller floors what would
       * otherwise be a silent allow into an advice instead. Null in every
       * other case, including every non-'allow' decision.
       */
      readonly deployPublishAdvice: string | null
      /** The same detection's own `kind` ("deploy" or "publish"), for the person-facing effect line (gate_person_effect.ts) to pick between "dispara un deploy" and "publica un paquete" -- null exactly when `deployPublishAdvice` is. */
      readonly deployPublishKind: 'deploy' | 'publish' | null
    }
  | { readonly kind: 'auth-rejected'; readonly status: number }
  | { readonly kind: 'none'; readonly failure: GateFailure | null }
  | { readonly kind: 'oversized' }

/** Whether the state Jev judged was the condensed one -- stamped on every `jev` row this process writes. One hook process judges one command. */
let stateCondensed = false
/**
 * Multi-provider: who answered (or failed to) and why Jev did -- stamped on
 * the `jev` or `none` row this process writes. Null in Jev-only mode, so
 * those rows stay byte-for-byte what they were.
 */
let providerStamp: { readonly provider: ProviderId; readonly escalation: Escalation | null; readonly shadowAgrees: boolean | null } | null = null

/** The providers one gate decision may ask, resolved once in main(). */
interface GateProviders {
  readonly settings: ProviderSettings
  readonly jev: DecisionProvider | null
  readonly clef: ClefProvider | null
}

/**
 * Calls Jev (src/core) and translates the verdict into the hook's decision.
 * Never throws.
 *
 * `matched` is the destination whose rules apply -- resolved ONCE, in
 * main() below, before this is ever called (JEVADV-48's own cache key
 * already needed that resolution; Part 4, 0.5.2, made it cross-repo-aware:
 * matchDestinationForCwd's own linked-worktree fallback tried against cwd
 * AND every distinct repository the command's own file targets resolve to,
 * the stricter of the matches winning -- see cross_repo_context.ts's
 * pickStricterDestination). Filters the (optional) policies mirror down to
 * whatever applies at that destination, and then to whatever is
 * `"command"` scoped (see filterPoliciesForCommandScope, decisions.ts) -- a
 * `"process"` policy (e.g. "screenshots get looked at before being called
 * done") describes how the agent works across many commands, not something a
 * single command's text can honestly be judged against, and a `"local-rule"`
 * policy (no_force_push, discard_uncommitted_work) is already enforced by
 * one of this file's own NEVER_SILENTLY rules before this function ever
 * runs, so a real instance never reaches here at all -- neither must ever
 * reach the policy questions. When at least one prohibits or requires_human
 * policy survives both, its policy-stage questions (violation, needs_person;
 * permits are not asked, see gateJudgedPolicies) fold into the SAME call the gate
 * already makes (no second network round trip). decideGateAction then
 * composes "does a policy already resolve this" with the existing
 * consequence-ceiling risk rule, substituting the matched destination's own
 * ceiling override when its catalog entry carries one.
 *
 * `localAllow` is Option D's own contribution (0.6.28 T6: own-tree work too) (odd/tasks/
 * release-0.5.1-push-own-branch.md's follow-up): when the command already
 * structurally qualifies for the local-only allow AND at least one
 * command-scoped policy survives filtering (the ONLY reason this function
 * gets called for a qualifying command at all -- see main()'s own
 * short-circuit for the no-policies case), `localAllowQualifies` tells
 * decideGateAction to let the policy stage's violation and needs_person
 * questions keep deciding while the risk axes never do. `qualifies: false` (the ordinary
 * case) changes nothing here.
 *
 * `commandScopedPolicies` is resolved once in main() (the same
 * destination/scope filtering this function used to repeat on its own) and
 * handed in, because main() may set the requires_human ones aside for a
 * team-internal command (0.6.8 T3) -- the cache key and this question must
 * judge the very same policy set.
 */
async function askJev(providers: GateProviders, command: string, jevContext: string, jevNames: JevNames, localAllow: LocalAllow, matched: MirroredDestination | null, commandScopedPolicies: readonly Policy[], cwd: string, scriptFile: ScriptFile | null): Promise<JevOutcome> {
  try {
    // T1 (odd/tasks/gate-model-spend.md): only the policies whose answer can
    // change the verdict are asked; the neutral keys follow this list, so
    // decideGateAction reads the answers against the same one.
    const judgedPolicies = gateJudgedPolicies(commandScopedPolicies)
    const questions = {
      ...buildActionGateQuestions(),
      ...(judgedPolicies.length > 0 ? buildPolicyQuestions(judgedPolicies, jevNames) : {}),
    }
    const destination = matched !== null ? mirroredDestinationContext(matched) : undefined
    // The advise-model release, Part 3(a): a local, no-network fact ("this
    // triggers a deployment workflow", "this publishes a package") is fed
    // into the SAME state both the policy and risk questions read from, so
    // a destination policy (client_always_asks, ...) can recognise it too --
    // see decisions.ts's own doc on buildActionGateState's deployPublishSignal.
    const deployPublish = detectDeployPublish(command)
    // JEVADV-96 T5: a state over the cap is condensed (blob words replaced by a
    // marker) and that is judged; only one still over the cap is not sent, since
    // it would be refused (HTTP 400) after spending the time budget.
    // 0.6.24 T2 (JEVADV-103): which branch the command writes, where Jev keeps misreading it (gh pr update-branch).
    // 0.6.25 (JEVADV-104): syncing the current branch with its own remote one needs that branch and those remotes, read where the git segment acts and only for such a command.
    const syncDirs = new Set(syncActingDirectories(command, cwd, HOME_PATHS.home))
    const syncDir = syncDirs.size === 1 ? ([...syncDirs][0] ?? null) : null
    const head = syncDir === null ? null : gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], syncDir)?.trim() ?? null
    const remoteNames = syncDir === null ? null : gitOutput(['remote'], syncDir)?.split('\n').map((name) => name.trim()).filter((name) => name.length > 0) ?? null
    const branchEffect = detectBranchEffect(command, head === 'HEAD' || head === '' ? null : head, remoteNames) ?? undefined
    // ORCA-1291: Jev reads the script a `bash <file>` runs; a script too large for the state is left out, as before.
    const stateWith = (script: ScriptFile | null) => (condense: boolean) => buildActionGateState(command, jevContext, destination, deployPublish?.description, jevNames, { condense, branchEffect, ...(script === null ? {} : { scriptFile: script }) })
    const fit = (scriptFile === null ? null : fitJevState(stateWith(scriptFile))) ?? fitJevState(stateWith(null))
    if (fit === null) return { kind: 'oversized' }
    stateCondensed = fit.condensed
    const consequenceCeiling = matched?.autonomy?.consequenceCeiling
    const gateInput = (answers: Record<string, Answer>) => ({
      action: command,
      policies: judgedPolicies,
      answers,
      consequenceCeiling,
      noDestinationMatched: matched === null,
      localAllowQualifies: localAllow.qualifies,
    })
    // Multi-provider: in Jev-only mode this is callJev with BUDGET_MS, exactly
    // as before. In both mode Clef answers first, policy questions included,
    // and its answer escalates to Jev when it shows a possible policy hit
    // (gatePolicyHit, odd/tasks/clef-decides-policies.md) or its consequence
    // sits near this destination's own line.
    const policyQuestionIds = Object.keys(questions)
    const multiProvider = providers.settings.mode !== 'jev'
    const cascade = await runCascade({
      mode: providers.settings.mode,
      jev: providers.jev,
      clef: providers.clef,
      budget: CLEF_BUDGET,
      state: fit.state,
      questions,
      doubt: (answers) => gateConsequenceDoubt(answers, consequenceCeiling),
      totalBudgetMs: BUDGET_MS,
      clefBudgetMs: CLEF_BUDGET_MS,
      policyHit: judgedPolicies.length > 0 ? (answers) => gatePolicyHit(answers, policyQuestionIds) : null,
      shadow: multiProvider ? { sampled: Math.random() < GATE_SHADOW_SHARE, verdictOf: (answers) => decideGateAction(gateInput(answers)).verdict } : null,
    })
    if (multiProvider) providerStamp = { provider: cascade.provider, escalation: cascade.escalation, shadowAgrees: cascade.shadowAgrees }
    const response = cascade.response
    const gate = decideGateAction(gateInput(response.answers))
    // Option D: no policy stopped it (policyId null) and the command
    // already structurally qualified -- decideGateAction's own verdict is
    // unconditionally 'allow' here, and gate-bash.ts's own local reason
    // text is shown, never a risk-derived one (there may not even be one:
    // decideGateAction returns empty reasons for this case).
    const viaLocalAllow = localAllow.qualifies && gate.verdict === 'allow' && gate.policyId === null
    // The advise-model release: a 'ask' that no policy resolved (policyId
    // null) IS the risk stage's own ask -- viaLocalAllow already implies
    // 'allow', so the two conditions never overlap.
    const isRiskAdvice = gate.verdict === 'ask' && gate.policyId === null
    // A `prohibits` policy match: decideGateAction's own hard stop
    // (verdict 'deny', policyId non-null -- the risk stage never produces
    // 'deny' on its own). Model-facing REFUSED text, always English, never
    // the locale-resolved `policy.forbidden` string a person would read.
    const isPolicyDeny = gate.verdict === 'deny' && gate.policyId !== null
    // 0.5.2: the same policy `rule` text policyDenyReasonEnglish reads for a
    // `prohibits` deny is also what a `requires_human` ask's own reason
    // carries (decisions.ts's policy.forbidden/policy.needsHuman both carry
    // `params.rule`) -- resolved once here, for whichever verdict, so the
    // person-facing hard-stop/ask line never needs a second pass over
    // `gate.reasons`.
    const policyRule = gate.policyId !== null ? gate.reasons.find((r) => r.key === 'policy.forbidden' || r.key === 'policy.needsHuman')?.params?.rule ?? null : null
    const reason = viaLocalAllow
      ? (localAllow.qualifies ? localAllowReason(localAllow) : t('reason.ownBranchPush'))
      : isPolicyDeny
        ? policyDenyReasonEnglish(gate)
        : gate.reasons.length > 0 ? gate.reasons.map(resolveGateActionReason).join(' · ') : t('reason.allowClear')
    return {
      kind: 'verdict',
      decision: gate.verdict,
      reason,
      axes: gate.axes,
      destinationId: matched?.id ?? null,
      destinationKind: typeof matched?.kind === 'string' ? matched.kind : null,
      usage: { inputTokens: response.usage.input_tokens, outputTokens: response.usage.output_tokens },
      policyId: gate.policyId,
      policyRule,
      viaLocalAllow,
      isRiskAdvice,
      riskAdviceReasonsEnglish: isRiskAdvice ? gate.reasons.map(resolveGateActionReasonEnglish) : [],
      riskAdviceReasonKeys: isRiskAdvice ? gateReasonKeys(gate.reasons) : [],
      // Part 3(b): a command this local floor recognises as a deploy/publish
      // action must never resolve to a SILENT allow -- named here whenever
      // the final verdict would otherwise be exactly that, whatever decided
      // it (the risk stage's own clean pass, Option D, or even a policy that
      // permits it outright). Null whenever the verdict is anything but
      // 'allow', or no such command was detected at all.
      deployPublishAdvice: gate.verdict === 'allow' && deployPublish !== null ? deployPublish.description : null,
      deployPublishKind: gate.verdict === 'allow' && deployPublish !== null ? deployPublish.kind : null,
    }
  } catch (error) {
    if (error instanceof JevRequestError && (error.status === 401 || error.status === 403)) {
      return { kind: 'auth-rejected', status: error.status }
    }
    const clefFailure = clefFailureOf(error)
    if (clefFailure?.kind === 'auth') return { kind: 'auth-rejected', status: clefFailure.status }
    const clefSide = error instanceof ClefError || error instanceof CascadeBudgetError
    if (providers.settings.mode !== 'jev') providerStamp = { provider: clefSide ? 'clef' : 'jev', escalation: null, shadowAgrees: null }
    return { kind: 'none', failure: error instanceof CascadeBudgetError ? { kind: 'budget' } : clefFailure ?? jevFailureOf(error) }
  }
}

/** `path` with its symlinks resolved, as far as it exists; the path as written when nothing of it does. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path))
    } catch {
      return path
    }
  }
}

/** A protected path as the person and the model read it: under home, spelled from `~`. */
function displayPath(path: string): string {
  const home = HOME_PATHS.home
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/**
 * 0.6.17 T2 (JEVADV-90): the protected file `command` writes, or null --
 * src/core/gate_own_files.ts reads the command; this resolves the real
 * directories it is matched against.
 */
function gateOwnFileWritten(command: string, cwd: string): string | null {
  try {
    const own = gateOwnFiles({ configDir: CONFIG_DIR, cacheDir: CACHE_DIR, orcaUserDataDir: orcaUserDataPath(PLATFORM, HOME_PATHS.home) }, canonicalPath)
    return commandWritesGateOwnFile(command, cwd, homedir(), own, canonicalPath)
  } catch {
    return null
  }
}

/**
 * 0.6.28 T2: whether `command`, run from `cwd`, only writes or deletes inside
 * a temp root -- the roots named by this process's environment
 * (tempRootsFromEnvironment), never a path hardcoded per machine. A
 * Windows host is never read: the check speaks POSIX paths only.
 */
function commandIsContained(command: string, cwd: string): boolean {
  if (PLATFORM === 'win32') return false
  try {
    return isContainedToTempRoots(command, containedEffectInput(cwd))
  } catch {
    return false
  }
}

/** What contained_effect.ts reads from this process: its environment, the filesystem, the session's repository. */
function containedEffectInput(cwd: string): ContainedEffectInput {
  const env: Readonly<Record<string, string | undefined>> = process.env
  return {
    tempRoots: tempRootsFromEnvironment(env, tmpdir(), process.getuid?.() ?? null),
    cwd,
    env,
    realpath: (path) => {
      try {
        return realpathSync(path)
      } catch {
        return null
      }
    },
    sessionRepoRoot: resolveRepoRootForCwd(cwd),
    isLinkedWorktree: (path) => resolveLinkedWorktreeMainCheckout(path) !== null,
    readFirstLine: readFirstLineOf,
  }
}

/**
 * Gate secret guard G6: the temp roots as the environment names them and as
 * they really are, for the copy Jev reads -- a command spells a scratchpad
 * either way. Never a Windows path.
 */
function jevTempRoots(): readonly string[] {
  if (PLATFORM === 'win32') return []
  const named = tempRootsFromEnvironment(process.env, tmpdir(), process.getuid?.() ?? null)
  const real = named.flatMap((root) => {
    try {
      return [realpathSync(root)]
    } catch {
      return []
    }
  })
  return [...new Set([...named, ...real])]
}

/** The own-tree reading of this process's filesystem (0.6.28 T6), shared with the trusted reading. */
function ownTreeInput(): OwnTreeInput {
  return {
    treeOf: (path) => {
      const root = resolveRepoRootForCwd(path)
      return root === null ? null : { root, branch: resolveBranchForCwd(path), commonDir: resolveGitDirForConfig(path) }
    },
    protectedBranches: SHARED_BRANCH_NAMES,
  }
}

/**
 * 0.6.28 T7: the trusted programs `command` runs, when every segment is one
 * of them, obviously safe, contained or own-tree work -- null otherwise, or
 * when the list is empty.
 */
function trustedProgramsInCommand(command: string, cwd: string): readonly string[] | null {
  if (PLATFORM === 'win32') return null
  const names = readTrustedProgramsMirror()
  if (names.length === 0) return null
  try {
    return trustedProgramsRun(command, containedEffectInput(cwd), ownTreeInput(), { names: new Set(names), pathDirs: (process.env['PATH'] ?? '').split(':').filter((dir) => dir.length > 0), isExecutable: isExecutableFile })
  } catch {
    return null
  }
}

/**
 * 0.6.28 T6: whether `command` is plain local work in an own working tree
 * (contained_effect.ts's isOwnTreeWork): each tree's root, branch and shared
 * git directory read from the filesystem the way T1 reads them.
 */
function commandIsOwnTreeWork(command: string, cwd: string): boolean {
  if (PLATFORM === 'win32') return false
  try {
    return isOwnTreeWork(command, containedEffectInput(cwd), ownTreeInput())
  } catch {
    return false
  }
}

/** git lists only the candidate names (secret_paths.ts), from the repository root wherever the command runs: a large range stays small. */
const SECRET_PATHSPECS: readonly string[] = SECRET_PATH_GLOBS.map((glob) => `:(top,glob,icase)${glob}`)

/** Larger than this, a file is not read for a credential: no `.npmrc` or `.pypirc` is. */
const SECRET_CONTENT_MAX_BYTES = 64 * 1024

/**
 * Gate secret guard: what src/core/secret_publish.ts reads from this
 * process's repositories -- `git add --dry-run` for a forced add, and a
 * by-content file's text. Every read fails to null ("unknown").
 */
const SECRET_PUBLISH_READER: SecretPublishReader = {
  forcedAddPaths: (dir, args) => dryRunAddPaths(['--force', ...args], dir),
  // An unforced add leaves ignored files out.
  addPaths: (dir, args) => dryRunAddPaths(args, dir),
  workingContent: (dir, path) => readSecretCandidate(resolve(dir, path)),
  stagedPaths: (dir) => nulSeparated(gitOutput(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=d', '-z', '--', ...SECRET_PATHSPECS], dir)),
  modifiedTrackedPaths: (dir) => nulSeparated(gitOutput(['diff', '--name-only', '--no-renames', '--diff-filter=d', '-z', '--', ...SECRET_PATHSPECS], dir)),
  indexContent: (dir, path) => gitOutput(['show', `:${path}`], dir),
  treeContent: (dir, path) => {
    const root = gitOutput(['rev-parse', '--show-toplevel'], dir)?.trim()
    return root === undefined || root.length === 0 ? null : readSecretCandidate(join(root, path))
  },
  // Not yet on the remote: every commit no remote-tracking branch of it has.
  // With an upstream that is `@{u}..`; for a new branch it starts where the
  // branch left origin's default branch; a commit already on any branch of
  // that remote is not sent again. A file added then deleted in the range
  // still shows, in the commit that added it. A source that names nothing
  // (`--ignore-missing`) and a directory that is no repository send nothing:
  // that push fails on its own.
  outgoingLog: (dir, sources, remote) =>
    gitOutput(['-c', 'core.quotePath=false', 'log', '--ignore-missing', '--format=commit %h', '--name-status', '--no-renames', ...sources, '--not', remote === null ? '--remotes' : `--remotes=${remote}`, '--', ...SECRET_PATHSPECS], dir) ??
    (gitOutput(['rev-parse', '--git-dir'], dir) === null ? '' : null),
  commitContent: (dir, commit, path) => gitOutput(['show', `${commit}:${path}`], dir),
}

/** The paths `git add --dry-run <args>` reports it would stage in `dir` (`add '<path>'` lines); null when git fails. */
function dryRunAddPaths(args: readonly string[], dir: string): readonly string[] | null {
  const out = gitOutput(['add', '--dry-run', ...args], dir)
  if (out === null) return null
  return out.split('\n').flatMap((line) => {
    const match = /^add '(.*)'$/.exec(line)
    return match === null ? [] : [match[1] ?? '']
  })
}

/** A small file's text, or null when it is missing, unreadable or too large to be a credential file. */
function readSecretCandidate(file: string): string | null {
  try {
    return statSync(file).size > SECRET_CONTENT_MAX_BYTES ? null : readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** git's `-z` output as its paths; null stays null ("unknown"). */
function nulSeparated(out: string | null): readonly string[] | null {
  return out === null ? null : out.split('\0').filter((path) => path.length > 0)
}

/** Whether `command` stages, commits or pushes a secret path; an unexpected throw is "unknown", never a silent clean. */
function readSecretPublish(command: string, cwd: string): SecretPublishResult {
  try {
    return findSecretPublish(command, cwd, homedir(), SECRET_PUBLISH_READER)
  } catch {
    return { kind: 'unknown' }
  }
}

/**
 * The secret guard's ask: the person decides, with the file and the reason
 * in front of them. Recorded as a local rule (`secret-publish`), never
 * cached and never remembered as an authorization -- the finding depends on
 * the repository's state, not on the command's shape.
 */
function emitSecretPublishAsk(finding: SecretPublishFinding, command: string, actingCwd: string, toolUseId: string | null, teamInternal: boolean): void {
  appendGateRecord(actingCwd, command, 'local-rule', 'ask', null, 'secret-publish', null, teamInternal)
  appendPendingApproval(toolUseId, actingCwd, command, null, null, { reversible: null, external: null, consequence: null }, GATE_CONSEQUENCE_CEILING, 'secret-publish', null, 'ask')
  const segment = truncateForPersonLine(affectedSegments(command)[0] ?? command)
  emit('ask', t(`secretPublish.${finding.kind}`, { file: finding.path, commit: finding.commit ?? '' }), t('secretPublishLine', { file: finding.path, segment }))
}

/** A command that qualifies for a local allow, which kind, and the trusted programs it runs (T7) -- see src/core/local_allow.ts. */
type LocalAllow = { readonly qualifies: true; readonly kind: LocalAllowKind; readonly programs: readonly string[] } | { readonly qualifies: false }

/** The person-facing reason for a local allow, naming the trusted programs when there are any. */
function localAllowReason(allow: Extract<LocalAllow, { qualifies: true }>): string {
  return t(localAllowReasonKey(allow.kind), { programs: allow.programs.join(', ') })
}

async function main(): Promise<void> {
  const input = readHookInput()
  if (input === null) passThrough()
  const { command, cwd, toolUseId, sessionId } = input

  // Before anything else, and before any work: if Orca has the plugin
  // switched off, this hook has no business judging anything.
  if (pluginDisabledInOrca(PLATFORM, HOME_PATHS.home, ENABLEMENT_CACHE_PATH)) passThrough()

  // 0.6.17 T2 (JEVADV-90): the model cannot rewrite its own judge. A write
  // to a file the gate or the router decides from is refused here, before
  // the safe list (a plain `echo > file` would pass it), any key, cache or
  // Jev call. It has no switch: the switches live in one of those files.
  const ownFile = gateOwnFileWritten(command, cwd)
  if (ownFile !== null) {
    appendGateRecord(cwd, command, 'local-rule', 'deny', null, 'local-rule', null)
    appendPendingApproval(toolUseId, cwd, command, null, null, { reversible: null, external: null, consequence: null }, GATE_CONSEQUENCE_CEILING, 'local-rule', null, 'deny')
    const file = displayPath(ownFile)
    emit('deny', tEnglish('localRuleDeny', { why: tEnglish('rule.ownConfig', { file }) }), t('blockedLine', { segment: truncateForPersonLine(affectedSegments(command)[0] ?? command), rule: t('rule.ownConfig', { file }) }))
    return
  }

  if (isObviouslySafeCommand(command)) passThrough()
  // Naming one of these is not running it. Measured live: searching this
  // repository's own source for a rule's phrase was refused as if the
  // command were that rule. Under `ask` it cost a click; under `deny` it
  // would leave an agent unable to search the code it is working on. A
  // mention skips tier 1b and is judged by the ordinary path instead -- it
  // is not waved through.
  // A heredoc body is data handed to a program on stdin, not a command line,
  // so the rules look at what is left after removing it. Writing a file whose
  // CONTENT describes one of these rules used to be refused as if the rule
  // were being run -- which refused the author of this very comment. A body
  // read by a shell keeps its text, because there it really is commands.
  const inspected = withoutLineContinuations(withoutHeredocBodies(command))
  const mentionOnly = mentionsRatherThanRuns(inspected)
  // 0.6.12 T5 (F-05/F-07): the repository the command acts in -- after `cd`,
  // a subshell, `bash -c`, `git -C`, a write's own target -- is what the
  // policies, the context Jev reads and the records follow, not the session's.
  const actingCwd = resolveActingDirectory(inspected, cwd, homedir(), resolveRepoRootForCwd)
  // Every rule is evaluated before anything is emitted: an 'ask' from one
  // rule (a rule whose switch is off) must never hide a command-position run
  // that a LATER rule denies in the same command (review finding
  // R3-ask-short-circuits-later-deny). A deny with its switch on wins
  // outright; otherwise the first downgraded-to-ask rule found speaks.
  let firstAdvice: { readonly why: GateKey; readonly kind: 'code' | 'toggle-off'; readonly evaluate: (ctx: RuleContext) => RuleOutcome } | null = null
  for (const { evaluate, why, denyToggle } of NEVER_SILENTLY) {
    if (mentionOnly) break
    const outcome = evaluate({ command: inspected, cwd })
    if (outcome === null) continue
    // JEVADV-37 (odd/tasks/release-0.5.1.md): a MENTION -- a match found
    // only in the "visible" view of an unknown program's quoted argument,
    // someSegmentMatches' own 'ask' severity -- is NOT a local-rule match at
    // all anymore. A local `ask` on a mere mention stalled an unattended
    // agent until a human answered, where 0.5.0 gave a fast refusal;
    // continuing here sends the command to the ordinary Jev path below (a
    // real risk/policy judgment, never a silent allow), exactly the way
    // mentionsRatherThanRuns already routes its own mention verbs (see the
    // `mentionOnly` guard above). A COMMAND-position match is unaffected: it
    // is still 'deny' here, never 'ask'.
    if (outcome === 'ask') continue
    // The advise-model release: a match that exists ONLY because an
    // interpreter-code position was visible (someSegmentMatches' own
    // 'code' severity) is never a hard stop, whatever this rule's own
    // deny-tier toggle says -- the gate genuinely cannot tell executed code
    // from data there (a regex classifier over literal test strings, a
    // script reading such a string from a file -- both real false
    // positives). It becomes an advice, exactly like a toggled-off rule
    // below: the FIRST rule found in NEVER_SILENTLY's own order wins,
    // whether it got there via 'code' or via a toggled-off 'deny'.
    if (outcome === 'code') {
      if (firstAdvice === null) firstAdvice = { why, kind: 'code', evaluate }
      continue
    }
    if (readDenyTierConfig()[denyToggle]) {
      appendGateRecord(actingCwd, command, 'local-rule', 'deny', null, 'local-rule', null)
      appendPendingApproval(toolUseId, actingCwd, command, null, null, { reversible: null, external: null, consequence: null }, GATE_CONSEQUENCE_CEILING, 'local-rule', null, 'deny')
      // 0.5.2: the person-facing line names the command and the rule in
      // plain words -- never the model-facing REFUSED text (which used to
      // be reused verbatim for both readers, in English, even in `es`).
      if (why === 'rule.resetClean' && discardLossFound !== null) {
        // 0.6.24 T1: the check read the tree and something would be lost, so
        // both readers are told what; the segment is the one the check read.
        const found = discardLossFound
        emit(
          'deny',
          tEnglish('localRuleDenyLoss', { loss: describeDiscardLoss(found, tEnglish), next: discardWayForward(found) }),
          t('blockedLine', { segment: truncateForPersonLine(found.segment), rule: t('rule.resetCleanLoss', { loss: describeDiscardLoss(found, t) }) }),
        )
        return
      }
      const segment = matchedSegmentForRule(inspected, cwd, why === 'rule.resetClean' ? resetCleanSpelling : evaluate)
      // JEVADV-110: a discard the check could not read still names the safe
      // form, so an unattended agent goes on without waiting for a person.
      const modelText = why === 'rule.resetClean'
        ? tEnglish('localRuleDenyDiscard', { why: tEnglish(why), stash: discardStashCommand() })
        : tEnglish('localRuleDeny', { why: tEnglish(why) })
      emit('deny', modelText, t('blockedLine', { segment, rule: t(why) }))
      return
    }
    if (firstAdvice === null) firstAdvice = { why, kind: 'toggle-off', evaluate }
  }
  // Gate secret guard (odd/tasks/gate-secret-guard.md): whether the command
  // stages, commits or pushes a secret path, read once the local deny rules
  // have had their say. A rule switched off (or matched only in interpreter
  // code) would only advise, and its identical retry passes -- so a finding
  // turns that advice into the secret ask. Read only after the rules: a deny
  // that stands needs no git read.
  const secretPublish: SecretPublishResult = mentionOnly ? { kind: 'clean' } : readSecretPublish(inspected, cwd)
  const secretFinding = secretPublish.kind === 'found' ? secretPublish.finding : null
  if (firstAdvice !== null && secretFinding !== null) {
    emitSecretPublishAsk(secretFinding, command, actingCwd, toolUseId, false)
    return
  }
  if (firstAdvice !== null) {
    const { why, kind, evaluate } = firstAdvice
    // The advise-model release: a rule that would deny but whose switch was
    // deliberately turned off, or whose only match was an ambiguous
    // interpreter-code position, is now an ADVICE to the coding model --
    // never 'ask' (a person stopped and waiting), never 'allow'.
    // readDenyTierConfig() fails CLOSED, so an unreadable config still
    // denies (above) exactly as a fresh install does. resolveAdviceOutcome
    // checks the retry pass first, same choke point every advice goes
    // through (fresh Jev risk stage included).
    //
    // A 'code' match is phrased as a CONDITIONAL, never asserted as fact:
    // the whole reason this severity exists is that the gate cannot tell
    // whether the text is a real command or merely data (a regex
    // classifier's own literal test string, a script reading such a string
    // from a file) -- stating the rule's effect outright ("force push:
    // rewrites the remote...") would tell the model something the gate does
    // not actually know here. A toggled-off rule carries no such doubt: its
    // match WAS a real command-position run, only the operator's own switch
    // decided not to hard-stop it.
    const ruleEnglish = why === 'rule.resetClean' && discardLossFound !== null ? tEnglish('rule.resetCleanLoss', { loss: describeDiscardLoss(discardLossFound, tEnglish) }) : tEnglish(why)
    const reasonEnglish =
      kind === 'code'
        ? `this text appears only inside inline interpreter code, which may be data rather than a command; if it ran, it would: ${ruleEnglish}`
        : ruleEnglish
    resolveAdviceOutcome({
      command, cwd, actingCwd, sessionId, toolUseId,
      reasonsEnglish: [reasonEnglish],
      effectSource: { ruleKey: why },
      segment: matchedSegmentForRule(inspected, cwd, why === 'rule.resetClean' ? resetCleanSpelling : evaluate),
      source: 'local-rule', stopReason: 'local-rule',
    })
    return
  }

  // 0.6.28 T2: a command whose only effect is inside a temp root (Claude's
  // scratchpad, /tmp, $TMPDIR) is allowed here, after the local deny rules
  // above (`rm -rf ~` is still refused by them) and before any policy, cache
  // or Jev call: Jev reads every path pseudonymised and cannot see that a
  // scratchpad is temporary. src/core/contained_effect.ts fails closed on
  // anything it cannot resolve from the text and the filesystem.
  if (commandIsContained(command, cwd)) {
    appendGateRecord(actingCwd, command, 'local-rule', 'allow', null, 'contained', null)
    emit('allow', t('reason.contained'))
    return
  }

  // Part 4 (0.5.2): policy coverage must know WHERE the command acts, not
  // only the session's own cwd -- the real miss this closes: two `rm` of a
  // temp file in a DIFFERENT repository, on a feature branch, were
  // hard-denied by `never_write_to_main` because the session's cwd happened
  // to be a main-branch checkout. `resolveCommandTargetDirs`
  // (command_targets.ts) resolves the command's own file targets (rm, mv/cp
  // destination, a redirection, a `cd`/`git -C` prefix); each target's own
  // repository root and branch are then resolved with the same filesystem
  // reads linked_worktree.ts already uses for a linked worktree's own root
  // (never a `git` subprocess, since this sits on the hot path). The
  // session's own root/branch are resolved lazily -- only once there is at
  // least one target to compare against -- so the overwhelming majority of
  // commands (no rm/mv/cp/redirection/`cd`/`-C` shape at all) pay nothing
  // extra here.
  const targetDirs = [...new Set([...(mentionOnly ? [] : resolveCommandTargetDirs(inspected, cwd)), ...(actingCwd !== cwd ? [actingCwd] : [])])]
  const targetLocations: readonly TargetLocation[] = targetDirs.map((path) => ({
    path,
    repoRoot: resolveRepoRootForCwd(path),
    branch: resolveBranchForCwd(path),
  }))
  const sessionLocation: RepoLocation =
    targetLocations.length > 0 ? { repoRoot: resolveRepoRootForCwd(cwd), branch: resolveBranchForCwd(cwd) } : { repoRoot: null, branch: null }
  const crossRepoSentence = targetLocations.length > 0 ? buildCrossRepoSentence(sessionLocation, targetLocations) : null
  // Every DISTINCT repository a target actually resolved to (never the
  // session's own root twice over, and never a target this module could not
  // positively resolve to a repository at all -- "outside any repository"
  // never matches any cataloged destination anyway).
  const distinctTargetRepoRoots = [...new Set(targetLocations.map((t) => t.repoRoot).filter((root): root is string => root !== null && root !== sessionLocation.repoRoot))]

  // The catalog/policies mirror is read here, once, and reused below for the
  // cache key -- the same reads askJev makes on its own later, but resolving
  // the destination here lets the own-branch-push stage right after this
  // run BEFORE any network call or cache lookup even happens. When a target
  // resolves to a DIFFERENT cataloged destination than cwd's own, the
  // stricter of the two (the lower consequence-ceiling override) governs --
  // see cross_repo_context.ts's own pickStricterDestination.
  const catalogMirror = readCatalogMirror()
  const catalogMatch =
    catalogMirror !== null
      ? pickStricterDestination([
          matchDestinationForCwd(actingCwd, catalogMirror.destinations),
          ...distinctTargetRepoRoots.map((root) => matchDestinationForCwd(root, catalogMirror.destinations)),
        ])
      : null
  const matchedDestination = catalogMatch?.destination ?? null
  const policiesMirror = readPoliciesMirror()
  // 0.6.28 T1: a `protected-branch` policy (never_write_to_main) is judged
  // only when the command can reach a protected branch -- see
  // filterPoliciesForBranchReach. The branch is read at every place the
  // command writes in (after `cd`, `git -C`, a write's own target) and at
  // every push destination, implicit ones included; a place whose branch
  // cannot be known keeps the policy, a place outside any repository has
  // no branch to protect. Read even for a command whose verbs only print
  // (mentionOnly): `echo x > notes.md` on main still writes main.
  const pushes = !/\bpush\b/.test(inspected) ? [] : pushTargets(inspected, cwd, homedir(), (push, dir) => resolvePushRemoteIsLocal({ command: push, cwd: dir }), (dir, head) => resolveImplicitPushDestination({ cwd: dir, head }))
  const namesProtected = namesProtectedBranch(inspected, SHARED_BRANCH_NAMES)
  // A place with no `.git` above it is outside any repository and has no
  // branch to protect. One under a `.git` whose root cannot be resolved (a
  // submodule checkout, odd/tasks/gate-ignored-files-not-main.md) keeps
  // the policy, like any place whose branch is unknown.
  const reachBranches = branchReachPlaces(inspected, cwd, homedir(), PLATFORM === 'win32' ? {} : process.env).flatMap((place): readonly (string | null)[] => (place === null ? [null] : resolveRepoRootForCwd(place) !== null ? [resolveBranchForCwd(place)] : hasGitEntry(place) ? [null] : []))
  const commandPolicies = filterPoliciesForCommandScope(filterPoliciesForDestination(policiesMirror, matchedDestination?.id ?? null), SEED_SCOPE_BY_ID)
  const branchReach = { branches: [...reachBranches, ...pushes.map((push) => push.branch)], namesProtected, protectedBranches: SHARED_BRANCH_NAMES }
  const reachScoped = filterPoliciesForBranchReach(commandPolicies, SEED_SCOPE_BY_ID, branchReach)
  const branchPolicyAsked = filterPoliciesForBranchReach(reachScoped, SEED_SCOPE_BY_ID, { ...branchReach, branches: [], namesProtected: false }).length < reachScoped.length
  //
  // odd/tasks/gate-ignored-files-not-main.md: a file git ignores or
  // excludes is in no commit, so a write to it reaches no branch. The policy
  // is set aside only for a trivially safe command (src/core/trivial_write.ts:
  // no cd, link, assignment, eval, substitution, ... and only listed
  // writers) whose every target git verifies as ignored and untracked, with
  // no symlink, hard link, nested repository or ignore source on the way
  // (src/core/ignored_files.ts). git runs once, and only when the policy
  // would otherwise be asked. Anything else is judged exactly as before.
  const trivialTargets = branchPolicyAsked && pushes.length === 0 ? trivialWriteTargets(command) : null
  const ignoredTargets = trivialTargets === null || trivialTargets.length === 0 ? null : verifyIgnoredTargets(trivialTargets, cwd, { home: homedir(), xdgConfigHome: process.env.XDG_CONFIG_HOME }, sanitizedGit)
  const scopedPolicies = ignoredTargets?.allIgnored === true ? filterPoliciesForBranchReach(commandPolicies, SEED_SCOPE_BY_ID, { ...branchReach, branches: [] }) : reachScoped
  // When the policy is still asked, the context Jev reads (and the cache
  // key) lists the repository paths of this same trivially safe command
  // that git verified as ignored; Jev's violation question counts no other
  // file as ignored. Never for any other shape: a cd or an assignment can
  // move where a path lands.
  const ignoredPaths = ignoredTargets !== null && !ignoredTargets.allIgnored ? ignoredTargets.ignored : []

  // 0.6.8 T3: a requires_human policy protects work that reaches a client,
  // and Jev, asked from the sentence alone, also asked about work that never
  // leaves the team (a work-branch push, a pull request in the team's own
  // repository, a review reply). With the team owners set, the facts decide
  // instead: when EVERY segment of the command is `internal`
  // (src/core/client_reach.ts, read against this repository's remotes and
  // branch), the requires_human policies are set aside for this command.
  // Everything else is untouched -- the local deny rules above already ran,
  // `prohibits` and `permits` policies are still judged, the risk stage
  // still judges. The facts are only read when there is something to set
  // aside at all, so with no owners (the default) or no requires_human
  // policy this costs nothing and every decision is byte-for-byte as before.
  const teamOwners = mentionOnly ? [] : readTeamOwnersMirror()
  const queueMode = readQueueModeMirror()
  const isRequiresHuman = (policy: Policy): boolean => migratePolicyKind(policy.kind) === 'requires_human'
  const teamInternal =
    teamOwners.length > 0 &&
    scopedPolicies.some(isRequiresHuman) &&
    classifyClientReach(inspected, { teamOwners, remotes: readReachRemotes(actingCwd), currentBranch: resolveBranchForCwd(actingCwd) }).staysInsideTeam
  const commandScopedPolicies = teamInternal ? scopedPolicies.filter((policy) => !isRequiresHuman(policy)) : scopedPolicies

  // Own-branch-push / guarded-git-delete local allow (Option D, real
  // evidence: the owner's gate log, 2026-09-26): a plain, non-force push of
  // the agent's own non-shared branch, or one of git's own GUARDED
  // delete/worktree operations (a plain `git branch -d`, `git worktree
  // remove` with no `--force`, `git worktree prune`, or `git worktree add`
  // with no `--force`/`-B`), cannot destroy anything on its own -- but the
  // POLICY stage stays fully authoritative: a destination policy
  // (never_write_to_main, client_always_asks, ...) can still stop it, and
  // only Jev's own coverage question can honestly say whether one of them
  // actually covers THIS command. So:
  //
  //   - When no command-scoped policy survives filtering at all, there is
  //     truly nothing for Jev to judge -- allow locally, right here, with no
  //     Jev call and no cache read/write, exactly as before Option D.
  //   - When at least one does, this falls through to the ordinary
  //     apiKey/cache/askJev path below, WITH `localGitAllow` threaded into
  //     askJev: the risk axes never decide for a qualifying command, but the
  //     policy coverage question still does (see decisions.ts's
  //     decideGateAction and its own `localAllowQualifies` option).
  // 0.6.28 T6: plain file writes and local git in the session's own working
  // tree on a working branch -- the effect of Claude Code's own Edit and
  // Write tools, which never reach this gate -- qualify the same way, when
  // nothing in the text names a shared branch (src/core/local_allow.ts).
  //
  // Gate secret guard (odd/tasks/gate-secret-guard.md): a command that
  // stages, commits or pushes a secret path asks the person, naming the
  // file, before any local allow, the advice retry pass, the remembered
  // authorizations or the verdict cache could let it through -- a pushed key
  // cannot be taken back. The local deny rules above already had their say.
  // A read git could not answer is no evidence of a secret: it only keeps
  // the command off the local allows, so the ordinary path judges it.
  //
  // A team policy that prohibits is the one thing stronger than this ask: when
  // one survives filtering, the cache and Jev still judge the command, and
  // only their policy deny is kept -- anything else, no key or no answer,
  // becomes this ask (secretFinding, read above after the local rules).
  if (secretFinding !== null && !commandScopedPolicies.some((policy) => migratePolicyKind(policy.kind) === 'prohibits')) {
    emitSecretPublishAsk(secretFinding, command, actingCwd, toolUseId, teamInternal)
    return
  }
  const localAllowsOff = secretPublish.kind !== 'clean'
  const localGitAllow: LocalGitAllowResult = mentionOnly || localAllowsOff ? { qualifies: false } : qualifiesForLocalGitAllow({ command, cwd })
  // 0.6.28 T7: so does a line of programs the person trusted in the panel.
  const trustedRun = localGitAllow.qualifies || namesProtected || localAllowsOff ? null : trustedProgramsInCommand(command, cwd)
  const localAllow: LocalAllow = localAllowsOff
    ? { qualifies: false }
    : localGitAllow.qualifies
      ? { qualifies: true, kind: localGitAllow.reasonKind ?? 'ownBranchPush', programs: [] }
      : !namesProtected && commandIsOwnTreeWork(command, cwd)
        ? { qualifies: true, kind: 'ownTree', programs: [] }
        : trustedRun !== null
          ? { qualifies: true, kind: 'trusted', programs: trustedRun }
          : { qualifies: false }
  if (localAllow.qualifies && commandScopedPolicies.length === 0) {
    appendGateRecord(actingCwd, command, 'local-rule', 'allow', null, localAllowStopReason(localAllow.kind), null, teamInternal)
    emit('allow', localAllowReason(localAllow))
    return
  }

  // The advise-model release: local rules and Option D's own policy-stage
  // authority have both already had their say above -- NEITHER stopped this
  // command, and neither ever writes a retry-pass entry (recordAdviceIssued
  // is only ever called from an advice path). So a fresh entry here can only
  // mean one thing: this exact command, in this exact session, already
  // received a genuine advice within the window -- never a policy ask or a
  // hard stop, which never reach this state at all. Checked BEFORE resolving
  // an API key, before any cache read, and before any Jev call, so a retry
  // costs neither a wasted network round trip nor even the no-key notice
  // machinery below -- true for an uncacheable command shape exactly as much
  // as a cacheable one.
  if (secretFinding === null && tryAdviceRetryPass(command, cwd, actingCwd, sessionId, 'jev', null, teamInternal)) return

  // Multi-provider, review note 2: "a provider is available", not "a Jev key
  // exists". Jev-only mode reads exactly what it always has; Clef mode needs
  // the Cloudflare credentials; both mode needs either.
  const providerSettings = readProviderSettings()
  const apiKey = providerSettings.mode === 'clef' ? null : await resolveApiKey()
  const clefCredentials = providerSettings.mode === 'jev' ? null : await resolveClefCredentials()
  const providers: GateProviders = {
    settings: providerSettings,
    jev: apiKey !== null ? createJevProvider(apiKey) : null,
    clef: clefCredentials !== null ? createClefProvider({ ...clefCredentials, model: providerSettings.clefModel }) : null,
  }
  const hasProvider = providers.jev !== null || providers.clef !== null
  const previouslyWarnedNoKey = readNoKeyWarned()
  const noKeyNotice = decideNoKeyNotice(hasProvider, previouslyWarnedNoKey)
  if (noKeyNotice.nextWarned !== previouslyWarnedNoKey) writeNoKeyWarned(noKeyNotice.nextWarned)
  if (!hasProvider) {
    if (secretFinding !== null) {
      emitSecretPublishAsk(secretFinding, command, actingCwd, toolUseId, teamInternal)
      return
    }
    if (noKeyNotice.shouldWarn) passThroughWithNotice(t(providerSettings.mode === 'clef' ? 'noProviderKey' : 'noApiKey'))
    passThrough()
  }

  // Part 4: when a target's own repository/branch differs from the
  // session's, Jev is told plainly -- folded into the SAME context string
  // both the policy and risk questions read from (buildActionGateState),
  // exactly like deployPublishSignal's own precedent -- so a coverage
  // judgment never mistakes "on main, deleting something" for a command
  // that actually acts on a different repository, on a different branch.
  //
  // 0.6.11 T3: rendered twice from the same facts. `context` is the clear
  // text the cache key has always folded in; `jevContext` is the copy Jev
  // reads, every repository, branch and path swapped through `jevNames` --
  // the same table then redacts the destination label and the policy rules.
  //
  // 0.6.15 T3 (N-06): a push also names where it goes -- the branch and
  // remote the local rule already read -- so Jev judges `git push origin
  // main` by its destination, not by the checkout's own branch. Only Jev's
  // copy carries it: the key already holds the destination (commandShape
  // keeps it literal) and the repository and branch it is pushed from.
  const repoFacts = readRepoFacts(actingCwd)
  const ignoredSentence = buildIgnoredPathsSentence(ignoredPaths)
  // ORCA-1291: the script a command runs is part of what Jev judges, so an edited script is judged again.
  const scriptFile = readScriptFile(command, cwd)
  const scriptSentence = scriptFile === null ? null : `The script file it runs has sha256 ${createHash('sha256').update(scriptFile.text).digest('hex')}.`
  const context = renderRepoContext(repoFacts, IDENTITY_NAMES) + (crossRepoSentence !== null ? ` ${crossRepoSentence}` : '') + (ignoredSentence !== null ? ` ${ignoredSentence}` : '') + (scriptSentence !== null ? ` ${scriptSentence}` : '')
  // G6 (odd/tasks/gate-secret-guard.md): a temp-root path reads as one.
  const jevNames = createJevPseudonyms({ tempRoots: jevTempRoots() })
  const jevCrossRepoSentence = targetLocations.length > 0 ? buildCrossRepoSentence(sessionLocation, targetLocations, jevNames) : null
  const pushSentence = mentionOnly || !/\bpush\b/.test(inspected) ? null : buildPushDestinationSentence(pushes, jevNames)
  // 0.6.17 T1 (JEVADV-93): a `gh` merge says what it goes through -- a pull
  // request's review, or none for an API branch merge -- so a reviewed merge
  // is not judged by the checkout's branch. Jev's copy only, like the push.
  const mergeSentence = mentionOnly || !/\bgh\b/.test(inspected) ? null : buildGhMergeSentence(ghMerges(inspected, cwd, homedir()), jevNames)
  const jevIgnoredSentence = buildIgnoredPathsSentence(ignoredPaths, jevNames)
  const jevContext = renderRepoContext(repoFacts, jevNames) + (jevCrossRepoSentence !== null ? ` ${jevCrossRepoSentence}` : '') + (jevIgnoredSentence !== null ? ` ${jevIgnoredSentence}` : '') + (pushSentence !== null ? ` ${pushSentence}` : '') + (mergeSentence !== null ? ` ${mergeSentence}` : '')
  // The destination is resolved once, above (folding in every target's own
  // repository too -- see pickStricterDestination): it is part of the cache
  // key, because two repositories with different thresholds must never
  // share a verdict.
  //
  // `.treeRoot`, not `.destination.worktreePath`, is what commandShape needs
  // as its in-tree/out-of-tree boundary: for a linked worktree resolved
  // through its main checkout (JEVADV-3), those two differ on purpose --
  // `.destination` is the main checkout, whose policies and ceiling apply,
  // but the main checkout is a SIBLING of cwd's own worktree, never an
  // ancestor of it. Using it as treeRoot would classify an ordinary in-tree
  // target as out-of-tree (see MatchedDestinationForCwd's own comment,
  // linked_worktree.ts) -- the exact class of bug this project's Windows
  // path audit already fixed once, for a different cause.
  // catalogMatch/matchedDestination were already resolved above, before the
  // own-branch-push check -- reused here rather than read a second time.
  // commandScopedPolicies (resolved further above, same destination/scope
  // filtering askJev's own path applies) and the matched destination's own
  // ceiling override are what JEVADV-48 folds into the key -- see cacheKey's
  // own doc.
  const key = cacheKey(command, context, cwd, matchedDestination?.id ?? null, catalogMatch?.treeRoot ?? null, commandScopedPolicies, matchedDestination?.autonomy?.consequenceCeiling, localAllow.qualifies ? localAllow.kind : null, providerSettings)
  const cache = key === null ? {} : readCache()
  const hit = key === null ? undefined : cache[key]
  // Secret guard: only a cached policy deny is replayed over a secret.
  if (secretFinding !== null && hit !== undefined && hit.decision !== 'deny') {
    emitSecretPublishAsk(secretFinding, command, actingCwd, toolUseId, teamInternal)
    return
  }
  if (hit !== undefined) {
    cacheHitJudge = hit.provider === 'clef' ? 'clef' : null
    // An 'advise' hit is never replayed as a canned line: recoverability
    // depends on the CURRENT git status, which the shape-only cache key
    // knows nothing about, and an identical retry must still be checked
    // fresh -- see buildAdviceForCommand/checkAdviceRetryPass's own module
    // notes. hit.reason for an 'advise' entry is the core ENGLISH reason
    // only (gate_cache.ts's own doc on GateCacheDecision), never
    // locale-resolved and never the full composed text. hit.reasonKeys (when
    // present) or hit.reasonKey (its 0.5.1-shaped, one-element predecessor --
    // an entry written before either field existed has neither) is resolved
    // fresh, in whatever locale is active NOW, for the person-facing
    // summary; an absent or unrecognized key falls back to the stored
    // English reason rather than ever showing an empty status line.
    if (hit.decision === 'advise') {
      // The effect is resolved fresh, in whatever locale is active NOW, from
      // whichever of the two markers this entry actually carries --
      // deployPublishKind for the deploy/publish floor's own entries,
      // cachedRiskReasonKeys for the risk stage's own axis reasons. An entry
      // written before any of these fields existed (or one whose keys/kind
      // this build no longer recognises) carries none, and
      // resolvePersonEffect's own floor (gate_person_effect.ts) still
      // resolves to the honest, non-vacuous effect.uncertain rather than an
      // empty status line.
      const effectSource: Omit<ResolvePersonEffectInput, 'recoverability'> =
        hit.deployPublishKind !== undefined ? { deployPublishKind: hit.deployPublishKind } : { riskReasonKeys: cachedRiskReasonKeys(hit) }
      resolveAdviceOutcome({ command, cwd, actingCwd, sessionId, toolUseId, reasonsEnglish: [hit.reason], effectSource, segment: jevSegmentFor(command), source: 'cache', stopReason: 'risk', teamInternal, authorizable: true, silenceable: hit.deployPublishKind === undefined })
      return
    }
    // 0.6.8 T4: a cached requires_human ask is queued the same way a fresh
    // one is -- see tryQueueForPerson.
    if (hit.decision === 'ask' && typeof hit.policyId === 'string' && tryQueueForPerson({ queueMode, command, cwd: actingCwd, sessionId, policyId: hit.policyId, source: 'cache', latencyMs: null, teamInternal })) return
    appendGateRecord(actingCwd, command, 'cache', hit.decision, null, 'cache', null, teamInternal)

    if (hit.decision !== 'allow') {
      // A cached stop is still a question the person has to answer, so it is
      // recorded -- without scores, which the cache does not keep. The cache
      // entry itself carries no policyId either (see GateCacheEntry): 'cache'
      // is the honest, complete stopReason on its own -- it does not know,
      // and does not claim to know, which sub-reason produced the original
      // verdict it is replaying.
      appendPendingApproval(toolUseId, actingCwd, command, key, matchedDestination?.id ?? null, { reversible: null, external: null, consequence: null }, GATE_CONSEQUENCE_CEILING, 'cache', null, hit.decision)
    }
    // A cached deny/ask can only ever have been a policy verdict (see
    // askJev's own note: the risk stage never returns 'deny', and its own
    // 'ask' always becomes an 'advise' entry instead) -- policyId is what
    // lets this hit rebuild the SAME person-facing hard-stop/ask line a
    // fresh policy verdict would show, below. An entry written before that
    // field existed falls back to the empty string rather than an empty
    // line -- never to `hit.reason` or `hit.policyRule`, which are (or may
    // carry) the team's own, often-English rule text: see policyBlockedLine
    // / policyAskReason's own doc in i18n_gate.ts for the mixed-language
    // line this replaces.
    const cacheHitSegment = jevSegmentFor(command)
    // The person's own confirmation prompt for an 'ask' (permissionDecisionReason
    // -- Claude Code shows this to the PERSON, not the model, for an 'ask'
    // verdict) is rebuilt the same way as the systemMessage below, never
    // replayed from `hit.reason` -- see policyAskReason's own doc.
    // JEVADV-110: a never_write_to_main refusal cached before its safe form
    // existed is rebuilt from its stored rule, so the agent is told the way on now.
    const cacheHitReason = hit.decision === 'ask'
      ? t('policyAskReason', { policyId: hit.policyId ?? '', segment: cacheHitSegment })
      : hit.decision === 'deny' && hit.policyId === 'never_write_to_main' && typeof hit.policyRule === 'string'
        ? tEnglish('policyDenyMain', { policyId: hit.policyId, rule: hit.policyRule })
        : hit.reason
    const cacheHitSystemMessage =
      hit.decision === 'deny'
        ? tJudged('policyBlockedLine', { segment: cacheHitSegment, policyId: hit.policyId ?? '' })
        : hit.decision === 'ask'
          ? tJudged('policyAskLine', { policyId: hit.policyId ?? hit.reason, segment: cacheHitSegment })
          : undefined
    emit(hit.decision, cacheHitReason, cacheHitSystemMessage)
    return
  }

  const jevStartedAt = Date.now()
  const outcome = await askJev(providers, command, jevContext, jevNames, localAllow, matchedDestination, commandScopedPolicies, cwd, scriptFile)
  const jevLatencyMs = Date.now() - jevStartedAt

  // Secret guard: only a policy deny from Jev is stronger than the ask; no
  // answer, an allow, an advice or a policy ask all become the ask, uncached.
  if (secretFinding !== null && !(outcome.kind === 'verdict' && outcome.decision === 'deny' && outcome.policyId !== null)) {
    emitSecretPublishAsk(secretFinding, command, actingCwd, toolUseId, teamInternal)
    return
  }

  if (outcome.kind === 'none') {
    // The decision is a truthful 'allow' (failing open is correct and must
    // stay); 'none' as the SOURCE is the truthful record of who decided --
    // nobody did. Without this, the log kept filling with 'cache' and
    // 'local-rule' rows and looked healthy while this half of the gate was
    // silently judging nothing. Best-effort, same as every other record.
    appendGateRecord(actingCwd, command, 'none', 'allow', null, 'unreachable', null, teamInternal, outcome.failure)
    const previousUnreachableFailures = readUnreachableFailures()
    const unreachableNotice = decideUnreachableNotice(false, previousUnreachableFailures, UNREACHABLE_WARN_THRESHOLD)
    if (unreachableNotice.nextConsecutiveFailures !== previousUnreachableFailures) writeUnreachableFailures(unreachableNotice.nextConsecutiveFailures)
    // G8: a 402 is the key's account without credit, said as such; the row above keeps it countable, with the 402 in its failure.
    if (unreachableNotice.shouldWarn) passThroughWithNotice(t(unreachableNoticeKey(outcome.failure, providerStamp?.provider ?? 'jev')))
    passThrough()
  }

  if (outcome.kind === 'oversized') {
    // Only the local rules judged this command (they already ran above), and
    // the person is told so on every such command: it is rare, and a silent
    // pass would look like a judged one.
    appendGateRecord(actingCwd, command, 'local-rule', 'allow', null, 'local-allow', null, teamInternal, { kind: 'oversized' })
    passThroughWithNotice(t('commandTooLarge'))
  }

  if (outcome.kind === 'auth-rejected') {
    if (!readAuthWarned()) {
      writeAuthWarned(true)
      passThroughWithNotice(t('authRejected', { status: String(outcome.status) }))
    }
    passThrough()
  }

  // Getting here is a valid response: if the last rejection notice was
  // still standing, the key works again now, and the next rejection
  // deserves a fresh warning.
  if (readAuthWarned()) writeAuthWarned(false)
  // Same reset for the unreachable-backend counter: a successful Jev
  // answer means the backend was reached, so a later run of failures earns
  // a fresh warning instead of a stale marker keeping the gate silent.
  const previousUnreachableFailures = readUnreachableFailures()
  if (previousUnreachableFailures !== 0) writeUnreachableFailures(decideUnreachableNotice(true, previousUnreachableFailures, UNREACHABLE_WARN_THRESHOLD).nextConsecutiveFailures)

  const resolved = outcome as Extract<JevOutcome, { kind: 'verdict' }>
  // A jev-sourced verdict was decided by a policy when decideGateAction's
  // own policyId is non-null (see decisions.ts's GateActionResult.policyId);
  // 'local-allow' when Option D's own structural check decided it instead
  // (askJev's own viaLocalAllow -- the risk axes never ran this verdict);
  // otherwise the consequence-ceiling risk rule decided it, including a
  // clean 'allow'.
  const jevStopReason: GateStopReason = resolved.policyId !== null ? 'policy' : resolved.viaLocalAllow && localAllow.qualifies ? localAllowStopReason(localAllow.kind) : 'risk'
  // AB benchmark: 'deny' never reaches here -- decideGateAction can now
  // return it (a `prohibits` policy's own hard stop), but the AB benchmark
  // never samples that case: its own BigModelVerdict/GateLikeVerdict
  // vocabulary (ab_benchmark.ts) only ever compares allow/ask, and a policy
  // stop is a team's own written rule, not a risk judgment to calibrate
  // against a second model. The guard is kept explicit rather than trusting
  // the cast, matching this file's own fail-open discipline: an unexpected
  // value is skipped, never forced into the sample's narrower type. Sampled
  // on the RAW Jev verdict, always -- whether it then became a human ask or
  // an advice is this file's own presentation choice, not Jev's own
  // judgment, which the benchmark
  // compares against the big model exactly as Jev gave it.
  if (resolved.decision === 'allow' || resolved.decision === 'ask') {
    appendAbBenchmarkSample(command, resolved.decision, jevLatencyMs, resolved.usage, resolved.destinationKind)
  }

  // The advise-model release: the risk stage's own 'ask' (no policy
  // resolved it) is no longer a human ask -- it is an advice to the coding
  // model. Cached as 'advise' (never as a silent 'allow'), with the core
  // ENGLISH reason only -- see gate_cache.ts's own doc on GateCacheDecision
  // and buildAdviceForCommand's own note on why recoverability is always
  // recomputed fresh rather than cached alongside it.
  if (resolved.isRiskAdvice) {
    if (key !== null) {
      cache[key] = {
        decision: 'advise',
        reason: resolved.riskAdviceReasonsEnglish.join(' · '),
        reasonKeys: resolved.riskAdviceReasonKeys.length > 0 ? resolved.riskAdviceReasonKeys : undefined,
        ...cacheProvider(),
        at: Date.now(),
      }
      writeCache(cache)
    }
    resolveAdviceOutcome({
      command, cwd, actingCwd, sessionId, toolUseId,
      reasonsEnglish: resolved.riskAdviceReasonsEnglish,
      effectSource: { riskReasonKeys: resolved.riskAdviceReasonKeys },
      segment: jevSegmentFor(command),
      source: 'jev', stopReason: 'risk', latencyMs: jevLatencyMs, teamInternal, authorizable: true, silenceable: true,
    })
    return
  }

  // Part 3(b): a command the local deploy/publish floor recognises must
  // never resolve to a SILENT allow -- reuses the exact same advice choke
  // point as the risk stage's own advice above, cached the same way (as
  // 'advise', never as 'allow'), so a future cache hit for this exact
  // command shape already replays through resolveAdviceOutcome's own
  // cache-hit branch with no special-casing needed there. The person-facing
  // effect picks between "dispara un deploy" and "publica un paquete"
  // through `deployPublishKind` -- the specific English description
  // (`resolved.deployPublishAdvice`) stays model-facing only.
  if (resolved.decision === 'allow' && resolved.deployPublishAdvice !== null) {
    if (key !== null) {
      cache[key] = { decision: 'advise', reason: resolved.deployPublishAdvice, deployPublishKind: resolved.deployPublishKind ?? undefined, ...cacheProvider(), at: Date.now() }
      writeCache(cache)
    }
    resolveAdviceOutcome({
      command, cwd, actingCwd, sessionId, toolUseId,
      reasonsEnglish: [resolved.deployPublishAdvice],
      effectSource: { deployPublishKind: resolved.deployPublishKind },
      segment: jevSegmentFor(command),
      source: 'jev', stopReason: 'risk', latencyMs: jevLatencyMs, teamInternal, authorizable: true,
    })
    return
  }

  if (key !== null) {
    cache[key] = {
      decision: resolved.decision,
      reason: resolved.reason,
      ...(resolved.policyId !== null ? { policyId: resolved.policyId, policyRule: resolved.policyRule ?? undefined } : {}),
      ...cacheProvider(),
      at: Date.now(),
    }
    writeCache(cache)
  }
  // 0.6.8 T4: queue mode, after the verdict is cached AS the ask it is --
  // queueing never turns a policy stop into an advice, so a later hit (in
  // another session, or with queue mode off) still asks.
  if (resolved.decision === 'ask' && resolved.policyId !== null && tryQueueForPerson({ queueMode, command, cwd: actingCwd, sessionId, policyId: resolved.policyId, source: 'jev', latencyMs: jevLatencyMs, teamInternal })) return
  appendGateRecord(actingCwd, command, 'jev', resolved.decision, jevLatencyMs, jevStopReason, resolved.policyId, teamInternal)
  // Only a stop becomes a question worth an answer. A pass was never asked
  // about, so recording it would bury the handful of real decisions under
  // hundreds of non-events.
  if (resolved.decision !== 'allow') {
    appendPendingApproval(
      toolUseId, cwd, command, key, resolved.destinationId,
      { reversible: resolved.axes?.reversible ?? null, external: resolved.axes?.external ?? null, consequence: resolved.axes?.consequence ?? null },
      resolved.axes?.ceiling ?? GATE_CONSEQUENCE_CEILING,
      jevStopReason, resolved.policyId, resolved.decision,
    )
  }
  // A 'deny'/'ask' reaching here is always a policy verdict (see askJev's
  // own note above jevStopReason) -- policyId is always populated for those
  // two, so the fallback below only ever guards a defensive edge case,
  // never the ordinary path. A clean 'allow' shows nothing (silent, same as
  // before 0.5.2).
  const finalSegment = jevSegmentFor(command)
  // The person's own confirmation prompt for an 'ask' (permissionDecisionReason)
  // names only the policy and the command -- never DESTINATION_CATALOG's own
  // policy.needsHuman text, which splices the team's own (often English)
  // rule in after a locale-resolved lead-in. See policyAskReason's own doc
  // in i18n_gate.ts.
  const finalReason = resolved.decision === 'ask' ? t('policyAskReason', { policyId: resolved.policyId ?? '', segment: finalSegment }) : resolved.reason
  const finalSystemMessage =
    resolved.decision === 'deny'
      ? tJudged('policyBlockedLine', { segment: finalSegment, policyId: resolved.policyId ?? '' })
      : resolved.decision === 'ask'
        ? tJudged('policyAskLine', { policyId: resolved.policyId ?? '', segment: finalSegment })
        : undefined
  emit(resolved.decision, finalReason, finalSystemMessage)
}

// 0.6.13 T5 (JEVADV-68): exit as soon as the verdict is written. Every write
// above is synchronous (writeSync, appendFileSync), so nothing is lost; what
// this cuts is whatever timer is still pending -- before 0.6.13 the losing
// Jev budget timer kept the process alive a median 1.4 s past its verdict.
// 0.6.19 M3 (JEVADV-70): anything main() did not catch itself (a stdout that
// cannot be written, an unexpected throw) ends as a silent pass-through,
// exit 0, as agent-model.ts does -- never a stack trace, never a failed hook.
await main().catch(() => process.exit(0))
process.exit(0)
