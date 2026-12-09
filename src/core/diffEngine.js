/**
 * Compare local and remote conversation manifests and produce a bidirectional sync plan.
 * Supports:
 * - Cryptographic sync baseline (`syncState`) to eliminate false diffs from VACUUM / path rewriting
 * - Safe bidirectional delete propagation (`delete_remote` / `delete_local`) via tombstones
 * - Mass-delete circuit breaker to prevent wiping cloud data if an empty/wrong directory is selected
 */

function normalizeTimestamp(item) {
  if (!item) return 0;
  if (typeof item.lastModifiedMs === 'number' && Number.isFinite(item.lastModifiedMs)) {
    return item.lastModifiedMs;
  }
  if (item.lastModifiedTime) {
    const parsed = Date.parse(item.lastModifiedTime);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

/**
 * Determine whether two versions of the same conversation are effectively identical.
 */
function isSameVersion(localItem, remoteItem) {
  if (!localItem || !remoteItem) return false;
  if (localItem.contentHash && remoteItem.contentHash && localItem.contentHash === remoteItem.contentHash) {
    return true;
  }

  const timeDiff = Math.abs(normalizeTimestamp(localItem) - normalizeTimestamp(remoteItem));
  const sameSteps = (localItem.stepCount || 0) === (remoteItem.stepCount || 0);
  const sameAnn = (localItem.annotationHash || '') === (remoteItem.annotationHash || '');
  const sameBrain = (localItem.brainDigest || '') === (remoteItem.brainDigest || '');
  const sameDbSize = (localItem.dbSize || 0) === (remoteItem.dbSize || 0);

  // Timestamps match within 2s and metadata matches (tolerate dbSize difference caused by SQLite VACUUM INTO)
  if (sameSteps && sameAnn && sameBrain && timeDiff < 2000) {
    return true;
  }

  // Exact match on stepCount (>0), dbSize (>0), annotationHash, and brainDigest even if file mtime drifted
  if ((localItem.stepCount || 0) > 0 && (localItem.dbSize || 0) > 0 && sameSteps && sameDbSize && sameAnn && sameBrain) {
    return true;
  }

  return false;
}

/**
 * Compute sync plan between localManifest and remoteManifest.
 * @param {Array} localManifest
 * @param {Array} remoteManifest
 * @param {'newest'|'local'|'remote'} conflictPolicy
 * @param {Object} [options]
 * @param {Object} [options.syncState] Map<conversationId, { syncedBundleSha256, syncedLocalHash, syncedRemoteTs, syncedAt }>
 * @param {Object} [options.remoteTombstones] Map<conversationId, { deletedAt, deletedBy, title, previousLastModifiedMs, previousStepCount }>
 * @param {boolean} [options.syncDeletes]
 * @param {boolean} [options.allowMassDelete]
 */
function computeSyncPlan(localManifest = [], remoteManifest = [], conflictPolicy = 'newest', options = {}) {
  const {
    syncState = {},
    remoteTombstones = {},
    syncDeletes = false,
    allowMassDelete = false,
  } = options || {};

  const localMap = new Map(localManifest.map((c) => [c.conversationId, c]));
  const remoteMap = new Map(remoteManifest.map((c) => [c.conversationId, c]));
  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);

  const toPush = [];
  const toPull = [];
  const toDeleteRemote = [];
  const toDeleteLocal = [];
  const inSync = [];
  const mergedView = [];

  for (const id of allIds) {
    const local = localMap.get(id) || null;
    const remote = remoteMap.get(id) || null;
    const baseline = syncState[id] || null;
    const tombstone = remoteTombstones[id] || null;

    // Case 1: Only exists locally
    if (local && !remote) {
      if (syncDeletes && tombstone) {
        const localTs = normalizeTimestamp(local);
        const deletedAt = Number(tombstone.deletedAt || 0);
        const prevSteps = Number(tombstone.previousStepCount || 0);
        const localEditedAfterDelete =
          localTs > deletedAt + 2000 || (prevSteps > 0 && (local.stepCount || 0) > prevSteps);

        if (!localEditedAfterDelete) {
          toDeleteLocal.push({ ...local, tombstone });
          mergedView.push({
            conversationId: id,
            title: local.title || tombstone.title || id,
            preview: local.preview || '',
            stepCount: local.stepCount || 0,
            lastModifiedMs: localTs,
            sizeBytes: local.totalSize || 0,
            action: 'delete_local',
            reason: `其他终端(${tombstone.deletedBy || '远端'})已删除`,
            local,
            remote: null,
          });
          continue;
        }

        // User kept chatting on this machine after deletion -> resurrect to cloud
        toPush.push(local);
        mergedView.push({
          conversationId: id,
          title: local.title || id,
          preview: local.preview || '',
          stepCount: local.stepCount || 0,
          lastModifiedMs: localTs,
          sizeBytes: local.totalSize || 0,
          action: 'push',
          reason: '删除后本机有新内容，重新上传',
          local,
          remote: null,
        });
        continue;
      }

      toPush.push(local);
      mergedView.push({
        conversationId: id,
        title: local.title || id,
        preview: local.preview || '',
        stepCount: local.stepCount || 0,
        lastModifiedMs: normalizeTimestamp(local),
        sizeBytes: local.totalSize || 0,
        action: 'push',
        reason: '仅本机存在',
        local,
        remote: null,
      });
      continue;
    }

    // Case 2: Only exists on remote/cloud
    if (!local && remote) {
      if (syncDeletes && baseline) {
        const remoteTs = normalizeTimestamp(remote);
        const remoteUpdatedAfterSync = Boolean(
          baseline.syncedBundleSha256 &&
            remote.bundleSha256 &&
            baseline.syncedBundleSha256 !== remote.bundleSha256 &&
            remoteTs > (Number(baseline.syncedRemoteTs) || 0) + 2000
        );

        if (!remoteUpdatedAfterSync) {
          toDeleteRemote.push(remote);
          mergedView.push({
            conversationId: id,
            title: remote.title || id,
            preview: remote.preview || '',
            stepCount: remote.stepCount || 0,
            lastModifiedMs: remoteTs,
            sizeBytes: remote.totalSize || 0,
            action: 'delete_remote',
            reason: '本机已删除，将同步删除云端',
            local: null,
            remote,
          });
          continue;
        }

        // Another device updated this conversation after we last synced -> safer to pull
        toPull.push(remote);
        mergedView.push({
          conversationId: id,
          title: remote.title || id,
          preview: remote.preview || '',
          stepCount: remote.stepCount || 0,
          lastModifiedMs: remoteTs,
          sizeBytes: remote.totalSize || 0,
          action: 'pull',
          reason: '对端已有更新，重新拉取',
          local: null,
          remote,
        });
        continue;
      }

      toPull.push(remote);
      mergedView.push({
        conversationId: id,
        title: remote.title || id,
        preview: remote.preview || '',
        stepCount: remote.stepCount || 0,
        lastModifiedMs: normalizeTimestamp(remote),
        sizeBytes: remote.totalSize || 0,
        action: 'pull',
        reason: '仅对端存在',
        local: null,
        remote,
      });
      continue;
    }

    // Case 3: Both exist -> first check cryptographic sync baseline (`syncState`)
    const remoteUnchanged = Boolean(
      baseline &&
        baseline.syncedBundleSha256 &&
        remote.bundleSha256 &&
        baseline.syncedBundleSha256 === remote.bundleSha256
    );
    const localUnchanged = Boolean(
      baseline &&
        baseline.syncedLocalHash &&
        local.contentHash &&
        baseline.syncedLocalHash === local.contentHash
    );

    if (remoteUnchanged && localUnchanged) {
      inSync.push({ local, remote, conversationId: id });
      mergedView.push({
        conversationId: id,
        title: local.title || remote.title || id,
        preview: local.preview || remote.preview || '',
        stepCount: Math.max(local.stepCount || 0, remote.stepCount || 0),
        lastModifiedMs: Math.max(normalizeTimestamp(local), normalizeTimestamp(remote)),
        sizeBytes: local.totalSize || remote.totalSize || 0,
        action: 'synced',
        reason: '已一致',
        local,
        remote,
      });
      continue;
    }

    if (remoteUnchanged && !localUnchanged) {
      toPush.push(local);
      mergedView.push({
        conversationId: id,
        title: local.title || remote.title || id,
        preview: local.preview || remote.preview || '',
        stepCount: local.stepCount || 0,
        lastModifiedMs: normalizeTimestamp(local),
        sizeBytes: local.totalSize || 0,
        action: 'update_push',
        reason: '本机有新修改',
        local,
        remote,
      });
      continue;
    }

    if (!remoteUnchanged && localUnchanged) {
      toPull.push(remote);
      mergedView.push({
        conversationId: id,
        title: remote.title || local.title || id,
        preview: remote.preview || local.preview || '',
        stepCount: remote.stepCount || 0,
        lastModifiedMs: normalizeTimestamp(remote),
        sizeBytes: remote.totalSize || 0,
        action: 'update_pull',
        reason: '云端有新版本',
        local,
        remote,
      });
      continue;
    }

    // No matching baseline (or both sides changed) -> check heuristic equivalence
    if (isSameVersion(local, remote)) {
      inSync.push({ local, remote, conversationId: id });
      mergedView.push({
        conversationId: id,
        title: local.title || remote.title || id,
        preview: local.preview || remote.preview || '',
        stepCount: Math.max(local.stepCount || 0, remote.stepCount || 0),
        lastModifiedMs: Math.max(normalizeTimestamp(local), normalizeTimestamp(remote)),
        sizeBytes: local.totalSize || remote.totalSize || 0,
        action: 'synced',
        reason: '已一致',
        local,
        remote,
      });
      continue;
    }

    // Both exist and differ -> apply conflictPolicy
    const localTs = normalizeTimestamp(local);
    const remoteTs = normalizeTimestamp(remote);

    let winner = 'local';
    let reason = '本机版本较新';

    if (conflictPolicy === 'local') {
      winner = 'local';
      reason = '策略：优先本机';
    } else if (conflictPolicy === 'remote') {
      winner = 'remote';
      reason = '策略：优先对端';
    } else {
      if (Math.abs(localTs - remoteTs) > 2000) {
        if (remoteTs > localTs) {
          winner = 'remote';
          reason = '对端版本较新';
        } else {
          winner = 'local';
          reason = '本机版本较新';
        }
      } else if ((remote.stepCount || 0) > (local.stepCount || 0)) {
        winner = 'remote';
        reason = '对端对话步数更多';
      } else if ((local.stepCount || 0) > (remote.stepCount || 0)) {
        winner = 'local';
        reason = '本机对话步数更多';
      } else if ((remote.dbSize || 0) > (local.dbSize || 0)) {
        winner = 'remote';
        reason = '对端数据更完整';
      } else {
        winner = 'local';
        reason = '本机数据更完整';
      }
    }

    if (winner === 'local') {
      toPush.push(local);
      mergedView.push({
        conversationId: id,
        title: local.title || remote.title || id,
        preview: local.preview || remote.preview || '',
        stepCount: local.stepCount || 0,
        lastModifiedMs: localTs,
        sizeBytes: local.totalSize || 0,
        action: 'update_push',
        reason,
        local,
        remote,
      });
    } else {
      toPull.push(remote);
      mergedView.push({
        conversationId: id,
        title: remote.title || local.title || id,
        preview: remote.preview || local.preview || '',
        stepCount: remote.stepCount || 0,
        lastModifiedMs: remoteTs,
        sizeBytes: remote.totalSize || 0,
        action: 'update_pull',
        reason,
        local,
        remote,
      });
    }
  }

  // Mass-delete safeguard: prevent wiping cloud if user accidentally pointed to an empty/corrupted folder
  let massDeleteBlocked = false;
  if (
    !allowMassDelete &&
    toDeleteRemote.length >= 10 &&
    remoteManifest.length > 0 &&
    toDeleteRemote.length / remoteManifest.length >= 0.5
  ) {
    massDeleteBlocked = true;
    const blockedIds = new Set(toDeleteRemote.map((r) => r.conversationId));
    for (const r of toDeleteRemote) {
      toPull.push(r);
    }
    toDeleteRemote.length = 0;
    for (const viewItem of mergedView) {
      if (blockedIds.has(viewItem.conversationId) && viewItem.action === 'delete_remote') {
        viewItem.action = 'pull';
        viewItem.reason = '防误删保护：单次待删云端过多，已转为拉取';
      }
    }
  }

  mergedView.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));

  return {
    toPush,
    toPull,
    toDeleteRemote,
    toDeleteLocal,
    inSync,
    mergedView,
    massDeleteBlocked,
    summary: {
      total: allIds.size,
      pushCount: toPush.length,
      pullCount: toPull.length,
      deleteRemoteCount: toDeleteRemote.length,
      deleteLocalCount: toDeleteLocal.length,
      inSyncCount: inSync.length,
    },
  };
}

module.exports = {
  computeSyncPlan,
  isSameVersion,
  normalizeTimestamp,
};
