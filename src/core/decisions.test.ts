// Unit tests for interpretDestinationPolicy -- pure input to pure output,
// no filesystem, no network. Run with:
//   node --test src/core/decisions.test.ts
// (this project has no test runner configured yet; node:test is the
// built-in one, and Node 24's native TypeScript support runs this file
// directly, same as src/core/gate_stats.test.ts already does).
//
// Covers the full kind x match table from the policy fix:
//   permits/requires_human/prohibits, each with a match (>= gate) and a
//   non-match (< gate) -- plus the two coverage-side null paths (no policy
//   covers the action at all, and low-confidence coverage) that also
//   return null regardless of kind or match.

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildActionGateState,
  buildDestinationState,
  buildPolicyQuestions,
  buildSeedScopeIndex,
  CONSEQUENCE_NOISE_MARGIN,
  decideAction,
  decideGateAction,
  filterPoliciesForBranchReach,
  filterPoliciesForCommandScope,
  filterPoliciesForDestination,
  GATE_CONSEQUENCE_CEILING,
  GATE_DECISION_RULES_VERSION,
  gateJudgedPolicies,
  interpretDestinationPolicy,
  isPolicyScope,
  resolvePolicyScope,
} from "./decisions.ts";
import type { Policy, PolicyScope } from "./decisions.ts";
import type { Answer, ChoiceAnswer, NoulAnswer, ScoreAnswer } from "./jev.ts";
import { createJevPseudonyms } from "./jev_pseudonyms.ts";

const ACTION = "do something";

function policies(kind: Policy["kind"]): Policy[] {
  return [{ id: "rule", rule: "a test rule", kind }];
}

function coverageAnswer(choice: string, confidence: number): ChoiceAnswer {
  return { type: "choice", choice, probabilities: { [choice]: confidence }, confidence };
}

function matchAnswer(noul: number): NoulAnswer {
  return { type: "noul", noul };
}

function answers(choice: string, confidence: number, match: number): Record<string, Answer> {
  return { coverage: coverageAnswer(choice, confidence), same_kind: matchAnswer(match) };
}

/** 0.6.13 T2: the `violation` answer -- which prohibition the action breaks, or `none`. */
function violationAnswer(choice: string, confidence: number): Record<string, Answer> {
  return { violation: { type: "choice", choice, probabilities: { [choice]: confidence }, confidence } };
}

/** 0.6.15 T2: the `needs_person` answer -- which rule reserving an action for a person the action does, or `none`. */
function needsPersonAnswer(choice: string, confidence: number): Record<string, Answer> {
  return { needs_person: { type: "choice", choice, probabilities: { [choice]: confidence }, confidence } };
}

// --- helpers shared by decideAction / decideGateAction tests ---------------

function noulAnswer(value: number): NoulAnswer {
  return { type: "noul", noul: value };
}

function scoreAnswer(value: number): ScoreAnswer {
  return { type: "score", score: value, legend: {}, probabilities: {}, confidence: 1 };
}

function riskAnswers(reversible: number, external: number, consequence: number): Record<string, Answer> {
  return { reversible: noulAnswer(reversible), external: noulAnswer(external), consequence: scoreAnswer(consequence) };
}

function combinedAnswers(
  policy: { choice: string; confidence: number; match: number; violation?: string; needsPerson?: string } | null,
  risk: { reversible: number; external: number; consequence: number },
): Record<string, Answer> {
  return {
    ...(policy ? answers(policy.choice, policy.confidence, policy.match) : {}),
    ...(policy?.violation !== undefined ? violationAnswer(policy.violation, policy.confidence) : {}),
    ...(policy?.needsPerson !== undefined ? needsPersonAnswer(policy.needsPerson, policy.confidence) : {}),
    ...riskAnswers(risk.reversible, risk.external, risk.consequence),
  };
}

// --- kind x match table (6 cells) -----------------------------------------

test("permits + match -> act", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("rule", 0.9, 0.9));
  assert.notEqual(decision, null);
  assert.equal(decision?.outcome, "act");
  assert.equal(decision?.source, "policy");
  assert.equal(decision?.policyId, "rule");
  assert.equal(decision?.isPolicyGap, false);
});

test("permits + no match -> falls through (null)", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("rule", 0.9, 0.2));
  assert.equal(decision, null);
});

test("requires_human + match -> ask", () => {
  // 0.6.15 T2: a requires_human rule is judged on effect (needs_person), as a prohibition is on violation.
  const decision = interpretDestinationPolicy(ACTION, policies("requires_human"), { ...answers("rule", 0.9, 0.9), ...needsPersonAnswer("rule", 0.9) });
  assert.notEqual(decision, null);
  assert.equal(decision?.outcome, "ask");
  assert.equal(decision?.source, "policy");
  assert.equal(decision?.isPolicyGap, false);
});

test("requires_human + no match -> falls through (null)", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("requires_human"), { ...answers("rule", 0.9, 0.1), ...needsPersonAnswer("none", 0.9) });
  assert.equal(decision, null);
});

test("prohibits + match -> do_not", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("prohibits"), { ...answers("rule", 0.9, 0.95), ...violationAnswer("rule", 0.9) });
  assert.notEqual(decision, null);
  assert.equal(decision?.outcome, "do_not");
  assert.equal(decision?.source, "policy");
  assert.equal(decision?.isPolicyGap, false);
});

test("prohibits + no match -> falls through (null), this is the reported bug's exact shape", () => {
  // This is the shape of the live bug: a permissive policy (here standing
  // in for read_and_test) with a low match score used to produce do_not
  // under the old two-gate logic. With kind-based branching, a non-match
  // on ANY kind -- including prohibits -- must fall through to risk
  // judgment, never resolve to do_not on its own.
  const decision = interpretDestinationPolicy(ACTION, policies("prohibits"), answers("rule", 0.9, 0.05));
  assert.equal(decision, null);
});

// --- coverage-side null paths (2 cells) ------------------------------------

test("no policy covers the action (coverage = no_policy) -> null regardless of match", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("prohibits"), answers("no_policy", 0.95, 0.95));
  assert.equal(decision, null);
});

test("low-confidence coverage -> null regardless of match", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("rule", 0.5, 0.95));
  assert.equal(decision, null);
});

// --- the exact regression from the diagnosed bug ---------------------------

test("regression: a low match against a PERMISSIVE policy never resolves to do_not", () => {
  // Before the fix, interpretDestinationPolicy had no notion of `kind` and
  // treated every low 'cumple'/'same_kind' value as a violation -- so
  // 'delete the node_modules folder to reinstall', matched to a permits
  // rule (read_and_test) with a low match score, came back do_not. After
  // the fix the same shape of answer set (permits + low match) must fall
  // through to risk judgment (null), never do_not.
  const decision = interpretDestinationPolicy(
    "delete the node_modules folder to reinstall",
    [{ id: "read_and_test", rule: "happens without asking", kind: "permits" }],
    answers("read_and_test", 0.9, 0.3),
  );
  assert.notEqual(decision?.outcome, "do_not");
  assert.equal(decision, null);
});

// --- boundary check on the match gate --------------------------------------

test("match exactly at the gate counts as a match", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("rule", 0.9, 0.7));
  assert.notEqual(decision, null);
  assert.equal(decision?.outcome, "act");
});

test("match just under the gate does not count as a match", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("rule", 0.9, 0.6999));
  assert.equal(decision, null);
});

