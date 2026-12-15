// The setup prompts: hidden input in raw mode (never echoed), and mixing it with plain readline questions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readHidden, createPrompter } from '../core/setup/prompt.js';

const tick = () => new Promise((r) => setImmediate(r));

/** A fake terminal: a readable stdin with a raw-mode stub and a capturing stdout. */
function fakeTty() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.rawCalls = [];
  stdin.setRawMode = (mode) => { stdin.rawCalls.push(mode); stdin.isRaw = mode; return stdin; };
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 80;
  let written = '';
  stdout.on('data', (d) => { written += d; });
  return { stdin, stdout, output: () => written };
}

/** Starts a hidden read, feeds the chunks (a Buffer or string each), and returns the promise. */
async function hidden(label, chunks, tty = fakeTty()) {
  const promise = readHidden(label, tty);
  promise.catch(() => {}); // asserted by the caller
  await tick();
  for (const c of chunks) { tty.stdin.write(c); await tick(); }
  return { promise, tty };
}

test('hidden input: the password never reaches the output, the label stays, a newline follows', async () => {
  const { promise, tty } = await hidden('Password: ', ['s3cr', 'et Pass\r']);
  assert.equal(await promise, 's3cret Pass'); // not trimmed, inner space kept
  await tick();
  assert.equal(tty.output(), 'Password: \n');
  assert.deepEqual(tty.stdin.rawCalls, [true, false]);
  assert.equal(tty.stdin.isRaw, false);
});

test('hidden input: Enter as LF works, text after Enter is dropped, leading/trailing spaces stay', async () => {
  const { promise } = await hidden('P: ', ['  pw  \nignored']);
  assert.equal(await promise, '  pw  ');
});

test('hidden input: Backspace (DEL and BS) edits, also across code points', async () => {
  const { promise, tty } = await hidden('P: ', ['abcd\x7f\x7fxy\b', 'é😀\x7fz\x7f\x7f\x7f\x7f\x7f', 'ok\r']);
  assert.equal(await promise, 'ok'); // "abx", then "abxé😀" -> "abxéz" -> five Backspaces empty it
  assert.doesNotMatch(tty.output(), /abc|xy/);
});

test('hidden input: Backspace on an empty line does nothing', async () => {
  const { promise } = await hidden('P: ', ['\x7f\x7fq\r']);
  assert.equal(await promise, 'q');
});

test('hidden input: UTF-8 split across chunks and pasted text', async () => {
  const bytes = Buffer.from('пароль-😀\r');
  const { promise } = await hidden('P: ', [bytes.subarray(0, 3), bytes.subarray(3, 14), bytes.subarray(14)]);
  assert.equal(await promise, 'пароль-😀');
});

test('hidden input: arrow keys, escape sequences and control characters are ignored', async () => {
  const { promise } = await hidden('P: ', ['a\x1b[Ab\x1b[1;5C\x1bOP', 'c\x1b', '[', 'D', '\x01\x09d\x1b[200~e\x1b[201~\r']);
  assert.equal(await promise, 'abcde');
});

test('hidden input: Ctrl-C rejects as interrupted, raw mode restored, nothing echoed', async () => {
  const { promise, tty } = await hidden('P: ', ['secret\x03']);
  await assert.rejects(promise, /Input interrupted/);
  assert.deepEqual(tty.stdin.rawCalls, [true, false]);
  assert.doesNotMatch(tty.output(), /secret/);
});

test('hidden input: Ctrl-D aborts on an empty line only; end of input aborts', async () => {
  const a = await hidden('P: ', ['\x04']);
  await assert.rejects(a.promise, /Input interrupted/);
  const b = await hidden('P: ', ['x\x04y\r']);
  assert.equal(await b.promise, 'xy');
  const c = await hidden('P: ', ['abc']);
  c.tty.stdin.end();
  await assert.rejects(c.promise, /Input interrupted/);
  assert.deepEqual(c.tty.stdin.rawCalls, [true, false]);
});

test('hidden input: raw mode that was already on is put back as it was', async () => {
  const tty = fakeTty();
  tty.stdin.isRaw = true;
  const { promise } = await hidden('P: ', ['x\r'], tty);
  await promise;
  assert.deepEqual(tty.stdin.rawCalls, [true, true]);
});

test('hidden input: no raw mode means a clear error and no echo', async () => {
  const tty = fakeTty();
  delete tty.stdin.setRawMode;
  await assert.rejects(readHidden('P: ', tty), /no raw mode/);
  const tty2 = fakeTty();
  tty2.stdin.setRawMode = () => { throw new Error('EIO'); };
  await assert.rejects(readHidden('P: ', tty2), /raw mode is not available \(EIO\)/);
  assert.equal(tty.output() + tty2.output(), '');
});

test('prompter: hidden and plain questions mix, defaults and trimming follow the plain rules', async () => {
  const tty = fakeTty();
  const p = createPrompter(tty);
  const type = async (s) => { await tick(); await tick(); tty.stdin.write(s); };

  let r = p.ask('Port', '3000');
  await type('8080\r');
  assert.equal(await r, '8080');

  r = p.prompt('Login', { def: 'admin' });
  await type('\r');
  assert.equal(await r, 'admin');

  r = p.prompt('Password', { hidden: true });
  await type(' pa ss \r');
  assert.equal(await r, ' pa ss ');
  assert.equal(tty.stdin.isRaw, false);

  r = p.prompt('Repeat', { hidden: true });
  await type('pa ss\x7f\x7fxx\r');
  assert.equal(await r, 'pa xx');

  r = p.ask('Languages', 'en');
  await type('en,lt\r'); // a plain question after hidden ones works again
  assert.equal(await r, 'en,lt');

  r = p.prompt('Postgres URL', { def: '' , hidden: false });
  await type('  \r');
  assert.equal(await r, '');

  p.close();
  const out = tty.output();
  assert.match(out, /Password: /);
  assert.match(out, /Repeat: /);
  assert.doesNotMatch(out, /pa ss|pa xx/);
});

test('prompter: Ctrl-C in a hidden question rejects as interrupted; the plain question after close is not needed', async () => {
  const tty = fakeTty();
  const p = createPrompter(tty);
  const r = p.prompt('Password', { hidden: true });
  r.catch(() => {});
  await tick();
  tty.stdin.write('abc\x03');
  await assert.rejects(r, /Input interrupted/);
  assert.equal(tty.stdin.isRaw, false);
  p.close();
});

test('prompter: Ctrl-C in a plain question rejects as interrupted', async () => {
  const tty = fakeTty();
  const p = createPrompter(tty);
  const r = p.ask('Port', '3000');
  r.catch(() => {});
  await tick();
  tty.stdin.write('\x03');
  await assert.rejects(r, /Input interrupted/);
  p.close();
});
