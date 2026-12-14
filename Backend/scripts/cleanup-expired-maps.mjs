import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const GRACE_PERIOD_SECONDS = 86400; // 24 hours post-existenceEnd before hard purge
const BATCH_LIMIT = 450;

function initAdmin() {
  if (getApps().length > 0) return;

  const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (rawServiceAccount) {
    const parsed = JSON.parse(rawServiceAccount);
    initializeApp({ credential: cert(parsed) });
    return;
  }

  initializeApp({ credential: applicationDefault() });
}

export async function purgeExpiredMaps({ dryRun = false, nowMs = Date.now() } = {}) {
  initAdmin();
  const db = getFirestore();

  const nowSec = Math.floor(nowMs / 1000);
  const cutoffSec = nowSec - GRACE_PERIOD_SECONDS;

  let totalDeleted = 0;
  const deletedIds = [];

  while (true) {
    const snapshot = await db
      .collection('maps')
      .where('mode', '==', 'temporary')
      .where('existenceEnd', '<=', cutoffSec)
      .limit(BATCH_LIMIT)
      .get();

    if (snapshot.empty) break;

    if (dryRun) {
      for (const doc of snapshot.docs) {
        deletedIds.push(doc.id);
      }
      totalDeleted += snapshot.size;
      break;
    }

    const batch = db.batch();
    for (const doc of snapshot.docs) {
      batch.delete(doc.ref);
      deletedIds.push(doc.id);
    }
    await batch.commit();
    totalDeleted += snapshot.size;

    if (snapshot.size < BATCH_LIMIT) break;
  }

  return { cutoffSec, totalDeleted, deletedIds, dryRun };
}

const isDirectRun =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun) {
  const dryRun = process.argv.includes('--dry-run');
  purgeExpiredMaps({ dryRun })
    .then((result) => {
      console.log(JSON.stringify(result));
    })
    .catch((err) => {
      console.error('Failed to purge expired maps:', err);
      process.exit(1);
    });
}
