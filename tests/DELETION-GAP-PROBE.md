Isolated test-only probes for Firestore deletion behavior.

These tests use synthetic records and the local Firestore emulator only. They check owner task removal without tombstones and acceptance of malformed tombstone entries. No production project or source repository is modified.
