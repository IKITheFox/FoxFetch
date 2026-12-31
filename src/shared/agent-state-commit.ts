/** Optional, ephemeral Agent publication receipts. Legacy messages and replies
 * remain valid business traffic, but never authorize a quiet History shortcut. */
export interface AgentCommitReceipt {
  schema: 'foxfetch-agent-commit-receipt';
  version: 1;
  workerId: string;
  receiptId: string;
  publicationId: string;
  agentOwner: string;
  tabId: number;
  documentId: string;
  pageUrl: string;
  navigationEpoch: number;
  mediaEpoch: number;
  sourceGeneration: number;
}

export interface AgentStateCommitPublication {
  schema: 'foxfetch-agent-state-publication';
  version: 1;
  agentOwner: string;
  publicationId: string;
}

export interface AgentStateCommitCheckRequest {
  type: 'AGENT_STATE_COMMIT_CHECK';
  version: 1;
  queryId: string;
  publication: AgentStateCommitPublication;
  receipt: AgentCommitReceipt;
}

export type AgentStateCommitReply =
  | {
      schema: 'foxfetch-agent-state-commit-reply';
      version: 1;
      status: 'committed';
      publicationId: string;
      receipt: AgentCommitReceipt;
    }
  | {
      schema: 'foxfetch-agent-state-commit-reply';
      version: 1;
      status: 'current';
      queryId: string;
      receipt: AgentCommitReceipt;
    }
  | {
      schema: 'foxfetch-agent-state-commit-reply';
      version: 1;
      status: 'resync-required';
      /** Echo only syntactically valid caller nonces, never an arbitrary field. */
      publicationId?: string;
      queryId?: string;
      /** Original absolute pairing deadline after confirming the write and arming recovery. */
      pairingRetryUntil?: number;
    };
