/** Local, opt-in and ephemeral. No URL, title, request header or media body is accepted. */
const NAMES = [
  'agent.stateReceived',
  'agent.stateStored',
  'agent.stateReused',
  'agent.stateBroadcast',
  'agent.stateEquivalentStored',
  'agent.stateChangedStored',
  'agent.stateUnclassifiedStored',
  'agent.assetsChangedStored',
  'agent.mediaChangedStored',
  'agent.otherChangedStored',
  'agent.stateGroupUnclassifiedStored',
  'agent.scanRecoveryProjectionEquivalent',
  'agent.scanRecoveryProjectionChanged',
  'agent.historyManifestCompletionProbe',
  'agent.historyManifestPendingAtCompletion',
  'agent.historyManifestTopReadmitted',
  'agent.historyManifestDockMatched',
  'agent.historyManifestDockScanCommitted',
  'agent.historyManifestCompletionScanCommitted',
  'agent.historyManifestCompletionCommitMatched',
  'agent.historyManifestPreLoadingMainCurrent',
  'agent.historyManifestPreLoadingMainChanged',
  'agent.historyManifestPreLoadingMainUnavailable',
  'agent.historyManifestPreflightMainCurrent',
  'agent.historyManifestPreflightMainChanged',
  'agent.historyManifestPreflightFramesCurrent',
  'agent.historyManifestPreflightFramesChanged',
  'agent.historyManifestPreflightFrameSlotsUnavailable',
  'agent.historyManifestPreflightFrameSlotsCurrent',
  'agent.historyManifestPreflightFrameSlotsRejected',
  'agent.historyManifestPreflightFrameOwnersUnavailable',
  'agent.historyManifestPreflightFrameOwnersCurrent',
  'agent.historyManifestPreflightFrameOwnersRejected',
  'agent.historyManifestPreflightNetworkCurrent',
  'agent.historyManifestPreflightNetworkChanged',
  'agent.historyManifestPreflightNetworkUnavailable',
  'agent.historyManifestPreflightNetworkPermissionPending',
  'agent.historyManifestCompletedResultBound',
  'agent.historyManifestCompletedResultAgentPairingRetired',
  'agent.historyManifestPreflightCompletedCatalogCurrent',
  'agent.historyManifestPreflightCompletedCatalogChanged',
  'agent.historyManifestPreflightCompletedCatalogPending',
  'agent.historyManifestPreflightCompletedCatalogUnavailable',
  'agent.historyManifestPreflightJointCurrent',
  'agent.historyManifestPreflightJointRejected',
  'agent.historyManifestPreflightJointUnavailable',
  'agent.historyManifestPreflightNoWebRequestSource',
  'agent.historyManifestPreflightStorageUnavailable',
  'agent.historyManifestStoredNetworkBaseline',
  'agent.historyManifestPreflightPendingNetworkCurrent',
  'agent.historyManifestPreflightPendingNetworkChanged',
  'agent.historyManifestPreflightCatalogNetworkCurrent',
  'agent.historyManifestPreflightCatalogNetworkChanged',
  'agent.historyManifestPreflightStorageContinuityUnchanged',
  'agent.historyManifestPreflightStorageContinuityChanged',
  'agent.historyManifestPreflightStorageContinuityUnavailable',
  'agent.historyManifestPreflightFrameTimingCurrent',
  'agent.historyManifestPreflightFrameInputsUnavailable',
  'agent.historyManifestPreflightFrameInputsCurrent',
  'agent.historyManifestPreflightFrameInputsChanged',
  'agent.historyManifestPreflightFramePlaybackUnavailable',
  'agent.historyManifestPreflightFramePlaybackCurrent',
  'agent.historyManifestPreflightFramePlaybackRejected',
  'agent.historyManifestPreflightFrameTimingChanged',
  'agent.historyManifestPreflightFrameTimingUnavailable',
  'agent.historyManifestPreflightPageRequestsUnchanged',
  'agent.historyManifestPreflightPageRequestsStarted',
  'agent.historyManifestPreflightPageRequestsUnavailable',
  'tab.catalogHeadCommitted',
  'tab.catalogHeadReused',
  'tab.catalogBodyCommitted',
  'tab.catalogBodyInitial',
  'tab.catalogBodyLegacy',
  'tab.catalogBodyOwnerChanged',
  'tab.catalogBodyAssetsChanged',
  'tab.legacyCommitted',
  'tab.catalogWriteBytesEstimate',
  'network.assetFailure',
  'network.captureFailure',
  'tab.cleanupFailure',
  'pending.append',
  'pending.duplicate',
  'pending.evicted',
  'pending.expired',
  'pending.retry',
  'pending.failure',
  'pending.sweep',
  'session.write',
  'session.writeBytesEstimate',
  'session.reclaim',
  'session.failure',
  'session.coalesced',
  'session.admissionRejected',
  'preview.queued',
  'preview.started',
  'preview.cancelled',
  'download.historyFailure',
  'download.ruleReleaseFailure',
  'download.ruleSettlementFailure',
  'download.fallbackSettlementFailure',
  'download.mergeSettlementFailure',
  'download.separateSettlementFailure',
  'download.settlementBroadcastFailure',
  'download.settlementActivityFailure',
  'cache.sweep',
  'cache.sweepFailure',
] as const;
type CounterName = (typeof NAMES)[number];
const allowed = new Set<string>(NAMES);

export function createRuntimePerformance() {
  let enabled = false;
  let startedAt = 0;
  let observationRun: symbol | undefined;
  const counters: Partial<Record<CounterName, number>> = {};
  return {
    isEnabled() {
      return enabled;
    },
    observationRun() {
      return observationRun;
    },
    enable() {
      for (const key of Object.keys(counters)) delete counters[key as CounterName];
      startedAt = Date.now();
      observationRun = Symbol();
      enabled = true;
    },
    disable() {
      enabled = false;
      for (const key of Object.keys(counters)) delete counters[key as CounterName];
      startedAt = 0;
      observationRun = undefined;
    },
    count(name: CounterName, amount = 1) {
      if (!enabled || !allowed.has(name) || !Number.isFinite(amount) || amount < 0) return;
      counters[name] = Math.min(Number.MAX_SAFE_INTEGER, (counters[name] ?? 0) + amount);
    },
    snapshot() {
      return { enabled, startedAt, sampledAt: Date.now(), counters: { ...counters } };
    },
  };
}

export const runtimePerformance = createRuntimePerformance();

/** Exposed only on the extension worker, never on a page or a runtime message bridge. */
export function installLocalPerformanceConsole(): void {
  Object.defineProperty(globalThis, 'foxfetchPerformance', {
    configurable: true,
    value: Object.freeze({
      enable: () => runtimePerformance.enable(),
      disable: () => runtimePerformance.disable(),
      read: () => runtimePerformance.snapshot(),
    }),
  });
}
