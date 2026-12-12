import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CLIAdapter } from '../src/adapters/adapter-interface';
import { PTYSession } from '../src/pty-session';

const question = 'Which seat count should the booking retain?';
const followup = 'Which date should the booking use?';
const footer = '\n\n✻ Cooked for 1s\n❯ \n';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

type Internals = {
  _status: string;
  outputBuffer: string;
  setupEventHandlers(): void;
  processOutputBuffer(): void;
  onStallTimerFired(): void;
  ptyProcess: { write: ReturnType<typeof vi.fn>; kill(): void };
};

// The adapter contract separates semantic parsing from the end-of-turn signal.
// A newline/question mark alone is deliberately not completion evidence.
function setup() {
  const adapter: CLIAdapter = {
    adapterType: 'test',
    displayName: 'Test',
    autoResponseRules: [],
    getCommand: () => 'unused',
    getArgs: () => [],
    getEnv: () => ({}),
    detectLogin: () => ({ required: false }),
    detectReady: () => false,
    detectExit: () => ({ exited: false }),
    detectBlockingPrompt: () => ({ detected: false }),
    detectTaskComplete: (output) => output.endsWith(footer),
    parseOutput: (output) =>
      output.trim()
        ? {
            type: 'response',
            content: output.replace(footer, '').trim(),
            isComplete: output.includes('\n'),
            isQuestion: [question, followup].some(text => output.includes(text)),
          }
        : null,
    // This fixture's protocol has recognizable question/reply lines. Its
    // general streaming parser above also returns arbitrary terminal text.
    parseTurnOutput(output) {
      const content = output.replace(footer, '').trim();
      if (content === 'Working') {
        return { type: 'response', content, isComplete: false, isQuestion: false };
      }
      if (content === '❯' || content === 'input: 4') {
        return { type: 'response', content: '', isComplete: true, isQuestion: false };
      }
      if (content && content !== question && content !== followup && !content.startsWith('Fixed')) return null;
      return this.parseOutput(output.endsWith('\n') ? output : output + '\n');
    },
    getPromptPattern: () => /❯\s*$/,
    formatInput: (input) => input,
    validateInstallation: async () => ({ installed: true }),
  };
  const session = new PTYSession(
    adapter,
    { name: 'test', type: 'test' },
    logger,
    false,
  );
  const state = session as unknown as Internals;
  state._status = 'busy';
  state.ptyProcess = { write: vi.fn(), kill() {} };
  const events = {
    complete: vi.fn(),
    question: vi.fn(),
    message: vi.fn(),
    blocking: vi.fn(),
    auth: vi.fn(),
    ready: vi.fn(),
  };
  session.on('task_complete', events.complete);
  session.on('question', events.question);
  session.on('message', events.message);
  session.on('blocking_prompt', events.blocking);
  session.on('auth_required', events.auth);
  session.on('ready', events.ready);
  const output = (text: string) => {
    state.outputBuffer = text;
    state.processOutputBuffer();
  };
  const onData = vi.fn();
  const onExit = vi.fn();
  Object.assign(state.ptyProcess, { onData, onExit });
  state.setupEventHandlers();
  const data = (chunk: string) => onData.mock.calls[0][0](chunk);
  const exit = () => onExit.mock.calls[0][0]({ exitCode: 0 });
  return { session, state, adapter, events, output, data, exit };
}

const endings = {
  debounce: (x: ReturnType<typeof setup>) => {
    x.output(question + footer);
    vi.advanceTimersByTime(1501);
  },
  stall: (x: ReturnType<typeof setup>) => {
    x.state.outputBuffer = question + footer;
    x.state.onStallTimerFired();
  },
  hook: (x: ReturnType<typeof setup>) => {
    x.state.outputBuffer = question + '\n';
    x.session.notifyHookEvent('task_complete');
  },
  classifier: (x: ReturnType<typeof setup>) => {
    x.state.outputBuffer = question + '\n';
    x.session.handleStallClassification({ state: 'task_complete' });
  },
};

