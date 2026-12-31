import type { AgentCommitReceipt, AgentStateCommitPublication } from './agent-state-commit';
interface AgentWorkerDomainBase {
  version: 1;
  requestId: string;
  publication: AgentStateCommitPublication;
  receipt: AgentCommitReceipt;
}
export interface AgentWorkerDomainReadRequest extends AgentWorkerDomainBase {
  type: 'AGENT_WORKER_DOMAIN_READ';
  dockPublicationId?: string;
}
export interface AgentWorkerDomainCheckRequest extends AgentWorkerDomainBase {
  type: 'AGENT_WORKER_DOMAIN_CHECK';
  observationId: string;
}
export interface AgentWorkerDomainReleaseRequest extends AgentWorkerDomainBase {
  type: 'AGENT_WORKER_DOMAIN_RELEASE';
  observationId: string;
}
export type AgentWorkerDomainRequest =
  AgentWorkerDomainReadRequest | AgentWorkerDomainCheckRequest | AgentWorkerDomainReleaseRequest;
/** A nonce/ID locates private evidence; it is not independent authority. */
export type AgentWorkerDomainReply =
  | {
      schema: 'foxfetch-agent-worker-domain-reply';
      version: 1;
      status: 'resync-required';
      requestId?: string;
    }
  | {
      schema: 'foxfetch-agent-worker-domain-reply';
      version: 1;
      status: 'observed';
      requestId: string;
      workerId: string;
      receipt: AgentCommitReceipt;
      observationId: string;
      dockPublicationId?: string;
    }
  | {
      schema: 'foxfetch-agent-worker-domain-reply';
      version: 1;
      status: 'current' | 'released';
      requestId: string;
      workerId: string;
      receipt: AgentCommitReceipt;
    };