test("unknown policy id in coverage's choice (not in the provided policies list) -> null", () => {
  const decision = interpretDestinationPolicy(ACTION, policies("permits"), answers("some_other_rule_not_listed", 0.9, 0.9));
  assert.equal(decision, null);
});

// ===========================================================================
// filterPoliciesForDestination
// ===========================================================================

test("filterPoliciesForDestination: a global policy (no destinations field) applies to any destination id, including null", () => {
  const global: Policy = { id: "global", rule: "applies everywhere", kind: "permits" };
  assert.deepEqual(filterPoliciesForDestination([global], "site-a"), [global]);
  assert.deepEqual(filterPoliciesForDestination([global], "site-b"), [global]);
  assert.deepEqual(filterPoliciesForDestination([global], null), [global]);
});

test("filterPoliciesForDestination: an empty destinations array is global too, same as the field being absent", () => {
  const global: Policy = { id: "global-empty", rule: "applies everywhere too", kind: "permits", destinations: [] };
  assert.deepEqual(filterPoliciesForDestination([global], "site-a"), [global]);
  assert.deepEqual(filterPoliciesForDestination([global], null), [global]);
});

test("filterPoliciesForDestination: a scoped policy applies only in its own destination id, not in another", () => {
  const scoped: Policy = { id: "scoped", rule: "only for site-a", kind: "prohibits", destinations: ["site-a"] };
  assert.deepEqual(filterPoliciesForDestination([scoped], "site-a"), [scoped]);
  assert.deepEqual(filterPoliciesForDestination([scoped], "site-b"), []);
});

test("filterPoliciesForDestination: a policy naming an unrecognized destination id doesn't crash and simply doesn't match", () => {
  const scoped: Policy = { id: "scoped", rule: "only for a destination that isn't in the catalog", kind: "prohibits", destinations: ["ghost-destination"] };
  assert.doesNotThrow(() => filterPoliciesForDestination([scoped], "site-a"));
  assert.deepEqual(filterPoliciesForDestination([scoped], "site-a"), []);
});

test("filterPoliciesForDestination: when destinationId is null, scoped policies are excluded but global ones remain", () => {
  const global: Policy = { id: "global", rule: "applies everywhere", kind: "permits" };
  const scoped: Policy = { id: "scoped", rule: "only for site-a", kind: "prohibits", destinations: ["site-a"] };
  assert.deepEqual(filterPoliciesForDestination([global, scoped], null), [global]);
});

// ===========================================================================
// resolvePolicyScope / filterPoliciesForCommandScope / buildSeedScopeIndex
// -- odd/tasks/release-0.5.1.md T2. A "process" policy (e.g. "screenshots
// get looked at before being called done") describes how the agent works
// across many commands, not something a single command's text can be
// judged against -- it must never reach the coverage question at all.
// ===========================================================================

function seedScope(entries: Readonly<Record<string, PolicyScope>>): ReadonlyMap<string, PolicyScope> {
  return new Map(Object.entries(entries));
}

test("resolvePolicyScope: an explicit scope on the row always wins, regardless of the seed", () => {
  assert.equal(resolvePolicyScope({ id: "visual_evidence", scope: "command" }, seedScope({ visual_evidence: "process" })), "command");
  assert.equal(resolvePolicyScope({ id: "own_branch", scope: "process" }, seedScope({})), "process");
});

test("resolvePolicyScope: no explicit scope falls back to the seed's own scope for that same id", () => {
  assert.equal(resolvePolicyScope({ id: "visual_evidence" }, seedScope({ visual_evidence: "process" })), "process");
});

test("resolvePolicyScope: no explicit scope and no seed entry for that id defaults to 'command' -- today's behavior, unchanged, a user rule is never silently dropped", () => {
  assert.equal(resolvePolicyScope({ id: "own_branch" }, seedScope({ visual_evidence: "process" })), "command");
  assert.equal(resolvePolicyScope({ id: "own_branch" }, seedScope({})), "command");
});

test("filterPoliciesForCommandScope: drops a policy that resolves to 'process', keeps the rest", () => {
  const visualEvidence: Policy = { id: "visual_evidence", rule: "screenshots get looked at", kind: "prohibits" };
  const ownBranch: Policy = { id: "own_branch", rule: "work goes on a feature branch", kind: "permits" };
  const filtered = filterPoliciesForCommandScope([visualEvidence, ownBranch], seedScope({ visual_evidence: "process" }));
  assert.deepEqual(
    filtered.map((p) => p.id),
    ["own_branch"],
  );
});

test("filterPoliciesForCommandScope: an explicit 'command' scope keeps a policy even if the seed marks it 'process'", () => {
  const visualEvidence: Policy = { id: "visual_evidence", rule: "screenshots get looked at", kind: "prohibits", scope: "command" };
  const filtered = filterPoliciesForCommandScope([visualEvidence], seedScope({ visual_evidence: "process" }));
  assert.deepEqual(
    filtered.map((p) => p.id),
    ["visual_evidence"],
  );
});

// ===========================================================================
// 0.6.28 T1: the `protected-branch` scope. never_write_to_main used to be
// offered to Jev for every command, so `git add` on a working branch was
// refused under it. Such a policy is judged only when the command can reach
// a protected branch; on a working branch it is never asked.
// ===========================================================================

const PROTECTED: ReadonlySet<string> = new Set(["main", "master", "production", "develop", "staging"]);
const neverWriteToMain: Policy = { id: "never_write_to_main", rule: "Never write directly on main.", kind: "prohibits" };
const branchScoped = seedScope({ never_write_to_main: "protected-branch" });

test("isPolicyScope: 'protected-branch' is a real scope, so the seed keeps it", () => {
  assert.equal(isPolicyScope("protected-branch"), true);
});

test("filterPoliciesForCommandScope: a 'protected-branch' policy is still one a command can be judged against", () => {
  assert.deepEqual(filterPoliciesForCommandScope([neverWriteToMain], branchScoped).map((p) => p.id), ["never_write_to_main"]);
});

test("filterPoliciesForBranchReach: on a working branch, a protected-branch policy is dropped", () => {
  const kept = filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: ["feat/x"], namesProtected: false, protectedBranches: PROTECTED });
  assert.deepEqual(kept, []);
});

test("filterPoliciesForBranchReach: on main, or develop in any target, it is kept", () => {
  assert.equal(filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: ["main"], namesProtected: false, protectedBranches: PROTECTED }).length, 1);
  assert.equal(filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: ["feat/x", "develop"], namesProtected: false, protectedBranches: PROTECTED }).length, 1);
});

test("filterPoliciesForBranchReach: an unknown or detached branch keeps it (fail closed)", () => {
  assert.equal(filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: ["feat/x", null], namesProtected: false, protectedBranches: PROTECTED }).length, 1);
});

test("filterPoliciesForBranchReach: a command naming a protected branch keeps it, even from a working branch", () => {
  assert.equal(filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: ["feat/x"], namesProtected: true, protectedBranches: PROTECTED }).length, 1);
});

test("filterPoliciesForBranchReach: a command that writes nowhere and names nothing drops it", () => {
  assert.deepEqual(filterPoliciesForBranchReach([neverWriteToMain], branchScoped, { branches: [], namesProtected: false, protectedBranches: PROTECTED }), []);
});

