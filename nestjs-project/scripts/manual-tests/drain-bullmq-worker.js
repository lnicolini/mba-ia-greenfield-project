// drain-bullmq-worker.js
// Pure BullMQ worker used only for diagnostics. It connects directly to the
// Redis service, consumes jobs from the "video-processing" queue and completes
// them as no-ops. This proves whether the queue itself is wired correctly
// independently of the NestJS @nestjs/bull consumer.

const { Worker, Queue } = require('bullmq');

const QUEUE_NAME = 'video-processing';
const CONNECTION = { host: 'redis', port: 6379 };
const MAX_RUNTIME_MS = 60_000;

async function main() {
  const queue = new Queue(QUEUE_NAME, { connection: CONNECTION });

  const initialCounts = await queue.getJobCounts();
  console.log('Initial job counts:', initialCounts);

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      console.log(`Processing job id=${job.id}, data=${JSON.stringify(job.data)}`);
      // No-op: we only want to verify that jobs can be consumed from Redis.
      return { diagnostic: true };
    },
    { connection: CONNECTION, autorun: true },
  );

  worker.on('completed', (job) => {
    console.log(`Completed job id=${job.id}`);
  });

  worker.on('failed', (job, err) => {
    console.error(`Failed job id=${job ? job.id : 'unknown'}: ${err.message}`);
  });

  // Wait until the queue has no waiting/active/delayed jobs or until timeout.
  const start = Date.now();
  while (Date.now() - start < MAX_RUNTIME_MS) {
    const counts = await queue.getJobCounts('wait', 'active', 'delayed');
    const pending = (counts.wait || 0) + (counts.active || 0) + (counts.delayed || 0);
    if (pending === 0) {
      console.log('Queue is empty. Closing worker.');
      break;
    }
    console.log(`Waiting... pending=${pending}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  const finalCounts = await queue.getJobCounts();
  console.log('Final job counts:', finalCounts);

  await worker.close();
  await queue.close();
}

main().catch((err) => {
  console.error('Diagnostic worker failed:', err);
  process.exit(1);
});
