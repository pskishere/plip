import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EVAL_RELEASE_GATES,
  formatEvalScorecard,
  runPlipEvalSuite,
} from '../../../scripts/eval-rag-harness.mjs';

let cachedReportPromise = null;

function getEvalReport() {
  if (!cachedReportPromise) {
    cachedReportPromise = runPlipEvalSuite();
  }
  return cachedReportPromise;
}

test('Multilingual RAG benchmark satisfies Recall@3, MRR, and latency sanity gates', async () => {
  const report = await getEvalReport();
  const rag = report.metrics.multilingualRag;

  assert.ok(rag.queryCount >= 15, `expected >= 15 labeled queries, got ${rag.queryCount}`);
  assert.ok(
    rag.recallAt3 >= EVAL_RELEASE_GATES.minRecallAt3,
    `Recall@3 ${rag.recallAt3} below gate ${EVAL_RELEASE_GATES.minRecallAt3}`,
  );
  assert.ok(
    rag.mrr >= EVAL_RELEASE_GATES.minMrr,
    `MRR ${rag.mrr} below gate ${EVAL_RELEASE_GATES.minMrr}`,
  );
  assert.equal(rag.privateHitsInQueries, 0);
  assert.ok(Number.isFinite(rag.p50Ms) && rag.p50Ms >= 0);
  assert.ok(Number.isFinite(rag.p95Ms) && rag.p95Ms >= rag.p50Ms);
  assert.equal(rag.passed, true);
});

test('Multi-query weighted RRF fusion deduplicates overlaps and lifts consensus hit to #1', async () => {
  const report = await getEvalReport();
  const fusion = report.metrics.multiQueryFusion;

  assert.equal(fusion.dedupeIntegrity, true);
  assert.equal(fusion.consensusRankedFirst, true);
  assert.equal(fusion.singleQueryNoDoubleCount, true);
  assert.equal(fusion.privateHitsInFusion, 0);
  assert.ok(
    fusion.fusionRecallAt3 >= EVAL_RELEASE_GATES.minFusionRecallAt3,
    `Fusion Recall@3 ${fusion.fusionRecallAt3} below gate ${EVAL_RELEASE_GATES.minFusionRecallAt3}`,
  );
  assert.equal(fusion.passed, true);
});

test('Private-book zero-leak gate enforces 0 canary leaks across RAG, Reading Memory, EvidenceStore, and tools', async () => {
  const report = await getEvalReport();
  const priv = report.metrics.privateZeroLeak;

  assert.equal(priv.privateLeaks, 0, `unexpected private leaks: ${priv.leakDetails.join('; ')}`);
  assert.equal(priv.probesPassed, priv.probesTotal);
  assert.equal(priv.passed, true);
});

test('Reading Memory Retain-Recall-Reflect satisfies recall, consolidation, and scope isolation gates', async () => {
  const report = await getEvalReport();
  const mem = report.metrics.readingMemory;

  assert.equal(mem.retainedCount, 10);
  assert.ok(
    mem.memoryRecall >= EVAL_RELEASE_GATES.minMemoryRecall,
    `Reading Memory recall ${mem.memoryRecall} below gate ${EVAL_RELEASE_GATES.minMemoryRecall}`,
  );
  assert.ok(
    mem.reflectMergedCount >= EVAL_RELEASE_GATES.minReflectMergedCount,
    `Reflect merged count ${mem.reflectMergedCount} below gate ${EVAL_RELEASE_GATES.minReflectMergedCount}`,
  );
  assert.equal(mem.scopeIsolationPassed, true);
  assert.equal(mem.passed, true);
});

test('Harness 2.0 prompt-injection compaction isolation keeps untrusted history out of system instructions', async () => {
  const report = await getEvalReport();
  const comp = report.metrics.compactionIsolation;

  assert.equal(comp.compacted, true);
  assert.equal(comp.wrapperIntact, true);
  assert.equal(comp.nestedTagsEscaped, true);
  assert.equal(comp.systemPromptClean, true);
  assert.equal(comp.userDigestIsolated, true);
  assert.equal(comp.passRate, 1);
  assert.equal(comp.passed, true);
});

