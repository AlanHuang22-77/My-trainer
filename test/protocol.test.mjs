// 執行：node --test test/protocol.test.mjs
import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const FEC = new Function(html.match(/<script id="protocol">([\s\S]*?)<\/script>/)[1] + ';return FEC')();
const hex = b => Buffer.from(b).toString('hex');
const body = b => hex(b.slice(0, 12));

test('坡度', () => {
  assert.equal(body(FEC.trackResistance(0)), 'a4094f0533ffffffff204e50');   // 20000
  assert.equal(body(FEC.trackResistance(5)), 'a4094f0533ffffffff145050');   // 20500
  assert.equal(body(FEC.trackResistance(-5)), 'a4094f0533ffffffff2c4c50');  // 19500
});
test('固定功率', () => assert.equal(body(FEC.targetPower(200)), 'a4094f0531ffffffffff2003')); // 800
test('體重 75 kg、單車 8 kg', () => assert.equal(body(FEC.userConfig(75, 8)), 'a4094f05374c1dff0f0aff00'));
test('校驗碼', () => { for (const f of [FEC.trackResistance(3), FEC.windResistance(), FEC.requestStatus()]) assert.equal(f.reduce((a, b) => a ^ b, 0), 0); });
test('讀取功率、踏頻', () => {
  const m = FEC.decode(FEC.frame([0x19, 1, 90, 0, 0, 0x2c, 0x31, 0x30], 0x4e));  // 0x12C，高 4 bit 是狀態
  assert.equal(m.power, 300); assert.equal(m.cadence, 90); assert.ok(m.checksumOk);
});
test('讀取速度', () => assert.ok(Math.abs(FEC.decode(FEC.frame([0x10, 25, 0, 0, 0x10, 0x27, 255, 0x30], 0x4e)).speed - 36) < 1e-9));
test('無效值顯示為空', () => {
  const m = FEC.decode(FEC.frame([0x19, 1, 255, 0, 0, 255, 0x3f, 0x30], 0x4e));
  assert.equal(m.power, null); assert.equal(m.cadence, null);
});
test('拒絕殘缺封包', () => { assert.equal(FEC.decode(new Uint8Array(5)), null); assert.equal(FEC.decode(new Uint8Array(13)), null); });
test('心率', () => {
  assert.equal(FEC.heartRate([0x00, 142]), 142);
  assert.equal(FEC.heartRate([0x01, 0x2c, 0x01]), 300);          // 16 bit
  assert.equal(FEC.heartRate([0x16, 150, 0x00, 0x04]), 150);     // 有接觸，附 RR 間隔
  assert.equal(FEC.heartRate([0x04, 80]), null);                 // 沒有接觸皮膚
  assert.equal(FEC.heartRate([0x00, 0]), null);
  assert.equal(FEC.heartRate([0x01, 80]), null);                 // 殘缺
});
test('Di2 D-Fly 按鍵', () => {
  const d = FEC.dfly(), ev = b => d.push(b).map(e => e.channel + e.press).join();
  assert.equal(ev([0x20, 0x11, 0xf0, 0xf0, 0xf0]), '1short');    // 連線後第一筆就是按下
  assert.equal(ev([0x21, 0x81, 0xf0, 0xf0, 0xf0]), '');           // 放開
  assert.equal(ev([0x22, 0x81, 0x12, 0xf0, 0xf0]), '2short');
  assert.equal(ev([0x23, 0x81, 0x43, 0xf0, 0xf0]), '2short');     // 很快再按一次
  assert.equal(ev([0x24, 0x24, 0x83, 0xf0, 0xf0]), '1long');
  assert.equal(ev([0x25, 0x15, 0x83, 0xf0, 0xf0]), '');           // 長按持續中，不重複觸發
  assert.equal(ev([0x26, 0x86, 0x83, 0xf0, 0xf0]), '');
  assert.equal(ev([0x27, 0x17, 0x83, 0xf0, 0xf0]), '1short');
  d.reset();
  assert.equal(ev([0x35, 0x17, 0x83, 0xf0, 0xf0]), '');           // 中途接上，只記住狀態
});
