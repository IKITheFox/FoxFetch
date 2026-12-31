import { mountCustomSelect } from '../../components/mountCustomSelect';
import { renderYouTubeInspection as renderInspection } from './presentation-core';

export * from './presentation-core';

/** Preserve the React-surface API without importing React into the page Agent. */
export function renderYouTubeInspection(
  ...args: [
    container: Parameters<typeof renderInspection>[0],
    view: Parameters<typeof renderInspection>[1],
    task?: Parameters<typeof renderInspection>[2],
    layout?: Parameters<typeof renderInspection>[3],
  ]
): void {
  renderInspection(args[0], args[1], args[2], args[3], mountCustomSelect);
}
