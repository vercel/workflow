import { config } from 'dotenv';
import {
  resolveMigrationConnectionString,
  resolvePreparedStatementsEnv,
} from './config.js';
import { migrateDatabase } from './migrate-database.js';

async function setupDatabase() {
  // Load .env file if it exists
  config();

  const connectionString = resolveMigrationConnectionString();
  const preparedStatements = resolvePreparedStatementsEnv();

  console.log('🔧 Setting up database schema...');
  console.log(
    `📍 Connection: ${connectionString.replace(/^(\w+:\/\/)([^@]+)@/, '$1[redacted]@')}`
  );

  try {
    const { applied } = await migrateDatabase(connectionString, {
      preparedStatements,
    });
    console.log(
      applied.length === 0
        ? '📂 No migrations to apply'
        : `📂 Applied ${applied.length} migration(s): ${applied.join(', ')}`
    );
    console.log('✅ Database schema created successfully!');
    process.exit(0);
  } catch (error) {
    console.error('❌ Failed to setup database:', error);
    process.exit(1);
  }
}

// Check if running as main module
if (import.meta.url === `file://${process.argv[1]}`) {
  setupDatabase();
}

export { setupDatabase };
