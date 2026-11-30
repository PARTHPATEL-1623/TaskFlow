import logger from '../../utils/logger.js';
import { FailedEmailJob } from './failedEmailJob.model.js';
import {
  sendInviteEmail,
  sendAssignmentEmail,
  sendMentionEmail,
  sendDueDateReminderEmail,
  sendPasswordResetEmail,
  sendOtpEmail,
} from './email.service.js';

const jobRouter = {
  sendInvite: (data) => sendInviteEmail(data),
  sendAssignment: (data) => sendAssignmentEmail(data),
  sendMention: (data) => sendMentionEmail(data),
  sendDueDateReminder: (data) => sendDueDateReminderEmail(data),
  sendPasswordReset: (data) => sendPasswordResetEmail(data),
  sendOtp: (data) => sendOtpEmail(data),
};

/**
 * Dispatches an email job directly without a Redis/BullMQ queue.
 *
 * @param {string} jobName - The name/type of the job (e.g., 'sendInvite', 'sendAssignment')
 * @param {Object} payload - The arguments passed to the template wrapper functions
 * @returns {Promise<Object>} A job-like object with an id
 */
export async function enqueueEmail(jobName, payload) {
  if (process.env.NODE_ENV === 'test') {
    logger.info(`[MOCK EMAIL QUEUE] Bypassed sending email job in test mode. name=${jobName}`, { payload });
    return { id: `mock-job-${Date.now()}` };
  }

  if (jobName === 'hardDeleteTask') {
    logger.info(`Skipping delayed hardDeleteTask job for task ${payload?.taskId} (Redis queue removed)`);
    return { id: `local-job-${Date.now()}` };
  }

  const handler = jobRouter[jobName];
  if (!handler) {
    const err = new Error(`Job type "${jobName}" is not supported. No handler registered.`);
    logger.error(err.message);
    throw err;
  }

  const jobId = `local-job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Dispatch asynchronously so HTTP requests do not block on email delivery
  Promise.resolve()
    .then(() => handler(payload))
    .then(() => {
      logger.info(`Email job completed successfully. name=${jobName} jobId=${jobId}`);
    })
    .catch(async (error) => {
      logger.error(`Email job failed. name=${jobName} jobId=${jobId} error=${error.message}`, {
        payload,
        stack: error.stack,
      });

      try {
        await FailedEmailJob.create({
          jobId,
          name: jobName,
          data: payload,
          failedReason: error.message,
          stacktrace: error.stack ? [error.stack] : [],
        });
      } catch (dbError) {
        logger.error(`Failed to log failed email job to database: ${dbError.message}`, {
          jobId,
          stack: dbError.stack,
        });
      }
    });

  return { id: jobId };
}
