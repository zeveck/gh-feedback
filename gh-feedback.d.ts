/**
 * Type definitions for <gh-feedback> Web Component.
 *
 * @see https://github.com/zeveck/gh-feedback
 */

export type FeedbackType = 'bug' | 'feature' | 'question' | 'ui' | 'docs' | 'performance';
export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type TriggerStyle = 'fab' | 'button' | 'link' | 'none';
export type Position = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
export type Theme = 'light' | 'dark';
export type IconName = 'chat' | 'bug' | 'megaphone' | 'lightbulb' | 'pencil' | 'flag' | 'memo' | 'none';
export type Size = 'sm' | 'md' | 'lg' | (string & {});
export type Mode = 'link' | 'proxy' | 'direct';

export interface SubmitDetail {
  title: string;
  type: FeedbackType;
  description: string;
  labels: string[];
  repo: string;
  mode: Mode;
  severity?: Severity;
  /** Link mode: the pre-filled new-issue URL about to open. */
  url?: string;
}

export interface FiledDetail {
  issueNumber: number;
  issueUrl: string;
}

export interface OpenedDetail {
  /** The pre-filled GitHub new-issue URL. */
  url: string;
  /** False if the browser blocked the new tab (the popup then shows a link). */
  opened: boolean;
  /** True if the screenshot was copied to the clipboard. */
  screenshotCopied: boolean;
}

export interface ErrorDetail {
  error: string;
}

export interface GhFeedbackEventMap {
  'gh-feedback:submit': CustomEvent<SubmitDetail>;
  'gh-feedback:filed': CustomEvent<FiledDetail>;
  'gh-feedback:error': CustomEvent<ErrorDetail>;
  'gh-feedback:opened': CustomEvent<OpenedDetail>;
  /** The popup opened. */
  'gh-feedback:open': CustomEvent<null>;
  /** The popup closed. */
  'gh-feedback:close': CustomEvent<null>;
  /** Speaking (the voice attribute) started or stopped. */
  'gh-feedback:voice': CustomEvent<{ listening: boolean }>;
}

export declare class GhFeedback extends HTMLElement {
  static readonly observedAttributes: string[];

  /** GitHub token set via JS property (avoids DOM exposure). */
  token: string | null;

  /**
   * Optional callback that returns key-value context to attach to the filed issue.
   * Called at submission time. Errors in the callback are silently ignored.
   */
  getContext: (() => Record<string, string | number | boolean>) | null;

  /**
   * Link mode (and proxy mode with send-screenshot): optional callback returning a screenshot (Blob or data:image URL,
   * or a Promise of one). Called when the popup opens, before it is drawn.
   * Errors and null are ignored.
   */
  getScreenshot: (() => Blob | string | null | Promise<Blob | string | null>) | null;

  /**
   * Link mode: optional function that opens the pre-filled issue URL itself,
   * instead of window.open(). Return true (or a Promise of true) if it opened.
   * For app shells (such as Electron) where window.open() opens the system
   * browser but returns null.
   */
  openLink: ((url: string) => boolean | Promise<boolean>) | null;

  /** True while the feedback popup is open. */
  readonly isOpen: boolean;

  /** Open the feedback popup programmatically (if already open, focuses it). */
  open(): void;

  /** Close the feedback popup programmatically. */
  close(): void;

  /** Toggle the feedback popup open/closed. */
  toggle(): void;

  /** Whether the form offers speaking: the voice attribute, in a browser that can. */
  readonly canSpeak: boolean;

  /** True while it's listening. */
  readonly isListening: boolean;

  /** Start listening (the popup must be open); false if it can't. */
  startVoice(): boolean;

  /** Stop listening, keeping what was heard. */
  stopVoice(): void;

  addEventListener<K extends keyof GhFeedbackEventMap>(
    type: K,
    listener: (this: GhFeedback, ev: GhFeedbackEventMap[K]) => void,
    options?: boolean | AddEventListenerOptions,
  ): void;
  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;

  removeEventListener<K extends keyof GhFeedbackEventMap>(
    type: K,
    listener: (this: GhFeedback, ev: GhFeedbackEventMap[K]) => void,
    options?: boolean | EventListenerOptions,
  ): void;
  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ): void;
}

declare global {
  interface HTMLElementTagNameMap {
    'gh-feedback': GhFeedback;
  }
}