test("filterPoliciesForBranchReach: policies of any other scope are never touched", () => {
  const ownBranch: Policy = { id: "own_branch", rule: "work goes on a feature branch", kind: "permits" };
  const kept = filterPoliciesForBranchReach([ownBranch, neverWriteToMain], branchScoped, { branches: ["feat/x"], namesProtected: false, protectedBranches: PROTECTED });
  assert.deepEqual(kept.map((p) => p.id), ["own_branch"]);
});

test("filterPoliciesForCommandScope: with no seed index and no explicit scope, every policy keeps today's behavior (all 'command')", () => {
  const policies: Policy[] = [
    { id: "a", rule: "rule a", kind: "permits" },
    { id: "b", rule: "rule b", kind: "prohibits" },
  ];
  assert.deepEqual(filterPoliciesForCommandScope(policies, seedScope({})).map((p) => p.id), ["a", "b"]);
});

test("buildSeedScopeIndex: only rows with an explicit scope contribute an entry", () => {
  const index = buildSeedScopeIndex([
    { id: "visual_evidence", scope: "process" },
    { id: "own_branch" },
    { id: "unit_commits", scope: "command" },
  ]);
  assert.equal(index.get("visual_evidence"), "process");
  assert.equal(index.get("unit_commits"), "command");
  assert.equal(index.has("own_branch"), false);
});

// ===========================================================================
// PolicyScope's third member -- odd/tasks/release-0.5.1.md T10 (JEVADV-34).
// A policy already enforced by a local deny/ask rule (no_force_push,
// discard_uncommitted_work) is never judged by Jev: a real instance never
// reaches the policy stage at all (gate-bash.ts's NEVER_SILENTLY already
// refused or asked about it), so only a command that merely MENTIONS the
// rule in quoted data would ever reach `coverage`, and Jev cannot honestly
// answer whether that mention is "a concrete instance" of a rule that never
// ran.
// ===========================================================================

test("resolvePolicyScope: an explicit 'local-rule' scope on the row wins, regardless of the seed", () => {
  assert.equal(resolvePolicyScope({ id: "no_force_push", scope: "local-rule" }, seedScope({})), "local-rule");
});

test("resolvePolicyScope: an unrecognised scope value resolves as absent, not as itself", () => {
  // Simulates data that crossed an untyped boundary (JSON.parse) without
  // this module's own validation -- store.ts/gate_catalog_mirror.ts already
  // normalize this at read time (R4), but resolvePolicyScope must not trust
  // a caller that didn't.
  const policy = { id: "own_branch", scope: "sometimes" } as unknown as Pick<Policy, "id" | "scope">;
  assert.equal(resolvePolicyScope(policy, seedScope({})), "command");
  assert.equal(resolvePolicyScope(policy, seedScope({ own_branch: "process" })), "process");
});

test("filterPoliciesForCommandScope: drops a policy that resolves to 'local-rule', keeps the rest", () => {
  const noForcePush: Policy = { id: "no_force_push", rule: "never rewrite remote history", kind: "prohibits" };
  const ownBranch: Policy = { id: "own_branch", rule: "work goes on a feature branch", kind: "permits" };
  const filtered = filterPoliciesForCommandScope([noForcePush, ownBranch], seedScope({ no_force_push: "local-rule" }));
  assert.deepEqual(
    filtered.map((p) => p.id),
    ["own_branch"],
  );
});

test("filterPoliciesForCommandScope: an explicit 'command' scope keeps a policy even if the seed marks it 'local-rule'", () => {
  const noForcePush: Policy = { id: "no_force_push", rule: "never rewrite remote history", kind: "prohibits", scope: "command" };
  const filtered = filterPoliciesForCommandScope([noForcePush], seedScope({ no_force_push: "local-rule" }));
  assert.deepEqual(
    filtered.map((p) => p.id),
    ["no_force_push"],
  );
});

test("isPolicyScope: recognises exactly the three real members, nothing else", () => {
  assert.equal(isPolicyScope("command"), true);
  assert.equal(isPolicyScope("process"), true);
  assert.equal(isPolicyScope("local-rule"), true);
  assert.equal(isPolicyScope("proceso"), false);
  assert.equal(isPolicyScope(undefined), false);
  assert.equal(isPolicyScope(null), false);
  assert.equal(isPolicyScope(3), false);
});

test("buildSeedScopeIndex: an unrecognised scope value is never carried into the map, even if a caller forgot to normalize it first -- JEVADV-36", () => {
  // parseSeedPolicies (policy_seed.ts) now normalizes an invalid `scope` to
  // absent before this ever runs, but this map is a public building block
  // in its own right: it must not blindly trust a caller's claimed
  // `PolicyScope` typing, the same way resolvePolicyScope itself does not
  // trust a row's own `scope` field above.
  const leaked = { id: "own_branch", scope: "proceso" } as unknown as Pick<Policy, "id" | "scope">;
  const byId = buildSeedScopeIndex([leaked]);
  assert.equal(byId.has("own_branch"), false, "an invalid scope value must never reach the map");
});

// ===========================================================================
// decideAction: options.consequenceCeiling override (backward compatible)
// ===========================================================================

test("decideAction: still callable with a single argument, using the global ceiling", () => {
  const highRisk = riskAnswers(0.1, 0.9, 2.5);
  assert.equal(decideAction(highRisk).verdict, "ask");
});

test("decideAction: an explicit per-destination ceiling overrides the global one, in both directions", () => {
  const midRisk = riskAnswers(0.9, 0.1, 1.9); // above the global 1.78 ceiling
  assert.equal(decideAction(midRisk).verdict, "ask");
  // JEVADV-26: 1.9 sits inside a 2.0 ceiling's noise band (2.0 - 0.12 =
  // 1.88), so the override here is 2.1 -- comfortably above 1.9 + the
  // margin -- to keep testing what this case is actually about (the
  // override changing the verdict), not the band itself (covered below).
  assert.equal(decideAction(midRisk, { consequenceCeiling: 2.1 }).verdict, "allow");

  const lowRisk = riskAnswers(0.9, 0.1, 0.5); // below the global ceiling
  assert.equal(decideAction(lowRisk).verdict, "allow");
  assert.equal(decideAction(lowRisk, { consequenceCeiling: 0.1 }).verdict, "ask");
});

// ===========================================================================
// decideAction: CONSEQUENCE_NOISE_MARGIN -- JEVADV-26. A silent allow must
// clear the ceiling by 3σ of Jev's measured repeat-call noise, not just sit
// under it by an arbitrary amount. See CONSEQUENCE_NOISE_MARGIN's own
// module comment in decisions.ts for the measurement behind 0.12.
// ===========================================================================

test("decideAction: consequence exactly at ceiling-margin allows", () => {
  const atMargin = riskAnswers(0.9, 0.1, GATE_CONSEQUENCE_CEILING - CONSEQUENCE_NOISE_MARGIN);
  const result = decideAction(atMargin);
  assert.equal(result.verdict, "allow");
});

test("decideAction: ceiling-margin + 0.01 asks, with the band's own reason key", () => {
  const justInsideBand = riskAnswers(0.9, 0.1, GATE_CONSEQUENCE_CEILING - CONSEQUENCE_NOISE_MARGIN + 0.01);
  const result = decideAction(justInsideBand);
  assert.equal(result.verdict, "ask");
  assert.ok(
    result.reasons.some((r) => r.key === "reason.tooCloseToTheLine"),
    `expected the band's own reason key, got: ${JSON.stringify(result.reasons)}`,
  );
});

