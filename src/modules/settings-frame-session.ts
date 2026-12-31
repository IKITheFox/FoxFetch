import { budgetedSessionStorage } from './storage/session-budget';
/** Background-only registry. Tokens live inside closed shadow roots, never page messages. */
interface SettingsSession {
  tabId?: number;
  documentId?: string;
  issued: number;
}
interface VerifiedSettingsSession {
  key: string;
  issued: number;
  tabId: number | undefined;
  documentId: string;
}
// Storage is the authority, including revocation and bindings changed outside
// this module. Serialize whole transactions so another local verification
// cannot observe an uncommitted document binding.
let transactionTail: Promise<unknown> = Promise.resolve();
// Bound closures retained above the storage budget as well as stored sessions.
// A stalled operation keeps its slot; do not race a timeout against a late write.
const MAX_PENDING_TRANSACTIONS = 128;
let pendingTransactions = 0;
function transaction<T>(operation: () => Promise<T>): Promise<T> {
  if (pendingTransactions >= MAX_PENDING_TRANSACTIONS)
    return Promise.reject(new Error('设置操作繁忙，请稍后重试。'));
  pendingTransactions++;
  const result = transactionTail.then(operation).finally(() => {
    pendingTransactions--;
  });
  transactionTail = result.catch(() => undefined);
  return result;
}
export function issueSettingsFrame(tabId?: number): Promise<string> {
  return transaction(() => issue(tabId));
}
export function verifySettingsFrame(sender: chrome.runtime.MessageSender): Promise<boolean> {
  return transaction(async () => Boolean(await verify(sender)));
}
export function releaseSettingsFrame(sender: chrome.runtime.MessageSender): Promise<void> {
  return transaction(async () => {
    const verified = await verify(sender);
    if (!verified) return;
    // Verification can precede global admission. Re-check the exact generation
    // and resolved document owner inside the mutation lock before revoking it.
    await budgetedSessionStorage.removePreparedIf(
      { writeClass: 'critical', maxBytes: 2048 },
      () => verified.key,
      current => {
        if (!isSettingsSession(current)) return false;
        const age = Date.now() - current.issued;
        return current.issued === verified.issued && current.tabId === verified.tabId &&
          current.documentId === verified.documentId && age >= 0 && age <= 12 * 60 * 60 * 1000;
      },
    );
  });
}
async function issue(tabId?: number): Promise<string> {
  const prefix = 'foxfetch:settings-frame:';
  const keys = (await budgetedSessionStorage.getKeys()).filter((key) => key.startsWith(prefix));
  let retained = 0;
  const now = Date.now();
  // Read only this namespace in small batches, including records from earlier Workers.
  // Unknown records remain untouched and consume capacity; never infer an expiry for them.
  for (let offset = 0; offset < keys.length; offset += 16) {
    const batch = keys.slice(offset, offset + 16);
    const values = await budgetedSessionStorage.get(batch);
    for (const key of batch) {
      if (!Object.hasOwn(values, key)) continue;
      const entry = values[key];
      const valid = isSettingsSession(entry);
      if (valid && key.length <= 512 && now - entry.issued > (entry.documentId ? 12 * 60 * 60 * 1000 : 30000)) {
        const removed = await budgetedSessionStorage.removePreparedIf(
          { writeClass: 'critical', maxBytes: 2048 },
          () => key,
          current => isSettingsSession(current) &&
            now - current.issued > (current.documentId ? 12 * 60 * 60 * 1000 : 30000),
        );
        // A newer live/unknown binding may have replaced the expired snapshot.
        // Preserve it and conservatively account for the retained registry slot.
        if (!removed) retained++;
      } else retained++;
    }
  }
  if (retained >= 128) throw new Error('设置窗口过多，请关闭不使用的窗口。');
  const token = crypto.randomUUID();
  const issued = Date.now();
  // Queue scalar capability metadata only; construct the persisted record after
  // global admission. This does not change binding/revocation or expiry format.
  await budgetedSessionStorage.setPrepared(
    { writeClass: 'critical', maxBytes: 1024 },
    () => ({ [`foxfetch:settings-frame:${token}`]: {
      ...(tabId !== undefined ? { tabId } : {}), issued,
    } }),
  );
  return token;
}
function isSettingsSession(value: unknown): value is SettingsSession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Partial<SettingsSession>;
  return (
    typeof entry.issued === 'number' &&
    Number.isSafeInteger(entry.issued) &&
    entry.issued >= 0 &&
    (entry.tabId === undefined || (Number.isSafeInteger(entry.tabId) && entry.tabId >= 0)) &&
    (entry.documentId === undefined ||
      (typeof entry.documentId === 'string' && entry.documentId.length > 0))
  );
}
async function verify(sender: chrome.runtime.MessageSender): Promise<VerifiedSettingsSession | false> {
  if (sender.id !== chrome.runtime.id || !sender.url) return false;
  const url = new URL(sender.url);
  if (
    `${url.protocol}//${url.host}${url.pathname}` !== chrome.runtime.getURL('settings-float.html')
  )
    return false;
  const token = url.searchParams.get('token') ?? '';
  if (!/^[\da-f-]{36}$/i.test(token)) return false;
  const key = `foxfetch:settings-frame:${token}`;
  const session = (await budgetedSessionStorage.get(key))[key];
  // Persisted state is untrusted after restart. Invalid timestamps can make both
  // expiry comparisons false (NaN), so validate before binding or releasing.
  // Preserve unknown records; verification must never repair them implicitly.
  if (!isSettingsSession(session) || session.tabId !== sender.tab?.id) return false;
  let documentId = sender.documentId;
  if (!documentId) {
    // Browser-owned popup/side-panel messages can omit documentId. Resolve only
    // a unique live extension subframe with this exact capability URL; never
    // infer a document for ordinary tab/content-script messages.
    if (sender.tab !== undefined || session.tabId !== undefined) return false;
    const contexts = await chrome.runtime
      .getContexts({
        contextTypes: ['POPUP', 'SIDE_PANEL'],
        documentUrls: [sender.url],
      })
      .catch(() => []);
    const matches = contexts.filter(
      (context) =>
        context.documentUrl === sender.url &&
        context.tabId === -1 &&
        context.frameId > 0 &&
        typeof context.documentId === 'string' &&
        ['POPUP', 'SIDE_PANEL'].includes(context.contextType),
    );
    if (matches.length !== 1) return false;
    documentId = matches[0]!.documentId;
  }
  if (!documentId) return false;
  const age = Date.now() - session.issued;
  // A clock rollback (or future persisted timestamp) must not extend a token's
  // lifetime by treating a negative age as fresh. Preserve the record unchanged.
  if (age < 0 || age > 12 * 60 * 60 * 1000) return false;
  if (session.documentId) return session.documentId === documentId
    ? { key, issued: session.issued, tabId: session.tabId, documentId }
    : false;
  if (age > 30_000) return false;
  const resolvedDocumentId = documentId;
  let bindingRequired = false;
  const committed = await budgetedSessionStorage.updatePreparedWithSnapshot(
    { writeClass: 'critical', maxBytes: 2048 },
    () => [key],
    values => {
      const current = values[key];
      if (!isSettingsSession(current) || current.issued !== session.issued ||
        current.tabId !== session.tabId) return undefined;
      const currentAge = Date.now() - current.issued;
      if (currentAge < 0 || currentAge > 12 * 60 * 60 * 1000 || current.documentId ||
        currentAge > 30_000) return undefined;
      bindingRequired = true;
      return { [key]: { ...current, documentId: resolvedDocumentId } };
    },
    () => {
      // Quota accounting and lease cleanup can also wait. Never authorize a
      // newly bound token whose original unbound deadline has already elapsed.
      if (!bindingRequired) return;
      const bindingAge = Date.now() - session.issued;
      if (bindingAge < 0 || bindingAge > 30_000) throw new Error('设置令牌已过期，请重新打开设置。');
    },
  );
  const current = committed[key];
  const currentAge = isSettingsSession(current) ? Date.now() - current.issued : -1;
  if (!isSettingsSession(current) || current.issued !== session.issued ||
    current.tabId !== session.tabId || current.documentId !== resolvedDocumentId ||
    currentAge < 0 || currentAge > 12 * 60 * 60 * 1000) return false;
  return { key, issued: session.issued, tabId: session.tabId, documentId };
}
