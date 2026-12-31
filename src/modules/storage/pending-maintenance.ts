/** Local source evidence only. Never serialize this owner or treat it as a
 * complete BG/native/storage certificate. No observation starts maintenance. */
export type PendingMaintenanceHistoryObservation =
  | { readonly complete: false; readonly scope: 'pending-maintenance-local' }
  | {
      readonly complete: true;
      readonly scope: 'pending-maintenance-local';
      readonly owner: object;
      readonly local: {
        readonly known: true;
        readonly settled: boolean;
        readonly epoch: number;
        readonly timerPending: boolean;
        readonly flightPending: boolean;
        readonly followupDue: boolean;
        readonly transitioning: number;
      };
    };

/** One activity-driven timer, no interval/alarm/keepalive. Worker startup is the fallback. */
export function createPendingMaintenance(
  sweep: () => Promise<void>,
  failed: () => void,
  delayMs = 30_000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flight: Promise<void> | undefined;
  let followupDue = false;
  // Exactly one local owner plus scalar generation/transition state. No proof
  // registry, additional timer, Promise observer or lifetime of caller data.
  let historyOwner: object | undefined;
  let historyKnown = true,
    historyEpoch = 0,
    historyTransitions = 0,
    historyRunAdmission = false;
  let historyReading = false,
    historyReadReentered = false;
  try {
    historyOwner = Object.freeze({});
  } catch {
    historyKnown = false;
  }
  const historyEnter = (): void => {
    if (historyEpoch >= 9007199254740991) historyKnown = false;
    else historyEpoch++;
    if (historyTransitions >= 9007199254740991) historyKnown = false;
    else historyTransitions++;
  };
  const historyLeave = (): void => {
    if (historyTransitions <= 0) historyKnown = false;
    else historyTransitions--;
  };
  const readHistoryObservation = (): PendingMaintenanceHistoryObservation => {
    const unknown = (): PendingMaintenanceHistoryObservation => ({
      complete: false,
      scope: 'pending-maintenance-local',
    });
    if (historyReading) {
      historyReadReentered = true;
      return unknown();
    }
    historyReading = true;
    historyReadReentered = false;
    try {
      if (!historyKnown || !historyOwner) return unknown();
      const epoch = historyEpoch,
        transitions = historyTransitions;
      const originalTimer = timer,
        originalFlight = flight,
        due = followupDue;
      const observation = Object.freeze({
        complete: true as const,
        scope: 'pending-maintenance-local' as const,
        owner: historyOwner,
        local: Object.freeze({
          known: true as const,
          settled: transitions === 0 && timer === undefined && flight === undefined && !due,
          epoch,
          timerPending: timer !== undefined,
          flightPending: flight !== undefined,
          followupDue: due,
          transitioning: transitions,
        }),
      });
      return historyReadReentered ||
        !historyKnown ||
        historyEpoch !== epoch ||
        historyTransitions !== transitions ||
        timer !== originalTimer ||
        flight !== originalFlight ||
        followupDue !== due
        ? unknown()
        : observation;
    } catch {
      return unknown();
    } finally {
      historyReading = false;
    }
  };
  const run = (): Promise<void> => {
    if (flight) return flight;
    if (historyRunAdmission) historyKnown = false;
    historyRunAdmission = true;
    historyEnter();
    try {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      flight = Promise.resolve()
        .then(sweep)
        .catch(() => {
          // Diagnostics neither own the sweep flight nor delay its cleanup.
          // Observe accidentally async callbacks without adopting their Promise.
          try {
            const historyFailureResult: unknown = failed();
            if (
              historyFailureResult !== null &&
              (typeof historyFailureResult === 'object' ||
                typeof historyFailureResult === 'function')
            )
              historyKnown = false;
            void Promise.resolve(historyFailureResult).catch(() => undefined);
          } catch {
            historyKnown = false;
            // A diagnostic failure cannot turn a handled sweep into an unhandled
            // timer rejection or suppress the coalesced follow-up.
          }
        })
        .finally(() => {
          historyEnter();
          try {
            flight = undefined;
            // A scheduled deadline can expire after this sweep took its snapshot.
            // Preserve one coalesced follow-up, never an activity-free interval.
            if (followupDue) {
              followupDue = false;
              void run();
            }
          } catch (error) {
            historyKnown = false;
            throw error;
          } finally {
            historyLeave();
          }
        });
      return flight;
    } catch (error) {
      historyKnown = false;
      throw error;
    } finally {
      historyRunAdmission = false;
      historyLeave();
    }
  };
  return {
    run,
    schedule() {
      if (timer !== undefined) return;
      historyEnter();
      try {
        timer = setTimeout(() => {
          historyEnter();
          try {
            timer = undefined;
            if (flight) followupDue = true;
            else void run();
          } catch (error) {
            historyKnown = false;
            throw error;
          } finally {
            historyLeave();
          }
        }, delayMs);
      } catch (error) {
        historyKnown = false;
        throw error;
      } finally {
        historyLeave();
      }
    },
    dispose() {
      historyEnter();
      try {
        followupDue = false;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      } catch (error) {
        historyKnown = false;
        throw error;
      } finally {
        historyLeave();
      }
    },
    readHistoryObservation,
    readWorkerScope() {
      const observation = readHistoryObservation();
      if (observation.complete)
        return {
          owner: observation.owner,
          epoch: observation.local.epoch,
          settled: observation.local.settled,
        };
    },
  };
}