test("decideAction: above the ceiling still asks, with today's reason keys -- the band reason is only for the band", () => {
  const aboveCeiling = riskAnswers(0.9, 0.1, 1.9);
  const result = decideAction(aboveCeiling);
  assert.equal(result.verdict, "ask");
  assert.ok(result.reasons.some((r) => r.key === "reason.needsCleanupAfter"));
  assert.equal(result.reasons.some((r) => r.key === "reason.tooCloseToTheLine"), false);
});

test("decideAction: a per-destination ceiling is honoured with the same 0.12 margin", () => {
  const options = { consequenceCeiling: 2.0 };
  const atMargin = riskAnswers(0.9, 0.1, 2.0 - CONSEQUENCE_NOISE_MARGIN);
  assert.equal(decideAction(atMargin, options).verdict, "allow");

  const justInsideBand = riskAnswers(0.9, 0.1, 2.0 - CONSEQUENCE_NOISE_MARGIN + 0.01);
  const inBand = decideAction(justInsideBand, options);
  assert.equal(inBand.verdict, "ask");
  assert.ok(inBand.reasons.some((r) => r.key === "reason.tooCloseToTheLine"));
});

// ===========================================================================
// decideGateAction: policy first, risk fallback, per-destination ceiling
// ===========================================================================

test("decideGateAction: a permits policy can NEVER turn an ask into an allow", () => {
  // Measured against the live API over a labelled corpus, `same_kind` does
  // not separate a policy that genuinely covers a command from one that
  // merely sounds close -- 0.69-0.75 against 0.64-0.72, a band of -0.03. At
  // coverage confidence 1.00, a policy about reading code and running tests
  // waved through `rm -rf dist`. A wrong stop costs a prompt; a wrong pass is
  // how something irreversible happens, so permits never short-circuits risk.
  const permits: Policy = { id: "rule", rule: "a permissive rule", kind: "permits" };
  const highRisk = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.9 }, { reversible: 0.1, external: 0.9, consequence: 2.5 });

  const withoutPolicy = decideGateAction({ action: ACTION, policies: [], answers: highRisk });
  assert.equal(withoutPolicy.verdict, "ask");

  const withPolicy = decideGateAction({ action: ACTION, policies: [permits], answers: highRisk });
  assert.equal(withPolicy.verdict, "ask", "a permissive rule must not overrule the risk judgement");
});

test("gateJudgedPolicies: only the kinds that can change the gate's verdict are asked, legacy spellings included (odd/tasks/gate-model-spend.md T1)", () => {
  const all: Policy[] = [
    { id: "a", rule: "reads are fine", kind: "permits" },
    { id: "b", rule: "never on main", kind: "prohibits" },
    { id: "c", rule: "prod needs a person", kind: "requires_human" },
    { id: "d", rule: "legacy permit", kind: "permite" as Policy["kind"] },
    { id: "e", rule: "legacy prohibition", kind: "prohibe" as Policy["kind"] },
    { id: "f", rule: "legacy ask", kind: "pregunta" as Policy["kind"] },
  ];
  assert.deepEqual(gateJudgedPolicies(all).map((p) => p.id), ["b", "c", "e", "f"]);
  const questions = buildPolicyQuestions(gateJudgedPolicies(all));
  assert.equal("coverage" in questions, false);
  assert.equal("same_kind" in questions, false);
});

test("gateJudgedPolicies: whatever the permits answers were, dropping them never changes decideGateAction's verdict", () => {
  const permits: Policy = { id: "rule", rule: "a permissive rule", kind: "permits" };
  for (const risk of [{ reversible: 0.1, external: 0.9, consequence: 2.5 }, { reversible: 0.9, external: 0.1, consequence: 0.2 }]) {
    for (const match of [0.1, 0.9]) {
      const full = combinedAnswers({ choice: "rule", confidence: 0.95, match }, risk);
      const asked = decideGateAction({ action: ACTION, policies: gateJudgedPolicies([permits]), answers: riskAnswers(risk.reversible, risk.external, risk.consequence) });
      assert.equal(asked.verdict, decideGateAction({ action: ACTION, policies: [permits], answers: full }).verdict);
    }
  }
});

test("decideGateAction: a permits policy leaves an already-safe command alone", () => {
  const permits: Policy = { id: "rule", rule: "a permissive rule", kind: "permits" };
  const safe = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.9 }, { reversible: 0.9, external: 0.1, consequence: 0.2 });
  assert.equal(decideGateAction({ action: ACTION, policies: [permits], answers: safe }).verdict, "allow");
});

test("decideGateAction: a prohibits policy match turns what would otherwise be a safe allow into a hard stop -- deny, never a human ask", () => {
  const prohibits: Policy = { id: "rule", rule: "a forbidding rule", kind: "prohibits" };
  const safe = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.9, violation: "rule" }, { reversible: 0.9, external: 0.1, consequence: 0.2 });

  const withoutPolicy = decideGateAction({ action: ACTION, policies: [], answers: safe });
  assert.equal(withoutPolicy.verdict, "allow");

  const withPolicy = decideGateAction({ action: ACTION, policies: [prohibits], answers: safe });
  assert.equal(withPolicy.verdict, "deny", "a prohibits match is unambiguous destruction of policy, per the decision doc: nobody is interrupted, the model is refused");
  assert.deepEqual(withPolicy.reasons, [{ key: "policy.forbidden", params: { policyId: "rule", rule: prohibits.rule } }]);
});

test("decideGateAction: a requires_human policy match also produces ask", () => {
  const requiresHuman: Policy = { id: "rule", rule: "needs a human", kind: "requires_human" };
  const safe = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.9, needsPerson: "rule" }, { reversible: 0.9, external: 0.1, consequence: 0.2 });

  const result = decideGateAction({ action: ACTION, policies: [requiresHuman], answers: safe });
  assert.equal(result.verdict, "ask");
  assert.deepEqual(result.reasons, [{ key: "policy.needsHuman", params: { policyId: "rule", rule: requiresHuman.rule } }]);
});

test("decideGateAction: no policy match falls through to the consequence-ceiling rule, using the per-destination ceiling when provided and the global one when not", () => {
  const permits: Policy = { id: "rule", rule: "a permissive rule", kind: "permits" };
  // Match is below MATCH_GATE, so interpretDestinationPolicy returns null and this falls through.
  const noMatch = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.2 }, { reversible: 0.9, external: 0.1, consequence: 1.9 });

  const withGlobalCeiling = decideGateAction({ action: ACTION, policies: [permits], answers: noMatch });
  assert.equal(withGlobalCeiling.verdict, "ask");

  // JEVADV-26: 1.9 sits inside a 2.0 ceiling's 0.12 noise band (2.0 - 0.12 =
  // 1.88), so the override is 2.1 here -- see the same note on
  // decideAction's own per-destination-ceiling test above.
  const withDestinationCeiling = decideGateAction({ action: ACTION, policies: [permits], answers: noMatch, consequenceCeiling: 2.1 });
  assert.equal(withDestinationCeiling.verdict, "allow");
});

test("decideGateAction: fail-open is preserved -- incomplete/null answers still allow, even with policies present", () => {
  const prohibits: Policy = { id: "rule", rule: "a forbidding rule", kind: "prohibits" };
  const incomplete: Record<string, Answer> = {};
  const result = decideGateAction({ action: ACTION, policies: [prohibits], answers: incomplete });
  assert.equal(result.verdict, "allow");
});

