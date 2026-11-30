import dotenv from 'dotenv';
import mongoose from 'mongoose';
import connectDB from '../../config/db.js';
import logger from '../../utils/logger.js';
import { Task } from '../task/task.model.js';
import { enqueueEmail } from './email.queue.js';

// Load environment variables
dotenv.config();

// Connect to MongoDB
connectDB();

/**
 * Scan for tasks that are due within the next 24 hours and have not received a reminder yet.
 * Automatically enqueues reminder emails and marks them as sent.
 */
async function scanDueDateReminders() {
  logger.info('Running cron job: Scanning upcoming task due dates...');
  try {
    const now = new Date();
    const twentyFourHoursLater = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    // Find tasks that:
    // 1. Are due between now and the next 24 hours
    // 2. Are not completed
    // 3. Haven't had a due date reminder sent yet
    // 4. Are not deleted
    // 5. Have at least one assignee
    const tasks = await Task.find({
      dueDate: { $gt: now, $lte: twentyFourHoursLater },
      isCompleted: { $ne: true },
      dueDateReminderSent: { $ne: true },
      isDeleted: { $ne: true },
      assignees: { $exists: true, $not: { $size: 0 } },
    }).populate('assignees');

    logger.info(`Due date scanner: Found ${tasks.length} task(s) requiring reminders.`);

    for (const task of tasks) {
      if (task.assignees && task.assignees.length > 0) {
        const appBaseUrl = process.env.APP_BASE_URL;
        const taskUrl = `${appBaseUrl}/boards/${task.boardId}/tasks/${task._id}`;

        for (const assignee of task.assignees) {
          if (assignee.email) {
            // Enqueue individual email sending job
            await enqueueEmail('sendDueDateReminder', {
              toEmail: assignee.email,
              taskTitle: task.title,
              dueDate: task.dueDate,
              taskUrl,
            });
            logger.info(`Queued due date reminder for task "${task.title}" to ${assignee.email}`);
          }
        }

        // Set dueDateReminderSent to true on the Task to deduplicate
        task.dueDateReminderSent = true;
        await task.save();
      }
    }
  } catch (error) {
    logger.error(`Error scanning upcoming task due dates: ${error.message}`, {
      stack: error.stack,
    });
  }
}

// Schedule hourly due date reminder scan without BullMQ/Redis
const ONE_HOUR_MS = 60 * 60 * 1000;
const reminderInterval = setInterval(scanDueDateReminders, ONE_HOUR_MS);
logger.info('Due date reminder cron job scheduled successfully (Runs hourly via setInterval).');

// Handle graceful shutdowns
const shutdown = async () => {
  logger.info('Shutting down email worker gracefully...');
  clearInterval(reminderInterval);
  await mongoose.disconnect();
  logger.info('Worker shutdown completed.');
  process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

logger.info('Email reminder worker is running...');
export default { scanDueDateReminders };
