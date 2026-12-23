import assert from 'node:assert/strict';
import test from 'node:test';
import { createHarness } from '../test-support/webos-harness.js';

// Fork: CEC power on and the wake window that covers the time before webOS answers.

async function wakingController(method = 'cec') {
  const h = await createHarness('controller');
  const tv = h.subject;
  const counts = { connect: 0, turnOff: 0, powerStateChanged: 0 };
  tv.connect = () => counts.connect++;
  tv.turnOff = () => counts.turnOff++;
  tv.on('powerStateChanged', () => counts.powerStateChanged++);
  tv.now = () => 1000000; // far from the last off, so no CEC cooldown unless a test sets one
  tv.setPowerOnMethod(method);
  return { h, tv, counts };
}

function tvReportsOn(tv) {
  tv.connected = true;
  tv.tvOn = true;
  tv.emit('tvTurnedOn', {});
}

test('cec power on runs cec-ctl without a shell and shows the TV as on while waking', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  // the controller runs in its own vm context, compare plain JSON instead of cross-realm arrays
  assert.equal(JSON.stringify(h.execCalls.map(c => [c.file, c.args])),
    JSON.stringify([['cec-ctl', ['-d', '/dev/cec0', '--unregistered', '--to', '0', '--image-view-on']]]));
  assert.equal(h.wolCalls.length, 0);
  assert.equal(tv.isTvOn(), false);
  assert.equal(tv.isTvOnOrWaking(), true);
  assert.equal(counts.powerStateChanged, 1);
});

test('both sends cec and wake on lan, wol sends only wake on lan', async () => {
  const both = await wakingController('both');
  both.tv.setTvPowerState(true);
  assert.equal(both.h.execCalls.length, 1);
  assert.equal(both.h.wolCalls.length, 1);

  const wol = await wakingController('wol');
  wol.tv.setTvPowerState(true);
  assert.equal(wol.h.execCalls.length, 0);
  assert.equal(wol.h.wolCalls.length, 1);
});

test('the connection is retried every 2 seconds while waking, then the normal backoff resumes', async () => {
  const { h, tv, counts } = await wakingController();
  tv.reconnectBackoff = 60000;
  tv.setTvPowerState(true);
  assert.equal(counts.connect, 1);
  h.advance(10000);
  assert.equal(counts.connect, 6);
  assert.equal(tv.reconnectBackoff, 5000);
  h.advance(80000);
  assert.equal(tv.isWaking(), false);
  const connectsAtTimeout = counts.connect;
  h.advance(4999);
  assert.equal(counts.connect, connectsAtTimeout);
  assert.deepEqual(h.pendingDelays(), [1]);
});

test('an off pressed while waking is kept and sent once the TV reports on', async () => {
  const { tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  assert.equal(counts.turnOff, 0);
  assert.equal(tv.isTvOnOrWaking(), false);
  tvReportsOn(tv);
  assert.equal(counts.turnOff, 1);
  assert.equal(tv.isWaking(), false);
});

test('an on pressed after a pending off cancels it', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  tv.setTvPowerState(true);
  assert.equal(tv.isTvOnOrWaking(), true);
  assert.equal(h.execCalls.length, 2); // the on starts the wake over, cec is sent again
  tvReportsOn(tv);
  assert.equal(counts.turnOff, 0);
  assert.equal(tv.isTvOnOrWaking(), true);
});

test('the TV falls back to off when it does not answer within the wake timeout', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setWakeTimeout(30);
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  h.advance(29999);
  assert.equal(tv.isWaking(), true);
  h.advance(1);
  assert.equal(tv.isWaking(), false);
  assert.equal(tv.isTvOnOrWaking(), false);
  assert.equal(counts.turnOff, 0);
  assert.equal(counts.powerStateChanged, 2);
  // a late TV turn on must not send the expired off
  tvReportsOn(tv);
  assert.equal(counts.turnOff, 0);
});

test('a wake timeout of 0 disables the wake window', async () => {
  const { tv, counts } = await wakingController();
  tv.setWakeTimeout(0);
  tv.setTvPowerState(true);
  assert.equal(tv.isWaking(), false);
  assert.equal(tv.isTvOnOrWaking(), false);
  assert.equal(counts.powerStateChanged, 0);
});

test('a custom cec command is split into file and arguments', async () => {
  const { h, tv } = await wakingController();
  tv.setCecCommand('  /usr/bin/cec-ctl   --to 0 --image-view-on ');
  tv.setTvPowerState(true);
  assert.equal(JSON.stringify([h.execCalls[0].file, h.execCalls[0].args]),
    JSON.stringify(['/usr/bin/cec-ctl', ['--to', '0', '--image-view-on']]));
});

test('a failed cec command is logged, not thrown', async () => {
  const { h, tv } = await wakingController();
  const logged = [];
  tv.logInfo = (message) => logged.push(message);
  tv.setTvPowerState(true);
  h.execCalls[0].callback(new Error('spawn cec-ctl ENOENT'), '', '');
  assert.ok(logged.some(message => message.includes('CEC power on failed') && message.includes('ENOENT')));
});

