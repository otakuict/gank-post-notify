import { readFileSync } from 'node:fs';
import { Pool } from 'pg';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const fields = `id, url, names, source, header_row AS "headerRow", jsonb_array_length(snapshot) AS "rowCount",
  created_at AS "createdAt", last_checked_at AS "lastCheckedAt", next_check_at AS "nextCheckAt",
  last_error AS "lastError"`;

export function createSheetStore(databaseUrl) {
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
  pool.on('error', (error) => console.error('Sheets database connection closed:', error.code ?? error.name));

  async function transaction(work) {
    const client = await pool.connect();
    let connectionError;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        connectionError = rollbackError;
      }
      throw error;
    } finally {
      client.release(connectionError);
    }
  }

  return {
    async initialize() {
      await transaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(154772019, 1)');
        await client.query(schema);
      });
    },
    async list(source) {
      return (await pool.query(`SELECT ${fields} FROM sheet_watches WHERE source = $1 ORDER BY id`, [source])).rows;
    },
    async find(url) {
      return (await pool.query(`SELECT ${fields} FROM sheet_watches WHERE url = $1`, [url])).rows[0];
    },
    async register({ url, headerRow, name, source }, snapshot) {
      const result = await pool.query(`
        INSERT INTO sheet_watches (url, header_row, snapshot, names, source) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (url) DO NOTHING RETURNING ${fields}`,
      [url, headerRow, JSON.stringify(snapshot), name ? [name] : [], source]);
      return result.rows[0];
    },
    async addName(id, name) {
      const { rows: [updated] } = await pool.query(`
        UPDATE sheet_watches SET names = array_append(names, $2)
        WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM unnest(names) AS owner WHERE lower(owner) = lower($2))
        RETURNING ${fields}`, [id, name]);
      if (updated) return updated;
      return (await pool.query(`SELECT ${fields} FROM sheet_watches WHERE id = $1`, [id])).rows[0];
    },
    async dueIds() {
      return (await pool.query(`
        SELECT id FROM sheet_watches WHERE next_check_at <= now() ORDER BY next_check_at, id`)).rows;
    },
    async check(id, inspect) {
      return transaction(async (client) => {
        const { rows: [watch] } = await client.query(`
          SELECT id, url, names, source, header_row AS "headerRow", snapshot FROM sheet_watches
          WHERE id = $1 AND next_check_at <= now() FOR UPDATE SKIP LOCKED`, [id]);
        if (!watch) return;
        const result = await inspect(watch);
        if (result.error) {
          await client.query(`
            UPDATE sheet_watches SET last_error = $2, next_check_at = now() + interval '15 minutes'
            WHERE id = $1`, [id, result.error]);
          return;
        }
        await client.query(`
          UPDATE sheet_watches
          SET snapshot = $2, last_error = NULL, last_checked_at = clock_timestamp(),
              next_check_at = now() + interval '15 minutes'
          WHERE id = $1`, [id, JSON.stringify(result.snapshot)]);
        if (result.messages.length) {
          await client.query(`
            INSERT INTO sheet_notification_outbox (watch_id, message)
            SELECT $1, message FROM unnest($2::text[]) WITH ORDINALITY AS batch(message, position)
            ORDER BY position`, [id, result.messages]);
        }
      });
    },
    async deliverNext(send) {
      return transaction(async (client) => {
        const { rows: [{ locked }] } = await client.query('SELECT pg_try_advisory_xact_lock(154772019, 2) AS locked');
        if (!locked) return false;
        const { rows: [item] } = await client.query(`
          SELECT id, message, next_attempt_at <= now() AS ready
          FROM sheet_notification_outbox ORDER BY id LIMIT 1`);
        if (!item?.ready) return false;
        if (await send(item.message)) {
          await client.query('DELETE FROM sheet_notification_outbox WHERE id = $1', [item.id]);
          return true;
        }
        await client.query(`
          UPDATE sheet_notification_outbox SET attempts = attempts + 1,
            next_attempt_at = clock_timestamp() + interval '1 minute' * (LEAST(attempts, 14) + 1)
          WHERE id = $1`, [item.id]);
        return false;
      });
    },
    close: () => pool.end(),
  };
}
