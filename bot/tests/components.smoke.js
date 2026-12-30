'use strict';

// Regression: komponen baru Discord (mis. Overflow Menu type 25) di dalam
// Container > ActionRow dulu melempar INVALID_TYPE dan mematikan proses.
// Komponen yang belum dikenal harus dipertahankan sebagai raw component,
// bukan membuat parsing MESSAGE_CREATE crash.

const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const BaseMessageComponent = require('../../src/structures/BaseMessageComponent');
const ContainerComponent = require('../../src/structures/ContainerComponent');
const MessageButton = require('../../src/structures/MessageButton');
const UnknownComponent = require('../../src/structures/UnknownComponent');

function fakeClient() {
  const client = new EventEmitter();
  const debug = [];
  client.on('debug', (message) => debug.push(String(message)));
  return { client, debug };
}

// 1. Overflow Menu (type 25) di Action Row dalam Container tidak crash.
{
  const overflowMenu = {
    type: 25,
    id: 1,
    groups: [
      {
        label: 'Aksi',
        components: [
          { type: 26, id: 2, label: 'Pilih', style: 1, custom_id: 'pilihan' },
          { type: 26, id: 3, label: 'Link', style: 3, url: 'https://example.com' },
        ],
      },
    ],
  };
  const payload = {
    type: 17,
    accent_color: 0x123456,
    components: [{ type: 1, components: [overflowMenu] }],
  };

  const { client, debug } = fakeClient();
  const container = BaseMessageComponent.create(payload, client);

  assert.ok(container instanceof ContainerComponent);
  assert.strictEqual(container.components.length, 1);
  const row = container.components[0];
  assert.strictEqual(row.constructor.name, 'MessageActionRow');
  assert.strictEqual(row.components.length, 1);
  const fallback = row.components[0];
  assert.ok(fallback instanceof UnknownComponent);
  assert.strictEqual(fallback.type, 'OVERFLOW_MENU');
  assert.deepStrictEqual(fallback.toJSON(), overflowMenu);
  assert.ok(debug.some((message) => message.includes('unknown type: 25')));

  const interactive = container.components.flatMap(BaseMessageComponent.extractInteractiveComponents);
  assert.strictEqual(interactive.length, 1);
  assert.strictEqual(interactive[0], fallback);
  console.log('PASS 1: Overflow Menu dalam Container > ActionRow tidak crash');
}

// 2. Tipe masa depan yang benar-benar tak dikenal juga tidak crash,
//    termasuk saat berada di Section.accessory.
{
  const future = { type: 99, foo: 'bar', nested: { value: 42 } };
  const payload = {
    type: 17,
    components: [
      {
        type: 9,
        components: [{ type: 10, content: 'Halo' }],
        accessory: future,
      },
    ],
  };

  const { client, debug } = fakeClient();
  const container = BaseMessageComponent.create(payload, client);
  const section = container.components[0];
  assert.strictEqual(section.accessory.constructor.name, 'UnknownComponent');
  assert.strictEqual(section.accessory.type, 99);
  assert.deepStrictEqual(section.accessory.toJSON(), future);
  assert.ok(debug.some((message) => message.includes('unknown type: 99')));
  console.log('PASS 2: tipe komponen masa depan dipertahankan sebagai raw component');
}

// 3. Komponen lama tetap terparse normal.
{
  const payload = {
    type: 17,
    components: [
      {
        type: 1,
        components: [{ type: 2, style: 1, label: 'OK', custom_id: 'ok' }],
      },
    ],
  };
  const { client } = fakeClient();
  const container = BaseMessageComponent.create(payload, client);
  const button = container.components[0].components[0];
  assert.ok(button instanceof MessageButton);
  assert.strictEqual(button.type, 'BUTTON');
  assert.strictEqual(button.label, 'OK');
  assert.deepStrictEqual(button.toJSON(), {
    type: 2,
    style: 1,
    label: 'OK',
    custom_id: 'ok',
    emoji: null,
    url: null,
    disabled: false,
  });
  console.log('PASS 3: komponen lama tetap terparse normal');
}

// 4. Validasi payload keluar tanpa client tetap melempar error.
{
  assert.throws(
    () => BaseMessageComponent.create({ type: 99 }),
    /Supplied data\.type is not a valid MessageComponentType/,
  );
  console.log('PASS 4: tipe invalid tanpa client tetap ditolak');
}