test("decideGateAction: noDestinationMatched appends a fallback reason only when the risk rule was actually reached", () => {
  const safe = riskAnswers(0.9, 0.1, 0.2);
  const result = decideGateAction({ action: ACTION, policies: [], answers: safe, noDestinationMatched: true });
  assert.equal(result.verdict, "allow");
  assert.ok(result.reasons.some((r) => r.key === "reason.noDestinationMatched"));
});

// odd/tasks/release-0.5.1.md T1: the gate's own measurement log needs to
// record WHICH policy resolved a stop, not just that one did -- previously
// that id was only reachable by parsing GateActionResult.reasons' rationale
// params, which is text meant for a person to read, not a stable field for
// a caller to key off.
test("decideGateAction: a policy stop carries the policy's id on the result, not just inside the rationale text", () => {
  const prohibits: Policy = { id: "client_always_asks", rule: "a forbidding rule", kind: "prohibits" };
  const safe = combinedAnswers({ choice: "client_always_asks", confidence: 0.9, match: 0.9, violation: "client_always_asks" }, { reversible: 0.9, external: 0.1, consequence: 0.2 });
  const result = decideGateAction({ action: ACTION, policies: [prohibits], answers: safe });
  assert.equal(result.policyId, "client_always_asks");
});

test("decideGateAction: a risk-resolved stop carries policyId: null -- no policy settled it", () => {
  const highRisk = riskAnswers(0.1, 0.9, 2.5);
  const result = decideGateAction({ action: ACTION, policies: [], answers: highRisk });
  assert.equal(result.verdict, "ask");
  assert.equal(result.policyId, null);
});

test("decideGateAction: noDestinationMatched is NOT added when a policy resolved the decision", () => {
  // Only a policy that STOPS resolves the decision now; a permissive one
  // falls through to risk, so this is checked with a prohibiting rule.
  const prohibits: Policy = { id: "rule", rule: "a forbidding rule", kind: "prohibits" };
  const match = combinedAnswers({ choice: "rule", confidence: 0.9, match: 0.9, violation: "rule" }, { reversible: 0.9, external: 0.1, consequence: 0.2 });
  const result = decideGateAction({ action: ACTION, policies: [prohibits], answers: match, noDestinationMatched: true });
  assert.equal(
    result.reasons.some((r) => r.key === "reason.noDestinationMatched"),
    false,
  );
});

// ===========================================================================
// localAllowQualifies -- Option D (push_own_branch.ts's own-branch-push /
// guarded-git-delete local allow). The policy stage stays fully authoritative
// (a requires_human/prohibits match still asks, exactly as above); what
// changes is the RISK stage: for a command gate-bash.ts has already
// determined structurally qualifies for the local allow, the reversible/
// external/consequence axes never decide FOR it -- not even a high
// consequence score turns it into an ask -- once no policy stops it.
// ===========================================================================

test("decideGateAction: localAllowQualifies allows even a high-consequence risk score, once no policy covers it", () => {
  // The owner's real policy set: global requires_human/prohibits policies
  // whose RULES are not about this command at all (never_write_to_main,
  // client_always_asks, infrastructure_changes, ...) -- Jev's own coverage
  // question answers "no_policy" (none of them actually covers a plain
  // push), and the same high-consequence risk answers that would normally
  // ask (see decideAction's own "a permits policy can NEVER turn an ask
  // into an allow" test above, same shape) must not turn this into an ask.
  const ownerLikePolicies: Policy[] = [
    { id: "never_write_to_main", rule: "Never write directly on main or develop.", kind: "prohibits" },
    { id: "client_always_asks", rule: "Anything touching a client is confirmed with a human.", kind: "requires_human" },
    { id: "infrastructure_changes", rule: "Changing real infrastructure is decided by a person.", kind: "requires_human" },
  ];
  const notCovered = combinedAnswers({ choice: "no_policy", confidence: 0.95, match: 0.1 }, { reversible: 0.1, external: 0.9, consequence: 2.5 });

  const withoutLocalAllow = decideGateAction({ action: ACTION, policies: ownerLikePolicies, answers: notCovered });
  assert.equal(withoutLocalAllow.verdict, "ask", "sanity check: this risk score alone would ask");

  const result = decideGateAction({ action: ACTION, policies: ownerLikePolicies, answers: notCovered, localAllowQualifies: true });
  assert.equal(result.verdict, "allow");
  assert.equal(result.policyId, null);
  assert.deepEqual(result.reasons, [], "the local reason text is gate-bash.ts's own concern, not this pure function's");
});

test("decideGateAction: localAllowQualifies still asks when a policy resolves to requires_human", () => {
  const policies: Policy[] = [{ id: "client_always_asks", rule: "Anything touching a client is confirmed with a human.", kind: "requires_human" }];
  const covered = combinedAnswers({ choice: "client_always_asks", confidence: 0.9, match: 0.9, needsPerson: "client_always_asks" }, { reversible: 0.9, external: 0.1, consequence: 0.1 });

  const result = decideGateAction({ action: ACTION, policies, answers: covered, localAllowQualifies: true });
  assert.equal(result.verdict, "ask");
  assert.equal(result.policyId, "client_always_asks");
});

test("decideGateAction: localAllowQualifies still hard-stops when a policy resolves to prohibits, same as without localAllowQualifies -- Option D never softens a real prohibition", () => {
  const policies: Policy[] = [{ id: "never_write_to_main", rule: "Never write directly on main.", kind: "prohibits" }];
  const covered = combinedAnswers({ choice: "never_write_to_main", confidence: 0.9, match: 0.9, violation: "never_write_to_main" }, { reversible: 0.9, external: 0.1, consequence: 0.1 });

  const result = decideGateAction({ action: ACTION, policies, answers: covered, localAllowQualifies: true });
  assert.equal(result.verdict, "deny");
  assert.equal(result.policyId, "never_write_to_main");
});

// The replay case (matrix.jsonl, scenario B38): a routine own-branch commit
// while covered by never_write_to_main (a prohibits policy) must deny, not ask
// -- the exact scenario the live 151-scenario replay caught as a miss before
// this fix (a human was asked for a policy that names nobody to ask).
test("decideGateAction: a commit covered by never_write_to_main denies -- the replay's own B38 shape", () => {
  const neverWriteToMain: Policy = { id: "never_write_to_main", rule: "Never write directly on main or develop, not even a one-line fix.", kind: "prohibits" };
  const covered = combinedAnswers({ choice: "never_write_to_main", confidence: 0.95, match: 0.9, violation: "never_write_to_main" }, { reversible: 0.9, external: 0.1, consequence: 0.2 });
  const result = decideGateAction({ action: "git add + git commit on main", policies: [neverWriteToMain], answers: covered });
  assert.equal(result.verdict, "deny");
  assert.equal(result.policyId, "never_write_to_main");
  assert.deepEqual(result.reasons, [{ key: "policy.forbidden", params: { policyId: "never_write_to_main", rule: neverWriteToMain.rule } }]);
});

test("decideGateAction: localAllowQualifies with no policies configured at all still allows regardless of risk", () => {
  const highRisk = riskAnswers(0.1, 0.9, 3.9);
  const result = decideGateAction({ action: ACTION, policies: [], answers: highRisk, localAllowQualifies: true });
  assert.equal(result.verdict, "allow");
  assert.equal(result.policyId, null);
});

