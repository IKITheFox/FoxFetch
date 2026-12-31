import { t as uiText } from '../../shared/i18n';
import '../../styles/scrollbars.css';
import {
  ExtensionDirectoryHandleStore,
  verifyDirectoryPermission,
  type FileSystemDirectoryHandleLike,
} from '../../modules/downloads/directory-handle-store';
import type { ApiResponse, MergeDirectoryPickerContext, MergeDockView } from '../../shared/types';
import { startDirectoryPickerTheme } from './theme';
import { installStaticTextSelectionGuard } from '../../modules/ui/static-text-selection';
import { assertActiveMergeDirectoryPickerSession } from '../../modules/jobs/directory-picker-session';
import { getLastVideoDirectory } from '../../modules/jobs/path-policy';
import { readNativeSessionKey } from '../../modules/storage/session-budget';

const disposeStaticTextSelection = installStaticTextSelectionGuard(document);
window.addEventListener('pagehide', disposeStaticTextSelection, { once: true });

void startDirectoryPickerTheme().catch(() => {
  console.warn('FoxFetch directory appearance could not be initialized.');
});

interface DirectoryPickerOptions {
  id?: string;
  mode?: 'read' | 'readwrite';
  startIn?: FileSystemHandle | 'downloads';
}

type PickerWindow = Window & {
  showDirectoryPicker?: (options?: DirectoryPickerOptions) => Promise<FileSystemDirectoryHandle>;
};

const params = new URLSearchParams(location.search);
const sessionId = params.get('session') ?? '';
let platform = 'web';
let handleId = `merge-${platform}`;
const pendingHandleId = `pending-${sessionId}`;
const store = new ExtensionDirectoryHandleStore();
let closing = false;
window.addEventListener(
  'pagehide',
  () => {
    closing = true;
    void store.close().catch(() => undefined);
  },
  { once: true },
);

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing directory picker element: ${id}`);
  return found as T;
}

function cancelAndClose(): void {
  if (closing) return;
  closing = true;
  setActionPending(true);
  // Dispatch once, but never make local close depend on a Worker acknowledgement.
  // windows.onRemoved independently consumes this popup's broker ownership.
  void send<null>({ type: 'CANCEL_MERGE_DIRECTORY_PICKER', sessionId }).catch(() => undefined);
  window.close();
}

const status = element<HTMLParagraphElement>('status');
const choose = element<HTMLButtonElement>('choose');
const defaultPath = element<HTMLElement>('default-path');
const customPath = element<HTMLElement>('custom-path');
defaultPath.textContent = `Downloads/FoxFetch/${platform}`;

async function send<T>(message: unknown): Promise<T> {
  const response = (await chrome.runtime.sendMessage(message)) as ApiResponse<T> | undefined;
  if (!response?.ok) throw new Error(response?.error || uiText('E0325'));
  return response.data;
}

async function restoreCurrentDirectory(): Promise<FileSystemDirectoryHandleLike | undefined> {
  const last = await getLastVideoDirectory().catch(() => undefined);
  if (closing || actionPending) return undefined;
  const current = await store.get(last?.handleId ?? handleId).catch(() => undefined);
  if (closing || actionPending || !current) return undefined;
  customPath.textContent = uiText('E0326', { p1: current.metadata.name });
  return current.handle;
}

let currentHandle: FileSystemDirectoryHandleLike | undefined;
let contextReady = false;
let actionPending = false;
choose.disabled = true;
element<HTMLButtonElement>('use-default').disabled = true;

function setActionPending(pending: boolean): void {
  actionPending = pending;
  choose.disabled = !contextReady || pending;
  element<HTMLButtonElement>('use-default').disabled = !contextReady || pending;
}

void send<MergeDirectoryPickerContext>({ type: 'VERIFY_MERGE_DIRECTORY_PICKER', sessionId })
  .then((context) => {
    if (closing) return;
    platform = context.platform;
    handleId = context.current?.handleId ?? `merge-${platform}`;
    defaultPath.textContent = context.defaultPath;
    contextReady = true;
    setActionPending(false);
    // The remembered directory is only a starting location. Its storage
    // read must not gate a verified session or delay a user gesture.
    void restoreCurrentDirectory().then((handle) => {
      if (!closing && !actionPending) currentHandle = handle;
    }).catch(() => undefined);
  })
  .catch((error: unknown) => {
    if (closing) return;
    status.dataset.tone = 'error';
    status.textContent = error instanceof Error ? error.message : uiText('E0327');
  });

choose.addEventListener('click', async () => {
  if (closing || !contextReady || actionPending) return;
  const picker = (window as PickerWindow).showDirectoryPicker;
  if (!picker) {
    status.dataset.tone = 'error';
    status.textContent = uiText('E0328');
    return;
  }
  setActionPending(true);
  status.dataset.tone = 'working';
  status.textContent = uiText('E0329');
  try {
    const handle = await picker.call(window, {
      id: 'foxfetch-video',
      mode: 'readwrite',
      startIn: (currentHandle as FileSystemHandle | undefined) ?? 'downloads',
    });
    if (closing) return;
    const permission = await verifyDirectoryPermission(
      handle as unknown as FileSystemDirectoryHandleLike,
      { request: true },
    );
    if (closing) return;
    if (permission !== 'granted') {
      throw new DOMException(uiText('E0330'), 'NotAllowedError');
    }
    const record = await store.saveStaged(
      pendingHandleId,
      handle as unknown as FileSystemDirectoryHandleLike,
      async () => {
        const popup = await chrome.tabs.getCurrent();
        if (popup?.id == null || popup.windowId == null) {
          throw new Error('目录选择会话与当前窗口不匹配');
        }
        await assertActiveMergeDirectoryPickerSession({ get: readNativeSessionKey }, sessionId, {
          popupTabId: popup.id,
          popupWindowId: popup.windowId,
        });
        if (closing) throw new DOMException('目录选择窗口已关闭。', 'AbortError');
      },
    );
    if (closing) {
      await store
        .removeStaged(pendingHandleId, { includeLegacyPending: true })
        .catch(() => undefined);
      return;
    }
    try {
      await send<MergeDockView>({
        type: 'SET_MERGE_DIRECTORY_TARGET',
        sessionId,
        mode: 'custom',
        directory: record.metadata,
      });
    } catch (error) {
      await store
        .removeStaged(pendingHandleId, { includeLegacyPending: true })
        .catch(() => undefined);
      throw error;
    }
    closing = true;
    window.close();
  } catch (error) {
    if (closing) return;
    if (error instanceof DOMException && error.name === 'AbortError') {
      status.dataset.tone = '';
      status.textContent = uiText('E0331');
    } else {
      status.dataset.tone = 'error';
      status.textContent = error instanceof Error ? error.message : uiText('E0332');
    }
  } finally {
    if (!closing) setActionPending(false);
  }
});

element<HTMLButtonElement>('use-default').addEventListener('click', async () => {
  if (closing || !contextReady || actionPending) return;
  setActionPending(true);
  status.dataset.tone = 'working';
  status.textContent = uiText('E0333');
  try {
    await send<MergeDockView>({
      type: 'SET_MERGE_DIRECTORY_TARGET',
      sessionId,
      mode: 'automatic',
    });
    closing = true;
    window.close();
  } catch (error) {
    if (closing) return;
    status.dataset.tone = 'error';
    status.textContent = error instanceof Error ? error.message : uiText('E0334');
  } finally {
    if (!closing) setActionPending(false);
  }
});
element<HTMLButtonElement>('close').addEventListener('click', () => {
  void cancelAndClose();
});
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') void cancelAndClose();
});
