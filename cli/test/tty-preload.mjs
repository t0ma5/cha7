// Loaded into a `cha7 tui` child process by the tests (node --import): it
// makes the child's piped stdin and stdout look like a terminal, so that the
// chat screen runs in a test. The test writes key presses to the child's
// stdin and reads what the child draws from its stdout. Never part of the
// program.
//
//   CHA7_TEST_TTY   "<columns>,<rows>"
//
// Over the process channel (the test spawns the child with one):
//   from the child   { t: 'raw', on }        setRawMode was called
//   to the child     { t: 'resize', cols, rows }
//                    { t: 'signal', name }   raised inside the process, as Ctrl+C in a shell would
//                    { t: 'throw' }          an exception nobody catches

//
// A child of a test never starts a program: `spawn` is replaced by a recorder
// here (nothing is ever opened on the computer the tests run on). With
//   CHA7_TEST_STARTS   a file
// each call is written there as one line of JSON, { cmd, args, shell }.

import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { appendFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const size = /^(\d+),(\d+)$/.exec(process.env.CHA7_TEST_TTY ?? '');
if (size) {
  childProcess.spawn = (cmd, args, options) => {
    const log = process.env.CHA7_TEST_STARTS;
    if (log) appendFileSync(log, JSON.stringify({ cmd, args, shell: options?.shell ?? null }) + '\n');
    const fake = new EventEmitter();
    fake.unref = () => {};
    fake.pid = 0;
    return fake;
  };
  syncBuiltinESMExports();
  const { stdin, stdout } = process;
  stdin.isTTY = true;
  stdin.setRawMode = (on) => {
    if (process.connected) process.send({ t: 'raw', on: !!on });
    return stdin;
  };
  stdout.isTTY = true;
  stdout.columns = Number(size[1]);
  stdout.rows = Number(size[2]);
  process.on('message', (m) => {
    if (m?.t === 'resize') {
      stdout.columns = m.cols;
      stdout.rows = m.rows;
      stdout.emit('resize');
    } else if (m?.t === 'signal') process.emit(m.name, m.name);
    else if (m?.t === 'throw') {
      setTimeout(() => {
        throw new Error('thrown by the test');
      }, 0);
    }
  });
  // The channel to the test must not keep the process alive: it has to end by itself.
  process.channel?.unref();
}
