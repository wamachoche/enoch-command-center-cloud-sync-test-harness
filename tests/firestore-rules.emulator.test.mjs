import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { collection, deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from 'firebase/firestore';

const rules = await readFile(new URL('../firestore.rules', import.meta.url), 'utf8');
const ownerEmailClaim = rules.match(/request\.auth\.token\.email == '([^']+)'/)?.[1];
assert.ok(ownerEmailClaim, 'rules must explicitly pin the owner email claim');
const projectId = 'demo-enoch-sync-rules';
assert.ok(projectId.startsWith('demo-'), 'tests must only use a Firebase demo project');
const ownerUid = 'synthetic-owner';
const ownerPath = `users/${ownerUid}/dashboard/state`;
const rowCollections = ['tasks', 'jobs', 'projects', 'portfolio', 'trades', 'money', 'activity'];
const baseState = () => ({
  revision: 1,
  data: {
    tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [],
    settings: {}, syncTombstones: []
  }
});
let env;
let ownerDb;
let otherDb;
let anonymousDb;

function createClientContexts() {
  ownerDb = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  otherDb = env.authenticatedContext('synthetic-alternate', { email: 'alternate@example.invalid', email_verified: true }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
}

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  createClientContexts();
});

after(async () => { await env?.cleanup(); });

async function reset() {
  await env.clearFirestore();
  createClientContexts();
}
async function seed(value = baseState()) {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), ownerPath), value);
  });
}

test('owner can create, get, and advance the synthetic dashboard revision by exactly one', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  await assertSucceeds(setDoc(ref, baseState()));
  const result = await assertSucceeds(getDoc(ref));
  assert.equal(result.data().revision, 1);
  await assertFails(updateDoc(ref, { revision: 1 }));
  await assertFails(updateDoc(ref, { revision: 3 }));
  await assertSucceeds(updateDoc(ref, { revision: 2, updatedAt: 2 }));
  assert.equal((await getDoc(ref)).data().revision, 2);
  await assertFails(updateDoc(ref, { revision: 4 }));
});

test('alternate user and anonymous clients cannot read or write the owner document', async () => {
  await reset();
  await seed();
  for (const db of [otherDb, anonymousDb]) {
    const ref = doc(db, ownerPath);
    await assertFails(getDoc(ref));
    await assertFails(setDoc(ref, baseState()));
    await assertFails(updateDoc(ref, { revision: 2 }));
  }
});

test('listing dashboard documents and deleting the state document are denied', async () => {
  await reset();
  await seed();
  const userDocument = doc(ownerDb, 'users', ownerUid);
  const dashboardCollection = collection(userDocument, 'dashboard');
  await assertFails(getDocs(dashboardCollection));
  await assertFails(deleteDoc(doc(ownerDb, ownerPath)));
});

test('invalid top-level, nested, and tombstone shapes are rejected on create', async () => {
  const malformed = [
    { ...baseState(), extra: 'synthetic' },
    { ...baseState(), revision: 0 },
    { ...baseState(), revision: 1.5 },
    { ...baseState(), data: { ...baseState().data, tasks: 'not-a-list' } },
    { ...baseState(), data: Object.fromEntries(Object.entries(baseState().data).filter(([key]) => key !== 'jobs')) },
    { ...baseState(), data: { ...baseState().data, settings: [] } },
    { ...baseState(), data: { ...baseState().data, syncTombstones: {} } },
    ...[
      { collection: 'tasks', id: 'synthetic-deleted-task' },
      { collection: 'not-a-collection', id: 'synthetic-id' },
      { collection: 'tasks', id: '' },
      { collection: 'tasks' },
      { collection: 'tasks', id: 'synthetic-id', extra: true },
      null,
      'not-a-tombstone'
    ].map(tombstone => ({
      ...baseState(),
      data: { ...baseState().data, syncTombstones: [tombstone] }
    }))
  ];
  for (let i = 0; i < malformed.length; i++) {
    await reset();
    await assertFails(setDoc(doc(ownerDb, ownerPath), malformed[i]), `malformed state ${i} should be denied`);
  }
});

test('every deletable row collection is append-only; removals and replacements fail closed', async () => {
  for (const collection of rowCollections) {
    await reset();
    const ref = doc(ownerDb, ownerPath);
    const priorRow = { id: `synthetic-${collection}-old`, label: 'old' };
    const original = baseState();
    original.data[collection] = [priorRow];
    await seed(original);

    const removeOnly = baseState();
    await assertFails(updateDoc(ref, { revision: 2, data: removeOnly.data }), `${collection} removal without tombstone must fail`);

    const replace = baseState();
    replace.data[collection] = [{ id: `synthetic-${collection}-replacement`, label: 'replacement' }];
    await assertFails(updateDoc(ref, { revision: 2, data: replace.data }), `${collection} same-size replacement must fail`);

    const append = baseState();
    append.data[collection] = [priorRow, { id: `synthetic-${collection}-new`, label: 'new' }];
    await assertSucceeds(updateDoc(ref, { revision: 2, data: append.data }), `${collection} append should remain usable`);
  }
});

test('tombstones cannot be added or changed, even when well-formed', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  const tombstone = { collection: 'tasks', id: 'synthetic-deleted-task' };
  await assertSucceeds(setDoc(ref, baseState()));
  await assertFails(updateDoc(ref, {
    revision: 2,
    data: { ...baseState().data, syncTombstones: [tombstone] }
  }), 'current rules must not claim to validate arbitrary tombstone-to-row relationships');

  await reset();
  const malformedExisting = baseState();
  malformedExisting.data.syncTombstones = [{ collection: 'bogus', id: '' }];
  await seed(malformedExisting);
  await assertFails(updateDoc(ref, { revision: 2, updatedAt: 2 }), 'existing malformed tombstone history must block updates');
});
