import type {
  AgentMainCertificateObservation,
  AgentMainCertificateRequest,
} from '../../shared/agent-main-certificate';
import {
  readAgentIsolatedDocumentIdentity,
  readAgentMainCertificateReply,
  readAgentMainCertificateRequest,
} from './agent-main-certificate';
import {
  captureAgentStateCommitClient,
  readAgentStateCommitClientCapture,
  releaseAgentStateCommitClientCapture,
} from './agent-state-commit-client';
import { borrowAgentWorkerDomainMainRead } from './agent-worker-domain-client';

const DEADLINE_MS = 250;

/** One native request at a time. Ending the caller's wait neither releases the
 * active slot nor cancels the Worker read. The result describes current MAIN data. */
export function createAgentMainCertificateClient({
  now = () => performance.now(),
}: { now?: () => number } = {}) {
  let active: { cancel?: () => void } | undefined;
  let destroyed = false;
  return {
    async read(
      commitClient: unknown,
      readDocument: () => ReturnType<typeof readAgentIsolatedDocumentIdentity>,
      live: () => boolean,
      send: (request: AgentMainCertificateRequest) => Promise<unknown>,
      requireConsumedMain = false,
      workerDomain?: unknown,
      admit?: () => boolean,
    ): Promise<AgentMainCertificateObservation | undefined> {
      if (destroyed || active) return;
      const flight: { cancel?: () => void } = {};
      active = flight;
      let capture: object | undefined;
      let borrowed: ReturnType<typeof borrowAgentWorkerDomainMainRead>;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let submitted = false,
        settled = false,
        callerFinished = false,
        adopted = false;
      const finish = () => {
        if (!callerFinished || (submitted && !settled)) return;
        if (borrowed) borrowed.finish(adopted);
        else releaseAgentStateCommitClientCapture(commitClient, capture);
        if (active === flight) active = undefined;
      };
      try {
        const started = now();
        let deadline = started + DEADLINE_MS;
        if (
          !Number.isFinite(started) ||
          started < 0 ||
          Object.is(started, -0) ||
          deadline <= started ||
          !live()
        )
          return;
        const identity = readDocument();
        if (!identity.complete) return;
        if (workerDomain !== undefined) {
          if (!requireConsumedMain) return;
          borrowed = borrowAgentWorkerDomainMainRead(workerDomain, commitClient);
          if (!borrowed) return;
          deadline = Math.min(deadline, started + borrowed.remainingMs);
        } else capture = captureAgentStateCommitClient(commitClient);
        const readSource =
          borrowed?.read ?? (() => readAgentStateCommitClientCapture(commitClient, capture));
        const source = readSource();
        if (!source) return;
        const request = readAgentMainCertificateRequest({
          type: 'AGENT_MAIN_CERTIFICATE_READ',
          version: 1,
          requestId: crypto.randomUUID(),
          publication: source.publication,
          receipt: source.receipt,
          pageUrl: identity.pageUrl,
          mediaEpoch: source.receipt.mediaEpoch,
          expectedTimeOrigin: identity.timeOrigin,
          ...(requireConsumedMain ? { requireConsumedMain: true } : {}),
        });
        if (!request) return;

        let cancelled = false,
          lastClock = started;
        const waiting = Promise.withResolvers<undefined>();
        flight.cancel = () => {
          cancelled = true;
          waiting.resolve(undefined);
        };
        const stillOwned = () => !cancelled && !destroyed && active === flight;
        const withinDeadline = () => {
          const time = now();
          if (!Number.isFinite(time) || time < lastClock || time >= deadline) {
            flight.cancel?.();
            return false;
          }
          lastClock = time;
          return true;
        };
        const current = () => {
          if (!stillOwned() || !withinDeadline() || !live()) return false;
          const fresh = readDocument();
          return (
            fresh.complete &&
            fresh.pageUrl === request.pageUrl &&
            Object.is(fresh.timeOrigin, request.expectedTimeOrigin) &&
            !!readSource() &&
            live() &&
            // Count the source checks against the same budget, even when the
            // timeout cannot run until this synchronous work returns.
            withinDeadline() &&
            stillOwned()
          );
        };
        if (!current()) return;
        timer = setTimeout(flight.cancel, deadline - lastClock);
        if (!stillOwned()) return;
        const pending = send(request);
        submitted = true;
        const result = Promise.resolve(pending)
          .then(
            (response) => {
              if (!current()) return;
              const observed = readAgentMainCertificateReply(response, request);
              return observed && current() ? observed : undefined;
            },
            () => undefined,
          )
          .finally(() => {
            settled = true;
            finish();
          });
        const observed = await Promise.race([result, waiting.promise]);
        adopted = !!observed && current() && (!admit || (admit() && current()));
        return adopted ? observed : undefined;
      } catch {
        return undefined;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        delete flight.cancel;
        callerFinished = true;
        finish();
      }
    },
    destroy(): void {
      destroyed = true;
      active?.cancel?.();
    },
  };
}
