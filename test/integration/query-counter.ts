import { prisma } from '../../src/db/prisma.js';

// Counts the SQL statements Prisma sends, so a test can prove a request makes a fixed number
// of queries. Relies on the client being created with log: [{ emit: 'event', level: 'query' }].

// Transaction control isn't data access: the count stays the same with or without $transaction.
const transactionControl = /^(BEGIN|COMMIT|ROLLBACK)\b/i;

export interface QueryCounter {
  reset(): void;
  count(): number;
  queries(): string[];
}

// Call once per test file: $on has no "off", so a listener added per test would pile up.
export function createQueryCounter(): QueryCounter {
  let statements: string[] = [];

  prisma.$on('query', (e) => {
    if (!transactionControl.test(e.query.trim())) {
      statements.push(e.query);
    }
  });

  return {
    reset: () => {
      statements = [];
    },
    count: () => statements.length,
    queries: () => [...statements],
  };
}
