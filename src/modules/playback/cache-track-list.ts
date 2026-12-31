import type { MseCacheTrackSnapshot } from '../resolver/mse-cache-capture';

/** Compare owned text/structure, not layout or cached signatures. No snapshot is retained. */
export function renderCacheTrackList(
  doc: Document,
  list: HTMLElement,
  tracks: readonly MseCacheTrackSnapshot[],
  emptyLabel: string,
  completeLabel: string,
  formatBytes: (bytes: number) => string,
): void {
  const textMatches = (node: Node, text: string) =>
    node.childNodes.length === 1 && node.firstChild?.nodeType === 3 && node.textContent === text;
  let matches = list.childNodes.length === Math.max(1, tracks.length);
  if (matches) {
    for (let i = 0; i < list.childNodes.length; i++) {
      const row = list.children[i];
      if (
        !row ||
        row !== list.childNodes[i] ||
        row.localName !== 'div' ||
        row.className !== 'track'
      ) {
        matches = false;
        break;
      }
      const track = tracks[i];
      if (!track) {
        matches = textMatches(row, emptyLabel);
      } else {
        const main = row.children[0];
        const meta = row.children[1];
        matches =
          row.childNodes.length === 2 &&
          !!main &&
          !!meta &&
          main === row.childNodes[0] &&
          meta === row.childNodes[1] &&
          main.localName === 'span' &&
          main.className === 'track-main' &&
          main.getAttribute('title') === `${track.groupId} · ${track.id}` &&
          textMatches(main, `${track.complete ? completeLabel : ''}${track.mime} · ${track.id}`) &&
          meta.localName === 'span' &&
          meta.className === 'track-meta' &&
          textMatches(meta, formatBytes(track.bytes));
      }
      if (!matches) break;
    }
  }
  if (matches) return;

  list.replaceChildren();
  if (tracks.length === 0) {
    const empty = doc.createElement('div');
    empty.className = 'track';
    empty.textContent = emptyLabel;
    list.append(empty);
    return;
  }
  for (const track of tracks) {
    const row = doc.createElement('div');
    row.className = 'track';
    const main = doc.createElement('span');
    main.className = 'track-main';
    main.title = `${track.groupId} · ${track.id}`;
    main.textContent = `${track.complete ? completeLabel : ''}${track.mime} · ${track.id}`;
    const meta = doc.createElement('span');
    meta.className = 'track-meta';
    meta.textContent = formatBytes(track.bytes);
    row.append(main, meta);
    list.append(row);
  }
}
