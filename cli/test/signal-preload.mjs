// Loaded into a `cha7` child process by the tests (node --import): it raises a
// signal inside the process, since a test cannot press Ctrl+C in a child on
// every system. Never part of the program.
//
//   CHA7_TEST_SIGNAL      SIGINT or SIGTERM
//   CHA7_TEST_SIGNAL_ON   raise it shortly after this text appears on stderr
//
// When it is raised, the line "signal-sent <time in ms>" goes to stderr.

const signal = process.env.CHA7_TEST_SIGNAL;
const on = process.env.CHA7_TEST_SIGNAL_ON;
if (signal && on) {
  const write = process.stderr.write.bind(process.stderr);
  const timer = setTimeout;
  let seen = '';
  let sent = false;
  process.stderr.write = (chunk, ...rest) => {
    if (!sent) {
      seen = (seen + String(chunk)).slice(-4000);
      if (seen.includes(on)) {
        sent = true;
        timer(() => {
          write(`signal-sent ${Date.now()}\n`);
          process.emit(signal, signal);
        }, 300);
      }
    }
    return write(chunk, ...rest);
  };
}
