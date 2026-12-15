// Interactive prompts of setup.js. Plain questions use node:readline; a hidden answer (a password) is read here, in raw
// mode, without touching any private readline method: on Node 26 `rl._writeToOutput` is gone from the promises
// interface, so muting it silently stopped working and the password was echoed. Node built-ins only.
import { createInterface } from 'node:readline/promises';
import { StringDecoder } from 'node:string_decoder';

const INTERRUPTED = 'Input interrupted';

/**
 * Reads one line from a TTY without echoing it. The label is printed, the typed characters never are, and a newline
 * follows the answer. Enter (CR or LF) ends the input; Backspace (DEL or BS) removes the last character; Ctrl-C
 * rejects with "Input interrupted"; Ctrl-D does the same on an empty line (it is ignored otherwise); end of input
 * rejects too. Other control characters and escape sequences (arrow keys, bracketed paste markers) are ignored; a
 * pasted chunk of many characters and UTF-8 text work. The answer is not trimmed. Raw mode is restored on every path.
 * A caller must have no readline interface open on `stdin` meanwhile (readline would handle the same keys).
 */
export function readHidden(label, { stdin, stdout }) {
  if (typeof stdin.setRawMode !== 'function') {
    return Promise.reject(new Error('Cannot read a hidden input: this terminal has no raw mode. Run the command in a real terminal or pass the password through ADMIN_PASSWORD.'));
  }
  return new Promise((resolve, reject) => {
    const wasRaw = !!stdin.isRaw;
    try {
      stdin.setRawMode(true);
    } catch (err) {
      reject(new Error(`Cannot read a hidden input: raw mode is not available (${err.message}).`));
      return;
    }
    const decoder = new StringDecoder('utf8');
    let chars = []; // code points, so Backspace removes a whole character
    let esc = null; // null, 'esc' (after ESC), 'csi' (ESC [ ... until a final byte), 'ss3' (ESC O + one byte)
    let done = false;

    const finish = (err) => {
      if (done) return;
      done = true;
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onError);
      try { stdin.setRawMode(wasRaw); } catch { /* the stream is gone anyway */ }
      stdin.pause();
      stdout.write('\n');
      if (err) reject(err); else resolve(chars.join(''));
    };
    const onEnd = () => finish(new Error(INTERRUPTED));
    const onError = (err) => finish(err);
    const onData = (chunk) => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      for (const ch of text) { // iterates code points
        if (done) return;
        if (esc === 'esc') { esc = ch === '[' ? 'csi' : ch === 'O' ? 'ss3' : null; continue; }
        if (esc === 'csi') { if (ch >= '@' && ch <= '~') esc = null; continue; }
        if (esc === 'ss3') { esc = null; continue; }
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\x03') return finish(new Error(INTERRUPTED));
        if (ch === '\x04') { if (chars.length === 0) return finish(new Error(INTERRUPTED)); continue; }
        if (ch === '\x7f' || ch === '\b') { chars.pop(); continue; }
        if (ch === '\x1b') { esc = 'esc'; continue; }
        if (ch < ' ' || (ch >= '\x80' && ch < '\xa0')) continue; // other control characters
        chars.push(ch);
      }
    };

    stdout.write(label);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onError);
    stdin.resume();
  });
}

/**
 * The prompts of an interactive setup session: `ask(label, def)` for the wizard and `prompt(label, {hidden, def})` for
 * modules. A readline interface exists only while a plain question is asked; a hidden question closes it first, reads
 * raw input itself and the interface is created again for the next plain question, so the two kinds mix freely.
 */
export function createPrompter({ stdin, stdout }) {
  let current = null; // { rl, closed, releasing }

  const open = () => {
    const rl = createInterface({ input: stdin, output: stdout });
    const entry = { rl, releasing: false };
    // An unexpected close (Ctrl-C, Ctrl-D, end of input) ends the question with an error.
    entry.closed = new Promise((_, reject) => rl.once('close', () => { if (!entry.releasing) reject(new Error(INTERRUPTED)); }));
    entry.closed.catch(() => {}); // the rejection is only handled inside race
    return entry;
  };
  const release = () => {
    if (!current) return;
    current.releasing = true;
    current.rl.close();
    current = null;
  };
  const question = async (text) => {
    current ??= open();
    return Promise.race([current.rl.question(text), current.closed]);
  };

  return {
    ask: async (label, def) => (await question(`${label} [${def}]: `)).trim(),
    prompt: async (label, { hidden = false, def } = {}) => {
      const text = def === undefined ? `${label}: ` : `${label} [${def}]: `;
      let answer;
      if (hidden) {
        release();
        answer = await readHidden(text, { stdin, stdout }); // not trimmed: the login form does not trim it either
      } else {
        answer = (await question(text)).trim();
      }
      return answer === '' && def !== undefined ? def : answer;
    },
    close: release,
  };
}
