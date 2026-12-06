'use client';

import { Button } from '../../primitives/button';
import Hint from '../../primitives/hint';
import { Kbd } from '../../primitives/kbd';
import Loading from '../../primitives/loading';
import { cn } from '../../lib/utils';
import { ArrowUpIcon as ArrowUp, SquareIcon, WaveformIcon } from '@phosphor-icons/react';
import { AnimatePresence, m } from 'motion/react';
import { useTranslations } from '../../i18n';
import { NO_MODEL_AVAILABLE_ACTION_MESSAGE } from '../models/model-availability';
import type { ComposerCall } from '../voice/composer-call';
import { NO_AGENT_ACCESS_MESSAGE } from './composer-agent-access';

const ICON_BUTTON =
  'shrink-0 rounded-full p-0 hit-area-3 z-20 transition-[color,background-color,opacity,scale] active:scale-[0.96] active:duration-(--duration-normal) duration-(--duration-slow) ease-out';

/**
 * Send ⇄ stop ⇄ pending cross-fade. The three states used to be three separate
 * `return`s, so the glyph hard-cut between them on every turn boundary — the
 * most-watched control in the app changing identity with no transition.
 */
const ICON_SWAP = {
  initial: { scale: 0.25, opacity: 0, filter: 'blur(4px)' },
  animate: { scale: 1, opacity: 1, filter: 'blur(0px)' },
  exit: { scale: 0.25, opacity: 0, filter: 'blur(4px)' },
  transition: { type: 'spring', duration: 0.3, bounce: 0 },
} as const;

/**
 * Does the Send slot offer the host's voice call? Only on an empty composer
 * (no text, file, quote or paste) that could otherwise send: no question
 * holds it, and nothing refuses a send (no agent, no model, a disabled or
 * busy composer). Every other state keeps the control it had.
 */
export function offersComposerCall({
  call,
  canSubmit,
  lockForQuestion,
  disabled,
  agentUnavailable,
  modelUnavailable,
}: Pick<SendStopControlProps, 'call' | 'canSubmit' | 'lockForQuestion' | 'disabled' | 'agentUnavailable' | 'modelUnavailable'>): boolean {
  return !!call && !canSubmit && !lockForQuestion && !disabled && !agentUnavailable && !modelUnavailable;
}

export interface SendStopControlProps {
  isSending: boolean;
  isBusy: boolean;
  onStop?: () => void;
  stopDisabled: boolean;
  /**
   * May this viewer stop the running turn (`useSession().canStop`)? In a
   * shared session only the member who started it, the session owner or a
   * project manager may. False shows Send while busy: the message queues.
   */
  canStop?: boolean;
  escCount: number;
  lockForQuestion: boolean;
  questionButtonLabel?: string | null;
  /**
   * A labeled button that submits, shown in place of send AND stop. Set while
   * the composer edits a queued message: the send saves the edit back into
   * the queue, so a busy turn's Stop is not the action on offer.
   */
  submitLabel?: string | null;
  questionCanAct: boolean;
  hasText: boolean;
  canSubmit: boolean;
  submitDisabled: boolean;
  disabled: boolean;
  modelUnavailable: boolean;
  /**
   * The agent roster is empty for this user, so nothing can run this prompt.
   * Outranks `modelUnavailable` in the copy: with no agent, the model is not
   * the thing to go fix.
   */
  agentUnavailable?: boolean;
  /** A selected upload failed. Send is refused until it is retried or removed. */
  attachmentFailed?: boolean;
  /** Why the selected model cannot take the attachments. Send is refused while set. */
  attachmentUnsupported?: string | null;
  /**
   * The host's voice call (flag `voice_call`). With nothing to send, the Send
   * button calls instead: same place, same shape, a waveform for the arrow
   * (`offersComposerCall`). Absent: Send stays as it was.
   */
  call?: ComposerCall;
  onSubmit: () => void;
}

