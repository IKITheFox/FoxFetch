import { PosterAdmission } from './poster-admission';
import {
  createConsumerObservationBuilder,
  matchesConsumerObservation,
  type ConsumerObservation,
  type ConsumerObservationInput,
} from '../detector/consumer-observation';
import { siteMediaRouteKey } from '../detector/site-media';

/** Resource inputs only. Never serialize the result or use it as a Worker,
 * permission, native-source, complete-Controller or quiet credential. */
const DATA_FIELDS = [
  'resourceSnapshot',
  'resourcePageIdentity',
  'resourceNavigationEpoch',
  'resourceMediaEpoch',
  'resourceAcceptedSequence',
  'resourceRequestSequence',
  'resourceSnapshotMutationSequence',
  'resourceMenuSequence',
  'resourceProductsStale',
  'resourceProductRenderPending',
  'renderedResourceGeneration',
  'resourceActionError',
  'resourceRequestPending',
  'activeResourceRequestSequence',
  'resourceRefreshQueued',
  'resourceDownloadingProductId',
  'settings',
  'themeMode',
  'mode',
  'modeBeforeSuppression',
  'minimizedView',
  'userDismissed',
  'mediaElements',
  'selectedElementId',
  'explicitSelection',
  'posterBinding',
  'metadataArtwork',
  'downloadActivity',
  'mergeDockView',
  'mergeTerminalKey',
  'mergeTerminalAt',
  'positionAnchor',
  'positionMutation',
  'launcherX',
  'launcherY',
] as const;
const PENDING_FIELDS = [
  'resourceRetryTimer',
  'pendingResourceRenderTimer',
  'resourceDownloadRequest',
  'deferredFocusTimer',
  'layoutTimer',
  'launcherTaskTimer',
] as const;
const ROOT_SELECTORS = [
  '[data-role="regular-download-content"]',
  '.launcher',
  '[data-role="panel-status"]',
  '[data-action="open-playback"]',
  '[data-action="open-resources"]',
  '[data-action="open-regular-download"]',
  '[data-action="open-cache"]',
  '[data-action="refresh-resources"]',
  '[data-role="resource-status"]',
  '[data-role="resource-notice"]',
] as const;
const STYLE_FIELDS = [
  'display',
  'visibility',
  'opacity',
  'content-visibility',
  'pointer-events',
  'position',
  'overflow',
  'overflow-x',
  'overflow-y',
  'transform',
  'clip',
  'clip-path',
] as const;

// No optional constructor/global reads on import. The guard belongs only to
// this synchronous observer; it is not a business activity or source credential.
let activeRead: { reentered: boolean } | undefined;
const incomplete = (): ConsumerObservation => ({ complete: false });
function reject(): never {
  throw new Error('Incomplete Controller resource observation');
}
const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
function own(source: object, name: string): unknown {
  const field = Object.getOwnPropertyDescriptor(source, name);
  if (!field || !Object.hasOwn(field, 'value')) reject();
  return field.value;
}
function plain(source: unknown): asserts source is Record<string, unknown> {
  if (source === null || typeof source !== 'object') reject();
  const prototype = Object.getPrototypeOf(source);
  if (prototype !== Object.prototype && prototype !== null) reject();
}
function dense(source: unknown, limit: number): asserts source is unknown[] {
  if (!Array.isArray(source) || Object.getPrototypeOf(source) !== Array.prototype) reject();
  const length = own(source, 'length');
  if (!Number.isSafeInteger(length) || (length as number) < 0 || (length as number) > limit)
    reject();
  if (Reflect.ownKeys(source).length !== (length as number) + 1) reject();
  for (let index = 0; index < (length as number); index++) own(source, String(index));
}

/** Two fresh bounded reads of actual owner data and live resource controls.
 * Does not call selection/render/refresh/getMediaElements or repair the UI.
 * `complete` means this local RESOURCE input observation was encoded, not that
 * all Controller effects/domains or any authority/permission were established. */