test('a cec-ctl that exits with 0 without waking the TV is logged', async () => {
  for (const [stdout, stderr] of [
    ['Logical Addresses : 0', '\nAdapter is unconfigured, please configure it first.\n'],
    ['\tTx, Not Acknowledged (4), Max Retries\n', ''],
    ['\tTx, Low Drive (1), Max Retries\n', ''],
    ['\tTx, Error (1), Max Retries\n', ''],
  ]) {
    const { h, tv } = await wakingController();
    const logged = [];
    tv.logInfo = (message) => logged.push(message);
    tv.setTvPowerState(true);
    h.execCalls[0].callback(null, stdout, stderr);
    assert.ok(logged.some(message => message.includes('CEC power on did not reach the TV')));
  }
});

test('a sent cec wake logs no problem', async () => {
  const { h, tv } = await wakingController();
  const logged = [];
  tv.logInfo = (message) => logged.push(message);
  tv.setTvPowerState(true);
  h.execCalls[0].callback(null, 'Transmit from Unregistered to TV (15 to 0):\nIMAGE_VIEW_ON (0x04)\n\tSequence: 1 Tx Timestamp: 1.0s\n\tTx, OK\n', '');
  assert.equal(logged.some(message => message.includes('did not reach')), false);
});

test('the pending off is resent while the TV still reports on, at most 4 times', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  tvReportsOn(tv);
  assert.equal(counts.turnOff, 1);
  h.advance(5000);
  assert.equal(counts.turnOff, 2);
  h.advance(20000);
  assert.equal(counts.turnOff, 4);
});

test('the pending off stops once the TV is off', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  tvReportsOn(tv);
  tv.tvOn = false;
  h.advance(30000);
  assert.equal(counts.turnOff, 1);
});

test('a null or text wake timeout is handled', async () => {
  const { tv } = await wakingController();
  tv.setWakeTimeout(null);
  assert.equal(tv.wakeTimeout, 90000);
  tv.setWakeTimeout('45');
  assert.equal(tv.wakeTimeout, 45000);
});

test('a power on right after an off waits for the cec cooldown before waking the TV', async () => {
  const { h, tv } = await wakingController();
  tv.lastOffAt = 1000000 - 3000; // turned off 3 s ago
  tv.setTvPowerState(true);
  assert.equal(tv.isTvOnOrWaking(), true);
  assert.equal(h.execCalls.length, 0);
  h.advance(6999);
  assert.equal(h.execCalls.length, 0);
  h.advance(1);
  assert.equal(h.execCalls.length, 1);
});

test('the TV turning off starts the cec cooldown', async () => {
  const { tv } = await wakingController();
  tv.emit('tvTurnedOff', {});
  assert.equal(tv.lastOffAt, 1000000);
});

test('the cec wake is resent every 10 s until the TV is on', async () => {
  const { h, tv } = await wakingController();
  tv.setTvPowerState(true);
  assert.equal(h.execCalls.length, 1);
  h.advance(10000);
  assert.equal(h.execCalls.length, 2);
  h.advance(10000);
  assert.equal(h.execCalls.length, 3);
  tvReportsOn(tv);
  h.advance(30000);
  assert.equal(h.execCalls.length, 3);
});

test('an off while waking stops the cec resends', async () => {
  const { h, tv } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  h.advance(30000);
  assert.equal(h.execCalls.length, 1);
});

test('the cec resends stop at the wake timeout', async () => {
  const { h, tv } = await wakingController();
  tv.setWakeTimeout(30);
  tv.setTvPowerState(true);
  h.advance(120000);
  assert.equal(h.execCalls.length, 3); // 0 s, 10 s, 20 s; the window ends at 30 s
});

test('the cec resends stop as soon as the webOS connection is up', async () => {
  const { h, tv } = await wakingController();
  tv.setTvPowerState(true);
  tv.connected = true; // connected, but webOS has not reported on yet
  h.advance(30000);
  assert.equal(h.execCalls.length, 1);
});

test('on after an off while waking restarts the cec resends', async () => {
  const { h, tv, counts } = await wakingController();
  tv.setTvPowerState(true);
  tv.setTvPowerState(false);
  h.advance(10000); // the resend stops because of the pending off
  assert.equal(h.execCalls.length, 1);
  tv.setTvPowerState(true);
  assert.equal(tv.isTvOnOrWaking(), true);
  assert.equal(h.execCalls.length, 2);
  h.advance(10000);
  assert.equal(h.execCalls.length, 3);
  tvReportsOn(tv);
  assert.equal(counts.turnOff, 0);
});

test('a non-string cec command falls back sensibly', async () => {
  const { tv } = await wakingController();
  tv.setCecCommand(['cec-ctl', '--to', '0', '--image-view-on']);
  assert.equal(tv.cecCommand.join(' '), 'cec-ctl --to 0 --image-view-on');
  tv.setCecCommand(42);
  assert.equal(tv.cecCommand.join(' '), 'cec-ctl -d /dev/cec0 --unregistered --to 0 --image-view-on');
  tv.setCecCommand('   ');
  assert.equal(tv.cecCommand.join(' '), 'cec-ctl -d /dev/cec0 --unregistered --to 0 --image-view-on');
});
