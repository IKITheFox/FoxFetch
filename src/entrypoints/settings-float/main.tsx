import { t as uiText } from '../../shared/i18n';
import { Component, useEffect, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../options/SettingsPage';
import '../../styles/base.css';
import '../../styles/ui.css';

const rootElement = document.getElementById('root');
let startup: 'pending' | 'ready' | 'failed' | 'disposed' = 'pending';
let readyTimer: number | undefined;

function cancelReady() {
  if (readyTimer !== undefined) window.clearTimeout(readyTimer);
  readyTimer = undefined;
}

function failSettingsFrame(showFallback = true) {
  if (startup === 'failed' || startup === 'disposed') return;
  // Revoke readiness before fallback work or any outcome notification.
  startup = 'failed';
  cancelReady();
  try {
    if (showFallback && rootElement) rootElement.textContent = uiText('E0488');
  } finally {
    // Notify only the outcome, never tokens or internal diagnostics. The host
    // validates this frame's origin and WindowProxy before ending its wait.
    parent.postMessage({ type: 'FOXF_SETTINGS_FAILED' }, '*');
  }
}

function closeSettingsFrame() {
  if (startup === 'disposed') return;
  startup = 'disposed';
  cancelReady();
  try {
    // Dispatch before CLOSED can destroy the frame, but a best-effort release
    // must not prevent the close outcome on either sync throw or late rejection.
    void chrome.runtime.sendMessage({ type: 'RELEASE_SETTINGS_FRAME' }).catch(() => undefined);
  } catch {
    // Native messaging can throw before returning its promise.
  }
  parent.postMessage({ type: 'FOXF_SETTINGS_CLOSED' }, '*');
}

function CommittedSettingsShell() {
  useEffect(() => {
    if (startup !== 'pending') return;
    // One owned task after the real commit lets initial layout/passive faults
    // settle through the boundary before READY. It does not wait for settings IO.
    readyTimer = window.setTimeout(() => {
      readyTimer = undefined;
      if (startup !== 'pending') return;
      startup = 'ready';
      parent.postMessage({ type: 'FOXF_SETTINGS_READY' }, '*');
    }, 0);
    return cancelReady;
  }, []);
  return null;
}

class SettingsStartupBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch() {
    // React owns this fallback; do not mutate its managed DOM from the callback.
    failSettingsFrame(false);
  }

  override render() {
    if (this.state.failed) return <p role="alert">{uiText('E0488')}</p>;
    return this.props.children;
  }
}

// No page-supplied state or commands can save settings or request permissions.
try {
  void chrome.runtime
    .sendMessage({ type: 'VERIFY_SETTINGS_FRAME' })
    .then((result) => {
      if (!result?.ok || !result.data) throw new Error('SETTINGS_FRAME_VERIFICATION_FAILED');
      if (!rootElement) throw new Error('SETTINGS_FRAME_ROOT_MISSING');
      createRoot(rootElement, { onUncaughtError: () => failSettingsFrame() }).render(
        <SettingsStartupBoundary>
          <App embedded onClose={closeSettingsFrame} />
          <CommittedSettingsShell />
        </SettingsStartupBoundary>,
      );
    })
    .catch(() => failSettingsFrame());
} catch {
  // Native verification can throw before returning its promise.
  failSettingsFrame();
}