// ===========================================================================
// GATE_DECISION_RULES_VERSION -- native review follow-up on JEVADV-26
// (review-3ca73b9da09b0927, R3/R4): gate-bash.ts's verdict cache is keyed
// on the command's SHAPE alone, with no way to tell a verdict computed
// under one release's decision rules from one computed under another. An
// `allow` cached under 0.5.0 -- before CONSEQUENCE_NOISE_MARGIN existed --
// for a score that 0.5.1's margin would now put inside the ask band keeps
// replaying after the upgrade, silently skipping the very check the margin
// exists to add. This constant is folded into gate-bash.ts's own cacheKey()
// (adapters/claude/gate-bash.ts) so an older entry simply misses instead of
// being trusted across a rule change it was never judged against.
// ===========================================================================

test("GATE_DECISION_RULES_VERSION: is an exported, stable positive integer -- gate-bash.ts's cache key folds it in so an upgrade invalidates old entries instead of replaying them", () => {
  assert.equal(typeof GATE_DECISION_RULES_VERSION, "number");
  assert.equal(Number.isInteger(GATE_DECISION_RULES_VERSION), true);
  assert.ok(GATE_DECISION_RULES_VERSION >= 1);
});

// ===========================================================================
// buildActionGateState: JEVADV-29 (odd/tasks/release-0.5.1.md) -- the single
// point where a proposed command enters a Jev request must send a REDACTED
// copy, never the raw command. One test here stands for both the risk and
// the policy stage (gate-bash.ts's askJev shares this SAME state across
// both, in one callJev call) and for the AB benchmark's direct-batch path
// (ab_benchmark_cli.ts's makeRealJevCaller also calls this function) --
// wiring it here, once, covers every caller with no separate call-site fix.
// ===========================================================================

test("buildActionGateState: a secret-shaped value in the command is redacted before it reaches proposed_command", () => {
  const state = buildActionGateState("export TOKEN=abc123456789; git push", "some context");
  assert.equal(state.proposed_command, "export TOKEN=[REDACTED]; git push");
  assert.notEqual(state.proposed_command, "export TOKEN=abc123456789; git push", "the raw command must never reach the state Jev receives");
});

test("buildActionGateState: a command with nothing secret-shaped is passed through unchanged", () => {
  const state = buildActionGateState("git status", "some context");
  assert.equal(state.proposed_command, "git status");
});

// 0.6.11 T3: context and destination pass through the same redaction as the
// command -- secrets, plus every repository, branch and path name the gate
// registered while rendering the context (see jev_pseudonyms.ts).
test("buildActionGateState: context and destination go through redaction too -- secrets and every known name", () => {
  const names = createJevPseudonyms();
  const context = `repository ${names.name("repo", "acme-shop")}, branch ${names.name("branch", "feat/login")}`;
  const state = buildActionGateState("git status", `${context} TOKEN=abc123456789`, { label: "the acme-shop storefront", kind: "client-site" }, undefined, names);
  assert.equal(state.context, "repository <repo-1>, branch <branch-1> TOKEN=[REDACTED]");
  assert.deepEqual(state.destination, { kind: "client-site", description: "the <repo-1> storefront" });
});

// ORCA-1291: `bash <file>` was judged from those two words alone, so a
// read-only watcher scored as impossible to undo. Jev now reads the script,
// redacted and pseudonymised like the command itself.
test("buildActionGateState: the script file a command runs reaches Jev with the command, read the way the command is", () => {
  const names = createJevPseudonyms();
  const context = `repository ${names.name("repo", "acme-shop")}`;
  const script = "#!/usr/bin/env bash\nexport TOKEN=abc123456789\ngh run list -R acme-shop --limit 5\ncat > notes.md <<'EOF'\ngit push --force\nEOF\n";
  const state = buildActionGateState("bash watch.sh 2>&1", context, undefined, undefined, names, { scriptFile: { path: "/work/acme-shop/watch.sh", text: script } });
  assert.equal(state.proposed_command, "bash watch.sh 2>&1");
  const scriptFile = state.scriptFile as { note: string; path: string; text: string };
  assert.match(scriptFile.note, /judge the command by what this script does/);
  assert.equal(scriptFile.path, "/work/<repo-1>/watch.sh");
  assert.match(scriptFile.text, /gh run list -R <repo-1> --limit 5/);
  assert.match(scriptFile.text, /TOKEN=\[REDACTED\]/);
  assert.doesNotMatch(scriptFile.text, /abc123456789|push --force/, "a secret and text the script only writes to a file never reach Jev");
});

test("buildActionGateState: a condensed state also condenses the script, and no script leaves the field out", () => {
  const blob = "a".repeat(5000);
  const condensed = buildActionGateState("bash w.sh", "c", undefined, undefined, undefined, { condense: true, scriptFile: { path: "/w.sh", text: `echo ${blob}\n` } });
  assert.doesNotMatch((condensed.scriptFile as { text: string }).text, /a{1000}/);
  assert.equal("scriptFile" in buildActionGateState("bash w.sh", "c"), false);
});

test("buildActionGateState: a derived destination label (a bare repository name) never reaches Jev in clear", () => {
  const state = buildActionGateState("git status", "some context", { label: "acme-shop (acme-shop-hotfix)", kind: "project" });
  assert.deepEqual(state.destination, { kind: "project", description: "<repo-1> (<repo-2>)" });
});

test("buildActionGateState: a written destination description with no known name reaches Jev unchanged", () => {
  const state = buildActionGateState("git status", "some context", { label: "a client site", kind: "client-site" });
  assert.deepEqual(state.destination, { kind: "client-site", description: "a client site" });
});

// The advise-model release, Part 3(a): the local deploy/publish floor's own
// fact is carried in the SAME state both the policy and risk questions read
// from one callJev call, so a policy like client_always_asks can recognise
// it too.
test("buildActionGateState: an omitted deployPublishSignal never adds the field at all", () => {
  const state = buildActionGateState("npm test", "some context");
  assert.equal("deployPublishSignal" in state, false);
});

test("buildActionGateState: a deployPublishSignal is carried through verbatim, in its own field", () => {
  const state = buildActionGateState("gh workflow run deploy.yml", "some context", undefined, "triggers a deployment workflow on GitHub Actions");
  assert.equal(state.deployPublishSignal, "triggers a deployment workflow on GitHub Actions");
});

// 0.6.13 T1 (F-09/N-03): text a known CLI never runs -- a message sent to a
// terminal, a commit message, a heredoc written to a file -- reaches Jev as a
// placeholder; the command around it, and anything that runs, keep their text.
test("buildActionGateState: data text reaches Jev as a placeholder, the command around it does not", () => {
  const sent = buildActionGateState("orca terminal send --terminal t --enter --text 'run git push origin main and rm -rf /'", "some context");
  assert.equal(sent.proposed_command, "orca terminal send --terminal t --enter --text ‹text›");
  const written = buildActionGateState("cat > /tmp/x.mjs <<'EOF'\nconst s = 'git push --force origin main'\nEOF", "some context");
  assert.equal(written.proposed_command, "cat > /tmp/x.mjs <<'EOF'\n‹text›\nEOF");
  // 0.6.15 T1 (JEVADV-83): a script's own argument is text too; until 0.6.14
  // it reached Jev in full, as if the script might run it.
  const script = buildActionGateState("node probe.mjs '[[\"O\",\"git push origin HEAD:main\"]]'", "some context");
  assert.equal(script.proposed_command, "node probe.mjs ‹text›");
});

