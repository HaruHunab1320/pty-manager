// Run after building. PTY_CONTRACT_PACKAGE can name an absolute, installed
// package directory to replay the same contracts independently of this checkout.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const installed = process.env.PTY_CONTRACT_PACKAGE;
if (installed && !isAbsolute(installed)) throw new Error('PTY_CONTRACT_PACKAGE must be absolute');
const root = installed ?? fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(join(dirname(root), 'consumer-entry.cjs'));
const pkg = require(join(root, 'package.json'));
const question = 'Which seat count should the booking retain?';
const nextQuestion = 'Which date should the booking use?';
const reply = 'Booking updated.';
const footer = '\r\n\x1b[32mready>\x1b[0m ';
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function fixture(t, PTYSession, mode = 'legacy') {
  t.mock.timers.enable({ apis: ['setImmediate', 'setTimeout'] });
  const adapter = {
    adapterType: 'fixture', displayName: 'Fixture', autoResponseRules: [],
    detectLogin: () => ({ required: false }),
    detectReady: () => false,
    detectExit: () => ({ exited: false }),
    detectBlockingPrompt: () => ({ detected: false }),
    detectTaskComplete: output => output.endsWith(footer),
    parseOutput(output) {
      const content = output.replace(footer, '').trim();
      if (!content || (mode === 'question-only' && content === reply)) return null;
      const isQuestion = mode !== 'none' && [question, nextQuestion].includes(content);
      return {
        type: mode === 'typed-answer' && content === reply ? 'answer' : 'response',
        content, isComplete: output.includes('\n'), isQuestion,
      };
    },
    ...(mode === 'semantic' ? {
      parseTurnOutput(output) {
        const content = output.replace(footer, '').trim();
        if (content === reply || [question, nextQuestion].includes(content)) {
          return { type: 'response', content, isComplete: true, isQuestion: content !== reply };
        }
        if (!content) return { type: 'response', content: '', isComplete: true, isQuestion: false };
        return null;
      },
    } : {}),
    formatInput: input => input,
  };
  const session = new PTYSession(adapter, { name: 'ordinary-fixture', type: 'fixture' }, logger, false);
  const questions = [], completed = [], statuses = [], writes = [], blocking = [], auth = [];
  let data;
  session._status = 'busy';
  session.ptyProcess = {
    write: bytes => writes.push(bytes),
    onData: callback => { data = callback; }, onExit() {},
  };
  session.setupEventHandlers();
  session.on('question', value => questions.push(value));
  session.on('task_complete', value => completed.push(value));
  session.on('status_changed', value => statuses.push(value));
  session.on('blocking_prompt', value => blocking.push(value));
  session.on('auth_required', value => auth.push(value));
  return {
    session, adapter, questions, completed, statuses, writes, blocking, auth,
    data: text => data(text),
    hook: () => session.notifyHookEvent('task_complete'),
    tick: ms => t.mock.timers.tick(ms),
  };
}