export function readControllerResourceObservation(
  owner: object,
  expectedPrototype: object,
  retainedReadiness: (this: object) => unknown,
): ConsumerObservation {
  if (activeRead) {
    activeRead.reentered = true;
    return incomplete();
  }
  const token = { reentered: false };
  activeRead = token;
  let previousClock: number | undefined;
  try {
    const expectedParent = Object.getPrototypeOf(expectedPrototype);
    if (Object.getPrototypeOf(owner) !== expectedPrototype) reject();
    const capture = (builder: ConsumerObservationInput): void => {
      if (
        Object.getPrototypeOf(owner) !== expectedPrototype ||
        Object.getPrototypeOf(expectedPrototype) !== expectedParent ||
        own(owner, 'destroyed') !== false
      )
        reject();
      const value = (label: string, data: unknown) => builder.value(label, data);
      const node = (label: string, data: object) => builder.node(label, data);
      value('scope', 'controller-resource-inputs-v1');
      node('owner', owner);
      node('owner.prototype', expectedPrototype);
      const keys = Reflect.ownKeys(owner),
        methods = Reflect.ownKeys(expectedPrototype);
      if (keys.length > 512 || methods.length > 512) reject();
      const ownerDescriptors = keys.map((key) => Object.getOwnPropertyDescriptor(owner, key));
      const methodDescriptors = methods.map((key) =>
        Object.getOwnPropertyDescriptor(expectedPrototype, key),
      );
      value('owner.fields', keys);
      value('prototype.fields', methods);
      for (const key of keys) {
        if (typeof key !== 'string') reject();
        const data = own(owner, key);
        if (typeof data === 'function') node('owner.callback.' + key, data);
      }
      for (const key of methods) {
        if (typeof key !== 'string') reject();
        const data = own(expectedPrototype, key);
        if (typeof data !== 'function') reject();
        node('prototype.method.' + key, data);
        if (Object.hasOwn(owner, key)) reject();
      }
      for (const field of PENDING_FIELDS) {
        const data = own(owner, field);
        value(field, data === undefined);
        if (data !== undefined) reject();
      }
      if (own(owner, 'settingsFrame') !== undefined || own(owner, 'settingsOpening') !== undefined)
        reject();
      // Validate the original graph before the business-owned readiness reader
      // inspects it, retaining the descriptor guard through the DOM reads.
      for (const field of DATA_FIELDS) value(field, own(owner, field));
      if (!builder.checkData()) reject();

      const doc = own(owner, 'doc') as Document,
        view = own(owner, 'view') as Window;
      const host = own(owner, 'host') as HTMLElement,
        root = own(owner, 'shadowRoot') as ShadowRoot;
      if (
        !doc ||
        !view ||
        !host ||
        !root ||
        doc.defaultView !== view ||
        root.host !== host ||
        host.ownerDocument !== doc ||
        !host.isConnected ||
        host.shadowRoot !== root
      )
        reject();
      node('document', doc);
      node('window', view);
      node('host', host);
      node('shadow', root);
      const manager = own(owner, 'manager');
      if (manager === null || typeof manager !== 'object') reject();
      node('playback.owner', manager);
      builder.primitiveList(
        'document.location',
        doc.URL,
        doc.baseURI,
        doc.title,
        doc.visibilityState,
        doc.readyState,
      );
      builder.primitiveList(
        'view.viewport',
        view.innerWidth,
        view.innerHeight,
        view.devicePixelRatio,
      );
      if (doc.activeElement) node('document.focus', doc.activeElement);
      if (root.activeElement) node('shadow.focus', root.activeElement);
      const snapshot = own(owner, 'resourceSnapshot');
      plain(snapshot);
      const pageIdentity = own(owner, 'resourcePageIdentity');
      if (typeof pageIdentity !== 'string' || pageIdentity !== siteMediaRouteKey(doc.URL)) reject();
      for (const [snapshotKey, ownerKey] of [
        ['pageIdentity', 'resourcePageIdentity'],
        ['navigationEpoch', 'resourceNavigationEpoch'],
        ['mediaEpoch', 'resourceMediaEpoch'],
        ['sequence', 'resourceAcceptedSequence'],
      ] as const) {
        const descriptor = Object.getOwnPropertyDescriptor(snapshot, snapshotKey);
        if (
          descriptor &&
          (!Object.hasOwn(descriptor, 'value') ||
            (descriptor.value !== undefined && descriptor.value !== own(owner, ownerKey)))
        )
          reject();
      }
      // The separate YouTube task renderer/subscription domain is not covered
      // by the Bilibili/general product controls observed here.
      if (Object.hasOwn(snapshot, 'youtube')) reject();
      if (!['idle', 'loading', 'ready', 'error'].includes(own(snapshot, 'status') as string))
        reject();
      const products = own(snapshot, 'products');
      dense(products, 256);
      const productsByKey = new Map<string, Record<string, unknown>>();
      for (let index = 0; index < products.length; index++) {
        const product = own(products, String(index));
        plain(product);
        const id = own(product, 'id');
        if (typeof id !== 'string' || !id) reject();
        const render = Object.getOwnPropertyDescriptor(product, 'renderKey');
        if (render && !Object.hasOwn(render, 'value')) reject();
        const key =
          typeof render?.value === 'string' && render.value.trim() ? render.value.trim() : id;
        if (productsByKey.has(key)) reject();
        productsByKey.set(key, product);
        const options = own(product, 'options');
        dense(options, 16);
        const qualities = Object.getOwnPropertyDescriptor(product, 'qualities');
        if (qualities && !Object.hasOwn(qualities, 'value')) reject();
        if (qualities?.value !== undefined) dense(qualities.value, 256);
      }
      const intents = own(owner, 'resourceQualitySelections');
      if (
        intents === null ||
        typeof intents !== 'object' ||
        Object.getPrototypeOf(intents) !== Map.prototype
      )
        reject();
      const sizeGetter = Object.getOwnPropertyDescriptor(Map.prototype, 'size')?.get;
      if (!sizeGetter || Reflect.apply(sizeGetter, intents, []) > 512) reject();
      node('quality.intent-map', intents);
      let intentCount = 0;
      const intentEntries: Array<[unknown, unknown]> = [];
      for (const [key, intent] of Reflect.apply(Map.prototype.entries, intents, []) as Iterable<
        [unknown, unknown]
      >) {
        if (++intentCount > 512 || typeof key !== 'string') reject();
        plain(intent);
        value('quality.intent.key', key);
        value('quality.intent.data', intent);
        node('quality.intent.identity', intent);
        intentEntries.push([key, intent]);
      }
      value('quality.intent.count', intentCount);
      if (!PosterAdmission.idle(own(owner, 'posterAdmission'))) reject();
      const failed = own(owner, 'failedPosterUrls');
      if (
        failed === null ||
        typeof failed !== 'object' ||
        Object.getPrototypeOf(failed) !== Set.prototype
      )
        reject();
      const setSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size')?.get;
      if (!setSize || Reflect.apply(setSize, failed, []) > 512) reject();
      node('poster.failed-set', failed);
      let failureCount = 0;
      const failedValues: unknown[] = [];
      for (const url of Reflect.apply(Set.prototype.values, failed, []) as Iterable<unknown>) {
        if (++failureCount > 512 || typeof url !== 'string') reject();
        value('poster.failed', url);
        failedValues.push(url);
      }
      value('poster.failed-count', failureCount);
      const cache = own(owner, 'cacheSnapshot');
      plain(cache);
      // defaultCacheSnapshot.message is a legitimate accessor, but is NOT read
      // by renderLauncherStatus. Observe exactly its three launcher inputs.
      for (const field of ['status', 'progressRatio', 'capturedBytes'])
        value('launcher.cache.' + field, own(cache, field));
      const readinessMethod = own(expectedPrototype, 'readResourceWorkflowReadiness');
      if (typeof retainedReadiness !== 'function' || readinessMethod !== retainedReadiness)
        reject();
      const readiness: unknown = Reflect.apply(retainedReadiness, owner, []);
      plain(readiness);
      const local = own(readiness, 'local');
      plain(local);
      if (
        own(readiness, 'complete') !== false ||
        own(local, 'known') !== true ||
        own(local, 'settled') !== true
      )
        reject();
      value('resource.workflow', readiness);
      const clock = Date.now();
      if (!finite(clock) || clock < 0 || (previousClock !== undefined && clock < previousClock))
        reject();
      previousClock = clock;
      node('clock.reader', Date.now);
      for (const [label, data, timeKey] of [
        ['direct', own(owner, 'downloadActivity'), 'updatedAt'],
        ['merge', own(owner, 'mergeDockView'), 'mergeTerminalAt'],
      ] as const) {
        if (data === undefined) {
          value(label + '.terminal-recent', false);
          continue;
        }
        plain(data);
        const state = own(data, 'state');
        const terminal = ['completed', 'failed', 'cancelled'].includes(state as string);
        const started = timeKey === 'mergeTerminalAt' ? own(owner, timeKey) : own(data, timeKey);
        if (!finite(started) || started < 0) reject();
        value(label + '.terminal-recent', terminal && clock < started + 12_000);
      }

      const signatures = own(owner, 'resourceProductRenderSignatures'),
        previews = own(owner, 'previewRenderKeys'),
        images = own(owner, 'previewImages');
      if (
        !signatures ||
        !previews ||
        !images ||
        Object.getPrototypeOf(images) !== WeakMap.prototype ||
        Object.getPrototypeOf(signatures) !== WeakMap.prototype ||
        Object.getPrototypeOf(previews) !== WeakMap.prototype
      )
        reject();
      node('cards.signature-map', signatures as object);
      node('poster.preview-map', previews as object);
      node('poster.image-map', images as object);
      const content = root.querySelector(ROOT_SELECTORS[0]);
      if (!content) reject();
      const visited = new Set<Node>(),
        cards = new Map<string, Element>();
      const weakEntries: Array<[object, object, unknown]> = [];
      let totalNodes = 0;
      const attributes = (element: Element): unknown[] => {
        const list = element.attributes;
        const length = list.length;
        if (!Number.isSafeInteger(length) || length < 0 || length > 256) reject();
        const data: unknown[] = [];
        for (let index = 0; index < length; index++) {
          const item = list.item(index);
          if (!item) reject();
          data.push(item.namespaceURI, item.name, item.value);
        }
        return data;
      };
      const inspect = (element: Element) => {
        builder.primitiveRows('dom.attributes', 3, ...attributes(element));
        builder.primitiveList('dom.scroll', element.scrollTop, element.scrollLeft);
        if (!finite(element.scrollTop) || !finite(element.scrollLeft)) reject();
        const styled = view.getComputedStyle(element);
        node('style.reader', view.getComputedStyle);
        const styles: string[] = [];
        for (const field of STYLE_FIELDS)
          styles.push(field, styled.getPropertyValue(field), styled.getPropertyPriority(field));
        builder.primitiveRows('dom.style', 3, ...styles);
        if (element.namespaceURI === 'http://www.w3.org/1999/xhtml') {
          const html = element as HTMLElement;
          builder.primitiveList(
            'dom.html',
            html.hidden,
            html.inert,
            html.tabIndex,
            html.title,
            html.draggable,
          );
          if (element.localName === 'button') {
            const button = element as HTMLButtonElement;
            builder.primitiveList('dom.button', button.disabled, button.type, button.value);
          }
          if (element.localName === 'input') {
            const input = element as HTMLInputElement;
            builder.primitiveList(
              'dom.input',
              input.type,
              input.value,
              input.checked,
              input.indeterminate,
              input.disabled,
              input.readOnly,
            );
          }
          if (element.localName === 'select') {
            const select = element as HTMLSelectElement;
            builder.primitiveList(
              'dom.select',
              select.value,
              select.selectedIndex,
              select.disabled,
              select.multiple,
            );
          }
          if (element.localName === 'textarea') {
            const area = element as HTMLTextAreaElement;
            builder.primitiveList('dom.textarea', area.value, area.disabled, area.readOnly);
          }
          if (element.localName === 'option') {
            const option = element as HTMLOptionElement;
            builder.primitiveList('dom.option', option.value, option.selected, option.disabled);
          }
          if (element.localName === 'img') {
            const image = element as HTMLImageElement;
            // Static extension logos have no resource-owner load/error work.
            // Still observe their real state, but only the actual poster
            // callbacks require settled completion before this observation.
            if (
              (image.classList.contains('dock-product-poster') ||
                image.classList.contains('merge-summary-poster')) &&
              !image.complete
            )
              reject();
            builder.primitiveList(
              'dom.image',
              image.currentSrc,
              image.complete,
              image.naturalWidth,
              image.naturalHeight,
            );
          }
          if (html.dataset.artworkStatus === 'loading') reject();
          if (
            html.dataset.action &&
            content.contains(html) &&
            ![
              'download-product',
              'toggle-product-menu',
              'toggle-variant-select',
              'select-variant-option',
              'open-cache',
            ].includes(html.dataset.action)
          )
            reject();
          if (html.classList.contains('dock-product')) {
            const key = html.dataset.productId;
            if (!key || !productsByKey.has(key) || cards.has(key)) reject();
            cards.set(key, html);
            const signature = Reflect.apply(WeakMap.prototype.get, signatures, [html]);
            if (typeof signature !== 'string') reject();
            value('card.render-cache', signature);
            weakEntries.push([signatures as object, html, signature]);
            const product = productsByKey.get(key)!;
            const grant = Object.getOwnPropertyDescriptor(product, 'grantToken');
            if (grant && !Object.hasOwn(grant, 'value')) reject();
            const expected =
              typeof grant?.value === 'string' && grant.value.trim()
                ? grant.value.trim()
                : own(product, 'id');
            if (html.dataset.grantToken !== expected) reject();
          }
          if (html.classList.contains('dock-product-preview')) {
            const previewKey = Reflect.apply(WeakMap.prototype.get, previews, [html]);
            if (typeof previewKey !== 'string') reject();
            value('poster.render-cache', previewKey);
            weakEntries.push([previews as object, html, previewKey]);
            const image = Reflect.apply(WeakMap.prototype.get, images, [html]);
            const posters = html.querySelectorAll('.dock-product-poster');
            if (image === undefined ? posters.length !== 0 :
                posters.length !== 1 || posters[0] !== image || image.parentElement !== html)
              reject();
            weakEntries.push([images as object, html, image]);
          }
          if (
            html.dataset.action === 'download-product' ||
            html.dataset.action === 'toggle-product-menu'
          ) {
            const card = html.closest<HTMLElement>('.dock-product');
            if (!card || html.dataset.productId !== card.dataset.productId) reject();
          }
        }
      };
      const walk = (start: Node, depth = 0): void => {
        if (visited.has(start)) return;
        if (depth > 64 || ++totalNodes > 2048 || start.ownerDocument !== doc || !start.isConnected)
          reject();
        visited.add(start);
        node('dom.node', start);
        builder.primitiveList('dom.node-data', start.nodeType, start.nodeName, start.nodeValue);
        if (start.parentNode) node('dom.parent', start.parentNode);
        if (start.previousSibling) node('dom.previous', start.previousSibling);
        if (start.nextSibling) node('dom.next', start.nextSibling);
        if (start.nodeType === 1) inspect(start as Element);
        let child = start.firstChild;
        while (child) {
          if (visited.has(child) || child.parentNode !== start) reject();
          const next = child.nextSibling;
          walk(child, depth + 1);
          child = next;
        }
      };
      inspect(host);
      for (const selector of ROOT_SELECTORS) {
        const element = root.querySelector(selector);
        if (!element) reject();
        node('dom.root.' + selector, element);
        walk(element);
      }
      let parent: Element | null = content.parentElement;
      let ancestors = 0;
      while (parent) {
        if (++ancestors > 64) reject();
        node('dom.ancestor', parent);
        inspect(parent);
        parent = parent.parentElement;
      }
      parent = host.parentElement;
      while (parent) {
        if (++ancestors > 128) reject();
        node('host.ancestor', parent);
        inspect(parent);
        parent = parent.parentElement;
      }
      const cardOrder = [...cards.keys()];
      if (
        cardOrder.length !== productsByKey.size ||
        [...productsByKey.keys()].some((key, index) => cardOrder[index] !== key)
      )
        reject();
      const lists = content.querySelectorAll('.product-list');
      if (productsByKey.size) {
        if (lists.length !== 1) reject();
        const children = lists[0]!.children;
        if (children.length !== productsByKey.size) reject();
        const cardElements = new Set(cards.values());
        let childCount = 0;
        for (const child of children) {
          // A replaced iterator may repeat/omit a real child. Bound it by the
          // independently observed indexed collection, not only by node visits.
          if (
            childCount >= productsByKey.size ||
            children.item(childCount) !== child ||
            !child.classList.contains('dock-product') ||
            !cardElements.has(child)
          )
            reject();
          childCount++;
        }
        if (childCount !== productsByKey.size || children.length !== childCount) reject();
      } else if (lists.length) reject();
      builder.primitiveList('dom.card-order', ...cardOrder);
      const sameDescriptors = (
        source: object,
        originalKeys: readonly PropertyKey[],
        descriptors: readonly (PropertyDescriptor | undefined)[],
      ) => {
        const latestKeys = Reflect.ownKeys(source);
        if (
          latestKeys.length !== originalKeys.length ||
          latestKeys.some((key, index) => key !== originalKeys[index])
        )
          reject();
        for (let index = 0; index < originalKeys.length; index++) {
          const before = descriptors[index],
            after = Object.getOwnPropertyDescriptor(source, originalKeys[index]!);
          if (
            !before ||
            !after ||
            !Object.hasOwn(before, 'value') ||
            !Object.hasOwn(after, 'value') ||
            !Object.is(before.value, after.value) ||
            before.enumerable !== after.enumerable ||
            before.writable !== after.writable ||
            before.configurable !== after.configurable
          )
            reject();
        }
      };
      sameDescriptors(owner, keys, ownerDescriptors);
      sameDescriptors(expectedPrototype, methods, methodDescriptors);
      if (
        Reflect.apply(sizeGetter, intents, []) !== intentEntries.length ||
        Reflect.apply(setSize, failed, []) !== failedValues.length
      )
        reject();
      let intentIndex = 0;
      for (const [key, intent] of Reflect.apply(Map.prototype.entries, intents, []) as Iterable<
        [unknown, unknown]
      >) {
        if (
          intentIndex >= intentEntries.length ||
          !Object.is(key, intentEntries[intentIndex]![0]) ||
          intent !== intentEntries[intentIndex]![1]
        )
          reject();
        intentIndex++;
      }
      let failedIndex = 0;
      for (const url of Reflect.apply(Set.prototype.values, failed, []) as Iterable<unknown>) {
        if (failedIndex >= failedValues.length || !Object.is(url, failedValues[failedIndex++]))
          reject();
      }
      for (const [map, key, data] of weakEntries)
        if (!Object.is(Reflect.apply(WeakMap.prototype.get, map, [key]), data)) reject();
      if (
        Object.getPrototypeOf(owner) !== expectedPrototype ||
        Object.getPrototypeOf(expectedPrototype) !== expectedParent
      )
        reject();
      if (token.reentered) reject();
    };
    const builder = createConsumerObservationBuilder();
    capture(builder);
    const first = builder.finish();
    if (!first.complete || token.reentered) return incomplete();
    return matchesConsumerObservation(first, capture) && !token.reentered ? first : incomplete();
  } catch {
    return incomplete();
  } finally {
    activeRead = undefined;
  }
}
