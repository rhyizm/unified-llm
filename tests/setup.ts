import dotenv from 'dotenv';

dotenv.config();

// Ensure MCP browser_snapshot returns text content (avoid filename-based output).
process.env.PLAYWRIGHT_REMOVE_FILENAME_OF_BROWSER_SNAPSHOT = '1';