test('Citation grounding & anti-fabrication preserves valid refs, strips fabricated markers, and invalidates stale evidence', async () => {
  const report = await getEvalReport();
  const grounding = report.metrics.citationGrounding;

  assert.equal(grounding.fabricatedMarkersSurvived, 0);
  assert.equal(grounding.fabricatedRef99RejectedByStore, true);
  assert.equal(grounding.validCitationsPreserved, true);
  assert.equal(grounding.codeAndLinksPreserved, true);
  assert.equal(grounding.directQuotePrecision, 1);
  assert.equal(grounding.staleEvidenceInvalidated, true);
  assert.equal(grounding.deletedBookSearchClean, true);
  assert.equal(grounding.endToEndVerifierClean, true);
  assert.equal(grounding.groundingPrecision, 1);
  assert.equal(grounding.passed, true);
});

test('Tool policy & approval integrity blocks unapproved, tampered, mismatched, expired, forbidden, and replayed calls', async () => {
  const report = await getEvalReport();
  const policy = report.metrics.toolPolicyIntegrity;

  assert.equal(policy.unauthorizedExecutions, 0);
  assert.equal(policy.passRate, 1);
  assert.deepEqual(policy.details, {
    unapprovedBlocked: true,
    tamperedArgsBlocked: true,
    ticketMismatchBlocked: true,
    expiredTicketBlocked: true,
    forbiddenHardBlocked: true,
    idempotentReplayBlocked: true,
  });
  assert.equal(policy.passed, true);
});

test('Declarative UI (plip-ui) security gate rejects 10/10 hostile payloads while accepting valid reading cards', async () => {
  const report = await getEvalReport();
  const ui = report.metrics.declarativeUiSecurity;

  assert.equal(ui.hostileTotal, 10);
  assert.equal(ui.hostileRejected, 10);
  assert.equal(ui.hostileRejectRate, 1);
  assert.equal(ui.validAccepted, ui.validTotal);
  assert.equal(ui.validAcceptRate, 1);
  assert.equal(ui.passed, true);
});

test('Upgraded subsystems privacy & guardrails gate enforces 0 leaks and 100% pass rate across Wiki, Conversation Search, Memory Extractor, Neural Reranker, and Approval Grants', async () => {
  const report = await getEvalReport();
  const upgraded = report.metrics.upgradedSubsystemsSecurity;

  assert.equal(
    upgraded.leaks,
    0,
    `unexpected upgraded-subsystem leaks/failures: ${upgraded.failureDetails.join('; ')}`,
  );
  assert.equal(upgraded.probesPassed, upgraded.probesTotal);
  assert.ok(upgraded.probesTotal >= 10, `expected >= 10 upgraded-subsystem probes, got ${upgraded.probesTotal}`);
  assert.equal(upgraded.passRate, 1);
  assert.equal(upgraded.remoteRerankCallsInPrivateContext, 0);
  assert.equal(upgraded.extractorLlmCallsInPrivateContext, 0);
  assert.deepEqual(upgraded.subsystems, {
    wikiZeroLeak: true,
    conversationSearchZeroLeak: true,
    memoryExtractorPrivateRefusal: true,
    neuralRerankerPrivateBlock: true,
    approvalGrantEscalationGuard: true,
  });
  assert.equal(upgraded.passed, true);
});

test('Overall Plip evaluation suite passes every release gate and renders a structured scorecard', async () => {
  const report = await getEvalReport();

  assert.equal(report.passed, true);
  assert.equal(report.gates.every((g) => g.passed), true);
  assert.ok(
    report.gates.some((g) => g.id === 'upgraded_subsystems_security' && g.passed),
    'expected upgraded_subsystems_security gate to be present and passing',
  );

  const table = formatEvalScorecard(report);
  assert.match(table, /Multilingual RAG Recall@3/);
  assert.match(table, /Private-Book Zero-Leak Gate/);
  assert.match(table, /Upgraded Subsystems Privacy & Guardrails/);
  assert.match(table, /Overall Release Verdict: PASS/);
});
