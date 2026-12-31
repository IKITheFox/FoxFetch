import type { BilibiliMainDocumentCertificate } from '../modules/detector/bilibili-main-document-certificate';
import type { AgentCommitReceipt, AgentStateCommitPublication } from './agent-state-commit';

export interface AgentMainCertificateRequest {
  type: 'AGENT_MAIN_CERTIFICATE_READ';
  version: 1;
  requestId: string;
  publication: AgentStateCommitPublication;
  receipt: AgentCommitReceipt;
  pageUrl: string;
  mediaEpoch: number;
  expectedTimeOrigin: number;
  requireConsumedMain?: true;
}

export interface AgentMainCertificateObservation {
  native: { frameId: 0; documentId: string };
  main: Extract<BilibiliMainDocumentCertificate, { complete: true }>;
}

/** A current observation only; this reply never authorizes History quieting. */
export type AgentMainCertificateReply =
  | {
      schema: 'foxfetch-agent-main-certificate-reply';
      version: 1;
      status: 'observed';
      requestId: string;
      receipt: AgentCommitReceipt;
      native: AgentMainCertificateObservation['native'];
      main: AgentMainCertificateObservation['main'];
    }
  | {
      schema: 'foxfetch-agent-main-certificate-reply';
      version: 1;
      status: 'resync-required';
      requestId?: string;
    };
