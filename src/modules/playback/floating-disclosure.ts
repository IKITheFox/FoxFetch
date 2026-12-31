/** One geometry for all expandable controls; only the middle point moves. */
export const DISCLOSURE_ICON =
  '<svg class="disclosure-icon" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12 L12 18 L19 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** Animate real block height, retaining native details semantics after settling. */
export class FloatingDisclosureAnimator {
  private readonly running = new Map<
    HTMLDetailsElement,
    { animation: Animation; finish: () => void }
  >();

  constructor(
    private readonly view: Window,
    private readonly onLayout: () => void,
  ) {}

  toggle(details: HTMLDetailsElement): void {
    const summary = details.querySelector<HTMLElement>(':scope > summary');
    const body = summary?.nextElementSibling as HTMLElement | null;
    if (!summary || !body) return;
    const opening = !(details.dataset.expanded == null
      ? details.open
      : details.dataset.expanded === 'true');
    const from = details.open ? body.getBoundingClientRect().height : 0;
    this.running.get(details)?.animation.cancel();
    this.running.delete(details);
    details.open = true;
    details.dataset.expanded = String(opening);
    summary.setAttribute('aria-expanded', String(opening));
    body.style.removeProperty('height');
    const to = opening ? body.getBoundingClientRect().height : 0;
    const settle = () => {
      details.open = opening;
      body.style.removeProperty('height');
      body.style.removeProperty('overflow');
      this.onLayout();
    };
    if (
      !body.animate ||
      this.view.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      Math.abs(to - from) < 1
    ) {
      settle();
      return;
    }
    body.style.height = `${from}px`;
    body.style.overflow = 'clip';
    let animation: Animation;
    try {
      animation = body.animate([{ height: `${from}px` }, { height: `${to}px` }], {
        duration: 320,
        easing: 'cubic-bezier(.22, 1.12, .36, 1)',
        fill: 'forwards',
      });
    } catch (error) {
      // No Animation owner exists yet. Settle the intended native details
      // state so temporary height/clip cannot survive an acquisition failure.
      try {
        settle();
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          'Disclosure creation and settlement failed',
          { cause: settlementError },
        );
      }
      throw error;
    }
    const finish = (cancelAnimation = true) => {
      if (this.running.get(details)?.animation !== animation) return;
      this.running.delete(details);
      const errors: unknown[] = [];
      try {
        settle();
      } catch (error) {
        errors.push(error);
      }
      if (cancelAnimation)
        try {
          animation.cancel();
        } catch (error) {
          errors.push(error);
        }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Disclosure settlement failed');
    };
    this.running.set(details, { animation, finish });
    // An external cancel rejects finished but must still clear temporary
    // geometry. Old cancellation callbacks cannot settle a newer animation.
    // The rejected animation has already been released; do not cancel it twice.
    try {
      void animation.finished.then(
        () => finish(),
        () => finish(false),
      );
      this.onLayout();
    } catch (error) {
      // Acquisition already succeeded, so a subscription or initial-layout
      // failure must retire its owner before the synchronous error escapes.
      try {
        finish();
      } catch (settlementError) {
        throw new AggregateError(
          [error, settlementError],
          'Disclosure initialization and settlement failed',
          { cause: settlementError },
        );
      }
      throw error;
    }
  }

  finish(): void {
    const errors: unknown[] = [];
    for (const { finish } of [...this.running.values()]) {
      try {
        finish();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Disclosure cleanup failed');
  }
}
