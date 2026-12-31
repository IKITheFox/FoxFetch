import { createRoot } from 'react-dom/client';
import { CustomSelect } from './CustomSelect';

const mounts = new WeakMap<HTMLSelectElement, () => void>();

/** Data-only native selection bridges an existing controller to the shared UI.
 * The owner must dispose this mount before replacing the panel.
 */
export function mountCustomSelect(source: HTMLSelectElement) {
  const doc = source.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw new Error('A custom select requires an owner document with a window');
  // A source has one bridge owner. Replacing it releases the old root before
  // taking a fresh snapshot; a caller retaining its old disposer cannot reveal
  // the source or remove the replacement bridge later.
  mounts.get(source)?.();
  const ownedAttributes = [
    ['hidden', ''],
    ['aria-hidden', 'true'],
    ['aria-label', null],
    ['tabindex', '-1'],
  ] as const;
  const originalAttributes = ownedAttributes.map(([name, imposed]) => ({
    name,
    imposed,
    original: source.getAttribute(name),
  }));
  const label = source.getAttribute('aria-label') ?? '';
  const display = source.style.getPropertyValue('display');
  const displayPriority = source.style.getPropertyPriority('display');
  const target = doc.createElement('div');
  source.after(target);
  source.hidden = true;
  source.style.setProperty('display', 'none', 'important');
  source.setAttribute('aria-hidden', 'true');
  source.removeAttribute('aria-label');
  source.tabIndex = -1;
  const root = createRoot(target);
  let disposed = false;
  const refresh = () => {
    if (disposed) return;
    root.render(
      <CustomSelect
        compact
        preserveMissingValue
        label={source.getAttribute('aria-label') ?? label}
        value={source.value}
        disabled={source.disabled}
        options={Array.from(source.options, (option) => ({
          value: option.value,
          label: option.text,
          disabled:
            option.disabled ||
            (option.parentElement?.tagName === 'OPTGROUP' &&
              (option.parentElement as HTMLOptGroupElement).disabled),
        }))}
        onChange={(value) => {
          if (disposed || source.disabled) return;
          source.value = value;
          source.dispatchEvent(new win.Event('change', { bubbles: true }));
          refresh();
        }}
      />,
    );
  };
  const observer = new win.MutationObserver(refresh);
  observer.observe(source, {
    attributes: true,
    childList: true,
    subtree: true,
    characterData: true,
  });
  source.addEventListener('change', refresh);
  refresh();
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (mounts.get(source) === dispose) mounts.delete(source);
    observer.disconnect();
    source.removeEventListener('change', refresh);
    // The owner can dispose during its own React commit. Detach synchronously,
    // then release this independent root after the parent commit has finished.
    queueMicrotask(() => root.unmount());
    target.remove();
    // Restore only values still owned by this bridge. Live label/visibility
    // edits by the caller must survive cleanup, as must unrelated inline styles.
    if (
      source.style.getPropertyValue('display') === 'none' &&
      source.style.getPropertyPriority('display') === 'important'
    ) {
      if (display) source.style.setProperty('display', display, displayPriority);
      else source.style.removeProperty('display');
    }
    for (const { name, imposed, original } of originalAttributes) {
      if (source.getAttribute(name) !== imposed) continue;
      if (original === null) source.removeAttribute(name);
      else source.setAttribute(name, original);
    }
  };
  mounts.set(source, dispose);
  return dispose;
}