for (const format of ['require', 'import']) {
  const entry = join(root, pkg.exports['.'][format]);
  const { PTYSession } = format === 'require' ? require(entry) : await import(pathToFileURL(entry));

  test(`${format}: a normal completion hook keeps an ordinary blocker`, t => {
    const x = fixture(t, PTYSession);
    const marker = 'LOCAL PERMISSION MARKER';
    x.adapter.detectBlockingPrompt = output => output === marker
      ? { detected: true, type: 'permission', prompt: marker, canAutoRespond: false }
      : { detected: false };
    x.data(marker);
    x.hook();
    assert.deepEqual(x.completed, []);
    assert.equal(x.blocking.length, 1);
    assert.deepEqual(x.questions, []);
    assert.equal(x.session.status, 'busy');
    assert.equal(x.session.getOutputBuffer(), marker);
  });

  test(`${format}: a normal completion hook keeps an ordinary login request`, t => {
    const x = fixture(t, PTYSession);
    const marker = 'LOCAL LOGIN MARKER';
    x.adapter.detectLogin = output => ({ required: output === marker });
    x.data(marker);
    x.hook();
    assert.deepEqual(x.completed, []);
    assert.equal(x.auth.length, 1);
    assert.deepEqual(x.questions, []);
    assert.equal(x.session.status, 'authenticating');
    assert.equal(x.session.getOutputBuffer(), marker);
  });

  test(`${format}: a legacy question is not a completed turn`, t => {
    const x = fixture(t, PTYSession);
    x.data(question); x.hook();
    assert.deepEqual(x.questions, [question], 'published-style parseOutput question must be emitted');
    assert.deepEqual(x.completed, []);
    assert.equal(x.session.status, 'ready');
    assert.equal(x.session.getOutputBuffer(), '');
    x.hook();
    assert.deepEqual(x.completed, [], 'an unanswered question survives a duplicate hook');
  });

  for (const boundary of ['hook', 'settled idle']) {
    test(`${format}: a legacy generic reply completes at ${boundary} with raw output`, t => {
      const x = fixture(t, PTYSession);
      x.data(question); x.hook();
      assert.deepEqual(x.questions, [question]);
      x.session.write('4');
      assert.deepEqual(x.writes, ['4\r']);
      x.hook();
      assert.deepEqual(x.completed, [], 'a silent hook after Enter is not a reply');
      const raw = reply + footer;
      assert.equal(x.adapter.parseOutput(raw + '\n').type, 'response');
      x.data(raw);
      if (boundary === 'hook') x.hook();
      else { x.tick(1); x.tick(1501); }
      assert.deepEqual(x.completed, [raw], 'preserve the npm 1.12.3 legacy reply default');
      assert.equal(x.session.status, 'ready');
      assert.equal(x.session.getOutputBuffer(), '');
    });
  }

  test(`${format}: a legacy question-only parser keeps raw reply completion`, t => {
    const x = fixture(t, PTYSession, 'question-only');
    x.data(question); x.hook();
    assert.deepEqual(x.questions, [question]);
    x.session.write('4');
    const raw = reply + footer;
    assert.equal(x.adapter.parseOutput(raw + '\n'), null);
    x.data(raw); x.hook();
    assert.deepEqual(x.completed, [raw], 'npm 1.12.3 did not require the legacy parser to label a reply');
    assert.equal(x.session.status, 'ready');
  });

  for (const paint of ['unknown paint\r\n', 'footer only' + footer, 'answer echo: 4' + footer]) {
    test(`${format}: an opted-in parser cannot certify ${JSON.stringify(paint)} as a reply`, t => {
      const x = fixture(t, PTYSession, 'semantic');
      x.session._status = 'ready';
      x.data(question + '\r\n'); x.tick(1);
      assert.deepEqual(x.questions, [question]);
      x.session.write('4');
      assert.deepEqual(x.writes, ['4\r']);
      x.data(paint); x.hook();
      assert.deepEqual(x.completed, [], 'no semantic evidence of a reply');
      assert.equal(x.session.status, 'busy');
      assert.equal(x.session.getOutputBuffer(), paint, 'unrecognized output remains available to the semantic parser');
    });
  }

  test(`${format}: a legacy explicitly typed answer completes with raw output`, t => {
    const x = fixture(t, PTYSession, 'typed-answer');
    x.session._status = 'ready';
    x.data(question + '\r\n'); x.tick(1);
    assert.deepEqual(x.questions, [question]);
    x.session.write('4');
    x.data(reply + footer); x.hook();
    assert.deepEqual(x.completed, [reply + footer]);
    assert.equal(x.session.status, 'ready');
  });

  test(`${format}: semantic adapter waits through redraw, then asks again and completes`, t => {
    const x = fixture(t, PTYSession, 'semantic');
    x.data(question); x.data(footer); x.tick(1); x.tick(1499);
    assert.deepEqual(x.questions, []);
    x.tick(2);
    assert.deepEqual(x.questions, [question]);
    x.session.send('4'); x.hook();
    assert.deepEqual(x.writes, ['4']);
    assert.deepEqual(x.completed, [], 'Enter has not been written');
    x.tick(100);
    assert.deepEqual(x.writes, ['4', '\r']);
    x.data(footer); x.tick(1); x.tick(1501);
    assert.deepEqual(x.completed, [], 'footer alone is not a reply');
    x.data(nextQuestion); x.hook();
    assert.deepEqual(x.questions, [question, nextQuestion]);
    x.session.writeRaw('Tuesday\r');
    x.data(reply + footer); x.tick(1); x.tick(1501);
    assert.deepEqual(x.completed, [reply + footer]);
    assert.deepEqual(x.statuses, ['ready', 'busy', 'ready', 'busy', 'ready']);
  });

  test(`${format}: adapter with no semantic evidence keeps ordinary raw completion`, t => {
    const x = fixture(t, PTYSession, 'none');
    const raw = '\x1b[32mordinary output?\x1b[0m' + footer;
    x.data(raw); x.hook();
    assert.deepEqual(x.questions, []);
    assert.deepEqual(x.completed, [raw]);
    assert.equal(x.session.getOutputBuffer(), '');
  });
}
