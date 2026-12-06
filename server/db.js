const { Sequelize } = require('sequelize');
const path = require('path');
const mongoose = require('mongoose');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '.env') });

let sequelize = null;
let mongoConnection = null;

function getMongoUri() {
  const raw = process.env.MONGO_URI || process.env.MONGODB_URI || '';
  return raw.trim().replace(/^["']|["']$/g, '');
}

function resolveDbType() {
  const explicit = (process.env.DB_TYPE || '').trim().toLowerCase();
  if (explicit === 'mongodb' || explicit === 'mongo') return 'mongodb';
  if (explicit === 'postgres' || explicit === 'postgresql') return 'postgres';
  if (explicit === 'sqlite') return 'sqlite';

  // Auto-detect when DB_TYPE was not explicitly set
  if (getMongoUri()) return 'mongodb';
  if ((process.env.PG_URI || process.env.DATABASE_URL || '').trim()) return 'postgres';
  return 'sqlite';
}

function redactUri(uri) {
  return uri.replace(/\/\/([^:]+):([^@]+)@/, '//$1:***@');
}

async function connectDB() {
  const activeType = resolveDbType();
  process.env.DB_TYPE = activeType;

  if (activeType === 'mongodb') {
    const mongoUri = getMongoUri() || (process.env.RENDER || process.env.NODE_ENV === 'production' ? '' : 'mongodb://localhost:27017/alinda_school');
    if (!mongoUri) {
      throw new Error('MONGO_URI (or MONGODB_URI) is missing in environment variables while DB_TYPE=mongodb.');
    }

    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        console.log(`Connecting to MongoDB (attempt ${attempt}/${maxAttempts}) at: ${redactUri(mongoUri)}`);
        mongoConnection = await mongoose.connect(mongoUri, {
          serverSelectionTimeoutMS: 15000,
          socketTimeoutMS: 45000,
        });
        console.log(`MongoDB connection successful. Database: "${mongoose.connection.name}" on host "${mongoose.connection.host}".`);
        return { type: 'mongodb', connection: mongoConnection };
      } catch (err) {
        lastErr = err;
        console.error(`MongoDB connection attempt ${attempt} failed:`, err.message);
        if (attempt < maxAttempts) {
          await new Promise(r => setTimeout(r, 2000));
        }
      }
    }

    if (process.env.ALLOW_SQLITE_FALLBACK === 'true') {
      console.warn('ALLOW_SQLITE_FALLBACK=true — falling back to local SQLite...');
      process.env.DB_TYPE = 'sqlite';
      return connectSQL('sqlite');
    }

    throw new Error(`MongoDB connection failed after ${maxAttempts} attempts: ${lastErr?.message || lastErr}`);
  }

  return connectSQL(activeType);
}

function connectSQL(type = resolveDbType()) {
  const isPostgres = type === 'postgres';
  if (isPostgres) {
    const pgUri = (process.env.PG_URI || process.env.DATABASE_URL || 'postgres://postgres:password@localhost:5432/alinda_school').trim();
    console.log(`Connecting to PostgreSQL at: ${redactUri(pgUri)}`);
    sequelize = new Sequelize(pgUri, {
      logging: false,
      dialect: 'postgres',
    });
  } else {
    console.warn('⚠️ Connecting to Local SQLite Database (ephemeral on Render restarts)...');
    sequelize = new Sequelize({
      dialect: 'sqlite',
      storage: path.join(__dirname, 'db.sqlite'),
      logging: false,
    });
  }
  return { type: isPostgres ? 'postgres' : 'sqlite', connection: sequelize };
}

function getSequelize() {
  return sequelize;
}

module.exports = {
  connectDB,
  getSequelize,
  dbType: () => resolveDbType(),
};