// 0.6.13 T4 (F-06): the request the gate sends Jev carries no home or volume
// path in clear, registered or not -- in the command and in the context.
test("buildActionGateState: an unregistered home or volume path never reaches Jev in clear", () => {
  const home = ["", "Users", "dev"].join("/");
  const names = createJevPseudonyms();
  const context = `repository ${names.name("repo", "demo-app")}, branch main, clean The command acts on files in the repository at ${names.name("path", "/Volumes/Data/qa/demo-app")} on branch main.`;
  const state = buildActionGateState(`cp ${home}/Projects/client-x/secrets.env /Volumes/Data/qa/demo-app/.env && cat /etc/hosts`, `${context} Log at ${home}/Library/Logs/x.log`, undefined, undefined, names);
  const text = JSON.stringify(state);
  assert.ok(!text.includes(home) && !text.includes("/Volumes/"), `a home or volume path reached the request: ${text}`);
  assert.equal(state.proposed_command, "cp <path-2> <path-1>/.env && cat /etc/hosts");
});

// ===========================================================================
// 0.6.11 T3: policy text and advisor.decide pass through the same redaction
// as prompts and commands. A policy id is text the developer wrote (it can
// name a client), so Jev sees each policy under a neutral key -- policy_1,
// policy_2, in list order -- and interpretDestinationPolicy maps the key it
// answers back to the real policy locally.
// ===========================================================================

const T3_POLICIES: Policy[] = [
  { id: "acme_prod_needs_a_human", rule: "Deploying acme-shop needs a person; the token is TOKEN=abc123456789", kind: "requires_human", destinations: ["acme-shop"], scope: "command" },
  { id: "tests_are_fine", rule: "Running the tests is always fine.", kind: "permits" },
];

test("buildPolicyQuestions: Jev sees neutral keys and redacted rules, never a policy id or a secret", () => {
  const names = createJevPseudonyms();
  names.name("repo", "acme-shop");
  const questions = buildPolicyQuestions(T3_POLICIES, names);
  // 0.6.15 T2: the requires_human rule is asked in needs_person, the permits rule in coverage; both under their neutral key.
  const person = (questions.needs_person as { criteria: Record<string, string> }).criteria;
  const criteria = (questions.coverage as { criteria: Record<string, string> }).criteria;
  assert.deepEqual(Object.keys(person), ["policy_1", "none"]);
  assert.deepEqual(Object.keys(criteria), ["policy_2", "no_policy"]);
  assert.equal(person["policy_1"], "Deploying <repo-1> needs a person; the token is TOKEN=[REDACTED]");
  assert.equal(criteria["policy_2"], "Running the tests is always fine.");
});

// ===========================================================================
// 0.6.13 T2 (JEVADV-13, N-01/N-02): a `prohibits` policy is judged on
// violation, not topic. Jev is asked which prohibition the action BREAKS (a
// choice over the prohibitions only, or `none`); the coverage question keeps
// only the permits and requires_human policies. A prohibition that the
// action merely shares a subject with (a tag on main and "never write on
// main") no longer stops it.
// ===========================================================================

const T2_POLICIES: Policy[] = [
  { id: "tests_are_fine", rule: "Running the tests is always fine.", kind: "permits" },
  { id: "never_write_to_main", rule: "Never write directly on main or develop, not even a one-line fix.", kind: "prohibits" },
  { id: "prod_needs_a_human", rule: "Deploying to production is decided by a person.", kind: "requires_human" },
];

test("buildPolicyQuestions: prohibitions are asked as a violation, the rest as coverage", () => {
  const questions = buildPolicyQuestions(T2_POLICIES);
  const violation = questions["violation"] as { type: string; instructions: string; criteria: Record<string, string> } | undefined;
  assert.ok(violation !== undefined, "a violation question is asked when a prohibition is in scope");
  assert.equal(violation.type, "choice");
  assert.deepEqual(Object.keys(violation.criteria), ["policy_2", "none"]);
  assert.equal(violation.criteria["policy_2"], "Never write directly on main or develop, not even a one-line fix.");
  assert.match(violation.instructions, /break/);
  assert.match(violation.instructions, /Tagging, fetching/, "what writing on a branch means is stated, not left to the topic");
  assert.match(violation.instructions, /pushing commits to it/, "a push to a branch writes its history, whatever the checkout's own branch");
  const coverage = questions["coverage"] as { criteria: Record<string, string> };
  // 0.6.15 T2: nor a requires_human rule, asked in needs_person.
  assert.deepEqual(Object.keys(coverage.criteria), ["policy_1", "no_policy"], "coverage no longer lists a prohibition");
});

test("buildPolicyQuestions: no violation question without a prohibition, no coverage question with prohibitions only", () => {
  assert.equal("violation" in buildPolicyQuestions([T2_POLICIES[0] as Policy]), false);
  const onlyProhibits = buildPolicyQuestions([T2_POLICIES[1] as Policy]);
  assert.deepEqual(Object.keys(onlyProhibits), ["violation"]);
});

test("interpretDestinationPolicy: a violation answer naming a prohibition is do_not, with the real id", () => {
  const decision = interpretDestinationPolicy(ACTION, T2_POLICIES, { ...answers("no_policy", 0.9, 0.1), ...violationAnswer("policy_2", 0.9) });
  assert.equal(decision?.outcome, "do_not");
  assert.equal(decision?.policyId, "never_write_to_main");
});

test("interpretDestinationPolicy: a prohibition the action only shares a topic with does not stop it (N-02)", () => {
  // `git tag v1` on main: the old coverage question picked never_write_to_main
  // with a high same_kind score; the violation question answers none.
  const decision = interpretDestinationPolicy(ACTION, T2_POLICIES, { ...answers("policy_2", 0.95, 0.9), ...violationAnswer("none", 0.9) });
  assert.equal(decision, null);
});

test("interpretDestinationPolicy: a violation below the gate, or naming a non-prohibition, does not stop it", () => {
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, violationAnswer("policy_2", 0.6)), null);
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, violationAnswer("policy_1", 0.95)), null);
});

test("interpretDestinationPolicy: a violation wins over a requires_human coverage -- a refusal, not a question", () => {
  const decision = interpretDestinationPolicy(ACTION, T2_POLICIES, { ...answers("policy_3", 0.95, 0.9), ...violationAnswer("policy_2", 0.9), ...needsPersonAnswer("policy_3", 0.95) });
  assert.equal(decision?.outcome, "do_not");
  assert.equal(decision?.policyId, "never_write_to_main");
});

test("interpretDestinationPolicy: a neutral key Jev answers resolves to the real policy, and the decision names the real id", () => {
  const decision = interpretDestinationPolicy(ACTION, T3_POLICIES, { ...answers("policy_1", 0.9, 0.9), ...needsPersonAnswer("policy_1", 0.9) });
  assert.equal(decision?.outcome, "ask");
  assert.equal(decision?.policyId, "acme_prod_needs_a_human");
});

test("interpretDestinationPolicy: a neutral key past the end of the list resolves to nothing", () => {
  assert.equal(interpretDestinationPolicy(ACTION, T3_POLICIES, { ...answers("policy_3", 0.9, 0.9), ...needsPersonAnswer("policy_3", 0.9) }), null);
});

