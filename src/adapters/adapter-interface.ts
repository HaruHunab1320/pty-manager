import type { CLIAdapter as Adapter, ParsedOutput } from 'adapter-types';

export interface CLIAdapter extends Adapter {
  /**
   * Supply semantic evidence at a confirmed turn boundary. Without this,
   * parseOutput can flag a question or explicitly return type 'answer'; a
   * generic streaming 'response' is not reply evidence after a question.
   * Parse the latest assistant message from the raw detection window, excluding
   * prompts, echoed input and terminal chrome. A complete empty result identifies
   * a redraw. Return null or an incomplete result for unrecognized/partial data.
   * A replayed question must have the same canonical content as the original.
   */
  parseTurnOutput?(output: string): ParsedOutput | null;
}
