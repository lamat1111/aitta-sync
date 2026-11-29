import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Platform } from 'obsidian';
import { FakeS3, FakeVault, clock, makeDevice } from './fakes';

test('Android reports an oversized remote file before starting its native download',
  { todo: 'Android 16: native requestUrl can terminate Obsidian on a 120 MiB download' },
  async t => {
    const platform = Platform as {
      isDesktopApp: boolean;
      isMobileApp: boolean;
      isAndroidApp: boolean;
    };
    const before = { ...platform };
    t.after(() => Object.assign(platform, before));
    Object.assign(platform, { isDesktopApp: false, isMobileApp: true, isAndroidApp: true });

    const key = 'vault/large.bin';
    const storage = new FakeS3();
    const vault = new FakeVault();
    storage.putForeign(key, 'small stand-in for the native response');
    storage.onList = () => ({
      Contents: [{ Key: key, Size: 120 * 1024 * 1024, LastModified: new Date(clock.now) }],
    });
    const engine = await makeDevice(storage, vault);

    const result = await engine.executePlan(await engine.analyze());

    assert.equal(storage.gets, 0, 'the Android native transport must not receive an oversized GET');
    assert.equal(result.downloaded, 0);
    assert.ok([...result.errors.map(item => item.error), ...result.skipped.map(item => item.reason)]
      .some(message => /too large|size limit|exceeds/i.test(message)), 'report the reason to the user');
  });
