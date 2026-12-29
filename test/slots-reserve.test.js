// REQ-SLOT-7: a held slot keeps its declared cores reserved, so a quiet moment does not open the machine (BUI-2914).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { heldCores, withGateSlot } from '../src/slots.js';
import { tmp } from './helpers.js';

// A slot held by this (live) process; `weight` is its weight file, none when null.
function heldSlot(dir, i, weight) {
  const slot = join(dir, `slot-${i}`);
  mkdirSync(slot, { recursive: true });
  writeFileSync(join(slot, 'pid'), String(process.pid));
  if (weight !== null) writeFileSync(join(slot, 'weight'), String(weight));
  return slot;
}

test('REQ-SLOT-7 a held slot of weight 14 on 18 cores keeps a gate of weight 8 waiting while the CPU reads idle', () => {
  const dir = tmp();
  const holder = heldSlot(dir, 0, 14);
  const said = [];
  let polls = 0;
  let ran = false;
  withGateSlot(
    {
      dir,
      log: (l) => said.push(l),
      idle: () => 1, // between browser suites: the machine reads idle
      memLow: () => false,
      cpus: 18,
      coresPerGate: 8,
      sleep: () => {
        // The held gate finishes after a few polls.
        if (++polls === 3) writeFileSync(join(holder, 'pid'), '999999999');
      },
    },
    () => {
      ran = true;
    },
  );
  assert.ok(ran);
  assert.ok(polls >= 3, `waited ${polls} polls`);
  assert.match(said[0], /waiting for gate slot \(1 running of 1\)/);
});

test('REQ-SLOT-7 a gate of weight 4 opens beside a held slot of weight 8 on 18 idle cores', () => {
  const dir = tmp();
  heldSlot(dir, 0, 8);
  let weight = null;
  withGateSlot(
    {
      dir,
      log: () => {},
      idle: () => 1,
      memLow: () => false,
      cpus: 18,
      coresPerGate: 4,
      sleep: () => assert.fail('must not wait'),
    },
    () => {
      weight = readFileSync(join(dir, 'slot-1', 'weight'), 'utf8');
    },
  );
  assert.equal(weight, '4', 'the new slot records its weight');
});

test('REQ-SLOT-7 a lone gate heavier than the machine still starts', () => {
  const dir = tmp();
  let weight = null;
  withGateSlot(
    {
      dir,
      log: () => {},
      idle: () => 1,
      memLow: () => false,
      cpus: 8,
      coresPerGate: 20,
      sleep: () => assert.fail('must not wait'),
    },
    () => {
      weight = readFileSync(join(dir, 'slot-0', 'weight'), 'utf8');
    },
  );
  assert.equal(weight, '20');
});

test('REQ-SLOT-7 a gate writes the default weight of 2 when it declares none', () => {
  const dir = tmp();
  let weight = null;
  withGateSlot({ dir, log: () => {}, idle: () => 1, memLow: () => false, cpus: 8, sleep: () => assert.fail('must not wait') }, () => {
    weight = readFileSync(join(dir, 'slot-0', 'weight'), 'utf8');
  });
  assert.equal(weight, '2');
});

test('REQ-SLOT-7 heldCores sums held weights and counts a slot with no weight file as 2', () => {
  const dir = tmp();
  assert.equal(heldCores(join(dir, 'missing')), 0);
  assert.equal(heldCores(dir), 0);
  heldSlot(dir, 0, 8);
  heldSlot(dir, 1, null); // a slot from a Keel before REQ-SLOT-7
  const gone = heldSlot(dir, 2, 6);
  writeFileSync(join(gone, 'pid'), '999999999'); // its holder is gone: not held
  assert.equal(heldCores(dir), 10);
});

test('REQ-SLOT-7 a slot of weight 2 with no weight file still leaves 4 idle cores free for a gate of weight 4', () => {
  // 8 cores, one legacy slot (2 reserved), the CPU reads half idle: min(4, 8 - 2) = 4 free cores, one more slot.
  const dir = tmp();
  heldSlot(dir, 0, null);
  let ran = false;
  withGateSlot(
    { dir, log: () => {}, idle: () => 0.5, memLow: () => false, cpus: 8, coresPerGate: 4, sleep: () => assert.fail('must not wait') },
    () => {
      ran = true;
    },
  );
  assert.ok(ran);
});
