import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { initializeTestEnvironment, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, updateDoc } from "firebase/firestore";

const rules = await readFile(new URL("../firestore.rules", import.meta.url), "utf8");
const ownerEmail = "enochmuuo691@gmail.com";
const projectId = "demo-enoch-sync-rules";
assert.ok(projectId.startsWith("demo-"), "emulator probe must use a demo project");
const uid = "synthetic-owner";
const path = `users/${uid}/dashboard/state`;
const emptyData = () => ({
  tasks: [], jobs: [], projects: [], portfolio: [], trades: [], money: [], activity: [],
  settings: {}, syncTombstones: []
});
let env;
let db;

before(async () => {
  env = await initializeTestEnvironment({ projectId, firestore: { rules } });
  db = env.authenticatedContext(uid, { email: ownerEmail, email_verified: true }).firestore();
});
after(async () => { await env?.cleanup(); });

async function reset() { await env.clearFirestore(); }
async function seed(data) {
  await env.withSecurityRulesDisabled(async context => {
    await setDoc(doc(context.firestore(), path), { revision: 1, data });
  });
}

test("owner may remove a task without recording a tombstone", async () => {
  await reset();
  const initialData = { ...emptyData(), tasks: [{ id: "synthetic-delete-probe", title: "test only" }] };
  await seed(initialData);
  const ref = doc(db, path);
  await assertSucceeds(updateDoc(ref, { revision: 2, data: { ...initialData, tasks: [] } }));
  const saved = (await getDoc(ref)).data();
  assert.deepEqual(saved.data.tasks, []);
  assert.deepEqual(saved.data.syncTombstones, []);
});

test("owner may add malformed tombstone entries", async () => {
  await reset();
  const initialData = emptyData();
  await seed(initialData);
  const malformed = [{ collection: "tasks" }, { collection: "not-a-collection", id: 7 }, "not-a-tombstone"];
  const ref = doc(db, path);
  await assertSucceeds(updateDoc(ref, {
    revision: 2,
    data: { ...initialData, syncTombstones: malformed }
  }));
  const saved = (await getDoc(ref)).data();
  assert.deepEqual(saved.data.syncTombstones, malformed);
});
