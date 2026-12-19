import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// The Homebridge UI skips the settings form when config.schema.json is not valid JSON.
test('config.schema.json is valid JSON and lists the fork options', async () => {
  const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
  const device = schema.schema.properties.devices.items.properties;
  for (const key of ['powerOnMethod', 'cecCommand', 'wakeTimeout', 'channelSlider']) {
    assert.ok(device[key], `${key} missing from the schema`);
  }
});
