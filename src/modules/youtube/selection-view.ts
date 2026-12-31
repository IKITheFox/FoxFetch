import { mountCustomSelect } from '../../components/mountCustomSelect';
import { renderYouTubeSelection as renderSelection } from './selection-view-core';

export * from './selection-view-core';

/** Extension-page adapter. The page Agent imports the DOM-only core instead. */
export function renderYouTubeSelection(
  ...args: [
    host: Parameters<typeof renderSelection>[0],
    view: Parameters<typeof renderSelection>[1],
    task?: Parameters<typeof renderSelection>[2],
    sharedControls?: Parameters<typeof renderSelection>[3],
    renderTaskPreview?: Parameters<typeof renderSelection>[4],
  ]
): void {
  renderSelection(args[0], args[1], args[2], args[3], args[4], mountCustomSelect);
}
