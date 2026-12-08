/**
 * Compare local and remote conversation manifests and produce a bidirectional sync plan.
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
  // If both have identical step count, db size, and modification timestamps within 2 seconds
  const timeDiff = Math.abs(normalizeTimestamp(localItem) - normalizeTimestamp(remoteItem));
  if (
    localItem.stepCount === remoteItem.stepCount &&
    localItem.dbSize === remoteItem.dbSize &&
    localItem.annotationHash === remoteItem.annotationHash &&
    localItem.brainDigest === remoteItem.brainDigest &&
    timeDiff < 2000
  ) {
    return true;
  }
  return false;
}

/**
 * Compute sync plan between localManifest and remoteManifest.
 * @param {Array} localManifest
 * @param {Array} remoteManifest
 * @param {'newest'|'local'|'remote'} conflictPolicy
 */
function computeSyncPlan(localManifest = [], remoteManifest = [], conflictPolicy = 'newest') {
  const localMap = new Map(localManifest.map((c) => [c.conversationId, c]));
  const remoteMap = new Map(remoteManifest.map((c) => [c.conversationId, c]));
  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);

  const toPush = [];
  const toPull = [];
  const inSync = [];
  const mergedView = [];

  for (const id of allIds) {
    const local = localMap.get(id) || null;
    const remote = remoteMap.get(id) || null;

    if (local && !remote) {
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

    if (!local && remote) {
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

    if (isSameVersion(local, remote)) {
      inSync.push(local);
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
      // 'newest': prefer higher stepCount if timestamps are very close, otherwise newer timestamp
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

  mergedView.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));

  return {
    toPush,
    toPull,
    inSync,
    mergedView,
    summary: {
      total: allIds.size,
      pushCount: toPush.length,
      pullCount: toPull.length,
      inSyncCount: inSync.length,
    },
  };
}

module.exports = {
  computeSyncPlan,
  isSameVersion,
  normalizeTimestamp,
};