describe('question-aware turn completion', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  for (const [name, end] of Object.entries(endings)) {
    it(`${name}: delivers the question before clearing, without completing the task`, () => {
      const x = setup();
      end(x);
      expect(x.events.question.mock.calls).toEqual([[question]]);
      expect(x.events.message).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'outbound', content: question }),
      );
      expect(x.events.complete).not.toHaveBeenCalled();
      expect(x.events.ready).not.toHaveBeenCalled();
      expect(x.session.status).toBe('ready');
      expect(x.session.getOutputBuffer()).toBe('');
    });
  }

  it('treats a confirmed hook boundary as the end of an unterminated question line', () => {
    const x = setup();
    const parse = x.adapter.parseOutput;
    x.adapter.parseOutput = (output) =>
      output.includes('\n') ? parse(output) : null;
    x.state.outputBuffer = question;
    x.session.notifyHookEvent('task_complete');
    expect(x.events.question.mock.calls).toEqual([[question]]);
    expect(x.events.complete).not.toHaveBeenCalled();
  });

  it('allows a synchronous question handler to answer without retaining a stale pending flag', () => {
    const x = setup();
    x.session.on('question', () => x.session.send('4'));
    endings.debounce(x);
    vi.advanceTimersByTime(100);
    x.output('Fixed.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete).toHaveBeenCalledOnce();
  });

  it('does not parse a streamed question until the completion signal settles', () => {
    const x = setup();
    x.output(question + '\n');
    vi.advanceTimersByTime(2000);
    expect(x.events.question).not.toHaveBeenCalled();
    expect(x.events.complete).not.toHaveBeenCalled();
    expect(x.session.getOutputBuffer()).toBe(question + '\n');
    x.output(question + footer);
    vi.advanceTimersByTime(1499);
    expect(x.events.question).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(x.events.question).toHaveBeenCalledOnce();
  });

  it('deduplicates redraw and repeated completion until send answers the question', () => {
    const x = setup();
    endings.debounce(x);
    x.output(question + footer);
    x.session.notifyHookEvent('task_complete');
    vi.advanceTimersByTime(2000);
    expect(x.events.question).toHaveBeenCalledOnce();
    expect(x.events.complete).not.toHaveBeenCalled();
    x.session.send('Keep the requested seat count.');
    vi.advanceTimersByTime(100);
    expect(x.session.status).toBe('busy');
    x.output('Fixed the seat count.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete.mock.calls).toEqual([
      ['Fixed the seat count.' + footer],
    ]);
    x.session.send('Another task');
    vi.advanceTimersByTime(100);
    endings.debounce(x);
    expect(x.events.question).toHaveBeenCalledTimes(2);
  });

  for (const answer of ['write', 'raw', 'keys'] as const) {
    it(`resumes after a submitted ${answer} answer`, () => {
      const x = setup();
      endings.debounce(x);
      if (answer === 'write') x.session.write('4');
      if (answer === 'raw') x.session.writeRaw('4\r');
      if (answer === 'keys') {
        x.session.writeRaw('4');
        x.session.sendKeys('enter');
      }
      expect(x.session.status).toBe('busy');
      x.output('Fixed.' + footer);
      vi.advanceTimersByTime(1501);
      expect(x.events.complete).toHaveBeenCalledOnce();
    });
  }

  it('navigation and partial answer text do not release the unanswered question', () => {
    const x = setup();
    endings.debounce(x);
    x.session.writeRaw('4');
    x.session.sendKeys('left');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    expect(x.session.status).toBe('ready');
  });

  for (const [name, end] of Object.entries(endings)) {
    for (const kind of ['permission', 'unknown'] as const) {
      it(`${name}: preserves ${kind} blocker priority over a parsed question`, () => {
        const x = setup();
        x.adapter.detectBlockingPrompt = () => ({
          detected: true,
          type: kind,
          prompt: 'Allow this action?',
          canAutoRespond: false,
        });
        end(x);
        x.session.notifyHookEvent('task_complete');
        expect(x.events.blocking).toHaveBeenCalledOnce();
        expect(x.events.question).not.toHaveBeenCalled();
        expect(x.events.complete).not.toHaveBeenCalled();
        expect(x.session.getOutputBuffer()).toContain(question);
      });
    }
    it(`${name}: preserves login priority even when blocking detection has no result`, () => {
      const x = setup();
      x.adapter.detectLogin = () => ({
        required: true,
        type: 'oauth',
        instructions: 'Sign in',
      });
      end(x);
      expect(x.events.auth).toHaveBeenCalledOnce();
      expect(x.events.question).not.toHaveBeenCalled();
      expect(x.events.complete).not.toHaveBeenCalled();
      expect(x.session.status).toBe('authenticating');
    });
  }

  it('retains normal nonquestion completion output and classifier ready contract', () => {
    const x = setup();
    x.output('Fixed.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete.mock.calls).toEqual([['Fixed.' + footer]]);
    x.state._status = 'busy';
    x.state.outputBuffer = 'Finished\n';
    x.session.handleStallClassification({ state: 'task_complete' });
    expect(x.events.ready).toHaveBeenCalledOnce();
    expect(x.events.complete).toHaveBeenCalledOnce();
  });
  for (const method of ['write', 'writeRaw', 'sendKeys', 'send'] as const) {
    it(`failed ${method} answer retains the unanswered question`, () => {
      const x = setup();
      endings.debounce(x);
      x.state.ptyProcess.write.mockImplementation(() => {
        throw Error('transport write failed');
      });
      expect(() => {
        if (method === 'write') x.session.write('4');
        if (method === 'writeRaw') x.session.writeRaw('4\r');
        if (method === 'sendKeys') x.session.sendKeys('enter');
        if (method === 'send') x.session.send('4');
      }).toThrow('transport write failed');
      x.session.notifyHookEvent('task_complete');
      expect(x.events.complete).not.toHaveBeenCalled();
    });
  }

  it('rejects duplicate old hooks before delayed Enter and before continuation output', () => {
    const x = setup();
    x.session.on('question', () => x.session.send('4'));
    endings.hook(x);
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    x.output('Fixed.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete).toHaveBeenCalledOnce();
  });

  it('fails closed when the delayed Enter write fails', () => {
    const x = setup();
    endings.debounce(x);
    const errors = vi.fn();
    x.session.on('error', errors);
    x.session.send('4');
    x.state.ptyProcess.write.mockImplementation(() => {
      throw Error('Enter failed');
    });
    vi.advanceTimersByTime(100);
    expect(errors).toHaveBeenCalledOnce();
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    x.state.ptyProcess.write.mockReset();
    x.session.send('4');
    vi.advanceTimersByTime(100);
    x.output('Fixed.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete).toHaveBeenCalledOnce();
  });

  it('retains synchronous continuation emitted by a successful Enter write', () => {
    const x = setup();
    endings.debounce(x);
    x.state.ptyProcess.write.mockImplementation((data: string) => {
      if (data === '\r') x.output('Fixed.' + footer);
    });
    x.session.send('4');
    vi.advanceTimersByTime(1700);
    expect(x.events.complete.mock.calls).toEqual([['Fixed.' + footer]]);
  });

  it('waits for response content when the question footer is replayed after Enter', () => {
    const x = setup();
    const append = (chunk: string) =>
      x.output(x.session.getOutputBuffer() + chunk);
    append(question);
    append(footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.question.mock.calls).toEqual([[question]]);

    x.session.send('4');
    vi.advanceTimersByTime(100);
    expect(x.state.ptyProcess.write).toHaveBeenLastCalledWith('\r');
    append(footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete).not.toHaveBeenCalled();
    expect(x.session.status).toBe('busy');

    append('Fixed the seat count.');
    append(footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete.mock.calls).toEqual([['Fixed the seat count.' + footer]]);
    expect(x.events.question).toHaveBeenCalledOnce();
    expect(x.session.status).toBe('ready');
  });

  it('pasted multiline answer text does not count as submission before Enter', () => {
    const x = setup();
    endings.debounce(x);
    x.session.send('Keep 4 seats.\nPreserve the order.');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    x.output('Fixed.' + footer);
    vi.advanceTimersByTime(1501);
    expect(x.events.complete).toHaveBeenCalledOnce();
  });

  for (const method of ['write', 'writeRaw', 'sendKeys'] as const) {
    for (const fails of [false, true]) {
      it(`${method} retires stale permission text only on successful submission (fails=${fails})`, () => {
        const x = setup();
        x.adapter.detectBlockingPrompt = (output) =>
          output.includes('Allow tool access?')
            ? {
                detected: true,
                type: 'permission',
                prompt: 'Allow tool access?',
                canAutoRespond: false,
              }
            : { detected: false };
        x.output('Allow tool access?');
        expect(x.events.blocking).toHaveBeenCalledOnce();
        if (fails)
          x.state.ptyProcess.write.mockImplementation(() => {
            throw Error('write failed');
          });
        const send = () => {
          if (method === 'write') x.session.write('yes');
          if (method === 'writeRaw') x.session.writeRaw('yes\r');
          if (method === 'sendKeys') x.session.sendKeys('enter');
        };
        if (fails) expect(send).toThrow('write failed');
        else send();
        x.state.outputBuffer += '\nFixed.' + footer;
        x.session.notifyHookEvent('task_complete');
        expect(x.events.complete).toHaveBeenCalledTimes(fails ? 0 : 1);
      });
    }
  }
  for (const fails of [false, true]) {
    it(`navigation retires stale menu text only after a successful key write (fails=${fails})`, () => {
      const x = setup();
      x.adapter.detectBlockingPrompt = (output) =>
        output.includes('Menu: Esc to close')
          ? {
              detected: true,
              type: 'unknown',
              prompt: 'Menu: Esc to close',
              canAutoRespond: false,
            }
          : { detected: false };
      x.output('Menu: Esc to close');
      expect(x.events.blocking).toHaveBeenCalledOnce();
      if (fails)
        x.state.ptyProcess.write.mockImplementation(() => {
          throw Error('key failed');
        });
      if (fails)
        expect(() => x.session.sendKeys('escape')).toThrow('key failed');
      else x.session.sendKeys('escape');
      x.state.outputBuffer += '\nFixed.' + footer;
      x.session.notifyHookEvent('task_complete');
      expect(x.events.complete).toHaveBeenCalledTimes(fails ? 0 : 1);
    });
  }

  for (const redraw of ['❯ ', question + footer, 'input: 4', 'Working', 'unknown paint']) {
    it(`keeps the submitted question fenced for ${JSON.stringify(redraw)}`, () => {
      const x = setup();
      endings.hook(x);
      x.session.write('4');
      x.data(redraw);
      x.session.notifyHookEvent('task_complete');
      expect(x.events.complete).not.toHaveBeenCalled();
      expect(x.events.question.mock.calls).toEqual([[question]]);
      expect(x.session.status).toBe('busy');
      if (redraw === 'Working' || redraw === 'unknown paint') {
        expect(x.session.getOutputBuffer()).toBe(redraw);
      } else {
        x.data('Fixed.');
        x.session.notifyHookEvent('task_complete');
        expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
      }
    });
  }

  for (const key of ['Enter', 'Return', 'ctrl+m', 'ctrl+j']) {
    it(`submits ${key} only outside a streaming raw paste`, () => {
      const x = setup();
      endings.hook(x);
      x.session.writeRaw('\x1b[20');
      x.session.writeRaw('0~4');
      x.session.writeRaw('\nseats');
      x.session.sendKeys(key);
      expect(x.session.status).toBe('ready');
      x.session.writeRaw('\x1b[2');
      x.session.writeRaw('01~');
      x.session.sendKeys(key);
      expect(x.session.status).toBe('busy');
      x.data('Fixed.');
      x.session.notifyHookEvent('task_complete');
      expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
    });
  }

  it('recognizes a raw paste and trailing Enter in the same write', () => {
    const x = setup();
    endings.hook(x);
    x.session.writeRaw('\x1b[200~4\nseats\x1b[201~\r');
    expect(x.session.status).toBe('busy');
  });

  it('handles a synchronous hook-only reply during the delayed Enter', () => {
    const x = setup();
    delete x.adapter.detectTaskComplete;
    endings.hook(x);
    const statuses: string[] = [];
    x.session.on('status_changed', status => statuses.push(status));
    x.state.ptyProcess.write.mockImplementation((bytes: string) => {
      if (bytes !== '\r') return;
      expect(x.session.status).toBe('busy');
      x.data('Fixed.');
      x.session.notifyHookEvent('task_complete');
    });
    x.session.send('4');
    vi.advanceTimersByTime(5000);
    expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
    expect(statuses).toEqual(['busy', 'ready']);
    expect(x.session.status).toBe('ready');
  });

  it('rolls back a failed delayed Enter including its synchronous hook', () => {
    const x = setup();
    endings.hook(x);
    const errors = vi.fn();
    x.session.on('error', errors);
    x.session.send('4');
    x.data('❯ ');
    x.state.ptyProcess.write.mockImplementationOnce(() => {
      x.data('Fixed.');
      x.session.notifyHookEvent('task_complete');
      throw Error('write failed');
    });
    vi.advanceTimersByTime(100);
    expect(errors).toHaveBeenCalledOnce();
    expect(x.session.status).toBe('ready');
    expect(x.session.getOutputBuffer()).toBe('❯ Fixed.');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    x.session.write('4');
    x.data('Fixed.');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
  });

  it('skips the delayed Enter after native exit', () => {
    const x = setup();
    endings.hook(x);
    x.session.send('4');
    x.exit();
    const changed = vi.fn();
    x.session.on('status_changed', changed);
    vi.advanceTimersByTime(5000);
    expect(x.state.ptyProcess.write.mock.calls).toEqual([['4']]);
    expect(x.session.status).toBe('stopped');
    expect(changed).not.toHaveBeenCalled();
  });

  for (const optedIn of [true, false]) {
    it(`delivers the full raw pager result across input writes (optedIn=${optedIn})`, () => {
      const x = setup();
      if (!optedIn) delete x.adapter.parseTurnOutput;
      x.adapter.detectBlockingPrompt = output => ({
        detected: output.includes('--More--'), type: 'unknown', prompt: '--More--',
      });
      x.data('\x1b[32mfirst\x1b[0m\r\n--More--');
      vi.advanceTimersByTime(1);
      expect(x.events.blocking).toHaveBeenCalledOnce();
      x.session.sendKeys('space');
      x.data('second\r\n');
      x.session.writeRaw('\r');
      x.data('third\r\n');
      x.session.write('next');
      x.data('last');
      x.session.notifyHookEvent('task_complete');
      expect(x.events.complete.mock.calls).toEqual([['\x1b[32mfirst\x1b[0m\r\n--More--second\r\nthird\r\nlast']]);
    });
  }

  it('keeps a failed split paste close pending until it is written successfully', () => {
    const x = setup();
    endings.hook(x);
    x.session.writeRaw('\x1b[200~4\x1b[20');
    x.state.ptyProcess.write.mockImplementationOnce(() => { throw Error('write failed'); });
    expect(() => x.session.writeRaw('1~\r')).toThrow('write failed');
    x.session.writeRaw('\n');
    expect(x.session.status).toBe('ready');
    x.session.writeRaw('\x1b[201~\r');
    expect(x.session.status).toBe('busy');
  });

  it('replaces the fence when the answer produces a different question', () => {
    const x = setup();
    endings.hook(x);
    x.session.write('4');
    x.data(followup);
    x.session.notifyHookEvent('task_complete');
    expect(x.events.question.mock.calls).toEqual([[question], [followup]]);
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    x.session.write('Tuesday');
    x.data('Fixed.');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
  });

  it('needs a fresh completion boundary when a silent hook precedes reply bytes', () => {
    const x = setup();
    delete x.adapter.detectTaskComplete;
    endings.hook(x);
    x.state.ptyProcess.write.mockImplementationOnce(() => {
      x.session.notifyHookEvent('task_complete');
      x.data('Fixed.');
    });
    x.session.write('4');
    vi.advanceTimersByTime(5000);
    expect(x.session.status).toBe('busy');
    expect(x.events.complete).not.toHaveBeenCalled();
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete.mock.calls).toEqual([['Fixed.']]);
  });

  it('fences a replacement send until its own Enter even with an earlier reply buffered', () => {
    const x = setup();
    endings.hook(x);
    x.session.write('4');
    x.data('Fixed old answer.');
    x.session.send('5');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    x.data('Fixed new answer.');
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete.mock.calls).toEqual([['Fixed new answer.']]);
  });

  it('keeps legacy nonquestion hook output and fences ready-parser questions', () => {
    const x = setup();
    delete x.adapter.parseTurnOutput;
    x.state.outputBuffer = 'Ordinary raw output\n';
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete.mock.calls).toEqual([['Ordinary raw output\n']]);
    x.output(question + '\n');
    expect(x.events.question.mock.calls).toEqual([[question]]);
    x.session.notifyHookEvent('task_complete');
    expect(x.events.complete).toHaveBeenCalledOnce();
  });
});
