import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { deleteDoc, doc, getDoc, getDocs, setDoc, updateDoc } from 'firebase/firestore';

const rules = await readFile(new URL('../firestore.rules', import.meta.url), 'utf8');
const ownerEmailClaim = rules.match(/request\.auth\.token\.email == '([^']+)'/)?.[1];
assert.ok(ownerEmailClaim, 'rules must explicitly pin the owner email claim');
const projectId = 'demo-enoch-sync-rules';
assert.ok(projectId.startsWith('demo-'), 'tests must only use a Firebase demo project');
const ownerUid = 'synthetic-owner';
const ownerPath = `users/${ownerUid}/dashboard/state`;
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

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  ownerDb = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  otherDb = env.authenticatedContext('synthetic-alternate', { email: 'alternate@example.invalid', email_verified: true }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
});

after(async () => { await env?.cleanup(); });

async function reset() { await env.clearFirestore(); }
async function seed(value = baseState()) {
  await env.withSecurityRulesDisabled(async ({ firestore }) => {
    await setDoc(doc(firestore, ownerPath), value);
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
  const dashboardCollection = doc(ownerDb, ownerPath).parent;
  await assertFails(getDocs(dashboardCollection));
  await assertFails(deleteDoc(doc(ownerDb, ownerPath)));
});

test('invalid top-level and nested snapshot shapes are rejected', async () => {
  const malformed = [
    { ...baseState(), extra: 'synthetic' },
    { ...baseState(), revision: 0 },
    { ...baseState(), revision: 1.5 },
    { ...baseState(), data: { ...baseState().data, tasks: 'not-a-list' } },
    { ...baseState(), data: Object.fromEntries(Object.entries(baseState().data).filter(([key]) => key !== 'jobs')) },
    { ...baseState(), data: { ...baseState().data, settings: [] } },
    { ...baseState(), data: { ...baseState().data, syncTombstones: {} } }
  ];
  for (let i = 0; i < malformed.length; i++) {
    await reset();
    await assertFails(setDoc(doc(ownerDb, ownerPath), malformed[i]), `malformed shape ${i} should be denied`);
  }
});

test('valid tombstones may be added but existing deletion history cannot be removed', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  const tombstone = { collection: 'tasks', id: 'synthetic-deleted-task' };
  await assertSucceeds(setDoc(ref, { ...baseState(), data: { ...baseState().data, syncTombstones: [tombstone] } }));
  await assertSucceeds(updateDoc(ref, {
    revision: 2,
    data: { ...baseState().data, syncTombstones: [tombstone, { collection: 'jobs', id: 'synthetic-deleted-job' }] }
  }));
  await assertFails(updateDoc(ref, { revision: 3, data: { ...baseState().data, syncTombstones: [] } }));
});import assert from 'node:assert/strict';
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

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  ownerDb = env.authenticatedContext(ownerUid, { email: ownerEmailClaim, email_verified: true }).firestore();
  otherDb = env.authenticatedContext('synthetic-alternate', { email: 'alternate@example.invalid', email_verified: true }).firestore();
  anonymousDb = env.unauthenticatedContext().firestore();
});

after(async () => { await env?.cleanup(); });

async function reset() { await env.clearFirestore(); }
async function seed(value = baseState()) {
  await env.withSecurityRulesDisabled(async ({ firestore }) => {
    await setDoc(doc(firestore, ownerPath), value);
  });
}

test('owner can create, get, and advance the synthetic dashboard revision', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  await assertSucceeds(setDoc(ref, baseState()));
  const result = await assertSucceeds(getDoc(ref));
  assert.equal(result.data().revision, 1);
  await assertSucceeds(updateDoc(ref, { revision: 2, updatedAt: 2 }));
  assert.equal((await getDoc(ref)).data().revision, 2);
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
  await assertFails(getDocs(collection(ownerDb, `users/${ownerUid}/dashboard`)));
  await assertFails(deleteDoc(doc(ownerDb, ownerPath)));
});

test('invalid top-level and nested snapshot shapes are rejected', async () => {
  const malformed = [
    { ...baseState(), extra: 'synthetic' },
    { ...baseState(), revision: 0 },
    { ...baseState(), revision: 1.5 },
    { ...baseState(), data: { ...baseState().data, tasks: 'not-a-list' } },
    { ...baseState(), data: Object.fromEntries(Object.entries(baseState().data).filter(([key]) => key !== 'jobs')) },
    { ...baseState(), data: { ...baseState().data, settings: [] } },
    { ...baseState(), data: { ...baseState().data, syncTombstones: {} } }
  ];
  for (let i = 0; i < malformed.length; i++) {
    await reset();
    await assertFails(setDoc(doc(ownerDb, ownerPath), malformed[i]), `malformed shape ${i} should be denied`);
  }
});

test('revision must advance by exactly one', async () => {
  await reset();
  await seed();
  const ref = doc(ownerDb, ownerPath);
  await assertFails(updateDoc(ref, { revision: 1 }));
  await assertFails(updateDoc(ref, { revision: 3 }));
  await assertSucceeds(updateDoc(ref, { revision: 2 }));
  await assertFails(updateDoc(ref, { revision: 4 }));
});

test('valid tombstones may be added but existing deletion history cannot be removed', async () => {
  await reset();
  const ref = doc(ownerDb, ownerPath);
  const tombstone = { collection: 'tasks', id: 'synthetic-deleted-task' };
  await assertSucceeds(setDoc(ref, { ...baseState(), data: { ...baseState().data, syncTombstones: [tombstone] } }));
  await assertSucceeds(updateDoc(ref, {
    revision: 2,
    data: { ...baseState().data, syncTombstones: [tombstone, { collection: 'jobs', id: 'synthetic-deleted-job' }] }
  }));
  await assertFails(updateDoc(ref, { revision: 3, data: { ...baseState().data, syncTombstones: [] } }));
});
