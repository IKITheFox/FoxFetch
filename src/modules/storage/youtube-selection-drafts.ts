import { budgetedSessionStorage, estimateSessionBytes } from './session-budget';

const KEY = 'youtubeSelectionDraftsV1';

/** Private scalar list owned by YouTubeSelectionPreferences' queue through
 * settlement. Never use for caller-mutable drafts or prebuilt session copies.
 * The bounded source/read is upstream; this reserves its persistence snapshot.
 */
export function saveOwnedYouTubeSelectionDrafts(value: unknown): Promise<void> {
  return budgetedSessionStorage.setPrepared(
    { writeClass: 'observation', maxBytes: estimateSessionBytes({ [KEY]: value }) },
    () => ({ [KEY]: value }),
  );
}
