import { t as uiText } from '../../shared/i18n';
import type { MergeDockView } from '../../shared/types';

export function mergeMuxPhaseLabel(view: Readonly<MergeDockView>): string {
  return view.diagnostics?.stageCode === 'local-media-preparation'
    ? uiText('E0851')
    : uiText('E1143');
}

/** Derived state only: no DOM, task ownership, persistence or cached language snapshot. */
export function deriveMergePresentation(
  view: Readonly<MergeDockView> | undefined,
  flags: {
    failure: string | undefined;
    actionPending: boolean;
    returnPending: boolean;
    pathPending: boolean;
  },
) {
  const { failure, actionPending, returnPending, pathPending } = flags;
  const phaseLabel =
    returnPending || view?.state === 'cancelling'
      ? uiText('E1147')
      : view?.state === 'cancelled'
        ? uiText('E1148')
        : failure
          ? uiText(view?.diagnostics?.errorCode === 'PUBLICATION_CONFLICT' ? 'merge.checkDownloads' : 'E1242')
          : view?.state === 'completed'
            ? uiText('E0176')
            : view?.state === 'preparing' || !view
              ? view?.diagnostics?.stage || uiText('E1141')
              : view.state === 'permission_required'
                ? uiText('E1142')
                : pathPending
                  ? uiText('E1243')
                  : view.state === 'running'
                    ? ((
                        {
                          get fetching() {
                            return uiText('E0502');
                          },
                          get muxing() {
                            return mergeMuxPhaseLabel(view);
                          },
                          get saving() {
                            return uiText('E1145');
                          },
                          get verifying() {
                            return uiText('E1144');
                          },
                          get paused() {
                            return uiText('E1138');
                          },
                        } as Record<string, string>
                      )[view.phase ?? ''] ?? uiText('E1146'))
                    : actionPending
                      ? uiText('E1244')
                      : '';
  const indicatorState = failure
    ? 'error'
    : !actionPending && (view?.state === 'ready' || view?.state === 'completed')
      ? 'ready'
      : view?.phase === 'paused' ||
          view?.state === 'permission_required' ||
          view?.state === 'cancelled'
        ? 'waiting'
        : 'loading';
  const ratio =
    view?.state === 'preparing' || view?.state === 'permission_required'
      ? null
      : view?.state === 'completed'
        ? 1
        : view?.state === 'ready'
          ? 0
          : view?.progress == null
            ? null
            : Math.min(Math.max(view.progress, 0), 1);
  const mergeStage = failure
    ? 'failed'
    : view?.state === 'completed'
      ? 'complete'
      : view?.state === 'running' && ['muxing', 'saving', 'verifying'].includes(view.phase ?? '')
        ? 'merge'
        : view?.phase === 'paused'
          ? 'paused'
          : view?.state === 'preparing'
            ? 'preparing'
            : 'download';
  const progressActive =
    !failure &&
    view?.phase !== 'paused' &&
    view?.state !== 'permission_required' &&
    view?.state !== 'cancelled';
  return { phaseLabel, indicatorState, ratio, mergeStage, progressActive };
}