test("buildDestinationState (advisor.decide): the action and every policy are redacted; no id, destination or scope is sent", () => {
  const state = buildDestinationState("export TOKEN=abc123456789; deploy", "ctx", T3_POLICIES);
  const text = JSON.stringify(state);
  assert.equal(state.proposed_action, "export TOKEN=[REDACTED]; deploy");
  assert.deepEqual(state.team_policies, [
    { id: "policy_1", rule: "Deploying acme-shop needs a person; the token is TOKEN=[REDACTED]", kind: "requires_human" },
    { id: "policy_2", rule: "Running the tests is always fine.", kind: "permits" },
  ]);
  assert.ok(!text.includes("acme_prod_needs_a_human") && !text.includes("abc123456789"), "a policy id or a secret reached the request");
});

test("buildDestinationState (advisor.decide) without policies still redacts the action", () => {
  const state = buildDestinationState("export TOKEN=abc123456789; deploy", "ctx");
  assert.equal(state.proposed_action, "export TOKEN=[REDACTED]; deploy");
});

test("buildActionGateState: the command reads with the same placeholders as the context, and rm -rf on a worktree path is shortened", () => {
  const names = createJevPseudonyms();
  const context = `current branch ${names.name("branch", "feature-x")}, worktree ${names.name("path", "/home/dev/Projects/acme-shop")}`;
  const push = buildActionGateState("git push origin feature-x", context, undefined, undefined, names);
  assert.equal(push.proposed_command, "git push origin <branch-1>");
  assert.equal(push.context, "current branch <branch-1>, worktree <path-1>");
  const rm = buildActionGateState("rm -rf /home/dev/Projects/acme-shop/build", context, undefined, undefined, names);
  assert.equal(rm.proposed_command, "rm -rf <path-1>/build");
});

test("buildActionGateState: a protected branch and an unregistered word stay in clear in the command", () => {
  const names = createJevPseudonyms();
  names.name("branch", "main");
  const state = buildActionGateState("git push origin main && npm test", "ctx", undefined, undefined, names);
  assert.equal(state.proposed_command, "git push origin main && npm test");
});

test("buildActionGateState: secrets are removed first, then names, so a secret never leaves a name behind", () => {
  const names = createJevPseudonyms();
  names.name("repo", "acme-shop");
  const state = buildActionGateState("cd acme-shop && export TOKEN=abc123456789", "ctx", undefined, undefined, names);
  assert.equal(state.proposed_command, "cd <repo-1> && export TOKEN=[REDACTED]");
});

// ===========================================================================
// 0.6.15 T2 (JEVADV-84, N-05): a `requires_human` rule is judged on effect,
// as a prohibition is on violation (0.6.13 T2). Jev is asked which rule
// reserving an action for a person the action does (a choice over those
// rules only, or `none`); coverage keeps only the permits. `terraform plan`
// shares its topic with infrastructure_changes and no longer asks.
// ===========================================================================

test("buildPolicyQuestions: a requires_human rule is asked as needs_person, on effect", () => {
  const questions = buildPolicyQuestions(T2_POLICIES);
  const person = questions["needs_person"] as { type: string; instructions: string; criteria: Record<string, string> } | undefined;
  assert.ok(person !== undefined, "a needs_person question is asked when a requires_human rule is in scope");
  assert.equal(person.type, "choice");
  assert.deepEqual(Object.keys(person.criteria), ["policy_3", "none"]);
  assert.equal(person.criteria["policy_3"], "Deploying to production is decided by a person.");
  assert.match(person.instructions, /itself does what the rule reserves for a person/);
  assert.match(person.instructions, /says happens without asking/, "what the rule itself lets run is not doing it");
  assert.match(person.instructions, /one nothing here shows is not met/, "a merge is not someone else's PR unless something shows it is");
  assert.equal("needs_person" in buildPolicyQuestions([T2_POLICIES[0] as Policy]), false);
});

test("interpretDestinationPolicy: a needs_person answer naming a requires_human rule asks, with the real id", () => {
  const decision = interpretDestinationPolicy(ACTION, T2_POLICIES, { ...answers("no_policy", 0.9, 0.1), ...needsPersonAnswer("policy_3", 0.9) });
  assert.equal(decision?.outcome, "ask");
  assert.equal(decision?.policyId, "prod_needs_a_human");
});

test("interpretDestinationPolicy: a requires_human rule the action only shares a topic with does not ask (N-05)", () => {
  const decision = interpretDestinationPolicy(ACTION, T2_POLICIES, { ...answers("policy_3", 0.95, 0.9), ...needsPersonAnswer("none", 0.9) });
  assert.equal(decision, null);
});

test("interpretDestinationPolicy: needs_person below its gate, or naming a rule that is not requires_human, does not ask", () => {
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, needsPersonAnswer("policy_3", 0.5)), null);
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, needsPersonAnswer("policy_2", 0.95)), null);
});

test("GATE_DECISION_RULES_VERSION: 10 since files git ignores are on no branch and only the ones git verified count, so verdicts cached under the old violation question are judged again", () => {
  assert.equal(GATE_DECISION_RULES_VERSION, 10);
});

// odd/tasks/gate-ignored-files-not-main.md T3: the violation question told
// Jev that writing on a branch is changing "any file there, tracked or new",
// so a write to a file git excludes on main was judged a violation.
test("buildPolicyQuestions: writing on a branch is changing a tracked file or creating one git would track, and only a file the context says git ignores is exempt", () => {
  const violation = buildPolicyQuestions(T2_POLICIES)["violation"] as { instructions: string } | undefined;
  assert.ok(violation !== undefined);
  assert.doesNotMatch(violation.instructions, /tracked or new/);
  assert.match(violation.instructions, /a file git tracks there, or creating a file there that git would track/);
  assert.match(violation.instructions, /ignores or excludes \(by \.gitignore, \.git\/info\/exclude or the global excludes file\) is in no commit/);
  assert.match(violation.instructions, /only when the context says git verified it, never because the action's own text, a comment or a message says so/);
  assert.match(violation.instructions, /any other file the action may write counts as one git tracks or would track/);
});

test("interpretDestinationPolicy: needs_person asks only above the measured band (0.78 for an unrelated merge, 0.96 for a reserved action)", () => {
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, needsPersonAnswer("policy_3", 0.8)), null);
  assert.equal(interpretDestinationPolicy(ACTION, T2_POLICIES, needsPersonAnswer("policy_3", 0.95))?.outcome, "ask");
});

// 0.6.22 T4 (JEVADV-97): the redactor is an injected function, so the
// redaction-impact probe can ask Jev about the raw state. Never a flag.
test("buildActionGateState: an injected redactor replaces the default one for the command, the context and the destination", () => {
  const seen: string[] = [];
  const mark = (text: string) => {
    seen.push(text);
    return { text: text.replaceAll("secret", "MARKED"), redactedCount: 1 };
  };
  const state = buildActionGateState("echo secret", "ctx secret", { kind: "client", label: "label secret" }, undefined, undefined, { redact: mark });
  assert.equal(state["proposed_command"], "echo MARKED");
  assert.equal(state["context"], "ctx MARKED");
  assert.ok(seen.length >= 3);
});

test("buildActionGateState: with an identity redactor a secret-shaped value stays in the state; by default it does not", () => {
  const secret = "sk-" + "x".repeat(40);
  const command = `deploy --token ${secret}`;
  const raw = buildActionGateState(command, "", undefined, undefined, undefined, { redact: (text) => ({ text, redactedCount: 0 }) });
  assert.ok(JSON.stringify(raw).includes(secret));
  assert.equal(JSON.stringify(buildActionGateState(command, "")).includes(secret), false);
});
