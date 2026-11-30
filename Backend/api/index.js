import mongoose from 'mongoose';
import app from '../src/app.js';
import connectDB from '../src/config/db.js';

let dbConnectionPromise = null;

async function ensureDbConnected() {
  if (mongoose.connection.readyState === 1) {
    return;
  }
  if (!dbConnectionPromise) {
    dbConnectionPromise = connectDB().catch((err) => {
      dbConnectionPromise = null;
      throw err;
    });
  }
  await dbConnectionPromise;
}

export default async function handler(req, res) {
  await ensureDbConnected();
  return app(req, res);
}
