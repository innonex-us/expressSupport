import {
  createRealtime,
  rawSql,
  type SealedLiveQuery,
} from "@neon/realtime/server";
import { env } from "../config/env.js";

function getDatabaseName(databaseUrl: string): string {
  if (!databaseUrl) return "neondb";
  try {
    const parsed = new URL(databaseUrl);
    return parsed.pathname.replace(/^\//, "") || "neondb";
  } catch {
    return "neondb";
  }
}

export interface LiveTicketRow {
  ticket_id: string;
  order_number: string | null;
  customer_email: string | null;
  decision: string;
  issue_category: string | null;
  date_key: string;
  updated_at: string;
}

/**
 * Neon Realtime service for sealing and subscribing to live SQL queries over Lakebase Postgres.
 */
export class NeonRealtimeService {
  private realtime: ReturnType<typeof createRealtime> | null = null;
  readonly dbName: string;

  constructor() {
    this.dbName = getDatabaseName(env.DATABASE_URL);
    if (env.NEON_REALTIME_URL && env.NEON_REALTIME_SECRET) {
      this.realtime = createRealtime({
        secret: env.NEON_REALTIME_SECRET,
        db: this.dbName,
        url: env.NEON_REALTIME_URL,
      });
    }
  }

  isConfigured(): boolean {
    return Boolean(this.realtime);
  }

  private assertRealtime(): ReturnType<typeof createRealtime> {
    if (!this.realtime) {
      throw new Error(
        "Neon Realtime is not configured (NEON_REALTIME_URL / NEON_REALTIME_SECRET missing).",
      );
    }
    return this.realtime;
  }

  async sealRecentTickets(
    limit = 20,
  ): Promise<SealedLiveQuery<LiveTicketRow>> {
    const rt = this.assertRealtime();
    const query = rawSql<LiveTicketRow>(
      `SELECT ticket_id, order_number, customer_email, decision, issue_category, date_key, updated_at
       FROM processed_tickets
       ORDER BY updated_at DESC
       LIMIT $1`,
      [limit],
    );
    return rt.seal({ query });
  }
}
