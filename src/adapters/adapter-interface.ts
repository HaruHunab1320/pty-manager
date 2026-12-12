import type { CLIAdapter as Adapter, ParsedOutput } from 'adapter-types';

export interface CLIAdapter extends Adapter {
  /**
   * Opt in to strict reply detection at confirmed turn boundaries. After an
   * answer is submitted, return a complete, nonempty response/answer or a
   * distinct question. Without this method, parseOutput can flag a question
   * and the legacy boundary may complete on nonblank raw output alone.
   * Parse the latest assistant message from the raw detection window, excluding
   * prompts, echoed input and terminal chrome. A complete empty result identifies
   * a redraw. Return null or an incomplete result for unrecognized/partial data.
   * A replayed question must have the same canonical content as the original.
   */
  parseTurnOutput?(output: string): ParsedOutput | null;
}
