function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function executeBroadcast({ telegram, sourceChatId, sourceMessageId, userIds, onProgress }) {
  const stats = {
    total: userIds.length,
    sent: 0,
    blocked: 0,
    failed: 0,
  };

  for (let i = 0; i < userIds.length; i++) {
    const targetUserId = userIds[i];

    try {
      await telegram.copyMessage(targetUserId, sourceChatId, sourceMessageId);
      stats.sent += 1;
    } catch (err) {
      const code = err?.response?.error_code;
      const retryAfter = err?.response?.parameters?.retry_after;

      if (code === 429 && retryAfter) {
        await sleep((Number(retryAfter) + 1) * 1000);
        try {
          await telegram.copyMessage(targetUserId, sourceChatId, sourceMessageId);
          stats.sent += 1;
        } catch (_) {
          stats.failed += 1;
        }
      } else if (code === 403 || code === 400) {
        stats.blocked += 1;
      } else {
        stats.failed += 1;
      }
    }

    if (onProgress && (i + 1) % 25 === 0) {
      try {
        await onProgress({ ...stats, processed: i + 1 });
      } catch (_) {}
    }

    await sleep(45);
  }

  return stats;
}

module.exports = { executeBroadcast };
