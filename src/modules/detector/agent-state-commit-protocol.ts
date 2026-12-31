import type {
  AgentStateCommitCheckRequest,
  AgentStateCommitPublication,
  AgentStateCommitReply,
} from '../../shared/agent-state-commit';
import { readAgentCommitReceipt } from './agent-commit-receipts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/iu;

export function validAgentCommitNonce(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Small wire envelopes only. A descriptor snapshot never calls an accessor;
 * changing/throwing descriptors fail closed. This is not a pristine-Proxy test. */
function ownRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const actual = Reflect.ownKeys(value);
    if (
      actual.length !== keys.length ||
      actual.some((key) => typeof key !== 'string' || !keys.includes(key))
    )
      return undefined;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || descriptor.enumerable !== true)
        return undefined;
      result[key] = descriptor.value;
    }
    if (Object.getPrototypeOf(value) !== prototype) return undefined;
    const latest = Reflect.ownKeys(value);
    if (latest.length !== actual.length || latest.some((key, index) => key !== actual[index]))
      return undefined;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        !descriptor ||
        !Object.hasOwn(descriptor, 'value') ||
        descriptor.enumerable !== true ||
        !Object.is(descriptor.value, result[key])
      )
        return undefined;
    }
    return result;
  } catch {
    return undefined;
  }
}

export function readAgentStateCommitPublication(
  value: unknown,
): AgentStateCommitPublication | undefined {
  const record = ownRecord(value, ['schema', 'version', 'agentOwner', 'publicationId']);
  if (
    record?.schema !== 'foxfetch-agent-state-publication' ||
    record.version !== 1 ||
    !validAgentCommitNonce(record.agentOwner) ||
    !validAgentCommitNonce(record.publicationId)
  )
    return undefined;
  return {
    schema: 'foxfetch-agent-state-publication',
    version: 1,
    agentOwner: record.agentOwner,
    publicationId: record.publicationId,
  };
}

/** Only an explicitly matching request can receive a current-commit response. */
export function readAgentStateCommitCheck(
  value: unknown,
): AgentStateCommitCheckRequest | undefined {
  const record = ownRecord(value, ['type', 'version', 'queryId', 'publication', 'receipt']);
  if (
    record?.type !== 'AGENT_STATE_COMMIT_CHECK' ||
    record.version !== 1 ||
    !validAgentCommitNonce(record.queryId)
  )
    return undefined;
  const publication = readAgentStateCommitPublication(record.publication);
  const receipt = readAgentCommitReceipt(record.receipt);
  if (
    !publication ||
    !receipt ||
    publication.agentOwner !== receipt.agentOwner ||
    publication.publicationId !== receipt.publicationId
  )
    return undefined;
  const latest = ownRecord(value, ['type', 'version', 'queryId', 'publication', 'receipt']);
  if (!latest || Object.keys(record).some((key) => !Object.is(record[key], latest[key])))
    return undefined;
  // A nested descriptor trap may have changed a previously admitted sibling
  // without replacing the parent's reference. Re-admit both small envelopes,
  // including the publication after receipt admission, before using the copy.
  // As with ownRecord, this checks observable stability, not absence of Proxy.
  const latestReceipt = readAgentCommitReceipt(latest.receipt);
  const latestPublication = readAgentStateCommitPublication(latest.publication);
  if (
    !latestReceipt ||
    !latestPublication ||
    Object.keys(receipt).some(
      (key) =>
        !Object.is(
          receipt[key as keyof typeof receipt],
          latestReceipt[key as keyof typeof latestReceipt],
        ),
    ) ||
    Object.keys(publication).some(
      (key) =>
        !Object.is(
          publication[key as keyof typeof publication],
          latestPublication[key as keyof typeof latestPublication],
        ),
    )
  )
    return undefined;
  return {
    type: 'AGENT_STATE_COMMIT_CHECK',
    version: 1,
    queryId: record.queryId,
    publication,
    receipt,
  };
}

/** A malformed request gets no echoed arbitrary text, state or receipt. */
export function agentStateCommitResync(
  nonces: { publicationId?: unknown; queryId?: unknown } = {},
): AgentStateCommitReply {
  const nonce = (key: 'publicationId' | 'queryId'): string | undefined => {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(nonces, key);
      const value: unknown =
        descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      return validAgentCommitNonce(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const publicationId = nonce('publicationId'),
    queryId = nonce('queryId');
  return {
    schema: 'foxfetch-agent-state-commit-reply',
    version: 1,
    status: 'resync-required',
    ...(publicationId ? { publicationId } : {}),
    ...(queryId ? { queryId } : {}),
  };
}

/** New type detection does not read arbitrary message fields or grant authority. */
export function isAgentStateCommitCheck(value: unknown): boolean {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(value, 'type');
    return (
      !!descriptor &&
      Object.hasOwn(descriptor, 'value') &&
      descriptor.value === 'AGENT_STATE_COMMIT_CHECK'
    );
  } catch {
    return false;
  }
}