export function SendStopControl({
  isSending,
  isBusy,
  onStop,
  stopDisabled,
  canStop = true,
  escCount,
  lockForQuestion,
  questionButtonLabel,
  submitLabel = null,
  questionCanAct,
  hasText,
  canSubmit,
  submitDisabled,
  disabled,
  modelUnavailable,
  agentUnavailable = false,
  attachmentFailed = false,
  attachmentUnsupported = null,
  call,
  onSubmit,
}: SendStopControlProps) {
  const tI18nComplete = useTranslations('hardcodedUi.i18nComplete');
  const t = useTranslations('threads');
  const tCall = useTranslations('voiceCall');
  const tDesktop = useTranslations('sessionDesktop');
  const tAttachments = useTranslations('hardcodedUi.composerAttachments');
  // One line, the same one the agent picker's tooltip carries — the two
  // controls are refusing for one reason and must not word it two ways.
  const refusal = agentUnavailable
    ? NO_AGENT_ACCESS_MESSAGE
    : modelUnavailable
      ? NO_MODEL_AVAILABLE_ACTION_MESSAGE
      : attachmentFailed
        ? tAttachments('failedBlocksSend')
        : attachmentUnsupported;

  // One button for both: typing turns the waveform into the arrow and
  // clearing turns it back. That swap is keyboard-driven, so it is instant:
  // both glyphs share the `send` key and only busy ⇄ send cross-fades
  // (kortix-brand motion.md, "Never animate a keyboard-initiated action").
  const callOffered = offersComposerCall({
    call,
    canSubmit,
    lockForQuestion,
    disabled,
    agentUnavailable,
    modelUnavailable,
  });
  const callLabel = call?.inCall ? tCall('inCall') : tCall('start');

  const sendButton = (
    <Hint side="top" label={callOffered ? callLabel : (refusal ?? t('sendMessage'))}>
      {/* The span, not the button, carries the tooltip trigger: a disabled
          button takes no pointer events, so the reason the send is off would
          never open — which is exactly the state where the reason matters
          most. */}
      <span className="inline-flex">
        <Button
          size="icon-base"
          disabled={
            callOffered
              ? !!call?.inCall
              : lockForQuestion
                ? (!canSubmit && !questionCanAct) || disabled
                : !canSubmit || submitDisabled
          }
          onClick={callOffered ? () => call?.onCall() : onSubmit}
          // The control's NAME stays "Send message" in every send state. The
          // refusal is a `aria-describedby`-style detail, not an identity —
          // swapping the name for it made a screen reader announce the button
          // as "No agent available", with nothing left saying what it does.
          // Calling is another action, so it is another name.
          aria-label={callOffered ? tCall('start') : t('sendMessage')}
          title={callOffered ? undefined : (refusal ?? undefined)}
          className={ICON_BUTTON}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <m.span key={disabled ? 'busy' : 'send'} className="flex items-center" {...ICON_SWAP}>
              {disabled ? (
                <Loading className="size-3.5 shrink-0" />
              ) : callOffered ? (
                <WaveformIcon weight="bold" className="size-4" />
              ) : (
                <ArrowUp className="size-4" />
              )}
            </m.span>
          </AnimatePresence>
        </Button>
      </span>
    </Hint>
  );

  if (isSending && !lockForQuestion) {
    return (
      <Button size="icon-base" aria-label={t('sending')} disabled className={ICON_BUTTON}>
        <AnimatePresence mode="popLayout" initial={false}>
          <m.span key="pending" className="flex items-center" {...ICON_SWAP}>
            <Loading className="size-4" />
          </m.span>
        </AnimatePresence>
      </Button>
    );
  }

  if (submitLabel && !lockForQuestion) {
    return (
      <Hint side="top" label={refusal ?? submitLabel}>
        <span className="inline-flex">
          <Button
            size="sm"
            disabled={!canSubmit || submitDisabled}
            onClick={onSubmit}
            title={refusal ?? undefined}
            className="hit-area-1 shrink-0 rounded-lg transition-[color,background-color,opacity,scale] duration-(--duration-slow) ease-out active:scale-[0.96] active:duration-(--duration-normal)"
          >
            {submitLabel}
          </Button>
        </span>
      </Hint>
    );
  }

  // Single primary action slot while the session is working: STOP replaces
  // Send/Voice in the exact same position, even if the user begins drafting a
  // follow-up message. Pressing Stop stops the run without sending or erasing
  // that draft.
  if (!isSending && isBusy && canStop && !lockForQuestion) {
    return (
      <div className="relative flex items-center">
        {escCount > 0 && (
          // Progress toward the triple-ESC stop: one pip per press, so the
          // count reads at a glance instead of as a bare "×2".
          <div
            role="status"
            className="animate-in fade-in-0 zoom-in-95 slide-in-from-bottom-2 pointer-events-none absolute right-1/2 bottom-full mb-2 translate-x-1/2 duration-(--duration-normal)"
          >
            <div className="bg-background text-foreground inline-flex w-fit items-center gap-2 rounded-md border px-2 py-1 text-xs whitespace-nowrap">
              <span className="flex items-center gap-1" aria-hidden>
                {[0, 1, 2].map((pip) => (
                  <span
                    key={pip}
                    className={cn(
                      'size-1.5 rounded-full',
                      pip < escCount ? 'bg-foreground' : 'bg-muted-foreground/30',
                    )}
                  />
                ))}
              </span>
              <span className="flex items-center gap-1">
                <Kbd className="h-4 w-auto">{tDesktop('escape')}</Kbd>
                <span className="tabular-nums">
                  {escCount === 1
                    ? tI18nComplete.raw('textb9ef397631ca')
                    : tI18nComplete.raw('text9754e2d14f9e')}
                </span>
              </span>
            </div>
          </div>
        )}
        <Hint
          side="top"
          label={
            <span className="flex items-center gap-2">
              {tI18nComplete.raw('textcae7d57bc067')}
              <span className="flex items-center gap-1 opacity-60">
                <Kbd className="h-4 w-auto">{tDesktop('escape')}</Kbd>
                <span className="tabular-nums">×3</span>
              </span>
            </span>
          }
        >
          <Button
            size="icon-base"
            variant="default"
            aria-label={t('stop')}
            onClick={onStop}
            disabled={stopDisabled || !onStop}
            className={ICON_BUTTON}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <m.span key="stop" className="flex items-center" {...ICON_SWAP}>
                <SquareIcon weight="fill" className="size-4 shrink-0" />
              </m.span>
            </AnimatePresence>
          </Button>
        </Hint>
      </div>
    );
  }

  if (lockForQuestion && questionButtonLabel && !hasText) {
    return (
      <Button
        size="sm"
        disabled={!questionCanAct || disabled}
        onClick={onSubmit}
        className="hit-area-1 shrink-0 rounded-lg transition-[color,background-color,opacity,scale] duration-(--duration-slow) ease-out active:scale-[0.96] active:duration-(--duration-normal)"
      >
        {questionButtonLabel}
      </Button>
    );
  }

  return sendButton;
}
