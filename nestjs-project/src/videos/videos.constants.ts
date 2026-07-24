export const VIDEO_PROCESSING_QUEUE = 'video-processing' as const;
export const VIDEO_PROCESSING_JOB_NAME = 'process-video' as const;

export const VIDEO_PROCESSING_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 5_000,
  },
  removeOnComplete: 100,
  removeOnFail: 200,
} as const;
