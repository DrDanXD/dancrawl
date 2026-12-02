// The pieces shared by every way in: the web API, the command line, and Claude (MCP).

import { RunManager, isFinal } from './runs.js';
import { patchTask } from './tasks.js';

/** The public view of a run. */
export function summarizeRun(run) {
  return {
    id: run.id,
    actorId: run.actorId,
    actorTitle: run.actorTitle,
    taskId: run.taskId,
    taskName: run.taskName,
    trigger: run.trigger,
    status: run.status,
    statusMessage: run.statusMessage,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    durationMs: isFinal(run.status) || !run.startedAt ? run.durationMs : Date.now() - Date.parse(run.startedAt),
    itemCount: run.itemCount,
    stats: run.stats,
    datasetId: run.datasetId,
    kvStoreId: run.kvStoreId,
    error: run.error,
  };
}

export function createPlatform({ recover = false } = {}) {
  const runs = new RunManager({ recover });

  /** Run a saved site and remember it as that site's latest run. */
  function startTaskRun(task, trigger, extraInput = {}) {
    const run = runs.start({
      actorId: task.actorId,
      input: { ...task.input, ...extraInput },
      taskId: task.id,
      taskName: task.name,
      trigger,
      webhookUrl: task.webhookUrl,
    });
    patchTask(task.id, { lastRunId: run.id });
    return run;
  }

  return { runs, startTaskRun };
}
