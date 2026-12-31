import type {
  AgentWorkerDomainRequest,
  AgentWorkerDomainReply,
} from '../../shared/agent-worker-domain';
import { readAgentStateCommitCheck, validAgentCommitNonce } from './agent-state-commit-protocol';
function own(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    const names = Reflect.ownKeys(value);
    if (
      names.length !== keys.length ||
      names.some((key) => typeof key !== 'string' || !keys.includes(key))
    )
      return;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !('value' in field) || field.enumerable !== true) return;
      result[key] = field.value;
    }
    if (Object.getPrototypeOf(value) !== proto) return;
    const after = Reflect.ownKeys(value);
    if (after.length !== names.length || after.some((key, index) => key !== names[index])) return;
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (
        !field ||
        !('value' in field) ||
        field.enumerable !== true ||
        !Object.is(field.value, result[key])
      )
        return;
    }
    return result;
  } catch {
    return;
  }
}
export function isAgentWorkerDomainRequest(value: unknown): boolean {
  try {
    if (!value || typeof value !== 'object') return false;
    const field = Object.getOwnPropertyDescriptor(value, 'type');
    return (
      !!field &&
      'value' in field &&
      [
        'AGENT_WORKER_DOMAIN_READ',
        'AGENT_WORKER_DOMAIN_CHECK',
        'AGENT_WORKER_DOMAIN_RELEASE',
      ].includes(field.value)
    );
  } catch {
    return false;
  }
}
export function readAgentWorkerDomainRequest(value: unknown): AgentWorkerDomainRequest | undefined {
  try {
    const type = Object.getOwnPropertyDescriptor(value as object, 'type');
    if (!type || !('value' in type)) return;
    const read = type.value === 'AGENT_WORKER_DOMAIN_READ';
    if (
      !read &&
      type.value !== 'AGENT_WORKER_DOMAIN_CHECK' &&
      type.value !== 'AGENT_WORKER_DOMAIN_RELEASE'
    )
      return;
    const dockBound = read && Object.hasOwn(value as object, 'dockPublicationId');
    const keys = [
        'type',
        'version',
        'requestId',
        'publication',
        'receipt',
        ...(read ? [] : ['observationId']),
        ...(dockBound ? ['dockPublicationId'] : []),
      ],
      record = own(value, keys);
    if (
      !record ||
      record.type !== type.value ||
      record.version !== 1 ||
      !validAgentCommitNonce(record.requestId) ||
      (dockBound && !validAgentCommitNonce(record.dockPublicationId)) ||
      (!read && !validAgentCommitNonce(record.observationId))
    )
      return;
    const parse = (row: Record<string, unknown>) =>
      readAgentStateCommitCheck({
        type: 'AGENT_STATE_COMMIT_CHECK',
        version: 1,
        queryId: row.requestId,
        publication: row.publication,
        receipt: row.receipt,
      });
    const parsed = parse(record),
      latest = own(value, keys);
    if (!parsed || !latest || keys.some((key) => !Object.is(record[key], latest[key]))) return;
    const again = parse(latest);
    if (
      !again ||
      Object.keys(parsed.receipt).some(
        (key) =>
          !Object.is(
            parsed.receipt[key as keyof typeof parsed.receipt],
            again.receipt[key as keyof typeof again.receipt],
          ),
      ) ||
      Object.keys(parsed.publication).some(
        (key) =>
          !Object.is(
            parsed.publication[key as keyof typeof parsed.publication],
            again.publication[key as keyof typeof again.publication],
          ),
      )
    )
      return;
    return read
      ? {
          type: 'AGENT_WORKER_DOMAIN_READ',
          version: 1,
          requestId: record.requestId,
          publication: parsed.publication,
          receipt: parsed.receipt,
          ...(dockBound && { dockPublicationId: record.dockPublicationId as string }),
        }
      : {
          type: record.type as 'AGENT_WORKER_DOMAIN_CHECK' | 'AGENT_WORKER_DOMAIN_RELEASE',
          version: 1,
          requestId: record.requestId,
          publication: parsed.publication,
          receipt: parsed.receipt,
          observationId: record.observationId as string,
        };
  } catch {
    return;
  }
}
export function agentWorkerDomainResync(requestId?: unknown): AgentWorkerDomainReply {
  return {
    schema: 'foxfetch-agent-worker-domain-reply',
    version: 1,
    status: 'resync-required',
    ...(validAgentCommitNonce(requestId) ? { requestId } : {}),
  };
}
/** Matches only the actual top-frame extension sender. Native readOwner remains required. */
export function agentWorkerDomainSenderMatches(
  sender: chrome.runtime.MessageSender,
  request: AgentWorkerDomainRequest,
  runtimeId: unknown,
): boolean {
  const data = (value: unknown, key: string) => {
    if (!value || typeof value !== 'object') return undefined;
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field && 'value' in field ? field.value : undefined;
  };
  try {
    const tab = data(sender, 'tab');
    return (
      typeof runtimeId === 'string' &&
      runtimeId.length > 0 &&
      data(sender, 'id') === runtimeId &&
      data(sender, 'frameId') === 0 &&
      !Object.is(data(sender, 'frameId'), -0) &&
      data(sender, 'documentLifecycle') === 'active' &&
      data(sender, 'documentId') === request.receipt.documentId &&
      data(sender, 'url') === request.receipt.pageUrl &&
      data(tab, 'id') === request.receipt.tabId &&
      !Object.is(data(tab, 'id'), -0) &&
      data(tab, 'url') === request.receipt.pageUrl
    );
  } catch {
    return false;
  }
}
